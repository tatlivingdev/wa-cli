#!/usr/bin/env node
//
// contacts-sync.mjs — name WhatsApp chats from a Mac's address book.
//
//   node contacts-sync.mjs [user@host] [--apply] [--from <dump.tsv>]
//
// WhatsApp no longer pushes the phone's address book to linked devices, so most
// chats show a bare number. macOS Contacts has the same names; this reads them
// (locally, or over SSH from another Mac) and fills them in.
//
// Contacts is TCC-protected: reading the database over SSH is refused, but
// scripting Contacts.app is allowed, so that is the route used.

import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import * as store from './store.mjs';

const DIR = process.env.WA_DATA_DIR || dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const fromIdx = args.indexOf('--from');
// A saved dump lets the match run again without needing Contacts.app awake.
const fromFile = fromIdx >= 0 ? args[fromIdx + 1] : null;
const host = args.filter((a) => !a.startsWith('-') && a !== fromFile)[0];

const SCRIPT = `-- launch, not activate: Contacts must be running to be scripted,
-- but there is no reason to pull it in front of whatever the Mac is doing.
tell application "Contacts" to launch
delay 1
tell application "Contacts"
	set ns to name of every person
	set ps to value of phones of every person
end tell
set od to AppleScript's text item delimiters
set out to {}
repeat with i from 1 to count of ns
	set n to item i of ns
	if n is missing value then set n to ""
	set AppleScript's text item delimiters to "|"
	set pl to (item i of ps) as text
	set AppleScript's text item delimiters to od
	set end of out to (n as text) & tab & pl
end repeat
set AppleScript's text item delimiters to linefeed
set res to out as text
set AppleScript's text item delimiters to od
return res`;

function dumpAddressBook() {
  if (fromFile) return readFileSync(fromFile, 'utf8');
  const tmp = join(mkdtempSync(join(tmpdir(), 'wa-')), 'dump.scpt');
  writeFileSync(tmp, SCRIPT);
  if (!host) {
    return execFileSync('osascript', [tmp], { encoding: 'utf8', maxBuffer: 1 << 26 });
  }
  execFileSync('scp', ['-q', '-o', 'ConnectTimeout=10', tmp, `${host}:/tmp/wa-dump.scpt`]);
  return execFileSync('ssh', ['-o', 'ConnectTimeout=20', host, 'osascript /tmp/wa-dump.scpt'],
    { encoding: 'utf8', maxBuffer: 1 << 26 });
}

// One entry can hold several numbers written any which way; reduce each to
// digits and offer the forms it could actually be dialled as.
function variants(raw) {
  const plus = String(raw).trim().startsWith('+') || String(raw).includes('+');
  const d = String(raw).replace(/\D/g, '');
  const v = new Set();
  if (!d) return v;
  v.add(d);
  if (d.startsWith('00')) v.add(d.slice(2));
  if (!plus) {
    if (d.length === 8) v.add('852' + d);                                 // bare Hong Kong
    if (d.length === 11 && d.startsWith('0')) v.add('44' + d.slice(1));   // UK 07…
    if (d.length === 10 && d.startsWith('0')) v.add('852' + d.slice(1));
  }
  return v;
}

const raw = dumpAddressBook();
const rows = raw.split('\n').filter(Boolean);

const book = new Map();
let numbers = 0;
for (const line of rows) {
  const [name, phones = ''] = line.split('\t');
  if (!name?.trim()) continue;
  for (const p of phones.split('|')) {
    if (!p.trim()) continue;
    numbers++;
    for (const v of variants(p)) if (!book.has(v)) book.set(v, name.trim());
  }
}

store.open(DIR);
let named = 0, same = 0, miss = 0;
const samples = [];
const updates = [];

// Build a phone→name lookup from the address book, then match against
// both @s.whatsapp.net contacts AND @lid contacts (via their linked JID).
const allContacts = store.allContacts();
const phoneJidByLid = new Map();
for (const c of allContacts) {
  // If a @s.whatsapp.net contact has a linked @lid, record the mapping
  if (c.id.endsWith('@s.whatsapp.net') && c.lid) {
    phoneJidByLid.set(c.lid, c);
  }
}

for (const c of allContacts) {
  if (c.isGroup) continue;

  let phone = c.phone;
  // For @lid contacts, try to find the phone number via linked @s.whatsapp.net
  if (c.id.endsWith('@lid')) {
    const linked = phoneJidByLid.get(c.id);
    if (linked) {
      phone = linked.phone;
    } else if (c.lid && c.lid.endsWith('@s.whatsapp.net')) {
      // lid field on @lid points to @s.whatsapp.net
      phone = c.lid.replace('@s.whatsapp.net', '');
    } else {
      miss++;
      continue;
    }
  } else if (!c.id.endsWith('@s.whatsapp.net')) {
    continue;
  }

  const name = book.get(phone);
  if (!name) { miss++; continue; }
  if (c.name === name) { same++; continue; }
  if (samples.length < 8) samples.push(`  ${phone} → ${name}${c.id.endsWith('@lid') ? ' (@lid)' : ''}`);
  updates.push([c.id, name]);
  named++;
}

console.log(`📇 ${fromFile || host || 'this Mac'}: ${rows.length} people, ${numbers} numbers`);
console.log(`   ${named} newly named, ${same} already correct, ${miss} not in the address book`);
samples.forEach((s) => console.log(s));
if (apply) {
  store.transaction(() => {
    for (const [jid, name] of updates) store.upsertContact(jid, { name });
  });
  console.log('\n💾 Written to wa.db. Restart the bridge to pick it up: wa stop && wa start');
} else {
  console.log('\n🔍 Dry run — pass --apply to write.');
}
