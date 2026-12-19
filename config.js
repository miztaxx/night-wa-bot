// =============================================================================
// Night WA Bot By MIZTA
// Website: https://mizty.bot
//
// Don't want to host your own bot? You can get a FREE bot instantly from
// https://mizty.bot - visit the website for all the details.
// =============================================================================
//
// Bot configuration file
//
// Safe to publish: phone numbers / aliases below are not secrets, they're
// just owner identifiers for this bot. The actual credentials (D1 token,
// R2 keys, session secret) are NOT in this file - they're read from
// environment variables at the bottom, so you can commit this file publicly
// as long as your real `.env` is in `.gitignore` and never committed.

export default {
  botName: 'Night Wa Bot </>',
  version: '2.0.0',
  ownerName: 'Menaka Nilupul',

  // Credit and website shown to users / used in links.
  credits: 'Night Wa Bot By MIZTA',
  website: 'https://mizty.bot',

  // --- Placeholders: replace these with your own values -------------------

  // WhatsApp IDs (digits only, with country code) that get full "creator"
  // rights on every bot instance. Example: ['94771234567']
  ownerIds: ['947XXXXXXXX'],

  // Owners trusted by every bot instance.
  // Format: { 'number with country code': { reaction: 'emoji', alias: 'name' } }
  superOwners: {
    94774533771: { reaction: '🇱🇰', alias: 'Main Owner' },
  },

  // WebSocket URL of your pairing server (used by the `.pair` command).
  // Leave empty ('') to disable `.pair`. Example: 'wss://your-domain.com'
  pairServerUrl: 'wss://your-pair-server.example.com',

  // Dashboard / website URL shown in the first-time welcome message.
  // Want a free bot instead of hosting your own? Get one at https://mizty.bot
  dashboardUrl: 'https://mizty.bot',

  // Number used when generating a pairing code. Replace with your own.
  pairCodeNumber: '947XXXXXXXX',

  // --- Secrets below are read from the environment, not hardcoded. ---------
  // Fill real values into `.env` locally (never commit it). See
  // `.env.example` for the full list of variables this file expects.
  d1: {
    accountId: process.env.D1_ACCOUNT_ID,
    databaseId: process.env.D1_DATABASE_ID,
    apiToken: process.env.D1_API_TOKEN,
  },

  r2: {
    endpoint: process.env.R2_ENDPOINT,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    bucketName: process.env.R2_BUCKET_NAME || 'night-wabot',
    publicDomain: process.env.R2_PUBLIC_DOMAIN,
  },

  web: {
    port: Number(process.env.WEB_PORT) || 4453,
    bot_ws_port: Number(process.env.BOT_WS_PORT) || 8081,
    // No fallback on purpose: a missing session secret should fail loudly at
    // startup instead of silently running with a default/empty secret.
    session_secret: process.env.SESSION_SECRET,
  },
};

// Fail fast if someone forgets to set up `.env` - much easier to debug than a
// D1/R2 call silently failing with "undefined" credentials later on.
const REQUIRED_ENV = [
  'D1_ACCOUNT_ID', 'D1_DATABASE_ID', 'D1_API_TOKEN',
  'R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_PUBLIC_DOMAIN',
  'SESSION_SECRET',
];
const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
if (missing.length > 0) {
  console.error(`[CONFIG] Missing required environment variables: ${missing.join(', ')}`);
  console.error('[CONFIG] Copy .env.example to .env and fill in real values.');
  process.exit(1);
}
