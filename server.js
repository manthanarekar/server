/**
 * WatiAlternative — WhatsApp API Server
 * ──────────────────────────────────────
 * Uses @whiskeysockets/baileys to connect directly to WhatsApp
 * over WebSockets — no browser, no Chrome, PM2/Linux compatible.
 *
 * PM2 usage:   pm2 start server.js --name wati-alt
 * Standalone:  node server.js
 */

import 'dotenv/config';   // loads .env into process.env automatically
import express   from 'express';
import swaggerUi from 'swagger-ui-express';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import { Boom }  from '@hapi/boom';
import QRCode    from 'qrcode';
import pino      from 'pino';
import path      from 'path';
import fs        from 'fs';
import { fileURLToPath } from 'url';

// ESM __dirname shim
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Config ────────────────────────────────────────────────────────────────
const PORT         = parseInt(process.env.PORT || '12345', 10);
const SESSIONS_DIR = process.env.SESSIONS_DIR
  || path.join(process.env.HOME || process.env.USERPROFILE || '.', '.wati_alt_sessions');
const COOLDOWN_MS  = 3000;
const HUMAN_MIN_MS = 800;
const HUMAN_MAX_MS = 2500;

fs.mkdirSync(SESSIONS_DIR, { recursive: true });

// ── Session registry ──────────────────────────────────────────────────────
const sessions = {};

const Status = Object.freeze({
  STARTING:   'starting',
  WAITING_QR: 'waiting_qr',
  READY:      'ready',
  ERROR:      'error',
  CLOSED:     'closed',
});

// ── Helpers ───────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));

function humanDelay() {
  return sleep(HUMAN_MIN_MS + Math.random() * (HUMAN_MAX_MS - HUMAN_MIN_MS));
}

function toJID(number) {
  // Strip everything except digits, then append WA suffix
  const digits = String(number).replace(/\D/g, '');
  return `${digits}@s.whatsapp.net`;
}

// Returns { jid, exists } or throws
async function resolveNumber(sock, rawNumber) {
  const digits = String(rawNumber).replace(/\D/g, '');
  if (digits.length < 7) throw new Error('Number too short — include the country code (e.g. +91...)');

  // Baileys onWhatsApp accepts the plain digits (no @suffix)
  const results = await sock.onWhatsApp(digits);
  if (!results || results.length === 0 || !results[0].exists) {
    throw new Error(`${rawNumber} is not registered on WhatsApp.`);
  }
  // Use the JID WhatsApp returned (handles number aliasing correctly)
  return results[0].jid;
}

function sessionDict(label) {
  const s = sessions[label];
  if (!s) return null;
  return { account: label, status: s.status, error: s.error };
}

const silentLogger = pino({ level: 'silent' });

// ── Start / reconnect a session ───────────────────────────────────────────
async function startSession(label) {
  const authDir = path.join(SESSIONS_DIR, label);
  fs.mkdirSync(authDir, { recursive: true });

  sessions[label] = { ...sessions[label], status: Status.STARTING, qr: null, error: '', sock: null };

  try {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version }          = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth:                        state,
      logger:                      silentLogger,
      browser:                     ['WatiAlt', 'Chrome', '1.0'],
      generateHighQualityLinkPreview: false,
      markOnlineOnConnect:         false,
    });

    sessions[label].sock = sock;

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        try {
          sessions[label].qr     = await QRCode.toDataURL(qr);
          sessions[label].status = Status.WAITING_QR;
          console.log(`[${label}] QR ready — scan with WhatsApp`);
        } catch (e) {
          console.error(`[${label}] QR error:`, e.message);
        }
      }

      if (connection === 'open') {
        sessions[label].status = Status.READY;
        sessions[label].qr     = null;
        console.log(`[${label}] Connected ✓`);
      }

      if (connection === 'close') {
        const code      = new Boom(lastDisconnect?.error)?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        console.log(`[${label}] Disconnected — code: ${code} loggedOut: ${loggedOut}`);

        if (loggedOut) {
          fs.rmSync(authDir, { recursive: true, force: true });
          sessions[label].status = Status.CLOSED;
          sessions[label].sock   = null;
        } else if (sessions[label].status !== Status.CLOSED) {
          console.log(`[${label}] Reconnecting in 4 s…`);
          setTimeout(() => startSession(label), 4000);
        }
      }
    });

    sock.ev.on('creds.update', saveCreds);

  } catch (err) {
    console.error(`[${label}] Session start error:`, err.message);
    sessions[label].status = Status.ERROR;
    sessions[label].error  = err.message;
  }
}

// ── Express app ───────────────────────────────────────────────────────────
const app = express();
app.set('trust proxy', true);
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ── Swagger docs ──────────────────────────────────────────────────────────
function getPublicBaseUrl(req) {
  const forwardedProto = req.get('x-forwarded-proto');
  const forwardedHost = req.get('x-forwarded-host');
  const protocol = forwardedProto || req.protocol || 'http';
  const host = forwardedHost || req.get('host');

  if (host) return `${protocol}://${host}`;
  return process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;
}

const swaggerSpec = {
  openapi: '3.0.0',
  info: { title: 'WatiAlternative API', version: '1.0.0',
    description: 'WhatsApp sender — Baileys WebSocket, no browser needed. Works on Linux/PM2.' },
  tags: [{ name: 'Health' }, { name: 'Sessions' }, { name: 'Messages' }],
  paths: {
    '/health': { get: { tags: ['Health'], summary: 'Health check',
      responses: { 200: { description: 'OK' } } } },
    '/sessions': {
      get:  { tags: ['Sessions'], summary: 'List all sessions',
        responses: { 200: { description: 'Array of session objects' } } },
      post: { tags: ['Sessions'], summary: 'Start a new WhatsApp session',
        description: 'Poll GET /sessions/{account} until status = `ready`. Scan QR from GET /sessions/{account}/qr.',
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', required: ['account'],
          properties: { account: { type: 'string', example: 'my-account' } } } } } },
        responses: { 202: { description: 'Session starting' }, 400: { description: 'Missing field' } } },
    },
    '/sessions/{account}': {
      get: { tags: ['Sessions'], summary: 'Get session status',
        parameters: [{ name: 'account', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Session object',
          content: { 'application/json': { schema: { type: 'object', properties: {
            account: { type: 'string' },
            status:  { type: 'string', enum: ['starting','waiting_qr','ready','error','closed'] },
            error:   { type: 'string' } } } } } }, 404: { description: 'Not found' } } },
      delete: { tags: ['Sessions'], summary: 'Close a session',
        parameters: [{ name: 'account', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Closed' }, 404: { description: 'Not found' } } },
    },
    '/sessions/{account}/qr': {
      get: { tags: ['Sessions'], summary: 'Get QR code (base64 PNG)',
        description: 'Available only when status = `waiting_qr`. Scan with WhatsApp → Linked Devices.',
        parameters: [{ name: 'account', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'QR data-URL',
          content: { 'application/json': { schema: { type: 'object',
            properties: { qr: { type: 'string' } } } } } },
          404: { description: 'No QR available' } } },
    },
    '/send': {
      post: { tags: ['Messages'], summary: 'Send a WhatsApp message',
        description: 'Session must be `ready`. Adds 0.8–2.5 s human delay + 3 s cooldown.',
        requestBody: { required: true, content: { 'application/json': { schema: {
          type: 'object', required: ['account','to','message'],
          properties: {
            account: { type: 'string', example: 'my-account' },
            to:      { type: 'string', example: '+14155550100' },
            message: { type: 'string', example: 'Hello there!' } } } } } },
        responses: { 200: { description: 'Result',
          content: { 'application/json': { schema: { type: 'object', properties: {
            ok: { type: 'boolean' }, account: { type: 'string' },
            to: { type: 'string' }, error: { type: 'string' } } } } } },
          404: { description: 'Session not found' }, 425: { description: 'Not ready' } } },
    },
  },
};

app.get('/openapi.json', (req, res) => {
  res.json({
    ...swaggerSpec,
    servers: [{ url: getPublicBaseUrl(req) }],
  });
});

app.use('/docs', swaggerUi.serve, swaggerUi.setup(null, {
  swaggerOptions: {
    url: '/openapi.json',
  },
  customSiteTitle: 'WatiAlternative API Docs',
  customCss: `
    .swagger-ui .topbar { background: #00a884; }
    .swagger-ui .topbar-wrapper img { display: none; }
    .swagger-ui .topbar-wrapper::after {
      content: "WatiAlternative API"; color: #fff;
      font-size: 18px; font-weight: 700; margin-left: 12px;
    }`,
}));

// ── Routes ────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.get('/sessions', (_req, res) =>
  res.json(Object.keys(sessions).map(sessionDict)));

app.get('/sessions/:account', (req, res) => {
  const d = sessionDict(req.params.account);
  if (!d) return res.status(404).json({ detail: `Session '${req.params.account}' not found.` });
  res.json(d);
});

app.get('/sessions/:account/qr', (req, res) => {
  const s = sessions[req.params.account];
  if (!s)    return res.status(404).json({ detail: 'Session not found.' });
  if (!s.qr) return res.status(404).json({ detail: 'No QR available right now.' });
  res.json({ qr: s.qr });
});

app.post('/sessions', async (req, res) => {
  const { account } = req.body || {};
  if (!account) return res.status(400).json({ detail: 'account is required.' });

  const existing = sessions[account];
  if (existing && ![Status.CLOSED, Status.ERROR].includes(existing.status))
    return res.status(202).json(sessionDict(account));

  await startSession(account);
  res.status(202).json(sessionDict(account));
});

app.delete('/sessions/:account', (req, res) => {
  const { account } = req.params;
  const s = sessions[account];
  if (!s) return res.status(404).json({ detail: 'Session not found.' });

  try { s.sock?.end(new Error('Closed by user')); } catch { /* ignore */ }
  sessions[account].status = Status.CLOSED;
  sessions[account].sock   = null;
  res.json({ ok: true, account });
});

app.post('/send', async (req, res) => {
  const { account, to, message } = req.body || {};
  if (!account || !to || !message)
    return res.status(400).json({ detail: 'account, to, and message are required.' });

  const s = sessions[account];
  if (!s) return res.status(404).json({ detail: `Session '${account}' not found.` });

  const blocked = {
    [Status.STARTING]:   [425, 'Session is still starting up.'],
    [Status.WAITING_QR]: [425, 'Scan the QR code first.'],
    [Status.ERROR]:      [500, `Session error: ${s.error}`],
    [Status.CLOSED]:     [409, 'Session is closed. Restart it via POST /sessions.'],
  };
  if (blocked[s.status]) {
    const [code, detail] = blocked[s.status];
    return res.status(code).json({ detail });
  }

  try {
    // Verify the number exists on WhatsApp before sending
    let jid;
    try {
      jid = await resolveNumber(s.sock, to);
    } catch (err) {
      return res.json({ ok: false, account, to, error: err.message });
    }

    await humanDelay();
    await s.sock.sendMessage(jid, { text: message });
    console.log(`[${account}] Sent to ${to} (${jid})`);
    await sleep(COOLDOWN_MS);
    res.json({ ok: true, account, to, error: '' });
  } catch (err) {
    console.error(`[${account}] Send error:`, err.message);
    res.json({ ok: false, account, to, error: err.message });
  }
});

// ── Boot: restore sessions with saved credentials ─────────────────────────
async function restoreSavedSessions() {
  if (!fs.existsSync(SESSIONS_DIR)) return;
  const dirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory()).map(e => e.name);
  for (const label of dirs) {
    if (fs.existsSync(path.join(SESSIONS_DIR, label, 'creds.json'))) {
      console.log(`[boot] Restoring: ${label}`);
      await startSession(label);
      await sleep(500);
    }
  }
}

// ── Start ─────────────────────────────────────────────────────────────────
const server = app.listen(PORT, '0.0.0.0', async () => {
  console.log(`\n  WatiAlternative API  ->  http://localhost:${PORT}`);
  console.log(`  Swagger docs         ->  http://localhost:${PORT}/docs\n`);
  await restoreSavedSessions();
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use.`);
    console.error(`  Another instance of the server is running — that's fine, reusing it.\n`);
    process.exit(0); // clean exit, not a crash
  } else {
    throw err;
  }
});
