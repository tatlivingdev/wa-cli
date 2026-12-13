#!/usr/bin/env node
//
// tui.mjs — a fast full-screen WhatsApp reader for the terminal.
//
// One pane at a time (chat list, then the conversation), so every row gets the
// full width and there is half as much to lay out. Three things keep it quick:
// only changed rows are written, wrapped text is cached until something moves,
// and the refresh loop polls a 40-byte counter instead of refetching anything.

// The roster arrives from `wa`; switching account just re-points BASE, so no
// restart is needed to look at a second number.
const ACCOUNTS = (() => {
  try { return JSON.parse(process.env.WA_ACCOUNTS_JSON || '[]'); } catch { return []; }
})();
let BASE = process.env.WA_URL || `http://127.0.0.1:${process.env.WA_PORT || 8738}`;
let ACCOUNT = ACCOUNTS.find((a) => a.name === (process.env.WA_ACCOUNT || 'default'))
  || ACCOUNTS[0] || { name: 'default', agent: false };
const TZ = process.env.WA_TZ || undefined;
const POLL_MS = Number(process.env.WA_TUI_POLL || 2000);

const out = process.stdout;
const ALT_ON = '\x1b[?1049h', ALT_OFF = '\x1b[?1049l';
const HIDE = '\x1b[?25l', SHOW = '\x1b[?25h';
const R = '\x1b[0m';
const DIM = '\x1b[90m', BOLD = '\x1b[1m', INV = '\x1b[7m';
const GRN = '\x1b[32m', CYN = '\x1b[36m', YEL = '\x1b[33m';

// ── Width ───────────────────────────────────────────────

function charWidth(cp) {
  if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  return (cp >= 0x1100 && (
    cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )) ? 2 : 1;
}

// Chat names and senders are measured over and over; memoise the short ones.
const widthMemo = new Map();
function width(s) {
  if (s.length > 64) return raw(s);
  const hit = widthMemo.get(s);
  if (hit !== undefined) return hit;
  const w = raw(s);
  if (widthMemo.size > 4000) widthMemo.clear();
  widthMemo.set(s, w);
  return w;
}
function raw(s) {
  let w = 0;
  for (const ch of s) w += charWidth(ch.codePointAt(0));
  return w;
}

function clip(s, max) {
  if (max <= 0) return '';
  if (s.length <= max && width(s) <= max) return s;
  let w = 0, o = '';
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0));
    if (w + cw > max - 1) return o + '…';
    o += ch; w += cw;
  }
  return o;
}
const padTo = (s, w) => s + ' '.repeat(Math.max(0, w - width(s)));

function wrap(text, max) {
  const lines = [];
  for (const para of String(text).split('\n')) {
    if (width(para) <= max) { lines.push(para); continue; }
    let cur = '', w = 0;
    for (const ch of para) {
      const cw = charWidth(ch.codePointAt(0));
      if (w + cw > max) { lines.push(cur); cur = ''; w = 0; }
      cur += ch; w += cw;
    }
    lines.push(cur);
  }
  return lines;
}

// ── State ───────────────────────────────────────────────

const api = async (path, opts) => {
  const r = await fetch(BASE + path, opts);
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
};

const S = {
  view: 'list',              // list | chat
  mode: null,                // null | search | compose
  chats: [], shown: [], sel: 0, top: 0,
  chat: null, msgs: [], scroll: 0,
  query: '', draft: '',
  book: null, picks: [], pickSel: 0, pickQ: '',
  acctSel: 0,
  status: '?', rev: -1, note: '',
  rows: out.rows || 24, cols: out.columns || 80,
};

function applyFilter() {
  const q = S.query.toLowerCase();
  S.shown = q ? S.chats.filter((c) => c.name.toLowerCase().includes(q) || c.phone.includes(q)) : S.chats;
  if (S.sel >= S.shown.length) S.sel = Math.max(0, S.shown.length - 1);
}

async function loadChats() {
  const d = await api('/chats?limit=2000');
  S.chats = d.chats || [];
  applyFilter();
}

// The picker searches every known contact, not just the ones that already have
// a chat, so the list is pulled once the first time it is opened.
async function loadBook() {
  if (S.book) return;
  const d = await api('/contacts');
  S.book = (d.contacts || []).filter((c) => !c.isGroup && c.phone);
}

function filterPicks() {
  const q = S.pickQ.trim().toLowerCase();
  const digits = q.replace(/\D/g, '');
  let r = q ? (S.book || []).filter(
    (c) => (c.name || '').toLowerCase().includes(q) ||
           (c.notify || '').toLowerCase().includes(q) ||
           (digits && c.phone.includes(digits))
  ).slice(0, 300) : [];
  // A bare number never had to be in the address book to be messaged.
  if (digits.length >= 7 && !r.some((c) => c.phone === digits)) {
    r.unshift({ id: `${digits}@s.whatsapp.net`, name: '', phone: digits, isGroup: false });
  }
  S.picks = r;
  if (S.pickSel >= r.length) S.pickSel = Math.max(0, r.length - 1);
}

async function loadMsgs() {
  if (!S.chat) return;
  const d = await api(`/messages?jid=${encodeURIComponent(S.chat.jid)}&limit=500`);
  S.msgs = d.messages || [];
  flowCache.key = '';
}

// ── Layout ──────────────────────────────────────────────

const two = (n) => String(n).padStart(2, '0');
function hhmm(ts) {
  const d = new Date(ts * 1000).toLocaleString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
  return d;
}
function dmy(ts) {
  return new Date(ts * 1000).toLocaleDateString('en-GB', { timeZone: TZ });
}
const todayKey = () => dmy(Date.now() / 1000);
function stamp(ts) {
  return dmy(ts) === todayKey() ? hhmm(ts) : dmy(ts).slice(0, 5);
}

// The conversation is only re-wrapped when the chat, its length or the terminal
// width actually changes — not on every keypress.
const flowCache = { key: '', lines: [] };
function flow() {
  const key = `${S.chat?.jid}:${S.msgs.length}:${S.cols}`;
  if (flowCache.key === key) return flowCache.lines;
  const w = S.cols - 2;
  const lines = [];
  let lastDay = '';
  for (const m of S.msgs) {
    const d = dmy(m.ts);
    if (d !== lastDay) {
      lastDay = d;
      const bar = '─'.repeat(Math.max(0, Math.floor((w - width(d) - 2) / 2)));
      lines.push(`${DIM}${bar} ${d} ${bar}${R}`);
    }
    const who = m.fromMe ? 'me' : clip(m.name || m.sender?.split('@')[0] || '', 16);
    const head = `${DIM}${hhmm(m.ts)}${R} ${m.fromMe ? GRN : CYN}${who}${R}`;
    const body = wrap(m.text || '', w - 8);
    lines.push(head);
    for (const b of body) lines.push('       ' + b);
  }
  flowCache.key = key;
  flowCache.lines = lines;
  return lines;
}

function build() {
  const { rows, cols } = S;
  const body = rows - 2;
  const lines = [];

  const dot = S.status === 'connected' ? `${GRN}●${R}` : `${YEL}●${R}`;
  if (S.view === 'accounts') {
    lines.push(` ${dot} ${BOLD}Accounts${R} ${DIM}pick a WhatsApp number${R}`);
    for (let i = 0; i < body; i++) {
      const a = ACCOUNTS[i];
      if (!a) { lines.push(''); continue; }
      const role = a.agent ? '🤖 agent' : '';
      const plain = ` ${a.name.padEnd(16)} :${a.port}  ${role}`;
      lines.push(i === S.acctSel ? `${INV}${padTo(plain, cols)}${R}`
        : ` ${a.name.padEnd(16)} ${DIM}:${a.port}${R}  ${a.agent ? GRN + role + R : ''}`);
    }
  } else if (S.view === 'pick') {
    lines.push(` ${dot} ${BOLD}New message${R} ${DIM}type a name or number${R}`);
    for (let i = 0; i < body; i++) {
      const c = S.picks[i];
      if (!c) {
        lines.push(!S.picks.length && S.pickQ ? (i === 0 ? `  ${DIM}nobody matches "${S.pickQ}"${R}` : '') : '');
        continue;
      }
      const label = c.name || c.notify || `${DIM}(not in contacts)${R}`;
      const row = ` +${padTo(c.phone, 16)} ${label}`;
      lines.push(i === S.pickSel ? `${INV}${padTo(` +${padTo(c.phone, 16)} ${c.name || c.notify || '(not in contacts)'}`, cols)}${R}` : row);
    }
  } else if (S.view === 'list') {
    // Which number you are looking at matters more than the app's name here.
    const tag = ACCOUNT.agent ? `${GRN}🤖 ${ACCOUNT.name}${R}` : `${CYN}${ACCOUNT.name}${R}`;
    const head = ` ${dot} ${tag} ${DIM}${S.shown.length}${S.query ? `/${S.chats.length}` : ''} chats${R}`;
    lines.push(head);

    if (S.sel < S.top) S.top = S.sel;
    if (S.sel >= S.top + body) S.top = S.sel - body + 1;

    for (let i = 0; i < body; i++) {
      const c = S.shown[S.top + i];
      if (!c) {
        lines.push(!S.shown.length && S.query && i === 0 ? `  ${DIM}no chat matches "${S.query}"${R}` : '');
        continue;
      }
      const on = S.top + i === S.sel;
      const ts = stamp(c.lastTs);
      const nameW = Math.min(26, Math.max(12, Math.floor(cols * 0.24)));
      const name = clip((c.isGroup ? '👥 ' : '') + (c.name || c.phone), nameW);
      const prevW = cols - nameW - width(ts) - 6;
      const prev = clip((c.lastFromMe ? 'me: ' : '') + (c.lastText || '').replace(/\n/g, ' '), Math.max(0, prevW));
      if (on) {
        lines.push(`${INV}${padTo(` ${ts}  ${padTo(name, nameW)} ${prev}`, cols)}${R}`);
      } else {
        lines.push(` ${DIM}${ts}${R}  ${padTo(name, nameW)} ${DIM}${prev}${R}`);
      }
    }
  } else {
    const n = S.msgs.length;
    const who = ACCOUNT.agent ? `${GRN}🤖${R}` : `${CYN}${ACCOUNT.name}${R}`;
    lines.push(` ${dot} ${who} ${BOLD}${clip(S.chat?.name || '', Math.max(10, cols - 30))}${R} ${DIM}${n} msgs${R}`);
    const f = flow();
    const maxScroll = Math.max(0, f.length - body);
    S.scroll = Math.min(S.scroll, maxScroll);
    const off = maxScroll - S.scroll;
    const blanks = Math.max(0, body - f.length);
    for (let i = 0; i < body; i++) {
      lines.push(i < blanks ? '' : (f[off + i - blanks] ?? ''));
    }
  }

  let foot;
  if (S.view === 'accounts') foot = `${DIM} ↑↓ pick · Enter switch · Esc cancel${R}`;
  else if (S.view === 'pick') foot = `${YEL} to: ${S.pickQ}▏${R}${DIM}  ↑↓ pick · Enter compose · Esc cancel${R}`;
  else if (S.mode === 'search') foot = `${YEL} /${S.query}▏${R}${DIM}   Enter keep · Esc clear${R}`;
  else if (S.mode === 'compose') {
    // Keep the tail of a long line visible while typing.
    const room = cols - 12;
    const shown = width(S.draft) > room ? '…' + clip([...S.draft].reverse().join(''), room).split('').reverse().join('') : S.draft;
    foot = `${GRN} > ${shown}▏${R}${DIM}  Enter send · Esc cancel${R}`;
  }
  else if (S.note) foot = ` ${S.note}`;
  else if (S.view === 'list') foot = `${DIM} ↑↓ move · Enter open · n new · / search · a account · q quit${R}`;
  else foot = `${DIM} ↑↓ scroll · i/Enter reply · n new · a account · Esc back · q quit${R}`;
  lines.push(foot);
  return lines;
}

// ── Diff renderer ───────────────────────────────────────

let prev = [];
let dirty = false;

function paint(full = false) {
  const lines = build();
  const buf = [];
  for (let i = 0; i < lines.length; i++) {
    if (!full && prev[i] === lines[i]) continue;
    buf.push(`\x1b[${i + 1};1H${lines[i]}\x1b[K`);
  }
  if (buf.length) out.write(buf.join(''));
  prev = lines;
}

function schedule() {
  if (dirty) return;
  dirty = true;
  setImmediate(() => { dirty = false; paint(); });
}

// ── Input ───────────────────────────────────────────────

function scrollBy(d) {
  if (S.view === 'list') {
    S.sel = Math.min(Math.max(0, S.sel + d), Math.max(0, S.shown.length - 1));
  } else {
    S.scroll = Math.max(0, S.scroll - d);
  }
}

async function openSel() {
  const c = S.shown[S.sel];
  if (!c) return;
  S.chat = c; S.msgs = []; S.scroll = 0; S.view = 'chat';
  flowCache.key = '';
  paint(true);
  try { await loadMsgs(); } catch (e) { S.note = `${YEL}⚠ ${e.message}${R}`; }
  paint(true);
}

async function switchAccount() {
  const a = ACCOUNTS[S.acctSel];
  if (!a) return;
  ACCOUNT = a;
  BASE = `http://127.0.0.1:${a.port}`;
  // Everything on screen belongs to the old number — drop it, not merge it.
  S.chats = []; S.shown = []; S.sel = 0; S.top = 0;
  S.chat = null; S.msgs = []; S.scroll = 0;
  S.book = null; S.query = ''; S.rev = -1;
  S.view = 'list';
  flowCache.key = '';
  paint(true);
  try {
    await loadChats();
    S.status = (await api('/version')).status;
  } catch {
    S.status = 'offline';
    S.note = `${YEL}⚠ ${a.name} is not running — start it with: wa -a ${a.name} start${R}`;
  }
  paint(true);
}

async function startPicked() {
  const c = S.picks[S.pickSel];
  if (!c) return;
  S.chat = { jid: c.id, name: c.name || c.notify || `+${c.phone}`, phone: c.phone };
  S.msgs = []; S.scroll = 0; S.view = 'chat'; S.mode = 'compose'; S.draft = '';
  flowCache.key = '';
  paint(true);
  try { await loadMsgs(); } catch {}   // a brand-new chat simply has none
  paint(true);
}

async function send() {
  const text = S.draft.trim();
  S.draft = ''; S.mode = null;
  if (!text || !S.chat) return;
  try {
    await api('/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jid: S.chat.jid, message: text }),
    });
    S.note = `${GRN}✓ sent${R}`;
    setTimeout(() => { S.note = ''; schedule(); }, 1500).unref?.();
    // The sent copy only reaches the cache once WhatsApp echoes it back, which
    // takes a moment; show it straight away so the reply does not seem lost.
    S.msgs = [...S.msgs, {
      id: `local-${Date.now()}`, fromMe: true, ts: Math.floor(Date.now() / 1000),
      sender: '', name: '', text, type: 'text',
    }];
    flowCache.key = '';
    S.scroll = 0;
    paint();
    await loadChats();   // a first message makes the chat appear in the list
  } catch (e) {
    S.note = `${YEL}⚠ send failed: ${e.message}${R}`;
  }
}

// Backspace, Ctrl-U (clear) and Ctrl-W (drop last word) in every text field.
function edit(cur, k) {
  if (k === '\x7f' || k === '\b') return cur.slice(0, -1);
  if (k === '\x15') return '';
  if (k === '\x17') return cur.replace(/\s*\S+\s*$/, '');
  if (k >= ' ' && k !== '\x7f') return cur + k;
  return cur;
}

async function onKey(k) {
  if (S.view === 'accounts') {
    if (k === '\x1b' || k === 'q' || k === '\x03') { S.view = 'list'; paint(true); return; }
    if (k === '\r' || k === '\n') return switchAccount();
    if (k === '\x1b[B' || k === 'j') S.acctSel = Math.min(S.acctSel + 1, ACCOUNTS.length - 1);
    if (k === '\x1b[A' || k === 'k') S.acctSel = Math.max(0, S.acctSel - 1);
    return;
  }

  if (S.view === 'pick') {
    if (k === '\x1b' || k === '\x03') { S.view = 'list'; S.pickQ = ''; S.picks = []; paint(true); return; }
    if (k === '\r' || k === '\n') return startPicked();
    if (k === '\x1b[B') { S.pickSel = Math.min(S.pickSel + 1, Math.max(0, S.picks.length - 1)); return; }
    if (k === '\x1b[A') { S.pickSel = Math.max(0, S.pickSel - 1); return; }
    const next = edit(S.pickQ, k);
    if (next !== S.pickQ) { S.pickQ = next; S.pickSel = 0; filterPicks(); }
    return;
  }

  if (S.mode === 'search') {
    if (k === '\r' || k === '\n') S.mode = null;
    else if (k === '\x1b') { S.query = ''; applyFilter(); S.mode = null; }
    else {
      const next = edit(S.query, k);
      if (next !== S.query) { S.query = next; applyFilter(); S.sel = 0; S.top = 0; }
    }
    return;
  }
  if (S.mode === 'compose') {
    if (k === '\r' || k === '\n') return send();
    if (k === '\x1b') { S.draft = ''; S.mode = null; return; }
    S.draft = edit(S.draft, k);
    return;
  }

  const page = S.rows - 4;
  switch (k) {
    case 'q': case '\x03': return quit();
    case 'j': case '\x1b[B': scrollBy(1); break;
    case 'k': case '\x1b[A': scrollBy(-1); break;
    case '\x1b[6~': case ' ': scrollBy(page); break;
    case '\x1b[5~': scrollBy(-page); break;
    case 'g': S.view === 'list' ? (S.sel = 0) : (S.scroll = 1e9); break;
    case 'G': S.view === 'list' ? (S.sel = S.shown.length - 1) : (S.scroll = 0); break;
    case '\r': case '\n': case 'l': case '\x1b[C':
      if (S.view === 'list') return openSel();
      if (S.view === 'chat') { S.mode = 'compose'; S.draft = ''; }
      break;
    case '\x1b': case 'h': case '\x1b[D':
      if (S.view === 'chat') { S.view = 'list'; paint(true); return; }
      if (S.query) { S.query = ''; applyFilter(); }
      break;
    case '/': if (S.view === 'list') { S.mode = 'search'; S.query = ''; applyFilter(); } break;
    case 'n':
      try { await loadBook(); } catch (e) { S.note = `${YEL}⚠ ${e.message}${R}`; break; }
      S.view = 'pick'; S.pickQ = ''; S.pickSel = 0; filterPicks();
      paint(true);
      break;
    case 'i': if (S.view === 'chat') { S.mode = 'compose'; S.draft = ''; } break;
    case 'a':
      if (ACCOUNTS.length < 2) { S.note = `${DIM}only one account — add one with: wa -a <name> qr${R}`; break; }
      S.acctSel = Math.max(0, ACCOUNTS.findIndex((x) => x.name === ACCOUNT.name));
      S.view = 'accounts';
      paint(true);
      break;
    case 'r':
      try { await loadChats(); if (S.view === 'chat') await loadMsgs(); } catch {}
      break;
  }
}

function quit() {
  out.write(SHOW + ALT_OFF);
  process.stdin.setRawMode?.(false);
  process.exit(0);
}

// ── Boot ────────────────────────────────────────────────

try { await api('/version'); } catch {
  console.error(`❌ Bridge not reachable at ${BASE} — run: wa start`);
  process.exit(1);
}

out.write(ALT_ON + HIDE);
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.setEncoding('utf8');
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
out.on('resize', () => {
  S.rows = out.rows; S.cols = out.columns;
  flowCache.key = '';
  out.write('\x1b[2J');
  paint(true);
});

process.stdin.on('data', async (chunk) => {
  for (const k of (chunk.startsWith('\x1b') && chunk.length > 1 ? [chunk] : [...chunk])) {
    await onKey(k);
  }
  schedule();
});

await loadChats();
paint(true);

// Poll the counter, not the data: a quiet second costs 40 bytes and no redraw.
setInterval(async () => {
  try {
    const v = await api('/version');
    S.status = v.status;
    if (v.v === S.rev) return schedule();
    S.rev = v.v;
    await loadChats();
    if (S.view === 'chat' && S.mode !== 'compose') await loadMsgs();
    schedule();
  } catch { S.status = 'offline'; schedule(); }
}, POLL_MS).unref?.();
