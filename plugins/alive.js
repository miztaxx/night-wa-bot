// alive.js
// This plugin shows the bot's status, uptime, server load and ping.
// It first tries to send a round video (PTV) message, then sends the
// status image. If either step fails, the rest still goes through.

import os from 'os';
import config from '../config.js';

// Media shown by the alive command.
const ALIVE_VIDEO_URL =
  '';
const ALIVE_IMAGE_URL =
  '';

// Website shown in the status message (falls back to the official site).
const DEFAULT_WEBSITE = 'https://mizty.bot';

/**
 * Formats a number of seconds as a readable string (e.g. "1d 2h 3m 4s").
 * @param {number} uptimeInSeconds - Uptime in seconds.
 * @returns {string} The formatted uptime string.
 */
const formatUptime = (uptimeInSeconds) => {
  const total = Math.max(0, Math.floor(Number(uptimeInSeconds) || 0));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;

  const parts = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  // Always show seconds when nothing else is shown, so we never return "".
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return parts.join(' ');
};

/**
 * Estimates the server health from CPU load and memory usage.
 * @returns {string} "Optimal", "Busy" or "Overloaded".
 */
const getServerPerformance = () => {
  const cores = os.cpus().length || 1;
  // 1-minute load average per core (always 0 on Windows).
  const load = os.loadavg()[0] / cores;
  const usedMemPercent = (1 - os.freemem() / os.totalmem()) * 100;

  if (load >= 1 || usedMemPercent >= 90) return 'Overloaded';
  if (load >= 0.7 || usedMemPercent >= 75) return 'Busy';
  return 'Optimal';
};

/**
 * Calculates how long the incoming message took to reach the bot.
 * WhatsApp timestamps have 1-second precision, so this is approximate.
 * @param {object} msg - The incoming message.
 * @returns {string} The latency (e.g. "320ms") or "N/A" if unavailable.
 */
const getPing = (msg) => {
  // messageTimestamp can be a number or a Long object.
  const timestampSeconds = Number(msg?.messageTimestamp);
  if (!timestampSeconds) return 'N/A';

  const latency = Date.now() - timestampSeconds * 1000;
  // Ignore impossible values caused by clock differences.
  return latency >= 0 && latency < 60000 ? `${latency}ms` : 'N/A';
};

export default {
  commands: ['alive', 'bot', 'night'],
  description:
    'Displays bot status, server performance, and ping, with an initial PTV.',
  category: 'main',
  ownerOnly: false,
  interactive: false,
  execute: async (sock, msg, args, context) => {
    const jid = msg?.key?.remoteJid;
    if (!jid) {
      console.error('[ALIVE] remoteJid is undefined for the incoming message.');
      return;
    }

    // Measure the ping first, before any slow media upload delays it.
    const ping = getPing(msg);
    const botName = config.botName || 'Night Wa Bot';
    const website = config.website || DEFAULT_WEBSITE;

    // 1. Try to send the round video (PTV). A failure here must not
    //    stop the status message from being sent.
    try {
      await sock.sendMessage(
        jid,
        { video: { url: ALIVE_VIDEO_URL }, ptv: true },
        { quoted: msg }
      );
    } catch (err) {
      console.error('[ALIVE] Failed to send PTV:', err?.message);
    }

    // 2. Build and send the status message.
    const memoryMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
    const caption =
      `\`\`\`${botName}\`\`\`\n\n` +
      `- *Hi I'm ${botName} | I'm Alive Now* 🎑\n\n` +
      `- Bot Uptime - ${formatUptime(process.uptime())}\n` +
      `- Server Performance - ${getServerPerformance()}\n` +
      `- Memory Usage - ${memoryMb} MB\n` +
      `- Ping - ${ping}\n` +
      `- Connect Your Free Whatsapp Bot Now - ${website}`;

    try {
      await sock.sendMessage(
        jid,
        { image: { url: ALIVE_IMAGE_URL }, caption },
        { quoted: msg }
      );
    } catch (err) {
      console.error('[ALIVE] Failed to send image, falling back to text:', err?.message);
      // Fallback: send the same status as plain text.
      await sock.sendMessage(jid, { text: caption }, { quoted: msg });
    }
  },
};
