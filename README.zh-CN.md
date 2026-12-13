# wa — 给人和 AI 用的 WhatsApp 命令行工具

[English](README.md) | [繁體中文](README.zh-TW.md)

在终端直接发 WhatsApp 消息。一条命令，不需要打开浏览器。

```
$ wa send 8613800138000 "部署完成，所有测试通过"
✅ Sent to +8613800138000
```

## 为什么做这个

AI 编程助手（Claude Code、Codex 等）能执行终端命令，但没办法打开浏览器或操作手机。如果你的工作流在终端里，想发条 WhatsApp 就得切出去。

**wa** 解决这个问题。它把 WhatsApp Web 封装成一条 `wa send` 命令。手机扫一次二维码，之后就能一直用——不管是你自己、脚本、还是 AI 工具。

## 特性

- **一次扫码** — 会话持久化，重启不需要重新登录
- **自动启动** — 第一次用的时候后台服务自动拉起
- **AI 友好** — `WA_JSON=1` 输出机器可读的 JSON
- **零配置** — 装好就能用，不需要填任何配置
- **仅本地** — 服务只监听 `127.0.0.1`，不暴露到网络
- **跨平台** — macOS 和 Linux，有 Node.js 就能跑

## 快速开始

```bash
git clone https://github.com/tatlivingdev/wa-cli.git
cd wa-cli
./install.sh        # 安装依赖 + 把 wa 加到 PATH

wa qr               # 直接在终端显示二维码，用手机 WhatsApp 扫
wa send 8613800138000 "来自终端的问候！"
```

**环境要求：** Node.js >= 22.13、curl（macOS/Linux 自带）、一台装了 WhatsApp 的手机。

## 使用方法

### 发消息

```bash
wa send <手机号> <消息内容>
```

手机号需要带国家区号，不加 `+`：

```bash
wa send 8613800138000 "下午三点开会"        # 中国大陆
wa send 85298765432 "OK，我来了"            # 香港
wa send 14155551234 "See you at 5"          # 美国
wa send 447700900000 "Cheers"               # 英国
```

### 发多行消息

通过 stdin 输入多行内容或特殊字符：

```bash
wa send-stdin 8613800138000 <<'EOF'
周报汇总：

1. 后端迁移 — 完成
2. API 文档 — 审核中
3. 移动端 — 周一发版

有问题随时找我。
EOF
```

### 发送文件

```bash
wa send-file 8613800138000 ./report.pdf "每周报告"
wa media "张三" 5 ~/Desktop     # 保存该对话最新 5 个图片／视频／文件
```

图片和视频会直接在对话中显示，其他以文档形式发送。WhatsApp 会把 txt、csv、html、zip 等
变成对方打不开的 `.bin`，因此默认拒绝发送；请转成 PDF，或设 `WA_ANY_FILE=1` 强制发送。

### 搜索联系人

```bash
wa search "张三"
# Found 1 contact(s):
#   张三  |  +8613800138000  |  8613800138000@s.whatsapp.net
```

### 所有命令

| 命令 | 说明 |
|---|---|
| `wa send <手机号> <消息>` | 发送文字消息 |
| `wa send-stdin <手机号>` | 从 stdin 读取消息发送（支持多行） |
| `wa send-file <姓名\|电话> <文件> [说明]` | 发送图片、视频、音频、PDF 或 Office 文件 |
| `wa media <姓名\|电话> [数量] [目录]` | 保存对话中最新的媒体文件 |
| `wa chats [数量]` | 最近的会话列表（最新排前）|
| `wa read <姓名\|手机号> [数量]` | 读取单个会话 |
| `wa recent [数量]` | 所有会话中最新的消息 |
| `wa grep <文字> [数量]` | 搜索所有已保存消息的内容 |
| `wa accounts` | 列出所有 WhatsApp 账号与端口 |
| `wa agent [<账号>]` | 查看或设置 AI agent 专用的发送账号 |
| `wa history <姓名\|手机号> [数量]` | 向 WhatsApp 索取更早的消息 |
| `wa tui` | 全屏阅读界面：会话列表 → 会话内容（可通过 SSH 远程使用）|
| `wa import <备份>` | 导入手机备份（`msgstore.db`、`ChatStorage.sqlite`、导出的 `.txt`）|
| `wa names [user@host] --apply` | 用 macOS 通讯录为会话补上名字（本机或通过 SSH 读另一台 Mac）|
| `wa search <姓名>` | 按姓名或号码搜索联系人 |
| `wa contacts` | 列出所有缓存的联系人 |
| `wa status` | 查看连接状态 |
| `wa start` | 手动启动后台服务 |
| `wa stop` | 停止后台服务 |
| `wa logout` | 解除本机连接并清除 session |
| `wa qr` | 在终端实时显示登录二维码（`--once`、`--big`、`--image`）|
| `wa help` | 显示帮助信息 |

## 配合 AI 工具使用

### Claude Code

Claude Code 可以直接通过 Bash 工具调用 `wa`：

```
用户："帮我发 WhatsApp 给张三，跟他说部署完成了"

Claude: $ wa search "张三"
        → 张三  |  +8613800138000

        $ wa send 8613800138000 "部署完成，所有测试通过 ✅"
        → ✅ Sent to +8613800138000
```

### Codex / 其他 CLI AI

任何能执行 Shell 命令的 AI 都可以用。JSON 模式方便程序解析：

```bash
WA_JSON=1 wa status
# {"status":"connected","hasQr":false,"qrImagePath":null,"contactsCount":142}

WA_JSON=1 wa search "张三"
# {"results":[{"id":"8613800138000@s.whatsapp.net","name":"张三","phone":"8613800138000"}],"count":1}
```

### HTTP API

本地 HTTP 接口，可以直接用 curl 或任何 HTTP 客户端调用：

```bash
# 发消息
curl -X POST http://127.0.0.1:8738/send \
  -H 'Content-Type: application/json' \
  -d '{"phone":"8613800138000","message":"你好！"}'

# 搜索联系人
curl 'http://127.0.0.1:8738/contacts/search?q=张三'

# 查看状态
curl http://127.0.0.1:8738/status
```

| 接口 | 方法 | 说明 |
|---|---|---|
| `/status` | GET | 连接状态 |
| `/qr` | GET | 二维码图片（PNG）；`?format=text` 输出终端二维码、`?format=raw` 输出原始字符串 |
| `/send` | POST | 发送消息 — body: `{ phone, message }` |
| `/contacts/search?q=` | GET | 搜索联系人 |
| `/contacts` | GET | 列出所有联系人 |
| `/chats` | GET | 最近对话 — `?limit=` `?q=` |
| `/messages` | GET | 读取消息 — `?jid=`\|`?phone=`\|`?q=` `&limit=` `&before=` |
| `/search` | GET | 搜索所有消息 — `?q=` |
| `/history` | POST | 获取更早的消息 — body: `{ jid\|phone\|q, count }` |
| `/send-file` | POST | 发送文件 — body: `{ phone\|jid\|q, dataBase64, fileName, mimetype, caption }`；`ptt: true` 为语音消息 |
| `/delete` | POST | 为所有人删除自己的消息 — body: `{ jid, id }` |
| `/receipt?id=` | GET | 已发送消息的送达状态 |
| `/lookup?phone=` | GET | 查询号码是否有 WhatsApp |
| `/group?jid=` | GET | 群组名称及成员 |
| `/media/list` | GET | 对话中的媒体列表 |
| `/media` | GET | 下载消息的媒体文件 — `?jid=&id=`，`&thumb=1` 只取预览图 |

## 配置项

开箱即用，以下环境变量可按需调整：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `WA_PORT` | `8738` | 服务端口 |
| `WA_HOST` | `127.0.0.1` | 绑定地址 |
| `WA_JSON` | `0` | 设为 `1` 启用 JSON 输出 |
| `WA_DATA_DIR` | 安装目录 | 认证信息和缓存的存储位置 |
| `WA_LOG_LEVEL` | `silent` | 日志级别（`debug`、`info`、`warn`、`error`） |
| `WA_CLIENT_NAME` | `wa-cli` | 已连接设备中显示的名称 |
| `WA_MEDIA_DIR` | `media/` | 下载媒体的缓存目录 |
| `WA_MAX_MEDIA_BYTES` | `104857600` | 超过此大小的文件不下载 |
| `WA_TZ` | system | 显示时间用的时区，例如 `Asia/Shanghai` |
| `WA_ANY_FILE` | `0` | 设 `1` 允许发送会变成 `.bin` 的文件类型 |
| `WA_ALLOW_REMOTE` | `0` | 设 `1` 接受浏览器及其他主机的请求（API 没有认证，请自行加上保护） |

## 工作原理

```
┌──────────┐      ┌───────────────┐      ┌────────────────────┐
│  wa CLI  │─────▶│  HTTP 服务    │─────▶│  Baileys           │
│  (bash)  │ HTTP │  :8738        │  WS  │  (WhatsApp Web)    │
└──────────┘      └───────────────┘      └────────────────────┘
                                                  │
                                                  ▼
                                          ┌──────────────┐
                                          │  WhatsApp    │
                                          │  (你的手机)   │
                                          └──────────────┘
```

1. **`server.js`** 通过 [Baileys](https://github.com/WhiskeySockets/Baileys) 连接 WhatsApp Web——纯 WebSocket 实现，不需要无头浏览器
2. 首次运行会生成二维码，用手机 WhatsApp 扫描登录
3. 登录凭证保存在 `auth_info/` 目录，下次自动复用
4. **`wa`** CLI 脚本通过本地 HTTP 与服务通信

## 开机自启（macOS）

让服务在重启后自动运行：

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

## 常见问题

| 问题 | 解决方法 |
|---|---|
| 二维码过期了 | 运行 `wa qr`，会自动生成新的 |
| 提示 "WhatsApp not connected" | 运行 `wa stop && wa start`，需要的话再 `wa qr` |
| 手机上退出了登录 | 执行 `wa logout`，再执行 `wa qr` 重新扫码 |
| 端口被占用 | 换一个端口：`WA_PORT=9999 wa start` |

## 安全说明

- 服务**仅监听本地**，不对外暴露
- 登录凭证存在本地 `auth_info/` 目录（已在 `.gitignore` 中）
- 不向任何第三方服务器发送数据——直连 WhatsApp
- 永远不要把 `auth_info/` 提交到版本控制

## 免责声明

本项目为非官方工具，与 WhatsApp 或 Meta 无关。它通过 Baileys 使用 WhatsApp Web 协议，可能不符合 WhatsApp 的服务条款；大量或未经同意的消息可能导致号码被封。风险自负。

## 开源协议

[MIT](LICENSE)
