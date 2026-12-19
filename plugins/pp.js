import config from '../config.js';

export default {
  commands: ['pp'],
  description:
    'Gets the profile picture of a user (works with both JID & LID).',
  category: 'tools',
  ownerOnly: false,
  usage: 'Reply to a user with .pp or use .pp @user',

  execute: async (sock, msg, args, context) => {
    const jid = msg.key.remoteJid;
    let targetUser; // This will hold the target's JID or LID

    try {
      // 1. Check for mentioned users
      const mentionedJid =
        msg.message?.extendedTextMessage?.contextInfo?.mentionedJid;
      if (mentionedJid && mentionedJid.length > 0) {
        targetUser = mentionedJid[0];
      }
      // 2. If no mentions, check for a reply
      else if (msg.message?.extendedTextMessage?.contextInfo?.participant) {
        targetUser = msg.message.extendedTextMessage.contextInfo.participant;
      }
      // 3. If neither, default to the command sender
      else {
        targetUser = msg.key.participant || msg.key.remoteJid;
      }

      await sock.sendMessage(
        jid,
        { text: '⏳ Fetching profile picture...' },
        { quoted: msg }
      );

      // Fetch the highest resolution profile picture URL
      const profilePicUrl = await sock.profilePictureUrl(targetUser, 'image');

      // Send the fetched image with a caption that properly mentions the user
      await sock.sendMessage(
        jid,
        {
          image: { url: profilePicUrl },
          caption: `Here is the profile picture for @${targetUser.split('@')[0]}`,
          mentions: [targetUser], // Correct way to tag users
        },
        { quoted: msg }
      );
    } catch (error) {
      // This error usually means the user has no profile picture or it's private.
      console.error('Get PP Error:', error);
      await sock.sendMessage(
        jid,
        {
          text: '❌ Could not fetch the profile picture. The user may not have one or it might be private.',
        },
        { quoted: msg }
      );
    }
  },
};
