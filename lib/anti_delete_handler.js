// =================================================================
// Night Owl Bot - Anti-Delete Handler
// Saves recent messages to disk and resends them (with the sender/deleter
// mentioned) if the sender deletes them for everyone.
//
// IMPORTANT (privacy): this feature stores a copy of every message that
// passes through the bot, for every chat it is in, so it can show what was
// deleted. That is a real privacy trade-off for the people in those chats.
// Whoever wires this module into index.js should:
//   - only call `handleAntiDelete()` when the chat/bot has explicitly turned
//     this feature ON (e.g. a per-chat or per-bot `antiDelete: 'on'` setting),
//     never unconditionally for every chat;
//   - make that opt-in clear to the people using the bot.
// This file does not read any such setting itself — gate it at the call site.
// =================================================================

import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import { generateWAMessageFromContent, proto } from '@whiskeysockets/baileys';

// --- Setup -----------------------------------------------------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MESSAGE_DATA_DIR = path.join(__dirname, '..', 'message_data');
fs.ensureDirSync(MESSAGE_DATA_DIR);

const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_MESSAGE_AGE_MS = 6 * 60 * 60 * 1000;  // 6 hours

/**
 * Baileys JIDs and message IDs are not supposed to contain path separators,
 * but we never trust that blindly when building filesystem paths from them:
 * a malformed/crafted value with "..", "/" or "\" could otherwise let a
 * caller read or write files outside MESSAGE_DATA_DIR.
 */
const isSafePathSegment = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length < 200 &&
  !value.includes('..') &&
  !value.includes('/') &&
  !value.includes('\\');

/** Builds the on-disk path for one message, or null if the IDs look unsafe. */
const getMessageFilePath = (remoteJid, messageId) => {
  if (!isSafePathSegment(remoteJid) || !isSafePathSegment(messageId)) return null;
  return path.join(MESSAGE_DATA_DIR, remoteJid, `${messageId}.json`);
};

/**
 * Loads a specific message from its local JSON file.
 * @returns {Promise<proto.IWebMessageInfo | null>}
 */
const loadMessage = async (remoteJid, messageId) => {
  const filePath = getMessageFilePath(remoteJid, messageId);
  if (!filePath) return null;
  try {
    if (await fs.pathExists(filePath)) {
      return await fs.readJson(filePath);
    }
    return null;
  } catch (error) {
    console.error(`[ANTI-DELETE] Error loading message ${messageId}:`, error?.message || error);
    return null;
  }
};

/**
 * Saves a message object to a local JSON file.
 * @param {proto.IWebMessageInfo} msg
 */
const saveMessage = async (msg) => {
  const remoteJid = msg?.key?.remoteJid;
  const messageId = msg?.key?.id;
  if (!remoteJid || !messageId || remoteJid === 'status@broadcast') return;

  const filePath = getMessageFilePath(remoteJid, messageId);
  if (!filePath) return; // unsafe id, silently skip rather than throw

  try {
    await fs.ensureDir(path.dirname(filePath));
    await fs.writeJson(filePath, msg, { spaces: 2 });
  } catch (error) {
    console.error(`[ANTI-DELETE] Error saving message ${messageId}:`, error?.message || error);
  }
};

/** Deletes one saved message file. Safe to call even if it no longer exists. */
const removeSavedMessage = async (remoteJid, messageId) => {
  const filePath = getMessageFilePath(remoteJid, messageId);
  if (!filePath) return;
  await fs.remove(filePath).catch(() => {});
};

/**
 * True for "view once" media: photos/videos/voice notes the sender explicitly
 * marked to be seen only once. Anti-delete is meant to recover ordinary
 * deleted messages, not to defeat a privacy control the sender deliberately
 * chose — so we never re-forward this content, only announce that it existed.
 */
const isViewOnceMessage = (messageContent) =>
  !!(
    messageContent?.viewOnceMessage ||
    messageContent?.viewOnceMessageV2 ||
    messageContent?.viewOnceMessageV2Extension
  );

/**
 * Handles the logic for when a message is revoked (deleted for everyone).
 * @param {any} sock Baileys socket instance.
 * @param {proto.IWebMessageInfo} revokeMsg The protocolMessage announcing the delete.
 * @param {string} botNumber This bot instance's own phone number (digits only).
 */
const handleMessageRevocation = async (sock, revokeMsg, botNumber) => {
  try {
    const deletedKey = revokeMsg.message?.protocolMessage?.key;
    if (!deletedKey?.remoteJid || !deletedKey?.id) return;

    const { remoteJid, id: messageId } = deletedKey;
    if (remoteJid === 'status@broadcast') return;

    const originalMessage = await loadMessage(remoteJid, messageId);
    if (!originalMessage) return; // we never saw it, or it was already cleaned up

    const deletedByJid = revokeMsg.key?.participant || revokeMsg.key?.remoteJid;
    const sentByJid = originalMessage.key?.participant || originalMessage.key?.remoteJid;
    if (!deletedByJid || !sentByJid) return;

    // Strip the "@domain" part and any ":device" suffix so the text shown to
    // the user is a plain phone number, while `mentions` still uses the full JID.
    const bareNumber = (jid) => jid.split('@')[0].split(':')[0];
    const deletedBy = bareNumber(deletedByJid);
    const sentBy = bareNumber(sentByJid);
    const botBareNumber = bareNumber(String(botNumber || ''));

    // Don't announce the bot's own deletions, or messages the bot itself sent.
    if (deletedBy === botBareNumber || sentBy === botBareNumber) {
      await removeSavedMessage(remoteJid, messageId);
      return;
    }

    const messageContent = originalMessage.message;
    if (!messageContent) return;

    const headerText =
      `🚫 *This message was deleted !!*\n\n` +
      `  🚮 *Deleted by:* @${deletedBy}\n` +
      `  📩 *Sent by:* @${sentBy}`;
    const mentions = [deletedByJid, sentByJid];

    await sock.sendMessage(remoteJid, { text: headerText, mentions });

    if (isViewOnceMessage(messageContent)) {
      // Respect the sender's "view once" choice: say it existed, but never
      // re-forward the actual photo/video/voice note.
      await sock.sendMessage(remoteJid, {
        text: '> 🔒 This was a *view once* message — its content will not be re-sent.',
      });
    } else {
      const rebuilt = generateWAMessageFromContent(
        remoteJid,
        proto.Message.create(messageContent),
        {}
      );
      await sock.sendMessage(remoteJid, { forward: rebuilt, force: true });
    }

    // Free the disk and prevent the same deletion being re-announced if the
    // revoke event is ever delivered twice.
    await removeSavedMessage(remoteJid, messageId);
  } catch (error) {
    console.error('[ANTI-DELETE] Error during message revocation handling:', error);
  }
};

/**
 * Main export function to be called from index.js, only for chats/bots that
 * have this feature explicitly enabled (see the privacy note at the top).
 * @param {any} sock Baileys socket instance.
 * @param {proto.IWebMessageInfo} msg Incoming message.
 * @param {boolean} isOwner Whether the sender is an owner (owners' own deletes are ignored).
 * @param {string} botNumber This bot instance's own phone number.
 * @returns {Promise<boolean>} true if `msg` was a revocation that was handled.
 */
export const handleAntiDelete = async (sock, msg, isOwner, botNumber) => {
  const isRevokeMsg =
    msg.message?.protocolMessage?.type === proto.Message.ProtocolMessage.Type.REVOKE;

  if (isRevokeMsg) {
    if (!isOwner) await handleMessageRevocation(sock, msg, botNumber);
    return true;
  }

  if (msg.message && !msg.message.reactionMessage) {
    await saveMessage(msg);
  }
  return false;
};

// ---------------------------------------------------------------------------
// Scheduled cleanup
// ---------------------------------------------------------------------------
let cleanupRunning = false;

/** Deletes message files older than MAX_MESSAGE_AGE_MS, and empty chat folders. */
const cleanupOldMessages = async () => {
  // Guard against overlapping runs if one cleanup pass ever takes longer than
  // the interval (e.g. a huge number of chats on a slow disk).
  if (cleanupRunning) return;
  cleanupRunning = true;

  const cleanupHours = MAX_MESSAGE_AGE_MS / (60 * 60 * 1000);
  console.log(`[ANTI-DELETE_CLEANUP] Running cleanup for messages older than ${cleanupHours}h.`);

  try {
    const chatDirs = await fs.readdir(MESSAGE_DATA_DIR);

    for (const chatDir of chatDirs) {
      const chatDirPath = path.join(MESSAGE_DATA_DIR, chatDir);
      try {
        const stat = await fs.stat(chatDirPath);
        if (!stat.isDirectory()) continue;

        const messageFiles = await fs.readdir(chatDirPath);
        const now = Date.now();

        for (const file of messageFiles) {
          const filePath = path.join(chatDirPath, file);
          try {
            const fileStat = await fs.stat(filePath);
            if (now - fileStat.mtimeMs > MAX_MESSAGE_AGE_MS) {
              await fs.remove(filePath);
            }
          } catch (fileError) {
            if (fileError.code !== 'ENOENT') {
              console.error(`[ANTI-DELETE_CLEANUP] Error on file ${filePath}:`, fileError.message);
            }
          }
        }

        // Remove the chat folder if nothing is left in it.
        const remaining = await fs.readdir(chatDirPath);
        if (remaining.length === 0) await fs.remove(chatDirPath);
      } catch (dirError) {
        // One bad/half-deleted chat folder should not stop the rest from
        // being cleaned up.
        console.error(`[ANTI-DELETE_CLEANUP] Error on chat dir ${chatDirPath}:`, dirError.message);
      }
    }
  } catch (error) {
    console.error('[ANTI-DELETE_CLEANUP] A critical error occurred during cleanup:', error);
  } finally {
    cleanupRunning = false;
  }
};

/** Schedules the cleanup process to run immediately, then every 6 hours. */
export const scheduleMessageCleanup = () => {
  cleanupOldMessages();
  const timer = setInterval(cleanupOldMessages, CLEANUP_INTERVAL_MS);
  timer.unref?.(); // never keep the process alive just for this timer
  console.log(`[ANTI-DELETE] Message cleanup scheduled every ${CLEANUP_INTERVAL_MS / 3_600_000}h.`);
};
