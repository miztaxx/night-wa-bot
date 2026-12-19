import { generateButton } from './button_handler.js';
import { jidNormalizedUser } from '@whiskeysockets/baileys';

// Retry settings for waiting until the socket user ID is available.
const MAX_ID_ATTEMPTS = 5;
const ID_RETRY_DELAY_MS = 2000;

// Delay between the two startup messages to ensure delivery order.
const MESSAGE_DELAY_MS = 500;

const DEFAULT_PREFIX = '.';
const IMAGE_URL =
  'https://premium.nightwabot.xyz/94742215079/1756363713196_file';
const SUPPORT_GROUP_URL =
  'https://chat.whatsapp.com/HK81qlTrRRS1FTZbGmZWhz';

/**
 * Resolves after the given number of milliseconds.
 * @param {number} ms The delay in milliseconds.
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Formats the current time in the Asia/Colombo timezone.
 * Falls back to the default locale format if the timezone is unsupported.
 * @returns {string} The formatted date and time.
 */
const getStartTimeString = () => {
  try {
    return new Date().toLocaleString('en-US', { timeZone: 'Asia/Colombo' });
  } catch {
    return new Date().toLocaleString('en-US');
  }
};

/**
 * Waits until sock.user.id is available.
 * @param {object} sock The Baileys socket instance.
 * @returns {Promise<boolean>} True if the user ID became available, false otherwise.
 */
const waitForUserId = async (sock) => {
  for (let attempt = 1; attempt <= MAX_ID_ATTEMPTS; attempt++) {
    if (sock?.user?.id) return true;

    console.warn(
      `[STARTUP_HANDLER] sock.user.id not ready (Attempt ${attempt}/${MAX_ID_ATTEMPTS}). Retrying in ${ID_RETRY_DELAY_MS / 1000} seconds...`
    );
    await sleep(ID_RETRY_DELAY_MS);
  }
  return Boolean(sock?.user?.id);
};

/**
 * Sends the initial welcome and status panel messages when the bot connects.
 * Waits for the socket user ID to be ready, then sends both messages
 * independently so a failure in one does not block the other.
 * @param {object} sock The Baileys socket instance.
 * @param {object} config The bot's configuration object.
 * @param {object} botSettings The current settings loaded from R2.
 */
export const sendStartupMessages = async (
  sock,
  config = {},
  botSettings = {}
) => {
  const safeConfig = config ?? {};
  const settings = botSettings ?? {};
  const prefix = settings.commandPrefix || DEFAULT_PREFIX;

  // Wait for the socket to be ready, giving up after the maximum attempts.
  const ready = await waitForUserId(sock);
  if (!ready) {
    console.error(
      `[STARTUP_HANDLER_ERR] Could not get user ID after ${(MAX_ID_ATTEMPTS * ID_RETRY_DELAY_MS) / 1000} seconds. Aborting startup messages.`
    );
    return;
  }

  console.log(
    `[STARTUP_HANDLER] User ID found. Sending startup messages for ${sock.user.id}`
  );

  // Always normalize the JID so it is in the correct format for sending.
  const selfJid = jidNormalizedUser(sock.user.id);
  const botNumber = selfJid.split('@')[0];
  const botName = safeConfig.botName || 'Night Owl';

  // --- 1. Initial Welcome Message ---
  try {
    const welcomeCaption =
      `*${botName} is now online!* ✨\n\n` +
      `Type ${prefix}menu to see all available commands. ` +
      `If you need help or want to report a bug, please join our support group.`;
    const welcomeButtons = [
      {
        text: 'JOIN SUPPORT GROUP',
        id: `${prefix}join ${SUPPORT_GROUP_URL}`,
      },
    ];
    const welcomeFooter = 'PROJECT NIGHT OWL';

    const mockMsg1 = { key: { remoteJid: selfJid, fromMe: true }, message: {} };
    await generateButton(
      sock,
      mockMsg1,
      welcomeButtons,
      welcomeCaption,
      IMAGE_URL,
      welcomeFooter
    );
  } catch (error) {
    console.error(
      `[STARTUP_HANDLER_ERR] Failed to send welcome message for ${botNumber}:`,
      error
    );
  }

  // Small delay between messages to ensure delivery order.
  await sleep(MESSAGE_DELAY_MS);

  // --- 2. Owner's Status Panel ---
  try {
    const getStatus = (setting) =>
      String(settings[setting] ?? 'off').toLowerCase() === 'on' ? 'On' : 'Off';

    const permissions = String(settings.botType || 'public')
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());

    const infoPanelCaption = `
*Introduction:*
_Welcome, Owner. I am Night Owl, your dedicated assistant. All systems are operational and I am ready to execute your commands. Type ${prefix}menu to begin._
---
*Core Information:*
- *Bot Name:* ${botName}
- *Version:* ${safeConfig.version || 'N/A'}
- *Owner:* ${safeConfig.ownerName || 'N/A'}
- *Bot Number:* ${botNumber}
---
*Current Settings:*
- *Visibility Mode:* ${settings.botMode === 'online' ? 'Online' : 'Offline (Invisible)'}
- *Permissions:* ${permissions}
- *Reject Calls:* ${getStatus('rejectCalls')}
- *Status View:* ${getStatus('autoStatusView')}
- *Anti-Delete:* ${getStatus('antiDelete')}
- *Command Prefix:* \`${prefix}\`
---
*System Status:*
- *Platform:* ${process.platform}
- *Node.js:* ${process.version}
- *Started At:* ${getStartTimeString()}
`;
    const statusPanelButtons = [
      {
        text: 'CONTACT CREATOR',
        id: `${prefix}creator`,
      },
    ];
    const statusPanelFooter = 'All systems nominal. Awaiting your command.';

    const mockMsg2 = { key: { remoteJid: selfJid, fromMe: true }, message: {} };
    await generateButton(
      sock,
      mockMsg2,
      statusPanelButtons,
      infoPanelCaption.trim(),
      IMAGE_URL,
      statusPanelFooter
    );
  } catch (error) {
    console.error(
      `[STARTUP_HANDLER_ERR] Failed to send status panel for ${botNumber}:`,
      error
    );
  }
};
