import express from 'express';
import axios from 'axios';
import readline from 'readline';
import { initGoogleClients } from './services/googleClient.js';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
app.use(express.json());

// =======================
// Configuration
// =======================
const PORT = process.env.PORT || 3000;
const INSTANTLY_API_KEY = process.env.INSTANTLY_API_KEY;
const WEBHOOK_URL =
  process.env.WEBHOOK_URL ||
  'http://162.220.24.25:5678/webhook/sheet/replies'
  // 'http://162.220.24.25:5678/webhook-test/sheet/replies';
const GOOGLE_SHEET_ID = process.env.GOOGLE_SHEET_ID;

// =======================
// Rate Limiting
// =======================
const RATE_LIMIT_MS = 1000;
let lastRequestTime = 0;

async function _awaitRateLimit() {
  const now = Date.now();
  const diff = now - lastRequestTime;
  if (diff < RATE_LIMIT_MS) {
    await new Promise(r => setTimeout(r, RATE_LIMIT_MS - diff));
  }
  lastRequestTime = Date.now();
}

// =======================
// Google Services
// =======================
let googleClients = null;

async function initializeGoogleServices() {
  googleClients = await initGoogleClients();
  console.log('✓ Google Sheets client initialized');
}

// =======================
// Readline Helpers
// =======================
function createReadlineInterface() {
  return readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
}

function askQuestion(rl, question) {
  return new Promise(resolve => rl.question(question, a => resolve(a.trim())));
}

// =======================
// Instantly API
// =======================
async function fetchLatestEmailForLead(leadEmail, delayMs = 0) {
  await _awaitRateLimit();
  if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));

  try {
    const res = await axios.get(
      'https://api.instantly.ai/api/v2/emails',
      {
        headers: {
          Authorization: `Bearer ${INSTANTLY_API_KEY}`,
          'Content-Type': 'application/json'
        },
        params: {
          lead: leadEmail,
          email_type: 'received',
          sort_order: 'desc',
          limit: 1
        }
      }
    );

    return res.data;
  } catch (error) {
    console.error(
      `❌ Instantly error for ${leadEmail}:`,
      error.response?.data || error.message
    );
    return null;
  }
}

// =======================
// Webhook (STRICT WAIT)
// =======================
async function sendToWebhook(payload) {
  try {
    const res = await axios.post(WEBHOOK_URL, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 300000,
      validateStatus: () => true
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Webhook responded with ${res.status}`);
    }

    console.log(`✓ Webhook ACK (${res.status})`);
    return true;
  } catch (error) {
    console.error('❌ Webhook error:', error.response?.data || error.message);
    return false;
  }
}

async function sendWithRetry(payload, retries = 3) {
  for (let i = 1; i <= retries; i++) {
    console.log(`📤 Webhook attempt ${i}/${retries}`);
    if (await sendToWebhook(payload)) return true;
    await new Promise(r => setTimeout(r, 2000));
  }
  return false;
}

// =======================
// Google Sheets Helpers
// =======================
async function getAvailableSheets() {
  const { sheets } = googleClients;
  const res = await sheets.spreadsheets.get({
    spreadsheetId: GOOGLE_SHEET_ID
  });
  return res.data.sheets.map(s => s.properties.title);
}

async function getSheetHeaders(sheetName) {
  const { sheets } = googleClients;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `${sheetName}!1:1`
  });
  return res.data.values?.[0] || [];
}

function findColumnIndex(headers, term) {
  return headers.findIndex(h => h?.toLowerCase().includes(term.toLowerCase()));
}

async function readLeadsFromSheet(sheet, startRow, endRow, emailIndex) {
  const { sheets } = googleClients;
  const range = endRow
    ? `${sheet}!A${startRow}:Z${endRow}`
    : `${sheet}!A${startRow}:Z`;

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range
  });

  return (res.data.values || [])
    .map((row, i) => ({
      email: row[emailIndex],
      rowNumber: startRow + i,
      rowData: row
    }))
    .filter(r => r.email && r.email.includes('@'));
}

// =======================
// Interactive Processor
// =======================
async function interactiveProcess() {
  const rl = createReadlineInterface();

  const sheets = await getAvailableSheets();
  console.log('\nAvailable Sheets:');
  sheets.forEach(s => console.log(` - ${s}`));

  const sheetName = await askQuestion(rl, '\nSheet name: ');
  const headers = await getSheetHeaders(sheetName);

  headers.forEach((h, i) => console.log(`${i}: ${h}`));

  const startRow = parseInt(await askQuestion(rl, 'Start row: '), 10);
  const endRowInput = await askQuestion(rl, 'End row (optional): ');
  const endRow = endRowInput ? parseInt(endRowInput, 10) : null;

  let emailColumnIndex = findColumnIndex(headers, 'lead email');
  if (emailColumnIndex === -1) {
    emailColumnIndex = parseInt(await askQuestion(rl, 'Email column index: '), 10);
  }

  // ===== FIELD MAPPING (RESTORED) =====
  console.log('\nSelect columns to send to webhook (optional)');
  console.log('Example: A,B,C or 0,1,2');
  const mappingInput = await askQuestion(rl, 'Columns (Enter = ALL): ');

  let fieldMapping = {};

  if (mappingInput) {
    mappingInput.split(',').forEach(col => {
      let idx = isNaN(col)
        ? col.toUpperCase().charCodeAt(0) - 65
        : parseInt(col, 10);

      if (headers[idx] && idx !== emailColumnIndex) {
        fieldMapping[idx] = headers[idx]
          .replace(/[^a-zA-Z0-9_]/g, '_')
          .toLowerCase();
      }
    });
  } else {
    headers.forEach((h, i) => {
      if (h && i !== emailColumnIndex) {
        fieldMapping[i] = h.replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase();
      }
    });
  }

  rl.close();

  const leads = await readLeadsFromSheet(
    sheetName,
    startRow,
    endRow,
    emailColumnIndex
  );

  for (const lead of leads) {
    console.log(`\nProcessing ${lead.email}`);

    const emailData = await fetchLatestEmailForLead(lead.email);
    if (!emailData?.items?.length) continue;

    const latestEmail = emailData.items[0];

    // 🔒 PAYLOAD VALUES UNCHANGED
    const webhookPayload = {
      email_id: latestEmail.id,
      lead_email: latestEmail.lead,
      from_email: latestEmail.from_address_email,
      to_email: latestEmail.eaccount,
      subject: latestEmail.subject,
      body_text: latestEmail.body?.text,
      // body_html: latestEmail.body?.html,
      timestamp_email: latestEmail.timestamp_email,
      timestamp_created: latestEmail.timestamp_created,
      campaign_id: latestEmail.campaign_id,
      thread_id: latestEmail.thread_id,
      ai_interest_value: latestEmail.ai_interest_value,
      content_preview: latestEmail.content_preview,
      campaign_name: 'Campaign Name',
      reply_subject: latestEmail.subject,
      sheet: {},
      metadata: {
        sheet_name: sheetName,
        row_number: lead.rowNumber,
        processed_at: new Date().toISOString()
      }
    };

    // ✅ APPLY SHEET DATA
    for (const [colIdx, fieldName] of Object.entries(fieldMapping)) {
      webhookPayload.sheet[fieldName] = lead.rowData[colIdx];
    }

    const ok = await sendWithRetry(webhookPayload);
    if (!ok) break;
  }

  console.log('\n✅ Done\n');
}

// =======================
// Server
// =======================
app.get('/health', (req, res) => {
  res.json({ status: 'ok', webhook: WEBHOOK_URL });
});

async function startServer() {
  await initializeGoogleServices();
  app.listen(PORT, () => {
    console.log(`🚀 Server running on ${PORT}`);
    interactiveProcess();
  });
}

startServer();
