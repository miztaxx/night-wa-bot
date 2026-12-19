// =================================================================
// Night Owl Bot - Button / Numbered-List Handler
//
// Sends a message with a numbered list of "buttons" (WhatsApp has no native
// button UI in this library, so this emulates it with a numbered caption),
// and remembers which numbered reply maps to which button id so a plain
// text reply like "2" can be resolved back to the button the user picked.
// =================================================================

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import config from '../config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const buttonDbPath = path.join(__dirname, '..', 'button_db.json');

const ONE_HOUR_MS = 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const SAVE_DEBOUNCE_MS = 250;

// `Object.create(null)` has no prototype, so a crafted key like "__proto__"
// or "constructor" can never be used to pollute Object.prototype through
// this cache. We also double-check keys before writing, for defense in depth.
let buttonCache = Object.create(null);

const isSafeKey = (key) =>
  typeof key === 'string' &&
  key.length > 0 &&
  key !== '__proto__' &&
  key !== 'constructor' &&
  key !== 'prototype';

/** Copies a plain object's own keys into a fresh null-prototype cache. */
const toSafeCache = (plainObject) => {
  const cache = Object.create(null);
  for (const [key, value] of Object.entries(plainObject || {})) {
    if (isSafeKey(key)) cache[key] = value;
  }
  return cache;
};

// --- Loading -----------------------------------------------------------
// This runs once at startup, before the bots start handling traffic, so a
// blocking (sync) read/write here is fine — it keeps startup code simple.
export const loadButtonDb = () => {
  if (fs.existsSync(buttonDbPath)) {
    try {
      buttonCache = toSafeCache(JSON.parse(fs.readFileSync(buttonDbPath, 'utf-8')));
      return;
    } catch (e) {
      console.error('[ButtonDB] Error parsing button_db.json. Starting with an empty one.', e.message);
    }
  }
  buttonCache = Object.create(null);
  try {
    fs.writeFileSync(buttonDbPath, JSON.stringify({}));
  } catch (e) {
    console.error('[ButtonDB] Could not create button_db.json:', e.message);
  }
};

// --- Saving (debounced + async) -----------------------------------------
// Every new button used to trigger a full, synchronous rewrite of the whole
// file — on a busy bot that blocks the event loop (every chat, every bot)
// once per button sent. The in-memory cache below is always updated
// immediately (so a button works the instant it's sent); only the disk write
// is batched, so bursts of button sends cost one write instead of many.
let saveTimer = null;

const flushButtonDb = async () => {
  saveTimer = null;
  try {
    await fsp.writeFile(buttonDbPath, JSON.stringify(buttonCache, null, 2));
  } catch (e) {
    console.error('[ButtonDB] Failed to save button_db.json:', e.message);
  }
};

const scheduleSave = () => {
  if (saveTimer) return; // a flush is already scheduled; this change rides along with it
  saveTimer = setTimeout(flushButtonDb, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.(); // never keep the process alive just for this timer
};

const saveButton = (messageId, buttons, payload = {}) => {
  if (!isSafeKey(messageId)) return;
  buttonCache[messageId] = { buttons, timestamp: Date.now(), ...payload };
  scheduleSave();
};

export const getButton = (messageId) => {
  if (!isSafeKey(messageId)) return undefined;
  return buttonCache[messageId];
};

// --- Cleanup -------------------------------------------------------------
const cleanupButtons = () => {
  const now = Date.now();
  let changed = false;
  for (const msgId in buttonCache) {
    if (now - buttonCache[msgId].timestamp > ONE_HOUR_MS) {
      delete buttonCache[msgId];
      changed = true;
    }
  }
  if (changed) scheduleSave();
};

const cleanupTimer = setInterval(cleanupButtons, CLEANUP_INTERVAL_MS);
cleanupTimer.unref?.();

// --- Formatting ------------------------------------------------------------
/** Extra padding so "1." through "9." visually line up with "10." upward. */
function getSpace(current, max) {
  if (max < 10) return ' ';
  if (max < 100 && current < 10) return '  ';
  return ' ';
}

/**
 * Sends a numbered-list "button" message and remembers it so a numeric reply
 * can be resolved back to the chosen button's id (see getButton()).
 * @param {any} sock Baileys socket instance.
 * @param {proto.IWebMessageInfo} msg The message being replied to.
 * @param {{id: string, text: string}[]} buttons
 * @param {string} caption
 * @param {Buffer|string|null} image A raw image Buffer, an image URL, or null for a text-only message.
 * @param {string|null} footer Custom footer text; defaults to the bot's name/version.
 * @param {object} payload Extra data to store alongside the button state.
 */
export const generateButton = async (
  sock,
  msg,
  buttons,
  caption,
  image = null,
  footer = null,
  payload = {}
) => {
  let formattedCaption = caption + '\n';
  let count = 1;
  const buttonContext = [];

  for (const button of buttons) {
    const space = getSpace(count, buttons.length);
    formattedCaption += `*${count}${space}›* ${button.text}\n`;
    buttonContext.push({ index: count, id: button.id });
    count++;
  }

  const finalFooter = footer ? `\n> ${footer}` : `\n> ${config.botName} v${config.version}`;
  formattedCaption += finalFooter;

  try {
    let sentMsg;
    if (image) {
      // `image` can be a raw Buffer (e.g. from a startup asset) or a URL
      // string (from other plugins) — Baileys needs a different shape for each.
      const messageOptions = {
        image: Buffer.isBuffer(image) ? image : { url: image },
        caption: formattedCaption,
      };
      sentMsg = await sock.sendMessage(msg.key.remoteJid, messageOptions, { quoted: msg });
    } else {
      sentMsg = await sock.sendMessage(msg.key.remoteJid, { text: formattedCaption }, { quoted: msg });
    }

    if (sentMsg?.key?.id) {
      saveButton(sentMsg.key.id, buttonContext, payload);
      return sentMsg;
    }
    return null;
  } catch (error) {
    console.error(`[BUTTON_HANDLER_ERR] Error sending button message to ${msg.key.remoteJid}:`, error);
    return null;
  }
};
