/**
 * Night WA Bot - Multi-session WhatsApp bot manager
 * ---------------------------------------------------------------------------
 * Responsibilities of this file:
 *   1. Load global admin configuration (creators, banned numbers/chats, premium users)
 *   2. Load command plugins from ./plugins
 *   3. Start / supervise one Baileys socket per paired WhatsApp number
 *   4. Route incoming messages to plugins (with anti-link / anti-bot moderation)
 *   5. Process management tasks sent by a parent process (IPC), e.g. broadcast
 *
 * All deployment-specific values (owner IDs, server URLs, channel JIDs...) are
 * read from environment variables. See `.env.example`.
 */

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  jidNormalizedUser,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import fs from 'fs-extra';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath, pathToFileURL } from 'url';
import bcrypt from 'bcrypt';
import WebSocket from 'ws';

import './lib/config_manager.js';
import config from './config.js';
import { getObject, putObject, checkObjectExists } from './lib/d1_handler.js';
import { loadButtonDb, getButton, generateButton } from './lib/button_handler.js';
import { sendStartupMessages } from './lib/startup_handler.js';
import { makeNewsletterSocket } from './lib/newsletter_handler.js';
import { backupAllSessions, restoreSessions, deleteSessionBackup } from './lib/backup_handler.js';
import { initializeDownloadManager, scheduleDownload, registerDownloadHandler } from './lib/download_manager.js';

// ---------------------------------------------------------------------------
// Log noise filter
// ---------------------------------------------------------------------------
// Baileys prints a LOT of harmless session/crypto noise. We hide only those
// known messages; every other error is still printed normally.
const NOISY_ERRORS = [
  'Bad MAC',
  'Session error:SessionError',
  'Failed to decrypt message',
  'Closing open session',
  'Decrypted message with closed session',
  'Connection Closed',
  'Stream Errored',
  'rate-overlimit',
];
const originalConsoleError = console.error;
const originalConsoleLog = console.log;

console.error = (message, ...args) => {
  const text = String(message);
  if (NOISY_ERRORS.some((s) => text.includes(s))) return;
  originalConsoleError.call(console, message, ...args);
};
console.log = (message, ...args) => {
  if (String(message).includes('Closing session: SessionEntry')) return;
  originalConsoleLog.call(console, message, ...args);
};

// Optional manual garbage collection (only works when node runs with --expose-gc).
if (global.gc) {
  setInterval(() => {
    try { global.gc(); } catch { /* ignore */ }
  }, 5 * 60 * 1000).unref();
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
// Deployment-specific values (creator IDs, pairing server, dashboard URL) are
// read from config.js so a deployer only has to edit one file. See the
// "config.js reference" block near the bottom of this file for the shape
// config.js is expected to have.
const ENV = {
  // WhatsApp IDs (digits only) that get full "creator" rights.
  ownerIds: Array.isArray(config.ownerIds) ? config.ownerIds : [],
  // WebSocket server that generates pairing codes. Leave empty to disable `.pair`.
  pairServerUrl: config.pairServerUrl || '',
  // Public dashboard URL shown in the welcome message (optional).
  dashboardUrl: config.dashboardUrl || '',
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SESSIONS_DIR = path.join(__dirname, '..', 'sessions');
fs.ensureDirSync(SESSIONS_DIR);

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const BATCH_SIZE = 10;                       // bots started per batch on boot
const BATCH_DELAY = 2000;                    // ms between batches
const MAX_RESTARTS = 20;                     // reconnect attempts before giving up
const CACHE_TTL = 10 * 60 * 1000;            // group settings cache lifetime
const GROUP_META_TTL = 60 * 1000;            // group metadata cache lifetime
const PAIR_COOLDOWN = 60 * 1000;             // min time between `.pair` requests per user
const PAIR_TIMEOUT = 30 * 1000;              // max wait for the pairing server
const WA_VERSION_TTL = 60 * 60 * 1000;       // cache the WhatsApp web version for 1h

// NOTE: no `g` flag on purpose. A global regex keeps `lastIndex` between
// `.test()` calls and causes random false negatives.
const LINK_REGEX = /https?:\/\/[^\s/$.?#].[^\s]*/i;
// Message IDs of many bot libraries are 16 hex chars. This is only a heuristic.
const BOT_ID_REGEX = /^[A-F0-9]{16}$/;
const DIGIT_REGEX = /^\d+$/;
const PHONE_REGEX = /^\d{10,14}$/;

// Newsletter (channel) JIDs every bot auto-follows and auto-reacts to.
// Hardcoded here on purpose: this is part of this project's own branding/
// distribution channel, not something each deployer should have to configure.
const NEWSLETTER_JIDS = [
  '120363421505619009@newsletter',
  '120363402320157808@newsletter',
  '120363425050108310@newsletter',
  '120363403322481031@newsletter',
];

/**
 * Session folder names come from user input (e.g. `.ban @user`), and we call
 * `fs.remove()` on them. Only accept plain digits so a value like "" or "../x"
 * can never delete the whole sessions directory.
 */
const isValidSessionId = (value) => typeof value === 'string' && /^\d{5,20}$/.test(value);

// ---------------------------------------------------------------------------
// Small TTL cache (prevents the unbounded-Map memory leak of the old code)
// ---------------------------------------------------------------------------
class TTLCache {
  constructor(ttlMs, maxSize = 1000) {
    this.ttl = ttlMs;
    this.maxSize = maxSize;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expires) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key, value) {
    // Evict the oldest entry when full (Maps iterate in insertion order).
    if (!this.map.has(key) && this.map.size >= this.maxSize) {
      this.map.delete(this.map.keys().next().value);
    }
    this.map.set(key, { value, expires: Date.now() + this.ttl });
  }

  /** Remove every expired entry. */
  sweep() {
    const now = Date.now();
    for (const [key, entry] of this.map) {
      if (now > entry.expires) this.map.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------
/** phoneNumber -> { sock, state: { settings, owners, contacts } } */
const activeBots = new Map();
/** command name -> plugin object */
const plugins = new Map();

const adminConfig = {
  creators: {},
  bannedNumbers: [],
  premiumUsers: [],
  bannedChats: [],
};

let isManagerInitialized = false;
let shuttingDown = false;

const restartCounts = new Map();   // phoneNumber -> consecutive reconnect attempts
const pendingRestarts = new Map(); // phoneNumber -> reconnect timer
const startingBots = new Set();    // numbers currently inside startBotInstance()
const dirtyBots = new Set();       // numbers whose contacts need saving to the DB

const groupSettingsCache = new TTLCache(CACHE_TTL, 2000);
const groupMetaCache = new TTLCache(GROUP_META_TTL, 500);
const pairCooldowns = new TTLCache(PAIR_COOLDOWN, 5000);

// Periodically drop expired cache entries so memory stays flat.
setInterval(() => {
  groupSettingsCache.sweep();
  groupMetaCache.sweep();
  pairCooldowns.sweep();
}, 5 * 60 * 1000).unref();

const globalState = {
  taskQueue: [],
  isProcessingQueue: false,
  downloadQueue: [],
  isDownloadingLargeFile: false,
};

// ---------------------------------------------------------------------------
// Global safety nets
// ---------------------------------------------------------------------------
// A bot manager must not die because one socket misbehaved, so we log and keep
// running. Check your logs regularly: swallowed errors can hide real problems.
process.on('unhandledRejection', (reason) => {
  if (String(reason).includes('rate-overlimit')) return;
  console.error('[FATAL GUARD] Unhandled Rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[FATAL GUARD] Uncaught Exception:', err);
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Fully and safely dispose a Baileys socket (listeners + websocket). */
const teardownSocket = (sock) => {
  if (!sock) return;
  try { sock.ev.removeAllListeners(); } catch { /* ignore */ }
  try { sock.end(undefined); } catch { /* ignore */ }
  try { sock.ws?.close(); } catch { /* ignore */ }
};

/** Bare number of the bot's own account, or null if not connected yet. */
const getSelfJid = (sock) => (sock?.user?.id ? jidNormalizedUser(sock.user.id) : null);

/** Fire-and-forget message to the bot's own chat. Never throws. */
const notifySelf = (sock, text) => {
  const jid = getSelfJid(sock);
  if (jid) sock.sendMessage(jid, { text }).catch(() => {});
};

/** Cached WhatsApp Web version, so we don't hit the network for every bot start. */
let cachedWaVersion = null;
let cachedWaVersionAt = 0;
const getWaVersion = async () => {
  if (cachedWaVersion && Date.now() - cachedWaVersionAt < WA_VERSION_TTL) return cachedWaVersion;
  try {
    const { version } = await fetchLatestBaileysVersion();
    cachedWaVersion = version;
    cachedWaVersionAt = Date.now();
  } catch (e) {
    console.error('[VERSION] Could not fetch latest WA version, using fallback:', e?.message);
  }
  return cachedWaVersion || undefined; // undefined -> Baileys' built-in default
};

/** Group settings (antilink, antibot...) with caching. Failures are NOT cached. */
const getGroupSettingsCached = async (chatJid) => {
  const cached = groupSettingsCache.get(chatJid);
  if (cached) return cached;
  try {
    const settings = (await getObject(`group_settings/${chatJid}.json`)) || {};
    groupSettingsCache.set(chatJid, settings);
    return settings;
  } catch {
    return {};
  }
};

/** Group metadata with caching (avoids WhatsApp "rate-overlimit" on busy groups). */
const getGroupMetaCached = async (sock, chatJid) => {
  const cached = groupMetaCache.get(chatJid);
  if (cached) return cached;
  const meta = await sock.groupMetadata(chatJid).catch(() => null);
  if (meta) groupMetaCache.set(chatJid, meta);
  return meta;
};

// ---------------------------------------------------------------------------
// Admin configuration
// ---------------------------------------------------------------------------
const loadGlobalConfigs = async () => {
  try {
    const [creators, banned, premium, chats] = await Promise.all([
      getObject('admin/creators.json'),
      getObject('admin/banned_numbers.json'),
      getObject('admin/premium_users.json'),
      getObject('admin/banned_chats.json'),
    ]);

    adminConfig.creators = creators || {};
    adminConfig.bannedNumbers = banned || [];
    adminConfig.premiumUsers = premium || [];
    adminConfig.bannedChats = chats || [];

    // Creators defined in the environment are always trusted.
    for (const id of ENV.ownerIds) {
      adminConfig.creators[id] = { source: 'env', date: new Date().toISOString() };
    }

    console.log(`[MANAGER] Global configs loaded. Creators: ${Object.keys(adminConfig.creators).length}`);
  } catch (error) {
    console.error('[MANAGER_ERR] Failed to load global configs:', error);
  }
};

/** Persist one admin list. Awaited by callers so errors are actually caught. */
const saveGlobalConfig = async (key) => {
  try {
    if (key === 'bannedNumbers') await putObject('admin/banned_numbers.json', adminConfig.bannedNumbers);
    else if (key === 'bannedChats') await putObject('admin/banned_chats.json', adminConfig.bannedChats);
  } catch (e) {
    console.error(`[SAVE_ERR] ${key}`, e);
  }
};

/** Add a number to the ban list (no duplicates) and remove its session. */
const banNumber = async (number) => {
  if (!isValidSessionId(number)) return false;
  if (!adminConfig.bannedNumbers.includes(number)) adminConfig.bannedNumbers.push(number);
  await saveGlobalConfig('bannedNumbers');
  await deleteBotSession(number);
  return true;
};

// ---------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------
const loadPlugins = async () => {
  const pluginsDir = path.join(__dirname, 'plugins');
  await fs.ensureDir(pluginsDir);
  const pluginFiles = (await fs.readdir(pluginsDir)).filter((file) => file.endsWith('.js'));

  for (const file of pluginFiles) {
    try {
      // pathToFileURL makes dynamic import work on Windows as well as Linux.
      const pluginUrl = pathToFileURL(path.join(pluginsDir, file)).href;
      const pluginModule = await import(pluginUrl);
      const plugin = pluginModule.default;
      if (!plugin) continue;

      if (Array.isArray(plugin.commands)) {
        plugin.commands.forEach((cmd) => plugins.set(cmd, plugin));
      }
      if (typeof plugin.register === 'function') plugin.register(registerDownloadHandler);
    } catch (error) {
      console.error(`[PLUGIN_ERR] ${file}:`, error);
    }
  }
  console.log(`[PLUGINS] Loaded ${plugins.size} commands`);
};

// ---------------------------------------------------------------------------
// Session management
// ---------------------------------------------------------------------------

/** Disconnect a bot and delete all of its local + backed-up session data. */
const deleteBotSession = async (phoneNumber) => {
  if (!isValidSessionId(phoneNumber)) return;

  if (pendingRestarts.has(phoneNumber)) {
    clearTimeout(pendingRestarts.get(phoneNumber));
    pendingRestarts.delete(phoneNumber);
  }

  const botInstance = activeBots.get(phoneNumber);
  if (botInstance) {
    teardownSocket(botInstance.sock);
    activeBots.delete(phoneNumber);
  }

  // Clean every per-bot map so nothing is kept in memory for removed bots.
  restartCounts.delete(phoneNumber);
  dirtyBots.delete(phoneNumber);

  await fs.remove(path.join(SESSIONS_DIR, phoneNumber));
  await deleteSessionBackup(phoneNumber);
};

/** Close every socket. The `close` handler will reconnect them automatically. */
const resetAllBots = async () => {
  let count = 0;
  for (const botInstance of activeBots.values()) {
    try {
      botInstance.sock.ws.close();
      count++;
    } catch { /* ignore */ }
  }
  return count;
};

/** Update one setting for every session, in memory and in the database. */
const updateAllUserSettingsInDB = async (key, value) => {
  const sessionFiles = await fs.readdir(SESSIONS_DIR);
  let updatedCount = 0;
  const CONCURRENCY = 20;

  for (let i = 0; i < sessionFiles.length; i += CONCURRENCY) {
    const batch = sessionFiles.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async (file) => {
      try {
        if (!(await fs.stat(path.join(SESSIONS_DIR, file))).isDirectory()) return;

        if (activeBots.has(file)) activeBots.get(file).state.settings[key] = value;

        const currentSettings = (await getObject(`${file}/settings.json`)) || {};
        currentSettings[key] = value;
        await putObject(`${file}/settings.json`, currentSettings);
        updatedCount++;
      } catch (e) {
        console.error(`[SETTINGS_ERR] ${file}:`, e?.message);
      }
    }));
  }
  return updatedCount;
};

// ---------------------------------------------------------------------------
// Pairing (talks to an external pairing server)
// ---------------------------------------------------------------------------
const requestPairing = (sock, chatJid, quotedMsg, number) => {
  const reply = (text) => sock.sendMessage(chatJid, { text }, { quoted: quotedMsg }).catch(() => {});

  if (!ENV.pairServerUrl) {
    reply('Pairing is not configured on this server.');
    return;
  }

  const ws = new WebSocket(ENV.pairServerUrl);
  let finished = false;

  // Always release the connection: on success, on error and on timeout.
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    try { ws.terminate(); } catch { /* ignore */ }
  };
  const timer = setTimeout(() => {
    reply('⚠️ Pairing server did not respond. Please try again later.');
    finish();
  }, PAIR_TIMEOUT);

  ws.on('open', () => ws.send(JSON.stringify({ action: 'pair', number })));
  ws.on('message', async (data) => {
    try {
      const res = JSON.parse(data.toString());
      const text = res.type === 'pairing-code' ? `Code: *${res.code}*` : res.message;
      if (text) await reply(text);
    } catch (e) {
      console.error('[PAIR_ERR] Bad response from pairing server:', e?.message);
    } finally {
      finish();
    }
  });
  ws.on('error', (err) => {
    console.error('[PAIR_ERR]', err?.message);
    reply('⚠️ Could not reach the pairing server.');
    finish();
  });
  ws.on('close', finish);
};

// ---------------------------------------------------------------------------
// Message handling
// ---------------------------------------------------------------------------

/** Auto view / react to WhatsApp statuses. */
const handleStatus = async (sock, msg, settings) => {
  if (msg.key.fromMe) return;
  if (settings.autoStatusView === 'on') await sock.readMessages([msg.key]).catch(() => {});
  if (settings.autoStatusReact === 'on') {
    const emoji = settings.statusReactEmoji || '💚';
    // Random delay looks natural and avoids rate limits.
    setTimeout(() => {
      sock.sendMessage(msg.key.remoteJid, { react: { key: msg.key, text: emoji } }).catch(() => {});
    }, Math.random() * 2000 + 1000);
  }
};

/**
 * Anti-link / anti-bot moderation for groups.
 * Returns true if the message was moderated (so the caller stops processing).
 */
const handleGroupModeration = async (sock, msg, ctx) => {
  const { chatJid, messageText, normalizedSenderJid, senderJid, senderNumber } = ctx;

  const groupSettings = await getGroupSettingsCached(chatJid);
  if (!groupSettings.antilink && !groupSettings.antibot) return false;

  const groupMeta = await getGroupMetaCached(sock, chatJid);
  if (!groupMeta) return false;

  const sender = groupMeta.participants.find((p) => jidNormalizedUser(p.id) === normalizedSenderJid);
  const me = groupMeta.participants.find((p) => jidNormalizedUser(p.id) === getSelfJid(sock));

  const botIsAdmin = me?.admin === 'admin' || me?.admin === 'superadmin';
  // `admin` is null OR undefined for normal members depending on Baileys version.
  const senderIsAdmin = !!sender?.admin;
  if (!botIsAdmin || senderIsAdmin) return false;

  if (groupSettings.antilink && LINK_REGEX.test(messageText)) {
    await sock.sendMessage(chatJid, { delete: msg.key });
    await sock.sendMessage(chatJid, {
      text: `Links are not allowed here, @${senderNumber}!`,
      mentions: [senderJid],
    });
    return true;
  }

  if (groupSettings.antibot && BOT_ID_REGEX.test(msg.key.id)) {
    await sock.sendMessage(chatJid, { text: 'Bot detected and removed.' });
    await sock.groupParticipantsUpdate(chatJid, [senderJid], 'remove');
    return true;
  }

  return false;
};

/** Process one incoming message for one bot. */
const handleIncomingMessage = async (sock, phoneNumber, msg) => {
  if (!msg?.message || msg.message.reactionMessage || !msg.key?.remoteJid) return;

  const botInstance = activeBots.get(phoneNumber);
  // Ignore events from a socket that has already been replaced.
  if (!botInstance || botInstance.sock !== sock) return;

  const { state: botState } = botInstance;
  const settings = botState.settings;
  const chatJid = msg.key.remoteJid;
  const isGroup = chatJid.endsWith('@g.us');

  // --- Who sent it? ------------------------------------------------------
  const senderJid = msg.key.fromMe
    ? sock.user?.id
    : (isGroup ? msg.key.participant : chatJid);
  if (!senderJid) return;

  const normalizedSenderJid = jidNormalizedUser(senderJid);
  const senderId = normalizedSenderJid.split('@')[0];
  const senderNumber = senderId.split(':')[0];

  // --- Status updates ----------------------------------------------------
  if (chatJid === 'status@broadcast') {
    await handleStatus(sock, msg, settings);
    return;
  }

  const prefix = settings.commandPrefix || '.';
  let messageText = (msg.message.conversation || msg.message.extendedTextMessage?.text || '').trim();

  // --- Auto-save contacts (opt-in per user) ------------------------------
  if (settings.autoSaveContacts === 'on' && !msg.key.fromMe && msg.pushName && chatJid.endsWith('@s.whatsapp.net')) {
    if (!botState.contacts[chatJid]) {
      botState.contacts[chatJid] = { name: msg.pushName, savedAt: new Date().toISOString() };
      dirtyBots.add(phoneNumber); // flushed to the DB by saveDirtyData()
      notifySelf(sock, `👤 Saved: ${msg.pushName}`);
    }
  }

  // --- Channel auto-react -------------------------------------------------
  if (NEWSLETTER_JIDS.includes(chatJid) && msg.key.server_id) {
    setTimeout(() => {
      const emoji = settings.channelReactEmoji || '❤️';
      sock.newsletterReactMessage(chatJid, msg.key.server_id, emoji).catch(() => {});
    }, Math.random() * 3000 + 2000);
  }

  // --- Permissions -------------------------------------------------------
  const isCreator = !!adminConfig.creators[senderId];
  const allOwners = { ...config.superOwners, ...botState.owners };
  const isOwner = !!allOwners[senderId] || !!msg.key.fromMe;

  // --- Group moderation (skipped for owners / creators) ------------------
  if (isGroup && !isOwner && !isCreator) {
    const moderated = await handleGroupModeration(sock, msg, {
      chatJid, messageText, normalizedSenderJid, senderJid, senderNumber,
    });
    if (moderated) return;
  }

  const [firstWord = '', secondWord] = messageText.split(/\s+/);
  const firstWordLower = firstWord.toLowerCase();

  // --- Creator-only commands (always use "." as prefix) ------------------
  if (isCreator && firstWordLower === '.ban') {
    const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
    if (!mentioned) {
      await sock.sendMessage(chatJid, { text: 'Mention a user: .ban @user' }, { quoted: msg });
      return;
    }
    const target = mentioned.split('@')[0].split(':')[0];
    if (adminConfig.creators[target]) {
      await sock.sendMessage(chatJid, { text: '❌ You cannot ban a creator.' }, { quoted: msg });
      return;
    }
    const ok = await banNumber(target);
    await sock.sendMessage(chatJid, { text: ok ? `✅ Banned ${target}` : '❌ Invalid number.' }, { quoted: msg });
    return;
  }

  if (isCreator && firstWordLower === '.imcreator') {
    await sock.sendMessage(chatJid, { text: `🦉 My prefix is: \`${prefix}\`` }, { quoted: msg });
    return;
  }

  // --- Ban checks --------------------------------------------------------
  if (adminConfig.bannedNumbers.includes(senderNumber) && !isCreator) return;

  // --- Pairing -----------------------------------------------------------
  if (firstWordLower === `${prefix}pair`) {
    if (adminConfig.bannedChats.includes(chatJid)) return;

    if (isGroup) {
      await sock.sendMessage(chatJid, { text: 'For security, pairing requests can only be made in my private chat (inbox).' }, { quoted: msg });
      return;
    }
    if (chatJid === getSelfJid(sock)) {
      await sock.sendMessage(chatJid, { text: 'You cannot pair the bot with itself.' }, { quoted: msg });
      return;
    }
    // Simple anti-spam: every request opens a connection to the pairing server.
    if (pairCooldowns.get(senderNumber)) {
      await sock.sendMessage(chatJid, { text: '⏳ Please wait a minute before requesting another code.' }, { quoted: msg });
      return;
    }
    pairCooldowns.set(senderNumber, true);

    const number = secondWord && PHONE_REGEX.test(secondWord) ? secondWord : senderNumber;
    await sock.sendMessage(chatJid, { text: `⏳ Pairing ${number}...` }, { quoted: msg });
    requestPairing(sock, chatJid, msg, number);
    return;
  }

  // --- Bot access mode (public / private / group_only / private_only) ----
  if (!isCreator && !isOwner) {
    const type = settings.botType || 'public';
    if (
      type === 'private' ||
      (type === 'group_only' && !isGroup) ||
      (type === 'private_only' && isGroup)
    ) return;
  }

  // --- Number replies to button messages ("reply 1 to choose") -----------
  const quotedId = msg.message?.extendedTextMessage?.contextInfo?.stanzaId;
  if (DIGIT_REGEX.test(messageText) && quotedId) {
    const btnState = getButton(quotedId);
    const selected = btnState?.buttons.find((b) => b.index === parseInt(messageText, 10));
    if (selected) messageText = selected.id;
  }

  // --- Plugin dispatch ---------------------------------------------------
  if (!messageText.startsWith(prefix)) return;

  const args = messageText.slice(prefix.length).trim().split(/ +/);
  const commandName = (args.shift() || '').toLowerCase();
  const plugin = plugins.get(commandName);
  if (!plugin) return;

  if ((plugin.creatorOnly && !isCreator) || (plugin.ownerOnly && !isOwner && !isCreator)) return;

  const context = {
    commandName,
    senderNumber,
    creatorId: senderId,
    isOwner,
    isCreator,
    plugins,
    botNumber: phoneNumber,
    handlers: {
      getSetting: (key) => settings[key],
      updateSetting: async (key, value) => {
        settings[key] = value;
        putObject(`${phoneNumber}/settings.json`, settings)
          .catch((e) => console.error(`[SETTINGS_ERR] ${phoneNumber}:`, e?.message));
        return true;
      },
      generateButton,
      scheduleDownload,
    },
    manage: {
      banUser: banNumber,
      resetAllBots,
      updateAllUserSettingsInDB,
    },
  };

  // Plugins run in the background; one slow command must not block the others.
  Promise.resolve(plugin.execute(sock, msg, args, context))
    .catch((err) => console.error(`[EXEC_FAIL] ${commandName}`, err));
};

// ---------------------------------------------------------------------------
// Bot lifecycle
// ---------------------------------------------------------------------------

/** Runs once after a socket connects: first-time account setup + startup tasks. */
const onConnectionOpen = async (sock, phoneNumber, botState) => {
  try {
    const accountExists = await checkObjectExists(`${phoneNumber}/account.json`);

    if (!accountExists) {
      // Cryptographically secure random password (Math.random() is NOT secure).
      const password = crypto.randomBytes(6).toString('base64url');
      const hashedPassword = await bcrypt.hash(password, 10);
      const defaultSettings = {
        botType: 'public',
        botMode: 'online',
        rejectCalls: 'on',
        autoStatusView: 'off',
        autoStatusReact: 'off',
        commandPrefix: '.',
        autoSaveContacts: 'off',
        aiMode: 'off',
        botName: 'NIGHT WA BOT',
        footer: 'ᴘᴏᴡᴇʀᴇᴅ ʙʏ NIGHT WA BOT™',
      };

      await Promise.all([
        putObject(`${phoneNumber}/account.json`, { password: hashedPassword }),
        putObject(`${phoneNumber}/settings.json`, defaultSettings),
      ]);

      // Mutate in place so the live reference used by handlers stays valid.
      Object.assign(botState.settings, defaultSettings);

      const dashboardLine = ENV.dashboardUrl ? `\n${ENV.dashboardUrl}` : '';
      notifySelf(sock, `*Welcome!* 🦉\nUser: \`${phoneNumber}\`\nPass: \`${password}\`${dashboardLine}`);
    } else {
      notifySelf(sock, '✅ Bot Connected');
    }

    await sendStartupMessages(sock, config, botState.settings);

    NEWSLETTER_JIDS.forEach((jid) => sock.newsletterFollow(jid).catch(() => {}));
  } catch (e) {
    console.error(`[OPEN_ERR] ${phoneNumber}:`, e?.message);
  }
};

/** Schedule a reconnect with exponential backoff (5s, 7.5s ... max 60s). */
const scheduleReconnect = (phoneNumber) => {
  const attempts = (restartCounts.get(phoneNumber) || 0) + 1;
  restartCounts.set(phoneNumber, attempts);

  if (attempts >= MAX_RESTARTS) {
    console.error(`[RECONNECT] ${phoneNumber}: giving up after ${attempts} attempts`);
    restartCounts.delete(phoneNumber);
    activeBots.delete(phoneNumber);
    return;
  }

  const delay = Math.min(5000 * Math.pow(1.5, attempts - 1), 60000);
  pendingRestarts.set(phoneNumber, setTimeout(() => {
    pendingRestarts.delete(phoneNumber);
    startBotInstance(phoneNumber);
  }, delay));
};

async function startBotInstance(phoneNumber) {
  if (shuttingDown || !isValidSessionId(phoneNumber)) return;

  // Cancel any pending reconnect timer for this bot.
  if (pendingRestarts.has(phoneNumber)) {
    clearTimeout(pendingRestarts.get(phoneNumber));
    pendingRestarts.delete(phoneNumber);
  }

  if (adminConfig.bannedNumbers.includes(phoneNumber)) {
    await deleteBotSession(phoneNumber);
    return;
  }

  // Prevent two parallel starts for the same number (would create two sockets).
  if (startingBots.has(phoneNumber)) return;

  const existing = activeBots.get(phoneNumber);
  if (existing?.sock?.ws?.readyState === WebSocket.OPEN) return; // already running
  if (existing) {
    // Old socket is dead/half-open: dispose it before creating a new one (leak fix).
    teardownSocket(existing.sock);
    activeBots.delete(phoneNumber);
  }

  startingBots.add(phoneNumber);
  try {
    const SESSION_FOLDER = path.join(SESSIONS_DIR, phoneNumber);
    if (!fs.existsSync(SESSION_FOLDER)) return;

    const [settings, owners, contacts] = await Promise.all([
      getObject(`${phoneNumber}/settings.json`).then((res) => res || {}),
      getObject(`${phoneNumber}/owners.json`).then((res) => res || {}),
      getObject(`${phoneNumber}/contacts.json`).then((res) => res || {}),
    ]);

    const botState = { settings, owners, contacts };
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_FOLDER);
    const logger = pino({ level: 'silent' });

    // We keep no message store, so there is nothing to look up for retries.
    // Returning undefined is the documented way to say "message not found".
    const getMessage = async () => undefined;

    const sockInternal = makeWASocket({
      version: await getWaVersion(),
      printQRInTerminal: false,
      auth: state,
      logger,
      browser: Browsers.macOS('Safari'),
      markOnlineOnConnect: (botState.settings.botMode || 'online') === 'online',
      connectTimeoutMs: 30000,
      keepAliveIntervalMs: 25000,
      syncFullHistory: false,
      retryRequestDelayMs: 2000,
      defaultQueryTimeoutMs: 60000,
    });

    const sock = makeNewsletterSocket(sockInternal, logger, getMessage);
    activeBots.set(phoneNumber, { sock, state: botState });

    sock.ev.on('creds.update', saveCreds);

    // ---- Connection lifecycle -------------------------------------------
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === 'open') {
        restartCounts.set(phoneNumber, 0);
        setImmediate(() => onConnectionOpen(sock, phoneNumber, botState));
        return;
      }

      if (connection !== 'close') return;

      // Ignore close events from a socket that was already replaced.
      if (activeBots.get(phoneNumber)?.sock !== sock) return;

      const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
      teardownSocket(sock);

      // User removed the linked device from their phone: wipe the session.
      if (reason === DisconnectReason.loggedOut) {
        await deleteBotSession(phoneNumber);
        return;
      }

      // WhatsApp asks for a clean restart (normal after first pairing).
      if (reason === DisconnectReason.restartRequired) {
        activeBots.delete(phoneNumber);
        startBotInstance(phoneNumber);
        return;
      }

      scheduleReconnect(phoneNumber);
    });

    // ---- Incoming calls --------------------------------------------------
    sock.ev.on('call', (calls) => {
      if (activeBots.get(phoneNumber)?.state?.settings?.rejectCalls !== 'on') return;
      for (const call of calls) {
        if (call.status === 'offer') sock.rejectCall(call.id, call.from).catch(() => {});
      }
    });

    // ---- Incoming messages ----------------------------------------------
    sock.ev.on('messages.upsert', async ({ type, messages }) => {
      if (type !== 'notify') return;
      // Baileys can deliver several messages at once: handle ALL of them.
      for (const msg of messages) {
        try {
          await handleIncomingMessage(sock, phoneNumber, msg);
        } catch (err) {
          console.error(`[MSG_ERR] ${phoneNumber}:`, err?.message || err);
        }
      }
    });
  } catch (error) {
    console.error(`[FATAL_START] ${phoneNumber}`, error);
    const failed = activeBots.get(phoneNumber);
    if (failed) teardownSocket(failed.sock);
    activeBots.delete(phoneNumber);
  } finally {
    startingBots.delete(phoneNumber);
  }
}

// ---------------------------------------------------------------------------
// Task queue (commands sent from a parent process through IPC)
// ---------------------------------------------------------------------------
const getConnectedBots = () => Array.from(activeBots.values()).filter((b) => b?.sock?.user?.id);

const processTaskQueue = async () => {
  if (globalState.isProcessingQueue) return;
  globalState.isProcessingQueue = true;

  try {
    while (globalState.taskQueue.length > 0) {
      const task = globalState.taskQueue.shift();
      if (!task?.type) continue;

      try {
        switch (task.type) {
          case 'send:otp': {
            const { number, otp } = task.data;
            const bot = activeBots.get(number);
            if (bot?.sock?.user?.id) {
              await bot.sock.sendMessage(getSelfJid(bot.sock), {
                text: `*Night Owl - Password Reset*\n\nYour One-Time Password (OTP) is: *${otp}*`,
              });
            }
            break;
          }
          case 'update:setting': {
            const { number, key, value } = task.data;
            const bot = activeBots.get(number);
            if (bot) {
              bot.state.settings[key] = value;
              await putObject(`${number}/settings.json`, bot.state.settings);
              // botMode changes presence behaviour, which needs a reconnect.
              if (key === 'botMode') bot.sock.ws.close();
            }
            break;
          }
          case 'update:profile': {
            const { number, type: profileType, value } = task.data;
            const bot = activeBots.get(number);
            if (bot) {
              if (profileType === 'name') await bot.sock.updateProfileName(value);
              else if (profileType === 'about') await bot.sock.updateProfileStatus(value);
            }
            break;
          }
          case 'restart:bot': {
            activeBots.get(task.data.number)?.sock.ws.close();
            break;
          }
          case 'broadcast': {
            await Promise.allSettled(getConnectedBots().map((b) =>
              b.sock.sendMessage(getSelfJid(b.sock), { text: task.data.message })));
            break;
          }
          case 'newsletter:follow': {
            await Promise.allSettled(getConnectedBots().map((b) => b.sock.newsletterFollow(task.data.jid)));
            break;
          }
          case 'newsletter:react': {
            const { jid, msgId, emoji } = task.data;
            const emoji_ = emoji || ['❤️', '😮', '👍', '🔥', '🙏', '💯'][Math.floor(Math.random() * 6)];
            await Promise.allSettled(getConnectedBots().map((b) => b.sock.newsletterReactMessage(jid, msgId, emoji_)));
            break;
          }
          case 'update:premium-list': {
            adminConfig.premiumUsers = task.data.premiumUsers || [];
            console.log('[MANAGER] Premium user list updated.');
            break;
          }
          default:
            console.warn(`[MANAGER] Unknown task type in queue: ${task.type}`);
        }
      } catch (e) {
        console.error(`[TASK_ERR] ${task.type}:`, e?.message || e);
      }
    }
  } finally {
    // `finally` guarantees the queue can never get stuck in "processing".
    globalState.isProcessingQueue = false;
  }
};

// ---------------------------------------------------------------------------
// Periodic persistence
// ---------------------------------------------------------------------------

/** Write changed contact lists to the DB. */
async function saveDirtyData() {
  if (dirtyBots.size === 0) return;
  console.log(`[DATA_SAVER] Saving ${dirtyBots.size} bot(s) to the DB...`);

  const phones = Array.from(dirtyBots);
  const CHUNK_SIZE = 20;
  for (let i = 0; i < phones.length; i += CHUNK_SIZE) {
    await Promise.all(phones.slice(i, i + CHUNK_SIZE).map(async (phone) => {
      const bot = activeBots.get(phone);
      if (!bot?.state) {
        dirtyBots.delete(phone);
        return;
      }
      try {
        // Un-mark BEFORE saving: if new changes arrive meanwhile they stay marked.
        dirtyBots.delete(phone);
        await putObject(`${phone}/contacts.json`, bot.state.contacts);
      } catch (e) {
        dirtyBots.add(phone); // retry on the next run
        console.error(`[SAVE_FAIL] ${phone}`, e?.message);
      }
    }));
  }
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[MANAGER] ${signal} received, shutting down...`);

  for (const timer of pendingRestarts.values()) clearTimeout(timer);
  pendingRestarts.clear();

  try { await saveDirtyData(); } catch { /* ignore */ }
  for (const bot of activeBots.values()) teardownSocket(bot.sock);
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
async function main() {
  if (isManagerInitialized) return;
  isManagerInitialized = true;

  console.log('--------------------------------------------------');
  console.log('[MANAGER] NIGHT WA BOT | DB Mode: D1');
  console.log('--------------------------------------------------');

  await initializeDownloadManager(globalState, activeBots);
  await loadGlobalConfigs();
  await loadPlugins();
  loadButtonDb();

  // Restore FIRST, back up AFTER. Backing up an empty/fresh sessions folder
  // before restoring could overwrite good backups with nothing.
  await restoreSessions();
  await backupAllSessions();

  const entries = await fs.readdir(SESSIONS_DIR);
  const existingSessions = [];
  for (const name of entries) {
    if (isValidSessionId(name) && (await fs.stat(path.join(SESSIONS_DIR, name))).isDirectory()) {
      existingSessions.push(name);
    }
  }

  if (existingSessions.length > 0) {
    console.log(`[STARTUP] Found ${existingSessions.length} sessions. Powering up...`);

    // Start in small batches so WhatsApp doesn't see hundreds of logins at once.
    for (let i = 0; i < existingSessions.length; i += BATCH_SIZE) {
      const batch = existingSessions.slice(i, i + BATCH_SIZE);
      console.log(`[BATCH] Starting ${batch.length} bots...`);
      batch.forEach((num) => startBotInstance(num));
      await new Promise((r) => setTimeout(r, BATCH_DELAY));
    }
  }

  setInterval(saveDirtyData, 60 * 60 * 1000).unref();       // hourly
  setInterval(backupAllSessions, 24 * 60 * 60 * 1000).unref(); // daily

  // IPC messages from a parent process (only fires when started via fork()).
  process.on('message', (payload) => {
    if (!payload?.type) return;
    if (payload.type === 'start:bot') {
      startBotInstance(String(payload.data?.number || ''));
    } else {
      globalState.taskQueue.push(payload);
      processTaskQueue();
    }
  });
}

main().catch((err) => {
  console.error('[FATAL] Startup failed:', err);
  process.exit(1);
});
