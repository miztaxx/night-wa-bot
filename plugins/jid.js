export default {
  commands: ['jid'],
  description: 'Gets the JID of the current chat.',
  category: 'tools',
  ownerOnly: false, // Can be used by anyone
  execute: async (sock, msg, args, context) => {
    // The JID is the remote JID from the message key
    const jid = msg.key.remoteJid;

    // Construct the reply message
    const replyText = `This chat's JID is:\n\`\`\`${jid}\`\`\``;

    // Send the JID back to the same chat
    await sock.sendMessage(jid, { text: replyText }, { quoted: msg });
  },
};
