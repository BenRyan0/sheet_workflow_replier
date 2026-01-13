import express from 'express';
import chalk from 'chalk';
import dotenv from 'dotenv';
import { initGoogleClients } from './services/googleClient.js';
import con from './db/db.js';

dotenv.config();

const app = express();
app.use(express.json({ limit: "10mb" }));

const PORT = process.env.PORT || 3000;
const GOOGLE_SHEET_ID = process.env.GOOGLE_SHEET_ID;
const MAX_CONCURRENT_JOBS = parseInt(process.env.MAX_CONCURRENT_JOBS || '3');

let googleClients = null;

// ========================
// QUEUE SYSTEM
// ========================
class ReplyQueue {
  constructor(maxConcurrent = 3) {
    this.queue = [];
    this.processing = new Set();
    this.maxConcurrent = maxConcurrent;
    this.stats = { total_queued: 0, total_processed: 0, total_failed: 0, current_queue_size: 0, current_processing: 0 };
  }

  async add(job) {
    return new Promise((resolve, reject) => {
      const queueItem = { job, resolve, reject, addedAt: Date.now(), id: `job_${Date.now()}_${Math.random().toString(36).substr(2,9)}` };
      this.queue.push(queueItem);
      this.stats.total_queued++;
      this.stats.current_queue_size = this.queue.length;
      this.processNext();
    });
  }

  async processNext() {
    if (this.processing.size >= this.maxConcurrent || this.queue.length === 0) return;
    const item = this.queue.shift();
    if (!item) return;
    this.processing.add(item.id);
    this.stats.current_processing = this.processing.size;
    try {
      const result = await item.job();
      this.stats.total_processed++;
      item.resolve(result);
    } catch (err) {
      this.stats.total_failed++;
      item.reject(err);
    } finally {
      this.processing.delete(item.id);
      this.stats.current_processing = this.processing.size;
      this.processNext();
    }
  }

  getStats() { return { ...this.stats, queue_length: this.queue.length, processing_count: this.processing.size, capacity_available: this.maxConcurrent - this.processing.size }; }
  isHealthy() { return this.queue.length < 100 && this.processing.size <= this.maxConcurrent; }
}

const replyQueue = new ReplyQueue(MAX_CONCURRENT_JOBS);

// ========================
// GOOGLE CLIENTS
// ========================
async function initializeGoogleServices() {
  try {
    googleClients = await initGoogleClients();
    console.log(chalk.green('✓ Google clients initialized'));
    return true;
  } catch (err) {
    console.error(chalk.red('Failed to initialize Google services'), err);
    return false;
  }
}

// ========================
// DATABASE INSERTION
// ========================
async function addReplyToDatabase({ leadEmail, replyText, campaignName, campaignId }) {
  if (!leadEmail || !replyText) return null;

  try {
    const checkQuery = `SELECT 1 FROM tobe_processed_campaign_emails WHERE "Lead Email" = $1 LIMIT 1;`;
    const existing = await con.query(checkQuery, [leadEmail]);
    if ((existing?.rows?.length || 0) > 0) return null;

    const insertQuery = `
      INSERT INTO tobe_processed_campaign_emails ("Timestamp", "Lead Email", "Reply Text", "Campaign Name", "Campaign ID", created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
      RETURNING id;
    `;
    const result = await con.query(insertQuery, [new Date().toISOString(), leadEmail, replyText, campaignName || '', campaignId || '']);
    return result?.rows?.[0] || result;
  } catch (err) {
    console.error('DB insertion error:', err);
    return null;
  }
}

// ========================
// AI CLASSIFICATION
// ========================
async function classifyReply(replyText) {
  if (!replyText || !replyText.trim()) return false;
  const apiKeys = [process.env.OPENROUTER_API_KEY, process.env.OPENROUTER_API_KEY2, process.env.OPENROUTER_API_KEY3].filter(Boolean);
  if (!apiKeys.length) return false;
  const model = process.env.OPEN_ROUTER_MODEL || 'google/gemini-2.0-flash-exp:free';
  let attempt = 0, maxAttempts = 3;

  while (attempt < maxAttempts) {
    const keyIndex = attempt % apiKeys.length;
    try {
      const headers = { 'Authorization': `Bearer ${apiKeys[keyIndex]}`, 'Content-Type': 'application/json' };
      const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages: [{ role: 'system', content: 'Respond with HARD_NO or NOT_HARD_NO.' }, { role: 'user', content: replyText }], temperature: 0.1, max_tokens: 10 }),
      });
      if (!resp.ok) { attempt++; await new Promise(r=>setTimeout(r, 2000*attempt)); continue; }
      const data = await resp.json();
      const classification = (data.choices?.[0]?.message?.content || "").trim().toUpperCase();
      if (["HARD_NO","NOT_HARD_NO"].includes(classification)) return classification === 'HARD_NO';
      attempt++; await new Promise(r=>setTimeout(r, 2000*attempt));
    } catch { attempt++; await new Promise(r=>setTimeout(r, 2000*attempt)); }
  }

  return false;
}

// ========================
// PROCESS REPLY
// ========================
async function processReply(webhookData) {
  const { lead_email, reply_text, campaign_name, campaign_id } = webhookData;

  if (!lead_email || !reply_text || !reply_text.trim()) return { success: false, reason: 'empty-reply' };

  // AI classification
  const isHardNo = await classifyReply(reply_text);

  // Optional: log to Google Sheet if HARD_NO
  if (isHardNo && googleClients) {
    // addToGoogleSheet(lead_email, reply_text, webhookData)
  }

  return { success: true, isHardNo };
}

// ========================
// WEBHOOK
// ========================
app.post('/webhooks/reply', async (req, res) => {
  const { lead_email, reply_text, campaign_name, campaign_id } = req.body;

  if (!reply_text || !reply_text.trim()) {
    console.log(chalk.yellow(`Ignored empty reply for ${lead_email || 'unknown'}`));
    return res.sendStatus(200);
  }

  // 1️⃣ Add immediately to DB
  addReplyToDatabase({ leadEmail: lead_email, replyText: reply_text, campaignName: campaign_name, campaignId: campaign_id })
    .catch(err => console.error('DB insertion failed:', err));

  // 2️⃣ Queue for AI/Sheets processing
  replyQueue.add(() => processReply(req.body))
    .catch(err => console.error('Queue processing failed:', err));

  res.sendStatus(200);
});

// ========================
// STATUS & HEALTH
// ========================
app.get('/queue/stats', (req, res) => res.json(replyQueue.getStats()));
app.get('/status', (req, res) => res.json({ queue: replyQueue.getStats(), uptime: process.uptime(), google_clients_initialized: googleClients !== null }));
app.get('/health', (req, res) => res.status(replyQueue.isHealthy() ? 200 : 503).json({ status: replyQueue.isHealthy() ? 'ok':'degraded', queue_stats: replyQueue.getStats(), timestamp: new Date().toISOString() }));

// ========================
// START SERVER
// ========================
async function startServer() {
  await initializeGoogleServices();
  app.listen(PORT, () => console.log(chalk.green(`Webhook server running on port ${PORT}`)));
}
startServer();
