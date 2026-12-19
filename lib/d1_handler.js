// =================================================================
// D1 Database Handler for Node.js (via Cloudflare's HTTP API)
// A simple key/value JSON store on top of a D1 SQL table.
// =================================================================

import fetch from 'node-fetch';
import config from '../config.js';

const ACCOUNT_ID = config.d1?.accountId;
const DATABASE_ID = config.d1?.databaseId;
const API_TOKEN = config.d1?.apiToken;

const D1_API_URL = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`;

// How long to wait for Cloudflare before giving up. Without this, a slow or
// hanging API call could stall whatever bot action triggered it indefinitely.
const REQUEST_TIMEOUT_MS = 15000;

if (!ACCOUNT_ID || !DATABASE_ID || !API_TOKEN) {
  console.error('[D1_HANDLER] Missing Cloudflare D1 credentials in config (accountId, databaseId, or apiToken).');
}

/** Sends one SQL query to the Cloudflare D1 HTTP API with parameter binding. */
const executeQuery = async (sql, params = []) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(D1_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${API_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
      signal: controller.signal,
    });

    // Cloudflare can return a non-JSON body (e.g. an HTML error page) for
    // some failures (auth problems, rate limits, outages) — read as text
    // first so we always have a useful error message either way.
    const rawBody = await response.text();
    let data;
    try {
      data = JSON.parse(rawBody);
    } catch {
      throw new Error(`D1 API returned a non-JSON response (HTTP ${response.status}): ${rawBody.slice(0, 200)}`);
    }

    if (!response.ok || !data.success) {
      throw new Error(`D1 API error (HTTP ${response.status}): ${JSON.stringify(data.errors || data)}`);
    }

    // data.result[0].results holds the query's result rows.
    return data.result?.[0]?.results || [];
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new Error(`D1 API request timed out after ${REQUEST_TIMEOUT_MS}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
};

// --- Storage functions (mapped to SQL) --------------------------------------

/** Checks whether a key exists in the database. */
export const checkObjectExists = async (key) => {
  try {
    const results = await executeQuery('SELECT 1 FROM data_store WHERE key = ? LIMIT 1', [key]);
    return results.length > 0;
  } catch (error) {
    console.error(`[D1] Check exists failed for '${key}':`, error.message);
    return false;
  }
};

/** Reads a JSON value from the database by key, or null if missing/unreadable. */
export const getObject = async (key) => {
  try {
    const results = await executeQuery('SELECT value FROM data_store WHERE key = ? LIMIT 1', [key]);
    if (results.length === 0) return null;

    try {
      return JSON.parse(results[0].value);
    } catch (parseError) {
      console.error(`[D1] Stored value for '${key}' is not valid JSON:`, parseError.message);
      return null;
    }
  } catch (error) {
    // Returning null on failure (rather than throwing) lets callers treat a
    // DB hiccup the same as "no data yet" instead of crashing.
    console.error(`[D1] Get object failed for '${key}':`, error.message);
    return null;
  }
};

/** Writes a JSON value to the database (insert or update). */
export const putObject = async (key, data) => {
  try {
    const jsonString = JSON.stringify(data);
    const timestamp = Date.now();

    const sql = `
      INSERT INTO data_store (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `;

    await executeQuery(sql, [key, jsonString, timestamp]);
  } catch (error) {
    // Re-thrown on purpose: unlike reads, a failed write should be visible
    // to the caller so it can retry or at least log that data was lost.
    console.error(`[D1] Put object failed for '${key}':`, error.message);
    throw error;
  }
};
