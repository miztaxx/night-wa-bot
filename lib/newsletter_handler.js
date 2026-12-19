// This code is adapted to work with ES Modules.
import {
  decryptMessageNode,
  generateMessageID,
  generateProfilePicture,
  getAllBinaryNodeChildren,
  getBinaryNodeChild,
  getBinaryNodeChildren,
  S_WHATSAPP_NET,
} from '@whiskeysockets/baileys';

// Hardcoded query IDs for various newsletter actions
const QueryIds = {
  JOB_MUTATION: '7150902998257522',
  METADATA: '6620195908089573',
  UNFOLLOW: '7238632346214362',
  FOLLOW: '7871414976211147',
  UNMUTE: '7337137176362961',
  MUTE: '25151904754424642',
  CREATE: '6996806640408138',
  ADMIN_COUNT: '7130823597031706',
  CHANGE_OWNER: '7341777602580933',
  DELETE: '8316537688363079',
  DEMOTE: '6551828931592903',
};

// Hardcoded paths for parsing responses
const XWAPaths = {
  ADMIN_COUNT: 'xwa2_newsletter_admin',
  CREATE: 'xwa2_newsletter_create',
  NEWSLETTER: 'xwa2_newsletter',
  NEWSLETTER_INVITE: 'xwa2_newsletter_by_invite',
};

/**
 * <result> node එකේ content එක string එකක් ලෙස ආරක්ෂිතව ලබාගැනීම.
 */
const getResultText = (node) => {
  const content = getBinaryNodeChild(node, 'result')?.content;
  if (!content) return null;
  return typeof content === 'string'
    ? content
    : Buffer.from(content).toString('utf-8');
};

/**
 * Response එකේ GraphQL errors තිබුණොත් Error එකක් throw කිරීම.
 */
const assertNoWMexErrors = (node) => {
  const text = getResultText(node);
  if (!text) return;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return; // JSON නොවේ නම් මෙතැනදී නොසලකා හරිනවා
  }
  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    const first = parsed.errors[0];
    const err = new Error(
      `[newsletter] WMex query failed: ${first?.message || 'unknown error'}`
    );
    err.code = first?.extensions?.error_code;
    err.details = parsed.errors;
    throw err;
  }
};

/**
 * Extracts and formats newsletter metadata from a response node.
 * @param {object} node The IQ result node.
 * @param {boolean} isCreate Flag to determine which path to use for extraction.
 * @returns {object|null} Formatted newsletter metadata or null if extraction fails.
 */
export const extractNewsletterMetadata = (node, isCreate = false) => {
  const result = getResultText(node);
  if (!result) return null;

  let parsedResult;
  try {
    parsedResult = JSON.parse(result);
  } catch (e) {
    console.error('[extractNewsletterMetadata] Failed to parse JSON result:', e);
    return null;
  }

  const data = parsedResult?.data;

  const metadataPath = isCreate
    ? data?.[XWAPaths.CREATE]
    : data?.[XWAPaths.NEWSLETTER] || data?.[XWAPaths.NEWSLETTER_INVITE];

  // Key එක null නම් "Not Found" ලෙස සලකා null return කරනවා
  if (!metadataPath) return null;

  const tm = metadataPath.thread_metadata;

  return {
    id: metadataPath.id,
    state: metadataPath.state?.type,
    creation_time: +tm?.creation_time || 0,
    name: tm?.name?.text,
    nameTime: +tm?.name?.update_time || 0,
    description: tm?.description?.text,
    descriptionTime: +tm?.description?.update_time || 0,
    invite: tm?.invite,
    handle: tm?.handle,
    picture: tm?.picture?.direct_path || null,
    preview: tm?.preview?.direct_path || null,
    reaction_codes: tm?.settings?.reaction_codes?.value,
    subscribers: +tm?.subscribers_count || 0,
    verification: tm?.verification,
    viewer_metadata: metadataPath.viewer_metadata,
  };
};

/**
 * Extends the base Baileys socket with newsletter-specific functionalities.
 * @param {object} sock The original Baileys socket instance.
 * @param {object} logger The pino logger instance.
 * @param {function} getMessage The function to retrieve a message from the store.
 * @returns {object} The extended socket object.
 */
export const makeNewsletterSocket = (sock, logger, getMessage) => {
  const { authState, signalRepository, query, generateMessageTag } = sock;
  const encoder = new TextEncoder();

  const newsletterQuery = async (jid, type, content) =>
    query({
      tag: 'iq',
      attrs: {
        id: generateMessageTag(),
        type,
        xmlns: 'newsletter',
        to: jid,
      },
      content,
    });

  const newsletterWMexQuery = async (jid, query_id, content = {}) => {
    const result = await query({
      tag: 'iq',
      attrs: {
        id: generateMessageTag(),
        type: 'get',
        xmlns: 'w:mex',
        to: S_WHATSAPP_NET,
      },
      content: [
        {
          tag: 'query',
          attrs: { query_id },
          content: encoder.encode(
            JSON.stringify({ variables: { newsletter_id: jid, ...content } })
          ),
        },
      ],
    });
    assertNoWMexErrors(result);
    return result;
  };

  const parseFetchedUpdates = async (node, type) => {
    let child;
    if (type === 'messages') {
      child = getBinaryNodeChild(node, 'messages');
    } else {
      const parent = getBinaryNodeChild(node, 'message_updates');
      child = getBinaryNodeChild(parent, 'messages');
    }

    if (!child) return [];

    const results = await Promise.all(
      getAllBinaryNodeChildren(child).map(async (messageNode) => {
        try {
          messageNode.attrs.from = child?.attrs.jid;

          const views = getBinaryNodeChild(messageNode, 'views_count')?.attrs
            ?.count;
          const reactionNode = getBinaryNodeChild(messageNode, 'reactions');
          const reactions = getBinaryNodeChildren(reactionNode, 'reaction').map(
            ({ attrs }) => ({
              count: +attrs.count,
              code: attrs.code,
            })
          );

          const data = {
            server_id: messageNode.attrs.server_id,
            views: views ? +views : undefined,
            reactions,
          };

          if (type === 'messages') {
            const me = authState?.creds?.me;
            if (!me?.id) {
              throw new Error('Not logged in: authState.creds.me is missing');
            }
            const { fullMessage: message, decrypt } = await decryptMessageNode(
              messageNode,
              me.id,
              me.lid || '',
              signalRepository,
              logger,
              getMessage
            );
            await decrypt();
            data.message = message;
          }
          return data;
        } catch (err) {
          // එක් message එකක් fail වුණාට අනෙක් ඒවාට බලපාන්නේ නෑ
          logger?.error?.(
            { err, server_id: messageNode?.attrs?.server_id },
            '[newsletter] Failed to parse fetched message'
          );
          return null;
        }
      })
    );

    return results.filter(Boolean);
  };

  const newsletterMethods = {
    subscribeNewsletterUpdates: async (jid) => {
      const result = await newsletterQuery(jid, 'set', [
        { tag: 'live_updates', attrs: {}, content: [] },
      ]);
      return getBinaryNodeChild(result, 'live_updates')?.attrs;
    },
    newsletterReactionMode: async (jid, mode) => {
      await newsletterWMexQuery(jid, QueryIds.JOB_MUTATION, {
        updates: { settings: { reaction_codes: { value: mode } } },
      });
    },
    newsletterUpdateDescription: async (jid, description) => {
      await newsletterWMexQuery(jid, QueryIds.JOB_MUTATION, {
        updates: { description: description || '', settings: null },
      });
    },
    newsletterUpdateName: async (jid, name) => {
      await newsletterWMexQuery(jid, QueryIds.JOB_MUTATION, {
        updates: { name, settings: null },
      });
    },
    newsletterUpdatePicture: async (jid, content) => {
      const { img } = await generateProfilePicture(content);
      await newsletterWMexQuery(jid, QueryIds.JOB_MUTATION, {
        updates: { picture: img.toString('base64'), settings: null },
      });
    },
    newsletterRemovePicture: async (jid) => {
      await newsletterWMexQuery(jid, QueryIds.JOB_MUTATION, {
        updates: { picture: '', settings: null },
      });
    },
    newsletterUnfollow: async (jid) =>
      newsletterWMexQuery(jid, QueryIds.UNFOLLOW),
    newsletterFollow: async (jid) => newsletterWMexQuery(jid, QueryIds.FOLLOW),
    newsletterUnmute: async (jid) => newsletterWMexQuery(jid, QueryIds.UNMUTE),
    newsletterMute: async (jid) => newsletterWMexQuery(jid, QueryIds.MUTE),
    newsletterCreate: async (name, description, picture) => {
      await query({
        tag: 'iq',
        attrs: {
          to: S_WHATSAPP_NET,
          xmlns: 'tos',
          id: generateMessageTag(),
          type: 'set',
        },
        content: [
          { tag: 'notice', attrs: { id: '20601218', stage: '5' }, content: [] },
        ],
      });
      const result = await newsletterWMexQuery(undefined, QueryIds.CREATE, {
        input: {
          name,
          description: description ?? null,
          picture: picture
            ? (await generateProfilePicture(picture)).img.toString('base64')
            : null,
          settings: { reaction_codes: { value: 'ALL' } },
        },
      });
      return extractNewsletterMetadata(result, true);
    },
    newsletterMetadata: async (type, key, role) => {
      if (!type || !key) {
        throw new Error('newsletterMetadata: "type" and "key" are required');
      }
      const result = await newsletterWMexQuery(undefined, QueryIds.METADATA, {
        input: { key, type: type.toUpperCase(), view_role: role || 'GUEST' },
        fetch_viewer_metadata: true,
        fetch_full_image: true,
        fetch_creation_time: true,
      });
      return extractNewsletterMetadata(result, false);
    },
    newsletterAdminCount: async (jid) => {
      const result = await newsletterWMexQuery(jid, QueryIds.ADMIN_COUNT);
      const buff = getResultText(result);
      if (!buff) {
        console.warn(
          '[newsletterAdminCount] No content found for admin count result.'
        );
        return 0;
      }
      try {
        return JSON.parse(buff).data?.[XWAPaths.ADMIN_COUNT]?.admin_count || 0;
      } catch (e) {
        console.error(
          '[newsletterAdminCount] Failed to parse JSON for admin count:',
          e
        );
        return 0;
      }
    },
    newsletterChangeOwner: async (jid, user) =>
      newsletterWMexQuery(jid, QueryIds.CHANGE_OWNER, { user_id: user }),
    newsletterDemote: async (jid, user) =>
      newsletterWMexQuery(jid, QueryIds.DEMOTE, { user_id: user }),
    newsletterDelete: async (jid) => newsletterWMexQuery(jid, QueryIds.DELETE),
    newsletterReactMessage: async (jid, server_id, code) => {
      await query({
        tag: 'message',
        attrs: {
          to: jid,
          ...(!code ? { edit: '7' } : {}),
          type: 'reaction',
          server_id,
          id: generateMessageID(),
        },
        content: [{ tag: 'reaction', attrs: code ? { code } : {} }],
      });
    },
    newsletterFetchMessages: async (type, key, count = 20, after) => {
      const result = await newsletterQuery(S_WHATSAPP_NET, 'get', [
        {
          tag: 'messages',
          attrs: {
            type,
            ...(type === 'invite' ? { key } : { jid: key }),
            count: count.toString(),
            after: after?.toString() || '100',
          },
        },
      ]);
      return await parseFetchedUpdates(result, 'messages');
    },
    newsletterFetchUpdates: async (jid, count = 20, after, since) => {
      const result = await newsletterQuery(jid, 'get', [
        {
          tag: 'message_updates',
          attrs: {
            count: count.toString(),
            after: after?.toString() || '100',
            since: since?.toString() || '0',
          },
        },
      ]);
      return await parseFetchedUpdates(result, 'updates');
    },
  };

  // `{ ...sock }` වෙනුවට property descriptors copy කිරීම.
  // එවිට `sock.user` වැනි getters live ලෙසම පවතී (stale නොවේ).
  const extended = Object.defineProperties(
    {},
    Object.getOwnPropertyDescriptors(sock)
  );
  return Object.assign(extended, newsletterMethods);
};
