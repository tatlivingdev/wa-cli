import { createServer } from 'http';
import { readFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

import makeWASocket from '@whiskeysockets/baileys';
import {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
  isJidGroup,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import * as store from './store.mjs';

// ── Configuration (all overridable via env vars) ────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.WA_DATA_DIR || __dirname;
const AUTH_DIR = join(DATA_DIR, 'auth_info');
const QR_IMAGE_PATH = join(DATA_DIR, 'qr-code.png');
const STALE_SESSION_AFTER = 3; // reconnects with no QR before we call it dead
const PORT = parseInt(process.env.WA_PORT || '8738', 10);
const HOST = process.env.WA_HOST || '127.0.0.1';

const logger = pino({ level: process.env.WA_LOG_LEVEL || 'silent' });

// ── State ───────────────────────────────────────────────

let sock = null;
let connectionState = 'disconnected'; // disconnected | qr_pending | connected
let qrDataUrl = null;
let qrRaw = null;            // raw QR payload string
let qrTerminal = null;       // full-size UTF-8 block QR for terminal
let qrTerminalSmall = null;  // half-block (compact) QR for terminal
let qrVersion = 0;           // bumps every time WhatsApp issues a new QR
// Contacts and messages live in wa.db (see store.mjs).
// Bumped on every stored message so clients can poll a few bytes instead of
// refetching the whole chat list to find out nothing changed.
let revision = 0;
let historySyncDone = false;
let reconnectDelay = 3000; // grows on repeated failures so we stop hammering
// A saved session that WhatsApp no longer honours reconnects forever without
// ever offering a QR — count those so we can tell the user to re-link.
let failedResumes = 0;

store.open(DATA_DIR);

// ── Contact + message helpers ───────────────────────────

const upsertContact = store.upsertContact;
const displayName = store.displayName;

// Pull readable text out of any message shape we care about
function messageText(msg) {
  const m = msg?.message;
  if (!m) return { text: '', type: 'unknown' };
  const inner = m.ephemeralMessage?.message || m.viewOnceMessage?.message ||
    m.viewOnceMessageV2?.message || m.documentWithCaptionMessage?.message || m;

  if (inner.conversation) return { text: inner.conversation, type: 'text' };
  if (inner.extendedTextMessage?.text)
    return { text: inner.extendedTextMessage.text, type: 'text' };
  if (inner.imageMessage)
    return { text: inner.imageMessage.caption || '[image]', type: 'image' };
  if (inner.videoMessage)
    return { text: inner.videoMessage.caption || '[video]', type: 'video' };
  if (inner.audioMessage)
    return { text: inner.audioMessage.ptt ? '[voice note]' : '[audio]', type: 'audio' };
  if (inner.documentMessage)
    return {
      text: `[document: ${inner.documentMessage.fileName || 'file'}]`,
      type: 'document',
    };
  if (inner.stickerMessage) return { text: '[sticker]', type: 'sticker' };
  if (inner.contactMessage) return { text: '[contact card]', type: 'contact' };
  if (inner.locationMessage) return { text: '[location]', type: 'location' };
  if (inner.reactionMessage)
    return { text: `[reacted ${inner.reactionMessage.text || ''}]`, type: 'reaction' };
  if (inner.protocolMessage) return { text: '', type: 'protocol' };
  return { text: `[${Object.keys(inner)[0] || 'unsupported'}]`, type: 'other' };
}

function storeMessage(msg) {
  const jid = msg?.key?.remoteJid;
  if (!jid || jid === 'status@broadcast') return false;

  const { text, type } = messageText(msg);
  if (type === 'protocol') return false;

  const ts = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0);
  const entry = {
    id: msg.key.id,
    fromMe: !!msg.key.fromMe,
    ts,
    sender: msg.key.fromMe
      ? 'me'
      : isJidGroup(jid)
        ? jidNormalizedUser(msg.key.participant || '')
        : jid,
    name: msg.pushName || '',
    text,
    type,
  };

  if (!store.insertMessage({ ...entry, jid })) return false;
  revision++;

  // Every inbound message teaches us a name — this is how the contact list
  // fills up even when WhatsApp never pushes the address book
  if (!msg.key.fromMe && msg.pushName) {
    upsertContact(isJidGroup(jid) ? entry.sender : jid, { notify: msg.pushName });
  }
  upsertContact(jid);

  return true;
}

const chatSummaries = store.chatSummaries;

// WhatsApp no longer ships the phone's address book to linked devices, so group
// subjects have to be fetched explicitly — that names every group chat.
async function syncGroupNames() {
  if (!sock) return 0;
  let named = 0;
  try {
    const groups = await sock.groupFetchAllParticipating();
    store.transaction(() => {
      for (const [jid, meta] of Object.entries(groups || {})) {
        if (!meta?.subject) continue;
        upsertContact(jid, { name: meta.subject });
        named++;
      }
    });
    console.log(`👥 group names: ${named} groups named`);
  } catch (e) {
    console.log(`👥 group names failed: ${e.message}`);
  }
  return named;
}

// The initial history sync stops at whatever WhatsApp felt like sending. Older
// messages have to be requested per chat, anchored on the oldest one we hold;
// they come back through the same 'messaging-history.set' event.
async function fetchOlderMessages(jid, count) {
  if (!sock) throw new Error('WhatsApp not connected');
  const oldest = store.oldestMessage(jid);
  if (!oldest?.id) throw new Error('No stored messages for this chat to anchor on');
  const before = store.messagesInChat(jid);
  await sock.fetchMessageHistory(
    count,
    { remoteJid: jid, fromMe: !!oldest.fromMe, id: oldest.id },
    oldest.ts * 1000
  );
  return { before, oldestTs: oldest.ts };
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
    // A plain client tuple is what unlocks the address book + chat history.
    // Baileys' own Browsers.macOS('Desktop') identity is rejected with a 428
    // the moment syncFullHistory is on, and never even reaches the QR step.
    browser: [process.env.WA_CLIENT_NAME || 'wa-cli', 'Chrome', '10.0'],
    syncFullHistory: true,
    getMessage: async () => undefined,
    markOnlineOnConnect: false,
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      connectionState = 'qr_pending';
      qrRaw = qr;
      qrVersion++;
      try {
        await QRCode.toFile(QR_IMAGE_PATH, qr, { width: 512, margin: 2 });
        qrDataUrl = await QRCode.toDataURL(qr);
      } catch {}
      try {
        qrTerminal = await QRCode.toString(qr, { type: 'terminal' });
        qrTerminalSmall = await QRCode.toString(qr, {
          type: 'terminal',
          small: true,
        });
      } catch {}

      // Print straight into the terminal when running in the foreground
      if (process.stdout.isTTY && qrTerminalSmall) {
        console.log(qrTerminalSmall);
      }
      failedResumes = 0;
      console.log('📱 Scan with WhatsApp → Settings → Linked Devices');
      console.log(`   (image also saved to: ${QR_IMAGE_PATH})\n`);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      // 515 is WhatsApp acknowledging a successful scan and asking us to bring
      // the socket straight back up. Any delay here throws the pairing away.
      const restartRequired = statusCode === DisconnectReason.restartRequired;
      // Every QR expires after ~20s and closes the socket with 408. That is the
      // pairing loop working, not a failure, so it must not feed the backoff.
      const pairing = !restartRequired && !!qrRaw;
      connectionState = 'disconnected';
      console.log(
        `Connection closed (status: ${statusCode}). Reconnect: ${shouldReconnect}`
      );
      if (restartRequired) {
        qrRaw = null;
        reconnectDelay = 3000;
        failedResumes = 0;
        console.log('🔗 Scan accepted — restarting socket to finish pairing...');
        startWhatsApp();
        return;
      }
      if (!qrRaw) failedResumes++;
      if (shouldReconnect) {
        if (failedResumes === STALE_SESSION_AFTER) {
          console.log(
            `\n⚠️  Reconnected ${failedResumes} times without a QR — the saved session looks dead.`
          );
          console.log('   Run `wa logout`, then `wa qr` to link again.\n');
        }
        // WhatsApp answers a burst of reconnects with 428s — back off instead
        const delay = pairing ? 1000 : reconnectDelay;
        if (!pairing) reconnectDelay = Math.min(reconnectDelay * 2, 120000);
        if (!pairing) console.log(`   retrying in ${Math.round(delay / 1000)}s`);
        setTimeout(() => startWhatsApp(), delay);
      } else {
        console.log('Logged out. Run `wa logout` then `wa qr` to re-link.');
      }
    } else if (connection === 'open') {
      connectionState = 'connected';
      reconnectDelay = 3000;
      failedResumes = 0;
      setTimeout(() => syncGroupNames(), 5000).unref?.();
      qrDataUrl = null;
      qrRaw = null;
      qrTerminal = null;
      qrTerminalSmall = null;
      console.log('✅ WhatsApp connected!');
    }
  });

  sock.ev.on('creds.update', saveCreds);

  // Initial history sync — contacts, chats and messages all arrive here
  sock.ev.on('messaging-history.set', ({ contacts, chats, messages, isLatest }) => {
    const nc = (contacts || []).length;
    const nch = (chats || []).length;
    const nm = (messages || []).length;
    console.log(
      `📥 history sync: ${nc} contacts, ${nch} chats, ${nm} messages` +
        (isLatest ? ' (final batch)' : '')
    );

    // A sync batch lands 5,000 messages at once; one transaction turns that
    // from 5,000 disk commits into one.
    let stored = 0;
    store.transaction(() => {
      for (const c of contacts || []) {
        if (!c.id) continue;
        upsertContact(c.id, {
          name: c.name || c.verifiedName || '',
          notify: c.notify || '',
        });
      }
      // Chats carry display names for contacts and groups that have none
      for (const ch of chats || []) {
        if (!ch.id) continue;
        upsertContact(ch.id, { name: ch.name || '' });
      }
      for (const m of messages || []) {
        if (storeMessage(m)) stored++;
      }
    });

    if (isLatest) historySyncDone = true;
    console.log(
      `   → ${store.contactCount()} contacts, ` +
        `${store.chatCount()} chats, +${stored} messages stored`
    );
  });

  // Live messages
  sock.ev.on('messages.upsert', ({ messages, type }) => {
    let stored = 0;
    for (const m of messages || []) {
      if (storeMessage(m)) stored++;
    }
    if (stored) {
      if (type === 'notify') {
        const m = messages[messages.length - 1];
        const jid = m?.key?.remoteJid;
        if (jid && !m.key.fromMe) {
          console.log(`💬 ${displayName(jid)}: ${messageText(m).text.slice(0, 80)}`);
        }
      }
    }
  });

  // Contact list updates
  sock.ev.on('contacts.upsert', (contacts) => {
    for (const c of contacts || []) {
      upsertContact(c.id, {
        name: c.name || c.verifiedName || '',
        notify: c.notify || '',
      });
    }
    console.log(
      `📇 Contacts updated: ${store.contactCount()} total`
    );
  });

  sock.ev.on('contacts.update', (contacts) => {
    for (const c of contacts || []) {
      if (!c.id) continue;
      upsertContact(c.id, { name: c.name, notify: c.notify });
    }
  });

  sock.ev.on('chats.upsert', (chats) => {
    for (const ch of chats || []) {
      if (ch.id) upsertContact(ch.id, { name: ch.name || '' });
    }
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
    // GET /version — a few bytes clients can poll to see if anything moved
    if (req.method === 'GET' && url.pathname === '/version') {
      return json(res, 200, {
        v: revision,
        status: connectionState,
        chats: store.chatCount(),
      });
    }

    // GET /status
    if (req.method === 'GET' && url.pathname === '/status') {
      return json(res, 200, {
        status: connectionState,
        hasQr: !!qrDataUrl,
        qrVersion,
        qrImagePath: connectionState === 'qr_pending' ? QR_IMAGE_PATH : null,
        contactsCount: store.contactCount(),
        chatsCount: store.chatCount(),
        messagesCount: store.messageCount(),
        historySynced: historySyncDone,
        staleSession: failedResumes >= STALE_SESSION_AFTER,
      });
    }

    // GET /qr — QR code as PNG image, or ?format=text for a terminal QR
    if (req.method === 'GET' && url.pathname === '/qr') {
      const format = url.searchParams.get('format') || 'png';
      const small = url.searchParams.get('small') !== '0';

      if (connectionState === 'connected') {
        return json(res, 200, { status: 'already_connected' });
      }

      if (format === 'text' || format === 'txt' || format === 'ascii') {
        const art = small ? qrTerminalSmall : qrTerminal;
        if (connectionState === 'qr_pending' && art) {
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-QR-Version': String(qrVersion),
          });
          return res.end(art);
        }
        return json(res, 404, { error: 'No QR code available yet' });
      }

      if (format === 'raw') {
        if (connectionState === 'qr_pending' && qrRaw) {
          return json(res, 200, { qr: qrRaw, qrVersion });
        }
        return json(res, 404, { error: 'No QR code available yet' });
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
      const results = store.searchContacts(query);
      return json(res, 200, { results, count: results.length });
    }

    // GET /contacts
    if (req.method === 'GET' && url.pathname === '/contacts') {
      const all = store.allContacts();
      return json(res, 200, { contacts: all, count: all.length });
    }

    // GET /chats?limit=&q= — recent conversations, newest first
    if (req.method === 'GET' && url.pathname === '/chats') {
      const limit = parseInt(url.searchParams.get('limit') || '30', 10);
      const q = (url.searchParams.get('q') || '').toLowerCase();
      let chats = chatSummaries();
      if (q) {
        chats = chats.filter(
          (c) => c.name.toLowerCase().includes(q) || c.phone.includes(q)
        );
      }
      return json(res, 200, { chats: chats.slice(0, limit), count: chats.length });
    }

    // GET /messages?jid=|phone=|q=&limit= — recent messages
    if (req.method === 'GET' && url.pathname === '/messages') {
      const limit = parseInt(url.searchParams.get('limit') || '20', 10);
      const phone = url.searchParams.get('phone');
      const q = (url.searchParams.get('q') || '').toLowerCase();
      let jid = url.searchParams.get('jid') || (phone && toJid(phone));

      // Resolve a name like "TY UK" to a chat
      if (!jid && q) {
        const match = chatSummaries().find(
          (c) => c.name.toLowerCase().includes(q) || c.phone.includes(q)
        );
        if (!match) return json(res, 404, { error: `No chat matching "${q}"` });
        jid = match.jid;
      }

      if (jid) {
        return json(res, 200, {
          jid,
          name: displayName(jid),
          messages: store.messagesFor(jid, limit),
          count: store.messagesInChat(jid),
        });
      }

      // No target — newest messages across every chat
      return json(res, 200, {
        messages: store.recentAcrossChats(limit),
        count: store.messageCount(),
      });
    }

    // GET /search?q= — find a phrase anywhere in the archive
    if (req.method === 'GET' && url.pathname === '/search') {
      const term = url.searchParams.get('q') || '';
      if (!term) return json(res, 400, { error: 'Missing query parameter ?q=' });
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10), 500);
      const jid = url.searchParams.get('jid') || null;
      const results = store.searchMessages(term, limit, jid);
      return json(res, 200, { results, count: results.length });
    }

    // POST /resync — pull contacts from WhatsApp app-state sync
    if (req.method === 'POST' && url.pathname === '/resync') {
      if (connectionState !== 'connected') {
        return json(res, 503, {
          error: 'WhatsApp not connected',
          status: connectionState,
        });
      }
      const before = store.contactCount();
      const collections = [
        'critical_block',
        'critical_unblock_low',
        'regular_high',
        'regular_low',
        'regular',
      ];
      const errors = [];
      for (const c of collections) {
        try {
          await sock.resyncAppState([c], true);
        } catch (e) {
          errors.push(`${c}: ${e.message}`);
        }
      }
      const groupsNamed = await syncGroupNames();
      const after = store.contactCount();
      console.log(`🔄 resync: ${before} → ${after} contacts`);
      return json(res, 200, { ok: true, before, after, groupsNamed, errors });
    }

    // POST /history — pull messages older than the oldest one cached for a chat
    if (req.method === 'POST' && url.pathname === '/history') {
      if (connectionState !== 'connected') {
        return json(res, 503, { error: 'WhatsApp not connected', status: connectionState });
      }
      const body = await parseBody(req);
      const count = Math.min(parseInt(body.count || '50', 10), 500);
      const q = (body.q || '').toLowerCase();
      let jid = body.jid || (body.phone && toJid(body.phone));
      if (!jid && q) {
        const match = chatSummaries().find(
          (c) => c.name.toLowerCase().includes(q) || c.phone.includes(q)
        );
        if (!match) return json(res, 404, { error: `No chat matching "${q}"` });
        jid = match.jid;
      }
      if (!jid) return json(res, 400, { error: 'Need jid, phone or q' });

      let anchor;
      try {
        anchor = await fetchOlderMessages(jid, count);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }

      // WhatsApp answers asynchronously through messaging-history.set — wait for
      // the cache to grow rather than guessing how long that takes.
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        if (store.messagesInChat(jid) > anchor.before) break;
      }
      return json(res, 200, {
        ok: true,
        jid,
        name: displayName(jid),
        requested: count,
        before: anchor.before,
        after: store.messagesInChat(jid),
        added: store.messagesInChat(jid) - anchor.before,
        oldestBefore: anchor.oldestTs,
        oldestAfter: store.oldestMessage(jid)?.ts || anchor.oldestTs,
      });
    }

    // 404 — list available endpoints
    return json(res, 404, {
      error: 'Not found',
      endpoints: {
        'GET  /status': 'Connection status',
        'GET  /version': 'Cheap change counter for polling clients',
        'GET  /qr': 'QR code image (PNG) — ?format=text for terminal QR, ?format=raw for the payload',
        'POST /send': 'Send message — body: { phone, message }',
        'GET  /contacts/search?q=': 'Search contacts by name',
        'GET  /contacts': 'List all contacts',
        'GET  /chats': 'Recent conversations — ?limit= &q=',
        'GET  /messages': 'Recent messages — ?jid=|?phone=|?q= &limit=',
        'POST /history': 'Pull older messages — body: { jid|phone|q, count }',
        'GET  /search': 'Search every stored message — ?q= &limit= &jid=',
        'POST /resync': 'Re-pull contacts from WhatsApp app state',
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
