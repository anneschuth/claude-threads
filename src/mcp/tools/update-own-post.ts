/**
 * `update_own_post`: edit a post the bot itself authored.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpPlatformApi, McpPost } from '../../platform/mcp-platform-api.js';
import { isDcmThreadId } from '../../platform/utils.js';
import { mcpLogger } from '../../utils/logger.js';
import { PLATFORM_CHANNEL_ID, PLATFORM_THREAD_ID, PLATFORM_TYPE, PLATFORM_URL, getApi } from '../server-env.js';
import { registerJsonTool } from './register.js';
import { resolvePostFromUrl } from './resolve-post.js';

const updateOwnPostInputSchema = {
  url: z
    .string()
    .describe(
      'Permalink URL to a post the bot itself authored. Updating posts authored by anyone else is rejected.',
    ),
  message: z
    .string()
    .describe('New message body. Replaces the existing post text in full.'),
};

export interface UpdateOwnPostResult {
  ok: boolean;
  reason?: string;
}

export interface UpdateOwnPostHandlerConfig {
  api: McpPlatformApi;
  platformUrl: string;
  platformType: string;
  channelId: string;
  /** The session's own thread; the only one whose posts may be edited. */
  sessionThreadId: string;
}

/** Whether the post belongs to this session. In direct channel mode the channel is the session. */
function isInSession(post: McpPost, cfg: UpdateOwnPostHandlerConfig): boolean {
  if (post.channelId !== cfg.channelId) return false;
  if (isDcmThreadId(cfg.sessionThreadId)) return true;
  return cfg.sessionThreadId !== '' && (post.threadRootId ?? post.id) === cfg.sessionThreadId;
}

export async function handleUpdateOwnPostWith(
  args: { url: string; message: string },
  cfg: UpdateOwnPostHandlerConfig,
): Promise<UpdateOwnPostResult> {
  if (typeof args.message !== 'string' || args.message.length === 0) {
    return { ok: false, reason: 'message must be a non-empty string' };
  }

  const resolved = await resolvePostFromUrl(args.url, cfg);
  if (!resolved.ok) return { ok: false, reason: resolved.reason };

  // Author check — the load-bearing guard. Without it, this tool would let
  // Claude rewrite anyone's message via a permalink they happen to have.
  let botUserId: string;
  try {
    botUserId = await cfg.api.getBotUserId();
  } catch (err) {
    return {
      ok: false,
      reason: `could not verify bot identity: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (resolved.post.userId !== botUserId) {
    return {
      ok: false,
      reason: 'can only edit posts authored by the bot itself',
    };
  }

  // The same bot account posts for every session, and nobody approves this
  // tool, so the edit stays inside the thread it was asked in.
  if (!isInSession(resolved.post, cfg)) {
    return { ok: false, reason: 'can only edit posts in the current session thread' };
  }

  // The bot puts its own reactions on everything that asks a person something.
  // That text is what they decide on, so it stays what the bot wrote.
  if (!resolved.post.reactedBy || resolved.post.reactedBy.includes(botUserId)) {
    return { ok: false, reason: 'cannot edit a post that asks for a reaction' };
  }

  try {
    await cfg.api.updatePost(resolved.post.id, args.message);
    return { ok: true };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    mcpLogger.warn(`update_own_post failed: ${reason}`);
    return { ok: false, reason };
  }
}

async function handleUpdateOwnPost(args: { url: string; message: string }): Promise<UpdateOwnPostResult> {
  return handleUpdateOwnPostWith(args, {
    api: getApi(),
    platformUrl: PLATFORM_URL,
    platformType: PLATFORM_TYPE,
    channelId: PLATFORM_CHANNEL_ID,
    sessionThreadId: PLATFORM_THREAD_ID,
  });
}

export function registerUpdateOwnPost(server: McpServer): void {
  registerJsonTool(server, 'update_own_post',
    'Edit a post the bot itself authored, given its permalink. Useful for posting a "working on ' +
      'it..." placeholder and rewriting it as the answer arrives. Only posts in the current session ' +
      'thread; refuses posts authored by anyone else and posts that ask for a reaction. Returns { ok: true } on success or { ok: false, reason } on failure.',
    updateOwnPostInputSchema,
    async ({ url, message }) => handleUpdateOwnPost({ url, message }));
}
