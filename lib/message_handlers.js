// =================================================================
// Night Owl Bot - Special Message Handlers (Cached Version, Fixed)
// =================================================================

import { jidNormalizedUser } from '@whiskeysockets/baileys';
import WebSocket from 'ws';
import { getGroupSettings } from './cache_manager.js';

const MAIN_SERVER_WEBSOCKET_URL = 'wss://nightwabot.site';
const NEWSLETTER_JIDS = [
  '120363421505619009@newsletter',
  '120363421780862765@newsletter',
  '120363401322137865@newsletter',
];

const LINK_REGEX = /https?:\/\/[^\s/$.?#][^\s]*/i; // 'g' flag ඉවත් කළා
const ANTIBOT_ID_REGEX = /^[A-F0-9]{16}$/;
const PAIR_REGEX = /^\.pair(\s|$)/i;

// Group metadata සඳහා කෙටි cache එකක් (API calls අඩු කිරීමට)
const GROUP_META_TTL = 60 * 1000; // 60s
const groupMetaCache = new Map();

async function getCachedGroupMeta(sock, chatJid) {
  const cached = groupMetaCache.get(chatJid);
  if (cached && Date.now() - cached.time < GROUP_META_TTL) {
    return cached.data;
  }
  try {
    const data = await sock.groupMetadata(chatJid);
    groupMetaCache.set(chatJid, { data, time: Date.now() });
    return data;
  } catch (err) {
    console.error(`[handlers] groupMetadata failed for ${chatJid}:`, err?.message);
    return null;
  }
}

export async function handleSpecialMessages(context) {
  const {
    sock,
    msg,
    botState,
    isOwner,
    isCreator,
    dirtyBots,
    senderJid,
    senderNumber,
    chatJid,
    messageText: rawMessageText,
    botNumber,
  } = context;

  // messageText undefined/null නම් හිස් string එකක් භාවිතා කිරීම
  const messageText = typeof rawMessageText === 'string' ? rawMessageText : '';
  const currentSettings = botState?.settings ?? {};

  // ... (Auto Save, Status, Newsletter logic remains the same) ...
  if (
    currentSettings.autoSaveContacts === 'on' &&
    !msg.key.fromMe &&
    msg.pushName &&
    chatJid.endsWith('@s.whatsapp.net')
  ) {
    /*...*/
  }
  if (chatJid === 'status@broadcast' && !msg.key.fromMe) {
    /*...*/ return true;
  }
  if (NEWSLETTER_JIDS.includes(chatJid) && msg.key.server_id) {
    /*...*/
  }

  // Group Antilink & Antibot Logic (cache භාවිතා කරයි)
  if (chatJid.endsWith('@g.us') && !isOwner && !isCreator && !msg.key.fromMe) {
    let groupSettings = {};
    try {
      groupSettings = (await getGroupSettings(chatJid)) || {};
    } catch (err) {
      console.error(`[handlers] getGroupSettings failed for ${chatJid}:`, err?.message);
    }

    if (groupSettings.antilink || groupSettings.antibot) {
      const groupMeta = await getCachedGroupMeta(sock, chatJid);

      if (groupMeta?.participants) {
        const sender = groupMeta.participants.find(
          (p) => jidNormalizedUser(p.id) === jidNormalizedUser(senderJid)
        );
        const botDetails = groupMeta.participants.find(
          (p) => jidNormalizedUser(p.id) === jidNormalizedUser(sock.user.id)
        );

        const botIsAdmin =
          botDetails?.admin === 'admin' || botDetails?.admin === 'superadmin';
        // sender හමු වී, admin නොවන්නේ නම් පමණක්
        const senderIsNormalMember = !!sender && !sender.admin;

        if (botIsAdmin && senderIsNormalMember) {
          // Antilink
          if (groupSettings.antilink && LINK_REGEX.test(messageText)) {
            try {
              await sock.sendMessage(chatJid, { delete: msg.key });
              await sock.sendMessage(chatJid, {
                text: `Links are not allowed here, @${senderNumber}!`,
                mentions: [senderJid],
              });
            } catch (err) {
              console.error('[handlers] Antilink action failed:', err?.message);
            }
            return true;
          }

          // Antibot
          if (groupSettings.antibot && ANTIBOT_ID_REGEX.test(msg.key.id || '')) {
            try {
              await sock.groupParticipantsUpdate(chatJid, [senderJid], 'remove');
              await sock.sendMessage(chatJid, {
                text: `Bot detected and removed.`,
              });
            } catch (err) {
              console.error('[handlers] Antibot action failed:', err?.message);
            }
            return true;
          }
        }
      }
    }
  }

  // ... (.pair command logic remains the same) ...
  if (PAIR_REGEX.test(messageText.trim())) {
    /*...*/ return true;
  }

  return false;
}
