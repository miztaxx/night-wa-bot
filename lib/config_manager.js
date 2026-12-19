// =================================================================
// Night Owl Bot - Config Bootstrapper
//
// Ensures SESSION_SECRET exists before config.js is evaluated, generating
// and persisting one if it's missing, so the web dashboard's sessions
// survive a restart.
//
// IMPORTANT CHANGE: the original version of this file rewrote config.js
// itself (regex-replacing a placeholder string inside the source file) to
// store the generated secret. That cannot work anymore, and shouldn't:
// config.js is now a plain, safe-to-publish template whose secrets all come
// from environment variables (see config.js and .env.example) — so this
// file instead reads/writes `.env`, which is git-ignored and never
// published. config.js itself is never modified at runtime.
// =================================================================

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// This file lives in `lib/`, so go up one level to the project root.
const ENV_PATH = path.join(__dirname, '..', '.env');

/** Parses `.env`-style text into a plain { KEY: value } object. Minimal on purpose: no quoting/escaping support, which this project's values don't need. */
const parseEnvFile = (content) => {
  const vars = {};
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return vars;
};

/** Sets KEY=value in `.env` text, replacing an existing line for that key or appending a new one. */
const setEnvVar = (content, key, value) => {
  const lineRegex = new RegExp(`^${key}=.*$`, 'm');
  if (lineRegex.test(content)) {
    return content.replace(lineRegex, `${key}=${value}`);
  }
  const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
  return `${content}${separator}${key}=${value}\n`;
};

/**
 * Makes sure SESSION_SECRET is available for this run and saved for next
 * time. Handles three cases:
 *   1. Already set (in `.env` or already in process.env) — do nothing.
 *   2. Missing or empty — generate one, write it into `.env`, and set it on
 *      process.env immediately so this same run can use it (useful if the
 *      process wasn't started with a tool that auto-loads `.env`).
 */
const ensureSessionSecret = () => {
  try {
    const existingContent = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
    const envFileVars = parseEnvFile(existingContent);

    const currentSecret = (envFileVars.SESSION_SECRET || process.env.SESSION_SECRET || '').trim();
    if (currentSecret) {
      // Make sure the running process actually sees it, even if whatever
      // started this process didn't load `.env` into process.env itself.
      if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = currentSecret;
      return;
    }

    const newSecret = crypto.randomBytes(32).toString('hex');
    const updatedContent = setEnvVar(existingContent, 'SESSION_SECRET', newSecret);
    fs.writeFileSync(ENV_PATH, updatedContent, 'utf8');
    process.env.SESSION_SECRET = newSecret;

    console.log('[CONFIG] No SESSION_SECRET found. Generated a new one and saved it to .env.');
  } catch (error) {
    console.error('[CONFIG_ERR] Could not ensure SESSION_SECRET in .env:', error.message);
  }
};

// Run on import, before config.js (and its required-env check) is evaluated.
ensureSessionSecret();
