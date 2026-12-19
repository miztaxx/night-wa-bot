// =================================================================
// Night Owl Bot - Local Session Backup Handler
//
// Backs up only the essential `creds.json` file for each session to a local
// `sessions_backup` folder (instead of the full multi-file auth state), and
// restores any session that is missing from `sessions/` but present in the
// backup. Copies run in parallel batches for speed.
//
// NOTE: this used to upload to Cloudflare R2; that has been replaced with a
// plain local-disk copy. `sessions_backup/` contains the same kind of login
// credentials as `sessions/` itself, so it MUST be in `.gitignore` and never
// shipped anywhere public.
// =================================================================

import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SESSIONS_DIR = path.join(__dirname, '..', '..', 'sessions');
const LOCAL_BACKUP_DIR = path.join(__dirname, '..', '..', 'sessions_backup');

/**
 * How many file copies run at once. Tune this to your disk's I/O capacity.
 */
const CONCURRENCY_LIMIT = 25;

// --- Helpers ---------------------------------------------------------------

/** Splits an array into chunks of at most `size` items. */
const chunkArray = (array, size) => {
  const chunks = [];
  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size));
  }
  return chunks;
};

/**
 * Session folder names end up directly in filesystem paths. We never trust
 * them blindly: a stray value containing "..", "/" or "\" must not be able
 * to make a copy/delete operation land outside SESSIONS_DIR / LOCAL_BACKUP_DIR.
 */
const isSafeFolderName = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length < 200 &&
  !value.includes('..') &&
  !value.includes('/') &&
  !value.includes('\\');

/**
 * Copies one session's `creds.json` into the local backup folder.
 * @param {string} sessionFolder e.g. '94771234567'
 * @returns {Promise<boolean>} true on success
 */
const backupSingleCredsFile = async (sessionFolder) => {
  if (!isSafeFolderName(sessionFolder)) return false;

  try {
    const credsFilePath = path.join(SESSIONS_DIR, sessionFolder, 'creds.json');
    if (!(await fs.pathExists(credsFilePath))) return false;

    const backupDestPath = path.join(LOCAL_BACKUP_DIR, sessionFolder, 'creds.json');
    await fs.ensureDir(path.dirname(backupDestPath));
    await fs.copy(credsFilePath, backupDestPath);
    return true;
  } catch (error) {
    // One failed copy should never stop the rest of the batch.
    console.error(`[BACKUP_ERR] Failed to copy creds.json for ${sessionFolder}:`, error.message);
    return false;
  }
};

/**
 * Backs up every local session's `creds.json` to LOCAL_BACKUP_DIR, in
 * parallel batches of CONCURRENCY_LIMIT.
 */
export const backupAllSessions = async () => {
  console.log('[BACKUP_HANDLER] Starting local session backup (creds.json only)...');
  const startTime = Date.now();

  try {
    await fs.ensureDir(LOCAL_BACKUP_DIR);

    if (!(await fs.pathExists(SESSIONS_DIR))) {
      console.log('[BACKUP_HANDLER] Sessions directory not found. Skipping backup.');
      return;
    }

    const sessionFolders = await fs.readdir(SESSIONS_DIR);

    // Only process actual directories, and only ones with a safe name.
    const directoryChecks = await Promise.all(
      sessionFolders
        .filter(isSafeFolderName)
        .map((folder) =>
          fs.stat(path.join(SESSIONS_DIR, folder))
            .then((stat) => ({ folder, isDirectory: stat.isDirectory() }))
            .catch(() => ({ folder, isDirectory: false }))
        )
    );
    const validSessionDirs = directoryChecks.filter((r) => r.isDirectory).map((r) => r.folder);

    if (validSessionDirs.length === 0) {
      console.log('[BACKUP_HANDLER] No valid session folders found to back up.');
      return;
    }

    console.log(
      `[BACKUP_HANDLER] Found ${validSessionDirs.length} session(s). Processing in batches of ${CONCURRENCY_LIMIT}...`
    );

    const batches = chunkArray(validSessionDirs, CONCURRENCY_LIMIT);
    let totalCopiedCount = 0;

    for (let i = 0; i < batches.length; i++) {
      const copyResults = await Promise.all(batches[i].map(backupSingleCredsFile));
      totalCopiedCount += copyResults.filter(Boolean).length;
      console.log(
        `[BACKUP_HANDLER] Batch ${i + 1}/${batches.length} complete. Copied so far: ${totalCopiedCount}/${validSessionDirs.length}`
      );
    }

    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`[BACKUP_HANDLER] ✅ Backup complete. Copied ${totalCopiedCount} creds.json file(s) in ${duration}s.`);
  } catch (error) {
    console.error('[BACKUP_HANDLER_FATAL] A critical error occurred during backup:', error);
  }
};

/**
 * Restores one session folder from the local backup into SESSIONS_DIR.
 * @returns {Promise<'restored' | 'skipped' | 'failed'>}
 */
const restoreSingleSession = async (session) => {
  if (!isSafeFolderName(session)) return 'skipped';

  const localSessionPath = path.join(SESSIONS_DIR, session);
  const backupSessionPath = path.join(LOCAL_BACKUP_DIR, session);

  try {
    const stat = await fs.stat(backupSessionPath);
    if (!stat.isDirectory()) return 'skipped';

    // Only restore if this session doesn't already exist locally — never
    // overwrite a live session with a (possibly older) backup.
    if (await fs.pathExists(localSessionPath)) return 'skipped';

    console.log(`[RESTORE_HANDLER] Missing session '${session}' found in backup. Restoring...`);
    await fs.copy(backupSessionPath, localSessionPath);
    console.log(`[RESTORE_HANDLER] Successfully restored session '${session}'.`);
    return 'restored';
  } catch (error) {
    // A single broken backup folder must never stop the rest from restoring.
    console.error(`[RESTORE_HANDLER] Failed to restore session '${session}':`, error.message);
    return 'failed';
  }
};

/**
 * Restores every session that exists in the local backup but is missing
 * from SESSIONS_DIR (e.g. after a fresh deploy or lost volume).
 */
export const restoreSessions = async () => {
  console.log('[RESTORE_HANDLER] Checking for sessions to restore from local backup...');
  try {
    if (!(await fs.pathExists(LOCAL_BACKUP_DIR))) {
      console.log('[RESTORE_HANDLER] Local backup directory not found. Skipping restore.');
      return;
    }

    const backupSessionFolders = await fs.readdir(LOCAL_BACKUP_DIR);
    if (backupSessionFolders.length === 0) {
      console.log('[RESTORE_HANDLER] No backups found. Skipping restore.');
      return;
    }

    const batches = chunkArray(backupSessionFolders, CONCURRENCY_LIMIT);
    let restoredCount = 0;

    for (const batch of batches) {
      const results = await Promise.all(batch.map(restoreSingleSession));
      restoredCount += results.filter((r) => r === 'restored').length;
    }

    console.log(
      restoredCount > 0
        ? `[RESTORE_HANDLER] Restore complete. Restored ${restoredCount} session(s).`
        : '[RESTORE_HANDLER] All local sessions are already up-to-date with backups.'
    );
  } catch (error) {
    console.error('[RESTORE_HANDLER] An error occurred during restore:', error);
  }
};

/**
 * Deletes the local backup for one session (called when a session logs out
 * or is banned, so no stale credentials for it linger on disk).
 */
export const deleteSessionBackup = async (phoneNumber) => {
  if (!isSafeFolderName(phoneNumber)) {
    console.error(`[BACKUP_HANDLER] Refusing to delete backup for unsafe id: ${JSON.stringify(phoneNumber)}`);
    return;
  }

  console.log(`[BACKUP_HANDLER] Deleting local backup for logged-out session: ${phoneNumber}`);
  try {
    const backupPathToDelete = path.join(LOCAL_BACKUP_DIR, phoneNumber);

    if (await fs.pathExists(backupPathToDelete)) {
      await fs.remove(backupPathToDelete);
      console.log(`[BACKUP_HANDLER] Successfully deleted local backup folder for ${phoneNumber}.`);
    } else {
      console.log(`[BACKUP_HANDLER] No local backup found for ${phoneNumber}. Nothing to delete.`);
    }
  } catch (error) {
    console.error(`[BACKUP_HANDLER] Failed to delete local backup for ${phoneNumber}:`, error);
  }
};
