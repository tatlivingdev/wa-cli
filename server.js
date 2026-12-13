import { createServer } from 'http';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

import makeWASocket from '@whiskeysockets/baileys';
import {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
  isJidGroup,
  downloadMediaMessage,
  extensionForMediaMessage,
  proto,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import * as store from './store.mjs';

// ── Configuration (all overridable via env vars) ────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.WA_DATA_DIR || __dirname;
const AUTH_DIR = join(DATA_DIR, 'auth_info');
const MEDIA_DIR = process.env.WA_MEDIA_DIR || join(DATA_DIR, 'media');
const QR_IMAGE_PATH = join(DATA_DIR, 'qr-code.png');
// Photos and videos are only decrypted when something actually asks for them,
// so a first sync of 50k messages costs no bandwidth. This is the ceiling for
// one file once that request comes in.
const MAX_MEDIA_BYTES = parseInt(process.env.WA_MAX_MEDIA_BYTES || '104857600', 10);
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

// A message can arrive wrapped in one of several envelopes; everything that
// reads a message has to peel those off first.
function unwrap(m) {
  if (!m) return null;
  return m.ephemeralMessage?.message || m.viewOnceMessage?.message ||
    m.viewOnceMessageV2?.message || m.documentWithCaptionMessage?.message || m;
}

// Message types whose payload is a file we can fetch on demand
const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);

// protobuf encodes lengths as Longs, which Number() alone turns into NaN
const toNum = (v) => {
  const n = Number(v?.low ?? v ?? 0);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function mediaNode(msg) {
  const inner = unwrap(msg?.message);
  if (!inner) return null;
  return inner.imageMessage || inner.videoMessage || inner.audioMessage ||
    inner.documentMessage || inner.stickerMessage || null;
}

function mediaMeta(msg) {
  const node = mediaNode(msg);
  if (!node) return null;
  return {
    mime: node.mimetype || null,
    name: node.fileName || null,
    size: toNum(node.fileLength),
  };
}

// Pull readable text out of any message shape we care about
function messageText(msg) {
  const m = msg?.message;
  if (!m) return { text: '', type: 'unknown' };
  const inner = unwrap(m);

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

// Outgoing messages kept for retry receipts (see getMessage). Recent sends are
// held in memory with their full content; older ones are rebuilt from the DB.
const sentCache = new Map();
const SENT_CACHE_MAX = 500;
const receipts = new Map();
const retries = new Map();
function rememberSent(result) {
  if (!result?.key?.id || !result.message) return;
  sentCache.set(result.key.id, result.message);
  if (sentCache.size > SENT_CACHE_MAX) sentCache.delete(sentCache.keys().next().value);
}
function lookupSentMessage(key) {
  const id = key?.id;
  if (!id) return undefined;
  if (sentCache.has(id)) return sentCache.get(id);
  const row = store.getSent(id);
  if (!row) return undefined;
  if (row.raw) {
    try { return proto.WebMessageInfo.decode(Buffer.from(row.raw, 'base64')).message || undefined; } catch { /* fall through */ }
  }
  if (row.type === 'text' && row.text) return { conversation: row.text };
  return undefined;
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

  // Media is decrypted on request, which means the original envelope has to
  // survive. JSON would flatten its Uint8Array keys into plain objects and
  // decryption would fail, so it is kept protobuf-encoded exactly as it came.
  if (MEDIA_TYPES.has(type)) {
    const meta = mediaMeta(msg);
    if (meta) {
      entry.mediaMime = meta.mime;
      entry.mediaName = meta.name;
      entry.mediaSize = meta.size;
      try {
        entry.raw = Buffer.from(proto.WebMessageInfo.encode(msg).finish()).toString('base64');
      } catch (e) {
        console.log(`⚠️  could not store media envelope for ${msg.key.id}: ${e.message}`);
      }
    }
  }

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
  let version;
  try { const w = await fetchLatestWaWebVersion(); if (w?.isLatest) version = w.version; } catch {}
  if (!version) ({ version } = await fetchLatestBaileysVersion());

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
    // Answers retry receipts: without the original content a device that failed
    // to decrypt stays on "Waiting for this message" forever.
    getMessage: async (key) => lookupSentMessage(key),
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
      learnLid(m.key);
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

  // Retry receipts = a device could not decrypt one of our messages
  sock.ws.on('CB:receipt', (node) => {
    if (node?.attrs?.type !== 'retry') return;
    const id = node.attrs.id;
    const list = retries.get(id) || [];
    list.push(node.attrs.participant || node.attrs.from);
    retries.set(id, list);
    if (retries.size > 2000) retries.delete(retries.keys().next().value);
    console.log(`🔁 retry receipt for ${id} from ${node.attrs.participant || node.attrs.from}`);
  });

  // Delivery state of our own sends (2 = server, 3 = delivered, 4 = read)
  sock.ev.on('messages.update', (updates) => {
    for (const u of updates || []) {
      if (u.key?.fromMe && u.update?.status != null) {
        receipts.set(u.key.id, Math.max(receipts.get(u.key.id) || 0, u.update.status));
        if (receipts.size > 2000) receipts.delete(receipts.keys().next().value);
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
      // Baileys provides lid↔jid mapping — link them so address book names
      // carry over to @lid JIDs and vice versa.
      if (c.lid && c.id && !c.id.endsWith('@lid')) {
        store.linkLidToJid(c.lid, c.id);
      } else if (c.jid && c.id && c.id.endsWith('@lid')) {
        store.linkLidToJid(c.id, c.jid);
      }
    }
    console.log(
      `📇 Contacts updated: ${store.contactCount()} total`
    );
  });

  sock.ev.on('contacts.update', (contacts) => {
    for (const c of contacts || []) {
      if (!c.id) continue;
      upsertContact(c.id, { name: c.name, notify: c.notify });
      if (c.lid && !c.id.endsWith('@lid')) {
        store.linkLidToJid(c.lid, c.id);
      } else if (c.jid && c.id.endsWith('@lid')) {
        store.linkLidToJid(c.id, c.jid);
      }
    }
  });

  sock.ev.on('chats.upsert', (chats) => {
    for (const ch of chats || []) {
      if (ch.id) upsertContact(ch.id, { name: ch.name || '' });
    }
  });
}

// ── Media ───────────────────────────────────────────────

// Two viewers opening the same photo at once must not both decrypt it — the
// second one waits on the first download instead of starting its own.
const inFlight = new Map();

const safeName = (v) => (v || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);

function decodeEnvelope(b64) {
  return proto.WebMessageInfo.decode(Buffer.from(b64, 'base64'));
}

// The bytes for one message, fetched from WhatsApp the first time and read off
// disk every time after. Returns { path, mime, name, size }.
async function fetchMedia(jid, id) {
  const row = store.getMedia(jid, id);
  if (!row) throw Object.assign(new Error('No such message'), { status: 404 });

  if (row.path && existsSync(row.path)) {
    return { path: row.path, mime: row.mime, name: row.name, size: row.size };
  }
  if (!row.raw) {
    throw Object.assign(new Error('Message carries no media'), { status: 404 });
  }

  const key = `${jid}\u0000${id}`;
  if (inFlight.has(key)) return inFlight.get(key);

  const job = (async () => {
    const msg = decodeEnvelope(row.raw);
    const declared = toNum(mediaNode(msg)?.fileLength);
    if (declared && declared > MAX_MEDIA_BYTES) {
      throw Object.assign(
        new Error(`File is ${declared} bytes, over the ${MAX_MEDIA_BYTES} byte limit`),
        { status: 413 }
      );
    }

    let buffer;
    try {
      buffer = await downloadMediaMessage(msg, 'buffer', {}, {
        logger,
        // Media older than ~14 days is gone from WhatsApp's servers until the
        // phone re-uploads it; this is the request that asks it to.
        reuploadRequest: sock?.updateMediaMessage,
      });
    } catch (e) {
      throw Object.assign(
        new Error(`Download failed: ${e.message}`),
        { status: 502 }
      );
    }

    const dir = join(MEDIA_DIR, safeName(jid));
    mkdirSync(dir, { recursive: true });
    const ext = extensionForMediaMessage(msg.message) || 'bin';
    const base = row.name ? safeName(row.name) : `${safeName(id)}.${ext}`;
    const path = join(dir, `${safeName(id)}-${base}`);
    writeFileSync(path, buffer);

    const mime = row.mime || mediaNode(msg)?.mimetype || 'application/octet-stream';
    store.setMediaPath(jid, id, path, buffer.length, mime);
    console.log(`📎 ${displayName(jid)}: cached ${row.type} (${buffer.length} bytes)`);
    return { path, mime, name: row.name, size: buffer.length };
  })().finally(() => inFlight.delete(key));

  inFlight.set(key, job);
  return job;
}

// The low-resolution preview WhatsApp embeds in the message itself. No network,
// no decryption — enough to render a chat list without touching the originals.
function mediaThumb(jid, id) {
  const row = store.getMedia(jid, id);
  if (!row?.raw) return null;
  const thumb = mediaNode(decodeEnvelope(row.raw))?.jpegThumbnail;
  return thumb?.length ? Buffer.from(thumb) : null;
}

// ── Contact search helper ────────────────────────────────
// Matches by address-book name, WhatsApp display name, phone number, OR
// any of those fields on a linked @lid ↔ @s.whatsapp.net counterpart.
function contactMatchesQuery(c, q) {
  if (c.name.toLowerCase().includes(q) || c.phone.includes(q)) return true;
  if (c.notify && c.notify.toLowerCase().includes(q)) return true;
  // Check linked counterpart (e.g. searching "Alice" on @s.whatsapp.net
  // should also surface the @lid contact that holds the recent messages)
  if (c.lid) {
    const linked = store.getContact(c.lid);
    if (linked) {
      if (linked.name && linked.name.toLowerCase().includes(q)) return true;
      if (linked.notify && linked.notify.toLowerCase().includes(q)) return true;
    }
  }
  return false;
}

// Find the best JID for a contact — prefer the one with more recent messages.
// When a @s.whatsapp.net and @lid are linked, returns the one that has messages.
function bestJidForContact(contact) {
  if (!contact.lid) return contact.id;
  const myCount = store.messagesInChat(contact.id);
  const linkedCount = store.messagesInChat(contact.lid);
  // Prefer the JID with more recent messages; if tied, prefer the original match
  if (linkedCount > 0 && myCount === 0) return contact.lid;
  return contact.id;
}

// ── HTTP helpers ────────────────────────────────────────

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8'); // a multi-byte character may straddle two chunks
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
  // Group JIDs: 18-digit numbers starting with 120363
  if (num.length >= 18 && num.startsWith('120363')) return `${num}@g.us`;
  return `${num}@s.whatsapp.net`;
}

// Incoming message keys often carry both ids of the sender (phone number and @lid).
// Saving the pair means later sends can go to the @lid without asking WhatsApp.
function learnLid(key) {
  if (!key) return;
  const pairs = [
    [key.remoteJid, key.remoteJidAlt || key.senderPn || key.senderLid],
    [key.participant, key.participantAlt || key.participantPn || key.participantLid],
  ];
  for (const [a, b] of pairs) {
    if (!a || !b) continue;
    const lid = [a, b].find((j) => j.endsWith('@lid'));
    const pn = [a, b].find((j) => j.endsWith('@s.whatsapp.net'));
    if (!lid || !pn) continue;
    const lidJ = jidNormalizedUser(lid), pnJ = jidNormalizedUser(pn);
    if (store.linkedJid(pnJ) !== lidJ) store.linkLidToJid(lidJ, pnJ);
  }
}

// After a send, check back later; a message still not on the recipient's phone is logged
// so "they never got it" can be confirmed with: GET /receipt?id=<messageId>
const UNDELIVERED_CHECK_MS = 5 * 60000;
function watchDelivery(id, to) {
  if (!id || !to || to.endsWith('@g.us') || to.endsWith('@newsletter')) return;
  const self = [sock?.user?.id, sock?.user?.lid].filter(Boolean).map((j) => jidNormalizedUser(j));
  if (self.includes(jidNormalizedUser(to))) return; // no delivery receipts for notes to self
  setTimeout(() => {
    const status = receipts.get(id) ?? 0;
    if (status < 3) {
      console.log(`⚠️ not delivered after ${UNDELIVERED_CHECK_MS / 60000} min: ${id} → ${to} (status ${status}${retries.get(id)?.length ? `, retries from ${retries.get(id).join(',')}` : ''})`);
    }
  }, UNDELIVERED_CHECK_MS).unref?.();
}

// A send addressed to a phone-number JID makes Baileys encrypt our own
// devices' copy under our phone-number identity, but those devices now hold
// their sessions under our LID — they then show "Waiting for this message".
// Addressing the chat by its LID keeps every copy on the LID sessions.
async function sendJid(jid) {
  if (!jid || !jid.endsWith('@s.whatsapp.net')) return jid;
  const known = store.linkedJid(jid);
  if (known && known.endsWith('@lid')) return known;
  try {
    const [hit] = await sock.onWhatsApp(jid.split('@')[0]);
    if (hit?.lid) {
      store.linkLidToJid(hit.lid, jid);
      return hit.lid;
    }
  } catch { /* fall back to the phone-number JID */ }
  console.log(`⚠️ no @lid known for ${jid}; sending to the phone-number JID (may not arrive)`);
  return jid;
}

function json(res, statusCode, obj) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// ── HTTP Server ─────────────────────────────────────────

// Binding to localhost does not keep web pages out: any site open in a browser
// on this machine can POST to 127.0.0.1, and DNS rebinding lets one read the
// replies. Browsers always send Origin on those POSTs, and a rebound request
// carries the attacker's Host — the CLI sends neither.
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const ALLOW_REMOTE = process.env.WA_ALLOW_REMOTE === '1';
function isForeign(req) {
  if (ALLOW_REMOTE) return false;
  if (req.headers.origin) return true;
  if (!LOOPBACK.has(HOST)) return false;
  const host = (req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  return !LOOPBACK.has(host);
}

const server = createServer(async (req, res) => {
  if (isForeign(req)) {
    return json(res, 403, { error: 'Browser or non-local request refused (set WA_ALLOW_REMOTE=1 to allow)' });
  }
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
        mediaCount: store.mediaMessageCount(),
        mediaCached: store.cachedMediaCount(),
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

    // POST /send  { phone|jid|q: "...", message: "Hello" }
    if (req.method === 'POST' && url.pathname === '/send') {
      if (connectionState !== 'connected') {
        return json(res, 503, {
          error: 'WhatsApp not connected',
          status: connectionState,
        });
      }
      const body = await parseBody(req);
      let jid = body.jid || (body.phone && toJid(body.phone));
      // Name-based lookup (same as /messages and /history)
      const q = (body.q || '').toLowerCase();
      if (!jid && q) {
        const match = store.allContacts().find(
          (c) => contactMatchesQuery(c, q)
        );
        if (match) jid = bestJidForContact(match);
      }
      if (!jid || !body.message) {
        return json(res, 400, { error: 'Missing phone/jid/q or message' });
      }
      const to = await sendJid(jid);
      const result = await sock.sendMessage(to, { text: body.message });
      rememberSent(result);
      watchDelivery(result.key.id, to);
      return json(res, 200, { ok: true, jid, sentTo: to, name: displayName(jid), messageId: result.key.id });
    }

    // POST /send-file  { phone|jid|q, dataBase64, fileName, mimetype?, caption? }
    if (req.method === 'POST' && url.pathname === '/send-file') {
      if (connectionState !== 'connected') {
        return json(res, 503, {
          error: 'WhatsApp not connected',
          status: connectionState,
        });
      }
      const body = await parseBody(req);
      let jid = body.jid || (body.phone && toJid(body.phone));
      const q = (body.q || '').toLowerCase();
      if (!jid && q) {
        const match = store.allContacts().find(
          (c) => contactMatchesQuery(c, q)
        );
        if (match) jid = bestJidForContact(match);
      }
      if (!jid || !body.dataBase64 || !body.fileName) {
        return json(res, 400, {
          error: 'Missing phone/jid/q, dataBase64, or fileName',
        });
      }
      const buffer = Buffer.from(body.dataBase64, 'base64');
      const to = await sendJid(jid);
      const mimetype = body.mimetype || 'application/octet-stream';
      const caption = body.caption || undefined;
      // Types WhatsApp does not recognise (octet-stream, text/*, html, zip…) reach
      // the recipient as a .bin they cannot open, so they need an explicit opt-in.
      const okDoc = /^(application\/pdf|application\/msword|application\/vnd\.(openxmlformats-officedocument\.|ms-excel|ms-powerpoint)|image\/|video\/|audio\/)/.test(mimetype);
      if (!body.ptt && !okDoc && !body.allowAnyType) {
        return json(res, 415, { ok: false, error: `unsupported_type ${mimetype}: would arrive as .bin. Convert to PDF, send text with /send, share a web link, or pass allowAnyType: true.` });
      }
      // Pictures and clips go inline so they play in the chat; anything else
      // (and `asDocument: true`) stays a downloadable attachment.
      const kind = body.ptt
        ? 'ptt' // voice note (ogg/opus) — shows up as a recording, not a file
        : body.asDocument
        ? 'document'
        : mimetype.startsWith('video/') ? 'video'
        : mimetype.startsWith('image/') ? 'image'
        : 'document';
      const content =
        kind === 'ptt' ? { audio: buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true, ...(body.seconds ? { seconds: Number(body.seconds) } : {}) }
        : kind === 'video' ? { video: buffer, mimetype, caption }
        : kind === 'image' ? { image: buffer, mimetype, caption }
        : { document: buffer, mimetype, fileName: body.fileName, caption };
      const result = await sock.sendMessage(to, content);
      rememberSent(result);
      watchDelivery(result.key.id, to);
      return json(res, 200, { ok: true, jid, sentTo: to, kind, name: displayName(jid), messageId: result.key.id });
    }

    // POST /delete  { jid, id }  — delete one of our own messages for everyone
    if (req.method === 'POST' && url.pathname === '/delete') {
      if (connectionState !== 'connected') {
        return json(res, 503, { error: 'WhatsApp not connected', status: connectionState });
      }
      const body = await parseBody(req);
      if (!body.jid || !body.id) return json(res, 400, { error: 'Missing jid or id' });
      const to = await sendJid(body.jid);
      await sock.sendMessage(to, { delete: { remoteJid: to, fromMe: true, id: body.id } });
      return json(res, 200, { ok: true, jid: body.jid, deleted: body.id });
    }

    // GET /receipt?id=<messageId> — delivery state of a message we sent
    if (req.method === 'GET' && url.pathname === '/receipt') {
      const id = url.searchParams.get('id') || '';
      const status = receipts.get(id) || 0;
      return json(res, 200, { id, status, retries: retries.get(id) || [], state: ['unknown', 'pending', 'server', 'delivered', 'read', 'played'][status] || String(status) });
    }

    // GET /group?jid=xxx@g.us — group metadata incl. participants (jid/lid/phone)
    if (req.method === 'GET' && url.pathname === '/group') {
      if (!sock) return json(res, 503, { error: 'WhatsApp not connected' });
      const gjid = url.searchParams.get('jid') || '';
      if (!gjid) return json(res, 400, { error: 'Missing ?jid=' });
      try {
        const meta = await sock.groupMetadata(gjid);
        return json(res, 200, { subject: meta.subject, participants: meta.participants, addressingMode: meta.addressingMode });
      } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
    }

    // GET /lookup?phone=639xxxxxxxxx — ask WhatsApp about a number (exists / about / avatar / business)
    if (req.method === 'GET' && url.pathname === '/lookup') {
      if (!sock) return json(res, 503, { error: 'WhatsApp not connected' });
      const phone = (url.searchParams.get('phone') || '').replace(/[^0-9]/g, '');
      if (!phone) return json(res, 400, { error: 'Missing ?phone=' });
      const out = { phone };
      try {
        const [hit] = await sock.onWhatsApp(phone);
        out.exists = !!(hit && hit.exists);
        out.jid = hit?.jid || null;
        out.lid = hit?.lid || null;
      } catch (e) { out.existsError = String(e.message || e); }
      const jid = out.jid || `${phone}@s.whatsapp.net`;
      try { out.about = await sock.fetchStatus(jid); } catch (e) { out.aboutError = String(e.message || e); }
      try { out.avatar = await sock.profilePictureUrl(jid, 'image'); } catch (e) { out.avatarError = String(e.message || e); }
      try { out.business = await sock.getBusinessProfile(jid); } catch (e) { out.businessError = String(e.message || e); }
      return json(res, 200, out);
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
          (c) => contactMatchesQuery(c, q)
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

      // Resolve a name like "Alice" to a chat
      if (!jid && q) {
        const match = chatSummaries().find(
          (c) => contactMatchesQuery(c, q)
        );
        if (!match) return json(res, 404, { error: `No chat matching "${q}"` });
        jid = match.jid;
      }

      if (jid) {
        const before = parseInt(url.searchParams.get('before') || '0', 10) || null;
        let messages = store.messagesFor(jid, limit, before);
        let count = store.messagesInChat(jid);

        // Merge messages from linked @lid ↔ @s.whatsapp.net JID (same person)
        const linked = store.linkedJid(jid);
        if (linked) {
          const linkedMsgs = store.messagesFor(linked, limit, before);
          const linkedCount = store.messagesInChat(linked);
          if (linkedMsgs.length > 0) {
            // Keep the newest `limit`, oldest first like messagesFor() returns them
            messages = [...messages, ...linkedMsgs]
              .sort((a, b) => a.ts - b.ts)
              .slice(-limit);
            count += linkedCount;
          }
        }

        return json(res, 200, {
          jid,
          name: displayName(jid),
          messages,
          count,
          // Nothing came back short of the page size, so there is more behind it
          hasMore: messages.length === limit,
        });
      }

      // No target — newest messages across every chat
      return json(res, 200, {
        messages: store.recentAcrossChats(limit),
        count: store.messageCount(),
      });
    }

    // GET /media/list?jid=|phone=|q= &limit= — the media messages in a chat,
    // newest first, without downloading anything
    if (req.method === 'GET' && url.pathname === '/media/list') {
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '20', 10), 500);
      const phone = url.searchParams.get('phone');
      const q = (url.searchParams.get('q') || '').toLowerCase();
      let jid = url.searchParams.get('jid') || (phone && toJid(phone));
      if (!jid && q) {
        const match = chatSummaries().find(
          (c) => contactMatchesQuery(c, q)
        );
        if (!match) return json(res, 404, { error: `No chat matching "${q}"` });
        jid = match.jid;
      }
      if (!jid) return json(res, 400, { error: 'Need jid, phone or q' });
      // One person can own two chats (@lid and phone number); files may be in either
      const linked = store.linkedJid(jid);
      const items = [jid, ...(linked ? [linked] : [])]
        .flatMap((j) => store.mediaIn(j, limit).map((m) => ({ ...m, jid: j })))
        .sort((a, b) => b.ts - a.ts)
        .slice(0, limit);
      return json(res, 200, { jid, name: displayName(jid), media: items, count: items.length });
    }

    // GET /media?jid=&id= — the file behind a message, fetched on first ask.
    // ?thumb=1 returns the embedded preview instead, without any download.
    if (req.method === 'GET' && url.pathname === '/media') {
      const id = url.searchParams.get('id');
      const phone = url.searchParams.get('phone');
      const jid = url.searchParams.get('jid') || (phone && toJid(phone));
      if (!jid || !id) return json(res, 400, { error: 'Need jid (or phone) and id' });

      if (url.searchParams.get('thumb')) {
        const thumb = mediaThumb(jid, id);
        if (!thumb) return json(res, 404, { error: 'No thumbnail for this message' });
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': thumb.length,
          'Cache-Control': 'private, max-age=86400',
        });
        return res.end(thumb);
      }

      let file;
      try {
        file = await fetchMedia(jid, id);
      } catch (e) {
        return json(res, e.status || 500, { error: e.message });
      }

      const bytes = readFileSync(file.path);
      const headers = {
        'Content-Type': file.mime || 'application/octet-stream',
        'Content-Length': bytes.length,
        'Cache-Control': 'private, max-age=86400',
      };
      if (file.name) {
        headers['Content-Disposition'] =
          `inline; filename="${safeName(file.name)}"`;
      }
      res.writeHead(200, headers);
      return res.end(bytes);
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
          (c) => contactMatchesQuery(c, q)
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
        'POST /send': 'Send message — body: { phone|jid|q, message }',
        'POST /send-file': 'Send a file — body: { phone|jid|q, dataBase64, fileName, mimetype, caption, ptt, asDocument, allowAnyType }',
        'POST /delete': 'Delete one of your own messages for everyone — body: { jid, id }',
        'GET  /receipt': 'Delivery state of a sent message — ?id=',
        'GET  /group': 'Group subject and participants — ?jid=',
        'GET  /lookup': 'Is this number on WhatsApp? About, avatar, business profile — ?phone=',
        'GET  /contacts/search?q=': 'Search contacts by name',
        'GET  /contacts': 'List all contacts',
        'GET  /chats': 'Recent conversations — ?limit= &q=',
        'GET  /messages': 'Recent messages — ?jid=|?phone=|?q= &limit= &before=',
        'GET  /media': 'File behind a message — ?jid=|?phone= &id= &thumb=1',
        'GET  /media/list': 'Media messages in a chat — ?jid=|?phone=|?q= &limit=',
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
