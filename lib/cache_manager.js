// =================================================================
// Night Owl Bot - In-Memory Cache Manager
//
// A simple in-memory cache to reduce repeated calls to the database for
// data like group settings, improving response time.
//
// NOTE: this project's storage backend is Cloudflare D1 (see d1_handler.js),
// not R2 — this file previously imported from a no-longer-used
// `r2_handler.js`, which would make this module crash on import the moment
// that file stopped existing. Fixed to use d1_handler.js.
// =================================================================

import { getObject } from './d1_handler.js';

const cache = {
  groupSettings: new Map(),
};

// Time-to-live for cache entries in milliseconds (1 hour).
const CACHE_TTL = 60 * 60 * 1000;
// How often we drop expired entries so the Map doesn't grow forever as new
// groups are seen (a lazily-expired entry otherwise just sits in memory
// until that same group is looked up again, which may never happen).
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Gets group settings, first trying the cache, then falling back to the database.
 * @param {string} jid The JID of the group.
 * @returns {Promise<object>} The group settings object.
 */
export const getGroupSettings = async (jid) => {
  const cached = cache.groupSettings.get(jid);

  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }

  // getObject() never throws (it catches internally and returns null on
  // failure), so no try/catch is needed here.
  const settings = (await getObject(`group_settings/${jid}.json`)) || {};

  cache.groupSettings.set(jid, {
    data: settings,
    timestamp: Date.now(),
  });

  return settings;
};

/**
 * Removes a group's settings from the cache. Call this whenever a group's
 * settings are updated, so the next read picks up the fresh value instead of
 * serving a stale one for up to CACHE_TTL.
 * @param {string} jid The JID of the group to invalidate.
 */
export const invalidateGroupSettings = (jid) => {
  if (cache.groupSettings.delete(jid)) {
    console.log(`[CACHE_MANAGER] Invalidated cache for group: ${jid}`);
  }
};

/** Drops every expired entry so memory usage doesn't grow unbounded. */
const sweepExpired = () => {
  const now = Date.now();
  for (const [jid, entry] of cache.groupSettings) {
    if (now - entry.timestamp >= CACHE_TTL) cache.groupSettings.delete(jid);
  }
};

const sweepTimer = setInterval(sweepExpired, SWEEP_INTERVAL_MS);
sweepTimer.unref?.();
