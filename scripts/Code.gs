// ─────────────────────────────────────────────────────────────────────────────
// Ink & Seal Notary Pros — Business Operations Backend
//
// ARCHITECTURE:
//   ONE shared Google Sheet, "Ink & Seal Pros — Business Operations", holds
//   FIVE worksheets:
//     - RON Requests          (handleRonSubmission)
//     - Apostille Requests    (handleApostilleSubmission)
//     - Translation Requests  (handleTranslationSubmission)
//     - Contact Inquiries     (handleContactSubmission)
//     - Notification Log     (append-only audit trail — see logNotification_)
//
//   The spreadsheet's ID is NOT hardcoded — it is read from Script Properties
//   (BUSINESS_OPS_SPREADSHEET_ID) via getBusinessOpsSpreadsheetId_() below.
//
//   RON is request-only. BlueNotary — not this project — collects RON
//   documents, verifies identity, captures signatures, and holds the session
//   recording and notarial record. This codebase does NOT create Drive
//   storage for RON documents and the RON form has no upload step.
//
//   Apostille and Translation each get their OWN restricted Google Drive
//   folder for document uploads — see handleFileUpload. Both services are
//   currently request-based intake only (see the website's own "paused"
//   configuration — not controlled from this file).
//
//   Internal staff notifications and customer-facing confirmation emails are
//   sent via the Zoho Mail API (see sendZohoMail_) — not Formspree, not
//   MailApp/GmailApp. Zoho credentials live in Script Properties, never in
//   source. No automated email ever carries a document, ID image, or other
//   attachment.
//
// EMAIL DESIGN (v4) — every customer and internal email is built by the
//   single renderEmail_() function (see "EMAIL TEMPLATE ENGINE" below):
//   navy/bronze-gold/ivory branded layout, the real Ink & Seal logo (a
//   reversed white/gold variant for the dark header — committed as
//   images/ink-seal-feather-logo-reversed-web.png, same artwork as the
//   original, not a new design), a prominent Balance Due callout, and a
//   customer-facing status label distinct from the spreadsheet's own
//   internal Status value (CUSTOMER_STATUS_LABEL_ below — the Status column
//   itself is never renamed or reinterpreted).
//
// VALIDATION ENGINE — payment/status-transition protection does NOT rely on
//   e.oldValue (which Apps Script does not populate for multi-cell or
//   programmatic edits). validateAndCorrectRow_() re-reads each affected
//   row's CURRENT state after any edit — single-cell, multi-cell paste, or
//   a programmatic write via the Sheets API — and reverts an invalid Status
//   to that row's own "Last Valid Status" column, never to e.oldValue. The
//   same function is also exposed as a standalone sweep (validateAllRows_)
//   for defense-in-depth against edits that never fired onEdit at all. See
//   "VALIDATION ENGINE" below for full detail.
//
// TEST MODE — set the Script Property TEST_MODE_OVERRIDE_EMAIL on an
//   ISOLATED test copy of this project (bound to a copy of the spreadsheet,
//   never the live one) to redirect every outbound email to that one address
//   regardless of the row's real email column. This is the mechanism for
//   testing against realistic data without ever emailing a real customer.
//   See sendAllTemplateTestEmails_() for a fully isolated template-by-
//   template test harness that needs no spreadsheet at all.
//
// LIVE WEB APP FUNCTIONS  (do NOT redeploy unless doPost changes)
//   doPost()   — routes each submission by type (unchanged from before).
//   doGet()    — health-check endpoint.
//   onBusinessOpsEdit(e) — INSTALLABLE "on edit" trigger (see
//                  createBusinessOpsEditTrigger below). Still the ONLY
//                  installed trigger — this round adds no new triggers.
//
// ONE-TIME SETUP FUNCTIONS (run once each from the Apps Script editor)
//   createBusinessOperationsSpreadsheet() — creates a brand-new spreadsheet
//                  with all tabs. For an ISOLATED TEST copy, run this from a
//                  separate, standalone Apps Script project with its own
//                  Script Properties — never point it at production.
//   createBusinessOpsEditTrigger()         — installs the onBusinessOpsEdit
//                  trigger. Safe to re-run (checks for an existing one).
//   migrateApostilleNotificationColumns() / migrateTranslationNotificationColumns()
//                  / migrateRonColumns() — additive-only column migrations
//                  for the new payment/quote/validation fields. Safe to
//                  re-run; never deletes, renames, or reorders a column.
//   repairBusinessOperationsValidation()   — re-applies correct dropdowns/
//                  number formats across all three operational sheets.
//   reportLegacyStatusValues()             — read-only report of any Status
//                  cell whose value is not in the current approved list
//                  (e.g. old Translation rows still saying "Review Pending"
//                  or "Ready for Delivery") — changes nothing.
//   sendAllTemplateTestEmails_(testEmailAddress) — sends all 27 templates
//                  with sample data to one address you control. No
//                  spreadsheet or live data involved at all.
//
// See the accompanying implementation/testing/rollback plan for full
// step-by-step setup and the testing checklist.
// ─────────────────────────────────────────────────────────────────────────────

// ── Shared spreadsheet config ───────────────────────────────────────────────
function getBusinessOpsSpreadsheetId_() {
  var id = PropertiesService.getScriptProperties().getProperty('BUSINESS_OPS_SPREADSHEET_ID');
  if (!id) {
    throw new Error('BUSINESS_OPS_SPREADSHEET_ID is not set in Script Properties. Run ' +
      'createBusinessOperationsSpreadsheet() once, then paste the Sheet ID it logs into ' +
      'Script Properties as BUSINESS_OPS_SPREADSHEET_ID. See the implementation guide.');
  }
  return id;
}

// ── Business email addresses ────────────────────────────────────────────────
var ORDERS_EMAIL  = 'orders@inkandsealpros.com';  // internal + automated customer comms for RON/Apostille/Translation
var INFO_EMAIL    = 'info@inkandsealpros.com';    // general Contact inquiries
var SUPPORT_EMAIL = 'support@inkandsealpros.com'; // referenced in outbound copy for customer assistance

// ─────────────────────────────────────────────────────────────────────────────
// ZOHO MAIL — outbound email via the Zoho Mail API (UrlFetchApp).
// Required Script Properties: ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET,
// ZOHO_REFRESH_TOKEN, ZOHO_ACCOUNT_ID. Optional: ZOHO_ACCOUNTS_DOMAIN,
// ZOHO_API_DOMAIN. None of these are ever hardcoded here.
// ─────────────────────────────────────────────────────────────────────────────
function getZohoConfig_() {
  var props = PropertiesService.getScriptProperties();
  return {
    clientId:       props.getProperty('ZOHO_CLIENT_ID'),
    clientSecret:   props.getProperty('ZOHO_CLIENT_SECRET'),
    refreshToken:   props.getProperty('ZOHO_REFRESH_TOKEN'),
    accountId:      props.getProperty('ZOHO_ACCOUNT_ID'),
    accountsDomain: props.getProperty('ZOHO_ACCOUNTS_DOMAIN') || 'https://accounts.zoho.com',
    apiDomain:      props.getProperty('ZOHO_API_DOMAIN')      || 'https://mail.zoho.com'
  };
}

function getZohoAccessToken_(cfg) {
  var cache  = CacheService.getScriptCache();
  var cached = cache.get('zohoAccessToken');
  if (cached) return cached;

  var resp = UrlFetchApp.fetch(cfg.accountsDomain + '/oauth/v2/token', {
    method: 'post',
    payload: {
      refresh_token: cfg.refreshToken,
      client_id:     cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type:    'refresh_token'
    },
    muteHttpExceptions: true
  });
  var json = JSON.parse(resp.getContentText());
  if (!json.access_token) {
    throw new Error('Zoho token refresh failed: ' + resp.getContentText());
  }
  cache.put('zohoAccessToken', json.access_token, 50 * 60);
  return json.access_token;
}

// Sends ONE email via the Zoho Mail API. Never throws. Honors
// TEST_MODE_OVERRIDE_EMAIL (Script Property) by redirecting every send to
// that single address — set this ONLY on an isolated test project, never on
// production — so a test run against realistic data can never reach a real
// customer inbox. The original intended recipient is still recorded in the
// Notification Log (as "intendedRecipient") so a test run's log is still
// legible.
function sendZohoMail_(toAddress, subject, bodyHtml, opts) {
  opts = opts || {};
  var logService = opts.service || 'Unknown';
  var logRequestId = opts.requestId || '';
  var logType = opts.notificationType || subject;

  var testOverride = PropertiesService.getScriptProperties().getProperty('TEST_MODE_OVERRIDE_EMAIL');
  var intendedRecipient = toAddress;
  if (testOverride) {
    toAddress = testOverride;
    subject = '[TEST — would have gone to ' + intendedRecipient + '] ' + subject;
  }

  try {
    var cfg = getZohoConfig_();
    if (!cfg.clientId || !cfg.clientSecret || !cfg.refreshToken || !cfg.accountId) {
      Logger.log('sendZohoMail_: Zoho Mail is not configured (missing Script Properties) — skipping send to ' + toAddress);
      logNotification_(logService, logRequestId, logType, intendedRecipient, subject, 'Skipped', 'Zoho Mail not configured');
      return { success: false, error: 'Zoho Mail not configured' };
    }
    var accessToken = getZohoAccessToken_(cfg);
    var payload = {
      fromAddress: opts.fromAddress || ORDERS_EMAIL,
      toAddress:   toAddress,
      subject:     subject,
      content:     bodyHtml,
      mailFormat:  'html'
    };
    if (opts.replyTo) payload.replyTo = opts.replyTo;

    var resp = UrlFetchApp.fetch(cfg.apiDomain + '/api/accounts/' + cfg.accountId + '/messages', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'Authorization': 'Zoho-oauthtoken ' + accessToken },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
    var code = resp.getResponseCode();
    if (code >= 200 && code < 300) {
      logNotification_(logService, logRequestId, logType, intendedRecipient, subject, 'Sent', '');
      return { success: true };
    }

    Logger.log('sendZohoMail_: Zoho API returned ' + code + ' — ' + resp.getContentText());
    logNotification_(logService, logRequestId, logType, intendedRecipient, subject, 'Failed', 'Zoho API ' + code);
    return { success: false, error: 'Zoho API ' + code };
  } catch (err) {
    Logger.log('sendZohoMail_ error: ' + err.toString());
    logNotification_(logService, logRequestId, logType, intendedRecipient, subject, 'Failed', err.toString());
    return { success: false, error: err.toString() };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// NOTIFICATION LOG — one shared, append-only tab.
// ─────────────────────────────────────────────────────────────────────────────
var NOTIFICATION_LOG_SHEET_NAME = 'Notification Log';
var NOTIFICATION_LOG_HEADERS = [
  'Timestamp', 'Service', 'Request ID', 'Notification Type',
  'Recipient', 'Subject', 'Result', 'Error'
];

function logNotification_(service, requestId, notificationType, recipient, subject, result, error) {
  try {
    var ssId  = getBusinessOpsSpreadsheetId_();
    var ss    = SpreadsheetApp.openById(ssId);
    var sheet = ss.getSheetByName(NOTIFICATION_LOG_SHEET_NAME);
    if (!sheet) sheet = createNotificationLogTab_(ss);
    sheet.appendRow([new Date(), service, requestId, notificationType, recipient, subject, result, error || '']);
  } catch (err) {
    Logger.log('logNotification_ error (non-blocking): ' + err.toString());
  }
}

function logBlockedNotification_(service, requestId, notificationType, recipient, result, reason) {
  Logger.log(service + ' / ' + notificationType + ' for ' + requestId + ' — ' + result + ': ' + reason);
  logNotification_(service, requestId, notificationType, recipient, notificationType, result, reason);
}

function createNotificationLogTab_(ss) {
  var sheet = ss.insertSheet(NOTIFICATION_LOG_SHEET_NAME);
  var numCols = NOTIFICATION_LOG_HEADERS.length;

  sheet.getRange(1, 1, 1, numCols).setValues([NOTIFICATION_LOG_HEADERS]);
  sheet.getRange(1, 1, 1, numCols)
    .setBackground('#0A192F').setFontColor('#A87550').setFontWeight('bold')
    .setFontSize(10).setVerticalAlignment('middle').setWrap(false);
  sheet.setRowHeight(1, 36);
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, numCols).createFilter();

  var widths = [160, 180, 170, 200, 220, 300, 90, 260];
  widths.forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });
  sheet.getRange(2, 1, 1000, 1).setNumberFormat('MM/dd/yyyy hh:mm a');

  return sheet;
}

// ─────────────────────────────────────────────────────────────────────────────
// DUPLICATE-NOTIFICATION GUARD — PERMANENT, not time-windowed. Once a given
// notification type has successfully sent for a given Request ID/Order
// Number, it will never send again automatically, no matter how much time
// passes or how many more edits touch that row. The only way to repeat it
// is the explicit "Resend Notification" = Yes override, which is a
// deliberate one-time action staff take on purpose — never automatic.
//
// The Notification Log tab (append-only, already the audit trail) is the
// actual source of truth for "has this already been sent" — not a column
// on the operational sheet — because a log entry can't be edited away by
// an unrelated change to the row the way a "Last Notification Type" cell
// could. "Last Notification Type"/"Last Notification Sent At" are kept as
// plain at-a-glance display columns on the row; they are no longer what
// gating decisions are based on.
// ─────────────────────────────────────────────────────────────────────────────
function hasNotificationEverBeenSent_(requestId, notificationType) {
  if (!requestId) return false;
  try {
    var ss = SpreadsheetApp.openById(getBusinessOpsSpreadsheetId_());
    var logSheet = ss.getSheetByName(NOTIFICATION_LOG_SHEET_NAME);
    if (!logSheet) return false;
    var lastRow = logSheet.getLastRow();
    if (lastRow < 2) return false;
    var data = logSheet.getRange(2, 1, lastRow - 1, NOTIFICATION_LOG_HEADERS.length).getValues();
    // Columns: Timestamp, Service, Request ID, Notification Type, Recipient, Subject, Result, Error
    for (var i = 0; i < data.length; i++) {
      if (String(data[i][2]) === String(requestId) && data[i][3] === notificationType && data[i][6] === 'Sent') {
        return true;
      }
    }
    return false;
  } catch (err) {
    Logger.log('hasNotificationEverBeenSent_ error (failing safe = treat as already sent): ' + err.toString());
    return true; // if the log can't be read, refuse to send rather than risk a real duplicate
  }
}

function shouldSendNotification_(sheet, headers, row, notificationType) {
  var resendColIdx = headers.indexOf('Resend Notification');
  if (resendColIdx !== -1) {
    var resendVal = String(sheet.getRange(row, resendColIdx + 1).getValue() || '').trim().toLowerCase();
    if (resendVal === 'yes') {
      sheet.getRange(row, resendColIdx + 1).setValue('No'); // consume the one-time override
      return true;
    }
  }

  var idColIdx = headers.indexOf('Request ID');
  if (idColIdx === -1) idColIdx = headers.indexOf('Order Number');
  var requestId = idColIdx !== -1 ? sheet.getRange(row, idColIdx + 1).getValue() : '';
  if (hasNotificationEverBeenSent_(requestId, notificationType)) return false;
  return true;
}

function recordNotificationSent_(sheet, headers, row, notificationType) {
  var typeColIdx = headers.indexOf('Last Notification Type');
  var atColIdx   = headers.indexOf('Last Notification Sent At');
  if (typeColIdx !== -1) sheet.getRange(row, typeColIdx + 1).setValue(notificationType);
  if (atColIdx !== -1) sheet.getRange(row, atColIdx + 1).setValue(new Date());
}

// ─────────────────────────────────────────────────────────────────────────────
// CARRIER TRACKING LINKS
// ─────────────────────────────────────────────────────────────────────────────
var SHIPPING_CARRIERS = ['USPS', 'UPS', 'FedEx', 'DHL', 'Other'];
var CARRIER_TRACKING_URL_BUILDERS = {
  'USPS':  function (t) { return 'https://tools.usps.com/go/TrackConfirmAction?tLabels=' + encodeURIComponent(t); },
  'UPS':   function (t) { return 'https://www.ups.com/track?loc=en_US&tracknum=' + encodeURIComponent(t); },
  'FedEx': function (t) { return 'https://www.fedex.com/fedextrack/?trknbr=' + encodeURIComponent(t); },
  'DHL':   function (t) { return 'https://www.dhl.com/en/express/tracking.html?AWB=' + encodeURIComponent(t); }
};
function buildTrackingUrl_(carrier, trackingNumber, manualOverrideUrl) {
  if (manualOverrideUrl) return manualOverrideUrl;
  var builder = CARRIER_TRACKING_URL_BUILDERS[carrier];
  return builder ? builder(trackingNumber) : '';
}

// Only ever puts a URL into an <a href> if it's well-formed https:// — a
// customer-entered or staff-pasted value that looks malformed or unsafe is
// dropped rather than rendered as a clickable link.
function isValidHttpsUrl_(url) {
  if (!url) return false;
  return /^https:\/\/[^\s"'<>]+$/i.test(String(url).trim());
}

// ─────────────────────────────────────────────────────────────────────────────
// EMAIL TEMPLATE ENGINE (v4 design) — one shared renderEmail_() builds every
// customer and internal email. Navy (#0A192F) / muted bronze (#A87550) /
// light bronze (#C9A77E) / soft ivory (#F7F4EE) / white palette, approved
// design. Table-based HTML, inline CSS, no external stylesheet, mobile
// stacking for the order-details row and long info-card values.
//
// SECURITY: esc_() HTML-escapes every piece of customer-entered or staff-
// entered text before it goes into a template (name, Action Required
// Details, On Hold/Cancellation Reason, Revision Details, etc.). Developer-
// authored copy (headlines, body paragraph text written in this file) is
// NOT re-escaped, since it's trusted and may contain intentional entities
// (&mdash; etc.) — only values coming from a spreadsheet cell or a web form
// go through esc_().
// ─────────────────────────────────────────────────────────────────────────────
var BRAND_NAVY      = '#0A192F';
var BRAND_NAVY_2    = '#112240';
var BRAND_BRONZE    = '#A87550';
var BRAND_BRONZE_DK = '#8B5F3D';
var BRAND_IVORY     = '#F7F4EE';
var BRAND_IVORY_2   = '#EFEAE0';
var BRAND_WHITE     = '#FFFFFF';
var BRAND_GRAY      = '#C7CDD6';
var BRAND_SERIF = "Georgia, 'Times New Roman', serif";
var BRAND_SANS  = "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

// Production logo URLs — the reversed variant is a committed, official
// asset (images/ink-seal-feather-logo-reversed-web.png), not an invented one;
// same artwork as the original logo, only the wordmark color changed so it
// reads on a dark background.
var LOGO_URL          = 'https://inkandsealpros.com/images/ink-seal-feather-logo-web.png';
var LOGO_REVERSED_URL = 'https://inkandsealpros.com/images/ink-seal-feather-logo-reversed-web.png';

function esc_(s) {
  if (s === null || s === undefined) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function money_(n) {
  var v = parseFloat(n);
  if (isNaN(v)) v = 0;
  var sign = v < 0 ? '-' : '';
  v = Math.abs(v);
  return sign + '$' + v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// Internal Status value -> what the customer sees in the STATUS pill. The
// spreadsheet's own Status column keeps its existing granular values
// unchanged; this is a DISPLAY-ONLY mapping.
var CUSTOMER_STATUS_LABEL = {
  'New': 'Received',
  'Reviewing': 'Under Review',
  'Awaiting Documents': 'Awaiting Documents',
  'Documents Received': 'Documents Received',
  'Action Required': 'Action Required',
  'Quote Sent': 'Quote Ready',
  'Approved': 'Quote Approved',
  'Awaiting Payment': 'Payment Requested',
  'Payment Received': 'Payment Received',
  'Processing': 'In Progress',
  'Submitted for Apostille': 'In Progress',
  'Apostille Completed': 'Finalizing',
  'In Translation': 'In Progress',
  'Quality Review': 'In Progress',
  'Revision Requested': 'Revision Requested',
  'Translation Completed': 'Translation Complete',
  'Digital Delivery Sent': 'Delivered Digitally',
  'Shipped': 'Shipped',
  'Delivered': 'Delivered',
  'Completed': 'Completed',
  'On Hold': 'On Hold',
  'Cancelled': 'Cancelled'
};
function customerStatusLabel_(internalStatus) {
  return CUSTOMER_STATUS_LABEL.hasOwnProperty(internalStatus) ? CUSTOMER_STATUS_LABEL[internalStatus] : internalStatus;
}

function statusPill_(internalStatus, positive) {
  var label = esc_(customerStatusLabel_(internalStatus));
  var glyph = positive ? '&#10003; ' : '';
  return '<span style="display:inline-block;background:' + BRAND_NAVY + ';color:' + BRAND_WHITE + ';' +
    'font-family:' + BRAND_SANS + ';font-size:12px;font-weight:700;letter-spacing:.02em;' +
    'white-space:nowrap;padding:6px 14px;border-radius:14px;border:1px solid ' + BRAND_BRONZE + ';">' +
    glyph + label + '</span>';
}

function orderDetailsCard_(service, ref, internalStatus, positive) {
  return '' +
    '<tr><td style="padding:0 30px 20px 30px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" ' +
    'style="background:' + BRAND_WHITE + ';border:1px solid ' + BRAND_BRONZE + ';border-radius:10px;">' +
    '<tr><td style="padding:16px 22px 12px 22px;">' +
    '<div style="font-family:' + BRAND_SANS + ';font-size:12px;font-weight:700;letter-spacing:.1em;color:' + BRAND_NAVY + ';' +
    'border-bottom:1px solid ' + BRAND_IVORY_2 + ';padding-bottom:9px;margin-bottom:12px;">ORDER DETAILS</div>' +
    '<!--[if mso]><table role="presentation" width="100%"><tr><td width="40%" style="vertical-align:top;"><![endif]-->' +
    '<div class="od-col" style="display:inline-block;width:38%;vertical-align:top;">' +
    '<div style="font-family:' + BRAND_SANS + ';font-size:10.5px;font-weight:700;letter-spacing:.08em;color:' + BRAND_BRONZE_DK + ';margin-bottom:3px;">SERVICE</div>' +
    '<div style="font-family:' + BRAND_SANS + ';font-size:13.5px;color:' + BRAND_NAVY + ';font-weight:600;">' + esc_(service) + '</div>' +
    '</div>' +
    '<!--[if mso]></td><td width="35%" style="vertical-align:top;"><![endif]-->' +
    '<div class="od-col" style="display:inline-block;width:34%;vertical-align:top;">' +
    '<div style="font-family:' + BRAND_SANS + ';font-size:10.5px;font-weight:700;letter-spacing:.08em;color:' + BRAND_BRONZE_DK + ';margin-bottom:3px;">REFERENCE #</div>' +
    '<div style="font-family:' + BRAND_SANS + ';font-size:13.5px;color:' + BRAND_NAVY + ';font-weight:600;white-space:nowrap;">' + esc_(ref) + '</div>' +
    '</div>' +
    '<!--[if mso]></td><td width="25%" style="vertical-align:top;"><![endif]-->' +
    '<div class="od-col od-status" style="display:inline-block;width:26%;vertical-align:top;">' +
    '<div style="font-family:' + BRAND_SANS + ';font-size:10.5px;font-weight:700;letter-spacing:.08em;color:' + BRAND_BRONZE_DK + ';margin-bottom:5px;">STATUS</div>' +
    statusPill_(internalStatus, positive) +
    '</div>' +
    '<!--[if mso]></td></tr></table><![endif]-->' +
    '</td></tr></table></td></tr>';
}

// rows: array of [label, displayValueHtml, drop]. `drop` must be computed
// by the CALLER from the real underlying amount (e.g. amount === 0), never
// from the formatted display string, so zero-value rows vanish entirely
// instead of printing $0.00.
function infoCard_(title, rows) {
  var kept = rows.filter(function (r) { return !r[2]; });
  if (!kept.length) return '';
  var trs = kept.map(function (r) {
    var label = r[0], value = r[1];
    if (String(value).replace(/<[^>]*>/g, '').length > 40) {
      return '<tr><td style="padding:8px 0;border-bottom:1px solid ' + BRAND_IVORY_2 + ';font-family:' + BRAND_SANS + ';" colspan="2">' +
        '<div style="font-size:11px;font-weight:700;letter-spacing:.06em;color:' + BRAND_BRONZE_DK + ';margin-bottom:5px;">&#9656;&nbsp; ' + esc_(label).toUpperCase() + '</div>' +
        '<div style="font-size:14px;color:' + BRAND_NAVY + ';line-height:1.6;">' + value + '</div></td></tr>';
    }
    return '<tr><td class="ic-label" style="padding:8px 0;border-bottom:1px solid ' + BRAND_IVORY_2 + ';font-family:' + BRAND_SANS + ';' +
      'font-size:13px;color:#5B5248;width:44%;">&#9656;&nbsp; ' + esc_(label) + '</td>' +
      '<td class="ic-value" style="padding:8px 0;border-bottom:1px solid ' + BRAND_IVORY_2 + ';font-family:' + BRAND_SANS + ';' +
      'font-size:13.5px;color:' + BRAND_NAVY + ';font-weight:700;text-align:right;">' + value + '</td></tr>';
  }).join('');
  return '' +
    '<tr><td style="padding:0 30px 20px 30px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" ' +
    'style="border:1px solid ' + BRAND_IVORY_2 + ';border-radius:10px;overflow:hidden;">' +
    '<tr><td style="background:' + BRAND_NAVY + ';padding:10px 20px;">' +
    '<span style="font-family:' + BRAND_SANS + ';color:' + BRAND_WHITE + ';font-size:12px;font-weight:700;letter-spacing:.1em;">' + esc_(title).toUpperCase() + '</span>' +
    '</td></tr>' +
    '<tr><td style="background:' + BRAND_WHITE + ';padding:5px 20px 12px 20px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' + trs + '</table>' +
    '</td></tr></table></td></tr>';
}

function balanceDueBanner_(amount, label) {
  return '' +
    '<tr><td style="padding:0 30px 20px 30px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" ' +
    'style="background:' + BRAND_IVORY_2 + ';border:1px solid ' + BRAND_BRONZE + ';border-radius:10px;">' +
    '<tr><td style="padding:18px 20px;text-align:center;">' +
    '<div style="font-family:' + BRAND_SANS + ';font-size:11px;font-weight:700;letter-spacing:.12em;color:' + BRAND_BRONZE_DK + ';margin-bottom:6px;">' + esc_((label || 'Balance Due')).toUpperCase() + '</div>' +
    '<div style="font-family:' + BRAND_SERIF + ';font-size:30px;color:' + BRAND_NAVY + ';font-weight:bold;">' + money_(amount) + '</div>' +
    '</td></tr></table></td></tr>';
}

function ctaButton_(label, url) {
  if (!isValidHttpsUrl_(url)) return ''; // never render a button to a missing/malformed destination
  return '<tr><td style="padding:2px 30px 22px 30px;text-align:center;">' +
    '<a href="' + esc_(url) + '" style="background:linear-gradient(180deg,#C9A77E,' + BRAND_BRONZE_DK + ');' +
    'color:' + BRAND_NAVY + ';text-decoration:none;font-family:' + BRAND_SANS + ';font-weight:700;font-size:14.5px;' +
    'letter-spacing:.03em;padding:15px 30px;border-radius:6px;display:inline-block;">' +
    esc_(label) + '</a></td></tr>';
}

function replyInstead_(text) {
  return '<tr><td style="padding:0 30px 22px 30px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" ' +
    'style="background:' + BRAND_IVORY_2 + ';border-radius:8px;"><tr><td style="padding:14px 18px;">' +
    '<span style="font-family:' + BRAND_SERIF + ';font-style:italic;color:' + BRAND_BRONZE_DK + ';font-size:13.5px;">Need to respond? </span>' +
    '<span style="font-family:' + BRAND_SANS + ';font-size:13px;color:' + BRAND_NAVY + ';">' + text + '</span>' +
    '</td></tr></table></td></tr>';
}

function internalBadge_() {
  return '<tr><td style="background:#5B5248;padding:7px 30px;text-align:center;">' +
    '<span style="font-family:' + BRAND_SANS + ';font-size:10.5px;font-weight:700;letter-spacing:.14em;color:' + BRAND_IVORY + ';">' +
    'INTERNAL NOTIFICATION &mdash; STAFF ONLY, DO NOT FORWARD TO CUSTOMER</span></td></tr>';
}

// opts: { headline, subtitle, firstName, service, ref, status, positiveStatus,
//         bodyParagraphs: [htmlStrings], infoSections: [[title, rows], ...],
//         balanceDue: number|null, cta: [label, url]|null, replyNote: htmlString|null,
//         internal: bool, preheader: string }
// NOTE: headline/subtitle/bodyParagraphs/infoSections "label"/replyNote are
// developer-authored template copy in the call sites below and may
// legitimately contain entities (&mdash; etc.) — they are NOT re-escaped.
// Any ACTUAL customer-entered value interpolated into them by a call site
// MUST already have been passed through esc_() by that call site before
// being embedded (every call site below does this for every per-row value).
function renderEmail_(opts) {
  var greeting = opts.internal ? 'Team,' : ('Dear ' + esc_(opts.firstName || 'valued client') + ',');
  var bodyHtml = (opts.bodyParagraphs || []).map(function (p) {
    return '<p style="font-family:' + BRAND_SANS + ';font-size:15px;line-height:1.7;color:' + BRAND_NAVY + ';margin:0 0 14px 0;">' + p + '</p>';
  }).join('');
  var orderCard = orderDetailsCard_(opts.service, opts.ref, opts.status, !!opts.positiveStatus);
  var sectionsHtml = (opts.infoSections || []).map(function (s) { return infoCard_(s[0], s[1]); }).join('');
  var balanceHtml = (opts.balanceDue !== undefined && opts.balanceDue !== null) ? balanceDueBanner_(opts.balanceDue, opts.balanceDueLabel) : '';
  var ctaHtml = opts.cta ? ctaButton_(opts.cta[0], opts.cta[1]) : '';
  var replyHtml = opts.replyNote ? replyInstead_(opts.replyNote) : '';
  var internalHtml = opts.internal ? internalBadge_() : '';
  var logoUrl = opts.internal ? LOGO_REVERSED_URL : LOGO_REVERSED_URL; // header is always navy in this design

  return '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<title>' + opts.headline + '</title>' +
    '<style>@media only screen and (max-width:480px){' +
    '.os-cell{display:block !important;width:100% !important;text-align:left !important;padding:5px 0 !important;}' +
    '.od-col{display:block !important;width:100% !important;margin-bottom:10px;}' +
    '.od-status{text-align:left !important;}' +
    '.ic-label{display:block !important;width:100% !important;border-bottom:0 !important;padding-bottom:2px !important;}' +
    '.ic-value{display:block !important;width:100% !important;text-align:left !important;padding-top:0 !important;}' +
    '}</style></head>' +
    '<body style="margin:0;padding:0;background:' + BRAND_IVORY + ';">' +
    '<div style="display:none;max-height:0;overflow:hidden;">' + esc_(opts.preheader || '') + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:' + BRAND_IVORY + ';padding:24px 0;">' +
    '<tr><td align="center">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" ' +
    'style="background:' + BRAND_WHITE + ';max-width:600px;width:100%;border-collapse:collapse;box-shadow:0 2px 10px rgba(10,25,47,0.12);">' +

    '<tr><td style="background:' + BRAND_BRONZE + ';height:4px;line-height:4px;font-size:0;">&nbsp;</td></tr>' +
    internalHtml +

    '<tr><td style="background:linear-gradient(180deg,' + BRAND_NAVY_2 + ',' + BRAND_NAVY + ');padding:20px 30px 6px 30px;text-align:center;">' +
    '<img src="' + logoUrl + '" width="286" alt="Ink &amp; Seal Notary Pros" style="display:block;margin:0 auto 8px auto;max-width:286px;height:auto;">' +
    '<p style="font-family:' + BRAND_SANS + ';font-size:10px;letter-spacing:.13em;color:' + BRAND_BRONZE + ';margin:0 0 14px 0;">' +
    'APOSTILLE&nbsp;&nbsp;|&nbsp;&nbsp;TRANSLATION&nbsp;&nbsp;|&nbsp;&nbsp;REMOTE ONLINE NOTARIZATION</p>' +
    '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto 12px auto;">' +
    '<tr><td style="border-top:1px solid ' + BRAND_BRONZE_DK + ';width:60px;"></td>' +
    '<td style="padding:0 10px;color:' + BRAND_BRONZE + ';font-size:14px;">&#10070;</td>' +
    '<td style="border-top:1px solid ' + BRAND_BRONZE_DK + ';width:60px;"></td></tr></table>' +
    '<h1 style="font-family:' + BRAND_SERIF + ';font-size:23px;color:' + BRAND_WHITE + ';margin:0 0 6px 0;font-weight:normal;">' + opts.headline + '</h1>' +
    '<p style="font-family:' + BRAND_SANS + ';font-size:12px;letter-spacing:.11em;color:' + BRAND_BRONZE + ';margin:0 0 18px 0;">' + String(opts.subtitle || '').toUpperCase() + '</p>' +
    '</td></tr>' +

    '<tr><td style="padding:20px 30px 2px 30px;">' +
    '<p style="font-family:' + BRAND_SERIF + ';font-size:17px;color:' + BRAND_BRONZE_DK + ';margin:0 0 14px 0;font-style:italic;">' + greeting + '</p>' +
    '</td></tr>' +

    orderCard +

    '<tr><td style="padding:0 30px 4px 30px;">' + bodyHtml + '</td></tr>' +

    sectionsHtml + balanceHtml + ctaHtml + replyHtml +

    '<tr><td style="padding:2px 30px 26px 30px;">' +
    '<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-top:1px solid ' + BRAND_BRONZE + ';width:36px;"></td></tr></table>' +
    '<p style="font-family:' + BRAND_SERIF + ';font-size:14.5px;color:' + BRAND_NAVY + ';margin:14px 0 0 0;font-style:italic;">Warm regards,</p>' +
    '<p style="font-family:' + BRAND_SANS + ';font-size:14px;color:' + BRAND_NAVY + ';margin:5px 0 0 0;font-weight:700;">Ink &amp; Seal Notary Pros</p>' +
    '<p style="font-family:' + BRAND_SANS + ';font-size:13px;color:#5B5248;margin:2px 0 0 0;">Client Services Team</p>' +
    '</td></tr>' +

    '<tr><td style="background:' + BRAND_NAVY + ';padding:24px 30px 20px 30px;">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
    '<td class="os-cell" style="font-family:' + BRAND_SANS + ';font-size:11.5px;color:' + BRAND_GRAY + ';text-align:center;padding:3px 8px;">inkandsealpros.com</td>' +
    '<td class="os-cell" style="font-family:' + BRAND_SANS + ';font-size:11.5px;color:' + BRAND_GRAY + ';text-align:center;padding:3px 8px;">info@inkandsealpros.com</td>' +
    '<td class="os-cell" style="font-family:' + BRAND_SANS + ';font-size:11.5px;color:' + BRAND_GRAY + ';text-align:center;padding:3px 8px;">support@inkandsealpros.com</td>' +
    '</tr></table>' +
    '<p style="font-family:' + BRAND_SANS + ';font-size:11px;color:' + BRAND_GRAY + ';margin:12px 0 14px 0;text-align:center;">' +
    'Monday&ndash;Friday: 9:00 AM&ndash;5:00 PM Central Time &nbsp;&middot;&nbsp; Saturday: By Appointment &nbsp;&middot;&nbsp; Sunday: Closed</p>' +
    '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto 12px auto;">' +
    '<tr><td style="border-top:1px solid ' + BRAND_BRONZE_DK + ';width:50px;"></td></tr></table>' +
    '<p style="font-family:' + BRAND_SANS + ';font-size:11px;letter-spacing:.1em;color:' + BRAND_BRONZE + ';margin:0 0 12px 0;text-align:center;">' +
    'PRECISION.&nbsp; PROFESSIONALISM.&nbsp; PEACE OF MIND.</p>' +
    '<p style="font-family:' + BRAND_SANS + ';font-size:11px;color:' + BRAND_GRAY + ';margin:0;text-align:center;">' +
    '<a href="https://inkandsealpros.com/privacy.html" style="color:' + BRAND_GRAY + ';">Privacy Policy</a> &nbsp;|&nbsp; ' +
    '<a href="https://inkandsealpros.com/terms.html" style="color:' + BRAND_GRAY + ';">Terms of Service</a></p>' +
    '</td></tr>' +

    '</table></td></tr></table></body></html>';
}

// Plain-text fallback for clients that strip HTML entirely. Deliberately
// minimal — just enough that the email is legible without any styling.
function renderPlainTextFallback_(opts) {
  var lines = [];
  lines.push(opts.internal ? 'INTERNAL NOTIFICATION — STAFF ONLY' : 'Ink & Seal Notary Pros');
  lines.push(String(opts.headline || '').replace(/<[^>]*>/g, ''));
  lines.push('');
  lines.push((opts.internal ? 'Team,' : 'Dear ' + (opts.firstName || 'valued client') + ','));
  lines.push('Service: ' + opts.service + '   Reference #: ' + opts.ref + '   Status: ' + customerStatusLabel_(opts.status));
  lines.push('');
  (opts.bodyParagraphs || []).forEach(function (p) { lines.push(String(p).replace(/<[^>]*>/g, '')); });
  if (opts.cta) lines.push('\n' + opts.cta[0] + ': ' + opts.cta[1]);
  lines.push('\nWarm regards,\nInk & Seal Notary Pros — Client Services Team');
  lines.push('inkandsealpros.com | info@inkandsealpros.com | support@inkandsealpros.com');
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// Intake confirmations (Request Received) and the shared internal "new
// order" alert — all three real-time submission handlers call these.
// ─────────────────────────────────────────────────────────────────────────────
function notifyInternalRequest_(toAddress, serviceLabel, fullName, requestId, submittedAt, extraRows) {
  var tz = Session.getScriptTimeZone();
  var whenStr = Utilities.formatDate(submittedAt, tz, 'MM/dd/yyyy hh:mm a');
  var rows = [
    ['Name', esc_(fullName || 'Not provided'), false],
    ['Submitted', whenStr, false]
  ].concat(extraRows || []);
  var html = renderEmail_({
    headline: 'New ' + esc_(serviceLabel) + ' Request Received',
    subtitle: 'Internal Order Notification',
    service: serviceLabel, ref: requestId, status: 'New',
    internal: true,
    bodyParagraphs: ['A new ' + esc_(serviceLabel) + ' request has been submitted and requires review.'],
    infoSections: [['Customer', rows]],
    preheader: 'New ' + serviceLabel + ' order requires review.'
  });
  sendZohoMail_(toAddress, 'New ' + serviceLabel + ' Request — ' + requestId, html, {
    service: serviceLabel, requestId: requestId, notificationType: 'Internal: New Order'
  });
}

// Customer-facing "we received your request" confirmation for Apostille and
// Translation (RON has its own variant below, since it also needs to
// explain the BlueNotary hand-off).
function sendServiceConfirmation_(serviceLabel, toAddress, fullName, requestId, submittedAt) {
  if (!toAddress) return;
  var html = renderEmail_({
    headline: 'We&rsquo;ve Received Your Request',
    subtitle: 'Request Confirmation',
    firstName: fullName, service: serviceLabel, ref: requestId, status: 'New',
    bodyParagraphs: [
      'Thank you for choosing Ink &amp; Seal Notary Pros. We&rsquo;ve received your ' + esc_(serviceLabel) + ' request and our team is beginning its review.',
      'You can expect to hear from us with next steps within one business day.'
    ],
    preheader: 'We\u2019ve received your ' + serviceLabel + ' request.'
  });
  sendZohoMail_(toAddress, 'We received your ' + serviceLabel + ' request — ' + requestId, html, {
    service: serviceLabel, requestId: requestId, notificationType: 'Request Received'
  });
}

// RON-specific confirmation — explains that BlueNotary (not this website)
// handles document upload, identity verification, and the session itself.
function sendRonConfirmation_(toAddress, fullName, requestId, submittedAt) {
  if (!toAddress) return;
  var html = renderEmail_({
    headline: 'We&rsquo;ve Received Your Request',
    subtitle: 'Request Confirmation',
    firstName: fullName, service: 'Remote Online Notarization', ref: requestId, status: 'New',
    bodyParagraphs: [
      'Thank you for your Remote Online Notarization request with Ink &amp; Seal Notary Pros. Our team will review your request and send a secure invitation through <strong>BlueNotary</strong>, our RON platform, with instructions to upload your documents, verify your identity, and complete your notarization session.',
      'Please do not reply to this email with documents or identification images &mdash; BlueNotary&rsquo;s secure invitation is the correct place to upload them.'
    ],
    preheader: 'We\u2019ve received your RON request.'
  });
  sendZohoMail_(toAddress, 'We received your RON request — ' + requestId, html, {
    service: 'Remote Online Notarization', requestId: requestId, notificationType: 'Request Received'
  });
}

// Customer-facing Contact acknowledgment — NEW this round (Contact
// previously had no customer-facing email at all, only the internal alert).
function sendContactAcknowledgment_(toAddress, fullName, requestId) {
  if (!toAddress) return;
  var html = renderEmail_({
    headline: 'We&rsquo;ve Received Your Message',
    subtitle: 'Contact Acknowledgment',
    firstName: fullName, service: 'General Inquiry', ref: requestId, status: 'New',
    bodyParagraphs: [
      'Thank you for reaching out to Ink &amp; Seal Notary Pros. We&rsquo;ve received your message and a member of our Client Services team will respond soon.'
    ],
    replyNote: 'Our business hours are Monday&ndash;Friday, 9:00 AM&ndash;5:00 PM Central Time.',
    preheader: 'We\u2019ve received your message.'
  });
  sendZohoMail_(toAddress, 'We received your message — ' + requestId, html, {
    service: 'General Inquiry', requestId: requestId, notificationType: 'Contact Acknowledgment'
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// SHARED payment/quote option lists — used by both Apostille and Translation.
// ─────────────────────────────────────────────────────────────────────────────
var PAYMENT_STATUS_OPTIONS = [
  'Unpaid', 'Invoice Sent', 'Partially Paid', 'Paid', 'Failed',
  'Refund Pending', 'Partially Refunded', 'Refunded'
];
var QUOTE_APPROVAL_OPTIONS = ['Pending', 'Approved', 'Declined', 'Revision Requested'];
var PAYMENT_EXCEPTION_OPTIONS = ['No', 'Yes'];
var SERVICE_SPEED_OPTIONS = ['Standard', 'Rush'];
var DIGITAL_DELIVERY_STATUS_OPTIONS = ['Not Started', 'Sent'];
var PHYSICAL_DELIVERY_STATUS_OPTIONS = ['Not Started', 'Shipped', 'Delivered'];

// Columns shared verbatim by Apostille AND Translation's payment/quote
// system (appended after each sheet's own existing fields). Kept as one
// list so both migrations and both "create tab" functions apply identical
// rules — Apostille and Translation each layer their OWN extra fields on
// top of this shared set.
var SHARED_PAYMENT_COLUMNS = [
  'Quote Details', 'Quote Approval', 'Quote Sent Date', 'Quote Approval Date',
  'Additional Fees', 'Discount', 'Total Amount',
  'Invoice Number', 'Payment Link',
  'Amount Paid', 'Amount Refunded', 'Balance Due',
  'Payment Date', 'Payment Reference', 'Payment Due Date',
  'Payment Exception Approved', 'Payment Exception Reason',
  'Payment Exception Approved By', 'Payment Exception Approval Date',
  'On Hold Reason', 'Cancellation Reason',
  'Last Updated', 'Last Valid Status'
];

// ─────────────────────────────────────────────────────────────────────────────
// APOSTILLE — "Apostille Requests" worksheet. Original 35 columns unchanged
// (order preserved for every existing row); new payment/quote/validation
// fields appended at the end, additive-only.
// ─────────────────────────────────────────────────────────────────────────────
var APOSTILLE_SHEET_NAME = 'Apostille Requests';
var HEADERS = [
  'Request ID',                  'Submission Date/Time',        'Full Name',
  'Email',                       'Phone',                       'State',
  'Preferred Contact Method',    'Destination Country',         'Destination Eligibility',
  'Issuing Jurisdiction',        'Issuing State',                'Document Type',
  'Other Document Type',         'Certified Copy / Original',   'Already Notarized',
  'Corporate Status',            'Academic Document Type',      'Document Count',
  'Review Speed',                'Processing Speed',            'Return Delivery',
  'Estimated Total',             'Documents Provided Later',    'Upload Folder / File Link',
  'Additional Notes',            'Acknowledgment Accepted',     'Acknowledgment Timestamp',
  'Status',
  'Action Required Details',     'Carrier',                      'Tracking Number',
  'Tracking URL',                'Resend Notification',          'Last Notification Type',
  'Last Notification Sent At'
].concat([
  'Quote Amount', 'Payment Status', 'Estimated Completion Date', 'Internal Notes'
]).concat(SHARED_PAYMENT_COLUMNS);

// 17-value status list, confirmed against your existing 12 values (all of
// which already appear here verbatim — no rewrite of existing cell data is
// needed for Apostille).
var APOSTILLE_STATUS_OPTIONS = [
  'New', 'Reviewing', 'Awaiting Documents', 'Documents Received',
  'Action Required', 'Quote Sent', 'Approved', 'Awaiting Payment',
  'Payment Received', 'Processing', 'Submitted for Apostille', 'Apostille Completed',
  'Shipped', 'Delivered', 'Completed', 'On Hold', 'Cancelled'
];

// Statuses that require Payment Status = Paid (or an approved exception)
// before they can be entered — enforced by validateAndCorrectRow_ below.
var APOSTILLE_PAID_GATED_STATUSES = [
  'Processing', 'Submitted for Apostille', 'Apostille Completed',
  'Shipped', 'Delivered', 'Completed'
];

// Forward-only pipeline order for auto-advance comparisons. On Hold /
// Cancelled are deliberately NOT in this list — they're exception states,
// never a pipeline position, and are never auto-advanced into or out of.
var APOSTILLE_PIPELINE_ORDER = [
  'New', 'Reviewing', 'Awaiting Documents', 'Documents Received', 'Action Required',
  'Quote Sent', 'Approved', 'Awaiting Payment', 'Payment Received', 'Processing',
  'Submitted for Apostille', 'Apostille Completed', 'Shipped', 'Delivered', 'Completed'
];

var APOSTILLE_EXTRA_COLUMN_WIDTHS = {
  'Action Required Details': 260, 'Carrier': 110, 'Tracking Number': 160,
  'Tracking URL': 220, 'Resend Notification': 140, 'Last Notification Type': 170,
  'Last Notification Sent At': 170, 'Quote Amount': 130, 'Payment Status': 150,
  'Estimated Completion Date': 170, 'Internal Notes': 260, 'Quote Details': 240,
  'Quote Approval': 150, 'Additional Fees': 130, 'Discount': 110, 'Total Amount': 130,
  'Invoice Number': 150, 'Payment Link': 240, 'Amount Paid': 120, 'Amount Refunded': 130,
  'Balance Due': 120, 'Payment Date': 140, 'Payment Reference': 160, 'Payment Due Date': 150,
  'Payment Exception Approved': 160, 'Payment Exception Reason': 240,
  'Payment Exception Approved By': 190, 'Payment Exception Approval Date': 190,
  'On Hold Reason': 240, 'Cancellation Reason': 240, 'Last Updated': 160, 'Last Valid Status': 160
};

// Columns that must NEVER appear in a customer email, on either operational
// sheet — Internal Notes and the four payment-exception fields.
var NEVER_CUSTOMER_FACING_COLUMNS = [
  'Internal Notes', 'Payment Exception Approved', 'Payment Exception Reason',
  'Payment Exception Approved By', 'Payment Exception Approval Date', 'Assigned Translator'
];

// Columns that must be EDIT-protected (not just kept out of emails) on
// every operational sheet that has them — the four payment-exception
// fields (owner-only approval must not be editable by anyone else) and
// Last Valid Status itself (the validation engine's own source of truth
// for what to revert to; if that cell can be freely edited by anyone, the
// revert guarantee is worthless). Applied to BOTH Apostille and
// Translation — a prior round only protected Translation's sheet.
var EDIT_PROTECTED_COLUMNS = [
  'Last Valid Status', 'Payment Exception Approved', 'Payment Exception Reason',
  'Payment Exception Approved By', 'Payment Exception Approval Date'
];

var FIELD_MAP = {
  'Request ID':                  function (p, m) { return m.requestId;              },
  'Submission Date/Time':        function (p, m) { return m.submittedAt;            },
  'Full Name':                   function (p)    { return p.fullName              || ''; },
  'Email':                       function (p)    { return p.email                 || ''; },
  'Phone':                       function (p)    { return p.phone                 || ''; },
  'State':                       function (p)    { return p.state                 || ''; },
  'Preferred Contact Method':    function (p)    { return p.preferredContactMethod|| ''; },
  'Destination Country':         function (p)    { return p.destinationCountry    || ''; },
  'Destination Eligibility':     function (p)    { return p.destinationEligibility || ''; },
  'Issuing Jurisdiction':        function (p)    { return p.issuingJurisdiction   || ''; },
  'Issuing State':               function (p)    { return p.issuingState          || ''; },
  'Document Type':               function (p)    { return p.documentType          || ''; },
  'Other Document Type':         function (p)    { return p.documentTypeOther     || ''; },
  'Certified Copy / Original':   function (p)    { return p.hasCertifiedOriginal  || ''; },
  'Already Notarized':           function (p)    { return p.isAlreadyNotarized    || ''; },
  'Corporate Status':            function (p)    { return p.corporateStatus       || ''; },
  'Academic Document Type':      function (p)    { return p.academicDocumentType  || ''; },
  'Document Count':              function (p)    { return p.documentCount         || ''; },
  'Review Speed':                function (p, m) { return m.reviewLabel;              },
  'Processing Speed':            function (p, m) { return m.processingLabel;          },
  'Return Delivery':             function (p, m) { return m.deliveryLabel;            },
  'Estimated Total':             function (p)    { var n = parseFloat(p.estimatedTotal); return isNaN(n) ? (p.estimatedTotal || '') : n; },
  'Documents Provided Later':    function (p)    { return p.documentsLater ? 'Yes' : 'No'; },
  'Upload Folder / File Link':   function (p)    { return p.uploadFolderLink      || ''; },
  'Additional Notes':            function (p)    { return p.notes                 || ''; },
  'Acknowledgment Accepted':     function (p)    { return p.ack1 ? 'Yes' : 'No';        },
  'Acknowledgment Timestamp':    function (p, m) { return p.ack1 ? m.submittedAt : '';  },
  'Status':                      function ()     { return 'New';                        },
  'Payment Status':              function ()     { return 'Unpaid';                     },
  'Quote Approval':              function ()     { return 'Pending';                    },
  'Payment Exception Approved':  function ()     { return 'No';                         },
  'Resend Notification':         function ()     { return 'No';                         }
};

// ─────────────────────────────────────────────────────────────────────────────
// RON (Remote Online Notarization) — "RON Requests" worksheet. Request-only.
// Original 24 columns unchanged; 2 new columns appended (minimal, additive)
// so RON can get its own Action Required and Cancellation notifications
// without duplicating BlueNotary's own session/document workflow.
// ─────────────────────────────────────────────────────────────────────────────
var RON_SHEET_NAME = 'RON Requests';
var RON_HEADERS = [
  'Request ID',                  'Submission Date/Time',        'Full Name',
  'Email',                       'Phone',                       'State',
  'Preferred Contact Method',    'Document Type',               'Number of Documents',
  'Number of Notarial Seals',    'Additional Signers',          'Witness Required',
  'Witness Source',              'Preferred Appointment Date',  'Preferred Appointment Time',
  'Time Zone',                   'ASAP Requested',              'Estimated Total',
  'Additional Notes',            'Acknowledgment Accepted',     'Acknowledgment Timestamp',
  'BlueNotary Invitation Sent',  'Payment Status',              'Session Status',
  'Status',
  'Action Required Details',     'Cancellation Reason'
];

var RON_STATUS_OPTIONS = [
  'New', 'Reviewing', 'Ready for Invitation', 'Action Required',
  'Invitation Sent', 'Completed', 'Cancelled'
];

var RON_COLUMN_WIDTHS = {
  'Request ID': 160, 'Submission Date/Time': 150, 'Full Name': 160, 'Email': 200,
  'Phone': 120, 'State': 100, 'Preferred Contact Method': 170, 'Document Type': 180,
  'Number of Documents': 150, 'Number of Notarial Seals': 170, 'Additional Signers': 260,
  'Witness Required': 140, 'Witness Source': 210, 'Preferred Appointment Date': 170,
  'Preferred Appointment Time': 170, 'Time Zone': 120, 'ASAP Requested': 140,
  'Estimated Total': 150, 'Additional Notes': 240, 'Acknowledgment Accepted': 160,
  'Acknowledgment Timestamp': 190, 'BlueNotary Invitation Sent': 170, 'Payment Status': 150,
  'Session Status': 150, 'Status': 130, 'Action Required Details': 260, 'Cancellation Reason': 240
};

// Summarizes the RON form's dynamic additional-signer fields into the
// single "Additional Signers" column. Returns 'None' when signerCount !== 'yes'.
function ronSummarizeSigners_(p) {
  if ((p.signerCount || '').toLowerCase() !== 'yes') return 'None';
  var countLabel = p.addlSignersCount || '';
  var n = countLabel === '4+' ? 4 : (parseInt(countLabel, 10) || 0);
  var parts = [];
  for (var i = 1; i <= n; i++) {
    var name  = p['additionalSigner' + i + 'Name'];
    var email = p['additionalSigner' + i + 'Email'];
    if (name || email) parts.push((name || 'Unnamed signer') + (email ? ' (' + email + ')' : ''));
  }
  return (countLabel || String(n) || '0') + (parts.length ? ' — ' + parts.join('; ') : '');
}

var RON_FIELD_MAP = {
  'Request ID':                 function (p, m) { return m.requestId;             },
  'Submission Date/Time':       function (p, m) { return m.submittedAt;           },
  'Full Name':                  function (p)    { return p.fullName              || ''; },
  'Email':                      function (p)    { return p.email                 || ''; },
  'Phone':                      function (p)    { return p.phone                 || ''; },
  'State':                      function (p)    { return p.signerState           || ''; },
  'Preferred Contact Method':   function (p)    { return p.preferredContactMethod|| ''; },
  'Document Type':              function (p)    { return p.documentType          || ''; },
  'Number of Documents':        function (p)    { return p.numDocs               || ''; },
  'Number of Notarial Seals':   function (p)    { return p.sealCount             || ''; },
  'Additional Signers':         function (p)    { return ronSummarizeSigners_(p);         },
  'Witness Required':           function (p)    { return (p.witnessRequired === 'own' || p.witnessRequired === 'was') ? 'Yes' : 'No'; },
  'Witness Source':             function (p)    {
    return p.witnessRequired === 'own' ? 'Client-Provided'
         : p.witnessRequired === 'was' ? 'Ink & Seal Assistance (+$10)'
         : '';
  },
  'Preferred Appointment Date': function (p)    { return p.asapPreferred ? '' : (p.appointmentDate || ''); },
  'Preferred Appointment Time': function (p)    { return p.asapPreferred ? '' : (p.appointmentTime || ''); },
  'Time Zone':                  function (p)    { return p.timezone              || ''; },
  'ASAP Requested':             function (p)    { return p.asapPreferred ? 'Yes' : 'No'; },
  'Estimated Total':            function (p)    { var n = parseFloat(p.estimatedTotal); return isNaN(n) ? (p.estimatedTotal || '') : n; },
  'Additional Notes':           function (p)    { return p.notes                 || ''; },
  'Acknowledgment Accepted':    function (p)    { return p.ronTermsAck ? 'Yes' : 'No';   },
  'Acknowledgment Timestamp':   function (p, m) { return p.ronTermsAck ? m.submittedAt : ''; },
  'BlueNotary Invitation Sent': function ()     { return 'No';             },
  'Payment Status':             function ()     { return 'Not Started';    },
  'Session Status':             function ()     { return 'Not Scheduled';  },
  'Status':                     function ()     { return 'New';            }
};

// ─────────────────────────────────────────────────────────────────────────────
// CONTACT INQUIRIES — "Contact Inquiries" worksheet. Unchanged this round.
// ─────────────────────────────────────────────────────────────────────────────
var CONTACT_SHEET_NAME = 'Contact Inquiries';
var CONTACT_HEADERS = [
  'Request ID',               'Submission Date/Time',   'Full Name',
  'Email',                     'Phone',                  'Preferred Contact Method',
  'Help Topic',                'Message',                 'Status'
];
var CONTACT_FIELD_MAP = {
  'Request ID':               function (p, m) { return m.requestId;   },
  'Submission Date/Time':     function (p, m) { return m.submittedAt; },
  'Full Name':                 function (p)    { return p.fullName         || ''; },
  'Email':                     function (p)    { return p.email            || ''; },
  'Phone':                     function (p)    { return p.phone            || ''; },
  'Preferred Contact Method':  function (p)    { return p.preferredContact || ''; },
  'Help Topic':                function (p)    { return p.helpTopic        || ''; },
  'Message':                   function (p)    { return p.message          || ''; },
  'Status':                    function ()     { return 'New';                   }
};

// ─────────────────────────────────────────────────────────────────────────────
// TRANSLATION REQUESTS — "Translation Requests" worksheet. Original 32
// columns unchanged EXCEPT the confirmed bug fix: 'Action Required Details'
// never actually existed, even though the status-edit handler referenced
// it — the gate has been permanently closed since this was written. Fixed
// by adding it here. All other new fields are additive at the end.
// ─────────────────────────────────────────────────────────────────────────────
var TRANSLATION_SHEET_NAME = 'Translation Requests';
var TRANSLATION_HEADERS = [
  'Order Number',           'Intake Date',            'Full Name',
  'Email Address',          'Phone Number',           'Source Language',
  'Target Language',        'Document Type',          'Number of Pages',
  'Add-on: Notarization',   'Add-on: Apostille',      'Add-on: Rush',
  'Add-on: Hard Copy',      'Special Instructions',   'Files Uploaded',
  'Estimated Total',        'Status',                 'Quote Amount',
  'Payment Status',         'Drive Folder Link',
  'Translation Type',       'Delivery Method',        'Estimated Completion Date',
  'Assigned Translator',    'Internal Notes',         'Translated Document Link',
  'Carrier',                'Tracking Number',        'Tracking URL',
  'Resend Notification',    'Last Notification Type', 'Last Notification Sent At',
  // ── Confirmed bug fix — this column was referenced by code but never existed ──
  'Action Required Details',
  // ── Translation-specific new fields ──
  'Service Speed', 'Digital Delivery Status', 'Digital Delivery Date',
  'Physical Delivery Status', 'Revision Details'
].concat(SHARED_PAYMENT_COLUMNS);

// 20-value status list. Two legacy values on this sheet — 'Review Pending'
// and 'Ready for Delivery' — do NOT appear in this new list. Per the agreed
// plan, existing cells are NOT rewritten automatically; only the dropdown's
// allowed-choices list is updated going forward. Run reportLegacyStatusValues()
// to see exactly which rows (if any) still hold a legacy value.
var TRANSLATION_STATUS_OPTIONS = [
  'New', 'Reviewing', 'Awaiting Documents', 'Documents Received',
  'Action Required', 'Quote Sent', 'Approved', 'Awaiting Payment',
  'Payment Received', 'Processing', 'In Translation', 'Quality Review',
  'Revision Requested', 'Translation Completed', 'Digital Delivery Sent',
  'Shipped', 'Delivered', 'Completed', 'On Hold', 'Cancelled'
];

var TRANSLATION_PAID_GATED_STATUSES = [
  'Processing', 'In Translation', 'Quality Review', 'Revision Requested',
  'Translation Completed', 'Digital Delivery Sent', 'Shipped', 'Delivered', 'Completed'
];

var TRANSLATION_PIPELINE_ORDER = [
  'New', 'Reviewing', 'Awaiting Documents', 'Documents Received', 'Action Required',
  'Quote Sent', 'Approved', 'Awaiting Payment', 'Payment Received', 'Processing',
  'In Translation', 'Quality Review', 'Revision Requested', 'Translation Completed',
  'Digital Delivery Sent', 'Shipped', 'Delivered', 'Completed'
];

var TRANSLATION_TYPE_OPTIONS = ['Certified', 'Standard'];
var TRANSLATION_DELIVERY_METHOD_OPTIONS = ['Digital Only', 'Physical Only', 'Digital + Physical'];

var TRANSLATION_EXTRA_COLUMN_WIDTHS = {
  'Translation Type': 120, 'Delivery Method': 160, 'Estimated Completion Date': 170,
  'Assigned Translator': 170, 'Internal Notes': 260, 'Translated Document Link': 260,
  'Carrier': 110, 'Tracking Number': 160, 'Tracking URL': 220,
  'Resend Notification': 140, 'Last Notification Type': 170, 'Last Notification Sent At': 170,
  'Action Required Details': 260, 'Service Speed': 120, 'Digital Delivery Status': 160,
  'Digital Delivery Date': 170, 'Physical Delivery Status': 160, 'Revision Details': 260,
  'Quote Details': 240, 'Quote Approval': 150, 'Additional Fees': 130, 'Discount': 110,
  'Total Amount': 130, 'Invoice Number': 150, 'Payment Link': 240, 'Amount Paid': 120,
  'Amount Refunded': 130, 'Balance Due': 120, 'Payment Date': 140, 'Payment Reference': 160,
  'Payment Due Date': 150, 'Payment Exception Approved': 160, 'Payment Exception Reason': 240,
  'Payment Exception Approved By': 190, 'Payment Exception Approval Date': 190,
  'On Hold Reason': 240, 'Cancellation Reason': 240, 'Last Updated': 160, 'Last Valid Status': 160
};

// ─────────────────────────────────────────────────────────────────────────────
// doPost / doGet — unchanged routing.
// ─────────────────────────────────────────────────────────────────────────────
function doPost(e) {
  if (e.postData && e.postData.type === 'application/json') {
    try {
      var jsonBody = JSON.parse(e.postData.contents);
      if (jsonBody.action === 'upload_files') return handleFileUpload(jsonBody);
    } catch (_) { /* invalid JSON — fall through to form handler */ }
  }

  var ep = e.parameter || {};
  var formType = (ep.formType || '').toLowerCase();

  if (formType.indexOf('translation') !== -1) return handleTranslationSubmission(e);
  if (formType === 'ron')                      return handleRonSubmission(e);
  if (formType === 'general-inquiry')          return handleContactSubmission(e);

  return handleApostilleSubmission(e);
}

function doGet() {
  return ContentService
    .createTextOutput('Ink & Seal Notary Pros — script is running.')
    .setMimeType(ContentService.MimeType.TEXT);
}

// ─────────────────────────────────────────────────────────────────────────────
// handleApostilleSubmission — writes to "Apostille Requests".
// ─────────────────────────────────────────────────────────────────────────────
function handleApostilleSubmission(e) {
  try {
    var ssId  = getBusinessOpsSpreadsheetId_();
    var ss    = SpreadsheetApp.openById(ssId);
    var sheet = ss.getSheetByName(APOSTILLE_SHEET_NAME);
    if (!sheet) sheet = createApostilleRequestsTab_(ss);

    var p = e.parameter;
    var submittedAt = new Date();
    var requestId   = generateRequestId();
    var fullName    = (p.fullName || '').trim();

    var reviewLabel = (p.sameDayReview || '').toLowerCase().trim() === 'same-day'
      ? 'Same-Day Review' : 'Standard Review';
    var processingLabel = (p.processingSpeed || '').toLowerCase().trim() === 'rush'
      ? 'Rush Processing' : 'Standard Processing';
    var deliveryRaw   = (p.returnShipping || '').toLowerCase().trim();
    var deliveryLabel = deliveryRaw === 'overnight'      ? 'Overnight'
                       : deliveryRaw === 'international'  ? 'International'
                       : 'USPS Priority';

    var meta = {
      requestId: requestId, submittedAt: submittedAt,
      reviewLabel: reviewLabel, processingLabel: processingLabel,
      deliveryLabel: deliveryLabel
    };

    var headers = getHeaders(sheet);
    sheet.appendRow(headers.map(function (h) {
      return FIELD_MAP.hasOwnProperty(h) ? FIELD_MAP[h](p, meta) : '';
    }));

    Logger.log('handleApostilleSubmission: ' + requestId + ' | ' + fullName);

    notifyInternalRequest_(ORDERS_EMAIL, 'Apostille Coordination', fullName, requestId, submittedAt,
      [['Destination', esc_(p.destinationCountry || 'Not specified'), false]]);
    if (p.email) sendServiceConfirmation_('Apostille Coordination', p.email, fullName, requestId, submittedAt);

    return ContentService
      .createTextOutput(JSON.stringify({ status: 'ok', requestId: requestId, order: requestId }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    Logger.log('handleApostilleSubmission error: ' + err.toString());
    return ContentService
      .createTextOutput(JSON.stringify({ status: 'error', message: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// handleRonSubmission — writes to "RON Requests". Request-only: no file
// upload, no Drive folder.
// ─────────────────────────────────────────────────────────────────────────────
function handleRonSubmission(e) {
  try {
    var ssId  = getBusinessOpsSpreadsheetId_();
    var ss    = SpreadsheetApp.openById(ssId);
    var sheet = ss.getSheetByName(RON_SHEET_NAME);
    if (!sheet) sheet = createRonRequestsTab_(ss);

    var p = e.parameter;
    var submittedAt = new Date();
    var requestId   = generateRonRequestId();
    var fullName    = (p.fullName || '').trim();
    var meta = { requestId: requestId, submittedAt: submittedAt };

    var headers = getHeaders(sheet);
    sheet.appendRow(headers.map(function (h) {
      return RON_FIELD_MAP.hasOwnProperty(h) ? RON_FIELD_MAP[h](p, meta) : '';
    }));

    Logger.log('handleRonSubmission: ' + requestId + ' | ' + fullName);

    notifyInternalRequest_(ORDERS_EMAIL, 'Remote Online Notarization', fullName, requestId, submittedAt,
      [['Document type', esc_(p.documentType || 'Not specified'), false]]);
    if (p.email) sendRonConfirmation_(p.email, fullName, requestId, submittedAt);

    return ContentService
      .createTextOutput(JSON.stringify({ status: 'ok', requestId: requestId, order: requestId }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    Logger.log('handleRonSubmission error: ' + err.toString());
    return ContentService
      .createTextOutput(JSON.stringify({ status: 'error', message: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// handleContactSubmission — writes to "Contact Inquiries". Now sends BOTH
// the internal alert AND a customer-facing acknowledgment (new this round).
// ─────────────────────────────────────────────────────────────────────────────
function handleContactSubmission(e) {
  try {
    var ssId  = getBusinessOpsSpreadsheetId_();
    var ss    = SpreadsheetApp.openById(ssId);
    var sheet = ss.getSheetByName(CONTACT_SHEET_NAME);
    if (!sheet) sheet = createContactInquiriesTab_(ss);

    var p = e.parameter;
    var submittedAt = new Date();
    var requestId   = generateContactRequestId();
    var fullName    = (p.fullName || '').trim();
    var meta = { requestId: requestId, submittedAt: submittedAt };

    var headers = getHeaders(sheet);
    sheet.appendRow(headers.map(function (h) {
      return CONTACT_FIELD_MAP.hasOwnProperty(h) ? CONTACT_FIELD_MAP[h](p, meta) : '';
    }));

    Logger.log('handleContactSubmission: ' + requestId + ' | ' + fullName);

    notifyInternalRequest_(INFO_EMAIL, 'General Inquiry', fullName, requestId, submittedAt,
      [['Help topic', esc_(p.helpTopic || 'Not specified'), false]]);
    if (p.email) sendContactAcknowledgment_(p.email, fullName, requestId);

    return ContentService
      .createTextOutput(JSON.stringify({ status: 'ok', requestId: requestId, order: requestId }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    Logger.log('handleContactSubmission error: ' + err.toString());
    return ContentService
      .createTextOutput(JSON.stringify({ status: 'error', message: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// handleTranslationSubmission — writes to "Translation Requests". Service
// Speed is now derived automatically from the existing Rush add-on at
// intake (per the approved Decision Point #4 — Standard/Rush only, no
// Same-Day tier for Translation).
// ─────────────────────────────────────────────────────────────────────────────
function handleTranslationSubmission(e) {
  try {
    var ssId  = getBusinessOpsSpreadsheetId_();
    var ss    = SpreadsheetApp.openById(ssId);
    var sheet = ss.getSheetByName(TRANSLATION_SHEET_NAME);
    if (!sheet) sheet = createTranslationRequestsTab_(ss);

    var p = e.parameter;
    var tz           = Session.getScriptTimeZone();
    var submittedAt  = new Date();
    var intakeDate   = Utilities.formatDate(submittedAt, tz, 'MM/dd/yyyy hh:mm a');
    var fullName     = (p.fullName || '').trim();
    var orderNum     = (p.orderNumber || '').trim();
    if (!orderNum) orderNum = generateTranslationOrderNumber_();

    var deliveryMethod = p.addonHardCopy ? 'Digital + Physical' : 'Digital Only';
    var serviceSpeed   = p.addonRush ? 'Rush' : 'Standard';

    var headers = getHeaders(sheet);
    var values = {
      'Order Number': orderNum,
      'Intake Date': intakeDate,
      'Full Name': fullName,
      'Email Address': p.email || '',
      'Phone Number': p.phone || '',
      'Source Language': p.sourceLanguage || '',
      'Target Language': p.targetLanguage || '',
      'Document Type': p.documentType || '',
      'Number of Pages': p.numberOfPages || '',
      'Add-on: Notarization': p.addonNotarization ? 'Yes' : '',
      'Add-on: Apostille': p.addonApostille ? 'Yes' : '',
      'Add-on: Rush': p.addonRush ? 'Yes' : '',
      'Add-on: Hard Copy': p.addonHardCopy ? 'Yes' : '',
      'Special Instructions': p.specialInstructions || '',
      'Files Uploaded': p.uploadedFileCount || '0',
      'Estimated Total': p.estimatedTotal ? '$' + p.estimatedTotal : '',
      'Status': 'New',
      'Quote Amount': '',
      'Payment Status': 'Unpaid',
      'Drive Folder Link': p.driveFolderLink || '',
      'Translation Type': 'Certified',
      'Delivery Method': deliveryMethod,
      'Service Speed': serviceSpeed,
      'Digital Delivery Status': 'Not Started',
      'Physical Delivery Status': 'Not Started',
      'Resend Notification': 'No',
      'Quote Approval': 'Pending',
      'Payment Exception Approved': 'No'
    };

    sheet.appendRow(headers.map(function (h) {
      return values.hasOwnProperty(h) ? values[h] : '';
    }));

    Logger.log('handleTranslationSubmission: ' + orderNum + ' | ' + fullName);

    notifyInternalRequest_(ORDERS_EMAIL, 'Certified Translation', fullName, orderNum, submittedAt,
      [['Languages', esc_((p.sourceLanguage || '?') + ' \u2192 ' + (p.targetLanguage || '?')), false]]);
    if (p.email) sendServiceConfirmation_('Certified Translation', p.email, fullName, orderNum, submittedAt);

    return ContentService
      .createTextOutput(JSON.stringify({ status: 'ok', requestId: orderNum, order: orderNum }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    Logger.log('handleTranslationSubmission error: ' + err.toString());
    return ContentService
      .createTextOutput(JSON.stringify({ status: 'error', message: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// handleFileUpload — unchanged from before.
// ─────────────────────────────────────────────────────────────────────────────
function handleFileUpload(p) {
  try {
    var orderNumber    = (p.orderNumber || '').trim();
    var clientName     = (p.clientName  || 'Unknown Client').trim();
    var files          = p.files || [];
    var isTranslation  = orderNumber.indexOf('TR-') === 0;

    var topName   = 'Ink & Seal Notary Pros';
    var topIter   = DriveApp.getFoldersByName(topName);
    var topFolder = topIter.hasNext() ? topIter.next() : DriveApp.createFolder(topName);

    var subfolderName = isTranslation ? 'Translation Requests' : 'Apostille Requests';
    var reqsIter   = topFolder.getFoldersByName(subfolderName);
    var reqsFolder = reqsIter.hasNext() ? reqsIter.next() : topFolder.createFolder(subfolderName);

    var leafName    = orderNumber || clientName;
    var leafIter    = reqsFolder.getFoldersByName(leafName);
    var orderFolder = leafIter.hasNext() ? leafIter.next() : reqsFolder.createFolder(leafName);

    var uploadCount = 0;
    files.forEach(function (f) {
      var dataUrl = f.data || '';
      var m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (!m) return;
      var blob = Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], f.name);
      orderFolder.createFile(blob);
      uploadCount++;
    });

    var folderUrl = orderFolder.getUrl();

    if (orderNumber) {
      try {
        var ssId    = getBusinessOpsSpreadsheetId_();
        var ss      = SpreadsheetApp.openById(ssId);
        var tabName = isTranslation ? TRANSLATION_SHEET_NAME : APOSTILLE_SHEET_NAME;
        var linkCol = isTranslation ? 'Drive Folder Link' : 'Upload Folder / File Link';
        writeFolderLinkToSheet_(ss, tabName, linkCol, orderNumber, folderUrl);
      } catch (writeErr) {
        Logger.log('handleFileUpload: could not write folder link back — ' + writeErr.toString());
      }
    }

    Logger.log('handleFileUpload: order=' + orderNumber + ' client=' + clientName +
               ' isTranslation=' + isTranslation + ' uploads=' + uploadCount + ' url=' + folderUrl);

    return ContentService
      .createTextOutput(JSON.stringify({ success: true, folderLink: folderUrl, uploadCount: uploadCount, skipped: [] }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    Logger.log('handleFileUpload error: ' + err.toString());
    return ContentService
      .createTextOutput(JSON.stringify({ success: false, error: err.toString() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// VALIDATION ENGINE — replaces the earlier e.oldValue-based design. Apps
// Script does not populate e.oldValue for multi-cell edits (e.g. pasting a
// block of rows) or reliably for programmatic writes via the Sheets API, so
// this engine never reads it. Instead, for every row touched by an edit, it
// re-reads that row's CURRENT state (after the edit already landed) and
// asks: is the Status value sitting there right now actually valid given
// the row's current Payment Status / exception flag / delivery fields? This
// makes the same check work identically whether one cell changed, fifty
// were pasted at once, or a script wrote the value directly.
//
// validateAndCorrectRow_() is called:
//   (a) from onBusinessOpsEdit, for every row in the edited range, and
//   (b) from validateAllRows_(), a standalone sweep across an entire sheet
//       — defense-in-depth for edits that never fired onEdit at all (e.g.
//       made while the trigger was temporarily disabled, or via a path
//       Apps Script doesn't consider an "edit").
// ─────────────────────────────────────────────────────────────────────────────
var LAST_VALID_STATUS_COLUMN = 'Last Valid Status';

function rowGetter_(headers, rowVals) {
  return function (name) {
    var idx = headers.indexOf(name);
    return idx === -1 ? '' : rowVals[idx];
  };
}

// Validates + (if needed) corrects ONE row. Returns the row's authoritative
// post-validation { status, paymentStatus } so the caller's notification
// dispatch always acts on what's REALLY in the sheet, never on a value that
// was just reverted.
function validateAndCorrectRow_(sheet, headers, row, cfg) {
  var rowVals = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  var get = rowGetter_(headers, rowVals);

  function setCell(name, val) {
    var idx = headers.indexOf(name);
    if (idx === -1) return;
    sheet.getRange(row, idx + 1).setValue(val);
    rowVals[idx] = val; // keep our local copy in sync for the rest of this pass
  }

  var requestIdColName = cfg.requestIdColumn;
  var emailColName = cfg.emailColumn;
  var requestId = get(requestIdColName);
  var email = get(emailColName);
  var serviceLabel = cfg.serviceLabel;

  var status = String(get('Status') || '').trim();
  var statusBeforeValidation = status;
  var statusReverted = false;
  var paymentStatus = String(get('Payment Status') || '').trim();
  var exceptionApproved = String(get('Payment Exception Approved') || '').trim().toLowerCase() === 'yes';
  var lastValid = String(get(LAST_VALID_STATUS_COLUMN) || '').trim();

  // 1. Validate deposit sanity on every pass — negative amounts, refunds
  //    exceeding what was paid, and discounts exceeding the quote are all
  //    structurally impossible states; auto-correct to the nearest sane
  //    value rather than letting bad math propagate into an email.
  var additionalFees = parseFloat(get('Additional Fees')) || 0;
  var discount = parseFloat(get('Discount')) || 0;
  var quoteAmount = parseFloat(get('Quote Amount')) || 0;
  var amountPaid = parseFloat(get('Amount Paid')) || 0;
  var amountRefunded = parseFloat(get('Amount Refunded')) || 0;

  if (additionalFees < 0) { setCell('Additional Fees', 0); additionalFees = 0; }
  if (discount < 0) { setCell('Discount', 0); discount = 0; }
  var maxDiscount = quoteAmount + additionalFees;
  if (discount > maxDiscount && maxDiscount >= 0) { setCell('Discount', maxDiscount); discount = maxDiscount; }
  if (amountPaid < 0) { setCell('Amount Paid', 0); amountPaid = 0; }
  if (amountRefunded < 0) { setCell('Amount Refunded', 0); amountRefunded = 0; }
  if (amountRefunded > amountPaid) { setCell('Amount Refunded', amountPaid); amountRefunded = amountPaid; }

  var totalAmount = quoteAmount + additionalFees - discount;
  if (totalAmount < 0) totalAmount = 0;
  setCell('Total Amount', totalAmount);

  // Balance Due never reopens on a cancelled order, and never goes negative;
  // refunds are tracked for reporting but don't themselves create a new
  // amount owed.
  var balanceDue = (status === 'Cancelled') ? 0 : Math.max(totalAmount - amountPaid, 0);
  setCell('Balance Due', balanceDue);

  // 2. Paid-but-insufficient auto-correction — never silently claim "Paid"
  //    when the verified amount received doesn't cover the total.
  if (paymentStatus === 'Paid' && totalAmount > 0 && amountPaid < totalAmount) {
    setCell('Payment Status', 'Partially Paid');
    paymentStatus = 'Partially Paid';
    logBlockedNotification_(serviceLabel, requestId, 'Payment Status Auto-Correction', email, 'Blocked',
      'Payment Status was set to Paid but Amount Paid (' + money_(amountPaid) + ') is less than Total Amount (' +
      money_(totalAmount) + '). Auto-corrected to Partially Paid.');
  }

  // 3. Reject/restore any Status currently sitting in a paid-gated stage
  //    without verified payment or an approved exception. This is a REVERT
  //    of the cell itself, not just a blocked email — satisfies "invalid
  //    status transitions must be rejected or restored safely."
  var isPaidEnough = (paymentStatus === 'Paid') || exceptionApproved;
  if (cfg.paidGatedStatuses.indexOf(status) !== -1 && !isPaidEnough) {
    var revertTo = lastValid && cfg.pipelineOrder.indexOf(lastValid) !== -1 ? lastValid : cfg.pipelineOrder[0];
    setCell('Status', revertTo);
    logBlockedNotification_(serviceLabel, requestId, 'Invalid Status Transition', email, 'Blocked',
      'Status "' + status + '" requires Payment Status = Paid or an approved payment exception. ' +
      'Reverted to "' + revertTo + '" (this row\'s last valid status). Blocking the email alone is not ' +
      'enough for a paid-work stage, so the cell itself was restored.');
    status = revertTo;
    statusReverted = true;
  }

  // 4. Translation-only: a "Digital + Physical" order can't reach Completed
  //    until BOTH legs are independently confirmed.
  if (cfg.deliveryBothGate) {
    var deliveryMethod = get('Delivery Method');
    if (status === 'Completed' && deliveryMethod === 'Digital + Physical') {
      var digitalOk = get('Digital Delivery Status') === 'Sent';
      var physicalOk = get('Physical Delivery Status') === 'Delivered';
      if (!digitalOk || !physicalOk) {
        var revertTo2 = lastValid && cfg.pipelineOrder.indexOf(lastValid) !== -1 ? lastValid : cfg.pipelineOrder[0];
        setCell('Status', revertTo2);
        logBlockedNotification_(serviceLabel, requestId, 'Invalid Status Transition', email, 'Blocked',
          'Status "Completed" requires both delivery legs confirmed for a Digital + Physical order ' +
          '(Digital Delivery Status=' + get('Digital Delivery Status') + ', Physical Delivery Status=' +
          get('Physical Delivery Status') + '). Reverted to "' + revertTo2 + '".');
        status = revertTo2;
        statusReverted = true;
      }
    }
  }

  // 5. Record this row's now-confirmed-valid Status so the next edit (of
  //    any kind) has something real to revert to.
  setCell(LAST_VALID_STATUS_COLUMN, status);
  setCell('Last Updated', new Date());

  return {
    status: status, paymentStatus: paymentStatus, get: get, email: email, requestId: requestId,
    statusReverted: statusReverted, statusBeforeValidation: statusBeforeValidation
  };
}

// Forward-only auto-advance: moves Status to targetStatus ONLY if the row's
// current Status is earlier in (or absent from) the pipeline order, and
// NEVER while the row is in an exception state (On Hold / Cancelled) —
// those require a deliberate staff action to leave, never an automatic one.
function autoAdvanceStatusForwardOnly_(sheet, headers, row, pipelineOrder, targetStatus) {
  var rowVals = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  var get = rowGetter_(headers, rowVals);
  var current = String(get('Status') || '').trim();
  if (current === 'On Hold' || current === 'Cancelled') return false;

  var curIdx = pipelineOrder.indexOf(current);
  var targetIdx = pipelineOrder.indexOf(targetStatus);
  if (targetIdx === -1) return false;
  if (curIdx !== -1 && curIdx >= targetIdx) return false; // already at or past this point

  var statusColIdx = headers.indexOf('Status');
  if (statusColIdx === -1) return false;
  sheet.getRange(row, statusColIdx + 1).setValue(targetStatus);
  var lvsIdx = headers.indexOf(LAST_VALID_STATUS_COLUMN);
  if (lvsIdx !== -1) sheet.getRange(row, lvsIdx + 1).setValue(targetStatus);
  return true;
}

var APOSTILLE_VALIDATION_CFG = {
  serviceLabel: 'Apostille Coordination',
  requestIdColumn: 'Request ID', emailColumn: 'Email',
  paidGatedStatuses: APOSTILLE_PAID_GATED_STATUSES,
  pipelineOrder: APOSTILLE_PIPELINE_ORDER,
  deliveryBothGate: false
};
var TRANSLATION_VALIDATION_CFG = {
  serviceLabel: 'Certified Translation',
  requestIdColumn: 'Order Number', emailColumn: 'Email Address',
  paidGatedStatuses: TRANSLATION_PAID_GATED_STATUSES,
  pipelineOrder: TRANSLATION_PIPELINE_ORDER,
  deliveryBothGate: true
};

// Standalone sweep — run manually (or wire to an optional time-based
// trigger of your own choosing; none is installed automatically) to catch
// any row whose current state slipped in without ever firing onEdit at
// all. Pure defense-in-depth; identical logic to the per-edit path above.
function validateAllRows_(sheetName, cfg) {
  var ss = SpreadsheetApp.openById(getBusinessOpsSpreadsheetId_());
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) { Logger.log('validateAllRows_: "' + sheetName + '" not found.'); return; }
  var headers = getHeaders(sheet);
  var lastRow = sheet.getLastRow();
  var checked = 0;
  for (var row = 2; row <= lastRow; row++) {
    var reqIdIdx = headers.indexOf(cfg.requestIdColumn);
    if (reqIdIdx !== -1 && !sheet.getRange(row, reqIdIdx + 1).getValue()) continue; // blank row
    validateAndCorrectRow_(sheet, headers, row, cfg);
    checked++;
  }
  Logger.log('validateAllRows_: checked ' + checked + ' row(s) on "' + sheetName + '".');
}

function validateAllApostilleRows() { validateAllRows_(APOSTILLE_SHEET_NAME, APOSTILLE_VALIDATION_CFG); }
function validateAllTranslationRows() { validateAllRows_(TRANSLATION_SHEET_NAME, TRANSLATION_VALIDATION_CFG); }

// Read-only report — lists any row whose Status is not in the CURRENT
// approved list (e.g. Translation rows still saying "Review Pending" or
// "Ready for Delivery" from before this round). Changes nothing; just logs.
function reportLegacyStatusValues() {
  var ss = SpreadsheetApp.openById(getBusinessOpsSpreadsheetId_());
  [
    { name: APOSTILLE_SHEET_NAME, idCol: 'Request ID', options: APOSTILLE_STATUS_OPTIONS },
    { name: TRANSLATION_SHEET_NAME, idCol: 'Order Number', options: TRANSLATION_STATUS_OPTIONS }
  ].forEach(function (cfg) {
    var sheet = ss.getSheetByName(cfg.name);
    if (!sheet) return;
    var headers = getHeaders(sheet);
    var statusIdx = headers.indexOf('Status');
    var idIdx = headers.indexOf(cfg.idCol);
    if (statusIdx === -1 || idIdx === -1) return;
    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return;
    var vals = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
    var found = [];
    vals.forEach(function (r) {
      var status = String(r[statusIdx] || '').trim();
      if (status && cfg.options.indexOf(status) === -1) {
        found.push(r[idIdx] + ' — "' + status + '"');
      }
    });
    if (found.length) {
      Logger.log(cfg.name + ': ' + found.length + ' row(s) with a legacy Status value requiring manual review:');
      found.forEach(function (line) { Logger.log('  ' + line); });
    } else {
      Logger.log(cfg.name + ': no legacy Status values found — every row already matches the current approved list.');
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// onBusinessOpsEdit — INSTALLABLE "on edit" trigger (see
// createBusinessOpsEditTrigger below). Still the ONLY installed trigger.
//
// Iterates every (row, column) actually touched by e.range — not just a
// single assumed cell — so a multi-cell paste is handled the same way a
// single-cell edit always was. For Apostille/Translation rows, the
// validation engine runs once per row BEFORE any notification dispatch, so
// a dispatch always acts on the row's confirmed-valid current state.
// ─────────────────────────────────────────────────────────────────────────────
function onBusinessOpsEdit(e) {
  try {
    var sheet = e.range.getSheet();
    var sheetName = sheet.getName();
    var startRow = e.range.getRow();
    var numRows = e.range.getNumRows();
    var startCol = e.range.getColumn();
    var numCols = e.range.getNumColumns();

    if (sheetName !== RON_SHEET_NAME && sheetName !== APOSTILLE_SHEET_NAME && sheetName !== TRANSLATION_SHEET_NAME) return;

    var headers = getHeaders(sheet);
    var cfg = sheetName === APOSTILLE_SHEET_NAME ? APOSTILLE_VALIDATION_CFG
            : sheetName === TRANSLATION_SHEET_NAME ? TRANSLATION_VALIDATION_CFG
            : null;

    for (var r = 0; r < numRows; r++) {
      var row = startRow + r;
      if (row < 2) continue; // header row

      var validation = null;
      if (cfg) {
        validation = validateAndCorrectRow_(sheet, headers, row, cfg);
      }

      // Re-read the current values of exactly the columns this edit
      // touched, AFTER validation has had a chance to revert anything —
      // so a dispatch never fires off a value that was just rejected.
      var rowValsNow = sheet.getRange(row, 1, 1, headers.length).getValues()[0];

      for (var c = 0; c < numCols; c++) {
        var col = startCol + c;
        if (col < 1 || col > headers.length) continue;
        var colName = headers[col - 1];
        var currentValue = String(rowValsNow[col - 1] == null ? '' : rowValsNow[col - 1]).trim();

        if (sheetName === RON_SHEET_NAME) {
          handleRonStatusEdit_(sheet, headers, row, colName, currentValue);
        } else if (sheetName === APOSTILLE_SHEET_NAME) {
          handleApostilleStatusEdit_(sheet, headers, row, colName, currentValue, validation);
        } else if (sheetName === TRANSLATION_SHEET_NAME) {
          handleTranslationStatusEdit_(sheet, headers, row, colName, currentValue, validation);
        }
      }
    }
  } catch (err) {
    Logger.log('onBusinessOpsEdit error: ' + err.toString());
  }
}

// Parses a Google Drive share URL, grants VIEW access to the given email
// address specifically (not "anyone with the link"), and returns the file's
// URL.
function shareDriveFileWithCustomer_(driveUrl, customerEmail) {
  var m = String(driveUrl).match(/\/d\/([a-zA-Z0-9_-]{10,})/) || String(driveUrl).match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (!m) return { success: false, error: 'Could not parse a Drive file ID from "Translated Document Link"' };
  try {
    var file = DriveApp.getFileById(m[1]);
    file.addViewer(customerEmail);
    return { success: true, url: file.getUrl() };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

// RON's two original status emails plus the two new ones (Action Required,
// Cancellation) — still simple enough that the full dedup-guard/validation
// engine used by Apostille/Translation hasn't been retrofitted onto RON;
// BlueNotary's own session/payment workflow is untouched either way.
function handleRonStatusEdit_(sheet, headers, row, colName, newValue) {
  var rowVals = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  var get = rowGetter_(headers, rowVals);
  var requestId = get('Request ID');
  var email     = get('Email');
  var fullName  = get('Full Name');
  if (!requestId || !email) return;

  if (colName === 'BlueNotary Invitation Sent' && newValue === 'Yes') {
    var html = renderEmail_({
      headline: 'Your Notarization Session Is Scheduled', subtitle: 'Remote Online Notarization',
      firstName: fullName, service: 'Remote Online Notarization', ref: requestId, status: 'New',
      bodyParagraphs: ['We&rsquo;ve sent your secure BlueNotary invitation. Check your inbox (and spam folder) for an email from BlueNotary with instructions to upload your documents, verify your identity, and complete your notarization session.'],
      replyNote: 'BlueNotary handles identity verification, signing and your official session record. Contact support@inkandsealpros.com with scheduling questions.',
      preheader: 'Your BlueNotary invitation is on its way.'
    });
    sendZohoMail_(email, 'Your BlueNotary invitation is on its way — ' + requestId, html, {
      service: 'Remote Online Notarization', requestId: requestId, notificationType: 'BlueNotary Invitation Sent'
    });

  } else if (colName === 'Status' && newValue === 'Action Required') {
    var details = get('Action Required Details');
    if (!details) {
      logBlockedNotification_('Remote Online Notarization', requestId, 'Action Required', email, 'Blocked',
        '"Action Required Details" is empty.');
      return;
    }
    var html2 = renderEmail_({
      headline: 'Action Required: Your Notary Session', subtitle: 'Additional Information Needed',
      firstName: fullName, service: 'Remote Online Notarization', ref: requestId, status: 'Action Required',
      bodyParagraphs: ['We need some additional information before your scheduled session can proceed.'],
      infoSections: [['What We Need From You', [["What's needed", esc_(details), false]]]],
      replyNote: 'Reply to this email or contact support@inkandsealpros.com so we can confirm before your scheduled time.',
      preheader: 'We need a bit more information before your session.'
    });
    sendZohoMail_(email, 'Action needed on your notary session — ' + requestId, html2, {
      service: 'Remote Online Notarization', requestId: requestId, notificationType: 'Action Required'
    });

  } else if (colName === 'Status' && newValue === 'Cancelled') {
    var reason = get('Cancellation Reason');
    if (!reason) {
      logBlockedNotification_('Remote Online Notarization', requestId, 'Cancelled', email, 'Blocked',
        '"Cancellation Reason" is empty.');
      return;
    }
    var html3 = renderEmail_({
      headline: 'Your Notary Session Has Been Cancelled', subtitle: 'Session Cancelled',
      firstName: fullName, service: 'Remote Online Notarization', ref: requestId, status: 'Cancelled',
      bodyParagraphs: ['Your scheduled remote online notarization session has been cancelled.'],
      infoSections: [['Details', [['Reason', esc_(reason), false]]]],
      replyNote: 'To reschedule, reply to this email or contact support@inkandsealpros.com.',
      preheader: 'Your notary session has been cancelled.'
    });
    sendZohoMail_(email, 'Your notary session has been cancelled — ' + requestId, html3, {
      service: 'Remote Online Notarization', requestId: requestId, notificationType: 'Cancelled'
    });

  } else if (colName === 'Session Status' && newValue === 'Completed') {
    var html4 = renderEmail_({
      headline: 'Your Notarization Session Is Complete', subtitle: 'Session Completed', positiveStatus: true,
      firstName: fullName, service: 'Remote Online Notarization', ref: requestId, status: 'Completed',
      bodyParagraphs: ['Your Remote Online Notarization session is complete. Your notarized documents and session record are maintained securely through BlueNotary.'],
      preheader: 'Your notarization session is complete.'
    });
    sendZohoMail_(email, 'Your notarization session is complete — ' + requestId, html4, {
      service: 'Remote Online Notarization', requestId: requestId, notificationType: 'Session Completed'
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// handleApostilleStatusEdit_ — full v4-branded notification matrix for the
// Apostille pipeline. `validation` is the object returned by
// validateAndCorrectRow_ for this row this pass (or null if this sheet
// wasn't validated, which never happens for Apostille via onBusinessOpsEdit,
// but the parameter stays optional so this function can also be called
// directly from a console/test run without the validation engine).
// ─────────────────────────────────────────────────────────────────────────────
function handleApostilleStatusEdit_(sheet, headers, row, colName, newValue, validation) {
  var rowVals = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  var get = rowGetter_(headers, rowVals);
  var requestId = get('Request ID');
  var email     = get('Email');
  var fullName  = get('Full Name');
  if (!requestId || !email) return;

  var SERVICE = 'Apostille Coordination';

  function send(notificationType, subject, emailOpts) {
    if (!shouldSendNotification_(sheet, headers, row, notificationType)) return;
    var html = renderEmail_(emailOpts);
    var result = sendZohoMail_(email, subject, html, { service: SERVICE, requestId: requestId, notificationType: notificationType });
    if (result.success) recordNotificationSent_(sheet, headers, row, notificationType);
  }

  // A Status edit that the validation engine just reverted is a no-op from
  // the customer's perspective — already logged there, nothing to dispatch.
  if (colName === 'Status' && validation && validation.statusReverted) return;

  var quoteAmount = parseFloat(get('Quote Amount')) || 0;
  var totalAmount = parseFloat(get('Total Amount')) || 0;
  var balanceDue  = parseFloat(get('Balance Due')) || 0;
  var amountPaid  = parseFloat(get('Amount Paid')) || 0;

  if (colName === 'Status' && newValue === 'Documents Received') {
    send('Documents Received', 'We\u2019ve received your documents — ' + requestId, {
      headline: 'Documents Received', subtitle: 'Apostille Coordination', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Documents Received',
      bodyParagraphs: ['We&rsquo;ve received your documents and our team is beginning review.'],
      preheader: 'Your documents have been received.'
    });

  } else if (colName === 'Status' && newValue === 'Action Required') {
    var details = get('Action Required Details');
    if (!details) { logBlockedNotification_(SERVICE, requestId, 'Action Required', email, 'Blocked', '"Action Required Details" is empty.'); return; }
    send('Action Required', 'Action needed on your apostille request — ' + requestId, {
      headline: 'Action Required', subtitle: 'Additional Information Needed',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Action Required',
      bodyParagraphs: ['We need some additional information before we can continue processing your request.'],
      infoSections: [['What We Need From You', [["What's needed", esc_(details), false]]]],
      replyNote: 'Reply to this email or contact support@inkandsealpros.com.',
      preheader: 'We need more information to continue.'
    });

  } else if (colName === 'Status' && newValue === 'Quote Sent') {
    if (quoteAmount <= 0) { logBlockedNotification_(SERVICE, requestId, 'Quote Sent', email, 'Blocked', '"Quote Amount" is missing or zero.'); return; }
    if (!get('Quote Sent Date')) sheet.getRange(row, headers.indexOf('Quote Sent Date') + 1).setValue(new Date());
    var quoteDetails = get('Quote Details');
    send('Quote Sent', 'Your apostille quote is ready — ' + requestId, {
      headline: 'Your Quote Is Ready', subtitle: 'Review &amp; Approve',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Quote Sent',
      bodyParagraphs: ['Thank you for your patience. We&rsquo;ve prepared your quote below. Once approved, we&rsquo;ll send a secure invoice to complete payment.'],
      infoSections: [['Quote Summary', [
        ['Quote Amount', money_(quoteAmount), false],
        ['Details', esc_(quoteDetails), !quoteDetails]
      ]]],
      replyNote: 'To approve, reply to this email or contact support@inkandsealpros.com — we\u2019ll confirm and send your invoice.',
      preheader: 'Your apostille quote is ready for review.'
    });

  } else if (colName === 'Quote Approval' && newValue === 'Approved') {
    if (!get('Quote Approval Date')) sheet.getRange(row, headers.indexOf('Quote Approval Date') + 1).setValue(new Date());
    autoAdvanceStatusForwardOnly_(sheet, headers, row, APOSTILLE_PIPELINE_ORDER, 'Approved');
    send('Quote Approved', 'Your quote has been approved — ' + requestId, {
      headline: 'Quote Approved', subtitle: 'Thank You', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Approved',
      bodyParagraphs: ['Thank you for approving your quote. We&rsquo;ll send a secure invoice shortly so you can complete payment and we can begin processing.'],
      preheader: 'Your quote has been approved.'
    });

  } else if (colName === 'Status' && newValue === 'Awaiting Payment') {
    var invoiceNumber = get('Invoice Number');
    var paymentLink = get('Payment Link');
    if (!invoiceNumber || !isValidHttpsUrl_(paymentLink) || totalAmount <= 0) {
      logBlockedNotification_(SERVICE, requestId, 'Awaiting Payment', email, 'Blocked',
        'Missing Invoice Number, a valid Payment Link, or Total Amount — will not send a payment request without complete, verified invoice info.');
      return;
    }
    if (!get('Payment Due Date')) {
      var due = new Date(); due.setDate(due.getDate() + 7);
      sheet.getRange(row, headers.indexOf('Payment Due Date') + 1).setValue(due);
    }
    send('Awaiting Payment', 'Your invoice is ready — ' + requestId, {
      headline: 'Your Invoice Is Ready', subtitle: 'Payment Requested',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Awaiting Payment',
      bodyParagraphs: ['Your invoice is ready for payment. Please use the secure link below to complete your payment and keep your order moving.'],
      infoSections: [['Invoice', [['Invoice Number', esc_(invoiceNumber), false]]]],
      balanceDue: totalAmount,
      cta: ['Pay Invoice Securely', paymentLink],
      preheader: 'Your invoice is ready for payment.'
    });

  } else if (colName === 'Payment Status' && newValue === 'Paid') {
    if (totalAmount > 0 && amountPaid < totalAmount) return; // validation engine already auto-corrected this cell to Partially Paid this same pass
    autoAdvanceStatusForwardOnly_(sheet, headers, row, APOSTILLE_PIPELINE_ORDER, 'Payment Received');
    send('Payment Received', 'Payment received — ' + requestId, {
      headline: 'Payment Received', subtitle: 'Thank You', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Payment Received',
      bodyParagraphs: ['We&rsquo;ve received your payment in full. Your apostille order is now moving into processing.'],
      infoSections: [['Payment Summary', [
        ['Amount Paid', money_(amountPaid), false],
        ['Payment Date', get('Payment Date') ? String(get('Payment Date')) : '', !get('Payment Date')],
        ['Payment Reference', esc_(get('Payment Reference')), !get('Payment Reference')]
      ]]],
      preheader: 'We\u2019ve received your payment.'
    });

  } else if (colName === 'Payment Status' && newValue === 'Partially Paid') {
    send('Partial Payment Received', 'We\u2019ve received your partial payment — ' + requestId, {
      headline: 'Partial Payment Received', subtitle: 'Balance Remaining',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Payment Received',
      bodyParagraphs: ['Thank you &mdash; we&rsquo;ve received a partial payment on your order. The remaining balance is shown below.'],
      infoSections: [['Payment Summary', [['Amount Paid', money_(amountPaid), false]]]],
      balanceDue: balanceDue,
      cta: isValidHttpsUrl_(get('Payment Link')) ? ['Pay Remaining Balance', get('Payment Link')] : null,
      preheader: 'We\u2019ve received a partial payment.'
    });

  } else if (colName === 'Status' && newValue === 'Processing') {
    send('Processing', 'Your apostille order is in progress — ' + requestId, {
      headline: 'Your Order Is In Progress', subtitle: 'Processing',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Processing',
      bodyParagraphs: ['Your apostille order is now being processed. We&rsquo;ll notify you as soon as there&rsquo;s an update.'],
      preheader: 'Your apostille order is now processing.'
    });

  } else if (colName === 'Status' && newValue === 'On Hold') {
    var holdReason = get('On Hold Reason');
    if (!holdReason) { logBlockedNotification_(SERVICE, requestId, 'On Hold', email, 'Blocked', '"On Hold Reason" is empty.'); return; }
    send('On Hold', 'Your order is on hold — ' + requestId, {
      headline: 'Your Order Is On Hold', subtitle: 'Temporary Hold',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'On Hold',
      bodyParagraphs: ['Your order has been placed on hold.'],
      infoSections: [['Details', [['Reason', esc_(holdReason), false]]]],
      replyNote: 'Reply to this email or contact support@inkandsealpros.com with any questions.',
      preheader: 'Your order is temporarily on hold.'
    });

  } else if (colName === 'Status' && newValue === 'Cancelled') {
    var cancelReason = get('Cancellation Reason');
    if (!cancelReason) { logBlockedNotification_(SERVICE, requestId, 'Cancelled', email, 'Blocked', '"Cancellation Reason" is empty.'); return; }
    send('Cancelled', 'Your order has been cancelled — ' + requestId, {
      headline: 'Your Order Has Been Cancelled', subtitle: 'Order Cancelled',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Cancelled',
      bodyParagraphs: ['Your apostille order has been cancelled.'],
      infoSections: [['Details', [
        ['Reason', esc_(cancelReason), false],
        ['Amount Refunded', money_(get('Amount Refunded')), !(parseFloat(get('Amount Refunded')) > 0)]
      ]]],
      replyNote: 'Questions? Contact support@inkandsealpros.com.',
      preheader: 'Your order has been cancelled.'
    });

  } else if (colName === 'Status' && newValue === 'Shipped') {
    var carrier = get('Carrier'); var tracking = get('Tracking Number');
    if (!carrier || !tracking) { logBlockedNotification_(SERVICE, requestId, 'Shipped', email, 'Blocked', 'Missing Carrier or Tracking Number.'); return; }
    var trackingUrl = buildTrackingUrl_(carrier, tracking, get('Tracking URL'));
    if (trackingUrl) sheet.getRange(row, headers.indexOf('Tracking URL') + 1).setValue(trackingUrl);
    send('Shipped', 'Your documents have shipped — ' + requestId, {
      headline: 'Your Documents Have Shipped', subtitle: 'On The Way', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Shipped',
      bodyParagraphs: ['Your completed documents are on their way.'],
      infoSections: [['Shipping Details', [['Carrier', esc_(carrier), false], ['Tracking Number', esc_(tracking), false]]]],
      cta: trackingUrl ? ['Track Your Shipment', trackingUrl] : null,
      preheader: 'Your documents have shipped.'
    });

  } else if (colName === 'Status' && newValue === 'Delivered') {
    if (!get('Tracking Number')) { logBlockedNotification_(SERVICE, requestId, 'Delivered', email, 'Blocked', 'No prior Shipped/Tracking Number on file.'); return; }
    send('Delivered', 'Your documents have been delivered — ' + requestId, {
      headline: 'Your Documents Have Been Delivered', subtitle: 'Delivered', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Delivered',
      bodyParagraphs: ['Your completed documents have been delivered. Thank you for choosing Ink &amp; Seal Notary Pros.'],
      preheader: 'Your documents have been delivered.'
    });

  } else if (colName === 'Status' && newValue === 'Completed') {
    send('Completed', 'Your order is complete — ' + requestId, {
      headline: 'Your Order Is Complete', subtitle: 'Thank You', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Completed',
      bodyParagraphs: ['Your apostille order is now complete. Thank you for trusting Ink &amp; Seal Notary Pros with your documents.'],
      preheader: 'Your order is complete.'
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// handleTranslationStatusEdit_ — full v4-branded notification matrix for
// Translation. Two confirmed bugs from the prior version are fixed here:
// (1) "Action Required Details" now actually exists as a column (see
// TRANSLATION_HEADERS above), so that gate is no longer permanently closed;
// (2) "Quality Review" no longer sends a customer-facing email — per the
// agreed decision it's an internal-only pipeline stage, like "Reviewing"
// already was.
// ─────────────────────────────────────────────────────────────────────────────
function handleTranslationStatusEdit_(sheet, headers, row, colName, newValue, validation) {
  var rowVals = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  var get = rowGetter_(headers, rowVals);
  var requestId = get('Order Number');
  var email     = get('Email Address');
  var fullName  = get('Full Name');
  if (!requestId || !email) return;

  var SERVICE = 'Certified Translation';

  function send(notificationType, subject, emailOpts) {
    if (!shouldSendNotification_(sheet, headers, row, notificationType)) return;
    var html = renderEmail_(emailOpts);
    var result = sendZohoMail_(email, subject, html, { service: SERVICE, requestId: requestId, notificationType: notificationType });
    if (result.success) recordNotificationSent_(sheet, headers, row, notificationType);
  }

  if (colName === 'Status' && validation && validation.statusReverted) return;

  var quoteAmount = parseFloat(get('Quote Amount')) || 0;
  var totalAmount = parseFloat(get('Total Amount')) || 0;
  var balanceDue  = parseFloat(get('Balance Due')) || 0;
  var amountPaid  = parseFloat(get('Amount Paid')) || 0;
  var deliveryMethod = get('Delivery Method');
  var etaLine = get('Estimated Completion Date') ? String(get('Estimated Completion Date')) : '';

  if (colName === 'Status' && newValue === 'Documents Received') {
    send('Documents Received', 'We\u2019ve received your documents — ' + requestId, {
      headline: 'Documents Received', subtitle: 'Certified Translation', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Documents Received',
      bodyParagraphs: ['We&rsquo;ve received your documents and our team is beginning review.'],
      preheader: 'Your documents have been received.'
    });

  } else if (colName === 'Status' && newValue === 'Action Required') {
    var details = get('Action Required Details');
    if (!details) { logBlockedNotification_(SERVICE, requestId, 'Action Required', email, 'Blocked', '"Action Required Details" is empty.'); return; }
    send('Action Required', 'Action needed on your translation order — ' + requestId, {
      headline: 'Action Required', subtitle: 'Additional Information Needed',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Action Required',
      bodyParagraphs: ['We need some additional information before we can continue processing your order.'],
      infoSections: [['What We Need From You', [["What's needed", esc_(details), false]]]],
      replyNote: 'Reply to this email or contact support@inkandsealpros.com.',
      preheader: 'We need more information to continue.'
    });

  } else if (colName === 'Status' && newValue === 'Quote Sent') {
    if (quoteAmount <= 0) { logBlockedNotification_(SERVICE, requestId, 'Quote Sent', email, 'Blocked', '"Quote Amount" is missing or zero.'); return; }
    if (!get('Quote Sent Date')) sheet.getRange(row, headers.indexOf('Quote Sent Date') + 1).setValue(new Date());
    var quoteDetails = get('Quote Details');
    send('Quote Sent', 'Your translation quote is ready — ' + requestId, {
      headline: 'Your Quote Is Ready', subtitle: 'Review &amp; Approve',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Quote Sent',
      bodyParagraphs: ['Thank you for your patience. We&rsquo;ve prepared your quote below. Once approved, we&rsquo;ll send a secure invoice to complete payment.'],
      infoSections: [['Quote Summary', [
        ['Quote Amount', money_(quoteAmount), false],
        ['Details', esc_(quoteDetails), !quoteDetails]
      ]]],
      replyNote: 'To approve, reply to this email or contact support@inkandsealpros.com — we\u2019ll confirm and send your invoice.',
      preheader: 'Your translation quote is ready for review.'
    });

  } else if (colName === 'Quote Approval' && newValue === 'Approved') {
    if (!get('Quote Approval Date')) sheet.getRange(row, headers.indexOf('Quote Approval Date') + 1).setValue(new Date());
    autoAdvanceStatusForwardOnly_(sheet, headers, row, TRANSLATION_PIPELINE_ORDER, 'Approved');
    send('Quote Approved', 'Your quote has been approved — ' + requestId, {
      headline: 'Quote Approved', subtitle: 'Thank You', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Approved',
      bodyParagraphs: ['Thank you for approving your quote. We&rsquo;ll send a secure invoice shortly so you can complete payment and we can begin translation.'],
      preheader: 'Your quote has been approved.'
    });

  } else if (colName === 'Status' && newValue === 'Awaiting Payment') {
    var invoiceNumber = get('Invoice Number');
    var paymentLink = get('Payment Link');
    if (!invoiceNumber || !isValidHttpsUrl_(paymentLink) || totalAmount <= 0) {
      logBlockedNotification_(SERVICE, requestId, 'Awaiting Payment', email, 'Blocked',
        'Missing Invoice Number, a valid Payment Link, or Total Amount.');
      return;
    }
    if (!get('Payment Due Date')) {
      var due = new Date(); due.setDate(due.getDate() + 7);
      sheet.getRange(row, headers.indexOf('Payment Due Date') + 1).setValue(due);
    }
    send('Awaiting Payment', 'Your invoice is ready — ' + requestId, {
      headline: 'Your Invoice Is Ready', subtitle: 'Payment Requested',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Awaiting Payment',
      bodyParagraphs: ['Your invoice is ready for payment. Please use the secure link below to complete your payment and keep your order moving.'],
      infoSections: [['Invoice', [['Invoice Number', esc_(invoiceNumber), false]]]],
      balanceDue: totalAmount,
      cta: ['Pay Invoice Securely', paymentLink],
      preheader: 'Your invoice is ready for payment.'
    });

  } else if (colName === 'Payment Status' && newValue === 'Paid') {
    if (totalAmount > 0 && amountPaid < totalAmount) return;
    autoAdvanceStatusForwardOnly_(sheet, headers, row, TRANSLATION_PIPELINE_ORDER, 'Payment Received');
    send('Payment Received', 'Payment received — ' + requestId, {
      headline: 'Payment Received', subtitle: 'Thank You', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Payment Received',
      bodyParagraphs: ['We&rsquo;ve received your payment in full. Your translation order is now moving into progress.'],
      infoSections: [['Payment Summary', [
        ['Amount Paid', money_(amountPaid), false],
        ['Payment Reference', esc_(get('Payment Reference')), !get('Payment Reference')]
      ]]],
      preheader: 'We\u2019ve received your payment.'
    });

  } else if (colName === 'Payment Status' && newValue === 'Partially Paid') {
    send('Partial Payment Received', 'We\u2019ve received your partial payment — ' + requestId, {
      headline: 'Partial Payment Received', subtitle: 'Balance Remaining',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Payment Received',
      bodyParagraphs: ['Thank you &mdash; we&rsquo;ve received a partial payment on your order. The remaining balance is shown below.'],
      infoSections: [['Payment Summary', [['Amount Paid', money_(amountPaid), false]]]],
      balanceDue: balanceDue,
      cta: isValidHttpsUrl_(get('Payment Link')) ? ['Pay Remaining Balance', get('Payment Link')] : null,
      preheader: 'We\u2019ve received a partial payment.'
    });

  } else if (colName === 'Status' && newValue === 'Processing') {
    send('Processing', 'Your translation order is in progress — ' + requestId, {
      headline: 'Your Order Is In Progress', subtitle: 'Processing',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Processing',
      bodyParagraphs: ['Your translation order is now being processed.'],
      preheader: 'Your translation order is now processing.'
    });

  } else if (colName === 'Status' && newValue === 'In Translation') {
    send('In Translation', 'Your documents are being translated — ' + requestId, {
      headline: 'Translation In Progress', subtitle: 'In Translation',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'In Translation',
      bodyParagraphs: ['Your documents are now being translated by our team.' + (etaLine ? ' Estimated completion: ' + esc_(etaLine) + '.' : '')],
      preheader: 'Your documents are being translated.'
    });

  // Quality Review is a deliberate internal-only stage — no customer email,
  // matching Apostille's "Reviewing"/"Submitted for Apostille" pattern.

  } else if (colName === 'Status' && newValue === 'Revision Requested') {
    var revisionDetails = get('Revision Details');
    send('Revision Requested', 'A revision is needed on your translation — ' + requestId, {
      headline: 'Revision In Progress', subtitle: 'Quality Review',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Revision Requested',
      bodyParagraphs: ['During quality review we identified a revision our team is correcting before delivery. No action is needed from you.'],
      infoSections: revisionDetails ? [['Details', [['Notes', esc_(revisionDetails), false]]]] : [],
      preheader: 'A quick revision is in progress.'
    });

  } else if (colName === 'Status' && newValue === 'Translation Completed') {
    send('Translation Completed', 'Your translation is complete — ' + requestId, {
      headline: 'Your Translation Is Complete', subtitle: 'Preparing Delivery', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Translation Completed',
      bodyParagraphs: ['Your certified translation is complete and is being prepared for delivery.'],
      preheader: 'Your translation is complete.'
    });

  } else if (colName === 'Status' && newValue === 'Digital Delivery Sent') {
    var docLink = get('Translated Document Link');
    if (!docLink) { logBlockedNotification_(SERVICE, requestId, 'Digital Delivery Sent', email, 'Blocked', '"Translated Document Link" is empty.'); return; }
    var shareResult = shareDriveFileWithCustomer_(docLink, email);
    if (!shareResult.success) { logBlockedNotification_(SERVICE, requestId, 'Digital Delivery Sent', email, 'Blocked', 'Could not share the document: ' + shareResult.error); return; }
    sheet.getRange(row, headers.indexOf('Digital Delivery Status') + 1).setValue('Sent');
    sheet.getRange(row, headers.indexOf('Digital Delivery Date') + 1).setValue(new Date());
    send('Digital Delivery Sent', 'Your translated document is ready — ' + requestId, {
      headline: 'Your Document Is Ready', subtitle: 'Digital Delivery', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Digital Delivery Sent',
      bodyParagraphs: ['Your certified translation is ready. Use the secure link below to view and download your document.'],
      cta: ['View Your Document', shareResult.url],
      preheader: 'Your translated document is ready to view.'
    });

  } else if (colName === 'Status' && newValue === 'On Hold') {
    var holdReason = get('On Hold Reason');
    if (!holdReason) { logBlockedNotification_(SERVICE, requestId, 'On Hold', email, 'Blocked', '"On Hold Reason" is empty.'); return; }
    send('On Hold', 'Your order is on hold — ' + requestId, {
      headline: 'Your Order Is On Hold', subtitle: 'Temporary Hold',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'On Hold',
      bodyParagraphs: ['Your order has been placed on hold.'],
      infoSections: [['Details', [['Reason', esc_(holdReason), false]]]],
      replyNote: 'Reply to this email or contact support@inkandsealpros.com with any questions.',
      preheader: 'Your order is temporarily on hold.'
    });

  } else if (colName === 'Status' && newValue === 'Cancelled') {
    var cancelReason = get('Cancellation Reason');
    if (!cancelReason) { logBlockedNotification_(SERVICE, requestId, 'Cancelled', email, 'Blocked', '"Cancellation Reason" is empty.'); return; }
    send('Cancelled', 'Your order has been cancelled — ' + requestId, {
      headline: 'Your Order Has Been Cancelled', subtitle: 'Order Cancelled',
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Cancelled',
      bodyParagraphs: ['Your translation order has been cancelled.'],
      infoSections: [['Details', [
        ['Reason', esc_(cancelReason), false],
        ['Amount Refunded', money_(get('Amount Refunded')), !(parseFloat(get('Amount Refunded')) > 0)]
      ]]],
      replyNote: 'Questions? Contact support@inkandsealpros.com.',
      preheader: 'Your order has been cancelled.'
    });

  } else if (colName === 'Status' && newValue === 'Shipped') {
    var carrier = get('Carrier'); var tracking = get('Tracking Number');
    if (!carrier || !tracking) { logBlockedNotification_(SERVICE, requestId, 'Shipped', email, 'Blocked', 'Missing Carrier or Tracking Number.'); return; }
    var trackingUrl = buildTrackingUrl_(carrier, tracking, get('Tracking URL'));
    if (trackingUrl) sheet.getRange(row, headers.indexOf('Tracking URL') + 1).setValue(trackingUrl);
    sheet.getRange(row, headers.indexOf('Physical Delivery Status') + 1).setValue('Shipped');
    send('Shipped', 'Your hard copy has shipped — ' + requestId, {
      headline: 'Your Hard Copy Has Shipped', subtitle: 'On The Way', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Shipped',
      bodyParagraphs: ['Your certified hard copy is on its way.'],
      infoSections: [['Shipping Details', [['Carrier', esc_(carrier), false], ['Tracking Number', esc_(tracking), false]]]],
      cta: trackingUrl ? ['Track Your Shipment', trackingUrl] : null,
      preheader: 'Your hard copy has shipped.'
    });

  } else if (colName === 'Status' && newValue === 'Delivered') {
    if (!get('Tracking Number')) { logBlockedNotification_(SERVICE, requestId, 'Delivered', email, 'Blocked', 'No prior Shipped/Tracking Number on file.'); return; }
    sheet.getRange(row, headers.indexOf('Physical Delivery Status') + 1).setValue('Delivered');
    send('Delivered', 'Your hard copy has been delivered — ' + requestId, {
      headline: 'Your Hard Copy Has Been Delivered', subtitle: 'Delivered', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Delivered',
      bodyParagraphs: ['Your certified hard copy has been delivered. Thank you for choosing Ink &amp; Seal Notary Pros.'],
      preheader: 'Your hard copy has been delivered.'
    });

  } else if (colName === 'Status' && newValue === 'Completed') {
    send('Completed', 'Your order is complete — ' + requestId, {
      headline: 'Your Order Is Complete', subtitle: 'Thank You', positiveStatus: true,
      firstName: fullName, service: SERVICE, ref: requestId, status: 'Completed',
      bodyParagraphs: ['Your translation order is now complete. Thank you for trusting Ink &amp; Seal Notary Pros with your documents.'],
      preheader: 'Your order is complete.'
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// createBusinessOpsEditTrigger — installs the ONE installable onEdit
// trigger. Idempotent: checks for an existing one first.
// ─────────────────────────────────────────────────────────────────────────────
function createBusinessOpsEditTrigger() {
  var ssId = getBusinessOpsSpreadsheetId_();
  var existing = ScriptApp.getProjectTriggers().filter(function (t) {
    return t.getHandlerFunction() === 'onBusinessOpsEdit';
  });
  if (existing.length) { Logger.log('onBusinessOpsEdit trigger already installed (' + existing.length + ').'); return; }
  ScriptApp.newTrigger('onBusinessOpsEdit').forSpreadsheet(ssId).onEdit().create();
  Logger.log('Installed onBusinessOpsEdit trigger.');
}

// ─────────────────────────────────────────────────────────────────────────────
// createBusinessOperationsSpreadsheet — ONE-TIME setup. Creates a brand-new
// spreadsheet with all five tabs. Run this from a STANDALONE Apps Script
// project (Script Properties set on that same project) — for an isolated
// test environment, create a SEPARATE standalone project and run this there
// with its own BUSINESS_OPS_SPREADSHEET_ID; never point a test project at
// the production spreadsheet ID.
// ─────────────────────────────────────────────────────────────────────────────
function createBusinessOperationsSpreadsheet() {
  var ss = SpreadsheetApp.create('Ink & Seal Pros — Business Operations');
  createRonRequestsTab_(ss);
  createApostilleRequestsTab_(ss);
  createTranslationRequestsTab_(ss);
  createContactInquiriesTab_(ss);
  createNotificationLogTab_(ss);

  var defaultSheet = ss.getSheetByName('Sheet1');
  if (defaultSheet) ss.deleteSheet(defaultSheet);

  Logger.log('Created spreadsheet: ' + ss.getUrl());
  Logger.log('Spreadsheet ID: ' + ss.getId());
  Logger.log('Now set BUSINESS_OPS_SPREADSHEET_ID in Script Properties to the ID above, ' +
             'then run createBusinessOpsEditTrigger().');
  return ss;
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────
function getHeaders(sheet) {
  var lastCol = sheet.getLastColumn();
  if (lastCol === 0) {
    // Brand-new, empty sheet — fall back to this sheet's own constant.
    var name = sheet.getName();
    if (name === APOSTILLE_SHEET_NAME) return HEADERS;
    if (name === RON_SHEET_NAME) return RON_HEADERS;
    if (name === TRANSLATION_SHEET_NAME) return TRANSLATION_HEADERS;
    if (name === CONTACT_SHEET_NAME) return CONTACT_HEADERS;
    return [];
  }
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0];
}

function colLetter(n) {
  var letter = '';
  while (n > 0) {
    var rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

// The critical fix from the prior repair round, preserved: always look up a
// column's position from the SHEET'S OWN live header row, never from a
// hardcoded constant's index — so a dropdown/format call still lands on the
// right column even after an additive migration shifts things around.
function liveCol_(sheet, colName) {
  return getHeaders(sheet).indexOf(colName) + 1;
}

function clearValidation_(sheet) {
  var lastRow = Math.max(sheet.getMaxRows(), 1000);
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  sheet.getRange(2, 1, lastRow - 1, lastCol).clearDataValidations();
}

function addDropdown(sheet, colName, options) {
  var col = liveCol_(sheet, colName);
  if (!col) return;
  var rule = SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(true).build();
  sheet.getRange(2, col, Math.max(sheet.getMaxRows() - 1, 999), 1).setDataValidation(rule);
}

function setColumnFormat(sheet, colName, format) {
  var col = liveCol_(sheet, colName);
  if (!col) return;
  sheet.getRange(2, col, Math.max(sheet.getMaxRows() - 1, 999), 1).setNumberFormat(format);
}

// Translation/RON/Contact each keep their own identically-shaped helper
// (unchanged from before — preserved rather than consolidated, to avoid
// touching working call sites that aren't part of this round's scope).
function translationAddDropdown_(sheet, colName, options) { addDropdown(sheet, colName, options); }
function translationSetColumnFormat_(sheet, colName, format) { setColumnFormat(sheet, colName, format); }
function ronAddDropdown_(sheet, colName, options) { addDropdown(sheet, colName, options); }
function ronSetColumnFormat_(sheet, colName, format) { setColumnFormat(sheet, colName, format); }
function contactAddDropdown_(sheet, colName, options) {
  var col = CONTACT_HEADERS.indexOf(colName) + 1;
  if (!col) return;
  var rule = SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(true).build();
  sheet.getRange(2, col, Math.max(sheet.getMaxRows() - 1, 999), 1).setDataValidation(rule);
}
function contactSetColumnFormat_(sheet, colName, format) {
  var col = CONTACT_HEADERS.indexOf(colName) + 1;
  if (!col) return;
  sheet.getRange(2, col, Math.max(sheet.getMaxRows() - 1, 999), 1).setNumberFormat(format);
}

// Edit-protects (NOT view-protects) a set of columns — known limitation,
// documented: Google Sheets range protection can restrict editing but
// cannot hide a column's contents from someone who already has view/comment
// access to the whole spreadsheet. True per-translator visibility scoping
// would require either a separate, narrowly-shared sheet per translator or
// a bound web app that mediates access — out of scope for this launch.
function protectPrivateColumns_(sheet, columnNames) {
  var headers = getHeaders(sheet);
  columnNames.forEach(function (name) {
    var col = headers.indexOf(name) + 1;
    if (!col) return;
    var range = sheet.getRange(2, col, Math.max(sheet.getMaxRows() - 1, 999), 1);
    var protection = range.protect().setDescription('Private: ' + name);
    protection.removeEditors(protection.getEditors());
    try { protection.setDomainEdit(false); } catch (_) { /* domain protection not available on this sheet type */ }
  });
}

function writeFolderLinkToSheet_(ss, sheetName, linkColName, orderNumber, url) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) return;
  var headers = getHeaders(sheet);
  var idColName = sheetName === TRANSLATION_SHEET_NAME ? 'Order Number' : 'Request ID';
  var idCol = headers.indexOf(idColName) + 1;
  var linkCol = headers.indexOf(linkColName) + 1;
  if (!idCol || !linkCol) return;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return;
  var ids = sheet.getRange(2, idCol, lastRow - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]).trim() === String(orderNumber).trim()) {
      sheet.getRange(i + 2, linkCol).setValue(url);
      return;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ID generators — LockService + a date-scoped PropertiesService counter,
// collision-safe under concurrent submissions. Unchanged this round.
// ─────────────────────────────────────────────────────────────────────────────
function nextCounter_(key) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var props = PropertiesService.getScriptProperties();
    var n = (parseInt(props.getProperty(key), 10) || 0) + 1;
    props.setProperty(key, String(n));
    return n;
  } finally {
    lock.releaseLock();
  }
}

function generateRequestId() {
  var tz = Session.getScriptTimeZone();
  var datePart = Utilities.formatDate(new Date(), tz, 'yyyyMMdd');
  var n = nextCounter_('apCounter_' + datePart);
  return 'IS-AP-' + datePart + '-' + ('0000' + n).slice(-4);
}
function generateRonRequestId() {
  var tz = Session.getScriptTimeZone();
  var datePart = Utilities.formatDate(new Date(), tz, 'yyyyMMdd');
  var n = nextCounter_('ronCounter_' + datePart);
  return 'IS-RON-' + datePart + '-' + ('0000' + n).slice(-4);
}
function generateContactRequestId() {
  var tz = Session.getScriptTimeZone();
  var datePart = Utilities.formatDate(new Date(), tz, 'yyyyMMdd');
  var n = nextCounter_('genCounter_' + datePart);
  return 'IS-GEN-' + datePart + '-' + ('0000' + n).slice(-4);
}
function generateTranslationOrderNumber_() {
  var tz = Session.getScriptTimeZone();
  var monthPart = Utilities.formatDate(new Date(), tz, 'yyyyMM');
  var n = nextCounter_('trCounter_' + monthPart);
  return 'TR-' + monthPart + '-' + ('0000' + n).slice(-4);
}

// ─────────────────────────────────────────────────────────────────────────────
// Tab creators — each builds one worksheet from scratch with its header
// row, formatting, dropdowns, and number formats.
// ─────────────────────────────────────────────────────────────────────────────
function styleHeaderRow_(sheet, numCols) {
  sheet.getRange(1, 1, 1, numCols)
    .setBackground(BRAND_NAVY).setFontColor(BRAND_BRONZE).setFontWeight('bold')
    .setFontSize(10).setVerticalAlignment('middle').setWrap(false);
  sheet.setRowHeight(1, 36);
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, numCols).createFilter();
}

function applyColumnWidths_(sheet, headers, widthMap, defaultWidth) {
  headers.forEach(function (h, i) {
    sheet.setColumnWidth(i + 1, widthMap[h] || defaultWidth);
  });
}

function createRonRequestsTab_(ss) {
  var sheet = ss.insertSheet(RON_SHEET_NAME);
  sheet.getRange(1, 1, 1, RON_HEADERS.length).setValues([RON_HEADERS]);
  styleHeaderRow_(sheet, RON_HEADERS.length);
  applyColumnWidths_(sheet, RON_HEADERS, RON_COLUMN_WIDTHS, 140);

  ronAddDropdown_(sheet, 'Preferred Contact Method', ['Email', 'Phone', 'Text']);
  ronAddDropdown_(sheet, 'Witness Required', ['Yes', 'No']);
  ronAddDropdown_(sheet, 'ASAP Requested', ['Yes', 'No']);
  ronAddDropdown_(sheet, 'Acknowledgment Accepted', ['Yes', 'No']);
  ronAddDropdown_(sheet, 'BlueNotary Invitation Sent', ['Yes', 'No']);
  ronAddDropdown_(sheet, 'Payment Status', ['Not Started', 'Invoice Sent', 'Paid', 'Refunded']);
  ronAddDropdown_(sheet, 'Session Status', ['Not Scheduled', 'Scheduled', 'Completed', 'No-Show']);
  ronAddDropdown_(sheet, 'Status', RON_STATUS_OPTIONS);
  ronAddDropdown_(sheet, 'Resend Notification', ['No', 'Yes']);

  ronSetColumnFormat_(sheet, 'Estimated Total', '$#,##0.00');
  ronSetColumnFormat_(sheet, 'Submission Date/Time', 'MM/dd/yyyy hh:mm a');
  ronSetColumnFormat_(sheet, 'Acknowledgment Timestamp', 'MM/dd/yyyy hh:mm a');

  return sheet;
}

function createApostilleRequestsTab_(ss) {
  var sheet = ss.insertSheet(APOSTILLE_SHEET_NAME);
  sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
  styleHeaderRow_(sheet, HEADERS.length);
  applyColumnWidths_(sheet, HEADERS, APOSTILLE_EXTRA_COLUMN_WIDTHS, 150);

  addDropdown(sheet, 'Preferred Contact Method', ['Email', 'Phone', 'Text']);
  addDropdown(sheet, 'Documents Provided Later', ['Yes', 'No']);
  addDropdown(sheet, 'Acknowledgment Accepted', ['Yes', 'No']);
  addDropdown(sheet, 'Status', APOSTILLE_STATUS_OPTIONS);
  addDropdown(sheet, 'Carrier', SHIPPING_CARRIERS);
  addDropdown(sheet, 'Resend Notification', ['No', 'Yes']);
  addDropdown(sheet, 'Payment Status', PAYMENT_STATUS_OPTIONS);
  addDropdown(sheet, 'Quote Approval', QUOTE_APPROVAL_OPTIONS);
  addDropdown(sheet, 'Payment Exception Approved', PAYMENT_EXCEPTION_OPTIONS);

  setColumnFormat(sheet, 'Estimated Total', '$#,##0.00');
  setColumnFormat(sheet, 'Quote Amount', '$#,##0.00');
  setColumnFormat(sheet, 'Additional Fees', '$#,##0.00');
  setColumnFormat(sheet, 'Discount', '$#,##0.00');
  setColumnFormat(sheet, 'Total Amount', '$#,##0.00');
  setColumnFormat(sheet, 'Amount Paid', '$#,##0.00');
  setColumnFormat(sheet, 'Amount Refunded', '$#,##0.00');
  setColumnFormat(sheet, 'Balance Due', '$#,##0.00');
  setColumnFormat(sheet, 'Submission Date/Time', 'MM/dd/yyyy hh:mm a');
  setColumnFormat(sheet, 'Acknowledgment Timestamp', 'MM/dd/yyyy hh:mm a');
  setColumnFormat(sheet, 'Last Notification Sent At', 'MM/dd/yyyy hh:mm a');
  setColumnFormat(sheet, 'Quote Sent Date', 'MM/dd/yyyy');
  setColumnFormat(sheet, 'Quote Approval Date', 'MM/dd/yyyy');
  setColumnFormat(sheet, 'Payment Date', 'MM/dd/yyyy');
  setColumnFormat(sheet, 'Payment Due Date', 'MM/dd/yyyy');
  setColumnFormat(sheet, 'Payment Exception Approval Date', 'MM/dd/yyyy');
  setColumnFormat(sheet, 'Estimated Completion Date', 'MM/dd/yyyy');
  setColumnFormat(sheet, 'Last Updated', 'MM/dd/yyyy hh:mm a');

  protectPrivateColumns_(sheet, NEVER_CUSTOMER_FACING_COLUMNS.concat(EDIT_PROTECTED_COLUMNS));

  return sheet;
}

function setupTranslationSheet_(sheet) {
  sheet.getRange(1, 1, 1, TRANSLATION_HEADERS.length).setValues([TRANSLATION_HEADERS]);
  styleHeaderRow_(sheet, TRANSLATION_HEADERS.length);
  applyColumnWidths_(sheet, TRANSLATION_HEADERS, TRANSLATION_EXTRA_COLUMN_WIDTHS, 150);

  translationAddDropdown_(sheet, 'Add-on: Notarization', ['Yes', '']);
  translationAddDropdown_(sheet, 'Add-on: Apostille', ['Yes', '']);
  translationAddDropdown_(sheet, 'Add-on: Rush', ['Yes', '']);
  translationAddDropdown_(sheet, 'Add-on: Hard Copy', ['Yes', '']);
  translationAddDropdown_(sheet, 'Status', TRANSLATION_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Payment Status', PAYMENT_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Translation Type', TRANSLATION_TYPE_OPTIONS);
  translationAddDropdown_(sheet, 'Delivery Method', TRANSLATION_DELIVERY_METHOD_OPTIONS);
  translationAddDropdown_(sheet, 'Service Speed', SERVICE_SPEED_OPTIONS);
  translationAddDropdown_(sheet, 'Digital Delivery Status', DIGITAL_DELIVERY_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Physical Delivery Status', PHYSICAL_DELIVERY_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Carrier', SHIPPING_CARRIERS);
  translationAddDropdown_(sheet, 'Resend Notification', ['No', 'Yes']);
  translationAddDropdown_(sheet, 'Quote Approval', QUOTE_APPROVAL_OPTIONS);
  translationAddDropdown_(sheet, 'Payment Exception Approved', PAYMENT_EXCEPTION_OPTIONS);

  translationSetColumnFormat_(sheet, 'Quote Amount', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Additional Fees', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Discount', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Total Amount', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Amount Paid', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Amount Refunded', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Balance Due', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Intake Date', 'MM/dd/yyyy hh:mm a');
  translationSetColumnFormat_(sheet, 'Last Notification Sent At', 'MM/dd/yyyy hh:mm a');
  translationSetColumnFormat_(sheet, 'Estimated Completion Date', 'MM/dd/yyyy');
  translationSetColumnFormat_(sheet, 'Quote Sent Date', 'MM/dd/yyyy');
  translationSetColumnFormat_(sheet, 'Quote Approval Date', 'MM/dd/yyyy');
  translationSetColumnFormat_(sheet, 'Payment Date', 'MM/dd/yyyy');
  translationSetColumnFormat_(sheet, 'Payment Due Date', 'MM/dd/yyyy');
  translationSetColumnFormat_(sheet, 'Payment Exception Approval Date', 'MM/dd/yyyy');
  translationSetColumnFormat_(sheet, 'Digital Delivery Date', 'MM/dd/yyyy');
  translationSetColumnFormat_(sheet, 'Last Updated', 'MM/dd/yyyy hh:mm a');

  protectPrivateColumns_(sheet, NEVER_CUSTOMER_FACING_COLUMNS.concat(EDIT_PROTECTED_COLUMNS));
}

function createTranslationRequestsTab_(ss) {
  var sheet = ss.insertSheet(TRANSLATION_SHEET_NAME);
  setupTranslationSheet_(sheet);
  return sheet;
}

function createContactInquiriesTab_(ss) {
  var sheet = ss.insertSheet(CONTACT_SHEET_NAME);
  sheet.getRange(1, 1, 1, CONTACT_HEADERS.length).setValues([CONTACT_HEADERS]);
  styleHeaderRow_(sheet, CONTACT_HEADERS.length);
  var widths = { 'Request ID': 160, 'Submission Date/Time': 150, 'Full Name': 160, 'Email': 200,
    'Phone': 120, 'Preferred Contact Method': 170, 'Help Topic': 180, 'Message': 320, 'Status': 130 };
  applyColumnWidths_(sheet, CONTACT_HEADERS, widths, 150);

  contactAddDropdown_(sheet, 'Preferred Contact Method', ['Email', 'Phone', 'Text']);
  contactAddDropdown_(sheet, 'Status', ['New', 'In Progress', 'Resolved']);
  contactSetColumnFormat_(sheet, 'Submission Date/Time', 'MM/dd/yyyy hh:mm a');

  return sheet;
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATIONS — additive-only. Never renames, reorders, or deletes an
// existing column; only appends new ones to the end of the header row and
// backfills a sensible default on existing rows where that's safe.
// ─────────────────────────────────────────────────────────────────────────────
function getHeadersRaw_(sheet) {
  var lastCol = sheet.getLastColumn();
  return lastCol === 0 ? [] : sheet.getRange(1, 1, 1, lastCol).getValues()[0];
}

function appendMissingColumns_(sheet, requiredHeaders) {
  var existing = getHeadersRaw_(sheet);
  var missing = requiredHeaders.filter(function (h) { return existing.indexOf(h) === -1; });
  if (!missing.length) return [];
  var startCol = existing.length + 1;
  sheet.getRange(1, startCol, 1, missing.length).setValues([missing]);
  sheet.getRange(1, startCol, 1, missing.length)
    .setBackground(BRAND_NAVY).setFontColor(BRAND_BRONZE).setFontWeight('bold').setFontSize(10);
  return missing;
}

function migrateApostilleNotificationColumns() {
  var ss = SpreadsheetApp.openById(getBusinessOpsSpreadsheetId_());
  var sheet = ss.getSheetByName(APOSTILLE_SHEET_NAME);
  if (!sheet) { Logger.log('migrateApostilleNotificationColumns: "' + APOSTILLE_SHEET_NAME + '" not found.'); return; }

  var added = appendMissingColumns_(sheet, HEADERS);
  Logger.log('Apostille: added ' + added.length + ' column(s): ' + added.join(', '));

  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    var headers = getHeaders(sheet);

    // Payment Status never existed on Apostille before this migration, so
    // a flat "Unpaid" default would be factually wrong for any historical
    // order that's already Processing/Shipped/Delivered/Completed — it was
    // obviously paid under the old, untracked system. Default those rows
    // to "Paid" instead, and only truly-earlier-stage rows to "Unpaid".
    var statusColForBackfill = headers.indexOf('Status') + 1;
    var paymentStatusCol = headers.indexOf('Payment Status') + 1;
    if (statusColForBackfill && paymentStatusCol) {
      var statusValsForBackfill = sheet.getRange(2, statusColForBackfill, lastRow - 1, 1).getValues();
      var paymentVals = sheet.getRange(2, paymentStatusCol, lastRow - 1, 1).getValues();
      var paymentChanged = false;
      for (var k = 0; k < paymentVals.length; k++) {
        if (!paymentVals[k][0]) {
          var existingStatus = String(statusValsForBackfill[k][0] || '').trim();
          paymentVals[k][0] = APOSTILLE_PAID_GATED_STATUSES.indexOf(existingStatus) !== -1 ? 'Paid' : 'Unpaid';
          paymentChanged = true;
        }
      }
      if (paymentChanged) sheet.getRange(2, paymentStatusCol, lastRow - 1, 1).setValues(paymentVals);
    }

    [
      ['Quote Approval', 'Pending'],
      ['Payment Exception Approved', 'No'], ['Resend Notification', 'No']
    ].forEach(function (pair) {
      var col = headers.indexOf(pair[0]) + 1;
      if (!col) return;
      var range = sheet.getRange(2, col, lastRow - 1, 1);
      var vals = range.getValues();
      var changed = false;
      for (var i = 0; i < vals.length; i++) {
        if (!vals[i][0]) { vals[i][0] = pair[1]; changed = true; }
      }
      if (changed) range.setValues(vals);
    });
    // Seed Last Valid Status from each row's current Status so the very
    // first post-migration edit has something real to validate against.
    var statusCol = headers.indexOf('Status') + 1;
    var lvsCol = headers.indexOf(LAST_VALID_STATUS_COLUMN) + 1;
    if (statusCol && lvsCol) {
      var statusVals = sheet.getRange(2, statusCol, lastRow - 1, 1).getValues();
      var lvsVals = sheet.getRange(2, lvsCol, lastRow - 1, 1).getValues();
      for (var j = 0; j < statusVals.length; j++) { if (!lvsVals[j][0]) lvsVals[j][0] = statusVals[j][0]; }
      sheet.getRange(2, lvsCol, lastRow - 1, 1).setValues(lvsVals);
    }
  }

  repairApostilleValidation_(sheet);
  Logger.log('migrateApostilleNotificationColumns complete.');
}

function migrateTranslationNotificationColumns() {
  var ss = SpreadsheetApp.openById(getBusinessOpsSpreadsheetId_());
  var sheet = ss.getSheetByName(TRANSLATION_SHEET_NAME);
  if (!sheet) { Logger.log('migrateTranslationNotificationColumns: "' + TRANSLATION_SHEET_NAME + '" not found.'); return; }

  var added = appendMissingColumns_(sheet, TRANSLATION_HEADERS);
  Logger.log('Translation: added ' + added.length + ' column(s): ' + added.join(', '));

  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    var headers = getHeaders(sheet);
    [
      ['Translation Type', 'Certified'], ['Resend Notification', 'No'],
      ['Service Speed', 'Standard'], ['Digital Delivery Status', 'Not Started'],
      ['Physical Delivery Status', 'Not Started'], ['Quote Approval', 'Pending'],
      ['Payment Exception Approved', 'No']
    ].forEach(function (pair) {
      var col = headers.indexOf(pair[0]) + 1;
      if (!col) return;
      var range = sheet.getRange(2, col, lastRow - 1, 1);
      var vals = range.getValues();
      var changed = false;
      for (var i = 0; i < vals.length; i++) {
        if (!vals[i][0]) { vals[i][0] = pair[1]; changed = true; }
      }
      if (changed) range.setValues(vals);
    });
    var statusCol = headers.indexOf('Status') + 1;
    var lvsCol = headers.indexOf(LAST_VALID_STATUS_COLUMN) + 1;
    if (statusCol && lvsCol) {
      var statusVals = sheet.getRange(2, statusCol, lastRow - 1, 1).getValues();
      var lvsVals = sheet.getRange(2, lvsCol, lastRow - 1, 1).getValues();
      for (var j = 0; j < statusVals.length; j++) { if (!lvsVals[j][0]) lvsVals[j][0] = statusVals[j][0]; }
      sheet.getRange(2, lvsCol, lastRow - 1, 1).setValues(lvsVals);
    }
  }

  repairTranslationValidation_(sheet);
  Logger.log('migrateTranslationNotificationColumns complete.');
}

function migrateRonColumns() {
  var ss = SpreadsheetApp.openById(getBusinessOpsSpreadsheetId_());
  var sheet = ss.getSheetByName(RON_SHEET_NAME);
  if (!sheet) { Logger.log('migrateRonColumns: "' + RON_SHEET_NAME + '" not found.'); return; }
  var added = appendMissingColumns_(sheet, RON_HEADERS);
  Logger.log('RON: added ' + added.length + ' column(s): ' + added.join(', '));
  repairRonValidation_(sheet);
  Logger.log('migrateRonColumns complete.');
}

// ─────────────────────────────────────────────────────────────────────────────
// REPAIR — re-applies correct dropdowns/number formats to all three
// operational sheets. Clears all existing validation first so a prior
// mistargeted rule never lingers, then reapplies only to the correct,
// current column positions via liveCol_.
// ─────────────────────────────────────────────────────────────────────────────
function repairApostilleValidation_(sheet) {
  clearValidation_(sheet);
  addDropdown(sheet, 'Preferred Contact Method', ['Email', 'Phone', 'Text']);
  addDropdown(sheet, 'Documents Provided Later', ['Yes', 'No']);
  addDropdown(sheet, 'Acknowledgment Accepted', ['Yes', 'No']);
  addDropdown(sheet, 'Status', APOSTILLE_STATUS_OPTIONS);
  addDropdown(sheet, 'Carrier', SHIPPING_CARRIERS);
  addDropdown(sheet, 'Resend Notification', ['No', 'Yes']);
  addDropdown(sheet, 'Payment Status', PAYMENT_STATUS_OPTIONS);
  addDropdown(sheet, 'Quote Approval', QUOTE_APPROVAL_OPTIONS);
  addDropdown(sheet, 'Payment Exception Approved', PAYMENT_EXCEPTION_OPTIONS);
  setColumnFormat(sheet, 'Estimated Total', '$#,##0.00');
  setColumnFormat(sheet, 'Quote Amount', '$#,##0.00');
  setColumnFormat(sheet, 'Additional Fees', '$#,##0.00');
  setColumnFormat(sheet, 'Discount', '$#,##0.00');
  setColumnFormat(sheet, 'Total Amount', '$#,##0.00');
  setColumnFormat(sheet, 'Amount Paid', '$#,##0.00');
  setColumnFormat(sheet, 'Amount Refunded', '$#,##0.00');
  setColumnFormat(sheet, 'Balance Due', '$#,##0.00');
  protectPrivateColumns_(sheet, NEVER_CUSTOMER_FACING_COLUMNS.concat(EDIT_PROTECTED_COLUMNS));
}

function repairTranslationValidation_(sheet) {
  clearValidation_(sheet);
  translationAddDropdown_(sheet, 'Add-on: Notarization', ['Yes', '']);
  translationAddDropdown_(sheet, 'Add-on: Apostille', ['Yes', '']);
  translationAddDropdown_(sheet, 'Add-on: Rush', ['Yes', '']);
  translationAddDropdown_(sheet, 'Add-on: Hard Copy', ['Yes', '']);
  translationAddDropdown_(sheet, 'Status', TRANSLATION_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Payment Status', PAYMENT_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Translation Type', TRANSLATION_TYPE_OPTIONS);
  translationAddDropdown_(sheet, 'Delivery Method', TRANSLATION_DELIVERY_METHOD_OPTIONS);
  translationAddDropdown_(sheet, 'Service Speed', SERVICE_SPEED_OPTIONS);
  translationAddDropdown_(sheet, 'Digital Delivery Status', DIGITAL_DELIVERY_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Physical Delivery Status', PHYSICAL_DELIVERY_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Carrier', SHIPPING_CARRIERS);
  translationAddDropdown_(sheet, 'Resend Notification', ['No', 'Yes']);
  translationAddDropdown_(sheet, 'Quote Approval', QUOTE_APPROVAL_OPTIONS);
  translationAddDropdown_(sheet, 'Payment Exception Approved', PAYMENT_EXCEPTION_OPTIONS);
  translationSetColumnFormat_(sheet, 'Quote Amount', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Additional Fees', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Discount', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Total Amount', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Amount Paid', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Amount Refunded', '$#,##0.00');
  translationSetColumnFormat_(sheet, 'Balance Due', '$#,##0.00');
  protectPrivateColumns_(sheet, NEVER_CUSTOMER_FACING_COLUMNS.concat(EDIT_PROTECTED_COLUMNS));
}

function repairRonValidation_(sheet) {
  clearValidation_(sheet);
  ronAddDropdown_(sheet, 'Preferred Contact Method', ['Email', 'Phone', 'Text']);
  ronAddDropdown_(sheet, 'Witness Required', ['Yes', 'No']);
  ronAddDropdown_(sheet, 'ASAP Requested', ['Yes', 'No']);
  ronAddDropdown_(sheet, 'Acknowledgment Accepted', ['Yes', 'No']);
  ronAddDropdown_(sheet, 'BlueNotary Invitation Sent', ['Yes', 'No']);
  ronAddDropdown_(sheet, 'Payment Status', ['Not Started', 'Invoice Sent', 'Paid', 'Refunded']);
  ronAddDropdown_(sheet, 'Session Status', ['Not Scheduled', 'Scheduled', 'Completed', 'No-Show']);
  ronAddDropdown_(sheet, 'Status', RON_STATUS_OPTIONS);
  ronAddDropdown_(sheet, 'Resend Notification', ['No', 'Yes']);
}

function repairBusinessOperationsValidation() {
  var ss = SpreadsheetApp.openById(getBusinessOpsSpreadsheetId_());
  var apostille = ss.getSheetByName(APOSTILLE_SHEET_NAME);
  var translation = ss.getSheetByName(TRANSLATION_SHEET_NAME);
  var ron = ss.getSheetByName(RON_SHEET_NAME);
  if (apostille) repairApostilleValidation_(apostille);
  if (translation) repairTranslationValidation_(translation);
  if (ron) repairRonValidation_(ron);
  Logger.log('repairBusinessOperationsValidation complete.');
}

// ─────────────────────────────────────────────────────────────────────────────
// TEST HARNESS — sends all 27 approved templates, built from representative
// sample data, to ONE email address you control. Needs no spreadsheet, no
// live customer data, and never touches the Apostille/Translation/RON/
// Contact sheets at all — the safest possible way to visually and
// functionally verify every template end-to-end (actual Zoho delivery,
// actual inbox rendering in Gmail/Outlook/Apple Mail) before touching
// production. Run from the Apps Script editor:
//   sendAllTemplateTestEmails_('you@yourdomain.com')
// ─────────────────────────────────────────────────────────────────────────────
function sendAllTemplateTestEmails_(testEmailAddress) {
  if (!testEmailAddress) throw new Error('Pass the email address you want all 27 test templates sent to.');
  var REF_AP = 'IS-AP-20261229-0417';
  var REF_TR = 'TR-202612-0417';
  var REF_RON = 'IS-RON-20261229-0417';
  var REF_GEN = 'IS-GEN-20261229-0417';
  var name = 'Jordan Ellis';
  // Deliberately NOT a realistic-looking production Stripe URL — this must
  // be obviously non-payable at a glance when you inspect a test send.
  // In production, every row's own real Payment Link column is used
  // instead; nothing here is ever shared across customers.
  var payLink = 'https://invoice.stripe.com/i/TEST-MODE-SAMPLE-DO-NOT-PAY-' + REF_AP;

  var templates = [
    ['Request Received', 'We received your request — ' + REF_AP, { headline: 'We&rsquo;ve Received Your Request', subtitle: 'Request Confirmation', firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'New', bodyParagraphs: ['Thank you for choosing Ink &amp; Seal Notary Pros. We&rsquo;ve received your request and our team is beginning its review.'], preheader: 'We received your request.' }],
    ['Awaiting Documents', 'We need a few more documents — ' + REF_AP, { headline: 'A Few More Documents Needed', subtitle: 'Awaiting Documents', firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Awaiting Documents', bodyParagraphs: ['To continue processing your order, please send the remaining documents listed below.'], infoSections: [['What We Need', [['Outstanding items', 'Notarized Power of Attorney (original or certified copy)', false]]]], replyNote: 'Reply to this email or contact support@inkandsealpros.com.', preheader: 'A few more documents are needed.' }],
    ['Documents Received', 'We received your documents — ' + REF_AP, { headline: 'Documents Received', subtitle: 'Apostille Coordination', positiveStatus: true, firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Documents Received', bodyParagraphs: ['We&rsquo;ve received your documents and our team is beginning review.'], preheader: 'Your documents have been received.' }],
    ['Action Required', 'Action needed on your request — ' + REF_AP, { headline: 'Action Required', subtitle: 'Additional Information Needed', firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Action Required', bodyParagraphs: ['We need some additional information before we can continue processing your request.'], infoSections: [['What We Need From You', [["What's needed", 'The document submitted is missing the notary seal on page 2. Please resubmit a fully notarized copy.', false]]]], replyNote: 'Reply to this email or contact support@inkandsealpros.com.', preheader: 'We need more information to continue.' }],
    ['Quote Sent', 'Your quote is ready — ' + REF_AP, { headline: 'Your Quote Is Ready', subtitle: 'Review &amp; Approve', firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Quote Sent', bodyParagraphs: ['Thank you for your patience. We&rsquo;ve prepared your quote below.'], infoSections: [['Quote Summary', [['Quote Amount', money_(215), false], ['Details', 'Base apostille fee ($175) + 1 additional document ($40).', false]]]], replyNote: 'To approve, reply to this email or contact support@inkandsealpros.com.', preheader: 'Your quote is ready for review.' }],
    ['Quote Approved', 'Your quote has been approved — ' + REF_AP, { headline: 'Quote Approved', subtitle: 'Thank You', positiveStatus: true, firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Approved', bodyParagraphs: ['Thank you for approving your quote. We&rsquo;ll send a secure invoice shortly.'], preheader: 'Your quote has been approved.' }],
    ['Awaiting Payment', 'Your invoice is ready — ' + REF_AP, { headline: 'Your Invoice Is Ready', subtitle: 'Payment Requested', firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Awaiting Payment', bodyParagraphs: ['Your invoice is ready for payment. Please use the secure link below.'], infoSections: [['Invoice', [['Invoice Number', 'INV-2026-0417', false]]]], balanceDue: 215, cta: ['Pay Invoice Securely', payLink], preheader: 'Your invoice is ready for payment.' }],
    ['Payment Received', 'Payment received — ' + REF_AP, { headline: 'Payment Received', subtitle: 'Thank You', positiveStatus: true, firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Payment Received', bodyParagraphs: ['We&rsquo;ve received your payment in full. Your order is now moving into processing.'], infoSections: [['Payment Summary', [['Amount Paid', money_(215), false], ['Payment Reference', 'ch_3NkSeal0417', false]]]], preheader: 'We received your payment.' }],
    ['Partial Payment Received', 'We received your partial payment — ' + REF_AP, { headline: 'Partial Payment Received', subtitle: 'Balance Remaining', firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Payment Received', bodyParagraphs: ['Thank you &mdash; we&rsquo;ve received a partial payment on your order.'], infoSections: [['Payment Summary', [['Amount Paid', money_(100), false]]]], balanceDue: 115, cta: ['Pay Remaining Balance', payLink], preheader: 'We received a partial payment.' }],
    ['Processing', 'Your order is in progress — ' + REF_AP, { headline: 'Your Order Is In Progress', subtitle: 'Processing', firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Processing', bodyParagraphs: ['Your order is now being processed.'], preheader: 'Your order is now processing.' }],
    ['On Hold', 'Your order is on hold — ' + REF_AP, { headline: 'Your Order Is On Hold', subtitle: 'Temporary Hold', firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'On Hold', bodyParagraphs: ['Your order has been placed on hold.'], infoSections: [['Details', [['Reason', 'Awaiting confirmation from the destination country\u2019s consulate on an eligibility question.', false]]]], replyNote: 'Reply to this email or contact support@inkandsealpros.com.', preheader: 'Your order is temporarily on hold.' }],
    ['Cancelled', 'Your order has been cancelled — ' + REF_AP, { headline: 'Your Order Has Been Cancelled', subtitle: 'Order Cancelled', firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Cancelled', bodyParagraphs: ['Your order has been cancelled at your request.'], infoSections: [['Details', [['Reason', 'Cancelled at customer\u2019s request.', false], ['Amount Refunded', money_(175), false]]]], replyNote: 'Questions? Contact support@inkandsealpros.com.', preheader: 'Your order has been cancelled.' }],
    ['Shipped', 'Your documents have shipped — ' + REF_AP, { headline: 'Your Documents Have Shipped', subtitle: 'On The Way', positiveStatus: true, firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Shipped', bodyParagraphs: ['Your completed documents are on their way.'], infoSections: [['Shipping Details', [['Carrier', 'USPS', false], ['Tracking Number', '9400111899561234567890', false]]]], cta: ['Track Your Shipment', buildTrackingUrl_('USPS', '9400111899561234567890')], preheader: 'Your documents have shipped.' }],
    ['Delivered', 'Your documents have been delivered — ' + REF_AP, { headline: 'Your Documents Have Been Delivered', subtitle: 'Delivered', positiveStatus: true, firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Delivered', bodyParagraphs: ['Your completed documents have been delivered. Thank you for choosing Ink &amp; Seal Notary Pros.'], preheader: 'Your documents have been delivered.' }],
    ['Completed', 'Your order is complete — ' + REF_AP, { headline: 'Your Order Is Complete', subtitle: 'Thank You', positiveStatus: true, firstName: name, service: 'Apostille Coordination', ref: REF_AP, status: 'Completed', bodyParagraphs: ['Your order is now complete. Thank you for trusting Ink &amp; Seal Notary Pros.'], preheader: 'Your order is complete.' }],
    ['In Translation', 'Your documents are being translated — ' + REF_TR, { headline: 'Translation In Progress', subtitle: 'In Translation', firstName: name, service: 'Certified Translation', ref: REF_TR, status: 'In Translation', bodyParagraphs: ['Your documents are now being translated by our team. Estimated completion: 01/05/2027.'], preheader: 'Your documents are being translated.' }],
    ['Translation Completed', 'Your translation is complete — ' + REF_TR, { headline: 'Your Translation Is Complete', subtitle: 'Preparing Delivery', positiveStatus: true, firstName: name, service: 'Certified Translation', ref: REF_TR, status: 'Translation Completed', bodyParagraphs: ['Your certified translation is complete and is being prepared for delivery.'], preheader: 'Your translation is complete.' }],
    ['Revision Requested', 'A quick revision is in progress — ' + REF_TR, { headline: 'Revision In Progress', subtitle: 'Quality Review', firstName: name, service: 'Certified Translation', ref: REF_TR, status: 'Revision Requested', bodyParagraphs: ['During quality review we identified a revision our team is correcting before delivery. No action is needed from you.'], preheader: 'A quick revision is in progress.' }],
    ['Digital Delivery Sent', 'Your translated document is ready — ' + REF_TR, { headline: 'Your Document Is Ready', subtitle: 'Digital Delivery', positiveStatus: true, firstName: name, service: 'Certified Translation', ref: REF_TR, status: 'Digital Delivery Sent', bodyParagraphs: ['Your certified translation is ready. Use the secure link below to view and download your document.'], cta: ['View Your Document', 'https://drive.google.com/file/d/SAMPLE_FOR_PREVIEW_ONLY/view'], preheader: 'Your translated document is ready to view.' }],
    ['BlueNotary Invitation Sent', 'Your BlueNotary invitation is on its way — ' + REF_RON, { headline: 'Your Notarization Session Is Scheduled', subtitle: 'Remote Online Notarization', firstName: name, service: 'Remote Online Notarization', ref: REF_RON, status: 'New', bodyParagraphs: ['We&rsquo;ve sent your secure BlueNotary invitation. Check your inbox for instructions to upload documents, verify identity, and complete your session.'], replyNote: 'BlueNotary handles identity verification, signing and your official session record.', preheader: 'Your BlueNotary invitation is on its way.' }],
    ['RON Action Required', 'Action needed on your notary session — ' + REF_RON, { headline: 'Action Required: Your Notary Session', subtitle: 'Additional Information Needed', firstName: name, service: 'Remote Online Notarization', ref: REF_RON, status: 'Action Required', bodyParagraphs: ['We need some additional information before your scheduled session can proceed.'], infoSections: [['What We Need From You', [["What's needed", 'A government-issued photo ID matching the name on your documents.', false]]]], replyNote: 'Reply to this email or contact support@inkandsealpros.com.', preheader: 'We need more information before your session.' }],
    ['RON Cancelled', 'Your notary session has been cancelled — ' + REF_RON, { headline: 'Your Notary Session Has Been Cancelled', subtitle: 'Session Cancelled', firstName: name, service: 'Remote Online Notarization', ref: REF_RON, status: 'Cancelled', bodyParagraphs: ['Your scheduled remote online notarization session has been cancelled.'], infoSections: [['Details', [['Reason', 'Requested reschedule to a later date.', false]]]], replyNote: 'To reschedule, reply to this email or contact support@inkandsealpros.com.', preheader: 'Your notary session has been cancelled.' }],
    ['Contact Acknowledgment', 'We received your message — ' + REF_GEN, { headline: 'We&rsquo;ve Received Your Message', subtitle: 'Contact Acknowledgment', firstName: name, service: 'General Inquiry', ref: REF_GEN, status: 'New', bodyParagraphs: ['Thank you for reaching out. A member of our Client Services team will respond soon.'], replyNote: 'Our business hours are Monday&ndash;Friday, 9:00 AM&ndash;5:00 PM Central Time.', preheader: 'We received your message.' }],
    ['Internal: New Order (Apostille)', 'New Apostille Coordination Request — ' + REF_AP, { headline: 'New Apostille Coordination Request Received', subtitle: 'Internal Order Notification', service: 'Apostille Coordination', ref: REF_AP, status: 'New', internal: true, bodyParagraphs: ['A new Apostille Coordination request has been submitted and requires review.'], infoSections: [['Customer', [['Name', name, false], ['Destination', 'Mexico', false]]]], preheader: 'New order requires review.' }],
    ['Internal: New Order (Translation)', 'New Certified Translation Request — ' + REF_TR, { headline: 'New Certified Translation Request Received', subtitle: 'Internal Order Notification', service: 'Certified Translation', ref: REF_TR, status: 'New', internal: true, bodyParagraphs: ['A new Certified Translation request has been submitted and requires review.'], infoSections: [['Customer', [['Name', name, false], ['Languages', 'Spanish \u2192 English', false]]]], preheader: 'New order requires review.' }],
    ['Internal: New Order (RON)', 'New Remote Online Notarization Request — ' + REF_RON, { headline: 'New Remote Online Notarization Request Received', subtitle: 'Internal Order Notification', service: 'Remote Online Notarization', ref: REF_RON, status: 'New', internal: true, bodyParagraphs: ['A new RON request has been submitted and requires review.'], infoSections: [['Customer', [['Name', name, false], ['Document type', 'Power of Attorney', false]]]], preheader: 'New order requires review.' }],
    ['Internal: New Order (Contact)', 'New General Inquiry — ' + REF_GEN, { headline: 'New General Inquiry Request Received', subtitle: 'Internal Order Notification', service: 'General Inquiry', ref: REF_GEN, status: 'New', internal: true, bodyParagraphs: ['A new General Inquiry has been submitted and requires review.'], infoSections: [['Customer', [['Name', name, false], ['Help topic', 'Pricing question', false]]]], preheader: 'New inquiry requires review.' }]
  ];

  Logger.log('sendAllTemplateTestEmails_: sending ' + templates.length + ' sample templates to ' + testEmailAddress);
  templates.forEach(function (t, i) {
    var notificationType = t[0], subject = t[1], opts = t[2];
    var html = renderEmail_(opts);
    sendZohoMail_(testEmailAddress, '[' + (i + 1) + '/' + templates.length + '] ' + subject, html, {
      service: opts.service, requestId: opts.ref, notificationType: 'TEST: ' + notificationType
    });
    Utilities.sleep(600); // stay well under Zoho's send-rate limits
  });
  Logger.log('sendAllTemplateTestEmails_ complete — check ' + testEmailAddress + ' and the Notification Log tab.');
}
