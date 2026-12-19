import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Helper to get __dirname in ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const settingsDbPath = path.join(__dirname, '..', 'settings.json');

const defaultSettings = {
  botType: 'public',
  botMode: 'online',
  autoStatusView: 'off',
  rejectCalls: 'on',
  presence: 'available', // Can be: available, typing, recording
};

// Allowed values for settings that only accept a fixed set of options.
// Settings not listed here accept any value.
const allowedValues = {
  botType: ['public', 'private'],
  botMode: ['online', 'offline'],
  autoStatusView: ['on', 'off'],
  rejectCalls: ['on', 'off'],
  presence: ['available', 'typing', 'recording'],
};

let settingsCache = { ...defaultSettings };

/**
 * Checks whether a value is a plain (non-null, non-array) object.
 * @param {*} value - The value to check.
 * @returns {boolean} True if the value is a plain object.
 */
const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Saves the current settings cache to settings.json.
 * Uses an atomic write (temp file + rename) to prevent file corruption.
 * @returns {boolean} True if the save succeeded, false otherwise.
 */
const saveSettings = () => {
  const tempPath = `${settingsDbPath}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(settingsCache, null, 2));
    fs.renameSync(tempPath, settingsDbPath);
    return true;
  } catch (e) {
    console.error('[SETTINGS] Failed to save settings.json:', e);
    // Clean up the temp file if it was left behind.
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    return false;
  }
};

/**
 * Backs up a corrupt settings file so the user's data is not lost.
 */
const backupCorruptFile = () => {
  try {
    const backupPath = `${settingsDbPath}.corrupt-${Date.now()}`;
    fs.copyFileSync(settingsDbPath, backupPath);
    console.warn(`[SETTINGS] Corrupt settings file backed up to ${backupPath}`);
  } catch (e) {
    console.error('[SETTINGS] Could not back up corrupt settings file:', e);
  }
};

/**
 * Loads settings from settings.json or creates it with defaults.
 * Any missing keys are filled in with their default values.
 */
export const loadSettings = () => {
  if (fs.existsSync(settingsDbPath)) {
    try {
      const fileContent = fs.readFileSync(settingsDbPath, 'utf-8');
      const parsed = JSON.parse(fileContent);

      if (!isPlainObject(parsed)) {
        throw new Error('settings.json does not contain a JSON object');
      }
      settingsCache = parsed;
    } catch (e) {
      console.error(
        '[SETTINGS] Error parsing settings.json, loading defaults.',
        e
      );
      backupCorruptFile();
      settingsCache = { ...defaultSettings };
      saveSettings();
    }
  } else {
    settingsCache = { ...defaultSettings };
    saveSettings();
  }

  // Fill in any keys that are missing from the loaded settings.
  let needsSave = false;
  for (const key in defaultSettings) {
    if (!(key in settingsCache)) {
      settingsCache[key] = defaultSettings[key];
      needsSave = true;
    }
  }
  if (needsSave) saveSettings();

  console.log('[SETTINGS] Bot settings loaded:', settingsCache);
};

/**
 * Retrieves a single setting value by its key.
 * Falls back to the default value if the key is not in the cache.
 * @param {string} key - The key of the setting to retrieve.
 * @returns {*} The value of the setting.
 */
export const getSetting = (key) => {
  return key in settingsCache ? settingsCache[key] : defaultSettings[key];
};

/**
 * Retrieves a copy of all current settings.
 * @returns {object} A deep copy of all settings.
 */
export const getAllSettings = () => {
  return structuredClone(settingsCache);
};

/**
 * Updates a setting and saves it to the file.
 * Rolls back the in-memory value if the save fails.
 * @param {string} key - The key of the setting to update.
 * @param {*} value - The new value for the setting.
 * @returns {boolean} True if the update was successful, false otherwise.
 */
export const updateSetting = (key, value) => {
  if (!(key in defaultSettings)) {
    console.warn(`[SETTINGS] Unknown setting key '${key}', update ignored.`);
    return false;
  }

  if (allowedValues[key] && !allowedValues[key].includes(value)) {
    console.warn(
      `[SETTINGS] Invalid value '${value}' for '${key}'. Allowed: ${allowedValues[key].join(', ')}`
    );
    return false;
  }

  const previousValue = settingsCache[key];
  settingsCache[key] = value;

  if (!saveSettings()) {
    // Restore the old value so memory and file stay consistent.
    settingsCache[key] = previousValue;
    return false;
  }

  console.log(`[SETTINGS] Updated '${key}' to '${value}'`);
  return true;
};
