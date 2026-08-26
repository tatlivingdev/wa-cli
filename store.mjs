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
      jid     TEXT NOT NULL,
      id      TEXT NOT NULL,
      from_me INTEGER NOT NULL DEFAULT 0,
      ts      INTEGER NOT NULL,
      sender  TEXT NOT NULL DEFAULT '',
      name    TEXT NOT NULL DEFAULT '',
      text    TEXT NOT NULL DEFAULT '',
      type    TEXT NOT NULL DEFAULT 'text',
      PRIMARY KEY (jid, id)
    );
    CREATE INDEX IF NOT EXISTS messages_jid_ts ON messages (jid, ts);
    CREATE INDEX IF NOT EXISTS messages_ts     ON messages (ts);

  `);
  migrateFromJson();
  return db;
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

export function upsertContact(jid, { name, notify } = {}) {
  if (!jid) return;
  const id = jid.includes('@') ? jid : `${jid}@s.whatsapp.net`;
  q(`INSERT INTO contacts (jid, name, notify, phone, is_group)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(jid) DO UPDATE SET
       name   = CASE WHEN excluded.name   <> '' THEN excluded.name   ELSE contacts.name   END,
       notify = CASE WHEN excluded.notify <> '' THEN excluded.notify ELSE contacts.notify END`)
    .run(id, name || '', notify || '',
      id.replace('@s.whatsapp.net', '').replace('@g.us', '').replace('@lid', ''),
      id.endsWith('@g.us') ? 1 : 0);
}

const rowToContact = (r) => r && ({
  id: r.jid, name: r.name, notify: r.notify, phone: r.phone, isGroup: !!r.is_group,
});

export const getContact = (jid) => rowToContact(q('SELECT * FROM contacts WHERE jid = ?').get(jid));
export const allContacts = () => q('SELECT * FROM contacts').all().map(rowToContact);
export const contactCount = () => q('SELECT COUNT(*) c FROM contacts').get().c;

export function searchContacts(term) {
  const like = `%${term.toLowerCase()}%`;
  return q(`SELECT * FROM contacts
            WHERE lower(name) LIKE ? OR lower(notify) LIKE ? OR phone LIKE ?
            ORDER BY (name = '') ASC, name LIMIT 100`)
    .all(like, like, like).map(rowToContact);
}

export function displayName(jid) {
  const c = getContact(jid);
  if (c?.name) return c.name;
  if (c?.notify) return c.notify;
  return (jid || '').replace('@s.whatsapp.net', '').replace('@g.us', '').replace('@lid', '');
}

// ── Messages ────────────────────────────────────────────

export function insertMessage(m) {
  const res = q(`INSERT OR IGNORE INTO messages (jid, id, from_me, ts, sender, name, text, type)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(m.jid, m.id, m.fromMe ? 1 : 0, m.ts, m.sender || '', m.name || '', m.text || '', m.type || 'text');
  return !!res.changes;
}

export const messageCount = () => q('SELECT COUNT(*) c FROM messages').get().c;
export const chatCount = () => q('SELECT COUNT(DISTINCT jid) c FROM messages').get().c;

const rowToMsg = (r) => ({
  id: r.id, fromMe: !!r.from_me, ts: r.ts, sender: r.sender,
  name: r.name, text: r.text, type: r.type,
});

export function messagesFor(jid, limit = 20) {
  return q('SELECT * FROM messages WHERE jid = ? ORDER BY ts DESC, rowid DESC LIMIT ?')
    .all(jid, limit).map(rowToMsg).reverse();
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

export function chatSummaries() {
  return q(`
    SELECT m.jid,
           COUNT(*)                                    AS count,
           MAX(m.ts)                                   AS lastTs,
           (SELECT text    FROM messages x WHERE x.jid = m.jid ORDER BY ts DESC, rowid DESC LIMIT 1) AS lastText,
           (SELECT from_me FROM messages x WHERE x.jid = m.jid ORDER BY ts DESC, rowid DESC LIMIT 1) AS lastFromMe
    FROM messages m GROUP BY m.jid ORDER BY lastTs DESC
  `).all().map((r) => ({
    jid: r.jid,
    name: displayName(r.jid),
    phone: r.jid.replace('@s.whatsapp.net', '').replace('@g.us', '').replace('@lid', ''),
    isGroup: r.jid.endsWith('@g.us'),
    count: r.count,
    lastTs: r.lastTs,
    lastFromMe: !!r.lastFromMe,
    lastText: (r.lastText || '').slice(0, 120),
  }));
}

export const transaction = (fn) => {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
};
