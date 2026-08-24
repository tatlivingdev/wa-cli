# wa — WhatsApp CLI for Humans and AI Agents

Send WhatsApp messages from your terminal. One command. No browser.

Built for [Claude Code](https://claude.ai/claude-code), [Codex](https://openai.com/codex), and any CLI-based AI assistant — but works just as well for humans and shell scripts.

```
$ wa send 85298765432 "Meeting moved to 3pm tomorrow"
✅ Sent to +85298765432
```

## Why

AI coding agents (Claude Code, Codex, etc.) can run shell commands but can't open a browser. This tool gives them — and you — a simple CLI to send WhatsApp messages, search contacts, and check delivery status.

- **One-time QR scan** — scan once, session persists across restarts
- **Auto-start** — server launches automatically on first command
- **AI-friendly** — `WA_JSON=1` outputs machine-readable JSON
- **Zero config** — just `npm install` and scan

## Quick Start

```bash
git clone https://github.com/tatlivingdev/wa-cli.git
cd wa-cli
./install.sh    # installs deps + adds `wa` to PATH

wa qr           # opens QR code — scan with WhatsApp
wa send 85298765432 "Hello from the terminal!"
```

### Requirements

- **Node.js** >= 18
- **curl** (pre-installed on macOS/Linux)
- A phone with WhatsApp

## Usage

### Send a message

```bash
wa send <phone> <message>
```

Phone numbers use the country code without `+`:

```bash
wa send 85298765432 "See you at 5"    # Hong Kong
wa send 14155551234 "On my way"       # US
wa send 447700900000 "Cheers"         # UK
```

### Send multiline / special characters

```bash
echo "Line 1
Line 2
Line 3" | wa send-stdin 85298765432
```

Or with a heredoc:

```bash
wa send-stdin 85298765432 <<'EOF'
Hi! Here's the summary:

1. Project A — done
2. Project B — in progress

Let me know if you have questions.
EOF
```

### Search contacts

```bash
wa search "John"
# Found 2 contact(s):
#   John Smith  |  +85291234567  |  85291234567@s.whatsapp.net
#   Johnny Wu   |  +85298887777  |  85298887777@s.whatsapp.net
```

### Other commands

```bash
wa status       # connection status
wa contacts     # list all contacts
wa start        # start server manually
wa stop         # stop server
wa qr           # show QR code for login
wa help         # show help
```

## AI Agent Integration

### Claude Code

Claude Code can call `wa` directly via its Bash tool:

```
User: "Send John a WhatsApp saying the deploy is done"
Claude: wa search "John"          → finds +85291234567
        wa send 85291234567 "Deploy is done, all green ✅"
```

### Codex / Other AI Agents

Any agent that can execute shell commands can use `wa`:

```bash
# JSON output mode for programmatic parsing
WA_JSON=1 wa status
# {"status":"connected","hasQr":false,"qrImagePath":null,"contactsCount":142}

WA_JSON=1 wa search "Alice"
# {"results":[{"id":"852...@s.whatsapp.net","name":"Alice","phone":"852..."}],"count":1}
```

### HTTP API

The bridge also exposes a local HTTP API on port 8738:

```bash
# Send message
curl -X POST http://127.0.0.1:8738/send \
  -H 'Content-Type: application/json' \
  -d '{"phone":"85298765432","message":"Hello!"}'

# Search contacts
curl http://127.0.0.1:8738/contacts/search?q=john

# Check status
curl http://127.0.0.1:8738/status
```

| Endpoint | Method | Description |
|---|---|---|
| `/status` | GET | Connection status |
| `/qr` | GET | QR code image (PNG) |
| `/send` | POST | Send message `{phone, message}` |
| `/contacts/search?q=` | GET | Search contacts |
| `/contacts` | GET | List all contacts |

## Configuration

All settings are optional environment variables:

| Variable | Default | Description |
|---|---|---|
| `WA_PORT` | `8738` | HTTP server port |
| `WA_HOST` | `127.0.0.1` | Server bind address |
| `WA_JSON` | `0` | Set to `1` for JSON output in CLI |
| `WA_DATA_DIR` | (install dir) | Where to store auth & cache |
| `WA_LOG_LEVEL` | `silent` | Pino log level (`debug`, `info`, etc.) |

## How It Works

```
┌──────────┐     ┌──────────────┐     ┌──────────────────┐
│  wa CLI  │────▶│  HTTP Server │────▶│  Baileys (WS)    │
│  (bash)  │     │  :8738       │     │  WhatsApp Web    │
└──────────┘     └──────────────┘     └──────────────────┘
                                             │
                                             ▼
                                      ┌──────────────┐
                                      │  WhatsApp    │
                                      │  (your phone)│
                                      └──────────────┘
```

1. **`server.js`** connects to WhatsApp Web via [Baileys](https://github.com/WhiskeySockets/Baileys) (pure WebSocket, no browser needed)
2. On first run, a QR code is generated — scan it with your phone
3. Session credentials are saved to `auth_info/` and reused automatically
4. The **`wa`** bash script talks to the server over HTTP and handles auto-start

## Auto-Start (macOS)

To keep the server running across reboots:

```bash
# Create launchd plist
cat > ~/Library/LaunchAgents/com.wa-cli.plist << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.wa-cli</string>
    <key>ProgramArguments</key>
    <array>
        <string>$(which node)</string>
        <string>$(pwd)/server.js</string>
    </array>
    <key>WorkingDirectory</key>
    <string>$(pwd)</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
</dict>
</plist>
EOF

launchctl load ~/Library/LaunchAgents/com.wa-cli.plist
```

## Troubleshooting

**QR code expired?** — Run `wa qr` again. A new code is generated automatically.

**"WhatsApp not connected"** — Run `wa status`. If disconnected, try `wa stop && wa start`.

**Logged out on phone?** — Delete `auth_info/` and run `wa qr` to re-scan.

**Port conflict?** — Change it: `WA_PORT=9999 wa start`

## Security

- The server binds to `127.0.0.1` only — not accessible from the network
- Auth credentials are stored locally in `auth_info/`
- No data is sent to any third-party server (it's a direct WhatsApp Web connection)
- Add `auth_info/` to `.gitignore` (already done) — never commit your session

## License

MIT
