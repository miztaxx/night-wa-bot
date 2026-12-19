import { generateButton } from '../lib/button_handler.js';

// Definition of every setting this plugin can change.
// "values" lists the allowed options for enumerated settings, and "default"
// matches the value index.js assumes when a setting has never been saved.
const SETTING_DEFS = {
  botType: {
    values: ['public', 'private', 'group_only', 'private_only'],
    default: 'public',
  },
  botMode: { values: ['online', 'offline'], default: 'online' },
  rejectCalls: { values: ['on', 'off'], default: 'on' },
  autoStatusView: { values: ['on', 'off'], default: 'off' },
  autoStatusReact: { values: ['on', 'off'], default: 'off' },
  autoSaveContacts: { values: ['on', 'off'], default: 'off' },
  botName: { maxLength: 40, default: 'NIGHT WA BOT' },
  footer: { maxLength: 100 },
  // The prefix must be 1-3 characters with no spaces, otherwise commands
  // could never be matched again.
  commandPrefix: { pattern: /^\S{1,3}$/, default: '.' },
};

/**
 * Finds the real setting key for user input, ignoring letter case.
 * @param {string} input - The key typed by the user.
 * @returns {string|undefined} The canonical key, or undefined if unknown.
 */
const resolveKey = (input) =>
  Object.keys(SETTING_DEFS).find(
    (k) => k.toLowerCase() === String(input).toLowerCase()
  );

/**
 * Validates and normalizes a value for a setting.
 * @param {string} key - The canonical setting key.
 * @param {string} rawValue - The value typed by the user.
 * @returns {{ok: boolean, value?: string, error?: string}}
 */
const validateValue = (key, rawValue) => {
  const def = SETTING_DEFS[key];
  const value = String(rawValue).trim();

  if (def.values) {
    const normalized = value.toLowerCase();
    if (!def.values.includes(normalized)) {
      return {
        ok: false,
        error: `Allowed values for '${key}': ${def.values.join(', ')}`,
      };
    }
    return { ok: true, value: normalized };
  }

  if (def.pattern && !def.pattern.test(value)) {
    return {
      ok: false,
      error: `'${key}' must be 1-3 characters long with no spaces.`,
    };
  }

  if (def.maxLength && value.length > def.maxLength) {
    return {
      ok: false,
      error: `'${key}' can be at most ${def.maxLength} characters long.`,
    };
  }

  return { ok: true, value };
};

/**
 * Formats a stored value for display (e.g. "group_only" -> "Group Only").
 * @param {*} value - The stored value.
 * @returns {string} The display text.
 */
const formatValue = (value) =>
  String(value)
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());

export default {
  commands: ['settings', 'set'],
  description: 'Displays and manages the interactive bot settings panel.',
  category: 'main',
  ownerOnly: true,

  execute: async (sock, msg, args, context) => {
    const { commandName, handlers } = context;
    const jid = msg.key.remoteJid;
    const prefix = handlers.getSetting('commandPrefix') || '.';

    const reply = (text) => sock.sendMessage(jid, { text }, { quoted: msg });

    // --- Handle the set command: update and save a setting ---
    if (commandName === 'set') {
      const key = resolveKey(args[0] ?? '');
      const rawValue = args.slice(1).join(' ');

      if (!args[0]) {
        return reply(
          `Please specify which setting you want to change.\n*Example:* ${prefix}set botName MyBot`
        );
      }
      if (!key) {
        return reply(
          `❌ Invalid setting key: '${args[0]}'\n\nAvailable keys: ${Object.keys(SETTING_DEFS).join(', ')}`
        );
      }
      if (!rawValue.trim()) {
        return reply(
          `Please provide a value for '${key}'.\n*Example:* ${prefix}set ${key} new_value`
        );
      }

      const result = validateValue(key, rawValue);
      if (!result.ok) return reply(`❌ ${result.error}`);

      try {
        let extraNote = '';

        // If auto-react is turned on, auto-view must be on as well.
        if (
          key === 'autoStatusReact' &&
          result.value === 'on' &&
          handlers.getSetting('autoStatusView') !== 'on'
        ) {
          await handlers.updateSetting('autoStatusView', 'on');
          extraNote = '\n✅ Auto Status View was also enabled automatically.';
        }

        // Use the handler from index.js to update and save the setting.
        await handlers.updateSetting(key, result.value);

        let message = `✅ Setting '${key}' has been updated to '${result.value}'.${extraNote}`;
        if (key === 'commandPrefix') {
          message += `\n\n⚠️ From now on, commands must start with '${result.value}' (for example ${result.value}settings).`;
        }
        if (key === 'botMode') {
          message += '\n\nℹ️ The presence change fully applies after the bot reconnects.';
        }
        return reply(message);
      } catch (err) {
        console.error(`[SETTINGS] Failed to update '${key}':`, err?.message);
        return reply('❌ Failed to save the setting. Please try again.');
      }
    }

    // --- Handle the settings command: show the settings panel ---
    if (commandName === 'settings') {
      const botName = handlers.getSetting('botName') || SETTING_DEFS.botName.default;
      const footerText =
        handlers.getSetting('footer') || `ᴘᴏᴡᴇʀᴇᴅ ʙʏ ${botName}™`;

      let caption = `⚙️ *${botName} - Settings Panel*\n\nReply with the corresponding number to instantly change a setting.\n`;
      const buttons = [];

      /**
       * Adds one toggle line to the panel and its matching button.
       * The "off" option is used to decide the status icon and next action.
       */
      const createToggleButton = (key, name, options) => {
        const def = SETTING_DEFS[key];
        const currentValue = String(handlers.getSetting(key) ?? def.default);
        const isOff = currentValue === options.off;
        const nextValue = isOff ? options.on : options.off;
        const statusEmoji = isOff ? '❌' : '✅';
        const actionText = isOff ? options.onText : options.offText;

        caption += `│ ${statusEmoji} *${name}:* ${formatValue(currentValue)}\n`;
        // Use the live prefix so the button still works after a prefix change.
        buttons.push({ text: actionText, id: `${prefix}set ${key} ${nextValue}` });
      };

      // --- Interactive toggles section ---
      caption += `\n╭─「 🕹️ INTERACTIVE TOGGLES 」\n`;
      createToggleButton('botType', 'Bot Type', {
        on: 'public',
        off: 'private',
        onText: 'Set Bot Type: Public',
        offText: 'Set Bot Type: Private',
      });
      createToggleButton('botMode', 'Presence', {
        on: 'online',
        off: 'offline',
        onText: 'Set Presence: Online',
        offText: 'Set Presence: Offline',
      });
      createToggleButton('rejectCalls', 'Reject Calls', {
        on: 'on',
        off: 'off',
        onText: 'Turn On Reject Calls',
        offText: 'Turn Off Reject Calls',
      });
      createToggleButton('autoStatusView', 'Auto Status View', {
        on: 'on',
        off: 'off',
        onText: 'Turn On Auto Status View',
        offText: 'Turn Off Auto Status View',
      });
      createToggleButton('autoStatusReact', 'Auto Status React', {
        on: 'on',
        off: 'off',
        onText: 'Turn On Auto Status React',
        offText: 'Turn Off Auto Status React',
      });
      createToggleButton('autoSaveContacts', 'Auto Save Contacts', {
        on: 'on',
        off: 'off',
        onText: 'Turn On Auto Save Contacts',
        offText: 'Turn Off Auto Save Contacts',
      });
      caption += `╰─────────────\n`;

      // --- Manual commands section ---
      caption += `\n╭─「 ✍️ MANUAL COMMANDS 」\n`;

      const manualSetting = (icon, title, settingKey, exampleValue) => {
        const currentValue = handlers.getSetting(settingKey) || 'Not Set';
        return `│\n│ ${icon} *${title}*\n│   › Current: ${currentValue}\n│   › Usage: ${prefix}set ${settingKey} ${exampleValue}\n`;
      };

      caption += manualSetting('👑', 'Bot Name', 'botName', '<new_name>');
      caption += manualSetting('📜', 'Footer Text', 'footer', '<text>');
      caption += manualSetting('🔧', 'Command Prefix', 'commandPrefix', '<prefix>');
      caption += manualSetting(
        '🌐',
        'Bot Type (advanced)',
        'botType',
        'public | private | group_only | private_only'
      );
      caption += `╰─────────────\n`;

      try {
        await generateButton(sock, msg, buttons, caption, null, footerText);
      } catch (err) {
        console.error('[SETTINGS] generateButton failed, using text fallback:', err?.message);
        // Fallback: plain text panel with the commands the buttons would run.
        const fallback =
          caption +
          `\nQuick commands:\n${buttons.map((b) => b.id).join('\n')}`;
        await reply(fallback);
      }
    }
  },
};
