/**
 * Resolve a permalink to a post, applying the scope rules.
 */
import type { McpPlatformApi, McpPost } from '../../platform/mcp-platform-api.js';
import { mcpPlatformStrategy } from '../platform-dispatch.js';

export interface ResolvedPostOk {
  ok: true;
  post: McpPost;
}
export interface ResolvedPostErr {
  ok: false;
  reason: string;
}
export type ResolvedPostResult = ResolvedPostOk | ResolvedPostErr;

export interface PermalinkResolveCfg {
  api: McpPlatformApi;
  platformUrl: string;
  platformType: string;
  channelId: string;
}

/**
 * Parse a permalink and resolve it to a McpPost using the platform's
 * scope rules. Mattermost: bot's channel ∪ any public channel on the
 * same instance. Slack: bot's channel only (Slack's API can't see other
 * channels the bot isn't a member of — we don't try).
 *
 * Errors are returned as friendly strings the tool can surface to Claude
 * unchanged.
 */
export async function resolvePostFromUrl(
  url: string,
  cfg: PermalinkResolveCfg,
): Promise<ResolvedPostResult> {
  const strategy = mcpPlatformStrategy(cfg.platformType);
  if (!strategy) {
    return {
      ok: false,
      reason: `not supported on platform '${cfg.platformType}'`,
    };
  }
  const result = await strategy.resolvePermalinkUrl(url, cfg);
  if (!result.ok) return { ok: false, reason: result.reason };
  return { ok: true, post: result.resolved.post };
}
