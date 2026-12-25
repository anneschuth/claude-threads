/**
 * `react_to_post`: add a reaction to a post the bot can already see.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpPlatformApi, McpPost } from '../../platform/mcp-platform-api.js';
import { isDcmThreadId } from '../../platform/utils.js';
import { mcpLogger } from '../../utils/logger.js';
import { PLATFORM_CHANNEL_ID, PLATFORM_THREAD_ID, PLATFORM_TYPE, PLATFORM_URL, getApi } from '../server-env.js';
import { registerJsonTool } from './register.js';
import { resolvePostFromUrl, type ResolvedPostResult } from './resolve-post.js';

const reactToPostInputSchema = {
  url: z
    .string()
    .optional()
    .describe(
      'Permalink URL to a post the bot can already see (its own channel, or a public channel on the same instance). '
      + 'Omit to react to the most recent message in the current session thread (e.g. to acknowledge the message '
      + 'that triggered the current task) — this is the common case and does NOT default to the thread root.',
    ),
  emoji: z
    .string()
    .describe(
      "Emoji name without colons, e.g. 'white_check_mark', '+1', 'eyes'. Platform-specific vocabulary applies.",
    ),
};

/**
 * Permissive emoji-name shape. We don't validate against the platform's
 * actual emoji vocabulary — that would mean shipping (and updating) an
 * emoji set per platform. Anything that survives this regex gets sent to
 * the platform; if it's not a real emoji name, the platform's own error
 * message is surfaced as `reason` and Claude can correct itself.
 *
 * The regex itself exists to keep accidental garbage (URLs pasted into
 * the wrong field, code fragments, control characters) from reaching the
 * API at all.
 */
const EMOJI_NAME_RE = /^[a-z0-9_+-]{1,64}$/i;

export interface ReactToPostResult {
  ok: boolean;
  reason?: string;
}

export interface ReactToPostHandlerConfig {
  api: McpPlatformApi;
  platformUrl: string;
  platformType: string;
  channelId: string;
  /** The bot's current session thread id (Mattermost root_id / Slack thread_ts). */
  sessionThreadId: string;
}

/**
 * Resolve "the most recent message in the current session thread" — used when
 * `react_to_post` is called without a url. Reuses the same `readThread` call
 * `list_thread` makes (oldest-first; last element is the newest message), so
 * no per-message permalink needs to be threaded through message content.
 *
 * Deliberately does NOT pass `limit: 1` through to `readThread`: Mattermost's
 * `limit` takes the newest N (slice from the end), but Slack's
 * `conversations.replies` applies `limit` from the thread root forward, so
 * `limit: 1` there would return the ROOT post, not the latest reply — exactly
 * the bug this whole feature exists to avoid. Fetching the default page and
 * slicing client-side works correctly on both platforms.
 */
async function resolveLatestThreadPost(cfg: ReactToPostHandlerConfig): Promise<ResolvedPostResult> {
  if (!cfg.api.readThread) {
    return { ok: false, reason: 'this platform does not support reading threads' };
  }
  if (!cfg.sessionThreadId) {
    return { ok: false, reason: 'no session thread to react in — pass a permalink URL instead' };
  }
  if (isDcmThreadId(cfg.sessionThreadId)) {
    return {
      ok: false,
      reason: 'this session runs in direct channel mode (no thread of its own) — pass a permalink URL to the target message instead',
    };
  }
  let thread: McpPost[];
  try {
    thread = await cfg.api.readThread(cfg.sessionThreadId);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    mcpLogger.warn(`react_to_post: failed to resolve latest thread message: ${reason}`);
    return { ok: false, reason };
  }
  const latest = thread.at(-1);
  if (!latest) {
    return { ok: false, reason: 'session thread is empty — pass a permalink URL instead' };
  }
  return { ok: true, post: latest };
}

export async function handleReactToPostWith(
  args: { url?: string; emoji: string },
  cfg: ReactToPostHandlerConfig,
): Promise<ReactToPostResult> {
  if (!cfg.api.addReaction) {
    return { ok: false, reason: 'this platform does not support adding reactions' };
  }
  if (!EMOJI_NAME_RE.test(args.emoji)) {
    return {
      ok: false,
      reason: `invalid emoji name '${args.emoji}' — use names like 'white_check_mark' or '+1'`,
    };
  }

  const resolved = args.url ? await resolvePostFromUrl(args.url, cfg) : await resolveLatestThreadPost(cfg);
  if (!resolved.ok) return { ok: false, reason: resolved.reason };

  try {
    await cfg.api.addReaction(resolved.post.id, args.emoji);
    return { ok: true };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    mcpLogger.warn(`react_to_post failed: ${reason}`);
    return { ok: false, reason };
  }
}

async function handleReactToPost(args: { url?: string; emoji: string }): Promise<ReactToPostResult> {
  return handleReactToPostWith(args, {
    api: getApi(),
    platformUrl: PLATFORM_URL,
    platformType: PLATFORM_TYPE,
    channelId: PLATFORM_CHANNEL_ID,
    sessionThreadId: PLATFORM_THREAD_ID,
  });
}

export function registerReactToPost(server: McpServer): void {
  registerJsonTool(server, 'react_to_post',
    'Add an emoji reaction to a post on the chat platform. Use this to acknowledge a request ' +
      "(✅), flag something ambiguous (👀), mark a triggering message done, etc. Omit `url` to react " +
      'to the most recent message in the current session thread — the common case. The post must be ' +
      "in the bot's own channel or in a public channel on the same instance. Returns { ok: true } on " +
      'success or { ok: false, reason } on failure.',
    reactToPostInputSchema,
    async ({ url, emoji }) => handleReactToPost({ url, emoji }));
}
