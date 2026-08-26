#!/usr/bin/env node
//
// tui.mjs — a full-screen WhatsApp client for the terminal.
//
// Talks to the same local bridge the `wa` commands use, so it works fine over
// SSH: chat list on the left, conversation on the right, no mouse needed.

const URL_BASE = process.env.WA_URL || `http://127.0.0.1:${process.env.WA_PORT || 8738}`;
const TZ = 'Asia/Hong_Kong';

// ── Terminal plumbing ───────────────────────────────────

const out = process.stdout;
const esc = (s) => out.write(`\x1b[${s}`);
const ALT_ON = '\x1b[?1049h', ALT_OFF = '\x1b[?1049l';
const HIDE = '\x1b[?25l', SHOW = '\x1b[?25h';

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  green: '\x1b[32m', cyan: '\x1b[36m', yellow: '\x1b[33m',
  grey: '\x1b[90m', invert: '\x1b[7m', blue: '\x1b[34m',
};

// East Asian wide characters occupy two columns; every layout calculation here
// works in columns, not code points, or the panes drift apart.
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
const width = (s) => [...s].reduce((n, ch) => n + charWidth(ch.codePointAt(0)), 0);

function clip(s, max) {
  let w = 0, o = '';
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0));
    if (w + cw > max) return o + '…';
    o += ch; w += cw;
  }
  return o;
}
const pad = (s, w) => s + ' '.repeat(Math.max(0, w - width(s)));

// Wrap on width, not length, and keep explicit newlines.
function wrap(text, max) {
  const lines = [];
  for (const para of String(text).split('\n')) {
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

// ── Data ────────────────────────────────────────────────

const api = async (path, opts) => {
  const r = await fetch(URL_BASE + path, opts);
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
};

const state = {
  chats: [], filtered: [], sel: 0, top: 0,
  open: null, msgs: [], msgScroll: 0,
  focus: 'chats',          // chats | messages | search | compose
  query: '', draft: '',
  status: 'connecting', err: '', flash: '',
  rows: out.rows || 24, cols: out.columns || 80,
};

const listW = () => Math.max(22, Math.min(38, Math.floor(state.cols * 0.32)));

function applyFilter() {
  const q = state.query.toLowerCase();
  state.filtered = q
    ? state.chats.filter((c) => c.name.toLowerCase().includes(q) || c.phone.includes(q))
    : state.chats;
  if (state.sel >= state.filtered.length) state.sel = Math.max(0, state.filtered.length - 1);
}

async function loadChats() {
  try {
    const d = await api('/chats?limit=1000');
    state.chats = d.chats || [];
    applyFilter();
    state.err = '';
  } catch (e) { state.err = e.message; }
}

async function loadStatus() {
  try { state.status = (await api('/status')).status; }
  catch { state.status = 'offline'; }
}

async function openChat(chat) {
  if (!chat) return;
  state.open = chat;
  try {
    const d = await api(`/messages?jid=${encodeURIComponent(chat.jid)}&limit=400`);
    state.msgs = d.messages || [];
    state.msgScroll = 0;
  } catch (e) { state.err = e.message; state.msgs = []; }
}

// ── Rendering ───────────────────────────────────────────

const time = (ts) => new Date(ts * 1000).toLocaleTimeString('en-GB',
  { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const day = (ts) => new Date(ts * 1000).toLocaleDateString('en-GB',
  { timeZone: TZ, day: '2-digit', month: '2-digit' });
const stamp = (ts) => {
  const now = Date.now() / 1000;
  return now - ts < 86400 ? time(ts) : day(ts);
};

function render() {
  const { rows, cols } = state;
  const lw = listW(), rw = cols - lw - 1;
  const bodyRows = rows - 2;                      // header + footer
  const lines = [];

  // Header
  const dot = state.status === 'connected' ? `${C.green}●` : `${C.yellow}●`;
  const title = ` ${dot}${C.reset}${C.bold} WhatsApp${C.reset}${C.grey} · ${state.chats.length} chats`;
  const right = state.open ? clip(state.open.name, Math.max(0, cols - width(title) - 3)) : '';
  lines.push(pad(title + (right ? `${C.grey} · ${C.reset}${C.cyan}${right}` : ''), cols + 60) + C.reset);

  // Chat list rows
  if (state.sel < state.top) state.top = state.sel;
  if (state.sel >= state.top + bodyRows) state.top = state.sel - bodyRows + 1;
  const listRows = [];
  for (let i = 0; i < bodyRows; i++) {
    const c = state.filtered[state.top + i];
    if (!c) {
      // An empty pane after a search reads as a broken screen — say so once.
      const empty = !state.filtered.length && state.query && i === 1;
      listRows.push(empty ? pad(`${C.grey} no chat matches${C.reset}`, lw + 9) : ' '.repeat(lw));
      continue;
    }
    const on = state.top + i === state.sel;
    const ts = stamp(c.lastTs);
    const nameW = lw - width(ts) - 3;
    const name = clip((c.isGroup ? '👥 ' : '') + (c.name || c.phone), nameW);
    // Lay the row out in plain text first — padding has to be measured before
    // any colour codes go in, or the two panes stop lining up.
    const plain = ` ${pad(name, nameW)} ${ts} `;
    listRows.push(on
      ? `${C.invert}${pad(plain, lw)}${C.reset}`
      : ` ${pad(name, nameW)} ${C.grey}${ts}${C.reset} `);
  }

  // Message pane
  const paneW = rw - 2;
  const flow = [];
  let lastDay = '';
  for (const m of state.msgs) {
    const d = new Date(m.ts * 1000).toLocaleDateString('en-GB', { timeZone: TZ });
    if (d !== lastDay) {
      lastDay = d;
      flow.push(`${C.grey}  ── ${d} ──${C.reset}`);
    }
    const who = m.fromMe ? 'me' : (m.name || m.sender?.split('@')[0] || '');
    const head = `${C.grey}${time(m.ts)}${C.reset} ${m.fromMe ? C.green : C.cyan}${clip(who, 18)}${C.reset}`;
    const body = wrap(m.text || '', paneW - 2);
    flow.push(head);
    for (const b of body) flow.push('  ' + b);
  }
  // Conversations read bottom-up: the newest line sits on the last row, and a
  // short chat leaves the blank space above it rather than below.
  const maxScroll = Math.max(0, flow.length - bodyRows);
  const off = Math.max(0, maxScroll - state.msgScroll);
  const blanks = Math.max(0, bodyRows - flow.length);
  const msgRows = [];
  for (let i = 0; i < bodyRows; i++) {
    msgRows.push(i < blanks ? '' : flow[off + i - blanks] ?? '');
  }

  for (let i = 0; i < bodyRows; i++) {
    const sep = state.focus === 'messages' ? `${C.blue}│${C.reset}` : `${C.grey}│${C.reset}`;
    lines.push(listRows[i] + sep + ' ' + clip(msgRows[i], paneW));
  }

  // Footer
  let footer;
  if (state.focus === 'search') footer = `${C.yellow} /${state.query}${C.reset}${C.grey}  (Enter accept · Esc clear)`;
  else if (state.focus === 'compose') footer = `${C.green} > ${state.draft}${C.reset}${C.grey}  (Enter send · Esc cancel)`;
  else if (state.err) footer = `${C.yellow} ⚠ ${state.err}${C.reset}`;
  else if (state.flash) footer = `${C.green} ${state.flash}${C.reset}`;
  else footer = `${C.grey} ↑↓/jk move · Enter open · Tab pane · / search · i reply · r refresh · q quit`;
  lines.push(clip(footer, cols) + C.reset);

  esc('H');
  out.write(lines.map((l) => l + '\x1b[K').join('\n'));
  esc('J');
}

// ── Input ───────────────────────────────────────────────

function move(delta) {
  if (state.focus === 'messages') {
    state.msgScroll = Math.max(0, state.msgScroll - delta);
    return;
  }
  state.sel = Math.min(Math.max(0, state.sel + delta), Math.max(0, state.filtered.length - 1));
}

async function onKey(key) {
  const f = state.focus;

  if (f === 'search') {
    if (key === '\r' || key === '\n') { state.focus = 'chats'; }
    else if (key === '\x1b') { state.query = ''; applyFilter(); state.focus = 'chats'; }
    else if (key === '\x7f') { state.query = state.query.slice(0, -1); applyFilter(); }
    else if (key >= ' ') { state.query += key; applyFilter(); }
    return;
  }

  if (f === 'compose') {
    if (key === '\r' || key === '\n') {
      const text = state.draft.trim();
      state.draft = ''; state.focus = 'messages';
      if (text && state.open) {
        try {
          await api('/send', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jid: state.open.jid, message: text }),
          });
          state.flash = '✓ sent';
          setTimeout(() => { state.flash = ''; }, 2000).unref?.();
          await openChat(state.open);
        } catch (e) { state.err = e.message; }
      }
    } else if (key === '\x1b') { state.draft = ''; state.focus = 'messages'; }
    else if (key === '\x7f') state.draft = state.draft.slice(0, -1);
    else if (key >= ' ') state.draft += key;
    return;
  }

  switch (key) {
    case 'q': case '\x03': return quit();
    case 'j': case '\x1b[B': move(1); break;
    case 'k': case '\x1b[A': move(-1); break;
    case '\x1b[6~': move(10); break;
    case '\x1b[5~': move(-10); break;
    case 'g': state.focus === 'messages' ? (state.msgScroll = 1e9) : (state.sel = 0); break;
    case 'G': state.focus === 'messages' ? (state.msgScroll = 0) : (state.sel = state.filtered.length - 1); break;
    case '\t': state.focus = state.focus === 'chats' ? 'messages' : 'chats'; break;
    case '\x1b[D': case 'h': state.focus = 'chats'; break;
    case '\x1b[C': case 'l': if (state.open) state.focus = 'messages'; break;
    case '\r': case '\n':
      await openChat(state.filtered[state.sel]);
      state.focus = 'messages';
      break;
    case '/': state.focus = 'search'; state.query = ''; applyFilter(); break;
    case 'i': if (state.open) { state.focus = 'compose'; state.draft = ''; } break;
    case 'r': await loadChats(); if (state.open) await openChat(state.open); break;
    case '\x1b': state.query = ''; applyFilter(); state.focus = 'chats'; break;
  }
}

function quit() {
  out.write(SHOW + ALT_OFF);
  process.stdin.setRawMode?.(false);
  process.exit(0);
}

// ── Boot ────────────────────────────────────────────────

try {
  await api('/status');
} catch {
  console.error(`❌ Bridge not reachable at ${URL_BASE} — run: wa start`);
  process.exit(1);
}

out.write(ALT_ON + HIDE);
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.setEncoding('utf8');
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
out.on('resize', () => { state.rows = out.rows; state.cols = out.columns; render(); });

process.stdin.on('data', async (chunk) => {
  // A pasted burst arrives as one chunk; escape sequences must stay intact.
  const keys = chunk.startsWith('\x1b') ? [chunk] : [...chunk];
  for (const k of keys) await onKey(k);
  render();
});

await loadChats();
await loadStatus();
if (state.filtered.length) await openChat(state.filtered[0]);
render();

setInterval(async () => {
  await loadStatus();
  await loadChats();
  if (state.open && state.focus !== 'compose') await openChat(state.open);
  render();
}, 5000).unref?.();
