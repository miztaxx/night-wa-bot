// =================================================================
// Night Owl Bot - Download Manager
// Persists a queue of large-file downloads to disk, processes one at a
// time, and keeps the requester updated by editing a single status message.
// =================================================================

import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const QUEUE_FILE_PATH = path.join(__dirname, '..', 'download_queue.json');

let state; // Reference to the globalState from index.js
let activeBotsRef; // Reference to the activeBots map from index.js

const LARGE_FILE_THRESHOLD = 100 * 1024 * 1024; // 100 MB
// Caps how many large downloads can be waiting at once, so a burst of
// requests can't grow the queue (and its on-disk file) without bound.
const MAX_QUEUE_LENGTH = 50;
const downloadHandlers = new Map(); // download type -> handler function

/**
 * Sends a message and swallows any error, logging it instead. Used for
 * "fire and forget" status updates where a failed send (e.g. the user's
 * connection hiccuped) shouldn't abort whatever is happening around it.
 */
const safeSend = async (sock, jid, content, options) => {
  try {
    return await sock.sendMessage(jid, content, options);
  } catch (e) {
    console.error(`[DOWNLOAD_MANAGER] Failed to send/edit message in ${jid}:`, e.message);
    return null;
  }
};

/** Saves the current download queue to a JSON file for persistence. */
async function saveQueue() {
  try {
    const savableQueue = state.downloadQueue.map((job) => job.options);
    await fs.writeJson(QUEUE_FILE_PATH, savableQueue, { spaces: 2 });
  } catch (error) {
    console.error('[DOWNLOAD_MANAGER] Failed to save download queue:', error);
  }
}

/** Loads the download queue from disk on startup. */
async function loadQueue() {
  try {
    if (await fs.pathExists(QUEUE_FILE_PATH)) {
      const loadedOptions = await fs.readJson(QUEUE_FILE_PATH);
      // Each saved entry is already the trimmed, serializable `options`
      // object — nothing else needs to be reconstructed.
      state.downloadQueue = loadedOptions.map((options) => ({ options }));
      console.log(`[DOWNLOAD_MANAGER] Loaded ${state.downloadQueue.length} job(s) from the persistent queue.`);
    }
  } catch (error) {
    console.error('[DOWNLOAD_MANAGER] Failed to load download queue:', error);
    state.downloadQueue = []; // start clean if the file is missing/corrupt
  }
}

/**
 * Tells everyone still waiting their new position, by editing their original
 * queue-status message. Called after a job finishes (success, failure, or skip).
 */
async function notifyQueuePositions() {
  for (const [index, job] of state.downloadQueue.entries()) {
    const botInstance = activeBotsRef.get(job.options.botNumber);
    if (botInstance?.sock && job.options.queueMsgKey) {
      await safeSend(botInstance.sock, job.options.msg.key.remoteJid, {
        text: `⏳ Queue Update: You are now at position *${index + 1}*.`,
        edit: job.options.queueMsgKey,
      });
    }
  }
}

/**
 * Processes the next download job in the queue, if any and if nothing else
 * is downloading right now.
 *
 * Every exit path funnels through the single `finally` block below, which is
 * the ONLY place that removes the job, persists the queue and releases the
 * lock. Earlier versions of this released the lock separately in several
 * branches — if an error was thrown before one of those branches reached its
 * release line (e.g. a failed sendMessage call), `state.isDownloadingLargeFile`
 * stayed `true` forever and the entire download queue, for every bot, froze
 * permanently. Centralizing it here means that can't happen: whatever goes
 * wrong inside the try block, the job is still removed and the lock released.
 */
async function processNextInDownloadQueue() {
  if (state.isDownloadingLargeFile || state.downloadQueue.length === 0) return;

  state.isDownloadingLargeFile = true;
  const nextJob = state.downloadQueue[0]; // peek; removed in `finally` below

  console.log(`[DOWNLOAD_MANAGER] Processing next item. Queue size: ${state.downloadQueue.length}`);

  try {
    const { botNumber, downloadType, downloadUrl, msg, args, queueMsgKey } = nextJob.options;
    const botInstance = activeBotsRef.get(botNumber);

    if (!botInstance?.sock) {
      console.error(`[DOWNLOAD_MANAGER] Bot instance for ${botNumber} not found. Skipping job.`);
      return;
    }

    const downloadFunction = downloadHandlers.get(downloadType);
    if (!downloadFunction) {
      console.error(`[DOWNLOAD_MANAGER] No download handler for type '${downloadType}'. Skipping job.`);
      await safeSend(
        botInstance.sock,
        msg.key.remoteJid,
        { text: `❌ Error: Cannot process this download. Handler for '${downloadType}' is missing.` },
        { quoted: msg }
      );
      return;
    }

    if (queueMsgKey) {
      await safeSend(botInstance.sock, msg.key.remoteJid, {
        text: `✅ It's your turn! Your download is starting now.`,
        edit: queueMsgKey,
      });
    } else {
      await safeSend(botInstance.sock, msg.key.remoteJid, { text: `✅ It's your turn! Your download is starting now.` }, { quoted: msg });
    }

    await downloadFunction(botInstance.sock, msg, args, downloadUrl);
  } catch (e) {
    console.error('[DOWNLOAD_MANAGER] Error processing a queued job:', e);
    // Best-effort failure notice — the job is being removed either way.
    const { botNumber, msg, queueMsgKey } = nextJob.options;
    const botInstance = activeBotsRef.get(botNumber);
    if (botInstance?.sock) {
      const errorMessage = `❌ Your download was interrupted due to an error.`;
      if (queueMsgKey) {
        await safeSend(botInstance.sock, msg.key.remoteJid, { text: errorMessage, edit: queueMsgKey });
      } else {
        await safeSend(botInstance.sock, msg.key.remoteJid, { text: errorMessage }, { quoted: msg });
      }
    }
  } finally {
    console.log('[DOWNLOAD_MANAGER] Download finished. Releasing lock.');
    state.downloadQueue.shift();
    await saveQueue();
    await notifyQueuePositions();
    state.isDownloadingLargeFile = false;
    processNextInDownloadQueue(); // immediately try the next one, if any
  }
}

/** Initializes the download manager and resumes any persisted queue. */
export async function initializeDownloadManager(globalState, activeBots) {
  state = globalState;
  activeBotsRef = activeBots;
  await loadQueue();
  console.log('[DOWNLOAD_MANAGER] Initialized successfully.');

  if (state.downloadQueue.length > 0) {
    console.log('[DOWNLOAD_MANAGER] Resuming queue processing after restart...');
    processNextInDownloadQueue();
  }
}

/** Registers a handler function for a specific download type. */
export function registerDownloadHandler(type, handler) {
  downloadHandlers.set(type, handler);
  console.log(`[DOWNLOAD_MANAGER] Registered download handler for type: '${type}'`);
}

/** Schedules a download: runs it immediately if small, queues it if large. */
export async function scheduleDownload(options) {
  const { fileSize, sock, msg, downloadType, args, downloadUrl } = options;
  const downloadFunction = downloadHandlers.get(downloadType);

  if (!downloadFunction) {
    console.error(`[DOWNLOAD_MANAGER] No handler registered for '${downloadType}'.`);
    await safeSend(sock, msg.key.remoteJid, { text: `❌ Error: Downloads of type '${downloadType}' are not supported.` }, { quoted: msg });
    return;
  }

  // Small files skip the queue entirely.
  if (fileSize < LARGE_FILE_THRESHOLD) {
    try {
      await downloadFunction(sock, msg, args, downloadUrl);
    } catch (e) {
      console.error('[DOWNLOAD_MANAGER] An error occurred during small file download:', e);
      await safeSend(sock, msg.key.remoteJid, { text: `❌ An error occurred with your download.` }, { quoted: msg });
    }
    return;
  }

  // --- Large files: queue them -------------------------------------------
  if (state.downloadQueue.length >= MAX_QUEUE_LENGTH) {
    await safeSend(sock, msg.key.remoteJid, { text: '❌ The download queue is currently full. Please try again in a while.' }, { quoted: msg });
    return;
  }

  const queuePosition = state.downloadQueue.length + 1;
  const queueStatusMsg = await safeSend(sock, msg.key.remoteJid, {
    text: `⏳ A large file is currently being processed by another user.\n\nYou have been placed in the download queue at position *${queuePosition}*.`,
  }, { quoted: msg });

  // Only plain, JSON-serializable data goes into the queued job: it has to
  // survive a restart via download_queue.json, and the raw `msg`/`sock`
  // objects are neither serializable nor safe to keep a long-lived
  // reference to (a stale socket would otherwise be pinned in memory for as
  // long as the job sits in the queue).
  //
  // NOTE: this `jobOptions` object used to be built and then never actually
  // used — the live `options` (missing `queueMsgKey`) was queued instead, so
  // the "edit one message" queue-position updates silently never worked.
  const jobOptions = {
    botNumber: options.botNumber,
    fileSize: options.fileSize,
    downloadType: options.downloadType,
    downloadUrl: options.downloadUrl,
    msg: {
      key: {
        remoteJid: msg.key.remoteJid,
        id: msg.key.id,
        fromMe: msg.key.fromMe,
      },
      pushName: msg.pushName,
    },
    args: options.args,
    queueMsgKey: queueStatusMsg?.key ?? null, // null if the status message failed to send
  };

  state.downloadQueue.push({ options: jobOptions });
  await saveQueue();

  processNextInDownloadQueue(); // in case the queue was idle
}
