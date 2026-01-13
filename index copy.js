import express from 'express';
import axios from 'axios';
import readline from 'readline';
import { initGoogleClients } from './services/googleClient.js';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
app.use(express.json());

// Configuration
const PORT = process.env.PORT || 3000;
const INSTANTLY_API_KEY = process.env.INSTANTLY_API_KEY;
// http://0.0.0.0:5678/webhook-test/sheet/replies
const WEBHOOK_URL = process.env.WEBHOOK_URL || 'http://162.220.24.25:5678/webhook-test/sheet/replies';
const GOOGLE_SHEET_ID = process.env.GOOGLE_SHEET_ID;

// Rate limiting for Instantly API
const RATE_LIMIT_MS = 1000; // 1 second between requests
let lastRequestTime = 0;

async function _awaitRateLimit() {
  const now = Date.now();
  const timeSinceLastRequest = now - lastRequestTime;
  
  if (timeSinceLastRequest < RATE_LIMIT_MS) {
    const waitTime = RATE_LIMIT_MS - timeSinceLastRequest;
    await new Promise(resolve => setTimeout(resolve, waitTime));
  }
  
  lastRequestTime = Date.now();
}

// Cache Google clients
let googleClients = null;

// Initialize Google clients on startup
async function initializeGoogleServices() {
  try {
    googleClients = await initGoogleClients();
    console.log('✓ Google Sheets client initialized');
  } catch (error) {
    console.error('Failed to initialize Google services:', error);
    process.exit(1);
  }
}

// Create readline interface for user input
function createReadlineInterface() {
  return readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
}

// Prompt user for input
function askQuestion(rl, question) {
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      resolve(answer.trim());
    });
  });
}

// Fetch latest received email for a lead
async function fetchLatestEmailForLead(leadEmail, delayMs = 0) {
  const params = {
    lead: leadEmail,
    email_type: "received",
    sort_order: "desc",
    limit: 1,
  };

  try {
    // Global rate-limit guard
    await _awaitRateLimit();

    // Optional inter-request delay
    if (delayMs > 0) {
      await new Promise((res) => setTimeout(res, Number(delayMs)));
    }

    // Fetch from Instantly
    const response = await axios.get("https://api.instantly.ai/api/v2/emails", {
      headers: {
        'Authorization': `Bearer ${INSTANTLY_API_KEY}`,
        'Content-Type': 'application/json'
      },
      params,
    });

    console.log("response")
    console.log(response)

    return response.data;
  } catch (error) {
    console.error(`Error fetching email for ${leadEmail}:`, error.message);
    return null;
  }
}

// Send processed data to webhook
async function sendToWebhook(data) {
  try {
    const response = await axios.post(WEBHOOK_URL, data, {
      headers: {
        'Content-Type': 'application/json'
      },
      timeout: 10000
    });
    
    console.log(`✓ Sent to webhook: ${response.status}`);
    return { success: true, status: response.status };
  } catch (error) {
    console.error('Error sending to webhook:', error.message);
    return { success: false, error: error.message };
  }
}

// Get available sheets in the spreadsheet
async function getAvailableSheets() {
  try {
    const { sheets } = googleClients;
    
    const spreadsheet = await sheets.spreadsheets.get({
      spreadsheetId: GOOGLE_SHEET_ID,
    });

    const sheetNames = spreadsheet.data.sheets.map(sheet => sheet.properties.title);
    return sheetNames;
  } catch (error) {
    console.error('Error getting sheet names:', error);
    throw error;
  }
}

// Get column headers from sheet
async function getSheetHeaders(sheetName) {
  try {
    const { sheets } = googleClients;
    
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: `${sheetName}!1:1`,
    });

    const headers = response.data.values ? response.data.values[0] : [];
    return headers;
  } catch (error) {
    console.error('Error getting headers:', error);
    return [];
  }
}

// Find column index by header name
function findColumnIndex(headers, searchTerm) {
  const lowerSearchTerm = searchTerm.toLowerCase();
  return headers.findIndex(header => 
    header && header.toLowerCase().includes(lowerSearchTerm)
  );
}

// Read leads from Google Sheet
async function readLeadsFromSheet(sheetName, startRow, endRow = null, emailColumnIndex = 0) {
  try {
    const { sheets } = googleClients;

    // Calculate range based on endRow
    let range;
    if (endRow) {
      range = `${sheetName}!A${startRow}:Z${endRow}`;
    } else {
      range = `${sheetName}!A${startRow}:Z`;
    }
    
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: range,
    });

    const rows = response.data.values;
    
    if (!rows || rows.length === 0) {
      console.log('No data found in the specified range');
      return [];
    }

    // Extract email column
    const leads = rows
      .map((row, index) => ({
        email: row[emailColumnIndex],
        rowNumber: parseInt(startRow) + index,
        rowData: row
      }))
      .filter(lead => lead.email && lead.email.includes('@')); // Only valid emails

    return leads;
  } catch (error) {
    console.error('Error reading from Google Sheet:', error);
    throw error;
  }
}

// Interactive processing function
async function interactiveProcess() {
  const rl = createReadlineInterface();

  try {
    console.log('\n╔════════════════════════════════════════════════╗');
    console.log('║   GOOGLE SHEETS TO INSTANTLY API PROCESSOR     ║');
    console.log('╚════════════════════════════════════════════════╝\n');

    // Show available sheets
    console.log('📋 Fetching available sheets...');
    const availableSheets = await getAvailableSheets();
    console.log('\n📊 Available sheets in your Google Spreadsheet:');
    availableSheets.forEach((name, index) => {
      console.log(`   ${index + 1}. ${name}`);
    });

    // Ask for sheet name
    const sheetName = await askQuestion(rl, '\n📝 Enter sheet name: ');
    
    if (!availableSheets.includes(sheetName)) {
      console.log(`\n❌ Sheet "${sheetName}" not found. Available sheets: ${availableSheets.join(', ')}`);
      rl.close();
      return;
    }

    // Get and show headers
    console.log('\n📋 Reading column headers...');
    const headers = await getSheetHeaders(sheetName);
    
    if (headers.length > 0) {
      console.log('\n📊 Available columns:');
      headers.forEach((header, index) => {
        const columnLetter = String.fromCharCode(65 + index);
        console.log(`   ${columnLetter} (${index}): ${header}`);
      });
    }

    // Ask for start row
    const startRowInput = await askQuestion(rl, '\n📍 Enter starting row number (e.g., 2 to skip headers, or any row): ');
    const startRow = parseInt(startRowInput);
    
    if (isNaN(startRow) || startRow < 1) {
      console.log('\n❌ Invalid row number. Please enter a number greater than 0.');
      rl.close();
      return;
    }

    // Ask for end row (optional)
    const endRowInput = await askQuestion(rl, '📍 Enter ending row number (press Enter to process all remaining rows): ');
    const endRow = endRowInput ? parseInt(endRowInput) : null;
    
    if (endRow && (isNaN(endRow) || endRow < startRow)) {
      console.log('\n❌ Invalid end row. Must be greater than or equal to start row.');
      rl.close();
      return;
    }

    // Find "lead email" column automatically
    let emailColumnIndex = findColumnIndex(headers, 'lead email');
    
    if (emailColumnIndex !== -1) {
      const columnLetter = String.fromCharCode(65 + emailColumnIndex);
      console.log(`\n✓ Auto-detected "lead email" column: ${columnLetter} (${emailColumnIndex})`);
      const confirmColumn = await askQuestion(rl, `  Use this column? (y/n) [default: y]: `);
      
      if (confirmColumn.toLowerCase() === 'n' || confirmColumn.toLowerCase() === 'no') {
        const emailColumnInput = await askQuestion(rl, '📧 Enter email column index manually: ');
        emailColumnIndex = parseInt(emailColumnInput);
      }
    } else {
      console.log('\n⚠️  Could not auto-detect "lead email" column');
      const emailColumnInput = await askQuestion(rl, '📧 Enter email column index (e.g., 0 for A, 1 for B): ');
      emailColumnIndex = parseInt(emailColumnInput);
    }

    // Ask for delay
    const delayInput = await askQuestion(rl, '⏱️  Enter delay between requests in ms [default: 1000]: ');
    const delayMs = delayInput ? parseInt(delayInput) : 1000;

    // Ask for field mapping with header names
    console.log('\n🗺️  Field Mapping (optional):');
    console.log('   Select which columns to include in webhook payload');
    console.log('   Available columns:');
    headers.forEach((header, index) => {
      if (index !== emailColumnIndex) { // Don't show email column
        const columnLetter = String.fromCharCode(65 + index);
        console.log(`      ${columnLetter}. ${header}`);
      }
    });
    console.log('\n   Enter column letters or indices separated by commas');
    console.log('   Example: A,B,E,F  or  0,1,4,5');
    console.log('   Press Enter to include ALL columns');
    
    const mappingInput = await askQuestion(rl, '   Columns to include: ');
    
    let fieldMapping = {};
    if (mappingInput) {
      const selectedColumns = mappingInput.split(',').map(s => s.trim());
      selectedColumns.forEach(col => {
        // Check if it's a letter (A, B, C) or number (0, 1, 2)
        let colIndex;
        if (isNaN(col)) {
          // It's a letter
          colIndex = col.toUpperCase().charCodeAt(0) - 65;
        } else {
          // It's a number
          colIndex = parseInt(col);
        }
        
        if (colIndex >= 0 && colIndex < headers.length && colIndex !== emailColumnIndex) {
          const headerName = headers[colIndex].replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase();
          fieldMapping[colIndex] = headerName;
        }
      });
    } else {
      // Include all columns except email
      headers.forEach((header, index) => {
        if (index !== emailColumnIndex && header) {
          const headerName = header.replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase();
          fieldMapping[index] = headerName;
        }
      });
    }
    
    console.log('\n   ✓ Will include these fields:', Object.values(fieldMapping).join(', '));

    rl.close();

    console.log('\n' + '='.repeat(50));
    console.log('🚀 STARTING PROCESSING');
    console.log('='.repeat(50));
    console.log(`📊 Sheet: ${sheetName}`);
    console.log(`📍 Row Range: ${startRow}${endRow ? ` to ${endRow}` : ' to end'}`);
    console.log(`📧 Email Column: ${emailColumnIndex} (${String.fromCharCode(65 + emailColumnIndex)})`);
    console.log(`⏱️  Delay: ${delayMs}ms`);
    console.log(`🗺️  Field Mapping:`, Object.keys(fieldMapping).length ? fieldMapping : 'None');
    console.log('='.repeat(50) + '\n');

    // Read leads from sheet
    console.log('📖 Reading leads from Google Sheet...');
    const leads = await readLeadsFromSheet(sheetName, startRow, endRow, emailColumnIndex);
    
    if (leads.length === 0) {
      console.log('\n❌ No valid email addresses found in the specified range.');
      return;
    }

    console.log(`✓ Found ${leads.length} leads to process\n`);

    const results = {
      total: leads.length,
      processed: 0,
      success: 0,
      failed: 0,
      skipped: 0,
      details: []
    };

    // Process each lead
    for (let i = 0; i < leads.length; i++) {
      const lead = leads[i];
      const progress = `[${i + 1}/${leads.length}]`;

      console.log(`\n${progress} Processing row ${lead.rowNumber}: ${lead.email}`);

      // Fetch latest email from Instantly
      const emailData = await fetchLatestEmailForLead(lead.email, delayMs);

      if (!emailData || !emailData.items || emailData.items.length === 0) {
        console.log(`   ⚠️  No emails found for ${lead.email}`);
        results.failed++;
        results.details.push({
          row: lead.rowNumber,
          email: lead.email,
          status: 'no_emails',
          reason: 'No emails found in Instantly'
        });
        continue;
      }

      const latestEmail = emailData.items[0];
      console.log("latestEmail")
      console.log(latestEmail)
      console.log(`   ✓ Found email: "${latestEmail.subject}"`);

      // Build webhook payload
      const webhookPayload = {
        // Core fields from Instantly
        email_id: latestEmail.id,
        lead_email: latestEmail.lead,
        from_email: latestEmail.from_address_email,
        to_email: latestEmail.eaccount,
        subject: latestEmail.subject,
        body_text: latestEmail.body?.text,
        body_html: latestEmail.body?.html,
        timestamp_email: latestEmail.timestamp_email,
        timestamp_created: latestEmail.timestamp_created,
        campaign_id: latestEmail.campaign_id,
        thread_id: latestEmail.thread_id,
        ai_interest_value: latestEmail.ai_interest_value,
        content_preview: latestEmail.content_preview,
        campaign_name : "Campaign Name",
        reply_subject: latestEmail.subject,
        
        // Add custom fields from sheet based on mapping
        sheet: {}
      };

     
      // Apply field mapping from sheet columns
      if (Object.keys(fieldMapping).length > 0) {
        for (const [columnIndex, fieldName] of Object.entries(fieldMapping)) {
          const colIdx = parseInt(columnIndex);
          if (lead.rowData[colIdx] !== undefined) {
            webhookPayload.sheet[fieldName] = lead.rowData[colIdx];
          }
        }
      }

 console.log(webhookPayload)
      console.log("webhookPayload")

      // Add metadata
      webhookPayload.metadata = {
        sheet_name: sheetName,
        row_number: lead.rowNumber,
        processed_at: new Date().toISOString()
      };

      // Send to webhook
      const webhookResult = await sendToWebhook(webhookPayload);

      if (webhookResult.success) {
        results.success++;
        results.details.push({
          row: lead.rowNumber,
          email: lead.email,
          status: 'success',
          email_id: latestEmail.id
        });
        console.log(`   ✅ Successfully sent to webhook`);
      } else {
        results.failed++;
        results.details.push({
          row: lead.rowNumber,
          email: lead.email,
          status: 'webhook_failed',
          reason: webhookResult.error
        });
        console.log(`   ❌ Webhook failed: ${webhookResult.error}`);
      }

      results.processed++;
    }

    // Final summary
    console.log('\n' + '='.repeat(50));
    console.log('📊 PROCESSING COMPLETE');
    console.log('='.repeat(50));
    console.log(`✅ Total Leads: ${results.total}`);
    console.log(`✅ Processed: ${results.processed}`);
    console.log(`✅ Successful: ${results.success}`);
    console.log(`❌ Failed: ${results.failed}`);
    console.log('='.repeat(50) + '\n');

    // Ask if user wants to process another sheet
    const rlAgain = createReadlineInterface();
    const again = await askQuestion(rlAgain, '🔄 Process another sheet? (y/n): ');
    rlAgain.close();

    if (again.toLowerCase() === 'y' || again.toLowerCase() === 'yes') {
      await interactiveProcess();
    } else {
      console.log('\n👋 Goodbye!\n');
    }

  } catch (error) {
    console.error('\n❌ Error during processing:', error.message);
    rl.close();
  }
}

// Start interactive mode when server starts
async function startInteractiveMode() {
  console.log('\n🎯 Starting interactive mode...\n');
  await interactiveProcess();
}

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    service: 'Sheet to Instantly API Processor',
    version: '2.0.0',
    webhook_url: WEBHOOK_URL
  });
});

// Test endpoint for single email fetch
app.post('/test/fetch-email', async (req, res) => {
  try {
    const { lead_email } = req.body;
    
    if (!lead_email) {
      return res.status(400).json({ error: 'lead_email is required' });
    }

    const emailData = await fetchLatestEmailForLead(lead_email);
    
    res.json({
      lead_email,
      data: emailData,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error in test endpoint:', error);
    res.status(500).json({ error: 'Fetch failed', message: error.message });
  }
});

// Start server
async function startServer() {
  await initializeGoogleServices();
  
  app.listen(PORT, () => {
    console.log('\n✓ Sheet to Instantly API Processor Started');
    console.log('=====================================');
    console.log(`Port: ${PORT}`);
    console.log(`Health Check: http://localhost:${PORT}/health`);
    console.log(`Test Endpoint: http://localhost:${PORT}/test/fetch-email`);
    console.log(`Webhook Target: ${WEBHOOK_URL}`);
    console.log('=====================================\n');
    
    // Start interactive mode
    startInteractiveMode();
  });
}

startServer().catch(error => {
  console.error('Failed to start server:', error);
  process.exit(1);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down gracefully...');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('\nSIGINT received, shutting down gracefully...');
  process.exit(0);
});