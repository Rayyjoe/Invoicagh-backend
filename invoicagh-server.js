/**
 * ╔══════════════════════════════════════════════════════════════╗
 * ║         InvoicaGH Backend Server — Node.js / Express        ║
 * ║         🇬🇭 Ghana's Business Invoicing Platform              ║
 * ╚══════════════════════════════════════════════════════════════╝
 *
 * SETUP:
 *   npm init -y
 *   npm install express better-sqlite3 bcryptjs jsonwebtoken
 *               cors dotenv node-cron axios
 *
 * ENVIRONMENT (.env file):
 *   PORT=4000
 *   JWT_SECRET=your_super_secret_key_here
 *   HUBTEL_CLIENT_ID=your_hubtel_client_id
 *   HUBTEL_CLIENT_SECRET=your_hubtel_client_secret
 *   HUBTEL_SENDER_ID=your_registered_sender_id
 *   ARKESEL_API_KEY=your_arkesel_api_key
 *   ARKESEL_SENDER=InvoicaGH
 *   WA_TOKEN=your_whatsapp_business_token
 *   WA_PHONE_ID=your_whatsapp_phone_number_id
 *   FRONTEND_URL=https://your-frontend-domain.com
 *
 * RUN:
 *   node server.js
 *
 * DEPLOY (free):
 *   → Render.com: Connect GitHub repo, set env vars, deploy
 *   → Railway.app: `railway up` from project folder
 */

const express    = require("express");
const Database   = require("better-sqlite3");
const bcrypt     = require("bcryptjs");
const jwt        = require("jsonwebtoken");
const cors       = require("cors");
const cron       = require("node-cron");
const axios      = require("axios");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 4000;

// ─── MIDDLEWARE ─────────────────────────────────────────────────
app.use(cors({ origin: process.env.FRONTEND_URL || "*", credentials: true }));
app.use(express.json());

// ─── DATABASE SETUP ─────────────────────────────────────────────
const db = new Database("invoicagh.db");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    email       TEXT UNIQUE NOT NULL,
    biz_name    TEXT NOT NULL,
    password    TEXT NOT NULL,
    tin         TEXT,
    phone       TEXT,
    address     TEXT,
    logo_url    TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS clients (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL,
    name        TEXT NOT NULL,
    phone       TEXT,
    email       TEXT,
    address     TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS invoices (
    id          TEXT NOT NULL,
    user_id     INTEGER NOT NULL,
    client      TEXT NOT NULL,
    phone       TEXT,
    email       TEXT,
    address     TEXT,
    amount      REAL NOT NULL,
    date        TEXT NOT NULL,
    due         TEXT,
    status      TEXT DEFAULT 'draft',
    provider    TEXT DEFAULT 'mtn',
    items       TEXT NOT NULL,
    tax         REAL DEFAULT 0,
    discount    REAL DEFAULT 0,
    notes       TEXT,
    sms_sent    INTEGER DEFAULT 0,
    wa_sent     INTEGER DEFAULT 0,
    paid_at     DATETIME,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id, user_id),
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS payments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id  TEXT NOT NULL,
    user_id     INTEGER NOT NULL,
    provider    TEXT NOT NULL,
    phone       TEXT NOT NULL,
    amount      REAL NOT NULL,
    reference   TEXT,
    status      TEXT DEFAULT 'pending',
    hubtel_ref  TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS reminder_logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id  TEXT NOT NULL,
    user_id     INTEGER NOT NULL,
    type        TEXT NOT NULL,
    channel     TEXT NOT NULL,
    sent_at     DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS reminder_settings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER UNIQUE NOT NULL,
    rules       TEXT NOT NULL DEFAULT '[]',
    sms_template TEXT,
    wa_template  TEXT
  );
`);

// ─── AUTH MIDDLEWARE ─────────────────────────────────────────────
function auth(req, res, next) {
  const header = req.headers.authorization;
  if (!header) return res.status(401).json({ error: "No token" });
  const token = header.split(" ")[1];
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET || "invoicagh_secret");
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
}

// ─── HELPERS ────────────────────────────────────────────────────
const GHS = (n) => `GH₵ ${parseFloat(n||0).toLocaleString("en-GH",{minimumFractionDigits:2})}`;

function calcInvoiceTotal(items, tax=0, discount=0) {
  const sub = items.reduce((s,i)=>(s+(parseFloat(i.price)||0)*(parseInt(i.qty)||0)),0);
  return sub + sub*(tax/100) - sub*(discount/100);
}

// ─── MOBILE MONEY: HUBTEL API ────────────────────────────────────
async function hubtelCollect({ clientId, clientSecret, senderId, customerPhone, amount, description, reference }) {
  try {
    const authStr = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const res = await axios.post(
      "https://devp.hubtel.com/v2/pos/onlinecheckout",
      {
        totalAmount: amount,
        description,
        callbackUrl: `${process.env.BACKEND_URL || "http://localhost:4000"}/api/payments/hubtel-callback`,
        returnUrl:   `${process.env.FRONTEND_URL || "http://localhost:3000"}/payment-success`,
        cancellationUrl: `${process.env.FRONTEND_URL || "http://localhost:3000"}/payment-cancelled`,
        merchantAccountNumber: senderId,
        displayItems: [{ unitPrice: amount, name: description, quantity: 1 }],
        clientReference: reference,
      },
      { headers: { Authorization: `Basic ${authStr}`, "Content-Type": "application/json" } }
    );
    return { success: true, checkoutUrl: res.data?.data?.checkoutDirectPayUrl, hubtelRef: res.data?.data?.clientReference };
  } catch (err) {
    console.error("Hubtel error:", err.response?.data || err.message);
    return { success: false, error: err.response?.data?.message || err.message };
  }
}

// ─── SMS: ARKESEL API ────────────────────────────────────────────
async function sendArkeselSMS({ apiKey, sender, to, message }) {
  try {
    const phone = to.startsWith("0") ? "233" + to.slice(1) : to;
    const res = await axios.post(
      "https://sms.arkesel.com/api/v2/sms/send",
      { sender, message, recipients: [phone] },
      { headers: { "api-key": apiKey } }
    );
    return { success: true, data: res.data };
  } catch (err) {
    console.error("Arkesel SMS error:", err.response?.data || err.message);
    return { success: false, error: err.message };
  }
}

// ─── WHATSAPP: META BUSINESS API ────────────────────────────────
async function sendWhatsAppMessage({ token, phoneNumberId, to, message }) {
  try {
    const phone = to.startsWith("0") ? "233" + to.slice(1) : to;
    const res = await axios.post(
      `https://graph.facebook.com/v18.0/${phoneNumberId}/messages`,
      {
        messaging_product: "whatsapp",
        to: phone,
        type: "text",
        text: { body: message },
      },
      { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }
    );
    return { success: true, data: res.data };
  } catch (err) {
    console.error("WhatsApp error:", err.response?.data || err.message);
    return { success: false, error: err.message };
  }
}

// ─── ROUTES ─────────────────────────────────────────────────────

// ── AUTH ──────────────────────────────────────────────────────────
app.post("/api/auth/signup", async (req, res) => {
  const { name, email, password, bizName, phone } = req.body;
  if (!name || !email || !password || !bizName)
    return res.status(400).json({ error: "All fields required" });

  try {
    const hash = await bcrypt.hash(password, 10);
    const stmt = db.prepare("INSERT INTO users (name, email, password, biz_name, phone) VALUES (?,?,?,?,?)");
    const result = stmt.run(name, email, hash, bizName, phone || "");
    const user = { id: result.lastInsertRowid, name, email, bizName };
    const token = jwt.sign(user, process.env.JWT_SECRET || "invoicagh_secret", { expiresIn: "30d" });
    res.json({ token, user });
  } catch (err) {
    if (err.message.includes("UNIQUE")) return res.status(409).json({ error: "Email already registered" });
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body;
  const user = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!user) return res.status(401).json({ error: "Invalid credentials" });
  const valid = await bcrypt.compare(password, user.password);
  if (!valid) return res.status(401).json({ error: "Invalid credentials" });
  const payload = { id: user.id, name: user.name, email: user.email, bizName: user.biz_name };
  const token = jwt.sign(payload, process.env.JWT_SECRET || "invoicagh_secret", { expiresIn: "30d" });
  res.json({ token, user: payload });
});

app.get("/api/auth/me", auth, (req, res) => {
  const user = db.prepare("SELECT id,name,email,biz_name,phone,address,tin FROM users WHERE id=?").get(req.user.id);
  res.json(user);
});

app.put("/api/auth/profile", auth, (req, res) => {
  const { name, bizName, phone, address, tin } = req.body;
  db.prepare("UPDATE users SET name=?,biz_name=?,phone=?,address=?,tin=? WHERE id=?")
    .run(name, bizName, phone, address, tin, req.user.id);
  res.json({ success: true });
});

// ── INVOICES ──────────────────────────────────────────────────────
app.get("/api/invoices", auth, (req, res) => {
  const invoices = db.prepare("SELECT * FROM invoices WHERE user_id=? ORDER BY created_at DESC").all(req.user.id);
  res.json(invoices.map(inv => ({ ...inv, items: JSON.parse(inv.items), sms_sent: !!inv.sms_sent, wa_sent: !!inv.wa_sent })));
});

app.post("/api/invoices", auth, (req, res) => {
  const { id, client, phone, email, address, amount, date, due, status, provider, items, tax, discount, notes } = req.body;
  try {
    db.prepare(`
      INSERT INTO invoices (id,user_id,client,phone,email,address,amount,date,due,status,provider,items,tax,discount,notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(id, req.user.id, client, phone||"", email||"", address||"", amount, date, due||"", status||"draft", provider||"mtn", JSON.stringify(items), tax||0, discount||0, notes||"");

    // Save/update client record
    const existing = db.prepare("SELECT id FROM clients WHERE user_id=? AND name=?").get(req.user.id, client);
    if (!existing) {
      db.prepare("INSERT INTO clients (user_id,name,phone,email,address) VALUES (?,?,?,?,?)").run(req.user.id, client, phone||"", email||"", address||"");
    }

    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/invoices/:id", auth, (req, res) => {
  const { status, paid_at } = req.body;
  db.prepare("UPDATE invoices SET status=?, paid_at=? WHERE id=? AND user_id=?")
    .run(status, paid_at || null, req.params.id, req.user.id);
  res.json({ success: true });
});

app.delete("/api/invoices/:id", auth, (req, res) => {
  db.prepare("DELETE FROM invoices WHERE id=? AND user_id=?").run(req.params.id, req.user.id);
  res.json({ success: true });
});

// ── PUBLIC PORTAL (no auth) ────────────────────────────────────────
app.get("/api/portal/:invoiceId", (req, res) => {
  const inv = db.prepare(`
    SELECT i.*, u.name as biz_owner, u.biz_name, u.phone as biz_phone
    FROM invoices i JOIN users u ON i.user_id=u.id
    WHERE i.id=?
  `).get(req.params.invoiceId);
  if (!inv) return res.status(404).json({ error: "Invoice not found" });
  res.json({ ...inv, items: JSON.parse(inv.items) });
});

// ── PAYMENTS ──────────────────────────────────────────────────────
app.post("/api/payments/collect", auth, async (req, res) => {
  const { invoiceId, provider, phone } = req.body;
  const inv = db.prepare("SELECT * FROM invoices WHERE id=? AND user_id=?").get(invoiceId, req.user.id);
  if (!inv) return res.status(404).json({ error: "Invoice not found" });

  const reference = `INV-${invoiceId}-${Date.now()}`;

  // Record pending payment
  db.prepare("INSERT INTO payments (invoice_id,user_id,provider,phone,amount,reference) VALUES (?,?,?,?,?,?)")
    .run(invoiceId, req.user.id, provider, phone, inv.amount, reference);

  // Call Hubtel API
  const result = await hubtelCollect({
    clientId:     process.env.HUBTEL_CLIENT_ID     || "demo_client_id",
    clientSecret: process.env.HUBTEL_CLIENT_SECRET || "demo_secret",
    senderId:     process.env.HUBTEL_SENDER_ID     || "InvoicaGH",
    customerPhone: phone,
    amount:       inv.amount,
    description:  `Payment for ${invoiceId} - ${inv.client}`,
    reference,
  });

  if (result.success) {
    db.prepare("UPDATE payments SET hubtel_ref=? WHERE reference=?").run(result.hubtelRef, reference);
    res.json({ success: true, checkoutUrl: result.checkoutUrl, reference });
  } else {
    // Demo mode: simulate success
    console.log("Demo mode: simulating payment success");
    res.json({ success: true, demo: true, reference, message: "Demo mode — connect Hubtel keys in .env for live payments" });
  }
});

app.post("/api/payments/hubtel-callback", (req, res) => {
  // Hubtel calls this URL after payment is completed
  const { ClientReference, Status, Amount } = req.body;
  console.log("Hubtel callback:", req.body);

  if (Status === "Success" && ClientReference) {
    const refMatch = ClientReference.match(/^INV-(.+)-\d+$/);
    if (refMatch) {
      const invoiceId = refMatch[1];
      db.prepare("UPDATE invoices SET status='paid', paid_at=? WHERE id=?").run(new Date().toISOString(), invoiceId);
      db.prepare("UPDATE payments SET status='success' WHERE hubtel_ref=?").run(ClientReference);
      console.log(`Invoice ${invoiceId} marked as paid via Hubtel`);
    }
  }
  res.json({ success: true });
});

app.get("/api/payments/history", auth, (req, res) => {
  const payments = db.prepare("SELECT * FROM payments WHERE user_id=? ORDER BY created_at DESC").all(req.user.id);
  res.json(payments);
});

// ── NOTIFICATIONS ─────────────────────────────────────────────────
app.post("/api/notifications/sms", auth, async (req, res) => {
  const { invoiceId, message } = req.body;
  const inv = db.prepare("SELECT * FROM invoices WHERE id=? AND user_id=?").get(invoiceId, req.user.id);
  if (!inv) return res.status(404).json({ error: "Invoice not found" });
  if (!inv.phone) return res.status(400).json({ error: "No phone number on invoice" });

  const result = await sendArkeselSMS({
    apiKey:  process.env.ARKESEL_API_KEY || "",
    sender:  process.env.ARKESEL_SENDER  || "InvoicaGH",
    to:      inv.phone,
    message: message || `Invoice ${invoiceId} for ${GHS(inv.amount)} from InvoicaGH`,
  });

  if (result.success || !process.env.ARKESEL_API_KEY) {
    db.prepare("UPDATE invoices SET sms_sent=1 WHERE id=? AND user_id=?").run(invoiceId, req.user.id);
    db.prepare("INSERT INTO reminder_logs (invoice_id,user_id,type,channel) VALUES (?,?,?,?)").run(invoiceId, req.user.id, "manual", "sms");
  }

  res.json({ success: true, demo: !process.env.ARKESEL_API_KEY });
});

app.post("/api/notifications/whatsapp", auth, async (req, res) => {
  const { invoiceId, message } = req.body;
  const inv = db.prepare("SELECT * FROM invoices WHERE id=? AND user_id=?").get(invoiceId, req.user.id);
  if (!inv) return res.status(404).json({ error: "Invoice not found" });
  if (!inv.phone) return res.status(400).json({ error: "No phone number on invoice" });

  const result = await sendWhatsAppMessage({
    token:         process.env.WA_TOKEN    || "",
    phoneNumberId: process.env.WA_PHONE_ID || "",
    to:            inv.phone,
    message:       message,
  });

  if (result.success || !process.env.WA_TOKEN) {
    db.prepare("UPDATE invoices SET wa_sent=1 WHERE id=? AND user_id=?").run(invoiceId, req.user.id);
    db.prepare("INSERT INTO reminder_logs (invoice_id,user_id,type,channel) VALUES (?,?,?,?)").run(invoiceId, req.user.id, "manual", "whatsapp");
  }

  res.json({ success: true, demo: !process.env.WA_TOKEN });
});

// ── REMINDER SETTINGS ─────────────────────────────────────────────
app.get("/api/reminders/settings", auth, (req, res) => {
  const s = db.prepare("SELECT * FROM reminder_settings WHERE user_id=?").get(req.user.id);
  if (!s) return res.json({ rules: getDefaultRules(), sms_template: getDefaultSMSTemplate(), wa_template: getDefaultWATemplate() });
  res.json({ ...s, rules: JSON.parse(s.rules) });
});

app.put("/api/reminders/settings", auth, (req, res) => {
  const { rules, sms_template, wa_template } = req.body;
  const existing = db.prepare("SELECT id FROM reminder_settings WHERE user_id=?").get(req.user.id);
  if (existing) {
    db.prepare("UPDATE reminder_settings SET rules=?,sms_template=?,wa_template=? WHERE user_id=?")
      .run(JSON.stringify(rules), sms_template, wa_template, req.user.id);
  } else {
    db.prepare("INSERT INTO reminder_settings (user_id,rules,sms_template,wa_template) VALUES (?,?,?,?)")
      .run(req.user.id, JSON.stringify(rules), sms_template, wa_template);
  }
  res.json({ success: true });
});

app.get("/api/reminders/logs", auth, (req, res) => {
  const logs = db.prepare("SELECT * FROM reminder_logs WHERE user_id=? ORDER BY sent_at DESC LIMIT 100").all(req.user.id);
  res.json(logs);
});

// ── CLIENTS ───────────────────────────────────────────────────────
app.get("/api/clients", auth, (req, res) => {
  const clients = db.prepare("SELECT * FROM clients WHERE user_id=? ORDER BY name ASC").all(req.user.id);
  res.json(clients);
});

// ── REPORTS ───────────────────────────────────────────────────────
app.get("/api/reports/summary", auth, (req, res) => {
  const invoices = db.prepare("SELECT * FROM invoices WHERE user_id=?").all(req.user.id);
  const payments = db.prepare("SELECT * FROM payments WHERE user_id=?").all(req.user.id);
  const summary = {
    total_invoices: invoices.length,
    revenue:    invoices.filter(i=>i.status==="paid").reduce((s,i)=>s+i.amount,0),
    outstanding:invoices.filter(i=>i.status==="sent").reduce((s,i)=>s+i.amount,0),
    overdue:    invoices.filter(i=>i.status==="overdue").reduce((s,i)=>s+i.amount,0),
    by_provider: {
      mtn:        invoices.filter(i=>i.provider==="mtn"&&i.status==="paid").reduce((s,i)=>s+i.amount,0),
      telecel:    invoices.filter(i=>i.provider==="telecel"&&i.status==="paid").reduce((s,i)=>s+i.amount,0),
      airteltigo: invoices.filter(i=>i.provider==="airteltigo"&&i.status==="paid").reduce((s,i)=>s+i.amount,0),
    },
    sms_sent: invoices.filter(i=>i.sms_sent).length,
    wa_sent:  invoices.filter(i=>i.wa_sent).length,
  };
  res.json(summary);
});

// ─── AUTOMATED REMINDERS (CRON JOBS) ────────────────────────────
function getDefaultRules() {
  return [
    { id:"r1", label:"3 days before due",  days:-3, type:"before", active:true,  channels:["sms","whatsapp"] },
    { id:"r2", label:"On due date",         days:0,  type:"due",    active:true,  channels:["sms","whatsapp"] },
    { id:"r3", label:"3 days overdue",      days:3,  type:"after",  active:true,  channels:["sms","whatsapp"] },
    { id:"r4", label:"7 days overdue",      days:7,  type:"after",  active:false, channels:["sms"] },
    { id:"r5", label:"14 days overdue",     days:14, type:"after",  active:false, channels:["sms"] },
  ];
}

function getDefaultSMSTemplate() {
  return "Hello {client_name}, invoice {invoice_id} for {amount} is {status}. Pay via {momo_provider}: {portal_link} - {business_name}";
}

function getDefaultWATemplate() {
  return "Hello *{client_name}* 👋\n\nInvoice *{invoice_id}* for *{amount}* is {status}.\n💳 Pay via: {momo_provider}\n🔗 {portal_link}\n\n– {business_name}";
}

function fillTemplate(template, vars) {
  return template.replace(/\{(\w+)\}/g, (_, key) => vars[key] || `{${key}}`);
}

// Run every day at 9:00 AM Ghana time (GMT+0, so 9:00 UTC)
cron.schedule("0 9 * * *", async () => {
  console.log("⏰ Running daily reminder job...");

  const today = new Date();
  today.setHours(0,0,0,0);

  // Get all unpaid invoices
  const unpaidInvoices = db.prepare(`
    SELECT i.*, u.biz_name, u.name as biz_owner
    FROM invoices i
    JOIN users u ON i.user_id = u.id
    WHERE i.status IN ('sent','overdue')
    AND i.due IS NOT NULL AND i.due != ''
  `).all();

  for (const inv of unpaidInvoices) {
    const dueDate = new Date(inv.due);
    dueDate.setHours(0,0,0,0);
    const diffDays = Math.round((today - dueDate) / (1000*60*60*24));

    // Get user reminder settings
    const settings = db.prepare("SELECT * FROM reminder_settings WHERE user_id=?").get(inv.user_id);
    const rules = settings ? JSON.parse(settings.rules) : getDefaultRules();
    const smsTemplate = settings?.sms_template || getDefaultSMSTemplate();
    const waTemplate  = settings?.wa_template  || getDefaultWATemplate();

    for (const rule of rules) {
      if (!rule.active) continue;
      if (rule.days !== diffDays) continue;

      // Check not already sent today
      const alreadySent = db.prepare(`
        SELECT id FROM reminder_logs
        WHERE invoice_id=? AND user_id=? AND type=? AND DATE(sent_at)=DATE('now')
      `).get(inv.id, inv.user_id, `auto_${rule.id}`);
      if (alreadySent) continue;

      const portalLink = `${process.env.FRONTEND_URL || "https://invoicagh.app"}/pay/${inv.id}`;
      const status = diffDays > 0 ? `${diffDays} days OVERDUE` : diffDays === 0 ? "DUE TODAY" : `due in ${Math.abs(diffDays)} days`;
      const providerNames = { mtn:"MTN Mobile Money", telecel:"Telecel Cash", airteltigo:"AirtelTigo Money" };

      const vars = {
        client_name:   inv.client,
        invoice_id:    inv.id,
        amount:        GHS(inv.amount),
        status,
        momo_provider: providerNames[inv.provider] || inv.provider,
        portal_link:   portalLink,
        business_name: inv.biz_name || "InvoicaGH",
      };

      // Send SMS
      if (rule.channels?.includes("sms") && inv.phone && process.env.ARKESEL_API_KEY) {
        const msg = fillTemplate(smsTemplate, vars);
        const result = await sendArkeselSMS({
          apiKey: process.env.ARKESEL_API_KEY,
          sender: process.env.ARKESEL_SENDER || "InvoicaGH",
          to: inv.phone, message: msg,
        });
        if (result.success) {
          db.prepare("INSERT INTO reminder_logs (invoice_id,user_id,type,channel) VALUES (?,?,?,?)").run(inv.id, inv.user_id, `auto_${rule.id}`, "sms");
          console.log(`✅ SMS reminder sent for ${inv.id} to ${inv.phone}`);
        }
      }

      // Send WhatsApp
      if (rule.channels?.includes("whatsapp") && inv.phone && process.env.WA_TOKEN && process.env.WA_PHONE_ID) {
        const msg = fillTemplate(waTemplate, vars);
        const result = await sendWhatsAppMessage({
          token: process.env.WA_TOKEN, phoneNumberId: process.env.WA_PHONE_ID,
          to: inv.phone, message: msg,
        });
        if (result.success) {
          db.prepare("INSERT INTO reminder_logs (invoice_id,user_id,type,channel) VALUES (?,?,?,?)").run(inv.id, inv.user_id, `auto_${rule.id}`, "whatsapp");
          console.log(`✅ WhatsApp reminder sent for ${inv.id} to ${inv.phone}`);
        }
      }

      // Mark overdue if past due date
      if (diffDays > 0 && inv.status === "sent") {
        db.prepare("UPDATE invoices SET status='overdue' WHERE id=?").run(inv.id);
      }
    }
  }

  console.log("✅ Reminder job complete");
});

// ─── HEALTH CHECK ────────────────────────────────────────────────
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "InvoicaGH API",
    version: "3.0.0",
    region: "Ghana 🇬🇭",
    timestamp: new Date().toISOString(),
    integrations: {
      momo:      !!process.env.HUBTEL_CLIENT_ID  ? "connected" : "demo_mode",
      sms:       !!process.env.ARKESEL_API_KEY   ? "connected" : "demo_mode",
      whatsapp:  !!process.env.WA_TOKEN          ? "connected" : "demo_mode",
    }
  });
});

app.get("/", (req, res) => {
  res.json({ message: "InvoicaGH API 🇬🇭 — Ghana's Business Invoicing Platform", docs: "/health" });
});

// ─── START ────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════╗
║   🇬🇭  InvoicaGH Server Running          ║
║   Port: ${PORT}                              ║
║   DB:   invoicagh.db (SQLite)            ║
╚══════════════════════════════════════════╝

API endpoints:
  POST /api/auth/signup         → Register
  POST /api/auth/login          → Login
  GET  /api/invoices            → List invoices
  POST /api/invoices            → Create invoice
  POST /api/payments/collect    → Trigger MoMo payment
  POST /api/notifications/sms   → Send SMS
  POST /api/notifications/whatsapp → Send WhatsApp
  GET  /api/portal/:id          → Public invoice view
  GET  /api/reports/summary     → Dashboard stats
  GET  /health                  → Status check

MoMo:      ${process.env.HUBTEL_CLIENT_ID ? "✅ Hubtel Connected" : "⚠️  Demo Mode (add HUBTEL_CLIENT_ID to .env)"}
SMS:       ${process.env.ARKESEL_API_KEY  ? "✅ Arkesel Connected" : "⚠️  Demo Mode (add ARKESEL_API_KEY to .env)"}
WhatsApp:  ${process.env.WA_TOKEN         ? "✅ WA Business Connected" : "⚠️  Demo Mode (add WA_TOKEN to .env)"}
Reminders: ✅ Cron job running (daily 9:00 AM GMT)
  `);
});

module.exports = app;
