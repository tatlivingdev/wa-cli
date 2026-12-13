# wa — 給人和 AI 用的 WhatsApp 命令列工具

[English](README.md) | [简体中文](README.zh-CN.md)

在終端機直接發 WhatsApp 訊息。一條指令，不用開瀏覽器。

```
$ wa send 85298765432 "部署完成，全部測試通過"
✅ Sent to +85298765432
```

## 為什麼要做這個

AI 程式助手（Claude Code、Codex 等）可以執行終端指令，但沒辦法開瀏覽器或操作手機。如果你的工作流程在終端裡，想發個 WhatsApp 就得切出去。

**wa** 解決這個問題。它把 WhatsApp Web 包裝成一條 `wa send` 指令。手機掃一次 QR code，之後就能一直用——不管是你自己、腳本、還是 AI 工具。

## 特色

- **掃碼一次** — session 持久化，重開不用重新登入
- **自動啟動** — 第一次用的時候背景服務自動拉起來
- **AI 友善** — `WA_JSON=1` 輸出機器可讀的 JSON
- **零設定** — 裝好就能用，不用填任何設定
- **僅本機** — 服務只監聽 `127.0.0.1`，不會暴露到網路
- **跨平台** — macOS 和 Linux，有 Node.js 就能跑

## 快速開始

```bash
git clone https://github.com/tatlivingdev/wa-cli.git
cd wa-cli
./install.sh        # 安裝相依套件 + 把 wa 加到 PATH

wa qr               # 直接喺 terminal 顯示 QR code，用手機 WhatsApp 掃
wa send 85298765432 "來自終端的問候！"
```

**環境需求：** Node.js >= 22.13、curl（macOS/Linux 內建）、一台裝了 WhatsApp 的手機。

## 使用方法

### 發訊息

```bash
wa send <電話號碼> <訊息內容>
```

電話號碼要帶國碼，不加 `+`：

```bash
wa send 85298765432 "OK，我嚟緊"              # 香港
wa send 886912345678 "下午三點開會"            # 台灣
wa send 8613800138000 "下午三点开会"           # 中國大陸
wa send 14155551234 "See you at 5"            # 美國
```

### 發多行訊息

透過 stdin 輸入多行內容或特殊字元：

```bash
wa send-stdin 85298765432 <<'EOF'
週報摘要：

1. 後端遷移 — 完成
2. API 文件 — 審閱中
3. 手機版 — 週一出版

有問題隨時搵我。
EOF
```

### 發送檔案

```bash
wa send-file 85298765432 ./report.pdf "每週報告"
wa media "陳大文" 5 ~/Desktop     # 儲存該對話最新 5 個相片／影片／檔案
```

相片和影片會直接在對話中顯示，其他以文件形式送出。WhatsApp 會把 txt、csv、html、zip 等
變成對方打不開的 `.bin`，因此預設拒絕發送；請轉成 PDF，或設 `WA_ANY_FILE=1` 強制發送。

### 搜尋聯絡人

```bash
wa search "陳大文"
# Found 1 contact(s):
#   陳大文  |  +85298765432  |  85298765432@s.whatsapp.net
```

### 所有指令

| 指令 | 說明 |
|---|---|
| `wa send <電話> <訊息>` | 發送文字訊息 |
| `wa send-stdin <電話>` | 從 stdin 讀取訊息發送（支援多行） |
| `wa send-file <姓名\|電話> <檔案> [說明]` | 發送相片、影片、音訊、PDF 或 Office 檔案 |
| `wa media <姓名\|電話> [數量] [目錄]` | 儲存對話中最新的媒體檔案 |
| `wa chats [數量]` | 最近的對話列表（最新排前）|
| `wa read <姓名\|電話> [數量]` | 讀取單一對話 |
| `wa recent [數量]` | 所有對話中最新的訊息 |
| `wa grep <文字> [數量]` | 搜尋所有已儲存訊息的內容 |
| `wa accounts` | 列出所有 WhatsApp 帳號與連接埠 |
| `wa agent [<帳號>]` | 查看或設定 AI agent 專用的發送帳號 |
| `wa history <姓名\|電話> [數量]` | 向 WhatsApp 索取更舊的訊息 |
| `wa tui` | 全螢幕閱讀介面：對話列表 → 對話內容（可透過 SSH 遠端使用）|
| `wa import <備份>` | 匯入手機備份（`msgstore.db`、`ChatStorage.sqlite`、匯出的 `.txt`）|
| `wa names [user@host] --apply` | 用 macOS 通訊錄替對話補上名字（本機或透過 SSH 讀另一台 Mac）|
| `wa search <姓名>` | 依姓名或號碼搜尋聯絡人 |
| `wa contacts` | 列出所有快取的聯絡人 |
| `wa status` | 查看連線狀態 |
| `wa start` | 手動啟動背景服務 |
| `wa stop` | 停止背景服務 |
| `wa logout` | 解除本機連結並清除 session |
| `wa qr` | 喺 terminal 即時顯示登入 QR code（`--once`、`--big`、`--image`）|
| `wa help` | 顯示說明 |

## 配合 AI 工具使用

### Claude Code

Claude Code 可以直接透過 Bash 工具呼叫 `wa`：

```
使用者：「幫我 WhatsApp 陳大文，同佢講部署完成」

Claude: $ wa search "陳大文"
        → 陳大文  |  +85298765432

        $ wa send 85298765432 "部署完成，全部測試通過 ✅"
        → ✅ Sent to +85298765432
```

### Codex / 其他 CLI AI

任何能執行 Shell 指令的 AI 都可以用。JSON 模式方便程式解析：

```bash
WA_JSON=1 wa status
# {"status":"connected","hasQr":false,"qrImagePath":null,"contactsCount":142}

WA_JSON=1 wa search "陳大文"
# {"results":[{"id":"85298765432@s.whatsapp.net","name":"陳大文","phone":"85298765432"}],"count":1}
```

### HTTP API

本機 HTTP 介面，可以直接用 curl 或任何 HTTP client 呼叫：

```bash
# 發訊息
curl -X POST http://127.0.0.1:8738/send \
  -H 'Content-Type: application/json' \
  -d '{"phone":"85298765432","message":"你好！"}'

# 搜尋聯絡人
curl 'http://127.0.0.1:8738/contacts/search?q=陳大文'

# 查看狀態
curl http://127.0.0.1:8738/status
```

| 端點 | 方法 | 說明 |
|---|---|---|
| `/status` | GET | 連線狀態 |
| `/qr` | GET | QR code 圖片（PNG）；`?format=text` 出 terminal QR、`?format=raw` 出原始字串 |
| `/send` | POST | 發送訊息 — body: `{ phone, message }` |
| `/contacts/search?q=` | GET | 搜尋聯絡人 |
| `/contacts` | GET | 列出所有聯絡人 |
| `/chats` | GET | 最近對話 — `?limit=` `?q=` |
| `/messages` | GET | 讀取訊息 — `?jid=`\|`?phone=`\|`?q=` `&limit=` `&before=` |
| `/search` | GET | 搜尋所有訊息 — `?q=` |
| `/history` | POST | 索取更舊的訊息 — body: `{ jid\|phone\|q, count }` |
| `/send-file` | POST | 發送檔案 — body: `{ phone\|jid\|q, dataBase64, fileName, mimetype, caption }`；`ptt: true` 為語音訊息 |
| `/delete` | POST | 為所有人刪除自己的訊息 — body: `{ jid, id }` |
| `/receipt?id=` | GET | 已發送訊息的送達狀態 |
| `/lookup?phone=` | GET | 查詢號碼是否有 WhatsApp |
| `/group?jid=` | GET | 群組名稱及成員 |
| `/media/list` | GET | 對話中的媒體列表 |
| `/media` | GET | 下載訊息的媒體檔案 — `?jid=&id=`，`&thumb=1` 只取預覽圖 |

## 設定項

開箱即用，以下環境變數可按需調整：

| 變數 | 預設值 | 說明 |
|---|---|---|
| `WA_PORT` | `8738` | 服務連接埠 |
| `WA_HOST` | `127.0.0.1` | 綁定位址 |
| `WA_JSON` | `0` | 設為 `1` 啟用 JSON 輸出 |
| `WA_DATA_DIR` | 安裝目錄 | 認證資訊和快取的儲存位置 |
| `WA_LOG_LEVEL` | `silent` | 日誌等級（`debug`、`info`、`warn`、`error`） |
| `WA_CLIENT_NAME` | `wa-cli` | 已連結裝置中顯示的名稱 |
| `WA_MEDIA_DIR` | `media/` | 下載媒體的快取目錄 |
| `WA_MAX_MEDIA_BYTES` | `104857600` | 超過此大小的檔案不下載 |
| `WA_TZ` | system | 顯示時間用的時區，例如 `Asia/Hong_Kong` |
| `WA_ANY_FILE` | `0` | 設 `1` 允許發送會變成 `.bin` 的檔案類型 |
| `WA_ALLOW_REMOTE` | `0` | 設 `1` 接受瀏覽器及其他主機的請求（API 沒有認證，請自行加上保護） |

## 運作原理

```
┌──────────┐      ┌───────────────┐      ┌────────────────────┐
│  wa CLI  │─────▶│  HTTP 服務    │─────▶│  Baileys           │
│  (bash)  │ HTTP │  :8738        │  WS  │  (WhatsApp Web)    │
└──────────┘      └───────────────┘      └────────────────────┘
                                                  │
                                                  ▼
                                          ┌──────────────┐
                                          │  WhatsApp    │
                                          │  (你的手機)   │
                                          └──────────────┘
```

1. **`server.js`** 透過 [Baileys](https://github.com/WhiskeySockets/Baileys) 連接 WhatsApp Web——純 WebSocket 實作，不需要無頭瀏覽器
2. 首次執行會產生 QR code，用手機 WhatsApp 掃描登入
3. 登入憑證儲存在 `auth_info/` 目錄，下次自動沿用
4. **`wa`** CLI 腳本透過本機 HTTP 與服務溝通

## 開機自啟（macOS）

讓服務在重新開機後自動執行：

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

## 常見問題

| 問題 | 解決方法 |
|---|---|
| QR code 過期了 | 執行 `wa qr`，會自動產生新的 |
| 提示 "WhatsApp not connected" | 執行 `wa stop && wa start`，需要的話再 `wa qr` |
| 手機上登出了 | 執行 `wa logout`，再執行 `wa qr` 重新掃碼 |
| 連接埠被佔用 | 換一個：`WA_PORT=9999 wa start` |

## 安全說明

- 服務**僅監聽本機**，不對外暴露
- 登入憑證存在本機 `auth_info/` 目錄（已在 `.gitignore` 中）
- 不向任何第三方伺服器傳送資料——直連 WhatsApp
- 永遠不要把 `auth_info/` 提交到版本控制

## 免責聲明

本專案為非官方工具，與 WhatsApp 或 Meta 無關。它透過 Baileys 使用 WhatsApp Web 協定，可能不符合 WhatsApp 的服務條款；大量或未經同意的訊息可能令號碼被封。風險自負。

## 開源授權

[MIT](LICENSE)
