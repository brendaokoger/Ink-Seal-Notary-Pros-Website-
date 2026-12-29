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
function sendZohoMail_(toAddress, subject, bodyHtml, opts) {
  opts = opts || {};
  try {
    var cfg = getZohoConfig_();
    if (!cfg.clientId || !cfg.clientSecret || !cfg.refreshToken || !cfg.accountId) {
      Logger.log('sendZohoMail_: Zoho Mail is not configured (missing Script Properties) — skipping send to ' + toAddress);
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
    if (code >= 200 && code < 300) return { success: true };

    Logger.log('sendZohoMail_: Zoho API returned ' + code + ' — ' + resp.getContentText());
    return { success: false, error: 'Zoho API ' + code };
  } catch (err) {
    Logger.log('sendZohoMail_ error: ' + err.toString());
    return { success: false, error: err.toString() };
  }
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
  sendZohoMail_(toAddress, 'New ' + serviceLabel + ' Request — ' + requestId, '<p>' + lines.join('<br>') + '</p>');
}

// Customer-facing "we received your request" confirmation for Apostille and
// Translation (RON has its own variant below, since it also needs to
// explain the BlueNotary hand-off). Never includes document content, ID
// images, or any attachment.
function sendServiceConfirmation_(serviceLabel, toAddress, fullName, requestId, submittedAt) {
  if (!toAddress) return;
  var tz = Session.getScriptTimeZone();
  var whenStr = Utilities.formatDate(submittedAt, tz, 'MM/dd/yyyy hh:mm a');
  var body =
    '<p>Hi ' + (fullName || 'there') + ',</p>' +
    '<p>Thank you for your ' + serviceLabel + ' request with Ink &amp; Seal Notary Pros. We&rsquo;ve received it and will be in touch soon with next steps.</p>' +
    '<p><strong>Request ID:</strong> ' + requestId + '<br><strong>Submitted:</strong> ' + whenStr + '</p>' +
    '<p>Questions about your order? Email us at ' + SUPPORT_EMAIL + ' and reference your Request ID.</p>' +
    '<p>&mdash; Ink &amp; Seal Notary Pros</p>';
  sendZohoMail_(toAddress, 'We received your ' + serviceLabel + ' request — ' + requestId, body);
}

// RON-specific confirmation — explains that BlueNotary (not this website)
// handles document upload, identity verification, and the session itself.
// Deliberately tells the customer NOT to reply with documents/ID images.
function sendRonConfirmation_(toAddress, fullName, requestId, submittedAt) {
  if (!toAddress) return;
  var tz = Session.getScriptTimeZone();
  var whenStr = Utilities.formatDate(submittedAt, tz, 'MM/dd/yyyy hh:mm a');
  var body =
    '<p>Hi ' + (fullName || 'there') + ',</p>' +
    '<p>Thank you for your Remote Online Notarization request with Ink &amp; Seal Notary Pros. Our team will review your request and send a secure invitation through <strong>BlueNotary</strong>, our RON platform, with instructions to upload your documents, verify your identity, and complete your notarization session.</p>' +
    '<p><strong>Request ID:</strong> ' + requestId + '<br><strong>Submitted:</strong> ' + whenStr + '</p>' +
    '<p>Please do not reply to this email with documents or identification images — BlueNotary&rsquo;s secure invitation is the correct place to upload them. Questions in the meantime? Email ' + SUPPORT_EMAIL + ' and reference your Request ID.</p>' +
    '<p>&mdash; Ink &amp; Seal Notary Pros</p>';
  sendZohoMail_(toAddress, 'We received your RON request — ' + requestId, body);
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
  'Status'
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
  'Payment Status',         'Drive Folder Link'
];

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
      p.driveFolderLink     || ''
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
      handleOrderStatusEdit_(sheet, headers, row, colName, newValue, 'Apostille Coordination');
    } else if (sheetName === TRANSLATION_SHEET_NAME) {
      handleOrderStatusEdit_(sheet, headers, row, colName, newValue, 'Certified Translation');
    }
  } catch (err) {
    Logger.log('onBusinessOpsEdit error: ' + err.toString());
  }
}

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
      '<p>&mdash; Ink &amp; Seal Notary Pros</p>');
  } else if (colName === 'Session Status' && newValue === 'Completed') {
    sendZohoMail_(email, 'Your notarization session is complete — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your Remote Online Notarization session for request <strong>' + requestId + '</strong> is complete. Your notarized documents and session record are maintained securely through BlueNotary.</p>' +
      '<p>&mdash; Ink &amp; Seal Notary Pros</p>');
  }
}

function handleOrderStatusEdit_(sheet, headers, row, colName, newValue, serviceLabel) {
  var rowVals = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
  function get(name) {
    var idx = headers.indexOf(name);
    return idx === -1 ? '' : rowVals[idx];
  }
  var requestId = get('Request ID') || get('Order Number');
  var email     = get('Email') || get('Email Address');
  var fullName  = get('Full Name');
  if (!requestId || !email) return;

  if (colName === 'Status' && newValue === 'Quote Sent') {
    var amount = get('Quote Amount');
    sendZohoMail_(email, 'Payment instructions for your ' + serviceLabel + ' request — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your quote is ready for request <strong>' + requestId + '</strong>' + (amount ? (': <strong>$' + amount + '</strong>') : '') + '.</p>' +
      '<p>Our team will follow up shortly with payment instructions, or you can reach us at ' + SUPPORT_EMAIL + ' referencing your Request ID.</p>' +
      '<p>&mdash; Ink &amp; Seal Notary Pros</p>');
  } else if (colName === 'Payment Status' && newValue === 'Paid') {
    sendZohoMail_(email, 'Payment received — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>We&rsquo;ve received your payment for request <strong>' + requestId + '</strong>. Thank you!</p>' +
      '<p>&mdash; Ink &amp; Seal Notary Pros</p>');
  } else if (colName === 'Status' && newValue === 'Completed') {
    sendZohoMail_(email, 'Your ' + serviceLabel + ' request is complete — ' + requestId,
      '<p>Hi ' + (fullName || 'there') + ',</p>' +
      '<p>Your request <strong>' + requestId + '</strong> has been completed. If return delivery applies, tracking details will follow separately when available.</p>' +
      '<p>&mdash; Ink &amp; Seal Notary Pros</p>');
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

  ss.deleteSheet(defaultSheet);

  Logger.log('Business Operations spreadsheet created: ' + ss.getName());
  Logger.log('URL: ' + ss.getUrl());
  Logger.log('>>> Paste this Sheet ID into Script Properties as BUSINESS_OPS_SPREADSHEET_ID:');
  Logger.log(ss.getId());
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

  addDropdown(sheet, 'Review Speed',              ['Standard Review','Same-Day Review']);
  addDropdown(sheet, 'Processing Speed',          ['Standard Processing','Rush Processing']);
  addDropdown(sheet, 'Return Delivery',           ['USPS Priority','Overnight','International']);
  addDropdown(sheet, 'Certified Copy / Original', ['Yes','No','Not Sure']);
  addDropdown(sheet, 'Already Notarized',         ['Yes','No','Not Sure']);
  addDropdown(sheet, 'Corporate Status',          ['Yes','No','Not Sure','Not Applicable']);
  addDropdown(sheet, 'Documents Provided Later',  ['Yes','No']);
  addDropdown(sheet, 'Acknowledgment Accepted',   ['Yes','No']);
  addDropdown(sheet, 'Status', [
    'New','Reviewing','Awaiting Documents','Quote Sent',
    'Approved','Processing','Completed','Cancelled'
  ]);

  setColumnFormat(sheet, 'Request ID', '@');
  setColumnFormat(sheet, 'Submission Date/Time',     'MM/dd/yyyy hh:mm a');
  setColumnFormat(sheet, 'Acknowledgment Timestamp', 'MM/dd/yyyy hh:mm a');
  setColumnFormat(sheet, 'Estimated Total', '$#,##0.00');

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

  var widths = [140,150,150,200,130,150,150,160,90,
                130,130,90,130,240,90,120,140,120,130,220];
  widths.forEach(function (w, i) { sheet.setColumnWidth(i + 1, w); });

  sheet.getRange(2, 17, 1000, 1).setDataValidation(
    SpreadsheetApp.newDataValidation()
      .requireValueInList([
        'Review Pending','Quote Sent','Awaiting Documents',
        'Awaiting Payment','Processing','Completed','Cancelled'
      ], true)
      .setAllowInvalid(false)
      .build()
  );

  sheet.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=MOD(ROW(),2)=0')
      .setBackground('#F7F4EE')
      .setRanges([sheet.getRange(2, 1, 1000, numCols)])
      .build()
  ]);

  Logger.log('Translation Requests tab created with ' + numCols + ' columns.');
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

// Apostille helpers — match against HEADERS by name
function addDropdown(sheet, colName, options) {
  var col = HEADERS.indexOf(colName) + 1;
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(false).build()
  );
}
function setColumnFormat(sheet, colName, format) {
  var col = HEADERS.indexOf(colName) + 1;
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setNumberFormat(format);
}

// RON equivalents — match against RON_HEADERS by name
function ronAddDropdown_(sheet, colName, options) {
  var col = RON_HEADERS.indexOf(colName) + 1;
  if (!col) return;
  sheet.getRange(2, col, 1000, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(options, true).setAllowInvalid(false).build()
  );
}
function ronSetColumnFormat_(sheet, colName, format) {
  var col = RON_HEADERS.indexOf(colName) + 1;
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
