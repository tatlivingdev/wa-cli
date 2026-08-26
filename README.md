# wa — WhatsApp CLI for Humans and AI Agents

[简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md)

Send WhatsApp messages straight from your terminal. One command. No browser needed.

```
$ wa send 14155551234 "Deploy is live. All tests green."
✅ Sent to +14155551234
```

## The Problem

AI coding agents like [Claude Code](https://claude.ai/claude-code) and [Codex](https://openai.com/codex) can run shell commands — but they can't open a browser or tap a phone screen. If your workflow lives in the terminal, there's no easy way to fire off a WhatsApp message without leaving it.

**wa** fixes that. It's a tiny CLI that wraps WhatsApp Web into a single `wa send` command. Scan a QR code once, and it just works — for you, your scripts, and your AI tools.

## Features

- **One-time QR scan** — session persists across restarts, no re-auth needed
- **Auto-start** — the background server spins up on first use
- **AI-friendly** — `WA_JSON=1` outputs machine-readable JSON for programmatic use
- **Zero config** — install, scan, send. Nothing to configure
- **Localhost only** — server binds to `127.0.0.1`, never exposed to the network
- **Works everywhere** — macOS and Linux, anywhere Node.js runs

## Quick Start

```bash
git clone https://github.com/tatlivingdev/wa-cli.git
cd wa-cli
./install.sh        # installs deps + adds `wa` to your PATH

wa qr               # QR code right in your terminal — scan it with your phone
wa send 14155551234 "Hello from the terminal!"
```

**Requirements:** Node.js >= 18, curl (pre-installed on macOS/Linux), a phone with WhatsApp.

## Usage

### Sending messages

```bash
wa send <phone> <message>
```

Phone numbers use the full country code, no `+` prefix:

```bash
wa send 14155551234 "See you at 5"          # US
wa send 447700900000 "Cheers"               # UK
wa send 85298765432 "OK, on my way"         # Hong Kong
wa send 8613800138000 "Meeting at 3pm"      # China
```

### Multiline messages

Pipe from stdin for multiline content or special characters:

```bash
wa send-stdin 14155551234 <<'EOF'
Hi! Here's the weekly update:

1. Backend migration — done
2. API docs — in review
3. Mobile build — shipping Monday

Let me know if you have questions.
EOF
```

### Searching contacts

```bash
wa search "Alice"
# Found 1 contact(s):
#   Alice Chen  |  +85291234567  |  85291234567@s.whatsapp.net
```

### All commands

| Command | Description |
|---|---|
| `wa send <phone> <msg>` | Send a text message |
| `wa send-stdin <phone>` | Send a message from stdin |
| `wa chats [count]` | Recent conversations, newest first |
| `wa read <name\|phone> [n]` | Read one conversation |
| `wa recent [count]` | Latest messages across every chat |
| `wa grep <text> [n]` | Search the text of every stored message |
| `wa history <name\|phone> [n]` | Ask WhatsApp for older messages |
| `wa tui` | Full-screen reader — chat list, then conversation (works over SSH) |
| `wa import <backup>` | Import a phone backup (`msgstore.db`, `ChatStorage.sqlite`, exported `.txt`) |
| `wa names [user@host] --apply` | Name chats from macOS Contacts — this Mac, or another over SSH |
| `wa accounts` | List WhatsApp accounts and their ports |
| `wa agent [<account>]` | Show or set the account agents send from |
| `wa search <name>` | Search contacts by name or number |
| `wa contacts` | List all cached contacts |
| `wa status` | Show connection status |
| `wa start` | Start the background server |
| `wa stop` | Stop the background server |
| `wa logout` | Unlink this device and clear the session |
| `wa qr` | Live QR code in the terminal (`--once`, `--big`, `--image`) |
| `wa help` | Print usage help |


## Multiple numbers

A second WhatsApp number is just a second bridge — its own session, its own
database, its own port:

```bash
wa -a work qr             # link it
wa -a work chats          # read it
wa -a work send 852… "…"  # send from it
wa accounts               # list every account and its port
```

The unnamed account keeps living in the install directory, so nothing has to
move. Named accounts get `~/.wa/<name>`. Inside `wa tui`, press `a` to switch
between them without restarting.

### The agent account

Nominate one number as the one an AI agent sends from:

```bash
wa agent work
```

From then on `wa send` with no `-a` goes out from that number, and it says so.
Sending as any other number means naming it: `wa -a default send …`. A personal
number is then never used to message anyone unless it was asked for by name.

## Using with AI Agents

### Claude Code

Claude Code can call `wa` directly via its Bash tool:

```
User:   "Send Alice a WhatsApp saying the deploy is done"

Claude: $ wa search "Alice"
        → Alice Chen  |  +85291234567

        $ wa send 85291234567 "Deploy is done, all tests passing ✅"
        → ✅ Sent to +85291234567
```

### Codex / Other CLI Agents

Any agent that can execute shell commands works with `wa`. Use JSON mode for structured output:

```bash
WA_JSON=1 wa status
# {"status":"connected","hasQr":false,"qrImagePath":null,"contactsCount":142}

WA_JSON=1 wa search "Alice"
# {"results":[{"id":"85291234567@s.whatsapp.net","name":"Alice Chen","phone":"85291234567"}],"count":1}
```

### HTTP API

The bridge also exposes a local HTTP API for direct integration:

```bash
# Send a message
curl -X POST http://127.0.0.1:8738/send \
  -H 'Content-Type: application/json' \
  -d '{"phone":"14155551234","message":"Hello from curl!"}'

# Search contacts
curl 'http://127.0.0.1:8738/contacts/search?q=alice'

# Check connection
curl http://127.0.0.1:8738/status
```

| Endpoint | Method | Description |
|---|---|---|
| `/status` | GET | Connection status |
| `/qr` | GET | QR code as PNG — `?format=text` for a terminal QR, `?format=raw` for the payload |
| `/send` | POST | Send a message — body: `{ phone, message }` |
| `/contacts/search?q=` | GET | Search contacts by name |
| `/contacts` | GET | List all cached contacts |
| `/chats` | GET | Recent conversations — `?limit=` `?q=` |
| `/messages` | GET | Messages — `?jid=`\|`?phone=`\|`?q=` `&limit=` |
| `/history` | POST | Pull older messages — body: `{ jid\|phone\|q, count }` |
| `/search` | GET | Search every message — `?q=` `&limit=` `&jid=` |
| `/version` | GET | Cheap change counter for polling clients |
| `/resync` | POST | Re-sync contacts and group names |

## Configuration

Everything works out of the box. These environment variables are available if you need them:

| Variable | Default | Description |
|---|---|---|
| `WA_PORT` | `8738` | Server port |
| `WA_HOST` | `127.0.0.1` | Bind address |
| `WA_JSON` | `0` | Set `1` for JSON output in CLI |
| `WA_DATA_DIR` | install dir | Storage location for auth & contacts cache |
| `WA_LOG_LEVEL` | `silent` | Log verbosity (`debug`, `info`, `warn`, `error`) |
| `WA_CLIENT_NAME` | `wa-cli` | Device name shown in Linked Devices |
| `WA_TUI_POLL` | `2000` | `wa tui` refresh interval, ms |

## Architecture

```
┌──────────┐      ┌───────────────┐      ┌────────────────────┐
│  wa CLI  │─────▶│  HTTP Server  │─────▶│  Baileys           │
│  (bash)  │ HTTP │  :8738        │  WS  │  (WhatsApp Web)    │
└──────────┘      └───────────────┘      └────────────────────┘
                                                  │
                                                  ▼
                                          ┌──────────────┐
                                          │  WhatsApp    │
                                          │  (your phone)│
                                          └──────────────┘
```

1. **`server.js`** connects to WhatsApp Web via [Baileys](https://github.com/WhiskeySockets/Baileys) — a pure WebSocket implementation, no headless browser required
2. On first run, a QR code is generated — scan it with WhatsApp on your phone
3. Session credentials persist in `auth_info/` and are reused automatically
4. The **`wa`** CLI script communicates with the server over localhost HTTP

## Auto-Start on Boot (macOS)

To keep the server running across reboots:

```bash
cat > ~/Library/LaunchAgents/com.wa-cli.plist << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>com.wa-cli</string>
    <key>ProgramArguments</key>
    <array>
        <string>$(which node)</string>
        <string>$(pwd)/server.js</string>
    </array>
    <key>WorkingDirectory</key><string>$(pwd)</string>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
</dict>
</plist>
EOF

launchctl load ~/Library/LaunchAgents/com.wa-cli.plist
```

## Troubleshooting

| Problem | Solution |
|---|---|
| QR code expired | Run `wa qr` — a new code is generated automatically |
| "WhatsApp not connected" | Run `wa stop && wa start`, then `wa qr` if needed |
| Logged out on phone | Delete `auth_info/` directory, then `wa qr` to re-scan |
| Port already in use | Use a different port: `WA_PORT=9999 wa start` |

## Security

- Server binds to **localhost only** — never exposed to the network
- Credentials are stored locally in `auth_info/` (git-ignored by default)
- No data is sent to any third-party server — it's a direct connection to WhatsApp
- Never commit `auth_info/` to version control

## License

[MIT](LICENSE)
