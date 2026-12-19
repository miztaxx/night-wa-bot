# 🦉 Night WA Bot

**Night WA Bot By MIZTA** | 🌐 [mizty.bot](https://mizty.bot)

A multi-session WhatsApp bot manager built on [Baileys](https://github.com/WhiskeySockets/Baileys). One process runs and supervises many paired WhatsApp numbers, each with its own settings, owners and contacts, and routes every incoming message to a drop-in plugin system.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-20.18%2B-339933?logo=node.js&logoColor=white)
![ES Modules](https://img.shields.io/badge/ESM-enabled-blue)

---

## 🎁 Want a Free Bot? (No Hosting Needed)

Don't want to set up servers, databases and a `.env` file? You can get a **free bot** instantly from the official website:

👉 **[https://mizty.bot](https://mizty.bot)**

Visit the website for all the details on how to create and connect your own free bot.

---

## ✨ Features

- **Multi-session**: run many paired numbers in a single process, started in small batches to avoid mass-login detection.
- **Self-healing connections**: exponential-backoff reconnects (5 s up to 60 s), duplicate-socket protection and full socket teardown to prevent leaks.
- **Plugin system**: drop a `.js` file into `plugins/` and its commands are loaded automatically.
- **Group moderation**: per-group anti-link and anti-bot, applied only when the bot is an admin (owners, creators and group admins are exempt).
- **Per-user settings** stored in Cloudflare D1: bot mode, access type, prefix, auto status view/react, call rejection, auto-save contacts and more.
- **Access modes**: `public`, `private`, `group_only`, `private_only`.
- **Status tools**: auto-view and auto-react to WhatsApp statuses.
- **Pairing command**: request a pairing code through an external pairing server (rate-limited per user).
- **Session backup and restore**: sessions are restored on boot and backed up daily.
- **IPC task queue**: a parent process can send tasks such as broadcast, OTP delivery, settings updates, bot restart and newsletter follow/react.
- **Log noise filter**: hides harmless Baileys crypto/session noise while still printing real errors.
- **Graceful shutdown**: flushes pending data and closes every socket on `SIGINT` / `SIGTERM`.

---

## 📋 Requirements

- **Node.js 20.18 or newer** (Node 22 or 24 LTS recommended; Node 20 is end-of-life)
- A **Cloudflare D1** database
- A **Cloudflare R2** bucket (S3-compatible object storage)
- A WhatsApp account to link as a bot
- *(Optional)* a pairing server that speaks the WebSocket protocol described below

---

## 🚀 Installation

```bash
git clone https://github.com/<your-username>/<your-repo>.git
cd <your-repo>
npm install
```

Main dependencies:

```bash
npm install @whiskeysockets/baileys @hapi/boom pino fs-extra bcrypt ws
```

---

## ⚙️ Configuration

Configuration is split in two parts:

| File | Committed? | Purpose |
| --- | --- | --- |
| `config.js` | ✅ Yes | Public settings: bot name, version, owner identifiers |
| `.env` | ❌ **Never** | Secrets: D1 token, R2 keys, session secret |

### 1. Create your `.env`

```bash
cp .env.example .env
```

Then fill in real values:

| Variable | Required | Description |
| --- | --- | --- |
| `D1_ACCOUNT_ID` | ✅ | Cloudflare account ID |
| `D1_DATABASE_ID` | ✅ | D1 database ID |
| `D1_API_TOKEN` | ✅ | Cloudflare API token with D1 access |
| `R2_ENDPOINT` | ✅ | R2 S3 endpoint URL |
| `R2_ACCESS_KEY_ID` | ✅ | R2 access key |
| `R2_SECRET_ACCESS_KEY` | ✅ | R2 secret key |
| `R2_PUBLIC_DOMAIN` | ✅ | Public domain used for R2 files |
| `R2_BUCKET_NAME` | ❌ | Bucket name (default: `night-wabot`) |
| `SESSION_SECRET` | ✅ | Long random string for web sessions |
| `WEB_PORT` | ❌ | Web server port (default: `4453`) |
| `BOT_WS_PORT` | ❌ | Bot WebSocket port (default: `8081`) |

Generate a strong session secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

If a required variable is missing, the bot stops at startup and prints which ones are missing.

### 2. Edit `config.js`

Replace the placeholder values with your own:

```js
export default {
  botName: 'Your Bot Name',
  version: '2.0.0',
  ownerName: 'Your Name',

  credits: 'Night Wa Bot By MIZTA',
  website: 'https://mizty.bot',

  // Creators: full rights on every bot instance (digits only, with country code).
  ownerIds: ['947XXXXXXXX'],

  // Trusted owners for every bot instance.
  superOwners: {
    947XXXXXXXX: { reaction: '🇱🇰', alias: 'Main Owner' },
  },

  // Pairing server for the `.pair` command ('' disables it).
  pairServerUrl: 'wss://your-pair-server.example.com',

  // Shown in the first-time welcome message.
  dashboardUrl: 'https://mizty.bot',

  pairCodeNumber: '947XXXXXXXX',
  // ...secrets are read from .env (see above)
};
```

| Key | Description |
| --- | --- |
| `ownerIds` | Array of WhatsApp IDs (digits only) that get full **creator** rights |
| `superOwners` | Owners trusted by every bot instance |
| `pairServerUrl` | WebSocket URL of the pairing server. If empty, `.pair` is disabled |
| `dashboardUrl` | Dashboard URL shown in the first-time welcome message |

> 📱 Phone numbers in `ownerIds` / `superOwners` are visible to everyone if you publish the repository. Use a number you are comfortable sharing.
>
> 🎁 Prefer not to self-host? Get a free bot at [mizty.bot](https://mizty.bot).

---

## ▶️ Running

```bash
npm start
```

`npm start` loads your `.env` file automatically (if it exists). On hosting panels that set environment variables for you, no `.env` file is needed.

For production, use a process manager:

```bash
pm2 start npm --name night-wa-bot -- start
```

Optional: run `node --expose-gc --env-file-if-exists=.env index.js` to enable the periodic manual garbage collection.

On first run, link your WhatsApp number through your pairing flow. The bot creates a `sessions/<number>/` folder and, on the first successful connection, sends the account credentials to the bot's own chat (the password is shown only once).

---

## 🗂️ Project Structure

```
.
├── index.js                  # Manager: sockets, routing, moderation, task queue
├── config.js                 # Public configuration + env validation
├── .env.example              # Template for secrets (copy to .env)
├── lib/
│   ├── config_manager.js
│   ├── d1_handler.js         # Cloudflare D1 storage (getObject / putObject)
│   ├── button_handler.js     # Button messages and numbered replies
│   ├── startup_handler.js    # Welcome and status panel messages
│   ├── newsletter_handler.js # Newsletter (channel) support for Baileys
│   ├── backup_handler.js     # Session backup / restore
│   └── download_manager.js   # Download scheduling
├── plugins/                  # Drop-in command plugins
└── sessions/                 # Linked sessions (never commit)
```

---

## 💬 Built-in Commands

| Command | Who | Description |
| --- | --- | --- |
| `.pair [number]` | Anyone (private chat only) | Request a pairing code. Limited to one request per minute per user. |
| `.ban @user` | Creators | Ban a number and delete its session. |
| `.imcreator` | Creators | Shows the bot's current prefix. |

All other commands come from plugins. The prefix is configurable per bot (default `.`).

---

## 🔌 Writing a Plugin

Create a file in `plugins/`. Each plugin exports a default object:

```js
// plugins/ping.js
export default {
  commands: ['ping'],      // command names (without prefix)
  ownerOnly: false,        // optional: restrict to bot owners
  creatorOnly: false,      // optional: restrict to creators

  async execute(sock, msg, args, context) {
    await sock.sendMessage(
      msg.key.remoteJid,
      { text: 'Pong! 🏓' },
      { quoted: msg }
    );
  },
};
```

The `context` object provides:

| Field | Description |
| --- | --- |
| `commandName`, `senderNumber`, `botNumber` | Basic info about the call |
| `isOwner`, `isCreator` | Permission flags |
| `plugins` | Map of all loaded commands |
| `handlers.getSetting(key)` / `handlers.updateSetting(key, value)` | Read and write this bot's settings |
| `handlers.generateButton(...)` | Send a button message |
| `handlers.scheduleDownload(...)` | Queue a download |
| `manage.banUser`, `manage.resetAllBots`, `manage.updateAllUserSettingsInDB` | Admin helpers |

Plugins run in the background, so a slow command never blocks other messages.

---

## 🛠️ Per-Bot Settings

| Key | Values | Default |
| --- | --- | --- |
| `botType` | `public`, `private`, `group_only`, `private_only` | `public` |
| `botMode` | `online`, `offline` | `online` |
| `commandPrefix` | any string | `.` |
| `rejectCalls` | `on` / `off` | `on` |
| `autoStatusView` | `on` / `off` | `off` |
| `autoStatusReact` | `on` / `off` | `off` |
| `statusReactEmoji` | any emoji | `💚` |
| `autoSaveContacts` | `on` / `off` | `off` |
| `aiMode` | `on` / `off` | `off` |
| `botName`, `footer` | any string | see source |

---

## 🔗 Pairing Server Protocol

If you set `pairServerUrl`, your server must accept a WebSocket connection and handle:

```jsonc
// Request sent by the bot
{ "action": "pair", "number": "94XXXXXXXXX" }

// Response: success
{ "type": "pairing-code", "code": "ABCD-1234" }

// Response: any other message, shown to the user as-is
{ "type": "error", "message": "Something went wrong" }
```

The bot waits up to 30 seconds for a reply.

---

## 📡 IPC Tasks

When started through `child_process.fork()`, a parent process can control the manager with `process.send()`:

```js
child.send({ type: 'start:bot', data: { number: '94XXXXXXXXX' } });
child.send({ type: 'broadcast', data: { message: 'Maintenance in 5 minutes' } });
```

Supported types: `start:bot`, `send:otp`, `update:setting`, `update:profile`, `restart:bot`, `broadcast`, `newsletter:follow`, `newsletter:react`, `update:premium-list`.

---

## 📣 Channel Auto-Follow Notice

Every connected bot **automatically follows and reacts to the project's official WhatsApp channels** (the `NEWSLETTER_JIDS` list near the top of `index.js`). If you fork this project and do not want this behaviour, edit or empty that list.

---

## 🔒 Security Notes

- Secrets are read from environment variables and are never stored in the repository.
- Session folder names are validated (digits only) before any deletion.
- Passwords are generated with `crypto.randomBytes` and stored hashed with `bcrypt`.
- Keep `sessions/` private: it contains full WhatsApp login credentials.
- Pairing requests are rate-limited to reduce abuse.

---

## ⚠️ Disclaimer

This project is **not affiliated with, endorsed by, or connected to WhatsApp or Meta** in any way. It relies on an unofficial library, and automating WhatsApp accounts may violate WhatsApp's Terms of Service and can lead to account bans. **Use it at your own risk**, and do not use it for spam, harassment or any illegal activity. The authors accept no responsibility for misuse or for any account restrictions.

---

## 🤝 Contributing

Issues and pull requests are welcome.

1. Fork the repository
2. Create a feature branch: `git checkout -b feature/my-feature`
3. Commit your changes and push the branch
4. Open a pull request

---

## 📄 License

Released under the [MIT License](LICENSE). © 2025 MIZTA_X

---

<p align="center">Night WA Bot By MIZTA · <a href="https://mizty.bot">mizty.bot</a></p>
