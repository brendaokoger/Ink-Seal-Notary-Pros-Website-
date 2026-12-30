// ─────────────────────────────────────────────────────────────────────────────
// Ink & Seal Notary Pros — Business Operations Backend
//
// ARCHITECTURE (rebuilt from scratch — does not reuse any old spreadsheet,
// Drive folder, or Apps Script configuration):
//
//   ONE shared Google Sheet, "Ink & Seal Pros — Business Operations", holds
//   FOUR independently-configured worksheets:
//     - RON Requests          (handleRonSubmission)
//     - Apostille Requests    (handleApostilleSubmission)
//     - Translation Requests  (handleTranslationSubmission)
//     - Contact Inquiries     (handleContactSubmission)
//
//   The spreadsheet's ID is NOT hardcoded — it is read from Script Properties
//   (BUSINESS_OPS_SPREADSHEET_ID) via getBusinessOpsSpreadsheetId_() below.
//   Each handler below is fully self-contained with its own try/catch, so a
//   problem in one service (e.g. a missing tab) never prevents another
//   service's requests from succeeding.
//
//   RON is request-only. BlueNotary — not this project — collects RON
//   documents, verifies identity, captures signatures, and holds the session
//   recording and notarial record. This codebase does NOT create Drive
//   storage for RON documents and the RON form has no upload step.
//
//   Apostille and Translation each get their OWN restricted Google Drive
//   folder (under "Ink & Seal Notary Pros" > "Apostille Requests" /
//   "Translation Requests") for document uploads — see handleFileUpload.
//
//   Internal staff notifications and customer-facing confirmation emails are
//   sent via the Zoho Mail API (see sendZohoMail_) — not Formspree, not
//   MailApp/GmailApp. Zoho credentials live in Script Properties, never in
//   source. No automated email ever carries a document, ID image, or other
//   attachment.
//
// LIVE WEB APP FUNCTIONS  (do NOT redeploy unless doPost changes)
//   doPost()   — routes each submission by type:
//                  - JSON action:'upload_files'        -> handleFileUpload()
//                  - formType containing 'translation'  -> handleTranslationSubmission()
//                  - formType === 'ron'                 -> handleRonSubmission()
//                  - formType === 'general-inquiry'      -> handleContactSubmission()
//                  - everything else (default)           -> handleApostilleSubmission()
//   doGet()    — health-check endpoint
//   onBusinessOpsEdit(e) — INSTALLABLE "on edit" trigger (not a simple
//                  trigger — see createBusinessOpsEditTrigger below) that
//                  sends automated status-change emails when staff update
//                  specific columns (e.g. Status, Payment Status, BlueNotary
//                  Invitation Sent) in the Business Operations spreadsheet.
//
// ONE-TIME SETUP FUNCTIONS  (run once each from the Apps Script editor)
//   createBusinessOperationsSpreadsheet() — creates the new spreadsheet with
//                  all four tabs, fully formatted. Logs the new Sheet ID —
//                  paste it into Script Properties as
//                  BUSINESS_OPS_SPREADSHEET_ID afterward.
//   createBusinessOpsEditTrigger()         — installs the onBusinessOpsEdit
//                  trigger on the spreadsheet above. Safe to re-run (checks
//                  for an existing trigger first).
//
// See the accompanying implementation guide for the full step-by-step setup
// (Script Properties to set, Zoho Mail API app registration, Drive folder
// permissions, etc.).
// ─────────────────────────────────────────────────────────────────────────────

// ── Shared spreadsheet config ───────────────────────────────────────────────
// Reads BUSINESS_OPS_SPREADSHEET_ID from Script Properties (Apps Script
// editor > Project Settings > Script Properties). Throws a clear, caught
// error rather than silently writing to the wrong place or to nothing —
// every handler below calls this independently inside its own try/catch, so
// a not-yet-configured ID only ever fails THAT one request, never the others.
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
// ZOHO MAIL — outbound email via the Zoho Mail API (UrlFetchApp). Apps Script
// has no native SMTP; MailApp/GmailApp would send from a Gmail/Workspace
// identity, not Zoho, so this project calls Zoho's REST API directly.
//
// Required Script Properties (see implementation guide for how to obtain
// each one from the Zoho API Console):
//   ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN, ZOHO_ACCOUNT_ID
// Optional:
//   ZOHO_ACCOUNTS_DOMAIN (default https://accounts.zoho.com)
//   ZOHO_API_DOMAIN      (default https://mail.zoho.com)
// None of these are ever hardcoded here — only read from Script Properties.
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

// Exchanges the stored Zoho refresh token for a short-lived access token.
// Cached for 50 minutes (Zoho access tokens last ~1 hour) so a burst of
// emails doesn't re-authenticate on every single send.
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

// Sends ONE email via the Zoho Mail API. Never throws — email delivery is
// best-effort and must never fail the underlying form submission (the sheet
// row is already saved by the time this runs); failures are logged only.
// No attachment parameter exists on purpose — callers must never attach
// documents, ID images, or other confidential material to an automated
// email (see the report / privacy policy for why).
//
// opts.service / opts.requestId / opts.notificationType are optional, but
// every call site in this file passes them — they're used only to write a
// row to the "Notification Log" tab (see logNotification_ below) so every
// send attempt, success or failure, is recorded somewhere a human can audit
// it. Logging failure never affects the send's own return value.
function sendZohoMail_(toAddress, subject, bodyHtml, opts) {
  opts = opts || {};
  var logService = opts.service || 'Unknown';
  var logRequestId = opts.requestId || '';
  var logType = opts.notificationType || subject;

  try {
    var cfg = getZohoConfig_();
    if (!cfg.clientId || !cfg.clientSecret || !cfg.refreshToken || !cfg.accountId) {
      Logger.log('sendZohoMail_: Zoho Mail is not configured (missing Script Properties) — skipping send to ' + toAddress);
      logNotification_(logService, logRequestId, logType, toAddress, subject, 'Skipped', 'Zoho Mail not configured');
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
      logNotification_(logService, logRequestId, logType, toAddress, subject, 'Sent', '');
      return { success: true };
    }

    Logger.log('sendZohoMail_: Zoho API returned ' + code + ' — ' + resp.getContentText());
    logNotification_(logService, logRequestId, logType, toAddress, subject, 'Failed', 'Zoho API ' + code);
    return { success: false, error: 'Zoho API ' + code };
  } catch (err) {
    Logger.log('sendZohoMail_ error: ' + err.toString());
    logNotification_(logService, logRequestId, logType, toAddress, subject, 'Failed', err.toString());
    return { success: false, error: err.toString() };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// NOTIFICATION LOG — one shared, append-only tab ("Notification Log") that
// records every notification attempt across RON, Apostille, and Translation:
// timestamp, service, Request ID, notification type, recipient, subject,
// result (Sent/Failed/Skipped), and any error. Never blocks a send — a
// logging failure is only logged to the execution log (Logger.log), never
// thrown back to the caller.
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

// Records a notification that was never attempted — a required field was
// missing (e.g. Action Required Details, Carrier/Tracking Number), a
// duplicate was suppressed, or a secure-link share failed — so the
// Notification Log always explains "why nothing was sent," not just
// "what was sent." Mirrors logNotification_'s signature; 'Result' is
// always 'Blocked' or 'Skipped' here, never 'Sent'/'Failed'.
function logBlockedNotification_(service, requestId, notificationType, recipient, result, reason) {
  Logger.log(service + ' / ' + notificationType + ' for ' + requestId + ' — ' + result + ': ' + reason);
  logNotification_(service, requestId, notificationType, recipient, notificationType, result, reason);
}

function createNotificationLogTab_(ss) {
  var sheet = ss.insertSheet(NOTIFICATION_LOG_SHEET_NAME);
  var numCols = NOTIFICATION_LOG_HEADERS.length;

  sheet.getRange(1, 1, 1, numCols).setValues([NOTIFICATION_LOG_HEADERS]);
  sheet.getRange(1, 1, 1, numCols)
    .setBackground('#0B1829').setFontColor('#C49A4A').setFontWeight('bold')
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
// BRANDED EMAIL TEMPLATE — shared wrapper so every notification across RON,
// Apostille, and Translation looks consistently like Ink & Seal Notary Pros,
// always shows the customer's name and Request ID, and never needs that
// boilerplate repeated by hand in each template below.
// ─────────────────────────────────────────────────────────────────────────────
function brandedEmailBody_(requestId, innerHtml) {
  return '<div style="font-family:Georgia,\'Times New Roman\',serif;max-width:560px;margin:0 auto;border:1px solid #E0DCD2;">' +
    '<div style="background:#0B1829;color:#C49A4A;padding:18px 24px;font-size:16px;font-weight:bold;letter-spacing:0.5px;">Ink &amp; Seal Notary Pros</div>' +
    '<div style="padding:24px;color:#1A1A1A;font-size:15px;line-height:1.6;">' + innerHtml + '</div>' +
    '<div style="padding:16px 24px;border-top:1px solid #E0DCD2;color:#6B6B6B;font-size:12px;">' +
    'Reference: <strong>' + (requestId || 'N/A') + '</strong>' +
    '<br>Questions about your order? Email <a href="mailto:' + SUPPORT_EMAIL + '" style="color:#0B1829;">' + SUPPORT_EMAIL + '</a>' +
    '</div></div>';
}

// ─────────────────────────────────────────────────────────────────────────────
// DUPLICATE-NOTIFICATION GUARD — used by Apostille and Translation status
// emails (RON's two existing status emails are simple enough, and few
// enough, that this hasn't been retrofitted onto RON this round — see the
// report). Reads/writes three columns on the row being edited:
//   'Resend Notification'        — staff sets to 'Yes' to force the very
//                                   next matching notification to send even
//                                   if it would otherwise look like a
//                                   duplicate; automatically reset to 'No'
//                                   immediately after that one send.
//   'Last Notification Type'     — the notification type last sent for
//                                   this row.
//   'Last Notification Sent At'  — when that last notification was sent.
// The SAME notification type sent again within NOTIFICATION_DEDUP_WINDOW_MS
// is treated as an accidental duplicate (e.g. a cell re-saved with the same
// value, or a trigger that double-fires) and skipped; a different type, or
// enough time elapsed, always sends normally. This is a per-row guard, not a
// one-time flag — the same status can always trigger again later (e.g. a
// corrected Status that was set back and then forward again).
// ─────────────────────────────────────────────────────────────────────────────
var NOTIFICATION_DEDUP_WINDOW_MS = 2 * 60 * 1000;

function shouldSendNotification_(sheet, headers, row, notificationType) {
  var resendColIdx = headers.indexOf('Resend Notification');
  if (resendColIdx !== -1) {
    var resendVal = String(sheet.getRange(row, resendColIdx + 1).getValue() || '').trim().toLowerCase();
    if (resendVal === 'yes') {
      sheet.getRange(row, resendColIdx + 1).setValue('No'); // consume the one-time override
      return true;
    }
  }

  var typeColIdx = headers.indexOf('Last Notification Type');
  var atColIdx   = headers.indexOf('Last Notification Sent At');
  if (typeColIdx !== -1 && atColIdx !== -1) {
    var lastType = sheet.getRange(row, typeColIdx + 1).getValue();
    var lastAt   = sheet.getRange(row, atColIdx + 1).getValue();
    if (lastType === notificationType && Object.prototype.toString.call(lastAt) === '[object Date]') {
      if ((Date.now() - lastAt.getTime()) < NOTIFICATION_DEDUP_WINDOW_MS) return false;
    }
  }
  return true;
}

function recordNotificationSent_(sheet, headers, row, notificationType) {
  var typeColIdx = headers.indexOf('Last Notification Type');
  var atColIdx   = headers.indexOf('Last Notification Sent At');
  if (typeColIdx !== -1) sheet.getRange(row, typeColIdx + 1).setValue(notificationType);
  if (atColIdx !== -1) sheet.getRange(row, atColIdx + 1).setValue(new Date());
}

// ─────────────────────────────────────────────────────────────────────────────
// CARRIER TRACKING LINKS — builds a clickable tracking URL from a carrier
// name + tracking number for Shipped notifications. Falls back to whatever
// manual URL staff typed into 'Tracking URL' if a carrier isn't recognized.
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

// ── Notification templates ──────────────────────────────────────────────────

// Internal staff notification — sent to ORDERS_EMAIL for RON/Apostille/
// Translation, or INFO_EMAIL for Contact. Always identifies the service,
// customer name, Request ID, and submission date, per the requirement.
function notifyInternalRequest_(toAddress, serviceLabel, fullName, requestId, submittedAt, extraLines) {
  var tz = Session.getScriptTimeZone();
  var whenStr = Utilities.formatDate(submittedAt, tz, 'MM/dd/yyyy hh:mm a');
  var lines = [
    'Service: ' + serviceLabel,
    'Customer: ' + (fullName || 'Not provided'),
    'Request ID: ' + requestId,
    'Submitted: ' + whenStr
  ].concat(extraLines || []);
  sendZohoMail_(toAddress, 'New ' + serviceLabel + ' Request — ' + requestId, '<p>' + lines.join('<br>') + '</p>', {
    service: serviceLabel, requestId: requestId, notificationType: 'Internal Notification'
  });
}

// Customer-facing "we received your request" confirmation for Apostille and
// Translation (RON has its own variant below, since it also needs to
// explain the BlueNotary hand-off). Never includes document content, ID
// images, or any attachment.
function sendServiceConfirmation_(serviceLabel, toAddress, fullName, requestId, submittedAt) {
  if (!toAddress) return;
  var tz = Session.getScriptTimeZone();
  var whenStr = Utilities.formatDate(submittedAt, tz, 'MM/dd/yyyy hh:mm a');
  var inner =
    '<p>Hi ' + (fullName || 'there') + ',</p>' +
    '<p>Thank you for your ' + serviceLabel + ' request with Ink &amp; Seal Notary Pros. We&rsquo;ve received it and will be in touch soon with next steps.</p>' +
    '<p><strong>Request ID:</strong> ' + requestId + '<br><strong>Submitted:</strong> ' + whenStr + '</p>';
  sendZohoMail_(toAddress, 'We received your ' + serviceLabel + ' request — ' + requestId, brandedEmailBody_(requestId, inner), {
    service: serviceLabel, requestId: requestId, notificationType: 'Request Received'
  });
}

// RON-specific confirmation — explains that BlueNotary (not this website)
// handles document upload, identity verification, and the session itself.
// Deliberately tells the customer NOT to reply with documents/ID images.
function sendRonConfirmation_(toAddress, fullName, requestId, submittedAt) {
  if (!toAddress) return;
  var tz = Session.getScriptTimeZone();
  var whenStr = Utilities.formatDate(submittedAt, tz, 'MM/dd/yyyy hh:mm a');
  var inner =
    '<p>Hi ' + (fullName || 'there') + ',</p>' +
    '<p>Thank you for your Remote Online Notarization request with Ink &amp; Seal Notary Pros. Our team will review your request and send a secure invitation through <strong>BlueNotary</strong>, our RON platform, with instructions to upload your documents, verify your identity, and complete your notarization session.</p>' +
    '<p><strong>Request ID:</strong> ' + requestId + '<br><strong>Submitted:</strong> ' + whenStr + '</p>' +
    '<p>Please do not reply to this email with documents or identification images — BlueNotary&rsquo;s secure invitation is the correct place to upload them.</p>';
  sendZohoMail_(toAddress, 'We received your RON request — ' + requestId, brandedEmailBody_(requestId, inner), {
    service: 'Remote Online Notarization', requestId: requestId, notificationType: 'Request Received'
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// APOSTILLE — "Apostille Requests" worksheet
// 28 columns, order must match the live sheet's header row. getHeaders()
// reads the sheet's actual row 1 at runtime, so appendRow places each value
// by NAME, not position.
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
  // ── Added for the Apostille notification expansion (see report) ──
  'Action Required Details',     'Carrier',                      'Tracking Number',
  'Tracking URL',                'Resend Notification',          'Last Notification Type',
  'Last Notification Sent At'
];

var APOSTILLE_STATUS_OPTIONS = [
  'New', 'Reviewing', 'Awaiting Documents', 'Documents Received',
  'Action Required', 'Quote Sent', 'Approved', 'Processing',
  'Shipped', 'Delivered', 'Completed', 'Cancelled'
];

var APOSTILLE_EXTRA_COLUMN_WIDTHS = {
  'Action Required Details': 260,
  'Carrier': 110,
  'Tracking Number': 160,
  'Tracking URL': 220,
  'Resend Notification': 140,
  'Last Notification Type': 170,
  'Last Notification Sent At': 170
};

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
  'Status':                      function ()     { return 'New';                        }
};

// ─────────────────────────────────────────────────────────────────────────────
// RON (Remote Online Notarization) — "RON Requests" worksheet. Request-only:
// no document columns, since BlueNotary (not this spreadsheet or any Drive
// folder here) holds RON documents, identity verification, signatures, and
// the session recording. 25 columns.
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
  'Status'
];

var RON_COLUMN_WIDTHS = {
  'Request ID': 160, 'Submission Date/Time': 150, 'Full Name': 160, 'Email': 200,
  'Phone': 120, 'State': 100, 'Preferred Contact Method': 170, 'Document Type': 180,
  'Number of Documents': 150, 'Number of Notarial Seals': 170, 'Additional Signers': 260,
  'Witness Required': 140, 'Witness Source': 210, 'Preferred Appointment Date': 170,
  'Preferred Appointment Time': 170, 'Time Zone': 120, 'ASAP Requested': 140,
  'Estimated Total': 150, 'Additional Notes': 240, 'Acknowledgment Accepted': 160,
  'Acknowledgment Timestamp': 190, 'BlueNotary Invitation Sent': 170, 'Payment Status': 150,
  'Session Status': 150, 'Status': 130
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
  // Admin/operational columns — not populated by the form itself, default to
  // their "nothing has happened yet" state. Staff update these manually as a
  // request progresses; onBusinessOpsEdit (below) watches these exact
  // columns to fire the matching automated customer email.
  'BlueNotary Invitation Sent': function ()     { return 'No';             },
  'Payment Status':             function ()     { return 'Not Started';    },
  'Session Status':             function ()     { return 'Not Scheduled';  },
  'Status':                     function ()     { return 'New';            }
};

// ─────────────────────────────────────────────────────────────────────────────
// CONTACT INQUIRIES — "Contact Inquiries" worksheet. No file upload path.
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
// TRANSLATION REQUESTS — "Translation Requests" worksheet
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
  // ── Added for the Translation notification expansion (see report) ──
  'Translation Type',       'Delivery Method',        'Estimated Completion Date',
  'Assigned Translator',    'Internal Notes',         'Translated Document Link',
  'Carrier',                'Tracking Number',        'Tracking URL',
  'Resend Notification',    'Last Notification Type', 'Last Notification Sent At'
];

var TRANSLATION_STATUS_OPTIONS = [
  'Review Pending', 'Quote Sent', 'Awaiting Documents', 'Documents Received',
  'Action Required', 'Awaiting Payment', 'In Translation', 'Quality Review',
  'Ready for Delivery', 'Digital Delivery Sent', 'Shipped', 'Delivered',
  'Revision Requested', 'Completed', 'Cancelled'
];

var TRANSLATION_PAYMENT_STATUS_OPTIONS = ['Unpaid', 'Invoice Sent', 'Paid', 'Refunded'];
var TRANSLATION_TYPE_OPTIONS = ['Certified', 'Standard'];
var TRANSLATION_DELIVERY_METHOD_OPTIONS = ['Digital Only', 'Physical Only', 'Digital + Physical'];

var TRANSLATION_EXTRA_COLUMN_WIDTHS = {
  'Translation Type': 120,
  'Delivery Method': 160,
  'Estimated Completion Date': 170,
  'Assigned Translator': 170,
  'Internal Notes': 260,
  'Translated Document Link': 260,
  'Carrier': 110,
  'Tracking Number': 160,
  'Tracking URL': 220,
  'Resend Notification': 140,
  'Last Notification Type': 170,
  'Last Notification Sent At': 170
};

// ─────────────────────────────────────────────────────────────────────────────
// doPost / doGet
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
// handleApostilleSubmission — writes to "Apostille Requests". Fully
// self-contained: its own spreadsheet lookup, own try/catch, own
// auto-create-tab fallback. A problem here never affects RON, Translation,
// or Contact.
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
      ['Destination: ' + (p.destinationCountry || 'Not specified')]);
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
// upload, no Drive folder. After the row is saved, staff review the request
// and manually send a BlueNotary invitation — marking "BlueNotary Invitation
// Sent" = Yes in the sheet fires the matching customer email automatically
// (see onBusinessOpsEdit below). No BlueNotary API integration exists here.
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
      ['Document type: ' + (p.documentType || 'Not specified')]);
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
// handleContactSubmission — writes to "Contact Inquiries". Internal
// notification goes to INFO_EMAIL (not ORDERS_EMAIL) per the general-contact
// routing requirement. No automated customer-facing reply is sent for
// Contact — only RON/Apostille/Translation get a confirmation email.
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
      ['Help topic: ' + (p.helpTopic || 'Not specified')]);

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
// handleTranslationSubmission — writes to "Translation Requests" in the SAME
// Business Operations spreadsheet as the other three services (previously
// this lived in a separate, original spreadsheet — now unified).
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

    var row = [
      orderNum,
      intakeDate,
      fullName,
      p.email               || '',
      p.phone               || '',
      p.sourceLanguage      || '',
      p.targetLanguage      || '',
      p.documentType        || '',
      p.numberOfPages       || '',
      p.addonNotarization   ? 'Yes' : '',
      p.addonApostille      ? 'Yes' : '',
      p.addonRush           ? 'Yes' : '',
      p.addonHardCopy       ? 'Yes' : '',
      p.specialInstructions || '',
      p.uploadedFileCount   || '0',
      p.estimatedTotal      ? '$' + p.estimatedTotal : '',
      'Review Pending',
      '',  // Quote Amount — filled in by admin after review
      '',  // Payment Status
      p.driveFolderLink     || '',
      'Certified',                                  // Translation Type — the live form offers only certified translation today
      p.addonHardCopy ? 'Digital + Physical' : 'Digital Only', // Delivery Method — derived from the existing Hard Copy add-on
      '',  // Estimated Completion Date — filled in by staff once known
      '',  // Assigned Translator — staff-only, never included in customer emails
      '',  // Internal Notes — staff-only, never included in customer emails
      '',  // Translated Document Link — staff pastes the finished file's Drive link here
      '',  // Carrier
      '',  // Tracking Number
      '',  // Tracking URL
      'No', // Resend Notification
      '',  // Last Notification Type
      ''   // Last Notification Sent At
    ];

    sheet.appendRow(row);

    Logger.log('handleTranslationSubmission: ' + orderNum + ' | ' + fullName);

    notifyInternalRequest_(ORDERS_EMAIL, 'Certified Translation', fullName, orderNum, submittedAt,
      ['Languages: ' + (p.sourceLanguage || '?') + ' → ' + (p.targetLanguage || '?')]);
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
// handleFileUpload — called by doPost when the JSON body contains
// action:'upload_files'. Apostille and Translation ONLY — RON never calls
// this (the RON form has no upload step; see services/notary/index.html).
//
// Routes by Request ID prefix:
//   - orderNumber starts with 'TR-'  -> "Translation Requests" Drive folder
//     (previously, every non-RON upload — including Translation's TR-
//     prefixed orders — fell into the Apostille folder/sheet by mistake;
//     this explicit check fixes that misfiling.)
//   - anything else (incl. 'IS-AP-...') -> "Apostille Requests" Drive folder
//
// 1. Finds (or creates) "Ink & Seal Notary Pros" in Drive.
// 2. Finds (or creates) "Apostille Requests" or "Translation Requests" inside it.
// 3. Finds (or creates) a leaf folder named EXACTLY the Request ID — safe to
//    retry without creating a duplicate folder.
// 4. Decodes and saves each file inside the request folder.
// 5. Writes the folder URL back to the matching row in the Business
//    Operations spreadsheet's matching tab.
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
// onBusinessOpsEdit — INSTALLABLE "on edit" trigger (must be installed via
// createBusinessOpsEditTrigger() below — a plain onEdit(e) function runs as
// a SIMPLE trigger, which Apps Script forbids from calling UrlFetchApp, so
// this is deliberately named differently and wired up as an installable
// trigger instead). Fires an automated customer email when staff change a
// specific status column, covering "order status updates" / "appointment
// confirmations" / "payment instructions" / "service completion
// notifications" without needing new code deployed for each change.
//
// Document-receipt and shipping/tracking emails are NOT automated here —
// there is no tracked sheet column for either yet. Send those manually
// until/unless that workflow is defined and a column added for it.
// ─────────────────────────────────────────────────────────────────────────────
function onBusinessOpsEdit(e) {
  try {
    var sheet = e.range.getSheet();
    var sheetName = sheet.getName();
    var row = e.range.getRow();
    if (row < 2) return; // header row

    var headers = getHeaders(sheet);
    var col = e.range.getColumn();
    var colName = headers[col - 1];
    var newValue = String(e.value == null ? '' : e.value).trim();

    if (sheetName === RON_SHEET_NAME) {
      handleRonStatusEdit_(sheet, headers, row, colName, newValue);
    } else if (sheetName === APOSTILLE_SHEET_NAME) {
      handleApostilleStatusEdit_(sheet, headers, row, colName, newValue);
    } else if (sheetName === TRANSLATION_SHEET_NAME) {
      handleTranslationStatusEdit_(sheet, headers, row, colName, newValue);
    }
  } catch (err) {
    Logger.log('onBusinessOpsEdit error: ' + err.toString());
  }
}

// RON's two status emails are simple enough (two triggers total) that the
// duplicate-notification guard / branded template used by Apostille and
// Translation below has not been retrofitted here this round — left exactly
// as before, only passing logging opts through to sendZohoMail_ is new.
function handleRonStatusEdit_(sheet, headers, row, colName, newValue) {
  var rowVals = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  function get(name) {
    var idx = headers.indexOf(name);
    return idx === -1 ? '' : rowVals[idx];
  }
  var requestId = get('Request ID');
  var email     = get('Email');
  var fullName  = get('Full Name');
  if (!requestId || !email) return;

  if (colName === 'BlueNotary Invitation Sent' && newValue === 'Yes') {
    sendZohoMail_(email, 'Your BlueNotary invitation is on its way — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>We&rsquo;ve sent your secure BlueNotary invitation for request <strong>' + requestId + '</strong>. Check your inbox (and spam folder) for an email from BlueNotary with instructions to upload your documents, verify your identity, and complete your notarization session.</p>' +
      '<p>&mdash; Ink &amp; Seal Notary Pros</p>', {
        service: 'Remote Online Notarization', requestId: requestId, notificationType: 'BlueNotary Invitation Sent'
      });
  } else if (colName === 'Session Status' && newValue === 'Completed') {
    sendZohoMail_(email, 'Your notarization session is complete — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your Remote Online Notarization session for request <strong>' + requestId + '</strong> is complete. Your notarized documents and session record are maintained securely through BlueNotary.</p>' +
      '<p>&mdash; Ink &amp; Seal Notary Pros</p>', {
        service: 'Remote Online Notarization', requestId: requestId, notificationType: 'Session Completed'
      });
  }
}

// Parses a Google Drive share URL, grants VIEW access to the given email
// address specifically (not "anyone with the link"), and returns the file's
// URL. Used by Digital Delivery Sent notifications so a translated document
// is never shared more broadly than "this one customer can see this one
// file." Returns { success:false, error } without sending anything if the
// link can't be parsed or sharing fails — callers must never fall back to
// treating the raw pasted link as already secure.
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

// ─────────────────────────────────────────────────────────────────────────────
// APOSTILLE status-change notifications. Covers the full lifecycle: document
// receipt, action-required follow-ups, processing, shipping (with carrier
// tracking), and delivery confirmation — on top of the pre-existing Quote
// Sent / Payment Received / Completed emails.
// ─────────────────────────────────────────────────────────────────────────────
function handleApostilleStatusEdit_(sheet, headers, row, colName, newValue) {
  var rowVals = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  function get(name) {
    var idx = headers.indexOf(name);
    return idx === -1 ? '' : rowVals[idx];
  }
  var requestId = get('Request ID');
  var email     = get('Email');
  var fullName  = get('Full Name');
  if (!requestId || !email) return;

  var serviceLabel = 'Apostille Coordination';

  function send(notificationType, subject, inner) {
    if (!shouldSendNotification_(sheet, headers, row, notificationType)) {
      logBlockedNotification_(serviceLabel, requestId, notificationType, email, 'Skipped',
        'Duplicate suppressed — the same notification type was already sent within the last 2 minutes. Set "Resend Notification" to Yes to force it through.');
      return;
    }
    sendZohoMail_(email, subject, brandedEmailBody_(requestId, inner), {
      service: serviceLabel, requestId: requestId, notificationType: notificationType
    });
    recordNotificationSent_(sheet, headers, row, notificationType);
  }

  if (colName === 'Status' && newValue === 'Documents Received') {
    send('Documents Received', 'We received your documents — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>We&rsquo;ve received the physical documents for your Apostille Coordination request <strong>' + requestId + '</strong>. Our team will begin reviewing them shortly.</p>');

  } else if (colName === 'Status' && newValue === 'Action Required') {
    var details = get('Action Required Details');
    if (!details) {
      logBlockedNotification_(serviceLabel, requestId, 'Action Required', email, 'Blocked',
        '"Action Required Details" is empty. Fill in that column, then re-set Status (or use Resend Notification) to send it.');
      return;
    }
    send('Action Required', 'Action needed on your Apostille request — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>We need some additional information or documents to continue processing your Apostille Coordination request <strong>' + requestId + '</strong>:</p>' +
      '<p style="background:#FBF3E3;border-left:3px solid #C49A4A;padding:10px 14px;">' + details + '</p>' +
      '<p>Please reply to ' + SUPPORT_EMAIL + ' referencing your Request ID, or call us, so we can resolve this quickly.</p>');

  } else if (colName === 'Status' && newValue === 'Processing') {
    send('Processing', 'Your Apostille request is being processed — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your documents for request <strong>' + requestId + '</strong> are now being processed for apostille certification.</p>');

  } else if (colName === 'Status' && newValue === 'Shipped') {
    var carrier  = get('Carrier');
    var tracking = get('Tracking Number');
    if (!carrier || !tracking) {
      logBlockedNotification_(serviceLabel, requestId, 'Shipped', email, 'Blocked',
        'Carrier and/or Tracking Number is missing. Carrier="' + carrier + '", Tracking Number="' + tracking + '".');
      return;
    }
    var trackUrl = buildTrackingUrl_(carrier, tracking, get('Tracking URL'));
    send('Shipped', 'Your Apostille documents have shipped — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your completed documents for request <strong>' + requestId + '</strong> are on the way.</p>' +
      '<p><strong>Carrier:</strong> ' + carrier + '<br><strong>Tracking Number:</strong> ' + tracking + '</p>' +
      (trackUrl ? '<p><a href="' + trackUrl + '" style="color:#0B1829;font-weight:bold;">Track your shipment</a></p>' : ''));

  } else if (colName === 'Status' && newValue === 'Delivered') {
    if (!get('Tracking Number')) {
      logBlockedNotification_(serviceLabel, requestId, 'Delivered', email, 'Blocked',
        'No Tracking Number on file. Delivered is never automatic; it requires a prior verified Shipped step with real carrier tracking on file.');
      return;
    }
    send('Delivered', 'Your Apostille documents have been delivered — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Delivery of your documents for request <strong>' + requestId + '</strong> has been confirmed. Thank you for choosing Ink &amp; Seal Notary Pros.</p>');

  } else if (colName === 'Status' && newValue === 'Quote Sent') {
    var amount = get('Quote Amount');
    send('Quote Sent', 'Payment instructions for your Apostille request — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your quote is ready for request <strong>' + requestId + '</strong>' + (amount ? (': <strong>$' + amount + '</strong>') : '') + '.</p>' +
      '<p>Our team will follow up shortly with payment instructions, or you can reach us at ' + SUPPORT_EMAIL + ' referencing your Request ID.</p>');

  } else if (colName === 'Payment Status' && newValue === 'Paid') {
    send('Payment Received', 'Payment received — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>We&rsquo;ve received your payment for request <strong>' + requestId + '</strong>. Thank you!</p>');

  } else if (colName === 'Status' && newValue === 'Completed') {
    send('Completed', 'Your Apostille request is complete — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your request <strong>' + requestId + '</strong> has been completed.</p>');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// TRANSLATION status-change notifications. Covers the full certified-
// translation lifecycle, including a secure, access-controlled digital
// delivery link (never a public "anyone with the link" share) and the same
// carrier-tracking-gated Shipped/Delivered emails as Apostille.
// ─────────────────────────────────────────────────────────────────────────────
function handleTranslationStatusEdit_(sheet, headers, row, colName, newValue) {
  var rowVals = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  function get(name) {
    var idx = headers.indexOf(name);
    return idx === -1 ? '' : rowVals[idx];
  }
  var requestId = get('Order Number');
  var email     = get('Email Address');
  var fullName  = get('Full Name');
  if (!requestId || !email) return;

  var serviceLabel = 'Certified Translation';
  var tz = Session.getScriptTimeZone();
  var etaRaw = get('Estimated Completion Date');
  var etaStr = '';
  if (etaRaw) {
    etaStr = (Object.prototype.toString.call(etaRaw) === '[object Date]')
      ? Utilities.formatDate(etaRaw, tz, 'MM/dd/yyyy') : String(etaRaw);
  }
  var etaLine = etaStr ? ('<p><strong>Estimated completion:</strong> ' + etaStr + '</p>') : '';

  function send(notificationType, subject, inner) {
    if (!shouldSendNotification_(sheet, headers, row, notificationType)) {
      logBlockedNotification_(serviceLabel, requestId, notificationType, email, 'Skipped',
        'Duplicate suppressed — the same notification type was already sent within the last 2 minutes. Set "Resend Notification" to Yes to force it through.');
      return;
    }
    sendZohoMail_(email, subject, brandedEmailBody_(requestId, inner), {
      service: serviceLabel, requestId: requestId, notificationType: notificationType
    });
    recordNotificationSent_(sheet, headers, row, notificationType);
  }

  if (colName === 'Status' && newValue === 'Quote Sent') {
    var amount = get('Quote Amount');
    send('Quote Sent', 'Your Certified Translation quote is ready — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your quote is ready for request <strong>' + requestId + '</strong>' + (amount ? (': <strong>$' + amount + '</strong>') : '') + '.</p>' +
      etaLine +
      '<p>Our team will follow up shortly with payment instructions, or you can reach us at ' + SUPPORT_EMAIL + ' referencing your Request ID.</p>');

  } else if (colName === 'Payment Status' && newValue === 'Paid') {
    send('Payment Received', 'Payment received — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>We&rsquo;ve received your payment for request <strong>' + requestId + '</strong>. Thank you!</p>' + etaLine);

  } else if (colName === 'Status' && newValue === 'Documents Received') {
    send('Documents Received', 'We received your documents — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>We&rsquo;ve received the documents for your Certified Translation request <strong>' + requestId + '</strong>.</p>' + etaLine);

  } else if (colName === 'Status' && newValue === 'Action Required') {
    var details = get('Action Required Details');
    if (!details) {
      logBlockedNotification_(serviceLabel, requestId, 'Action Required', email, 'Blocked',
        '"Action Required Details" is empty. Fill in that column, then re-set Status (or use Resend Notification) to send it.');
      return;
    }
    send('Action Required', 'Action needed on your translation request — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>We need some additional information to continue with your Certified Translation request <strong>' + requestId + '</strong>:</p>' +
      '<p style="background:#FBF3E3;border-left:3px solid #C49A4A;padding:10px 14px;">' + details + '</p>' +
      '<p>Please reply to ' + SUPPORT_EMAIL + ' referencing your Request ID.</p>');

  } else if (colName === 'Status' && newValue === 'In Translation') {
    send('In Translation', 'Your documents are being translated — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your request <strong>' + requestId + '</strong> is now being translated by our team.</p>' + etaLine);

  } else if (colName === 'Status' && newValue === 'Quality Review') {
    send('Quality Review', 'Your translation is in quality review — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your translated documents for request <strong>' + requestId + '</strong> are in final quality review.</p>' + etaLine);

  } else if (colName === 'Status' && newValue === 'Ready for Delivery') {
    send('Ready for Delivery', 'Your translation is ready — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your Certified Translation for request <strong>' + requestId + '</strong> is complete and ready for delivery.</p>');

  } else if (colName === 'Status' && newValue === 'Digital Delivery Sent') {
    var fileLink = get('Translated Document Link');
    if (!fileLink) {
      logBlockedNotification_(serviceLabel, requestId, 'Digital Delivery Sent', email, 'Blocked',
        '"Translated Document Link" is empty.');
      return;
    }
    var shareResult = shareDriveFileWithCustomer_(fileLink, email);
    if (!shareResult.success) {
      logBlockedNotification_(serviceLabel, requestId, 'Digital Delivery Sent', email, 'Failed',
        'Could not grant secure Drive access: ' + shareResult.error + ' (never falls back to treating the link as already shared).');
      return;
    }
    send('Digital Delivery Sent', 'Your translated document is ready to view — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your certified translation for request <strong>' + requestId + '</strong> is ready. We&rsquo;ve granted your email address (' + email + ') secure access to the file below — this link is restricted to you, not publicly accessible.</p>' +
      '<p><a href="' + shareResult.url + '" style="color:#0B1829;font-weight:bold;">View your translated document</a></p>');

  } else if (colName === 'Status' && newValue === 'Shipped') {
    var carrier  = get('Carrier');
    var tracking = get('Tracking Number');
    if (!carrier || !tracking) {
      logBlockedNotification_(serviceLabel, requestId, 'Shipped', email, 'Blocked',
        'Carrier and/or Tracking Number is missing. Carrier="' + carrier + '", Tracking Number="' + tracking + '".');
      return;
    }
    var trackUrl = buildTrackingUrl_(carrier, tracking, get('Tracking URL'));
    send('Shipped', 'Your translated documents have shipped — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your printed certified translation for request <strong>' + requestId + '</strong> is on the way.</p>' +
      '<p><strong>Carrier:</strong> ' + carrier + '<br><strong>Tracking Number:</strong> ' + tracking + '</p>' +
      (trackUrl ? '<p><a href="' + trackUrl + '" style="color:#0B1829;font-weight:bold;">Track your shipment</a></p>' : ''));

  } else if (colName === 'Status' && newValue === 'Delivered') {
    if (!get('Tracking Number')) {
      logBlockedNotification_(serviceLabel, requestId, 'Delivered', email, 'Blocked',
        'No Tracking Number on file. Delivered is never automatic.');
      return;
    }
    send('Delivered', 'Your translated documents have been delivered — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Delivery of your documents for request <strong>' + requestId + '</strong> has been confirmed. Thank you for choosing Ink &amp; Seal Notary Pros.</p>');

  } else if (colName === 'Status' && newValue === 'Revision Requested') {
    send('Revision Requested', 'Revision request received — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>We&rsquo;ve logged a revision request for your Certified Translation request <strong>' + requestId + '</strong>. Our team will follow up with next steps.</p>');

  } else if (colName === 'Status' && newValue === 'Completed') {
    send('Completed', 'Your Certified Translation request is complete — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your request <strong>' + requestId + '</strong> has been completed.</p>');
  }
}

// Idempotent installer for the trigger above — safe to re-run.
function createBusinessOpsEditTrigger() {
  var ssId = getBusinessOpsSpreadsheetId_();
  var ss = SpreadsheetApp.openById(ssId);
  var existing = ScriptApp.getProjectTriggers().filter(function (t) {
    return t.getHandlerFunction() === 'onBusinessOpsEdit';
  });
  if (existing.length) {
    Logger.log('createBusinessOpsEditTrigger: trigger already installed — no changes made.');
    return;
  }
  ScriptApp.newTrigger('onBusinessOpsEdit').forSpreadsheet(ss).onEdit().create();
  Logger.log('createBusinessOpsEditTrigger: installed onEdit trigger on ' + ss.getName());
}

// ─────────────────────────────────────────────────────────────────────────────
// ONE-TIME SETUP — run createBusinessOperationsSpreadsheet() once from the
// Apps Script editor's function dropdown, then paste the logged Sheet ID
// into Script Properties as BUSINESS_OPS_SPREADSHEET_ID.
// ─────────────────────────────────────────────────────────────────────────────
function createBusinessOperationsSpreadsheet() {
  var ss = SpreadsheetApp.create('Ink & Seal Pros — Business Operations');
  var defaultSheet = ss.getSheets()[0]; // Apps Script's implicit first sheet

  createRonRequestsTab_(ss);
  createApostilleRequestsTab_(ss);
  createTranslationRequestsTab_(ss);
  createContactInquiriesTab_(ss);
  createNotificationLogTab_(ss);

  ss.deleteSheet(defaultSheet);

  Logger.log('Business Operations spreadsheet created: ' + ss.getName());
  Logger.log('URL: ' + ss.getUrl());
  Logger.log('>>> Paste this Sheet ID into Script Properties as BUSINESS_OPS_SPREADSHEET_ID:');
  Logger.log(ss.getId());
}

// ─────────────────────────────────────────────────────────────────────────────
// MIGRATIONS — run each of these ONCE from the Apps Script editor's function
// dropdown against the LIVE, already-configured Business Operations
// spreadsheet. Both are purely additive and safe to re-run: they only ever
// append a missing column at the end of the sheet (never rename, reorder,
// or delete an existing column), so every existing row and every existing
// formula/reference by column name keeps working exactly as before.
// ─────────────────────────────────────────────────────────────────────────────
function getHeadersRaw_(sheet) {
  if (sheet.getLastRow() === 0 || sheet.getLastColumn() === 0) return [];
  return sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
}

function appendMissingColumns_(sheet, requiredHeaders) {
  var currentHeaders = getHeadersRaw_(sheet);
  var added = [];
  requiredHeaders.forEach(function (name) {
    if (currentHeaders.indexOf(name) === -1) {
      var col = sheet.getLastColumn() + 1;
      sheet.getRange(1, col).setValue(name)
        .setBackground('#0B1829').setFontColor('#C49A4A').setFontWeight('bold').setFontSize(10);
      currentHeaders.push(name);
      added.push(name);
    }
  });
  return added;
}

function migrateApostilleNotificationColumns() {
  var ss = SpreadsheetApp.openById(getBusinessOpsSpreadsheetId_());
  var sheet = ss.getSheetByName(APOSTILLE_SHEET_NAME);
  if (!sheet) { Logger.log('migrateApostilleNotificationColumns: "' + APOSTILLE_SHEET_NAME + '" tab not found — nothing to migrate.'); return; }

  var added = appendMissingColumns_(sheet, [
    'Action Required Details', 'Carrier', 'Tracking Number', 'Tracking URL',
    'Resend Notification', 'Last Notification Type', 'Last Notification Sent At'
  ]);

  addDropdown(sheet, 'Status', APOSTILLE_STATUS_OPTIONS);
  addDropdown(sheet, 'Carrier', SHIPPING_CARRIERS);
  addDropdown(sheet, 'Resend Notification', ['No', 'Yes']);
  setColumnFormat(sheet, 'Last Notification Sent At', 'MM/dd/yyyy hh:mm a');
  setColumnFormat(sheet, 'Tracking Number', '@'); // plain text — preserves leading zeros
  setColumnFormat(sheet, 'Tracking URL', '@');
  Object.keys(APOSTILLE_EXTRA_COLUMN_WIDTHS).forEach(function (name) {
    var col = liveCol_(sheet, name);
    if (col) sheet.setColumnWidth(col, APOSTILLE_EXTRA_COLUMN_WIDTHS[name]);
  });

  Logger.log('migrateApostilleNotificationColumns: added columns: ' + (added.length ? added.join(', ') : '(none — already up to date)'));
  Logger.log('migrateApostilleNotificationColumns: Status dropdown refreshed (now includes Documents Received / Action Required / Shipped / Delivered). All existing rows and data were left untouched.');
}

function migrateTranslationNotificationColumns() {
  var ss = SpreadsheetApp.openById(getBusinessOpsSpreadsheetId_());
  var sheet = ss.getSheetByName(TRANSLATION_SHEET_NAME);
  if (!sheet) { Logger.log('migrateTranslationNotificationColumns: "' + TRANSLATION_SHEET_NAME + '" tab not found — nothing to migrate.'); return; }

  var added = appendMissingColumns_(sheet, [
    'Translation Type', 'Delivery Method', 'Estimated Completion Date',
    'Assigned Translator', 'Internal Notes', 'Translated Document Link',
    'Carrier', 'Tracking Number', 'Tracking URL',
    'Resend Notification', 'Last Notification Type', 'Last Notification Sent At'
  ]);

  translationAddDropdown_(sheet, 'Status',           TRANSLATION_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Payment Status',    TRANSLATION_PAYMENT_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Translation Type',  TRANSLATION_TYPE_OPTIONS);
  translationAddDropdown_(sheet, 'Delivery Method',   TRANSLATION_DELIVERY_METHOD_OPTIONS);
  translationAddDropdown_(sheet, 'Carrier',           SHIPPING_CARRIERS);
  translationAddDropdown_(sheet, 'Resend Notification', ['No', 'Yes']);
  translationSetColumnFormat_(sheet, 'Estimated Completion Date', 'MM/dd/yyyy');
  translationSetColumnFormat_(sheet, 'Last Notification Sent At', 'MM/dd/yyyy hh:mm a');
  translationSetColumnFormat_(sheet, 'Tracking Number', '@'); // plain text — preserves leading zeros
  translationSetColumnFormat_(sheet, 'Tracking URL', '@');
  Object.keys(TRANSLATION_EXTRA_COLUMN_WIDTHS).forEach(function (name) {
    var col = liveCol_(sheet, name);
    if (col) sheet.setColumnWidth(col, TRANSLATION_EXTRA_COLUMN_WIDTHS[name]);
  });
  protectTranslationPrivateColumns_(sheet);

  // Backfill existing rows so old records aren't left blank where a sensible
  // default exists (purely additive — never touches any other column).
  var typeCol = liveCol_(sheet, 'Translation Type');
  var resendCol = liveCol_(sheet, 'Resend Notification');
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    if (typeCol) {
      var typeRange = sheet.getRange(2, typeCol, lastRow - 1, 1);
      var typeVals = typeRange.getValues().map(function (r) { return [r[0] || 'Certified']; });
      typeRange.setValues(typeVals);
    }
    if (resendCol) {
      var resendRange = sheet.getRange(2, resendCol, lastRow - 1, 1);
      var resendVals = resendRange.getValues().map(function (r) { return [r[0] || 'No']; });
      resendRange.setValues(resendVals);
    }
  }

  Logger.log('migrateTranslationNotificationColumns: added columns: ' + (added.length ? added.join(', ') : '(none — already up to date)'));
  Logger.log('migrateTranslationNotificationColumns: Status/Payment Status dropdowns refreshed. All existing rows and data were left untouched (only blank Translation Type/Resend Notification cells were backfilled with defaults).');
}

// ─────────────────────────────────────────────────────────────────────────────
// REPAIR — run this ONCE from the Apps Script editor's function dropdown.
//
// Root cause of the reported bugs: the dropdown/format helpers used by the
// two migration functions above resolved a column's position by looking
// its name up in the hardcoded HEADERS / TRANSLATION_HEADERS constants,
// instead of the live sheet's own header row. If the live sheet's real
// column order had drifted from those constants for any reason, a
// dropdown or format rule could land on the wrong live column — which is
// exactly what put dropdown lists on "Action Required Details" /
// "Tracking Number" / "Tracking URL" and left the real "Carrier"/"Tracking
// Number" cells unable to hold valid data, so Shipped silently failed its
// (correct) safety check — and because that check only wrote to the
// execution log, not the Notification Log, there was no record of why.
//
// Both root causes are now fixed structurally: every dropdown/format
// helper resolves columns from the sheet's own header row via liveCol_,
// and every blocked/skipped send now logs to "Notification Log" via
// logBlockedNotification_. This function repairs the LIVE sheet's
// validation rules and number formats to match that fix, using the same
// live-header resolution, without you having to click through every
// column by hand.
//
// Purely corrective: clears/reapplies data validation and number formats
// only. Never adds, removes, renames, or reorders a column, and never
// changes any cell's VALUE — if a tracking number already lost a leading
// zero before this fix (because the column had no plain-text format yet),
// that specific already-typed value isn't recovered; only re-entering it
// after this repair runs will stick correctly. Safe to re-run.
// ─────────────────────────────────────────────────────────────────────────────
function repairBusinessOperationsValidation() {
  var ss = SpreadsheetApp.openById(getBusinessOpsSpreadsheetId_());

  var apostille = ss.getSheetByName(APOSTILLE_SHEET_NAME);
  if (apostille) repairApostilleValidation_(apostille);
  else Logger.log('repairBusinessOperationsValidation: "' + APOSTILLE_SHEET_NAME + '" tab not found — skipped.');

  var translation = ss.getSheetByName(TRANSLATION_SHEET_NAME);
  if (translation) repairTranslationValidation_(translation);
  else Logger.log('repairBusinessOperationsValidation: "' + TRANSLATION_SHEET_NAME + '" tab not found — skipped.');

  Logger.log('repairBusinessOperationsValidation: done. No columns were added, removed, or reordered, and no row data was changed.');
}

function repairApostilleValidation_(sheet) {
  // Clear every column's validation first, then re-apply dropdowns ONLY to
  // the columns that should have one — this fixes a mistargeted rule no
  // matter which column it actually landed on.
  getHeadersRaw_(sheet).forEach(function (name) { clearValidation_(sheet, name); });

  addDropdown(sheet, 'Review Speed',              ['Standard Review','Same-Day Review']);
  addDropdown(sheet, 'Processing Speed',          ['Standard Processing','Rush Processing']);
  addDropdown(sheet, 'Return Delivery',           ['USPS Priority','Overnight','International']);
  addDropdown(sheet, 'Certified Copy / Original', ['Yes','No','Not Sure']);
  addDropdown(sheet, 'Already Notarized',         ['Yes','No','Not Sure']);
  addDropdown(sheet, 'Corporate Status',          ['Yes','No','Not Sure','Not Applicable']);
  addDropdown(sheet, 'Documents Provided Later',  ['Yes','No']);
  addDropdown(sheet, 'Acknowledgment Accepted',   ['Yes','No']);
  addDropdown(sheet, 'Status',                    APOSTILLE_STATUS_OPTIONS);
  addDropdown(sheet, 'Carrier',                   SHIPPING_CARRIERS);
  addDropdown(sheet, 'Resend Notification',       ['No', 'Yes']);

  // Free-text fields that must never be restricted; plain-text format on
  // the two that can contain leading zeros or URL characters a "General"
  // cell format could otherwise mangle.
  setColumnFormat(sheet, 'Tracking Number', '@');
  setColumnFormat(sheet, 'Tracking URL', '@');

  Logger.log('repairApostilleValidation_: cleared all dropdown rules on "Apostille Requests" and reapplied them only to Review Speed / Processing Speed / Return Delivery / Certified Copy / Already Notarized / Corporate Status / Documents Provided Later / Acknowledgment Accepted / Status / Carrier / Resend Notification. "Action Required Details" / "Tracking Number" / "Tracking URL" (and every other column) are now unrestricted free text; Tracking Number/URL are plain-text formatted so leading zeros survive.');
}

function repairTranslationValidation_(sheet) {
  getHeadersRaw_(sheet).forEach(function (name) { clearValidation_(sheet, name); });

  translationAddDropdown_(sheet, 'Status',             TRANSLATION_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Payment Status',     TRANSLATION_PAYMENT_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Translation Type',   TRANSLATION_TYPE_OPTIONS);
  translationAddDropdown_(sheet, 'Delivery Method',    TRANSLATION_DELIVERY_METHOD_OPTIONS);
  translationAddDropdown_(sheet, 'Carrier',            SHIPPING_CARRIERS);
  translationAddDropdown_(sheet, 'Resend Notification', ['No', 'Yes']);

  translationSetColumnFormat_(sheet, 'Tracking Number', '@');
  translationSetColumnFormat_(sheet, 'Tracking URL', '@');

  protectTranslationPrivateColumns_(sheet);

  Logger.log('repairTranslationValidation_: cleared all dropdown rules on "Translation Requests" and reapplied them only to Status / Payment Status / Translation Type / Delivery Method / Carrier / Resend Notification. "Action Required Details" / "Tracking Number" / "Tracking URL" / "Assigned Translator" / "Internal Notes" / "Translated Document Link" (and every other column) are now unrestricted free text; Tracking Number/URL are plain-text formatted so leading zeros survive.');
}

function createRonRequestsTab_(ss) {
  var sheet = ss.insertSheet(RON_SHEET_NAME);
  var numCols = RON_HEADERS.length;

  sheet.getRange(1, 1, 1, numCols).setValues([RON_HEADERS]);
  sheet.getRange(1, 1, 1, numCols)
    .setBackground('#0B1829').setFontColor('#C49A4A').setFontWeight('bold')
    .setFontSize(10).setVerticalAlignment('middle').setWrap(false);
  sheet.setRowHeight(1, 36);
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, numCols).createFilter();

  sheet.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=MOD(ROW(),2)=0')
      .setBackground('#F7F4EE')
      .setRanges([sheet.getRange(2, 1, 1000, numCols)])
      .build()
  ]);

  RON_HEADERS.forEach(function (name, i) {
    var w = RON_COLUMN_WIDTHS[name];
    if (w) sheet.setColumnWidth(i + 1, w);
  });

  ronAddDropdown_(sheet, 'Witness Required',           ['Yes', 'No']);
  ronAddDropdown_(sheet, 'ASAP Requested',              ['Yes', 'No']);
  ronAddDropdown_(sheet, 'Acknowledgment Accepted',     ['Yes', 'No']);
  ronAddDropdown_(sheet, 'BlueNotary Invitation Sent',  ['Yes', 'No']);
  ronAddDropdown_(sheet, 'Payment Status',              ['Not Started', 'Invitation Sent', 'Paid', 'Refunded']);
  ronAddDropdown_(sheet, 'Session Status',              ['Not Scheduled', 'Scheduled', 'Completed', 'No Show', 'Cancelled']);
  ronAddDropdown_(sheet, 'Status', [
    'New', 'Reviewing', 'Ready for Invitation',
    'Invitation Sent', 'Completed', 'Cancelled'
  ]);

  ronSetColumnFormat_(sheet, 'Request ID', '@');
  ronSetColumnFormat_(sheet, 'Submission Date/Time',       'MM/dd/yyyy hh:mm a');
  ronSetColumnFormat_(sheet, 'Acknowledgment Timestamp',   'MM/dd/yyyy hh:mm a');
  ronSetColumnFormat_(sheet, 'Preferred Appointment Date', 'MM/dd/yyyy');
  ronSetColumnFormat_(sheet, 'Estimated Total',            '$#,##0.00');

  return sheet;
}

function createApostilleRequestsTab_(ss) {
  var sheet = ss.insertSheet(APOSTILLE_SHEET_NAME);
  var numCols = HEADERS.length;

  sheet.getRange(1, 1, 1, numCols).setValues([HEADERS]);
  sheet.getRange(1, 1, 1, numCols)
    .setBackground('#0B1829').setFontColor('#C49A4A').setFontWeight('bold')
    .setFontSize(10).setVerticalAlignment('middle').setWrap(false);
  sheet.setRowHeight(1, 36);
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, numCols).createFilter();

  sheet.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=MOD(ROW(),2)=0')
      .setBackground('#F7F4EE')
      .setRanges([sheet.getRange(2, 1, 1000, numCols)])
      .build()
  ]);

  var widths = {
    1:160, 2:150, 3:160, 4:200, 5:120, 6:100,
    7:170, 8:160, 9:190, 10:170, 11:140, 12:180,
    13:190, 14:180, 15:150, 16:150, 17:180, 18:120,
    19:150, 20:160, 21:140, 22:130, 23:170, 24:220,
    25:240, 26:160, 27:170, 28:150
  };
  Object.keys(widths).forEach(function (col) {
    sheet.setColumnWidth(Number(col), widths[col]);
  });
  Object.keys(APOSTILLE_EXTRA_COLUMN_WIDTHS).forEach(function (name) {
    var col = liveCol_(sheet, name);
    if (col) sheet.setColumnWidth(col, APOSTILLE_EXTRA_COLUMN_WIDTHS[name]);
  });

  addDropdown(sheet, 'Review Speed',              ['Standard Review','Same-Day Review']);
  addDropdown(sheet, 'Processing Speed',          ['Standard Processing','Rush Processing']);
  addDropdown(sheet, 'Return Delivery',           ['USPS Priority','Overnight','International']);
  addDropdown(sheet, 'Certified Copy / Original', ['Yes','No','Not Sure']);
  addDropdown(sheet, 'Already Notarized',         ['Yes','No','Not Sure']);
  addDropdown(sheet, 'Corporate Status',          ['Yes','No','Not Sure','Not Applicable']);
  addDropdown(sheet, 'Documents Provided Later',  ['Yes','No']);
  addDropdown(sheet, 'Acknowledgment Accepted',   ['Yes','No']);
  addDropdown(sheet, 'Status', APOSTILLE_STATUS_OPTIONS);
  addDropdown(sheet, 'Carrier',                   SHIPPING_CARRIERS);
  addDropdown(sheet, 'Resend Notification',       ['No', 'Yes']);

  setColumnFormat(sheet, 'Request ID', '@');
  setColumnFormat(sheet, 'Submission Date/Time',     'MM/dd/yyyy hh:mm a');
  setColumnFormat(sheet, 'Acknowledgment Timestamp', 'MM/dd/yyyy hh:mm a');
  setColumnFormat(sheet, 'Last Notification Sent At', 'MM/dd/yyyy hh:mm a');
  setColumnFormat(sheet, 'Estimated Total', '$#,##0.00');
  setColumnFormat(sheet, 'Tracking Number', '@'); // plain text — preserves leading zeros
  setColumnFormat(sheet, 'Tracking URL', '@');

  return sheet;
}

function createTranslationRequestsTab_(ss) {
  var sheet = ss.insertSheet(TRANSLATION_SHEET_NAME);
  setupTranslationSheet_(sheet);
  return sheet;
}

function setupTranslationSheet_(sheet) {
  var numCols = TRANSLATION_HEADERS.length;
  sheet.getRange(1, 1, 1, numCols).setValues([TRANSLATION_HEADERS]);
  sheet.getRange(1, 1, 1, numCols)
    .setBackground('#0B1829').setFontColor('#C49A4A').setFontWeight('bold')
    .setFontSize(10).setVerticalAlignment('middle').setWrap(false);
  sheet.setRowHeight(1, 36);
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, numCols).createFilter();

  var widths = [140,150,150,200,130,150,150,160,90,
                130,130,90,130,240,90,120,140,120,130,220];
  widths.forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });
  Object.keys(TRANSLATION_EXTRA_COLUMN_WIDTHS).forEach(function (name) {
    var col = liveCol_(sheet, name);
    if (col) sheet.setColumnWidth(col, TRANSLATION_EXTRA_COLUMN_WIDTHS[name]);
  });

  translationAddDropdown_(sheet, 'Status',           TRANSLATION_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Payment Status',    TRANSLATION_PAYMENT_STATUS_OPTIONS);
  translationAddDropdown_(sheet, 'Translation Type',  TRANSLATION_TYPE_OPTIONS);
  translationAddDropdown_(sheet, 'Delivery Method',   TRANSLATION_DELIVERY_METHOD_OPTIONS);
  translationAddDropdown_(sheet, 'Carrier',           SHIPPING_CARRIERS);
  translationAddDropdown_(sheet, 'Resend Notification', ['No', 'Yes']);
  translationSetColumnFormat_(sheet, 'Estimated Completion Date', 'MM/dd/yyyy');
  translationSetColumnFormat_(sheet, 'Last Notification Sent At', 'MM/dd/yyyy hh:mm a');

  protectTranslationPrivateColumns_(sheet);

  sheet.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=MOD(ROW(),2)=0')
      .setBackground('#F7F4EE')
      .setRanges([sheet.getRange(2, 1, 1000, numCols)])
      .build()
  ]);

  Logger.log('Translation Requests tab created with ' + numCols + ' columns.');
}

// 'Assigned Translator' and 'Internal Notes' are staff-only — never included
// in a customer email (see handleTranslationStatusEdit_) — and are also
// edit-protected here so only the spreadsheet owner can change them. Note
// this restricts EDITING, not viewing: Google Sheets has no per-column view
// permission, so anyone with access to the tab can still see these cells.
// True per-translator view privacy would require a separate, separately-
// shared sheet — flagged as a known limitation in the testing checklist.
function protectTranslationPrivateColumns_(sheet) {
  ['Assigned Translator', 'Internal Notes'].forEach(function (name) {
    var col = liveCol_(sheet, name);
    if (!col) return;
    var range = sheet.getRange(1, col, sheet.getMaxRows(), 1);
    var alreadyProtected = sheet.getProtections(SpreadsheetApp.ProtectionType.RANGE).some(function (p) {
      var r = p.getRange();
      return r.getColumn() === col && r.getRow() === 1;
    });
    if (alreadyProtected) return;
    var protection = range.protect().setDescription(name + ' — staff only');
    protection.removeEditors(protection.getEditors());
    if (protection.canDomainEdit()) protection.setDomainEdit(false);
  });
}

// Translation equivalents — match against the sheet's own header row by name
function translationAddDropdown_(sheet, colName, options) {
  var col = liveCol_(sheet, colName);
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(false).build()
  );
}
function translationSetColumnFormat_(sheet, colName, format) {
  var col = liveCol_(sheet, colName);
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setNumberFormat(format);
}

function createContactInquiriesTab_(ss) {
  var sheet = ss.insertSheet(CONTACT_SHEET_NAME);
  var numCols = CONTACT_HEADERS.length;

  sheet.getRange(1, 1, 1, numCols).setValues([CONTACT_HEADERS]);
  sheet.getRange(1, 1, 1, numCols)
    .setBackground('#0B1829').setFontColor('#C49A4A').setFontWeight('bold')
    .setFontSize(10).setVerticalAlignment('middle').setWrap(false);
  sheet.setRowHeight(1, 36);
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, numCols).createFilter();

  sheet.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=MOD(ROW(),2)=0')
      .setBackground('#F7F4EE')
      .setRanges([sheet.getRange(2, 1, 1000, numCols)])
      .build()
  ]);

  var widths = { 1:160, 2:160, 3:160, 4:200, 5:130, 6:170, 7:170, 8:320, 9:140 };
  Object.keys(widths).forEach(function (col) {
    sheet.setColumnWidth(Number(col), widths[col]);
  });

  contactAddDropdown_(sheet, 'Status', ['New', 'Reviewed', 'Replied', 'Closed']);

  contactSetColumnFormat_(sheet, 'Request ID', '@');
  contactSetColumnFormat_(sheet, 'Submission Date/Time', 'MM/dd/yyyy hh:mm a');

  return sheet;
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

// Reads the actual header row from the sheet (supports columns added after deploy)
function getHeaders(sheet) {
  if (sheet.getLastRow() === 0 || sheet.getLastColumn() === 0) return HEADERS.slice();
  return sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
}

// Converts a 1-based column number to a spreadsheet letter (1→A, 27→AA …)
function colLetter(n) {
  var s = '';
  while (n > 0) {
    var r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// Resolves a column NUMBER by name against the sheet's own actual header
// row — never against a hardcoded HEADERS-style constant. A live sheet's
// real column order can drift from those constants over time (e.g. an
// earlier migration that appended a field at the end instead of the
// position a constant assumes), and resolving against the constant instead
// of the sheet would then silently apply a rule to the WRONG live column.
// Every dropdown/format helper below goes through this on purpose.
function liveCol_(sheet, colName) {
  return getHeaders(sheet).indexOf(colName) + 1;
}

// Apostille helpers — match against the sheet's own header row by name
function addDropdown(sheet, colName, options) {
  var col = liveCol_(sheet, colName);
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(false).build()
  );
}
function setColumnFormat(sheet, colName, format) {
  var col = liveCol_(sheet, colName);
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setNumberFormat(format);
}
function clearValidation_(sheet, colName) {
  var col = liveCol_(sheet, colName);
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).clearDataValidations();
}

// RON equivalents — match against the sheet's own header row by name
function ronAddDropdown_(sheet, colName, options) {
  var col = liveCol_(sheet, colName);
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(false).build()
  );
}
function ronSetColumnFormat_(sheet, colName, format) {
  var col = liveCol_(sheet, colName);
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setNumberFormat(format);
}

// Contact equivalents — match against CONTACT_HEADERS by name
function contactAddDropdown_(sheet, colName, options) {
  var col = CONTACT_HEADERS.indexOf(colName) + 1;
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(false).build()
  );
}
function contactSetColumnFormat_(sheet, colName, format) {
  var col = CONTACT_HEADERS.indexOf(colName) + 1;
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setNumberFormat(format);
}

// Writes a Drive folder URL back to the Order Number's row in any sheet.
// Returns true if the row was found and updated, false otherwise.
function writeFolderLinkToSheet_(ss, sheetName, linkColName, orderNumber, url) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() < 2) return false;

  var hdrs = getHeaders(sheet);
  var oColIdx = hdrs.indexOf('Request ID');
  if (oColIdx === -1) oColIdx = hdrs.indexOf('Order Number');
  var oCol = oColIdx + 1;
  var lColIdx = hdrs.indexOf(linkColName);
  var lCol = lColIdx + 1;

  if (oCol < 1 || lCol < 1) return false;

  var orderVals = sheet.getRange(2, oCol, sheet.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < orderVals.length; i++) {
    if (String(orderVals[i][0]).trim() === orderNumber) {
      sheet.getRange(i + 2, lCol).setValue(url);
      return true;
    }
  }
  return false;
}

// Generates IS-AP-YYYYMMDD-XXXX. Lock-protected, date-scoped
// PropertiesService counter — not row count — so concurrent submissions
// can't collide.
function generateRequestId() {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var tz  = Session.getScriptTimeZone();
    var ymd = Utilities.formatDate(new Date(), tz, 'yyyyMMdd');
    var props = PropertiesService.getScriptProperties();
    var key = 'reqSeq_' + ymd;
    var seq = parseInt(props.getProperty(key) || '0', 10) + 1;
    props.setProperty(key, String(seq));
    return 'IS-AP-' + ymd + '-' + String(seq).padStart(4, '0');
  } finally {
    lock.releaseLock();
  }
}

// Generates IS-RON-YYYYMMDD-XXXX. Own independent counter namespace
// ('ronReqSeq_') — never collides with or depends on the Apostille sequence.
function generateRonRequestId() {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var tz  = Session.getScriptTimeZone();
    var ymd = Utilities.formatDate(new Date(), tz, 'yyyyMMdd');
    var props = PropertiesService.getScriptProperties();
    var key = 'ronReqSeq_' + ymd;
    var seq = parseInt(props.getProperty(key) || '0', 10) + 1;
    props.setProperty(key, String(seq));
    return 'IS-RON-' + ymd + '-' + String(seq).padStart(4, '0');
  } finally {
    lock.releaseLock();
  }
}

// Generates IS-GEN-YYYYMMDD-XXXX for the general Contact form. Own
// independent counter namespace ('genReqSeq_').
function generateContactRequestId() {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var tz  = Session.getScriptTimeZone();
    var ymd = Utilities.formatDate(new Date(), tz, 'yyyyMMdd');
    var props = PropertiesService.getScriptProperties();
    var key = 'genReqSeq_' + ymd;
    var seq = parseInt(props.getProperty(key) || '0', 10) + 1;
    props.setProperty(key, String(seq));
    return 'IS-GEN-' + ymd + '-' + String(seq).padStart(4, '0');
  } finally {
    lock.releaseLock();
  }
}

// Generates TR-YYYYMM-XXXX. Lock-protected, date-scoped PropertiesService
// counter ('translationSeq_') — previously based on sheet.getLastRow(),
// which risked duplicate order numbers under concurrent submissions; now
// matches the same safe pattern as the other three generators above.
function generateTranslationOrderNumber_() {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var tz   = Session.getScriptTimeZone();
    var yymm = Utilities.formatDate(new Date(), tz, 'yyyyMM');
    var props = PropertiesService.getScriptProperties();
    var key = 'translationSeq_' + yymm;
    var seq = parseInt(props.getProperty(key) || '0', 10) + 1;
    props.setProperty(key, String(seq));
    return 'TR-' + yymm + '-' + String(seq).padStart(4, '0');
  } finally {
    lock.releaseLock();
  }
}
