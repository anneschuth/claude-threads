/**
 * A prompt post that is answered with a reaction: its options, waiting for an
 * authorized answer, and telling the bot that it opened or closed. Shared by the
 * permission prompt and the `send_dm` recipient prompt.
 */
import { isApprovalEmoji, isAllowAllEmoji, APPROVAL_EMOJIS, ALLOW_ALL_EMOJIS, DENIAL_EMOJIS } from '../utils/emoji.js';
import { mcpLogger } from '../utils/logger.js';
import type { McpPlatformApi } from '../platform/mcp-platform-api.js';
import type { PromptNotice, PromptOption, PromptOutcome } from './decision-bridge.js';

export type NotifyPrompt = (notice: PromptNotice) => Promise<void>;

/** The reactions a permission prompt offers, in display order. */
export function permissionOptions(allowAllReaction: boolean, allowAllLabel = 'Allow all'): PromptOption[] {
  const options: PromptOption[] = [
    { reaction: APPROVAL_EMOJIS[0], answer: 'allow', label: 'Allow' },
    { reaction: ALLOW_ALL_EMOJIS[0], answer: 'allow_all', label: allowAllLabel },
    { reaction: DENIAL_EMOJIS[0], answer: 'deny', label: 'Deny' },
  ];
  return allowAllReaction ? options : options.filter((o) => o.answer !== 'allow_all');
}

/**
 * Report an open permission prompt to the bot and return the matching close.
 * Neither delays the decision. The close waits for the open to be acknowledged
 * first, because each notice is its own connection and the two could otherwise
 * arrive in reverse and leave an answered prompt marked as waiting.
 */
export function reportPrompt(
  notify: NotifyPrompt | undefined,
  prompt: { postId: string; text: string; options: PromptOption[]; expiresAt: number },
): (text: string, outcome: PromptOutcome) => void {
  if (!notify) return () => {};
  const opened = notify({ kind: 'prompt_opened', input: prompt });
  return (text, outcome) => {
    void opened.then(() => notify({ kind: 'prompt_closed', input: { postId: prompt.postId, text, outcome } }));
  };
}

export function promptOutcome(decision: ReactionDecision): PromptOutcome {
  if (decision.kind === 'timeout') return 'timed_out';
  if (decision.kind === 'cancelled') return 'cancelled';
  return decision.kind === 'deny' ? 'denied' : 'allowed';
}

export type ReactionDecision =
  | { kind: 'approve' | 'allow-all' | 'deny'; username: string }
  | { kind: 'timeout' }
  | { kind: 'cancelled' };

/**
 * Wait on an interactive prompt post for an AUTHORIZED user's reaction and
 * classify it (approve / allow-all / deny — any unrecognized emoji counts
 * as deny). Unauthorized reactions are logged and the wait continues with
 * the remaining time. Never touches the post: callers own the wording of
 * the outcome update. Shared by permission_prompt and the send_dm
 * recipient prompt so the authorization loop can't drift between them.
 * An aborted `signal` ends the wait: nobody is asking anymore, so a later
 * reaction must not count.
 */
export async function awaitReactionDecision(
  api: McpPlatformApi,
  postId: string,
  botUserId: string,
  timeoutMs: number,
  now: () => number,
  signal?: AbortSignal,
): Promise<ReactionDecision> {
  if (!signal) return waitForDecision(api, postId, botUserId, timeoutMs, now);
  let onAbort = () => {};
  const cancelled = new Promise<ReactionDecision>((resolve) => {
    onAbort = () => resolve({ kind: 'cancelled' });
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([cancelled, waitForDecision(api, postId, botUserId, timeoutMs, now, signal)]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function waitForDecision(
  api: McpPlatformApi,
  postId: string,
  botUserId: string,
  timeoutMs: number,
  now: () => number,
  signal?: AbortSignal,
): Promise<ReactionDecision> {
  const startTime = now();
  while (true) {
    if (signal?.aborted) return { kind: 'cancelled' };
    const remainingTime = timeoutMs - (now() - startTime);
    if (remainingTime <= 0) return { kind: 'timeout' };

    const reaction = await api.waitForReaction(postId, botUserId, remainingTime);
    if (!reaction) return { kind: 'timeout' };

    const username = await api.getUsername(reaction.userId);
    if (!username || !api.isUserAllowed(username)) {
      // Unauthorized user - log and keep waiting
      mcpLogger.debug(`Ignoring unauthorized user: ${username || reaction.userId}, waiting for authorized user`);
      continue;
    }

    const emoji = reaction.emojiName;
    mcpLogger.debug(`Reaction ${emoji} from ${username}`);
    if (isApprovalEmoji(emoji)) return { kind: 'approve', username };
    if (isAllowAllEmoji(emoji)) return { kind: 'allow-all', username };
    return { kind: 'deny', username };
  }
}

export async function safeUpdatePost(api: McpPlatformApi, postId: string, message: string): Promise<void> {
  try {
    await api.updatePost(postId, message);
  } catch (err) {
    mcpLogger.warn(`updatePost failed (cosmetic): ${err}`);
  }
}
