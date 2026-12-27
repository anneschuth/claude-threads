/**
 * `send_dm`: direct-message a member of the bot's channel.
 *
 * The flow rests on six gates, in order:
 *   1. Shape: recipient and message are non-empty, message is under cap.
 *   2. Resolve: look up the recipient's user id via the platform API.
 *   3. Self-DM: refuse to DM the bot itself (catches confused calls).
 *   4. Membership: recipient must be a current member of the bot's
 *      channel (cached for 60s — channel members rarely change mid-session).
 *   5. Rate limit: at most 3 DMs per recipient per session. The counter
 *      is bumped optimistically before the prompt and rolled back on
 *      deny / timeout / send failure, so two parallel calls to the same
 *      recipient can't both pass step 5 and double-spend the budget.
 *   6. Permission: a per-recipient interactive prompt the first time the
 *      session DMs each user. ✅ promotes to "no further prompts for THIS
 *      recipient" but DM count still applies. An in-flight set prevents
 *      a parallel second call to the same recipient from posting a
 *      duplicate prompt while the first is still pending.
 * All errors are returned as { ok: false, reason } so Claude can react.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpPlatformApi } from '../../platform/mcp-platform-api.js';
import { formatPermissionDetails } from '../../operations/tool-formatters/index.js';
import { mcpLogger } from '../../utils/logger.js';
import { awaitReactionDecision, permissionOptions, promptOutcome, reportPrompt, safeUpdatePost, type NotifyPrompt } from '../reaction-prompt.js';
import {
  NOTIFY_PROMPT,
  PERMISSION_ALLOW_ALL,
  PERMISSION_TIMEOUT_MS,
  PLATFORM_CHANNEL_ID,
  PLATFORM_THREAD_ID,
  PLATFORM_TYPE,
  SESSION_OWNER_USERNAME,
  getApi,
} from '../server-env.js';
import { registerJsonTool } from './register.js';

// send_dm state.
//
// All three pieces are scoped to the lifetime of this MCP child (= one
// claude-threads session). They reset implicitly when the session ends
// because the MCP child exits with it. Persisting across sessions would
// be the wrong default — a session boundary is a meaningful "fresh start"
// for the user's intent.
const SEND_DM_PER_RECIPIENT_LIMIT = 3;
const SEND_DM_MEMBER_CACHE_TTL_MS = 60_000;
const SEND_DM_MAX_MESSAGE_CHARS = 4000;
const sendDmCounts = new Map<string, number>();
const sendDmAllowedRecipients = new Set<string>();
// Recipients currently being prompted. Prevents a parallel second call
// to the same recipient from posting a duplicate prompt while the first
// is still waiting on a reaction. MCP serializes per-call but Claude can
// fan out parallel tool_use blocks; without this guard they'd race past
// the `allowedRecipients.has()` check.
const sendDmInFlightPrompts = new Set<string>();
let sendDmMemberCache: { channelId: string; members: Set<string>; expiresAt: number } | null = null;
let sendDmChannelLabel: string | null = null;

const sendDmInputSchema = {
  recipient: z
    .string()
    .describe(
      "Recipient identifier. Mattermost: a username (with or without leading @). " +
        "Slack: a user ID (e.g. 'U0123ABC' or '<@U0123ABC>'). The recipient must be a " +
        "current member of the bot's channel.",
    ),
  message: z
    .string()
    .describe('Message body to send as a DM. Bot prepends an attribution prefix.'),
};

export interface SendDmResult {
  ok: boolean;
  postId?: string;
  reason?: string;
}

export interface SendDmHandlerConfig {
  api: McpPlatformApi;
  platformType: string;
  botChannelId: string;
  /** Username of the session starter — used in the attribution prefix. */
  sessionOwnerUsername: string;
  /** Thread the prompt should land in. Same as PLATFORM_THREAD_ID for
   *  in-session calls; the MCP child wires this through to keep the
   *  permission-prompt UX bound to the session's own thread. */
  threadId?: string;
  /** Timeout for the per-recipient permission prompt. */
  promptTimeoutMs: number;
  /** See PermissionHandlerConfig.notifyPrompt. */
  notifyPrompt?: NotifyPrompt;
  /** See PermissionHandlerConfig.signal. */
  signal?: AbortSignal;
  /**
   * State plumbing: a per-MCP-child Map<recipient, count> for the rate
   * limit, a Set<recipient> for the allow-all promotion, and a
   * member-cache slot (passed by reference so calls share it). All three
   * are injected so unit tests can assert on them without mutating the
   * module-level state.
   */
  counts: Map<string, number>;
  allowedRecipients: Set<string>;
  /**
   * Offer ✅ "allow all DMs to this recipient" (default true). When false the
   * prompt offers only 👍 / 👎, and a ✅ that arrives anyway allows this DM only.
   */
  allowAllReaction?: boolean;
  /** Recipients with a permission prompt currently awaiting a reaction.
   *  Used to short-circuit duplicate prompts when Claude fans out parallel
   *  send_dm tool_use blocks to the same recipient. */
  inFlightPrompts: Set<string>;
  memberCache: { value: { channelId: string; members: Set<string>; expiresAt: number } | null };
  /** Single-slot cache for the bot-channel display label. Mutated by
   *  resolveChannelLabel so a session pays the channel-info lookup once. */
  channelLabelCache: { value: string | null };
  perRecipientLimit: number;
  memberCacheTtlMs: number;
  maxMessageChars: number;
  now?: () => number;
}

export async function handleSendDmWith(
  args: { recipient: string; message: string },
  cfg: SendDmHandlerConfig,
): Promise<SendDmResult> {
  if (!cfg.api.resolveRecipient || !cfg.api.sendDirectMessage || !cfg.api.getChannelMembers) {
    return { ok: false, reason: 'this platform does not support direct messages' };
  }
  if (!cfg.botChannelId) {
    return { ok: false, reason: 'platform channel not configured' };
  }

  // 1. Shape.
  const recipientArg = (args.recipient ?? '').trim();
  if (recipientArg.length === 0) {
    return { ok: false, reason: 'recipient must be a non-empty string' };
  }
  if (typeof args.message !== 'string' || args.message.trim().length === 0) {
    return { ok: false, reason: 'message must be a non-empty string' };
  }
  if (args.message.length > cfg.maxMessageChars) {
    return {
      ok: false,
      reason: `message exceeds ${cfg.maxMessageChars}-character cap (${args.message.length} chars supplied)`,
    };
  }

  // 2. Resolve recipient.
  const resolved = await cfg.api.resolveRecipient(recipientArg);
  if (!resolved) {
    return { ok: false, reason: `could not resolve recipient '${recipientArg}'` };
  }

  // 3. Self-DM guard. The bot DMing itself doesn't actually do anything
  // useful and would confuse the per-recipient counters.
  let botUserId: string;
  try {
    botUserId = await cfg.api.getBotUserId();
  } catch (err) {
    return {
      ok: false,
      reason: `could not verify bot identity: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (resolved.id === botUserId) {
    return { ok: false, reason: 'cannot send a DM to the bot itself' };
  }

  // 4. Membership check (cached).
  const member = await isRecipientChannelMember(resolved.id, cfg);
  if (!member.ok) return { ok: false, reason: member.reason };

  // 5. Rate limit.
  //
  // Increment optimistically *before* the prompt so two parallel calls
  // to the same recipient can't both observe the same `sentSoFar` and
  // double-spend the budget. We roll back on any failure (deny, timeout,
  // send error). The window between increment and rollback is
  // bounded by the prompt timeout, never visible to Claude (we hold the
  // promise until rollback or success), and short enough that user
  // intent stays coherent.
  const sentSoFar = cfg.counts.get(resolved.id) ?? 0;
  if (sentSoFar >= cfg.perRecipientLimit) {
    return {
      ok: false,
      reason: `rate-limited: already sent ${sentSoFar} DM${sentSoFar === 1 ? '' : 's'} to this recipient in this session (limit ${cfg.perRecipientLimit})`,
    };
  }
  cfg.counts.set(resolved.id, sentSoFar + 1);
  // Rollback helper: must be called on every failure path below to
  // prevent failed sends from burning the budget.
  const rollbackCounter = (): void => {
    const current = cfg.counts.get(resolved.id) ?? 0;
    if (current > 0) cfg.counts.set(resolved.id, current - 1);
  };

  // 6. Per-recipient permission prompt.
  if (!cfg.allowedRecipients.has(resolved.id)) {
    // In-flight guard: if another tool_use block is already prompting
    // for this recipient, refuse the duplicate. The first prompt's
    // outcome will apply; this call would otherwise post a second
    // prompt the user has to dismiss separately.
    if (cfg.inFlightPrompts.has(resolved.id)) {
      rollbackCounter();
      return {
        ok: false,
        reason: 'a permission prompt for this recipient is already pending — wait for it to resolve before retrying',
      };
    }

    cfg.inFlightPrompts.add(resolved.id);
    let decision: DmDecision;
    try {
      decision = await promptForDmPermission(resolved.id, resolved.username, args.message, cfg);
    } finally {
      cfg.inFlightPrompts.delete(resolved.id);
    }
    if (decision === 'deny') {
      rollbackCounter();
      return { ok: false, reason: 'user denied this DM' };
    }
    if (decision === 'timeout') {
      rollbackCounter();
      return { ok: false, reason: 'permission prompt timed out' };
    }
    if (decision === 'cancelled') {
      rollbackCounter();
      return { ok: false, reason: 'the turn was interrupted before the user answered' };
    }
    if (decision === 'error') {
      rollbackCounter();
      return { ok: false, reason: 'permission prompt failed; refusing to send' };
    }
    if (decision === 'allow-all') {
      cfg.allowedRecipients.add(resolved.id);
    }
    // 'allow-once' falls through without persisting.
  }

  // Build attribution prefix and send.
  const channelLabel = await resolveChannelLabel(cfg);
  const prefix = buildAttributionPrefix(cfg.sessionOwnerUsername, channelLabel);
  const fullMessage = `${prefix}\n\n${args.message}`;

  let postId: string;
  try {
    const result = await cfg.api.sendDirectMessage(resolved.id, fullMessage);
    postId = result.postId;
  } catch (err) {
    rollbackCounter();
    const reason = err instanceof Error ? err.message : String(err);
    mcpLogger.warn(`send_dm failed: ${reason}`);
    return { ok: false, reason };
  }

  return { ok: true, postId };
}

interface MembershipOk { ok: true }
interface MembershipErr { ok: false; reason: string }

async function isRecipientChannelMember(
  recipientUserId: string,
  cfg: SendDmHandlerConfig,
): Promise<MembershipOk | MembershipErr> {
  const now = cfg.now ?? Date.now;
  const cache = cfg.memberCache.value;
  if (cache && cache.channelId === cfg.botChannelId && cache.expiresAt > now()) {
    if (cache.members.has(recipientUserId)) return { ok: true };
    return {
      ok: false,
      reason: 'recipient is not a member of the bot channel — only channel members can be DMed',
    };
  }

  // Cache miss or expired.
  if (!cfg.api.getChannelMembers) {
    return { ok: false, reason: 'platform does not expose channel members' };
  }
  const members = await cfg.api.getChannelMembers(cfg.botChannelId);
  if (members === null) {
    return { ok: false, reason: 'could not fetch channel members' };
  }
  const set = new Set(members);
  cfg.memberCache.value = {
    channelId: cfg.botChannelId,
    members: set,
    expiresAt: now() + cfg.memberCacheTtlMs,
  };
  if (set.has(recipientUserId)) return { ok: true };
  return {
    ok: false,
    reason: 'recipient is not a member of the bot channel — only channel members can be DMed',
  };
}

type DmDecision = 'allow-once' | 'allow-all' | 'deny' | 'timeout' | 'cancelled' | 'error';

async function promptForDmPermission(
  recipientId: string,
  recipientUsername: string | null,
  text: string,
  cfg: SendDmHandlerConfig,
): Promise<DmDecision> {
  const now = cfg.now ?? Date.now;
  const formatter = cfg.api.getFormatter();
  const recipientLabel = recipientUsername ? `@${recipientUsername}` : recipientId;
  const allowAllReaction = cfg.allowAllReaction ?? true;
  const message =
    `⚠️ ${formatter.formatBold('Permission requested')}\n\n` +
    `claude-threads wants to send this DM to ${formatter.formatBold(recipientLabel)}:\n\n` +
    `${formatPermissionDetails(text, formatter)}\n` +
    (allowAllReaction ? `👍 Allow once | ✅ Allow all DMs to this recipient | 👎 Deny` : `👍 Allow once | 👎 Deny`);

  const options = permissionOptions(allowAllReaction, 'Allow all DMs to this recipient');
  let post: { id: string };
  let botUserId: string;
  try {
    botUserId = await cfg.api.getBotUserId();
    post = await cfg.api.createInteractivePost(message, options.map((o) => o.reaction), cfg.threadId);
  } catch (err) {
    mcpLogger.error(`send_dm prompt failed: ${err}`);
    return 'error';
  }

  const closePrompt = reportPrompt(cfg.notifyPrompt, {
    postId: post.id, text: message, options, expiresAt: now() + cfg.promptTimeoutMs,
  });
  const decision = await awaitReactionDecision(cfg.api, post.id, botUserId, cfg.promptTimeoutMs, now, cfg.signal).catch((err) => {
    closePrompt(message, 'cancelled');
    throw err;
  });
  const showOutcome = async (text: string): Promise<void> => {
    closePrompt(text, promptOutcome(decision));
    await safeUpdatePost(cfg.api, post.id, text);
  };
  switch (decision.kind) {
    case 'timeout':
      await showOutcome(`⏱️ ${formatter.formatBold('Timed out')} — DM to ${recipientLabel} not sent`);
      return 'timeout';
    case 'cancelled':
      await showOutcome(`⏸️ ${formatter.formatBold('Interrupted')} — DM to ${recipientLabel} not sent`);
      return 'cancelled';
    case 'approve':
      await showOutcome(`✅ ${formatter.formatBold('Allowed')} by ${formatter.formatUserMention(decision.username)} — sending DM to ${recipientLabel}`);
      return 'allow-once';
    case 'allow-all':
      if (!allowAllReaction) {
        // With allowAllReaction off, a ✅ that arrives anyway allows this DM only.
        await showOutcome(`✅ ${formatter.formatBold('Allowed')} by ${formatter.formatUserMention(decision.username)} — sending DM to ${recipientLabel}`);
        return 'allow-once';
      }
      await showOutcome(`✅ ${formatter.formatBold('Allow all')} by ${formatter.formatUserMention(decision.username)} — DMs to ${recipientLabel} won't prompt again this session`);
      return 'allow-all';
    case 'deny':
      await showOutcome(`❌ ${formatter.formatBold('Denied')} by ${formatter.formatUserMention(decision.username)}`);
      return 'deny';
  }
}

/** Resolve the bot channel's display name. Cached per-cfg via
 *  `channelLabelCache` (a single-slot cache passed by reference) so a
 *  long-running session pays the lookup once. Falls back to the channel
 *  id when the platform doesn't expose a name. */
async function resolveChannelLabel(cfg: SendDmHandlerConfig): Promise<string> {
  const slot = cfg.channelLabelCache;
  if (slot.value !== null) return slot.value;
  if (!cfg.api.getChannelInfo) {
    slot.value = cfg.botChannelId;
    return slot.value;
  }
  const info = await cfg.api.getChannelInfo(cfg.botChannelId);
  slot.value = info?.name ? `#${info.name}` : cfg.botChannelId;
  return slot.value;
}

function buildAttributionPrefix(ownerUsername: string, channelLabel: string): string {
  // Shape designed to be unmistakable to a human reader:
  // - opens with a marker recipients quickly recognize
  // - names the session starter so the recipient can complain to them
  // - names the channel so the recipient knows where the session lives
  // - names the bot so they can mute / report it if needed
  if (ownerUsername) {
    return `_(automated message via claude-threads, on behalf of @${ownerUsername} from ${channelLabel})_`;
  }
  return `_(automated message via claude-threads from ${channelLabel})_`;
}

async function handleSendDm(
  args: { recipient: string; message: string },
  signal?: AbortSignal,
): Promise<SendDmResult> {
  return handleSendDmWith(args, {
    api: getApi(),
    platformType: PLATFORM_TYPE,
    botChannelId: PLATFORM_CHANNEL_ID,
    sessionOwnerUsername: SESSION_OWNER_USERNAME,
    threadId: PLATFORM_THREAD_ID || undefined,
    promptTimeoutMs: PERMISSION_TIMEOUT_MS,
    notifyPrompt: NOTIFY_PROMPT,
    signal,
    counts: sendDmCounts,
    allowedRecipients: sendDmAllowedRecipients,
    allowAllReaction: PERMISSION_ALLOW_ALL,
    inFlightPrompts: sendDmInFlightPrompts,
    memberCache: { get value() { return sendDmMemberCache; }, set value(v) { sendDmMemberCache = v; } },
    channelLabelCache: { get value() { return sendDmChannelLabel; }, set value(v) { sendDmChannelLabel = v; } },
    perRecipientLimit: SEND_DM_PER_RECIPIENT_LIMIT,
    memberCacheTtlMs: SEND_DM_MEMBER_CACHE_TTL_MS,
    maxMessageChars: SEND_DM_MAX_MESSAGE_CHARS,
  });
}

export function registerSendDm(server: McpServer): void {
  registerJsonTool(server, 'send_dm',
    "Send a direct message to a member of the bot's channel. Use this when the user " +
      'asks to ping someone in private (a status update, a notification, a result they want as a DM). ' +
      'The recipient must be a current member of the bot channel. The first DM to each recipient ' +
      'in a session triggers a permission prompt in the bot channel; ✅ allow-all promotes that ' +
      'specific recipient to no-prompt for the rest of the session. ' +
      'Hard limit: 3 DMs per recipient per session. The bot prepends an attribution line so ' +
      'recipients can see the DM came from a session and who started it. ' +
      'Returns { ok: true, postId } on success or { ok: false, reason } on failure (denied, ' +
      'rate-limited, recipient not in channel, etc.).',
    sendDmInputSchema,
    async ({ recipient, message }, signal) => handleSendDm({ recipient, message }, signal));
}
