import { createServer } from 'http';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

import makeWASocket from '@whiskeysockets/baileys';
import {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';

// ── Configuration (all overridable via env vars) ────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.WA_DATA_DIR || __dirname;
const AUTH_DIR = join(DATA_DIR, 'auth_info');
const QR_IMAGE_PATH = join(DATA_DIR, 'qr-code.png');
const CONTACTS_CACHE_PATH = join(DATA_DIR, 'contacts-cache.json');
const PORT = parseInt(process.env.WA_PORT || '8738', 10);
const HOST = process.env.WA_HOST || '127.0.0.1';

const logger = pino({ level: process.env.WA_LOG_LEVEL || 'silent' });

// ── State ───────────────────────────────────────────────

let sock = null;
let connectionState = 'disconnected'; // disconnected | qr_pending | connected
let qrDataUrl = null;
let contactsCache = {};

// Load contacts cache from disk
if (existsSync(CONTACTS_CACHE_PATH)) {
  try {
    contactsCache = JSON.parse(readFileSync(CONTACTS_CACHE_PATH, 'utf-8'));
  } catch {}
}

function saveContactsCache() {
  try {
    writeFileSync(CONTACTS_CACHE_PATH, JSON.stringify(contactsCache, null, 2));
  } catch {}
}

// ── WhatsApp Connection ─────────────────────────────────

async function startWhatsApp() {
  if (!existsSync(AUTH_DIR)) mkdirSync(AUTH_DIR, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger,
    generateHighQualityLinkPreview: false,
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      connectionState = 'qr_pending';
      try {
        await QRCode.toFile(QR_IMAGE_PATH, qr, { width: 512, margin: 2 });
        qrDataUrl = await QRCode.toDataURL(qr);
      } catch {}
      console.log(`\n📱 QR code saved to: ${QR_IMAGE_PATH}`);
      console.log('   Scan with WhatsApp on your phone to login.\n');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      connectionState = 'disconnected';
      console.log(
        `Connection closed (status: ${statusCode}). Reconnect: ${shouldReconnect}`
      );
      if (shouldReconnect) {
        setTimeout(() => startWhatsApp(), 3000);
      } else {
        console.log('Logged out. Delete auth_info/ and restart to re-login.');
      }
    } else if (connection === 'open') {
      connectionState = 'connected';
      qrDataUrl = null;
      console.log('✅ WhatsApp connected!');
    }
  });

  sock.ev.on('creds.update', saveCreds);

  // Cache contacts for search
  sock.ev.on('contacts.upsert', (contacts) => {
    for (const c of contacts) {
      contactsCache[c.id] = {
        id: c.id,
        name: c.name || c.notify || c.verifiedName || '',
        notify: c.notify || '',
        phone: c.id.replace('@s.whatsapp.net', '').replace('@g.us', ''),
      };
    }
    saveContactsCache();
    console.log(
      `📇 Contacts updated: ${Object.keys(contactsCache).length} total`
    );
  });

  sock.ev.on('contacts.update', (contacts) => {
    for (const c of contacts) {
      if (contactsCache[c.id]) {
        if (c.name) contactsCache[c.id].name = c.name;
        if (c.notify) contactsCache[c.id].notify = c.notify;
      }
    }
    saveContactsCache();
  });
}

// ── HTTP helpers ────────────────────────────────────────

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

function toJid(phone) {
  if (phone.includes('@')) return phone;
  const num = phone.replace(/[^0-9]/g, '');
  return `${num}@s.whatsapp.net`;
}

function json(res, statusCode, obj) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// ── HTTP Server ─────────────────────────────────────────

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  try {
    // GET /status
    if (req.method === 'GET' && url.pathname === '/status') {
      return json(res, 200, {
        status: connectionState,
        hasQr: !!qrDataUrl,
        qrImagePath: connectionState === 'qr_pending' ? QR_IMAGE_PATH : null,
        contactsCount: Object.keys(contactsCache).length,
      });
    }

    // GET /qr — return QR code as PNG image
    if (req.method === 'GET' && url.pathname === '/qr') {
      if (connectionState === 'connected') {
        return json(res, 200, { status: 'already_connected' });
      }
      if (connectionState === 'qr_pending' && existsSync(QR_IMAGE_PATH)) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(readFileSync(QR_IMAGE_PATH));
      }
      return json(res, 404, { error: 'No QR code available yet' });
    }

    // POST /send  { phone: "852...", message: "Hello" }
    if (req.method === 'POST' && url.pathname === '/send') {
      if (connectionState !== 'connected') {
        return json(res, 503, {
          error: 'WhatsApp not connected',
          status: connectionState,
        });
      }
      const body = await parseBody(req);
      const jid = body.jid || (body.phone && toJid(body.phone));
      if (!jid || !body.message) {
        return json(res, 400, { error: 'Missing phone/jid or message' });
      }
      const result = await sock.sendMessage(jid, { text: body.message });
      return json(res, 200, { ok: true, jid, messageId: result.key.id });
    }

    // GET /contacts/search?q=name
    if (req.method === 'GET' && url.pathname === '/contacts/search') {
      const query = (url.searchParams.get('q') || '').toLowerCase();
      if (!query) {
        return json(res, 400, { error: 'Missing query parameter ?q=' });
      }
      const results = Object.values(contactsCache).filter(
        (c) =>
          c.name.toLowerCase().includes(query) ||
          c.notify.toLowerCase().includes(query) ||
          c.phone.includes(query)
      );
      return json(res, 200, { results, count: results.length });
    }

    // GET /contacts
    if (req.method === 'GET' && url.pathname === '/contacts') {
      const all = Object.values(contactsCache);
      return json(res, 200, { contacts: all, count: all.length });
    }

    // 404 — list available endpoints
    return json(res, 404, {
      error: 'Not found',
      endpoints: {
        'GET  /status': 'Connection status',
        'GET  /qr': 'QR code image (PNG)',
        'POST /send': 'Send message — body: { phone, message }',
        'GET  /contacts/search?q=': 'Search contacts by name',
        'GET  /contacts': 'List all contacts',
      },
    });
  } catch (err) {
    return json(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`🌉 WhatsApp Bridge running on http://${HOST}:${PORT}`);
  console.log('');
  startWhatsApp();
});
