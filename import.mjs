#!/usr/bin/env node
//
// import.mjs — merge WhatsApp history from a phone backup into the wa cache.
//
//   node import.mjs <file>
//
// Accepts any of:
//   • msgstore.db            decrypted Android database (SQLite)
//   • ChatStorage.sqlite     iPhone backup database (SQLite)
//   • *.txt                  a chat exported from WhatsApp ("Export chat")
//   • messages-cache.json    an older wa install's JSON cache
//
// Existing messages are matched by (chat, id) and never duplicated, so the same
// backup can be imported twice without harm.

import { readFileSync, existsSync } from 'fs';
import * as store from './store.mjs';
import { join, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { DatabaseSync } from 'node:sqlite';

const DIR = process.env.WA_DATA_DIR || dirname(fileURLToPath(import.meta.url));

const [file] = process.argv.slice(2);

if (!file || !existsSync(file)) {
  console.error('Usage: node import.mjs <msgstore.db|ChatStorage.sqlite|export.txt>');
  process.exit(1);
}

store.open(DIR);

// ── Format detection ────────────────────────────────────

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all().map((r) => r.name);
}

function detect(path) {
  if (path.toLowerCase().endsWith('.txt')) return 'txt';
  if (/messages-cache\.json/.test(path)) return 'wa-json';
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

// An older wa install's JSON cache, so a backup of one can be folded back in.
function fromWaJson(path) {
  const cache = JSON.parse(readFileSync(path, 'utf8'));
  const out = [];
  for (const [jid, list] of Object.entries(cache)) {
    for (const m of list) out.push({ ...m, jid });
  }
  // Its sibling holds the names, which are worth keeping too.
  const names = path.replace('messages-cache.json', 'contacts-cache.json');
  if (existsSync(names)) {
    for (const c of Object.values(JSON.parse(readFileSync(names, 'utf8')))) {
      if (c?.id && (c.name || c.notify)) store.upsertContact(c.id, { name: c.name, notify: c.notify });
    }
  }
  return out;
}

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
  store.upsertContact(jid, { name });
}

// ── Merge ───────────────────────────────────────────────

const kind = detect(file);
console.log(`📂 ${basename(file)} → detected: ${kind}`);

const extract = { android: fromAndroid, 'android-legacy': fromAndroidLegacy, ios: fromIOS, txt: fromTxt, 'wa-json': fromWaJson }[kind];
const incoming = extract(file).filter((m) => m.jid && m.ts > 0 && (m.text || '').length);
console.log(`   ${incoming.length} messages read from the backup`);

let added = 0, dupes = 0;
const chatsBefore = store.chatCount();
const oldestBefore = oldestOverall();

store.transaction(() => {
  for (const m of incoming) {
    if (store.insertMessage(m)) added++; else dupes++;
    store.upsertContact(m.jid);
  }
});

function oldestOverall() {
  let oldest = Infinity;
  for (const c of store.chatSummaries()) {
    const o = store.oldestMessage(c.jid)?.ts;
    if (o && o < oldest) oldest = o;
  }
  return oldest;
}
const oldestAfter = oldestOverall();

const fmt = (t) => Number.isFinite(t)
  ? new Date(t * 1000).toLocaleString('en-GB', { timeZone: process.env.WA_TZ || undefined })
  : '—';
console.log(`   +${added} new, ${dupes} already present, ` +
  `${store.chatCount() - chatsBefore} new chats`);
console.log(`   oldest: ${fmt(oldestBefore)} → ${fmt(oldestAfter)}`);
console.log(`   totals: ${store.chatCount()} chats, ${store.messageCount()} messages`);
console.log('\n💾 Written to wa.db. Restart the bridge to pick it up: wa stop && wa start');
