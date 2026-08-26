#!/usr/bin/env node
//
// import.mjs — merge WhatsApp history from a phone backup into the wa cache.
//
//   node import.mjs <file> [--dry-run]
//
// Accepts any of:
//   • msgstore.db          decrypted Android database (SQLite)
//   • ChatStorage.sqlite   iPhone backup database (SQLite)
//   • *.txt                a chat exported from WhatsApp ("Export chat")
//
// Existing messages are matched by id and never duplicated; the per-chat cap
// still applies, so raise WA_MAX_MSGS before importing a deep archive.

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';

const DIR = process.env.WA_DATA_DIR || dirname(fileURLToPath(import.meta.url));
const MSGS_PATH = join(DIR, 'messages-cache.json');
const CONTACTS_PATH = join(DIR, 'contacts-cache.json');
const MAX = parseInt(process.env.WA_MAX_MSGS || '2000', 10);

const [file, ...flags] = process.argv.slice(2);
const dryRun = flags.includes('--dry-run');

if (!file || !existsSync(file)) {
  console.error('Usage: node import.mjs <msgstore.db|ChatStorage.sqlite|export.txt> [--dry-run]');
  process.exit(1);
}

const load = (p, fallback) => {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; }
};
const messages = load(MSGS_PATH, {});
const contacts = load(CONTACTS_PATH, {});

// ── Format detection ────────────────────────────────────

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all().map((r) => r.name);
}

function detect(path) {
  if (path.toLowerCase().endsWith('.txt')) return 'txt';
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (e) {
    throw new Error(`Not a readable SQLite file (still encrypted?): ${e.message}`);
  }
  const tables = new Set(tableNames(db));
  db.close();
  if (tables.has('ZWAMESSAGE')) return 'ios';
  if (tables.has('message') && tables.has('jid')) return 'android';
  if (tables.has('messages')) return 'android-legacy';
  throw new Error(`Unrecognised database — tables: ${[...tables].slice(0, 12).join(', ')}`);
}

// ── Extractors — each yields { jid, id, fromMe, ts, sender, name, text } ──

function fromAndroid(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare(`
    SELECT j.raw_string AS jid, m.key_id AS id, m.from_me AS fromMe,
           m.timestamp AS ts, m.text_data AS text, m.message_type AS type,
           sj.raw_string AS sender
    FROM message m
    JOIN chat c ON c._id = m.chat_row_id
    JOIN jid j  ON j._id = c.jid_row_id
    LEFT JOIN jid sj ON sj._id = m.sender_jid_row_id
    WHERE m.timestamp > 0
  `).all();
  db.close();
  return rows.map((r) => ({
    jid: r.jid, id: r.id, fromMe: !!r.fromMe,
    ts: Math.floor(Number(r.ts) / 1000),
    sender: r.sender || (r.fromMe ? '' : r.jid), name: '',
    text: r.text || labelFor(Number(r.type)),
  }));
}

function fromAndroidLegacy(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db.prepare(`
    SELECT key_remote_jid AS jid, key_id AS id, key_from_me AS fromMe,
           timestamp AS ts, data AS text, media_wa_type AS type,
           remote_resource AS sender
    FROM messages WHERE timestamp > 0
  `).all();
  db.close();
  return rows.map((r) => ({
    jid: r.jid, id: r.id, fromMe: !!r.fromMe,
    ts: Math.floor(Number(r.ts) / 1000),
    sender: r.sender || (r.fromMe ? '' : r.jid), name: '',
    text: r.text || labelFor(Number(r.type)),
  }));
}

const APPLE_EPOCH = 978307200; // Core Data counts seconds from 2001-01-01

function fromIOS(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  const names = db.prepare(
    'SELECT ZCONTACTJID AS jid, ZPARTNERNAME AS name FROM ZWACHATSESSION'
  ).all();
  const rows = db.prepare(`
    SELECT s.ZCONTACTJID AS jid, m.ZSTANZAID AS id, m.ZISFROMME AS fromMe,
           m.ZMESSAGEDATE AS ts, m.ZTEXT AS text, m.ZMESSAGETYPE AS type,
           m.ZFROMJID AS sender
    FROM ZWAMESSAGE m
    JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
  `).all();
  db.close();
  for (const n of names) if (n.jid && n.name) learnName(n.jid, n.name);
  return rows.map((r) => ({
    jid: r.jid, id: r.id || `ios-${r.jid}-${r.ts}`, fromMe: !!r.fromMe,
    ts: Math.floor(Number(r.ts) + APPLE_EPOCH),
    sender: r.sender || (r.fromMe ? '' : r.jid), name: '',
    text: r.text || labelFor(Number(r.type)),
  }));
}

// WhatsApp's own "Export chat" text file. iOS writes
// "[27/08/2023, 13:08:09] Name: text", Android "27/08/2023, 13:08 - Name: text".
function fromTxt(path) {
  const raw = readFileSync(path, 'utf8').replace(/‎|‏/g, '');
  const chatName = basename(path).replace(/^WhatsApp Chat (with )?/i, '').replace(/\.txt$/i, '');
  const jid = `import-${chatName}`;
  const head = /^(?:\[)?(\d{1,2})\/(\d{1,2})\/(\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([APap][Mm]))?(?:\])?\s*(?:-\s*)?([^:]{1,60}?):\s?([\s\S]*)$/;
  const out = [];
  let cur = null;
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(head);
    if (m) {
      if (cur) out.push(cur);
      const [, d, mo, y, hRaw, mi, se, ampm, who, text] = m;
      let h = Number(hRaw);
      if (ampm) { const pm = /p/i.test(ampm); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
      const year = y.length === 2 ? 2000 + Number(y) : Number(y);
      // Exports carry local wall-clock time; the user's phone is on HKT (+8).
      const ts = Math.floor(Date.UTC(year, Number(mo) - 1, Number(d), h - 8, Number(mi), Number(se || 0)) / 1000);
      cur = { jid, id: `txt-${ts}-${out.length}`, fromMe: false, ts, sender: who.trim(), name: who.trim(), text };
    } else if (cur) {
      cur.text += '\n' + line;
    }
  }
  if (cur) out.push(cur);
  learnName(jid, chatName);
  return out;
}

function labelFor(type) {
  return ({ 1: '[image]', 2: '[audio]', 3: '[video]', 4: '[contact]',
            5: '[location]', 9: '[document]', 13: '[gif]', 20: '[sticker]' })[type] || '';
}

function learnName(jid, name) {
  const prev = contacts[jid] || {};
  contacts[jid] = {
    id: jid, name: name || prev.name || '', notify: prev.notify || '',
    phone: jid.replace('@s.whatsapp.net', '').replace('@g.us', ''),
    isGroup: jid.endsWith('@g.us'),
  };
}

// ── Merge ───────────────────────────────────────────────

const kind = detect(file);
console.log(`📂 ${basename(file)} → detected: ${kind}`);

const extract = { android: fromAndroid, 'android-legacy': fromAndroidLegacy, ios: fromIOS, txt: fromTxt }[kind];
const incoming = extract(file).filter((m) => m.jid && m.ts > 0 && (m.text || '').length);
console.log(`   ${incoming.length} messages read from the backup`);

let added = 0, dupes = 0, newChats = 0;
let oldestBefore = Infinity, oldestAfter = Infinity;
for (const list of Object.values(messages)) if (list[0]) oldestBefore = Math.min(oldestBefore, list[0].ts);

for (const m of incoming) {
  const list = (messages[m.jid] ||= (newChats++, []));
  if (list.some((x) => x.id === m.id)) { dupes++; continue; }
  list.push({ id: m.id, fromMe: m.fromMe, ts: m.ts, sender: m.sender, name: m.name, text: m.text, type: 'text' });
  added++;
}
for (const [jid, list] of Object.entries(messages)) {
  list.sort((a, b) => a.ts - b.ts);
  if (list.length > MAX) messages[jid] = list.slice(-MAX);
  if (!contacts[jid]) learnName(jid, '');
  if (messages[jid][0]) oldestAfter = Math.min(oldestAfter, messages[jid][0].ts);
}

const fmt = (t) => Number.isFinite(t)
  ? new Date(t * 1000).toLocaleString('en-GB', { timeZone: 'Asia/Hong_Kong' })
  : '—';
console.log(`   +${added} new, ${dupes} already present, ${newChats} new chats`);
console.log(`   oldest: ${fmt(oldestBefore)} → ${fmt(oldestAfter)}`);
console.log(`   totals: ${Object.keys(messages).length} chats, ` +
  `${Object.values(messages).reduce((n, l) => n + l.length, 0)} messages`);

if (dryRun) {
  console.log('\n🔍 --dry-run: nothing written.');
} else {
  writeFileSync(MSGS_PATH, JSON.stringify(messages));
  writeFileSync(CONTACTS_PATH, JSON.stringify(contacts));
  console.log('\n💾 Written. Restart the bridge to pick it up: wa stop && wa start');
}
