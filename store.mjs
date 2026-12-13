//
// store.mjs — SQLite storage for contacts and messages.
//
// Replaces the two JSON caches. Those were rewritten whole on every change, so
// the per-chat cap existed only to keep the file small; with a real table there
// is no reason to throw history away.
//
// Search is a plain LIKE scan rather than FTS5: Chinese is written without
// spaces, so the unicode61 tokenizer swallows a whole sentence as one token and
// never matches a phrase inside it. Scanning 52k messages costs about 12ms,
// which is well below the point where the difference would be felt.

import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, renameSync } from 'fs';
import { join } from 'path';

let db;
let DIR;

export function open(dataDir) {
  DIR = dataDir;
  db = new DatabaseSync(join(dataDir, 'wa.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS contacts (
      jid      TEXT PRIMARY KEY,
      name     TEXT NOT NULL DEFAULT '',
      notify   TEXT NOT NULL DEFAULT '',
      phone    TEXT NOT NULL DEFAULT '',
      is_group INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS messages (
      jid        TEXT NOT NULL,
      id         TEXT NOT NULL,
      from_me    INTEGER NOT NULL DEFAULT 0,
      ts         INTEGER NOT NULL,
      sender     TEXT NOT NULL DEFAULT '',
      name       TEXT NOT NULL DEFAULT '',
      text       TEXT NOT NULL DEFAULT '',
      type       TEXT NOT NULL DEFAULT 'text',
      -- Media lives on disk, not in the row. The raw column keeps the envelope
      -- Baileys needs to decrypt the file later; media_path is filled in once
      -- the file has actually been fetched, so a chat can be browsed without
      -- downloading every photo in it.
      media_mime TEXT,
      media_name TEXT,
      media_size INTEGER,
      media_path TEXT,
      raw        TEXT,
      PRIMARY KEY (jid, id)
    );
    CREATE INDEX IF NOT EXISTS messages_jid_ts ON messages (jid, ts);
    CREATE INDEX IF NOT EXISTS messages_ts     ON messages (ts);

  `);
  addMissingColumns();
  migrateFromJson();
  return db;
}

// A database created before media support has none of the columns above, and
// CREATE TABLE IF NOT EXISTS leaves it exactly as it found it.
function addMissingColumns() {
  const have = new Set(db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
  const want = {
    media_mime: 'TEXT',
    media_name: 'TEXT',
    media_size: 'INTEGER',
    media_path: 'TEXT',
    raw: 'TEXT',
  };
  for (const [col, type] of Object.entries(want)) {
    if (!have.has(col)) db.exec(`ALTER TABLE messages ADD COLUMN ${col} ${type}`);
  }
  // contacts: lid column links @lid JIDs ↔ @s.whatsapp.net JIDs (same person)
  const cHave = new Set(db.prepare('PRAGMA table_info(contacts)').all().map((c) => c.name));
  if (!cHave.has('lid')) db.exec(`ALTER TABLE contacts ADD COLUMN lid TEXT NOT NULL DEFAULT ''`);
}

// The JSON caches are imported once and then set aside, so an older install
// keeps its history the first time it runs this version.
function migrateFromJson() {
  const msgPath = join(DIR, 'messages-cache.json');
  const conPath = join(DIR, 'contacts-cache.json');
  if (!existsSync(msgPath) && !existsSync(conPath)) return;
  if (db.prepare('SELECT COUNT(*) c FROM messages').get().c > 0) return;

  let contacts = 0, messages = 0;
  db.exec('BEGIN');
  try {
    if (existsSync(conPath)) {
      for (const c of Object.values(JSON.parse(readFileSync(conPath, 'utf8')))) {
        if (!c?.id) continue;
        upsertContact(c.id, { name: c.name, notify: c.notify });
        contacts++;
      }
    }
    if (existsSync(msgPath)) {
      const cache = JSON.parse(readFileSync(msgPath, 'utf8'));
      for (const [jid, list] of Object.entries(cache)) {
        for (const m of list) {
          if (insertMessage({ ...m, jid })) messages++;
        }
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    console.log(`⚠️  JSON migration failed: ${e.message}`);
    return;
  }
  for (const p of [msgPath, conPath]) {
    if (existsSync(p)) renameSync(p, p + '.migrated');
  }
  console.log(`🗄️  Migrated ${messages} messages and ${contacts} contacts into wa.db`);
}

// ── Contacts ────────────────────────────────────────────

const q = (sql) => db.prepare(sql);

export function upsertContact(jid, { name, notify, lid } = {}) {
  if (!jid) return;
  const id = jid.includes('@') ? jid : `${jid}@s.whatsapp.net`;
  q(`INSERT INTO contacts (jid, name, notify, phone, is_group, lid)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(jid) DO UPDATE SET
       name   = CASE WHEN excluded.name   <> '' THEN excluded.name   ELSE contacts.name   END,
       notify = CASE WHEN excluded.notify <> '' THEN excluded.notify ELSE contacts.notify END,
       lid    = CASE WHEN excluded.lid    <> '' THEN excluded.lid    ELSE contacts.lid    END`)
    .run(id, name || '', notify || '',
      id.replace('@s.whatsapp.net', '').replace('@g.us', '').replace('@lid', ''),
      id.endsWith('@g.us') ? 1 : 0,
      lid || '');
}

// Link a @lid JID to a @s.whatsapp.net JID (bidirectional).
// Called when Baileys provides both identifiers for the same person.
export function linkLidToJid(lidJid, phoneJid) {
  if (!lidJid || !phoneJid) return;
  // Store the lid on the phone-based contact
  upsertContact(phoneJid, { lid: lidJid });
  // Store the phone JID on the lid-based contact
  upsertContact(lidJid, { lid: phoneJid });
}

// Given a JID, find its linked counterpart (@lid ↔ @s.whatsapp.net).
export function linkedJid(jid) {
  if (!jid) return null;
  const c = getContact(jid);
  return c?.lid || null;
}

const rowToContact = (r) => r && ({
  id: r.jid, name: r.name, notify: r.notify, phone: r.phone, isGroup: !!r.is_group,
  lid: r.lid || '',
});

export const getContact = (jid) => rowToContact(q('SELECT * FROM contacts WHERE jid = ?').get(jid));
export const allContacts = () => q('SELECT * FROM contacts').all().map(rowToContact);
export const contactCount = () => q('SELECT COUNT(*) c FROM contacts').get().c;

export function searchContacts(term) {
  const like = `%${term.toLowerCase()}%`;
  // Search directly, PLUS find contacts whose linked counterpart matches.
  // e.g. searching "Alice" (name on @s.whatsapp.net) should also return
  // the @lid contact that has the actual recent messages.
  return q(`SELECT * FROM contacts
            WHERE lower(name) LIKE ?1 OR lower(notify) LIKE ?1 OR phone LIKE ?1
               OR jid IN (SELECT lid FROM contacts WHERE lid != '' AND (lower(name) LIKE ?1 OR lower(notify) LIKE ?1))
            ORDER BY (name = '') ASC, name LIMIT 100`)
    .all(like).map(rowToContact);
}

export function displayName(jid) {
  const c = getContact(jid);
  // A saved name (on this id or its linked @lid/phone twin) beats the name
  // the contact chose for themselves on WhatsApp.
  const linked = c?.lid ? getContact(c.lid) : null;
  if (c?.name) return c.name;
  if (linked?.name) return linked.name;
  if (c?.notify) return c.notify;
  if (linked?.notify) return linked.notify;
  return (jid || '').replace('@s.whatsapp.net', '').replace('@g.us', '').replace('@lid', '');
}

// ── Messages ────────────────────────────────────────────

export function insertMessage(m) {
  const res = q(`INSERT INTO messages
                   (jid, id, from_me, ts, sender, name, text, type,
                    media_mime, media_name, media_size, raw)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(jid, id) DO UPDATE SET
                   -- A message never changes, but its media envelope can arrive
                   -- late: rows stored before media support gain one on re-sync.
                   raw        = COALESCE(messages.raw, excluded.raw),
                   media_mime = COALESCE(messages.media_mime, excluded.media_mime),
                   media_name = COALESCE(messages.media_name, excluded.media_name),
                   media_size = COALESCE(messages.media_size, excluded.media_size)
                 WHERE messages.raw IS NULL AND excluded.raw IS NOT NULL`)
    .run(m.jid, m.id, m.fromMe ? 1 : 0, m.ts, m.sender || '', m.name || '', m.text || '', m.type || 'text',
      m.mediaMime || null, m.mediaName || null, m.mediaSize || null, m.raw || null);
  // Also true when an old row just gained its envelope, not only for new rows
  return !!res.changes;
}

export const getSent = (id) =>
  q('SELECT raw, text, type FROM messages WHERE id = ? AND from_me = 1 LIMIT 1').get(id);
export const messageCount = () => q('SELECT COUNT(*) c FROM messages').get().c;
export const chatCount = () => q('SELECT COUNT(DISTINCT jid) c FROM messages').get().c;

const rowToMsg = (r) => ({
  id: r.id, fromMe: !!r.from_me, ts: r.ts, sender: r.sender,
  name: r.name, text: r.text, type: r.type,
  // `hasMedia` says a file can be fetched from /media, not that it already has
  // been — downloads are lazy. `mediaCached` says the bytes are on disk.
  hasMedia: !!r.raw || !!r.media_path,
  mediaCached: !!r.media_path,
  mediaMime: r.media_mime || null,
  mediaName: r.media_name || null,
  mediaSize: r.media_size || null,
});

// `before` walks backwards through a chat one page at a time — the web client
// pages older messages that way instead of refetching an ever-growing window.
export function messagesFor(jid, limit = 20, before = null) {
  const rows = before
    ? q('SELECT * FROM messages WHERE jid = ? AND ts < ? ORDER BY ts DESC, rowid DESC LIMIT ?')
      .all(jid, before, limit)
    : q('SELECT * FROM messages WHERE jid = ? ORDER BY ts DESC, rowid DESC LIMIT ?')
      .all(jid, limit);
  return rows.map(rowToMsg).reverse();
}
export const messagesInChat = (jid) => q('SELECT COUNT(*) c FROM messages WHERE jid = ?').get(jid).c;
export const oldestMessage = (jid) =>
  rowToMsg(q('SELECT * FROM messages WHERE jid = ? ORDER BY ts ASC, rowid ASC LIMIT 1').get(jid) || {});

export function recentAcrossChats(limit = 20) {
  return q('SELECT * FROM messages ORDER BY ts DESC LIMIT ?').all(limit)
    .map((r) => ({ ...rowToMsg(r), jid: r.jid, chat: displayName(r.jid) })).reverse();
}

// The whole point of moving to SQLite: find a phrase anywhere in the archive.
export function searchMessages(term, limit = 50, jid = null) {
  const like = `%${term}%`;
  const rows = jid
    ? q('SELECT * FROM messages WHERE jid = ? AND text LIKE ? ORDER BY ts DESC LIMIT ?').all(jid, like, limit)
    : q('SELECT * FROM messages WHERE text LIKE ? ORDER BY ts DESC LIMIT ?').all(like, limit);
  return rows.map((r) => ({ ...rowToMsg(r), jid: r.jid, chat: displayName(r.jid) }));
}

// ── Media ───────────────────────────────────────────────

// The stored envelope plus whatever is already on disk — everything the
// download path needs to decide between serving a file and fetching it.
export function getMedia(jid, id) {
  const r = q('SELECT raw, media_path, media_mime, media_name, media_size, type FROM messages WHERE jid = ? AND id = ?')
    .get(jid, id);
  if (!r) return null;
  return {
    // base64 protobuf; server.js decodes it back into a WAMessage
    raw: r.raw || null,
    path: r.media_path || null,
    mime: r.media_mime || null,
    name: r.media_name || null,
    size: r.media_size || null,
    type: r.type,
  };
}

export function setMediaPath(jid, id, path, size, mime) {
  q(`UPDATE messages SET media_path = ?,
       media_size = COALESCE(?, media_size),
       media_mime = COALESCE(?, media_mime)
     WHERE jid = ? AND id = ?`).run(path, size ?? null, mime ?? null, jid, id);
}

export const cachedMediaCount = () =>
  q('SELECT COUNT(*) c FROM messages WHERE media_path IS NOT NULL').get().c;

export const mediaMessageCount = () =>
  q('SELECT COUNT(*) c FROM messages WHERE raw IS NOT NULL').get().c;

// Newest-first media in a chat — what `wa media` walks to save the last N files.
export function mediaIn(jid, limit = 10) {
  return q(`SELECT * FROM messages WHERE jid = ? AND raw IS NOT NULL
            ORDER BY ts DESC, rowid DESC LIMIT ?`)
    .all(jid, limit).map(rowToMsg);
}

export function chatSummaries() {
  const rows = q(`
    SELECT m.jid,
           COUNT(*)                                    AS count,
           MAX(m.ts)                                   AS lastTs,
           (SELECT text    FROM messages x WHERE x.jid = m.jid ORDER BY ts DESC, rowid DESC LIMIT 1) AS lastText,
           (SELECT from_me FROM messages x WHERE x.jid = m.jid ORDER BY ts DESC, rowid DESC LIMIT 1) AS lastFromMe
    FROM messages m GROUP BY m.jid ORDER BY lastTs DESC
  `).all().map((r) => {
    const c = getContact(r.jid);
    return {
      jid: r.jid,
      name: displayName(r.jid),
      notify: c?.notify || '',
      lid: c?.lid || '',
      phone: r.jid.replace('@s.whatsapp.net', '').replace('@g.us', '').replace('@lid', ''),
      isGroup: r.jid.endsWith('@g.us'),
      count: r.count,
      lastTs: r.lastTs,
      lastFromMe: !!r.lastFromMe,
      // cut by code point, not UTF-16 unit — slicing mid-emoji leaves a lone surrogate that breaks strict JSON parsers (Mac app)
      lastText: Array.from(r.lastText || '').slice(0, 120).join(''),
    };
  });

  // Merge linked @lid ↔ @s.whatsapp.net chats into one entry (keep the
  // one with the newest message, combine the counts).
  const merged = new Map();
  const absorbed = new Set();
  for (const chat of rows) {
    if (absorbed.has(chat.jid)) continue;
    if (chat.lid) {
      const partner = rows.find((r) => r.jid === chat.lid);
      if (partner && !absorbed.has(partner.jid)) {
        // Keep whichever has the newest message as the primary
        const primary = chat.lastTs >= partner.lastTs ? chat : partner;
        const secondary = primary === chat ? partner : chat;
        primary.count += secondary.count;
        if (secondary.lastTs > primary.lastTs) {
          primary.lastTs = secondary.lastTs;
          primary.lastText = secondary.lastText;
          primary.lastFromMe = secondary.lastFromMe;
        }
        absorbed.add(secondary.jid);
        merged.set(primary.jid, primary);
        continue;
      }
    }
    merged.set(chat.jid, chat);
  }

  return [...merged.values()].sort((a, b) => b.lastTs - a.lastTs);
}

export const transaction = (fn) => {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
};
