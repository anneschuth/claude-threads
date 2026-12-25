/**
 * Shared builder for the cross-cutting `ClaudeCliOptions` fields that every
 * Claude restart site needs identical wiring for. Lives in `src/claude/` so
 * it sits alongside `ClaudeCli` itself, and so callers in different layers
 * (operations/commands, operations/worktree, session/lifecycle) can all use
 * it without circular imports.
 *
 * Why this exists: there are FIVE places in the codebase that construct a
 * `ClaudeCli` (start session, resume session, !cd, !permissions interactive,
 * !worktree create / switch). Each of them must thread `uploadDir` and
 * `outboundFiles` through, or `send_file` silently breaks. Forgot two of
 * them in the original PR (#361 worktree paths) and only caught it during
 * manual testing — exactly the failure mode this helper exists to prevent.
 *
 * Callers pass the small set of cross-cutting primitives they have access
 * to (chromeEnabled, permissionTimeoutMs, ops); the helper derives
 * uploadDir / outboundFiles / account from `session` itself.
 */

import type { ClaudeCliOptions, ClaudeCliAccount } from './cli.js';
import type { ClaudeAccount } from '../config/types.js';
import { isDcmThreadId, resolveApprovals } from '../platform/utils.js';
import type { Session } from '../session/types.js';
import { getSessionUploadDir } from '../operations/streaming/index.js';
import type { ResolvedMemoryConfig } from '../config/index.js';
import type { SpendLimits } from '../config/types.js';
import { grantBudgetIfExhausted, remainingBudget } from '../session/budget.js';

export interface RestartContext {
  chromeEnabled: boolean;
  permissionTimeoutMs?: number;
  /**
   * The subset of SessionContext.ops that yields the agent-tool gates, the
   * budget and the pooled account. REQUIRED so a respawn can't silently drop
   * any of them — the same hazard class this module exists for.
   */
  ops: AgentFeatureOps & SpendLimitOps & AccountOps;
}

/** The SessionContext.ops subset that yields the budget for a respawn. */
export interface SpendLimitOps {
  getSpendLimits(): SpendLimits;
}

/** The SessionContext.ops subset that looks up the session's pooled account. */
export interface AccountOps {
  getClaudeAccount(accountId: string): ClaudeAccount | undefined;
}

/** The SessionContext.ops subset sessionAgentFeatures needs. */
export interface AgentFeatureOps {
  getPlatformMemoryConfig(platformId: string): ResolvedMemoryConfig;
  isRoutinesEnabled(platformId: string): boolean;
  isWatchesEnabled(platformId: string): boolean;
}

/**
 * Compute the agent-feature tool gates for a session spawn/respawn: which
 * agent-initiated MCP tools (remember_fact, propose_routine, …) the child
 * may register. Advisory — the bot re-checks per bridge request — but keep
 * it truthful so disabled features' tools never appear in the model's list.
 */
export function sessionAgentFeatures(
  session: { platformId: string; threadId: string; unattended?: boolean },
  ops: AgentFeatureOps,
): NonNullable<ClaudeCliOptions['agentFeatures']> {
  const memory = ops.getPlatformMemoryConfig(session.platformId);
  return {
    memoryChannel: memory.enabled && memory.channelLayer,
    routines: ops.isRoutinesEnabled(session.platformId),
    watches: ops.isWatchesEnabled(session.platformId),
    unattended: session.unattended === true,
    // Watches cannot be CREATED in DCM — don't offer a tool that can only be
    // refused (list_* stays useful, so the feature flags stay).
    dcm: isDcmThreadId(session.threadId),
  };
}

/**
 * Platform MCP config with approvals scoping applied. Every CLI respawn path
 * must use this instead of a raw `getMcpConfig()`: scoping must survive
 * respawns (!cd, !permissions, worktrees, plugin install/uninstall) — and a
 * respawn is also the moment a later `!invite` actually reaches the approval
 * set.
 */
export function scopedMcpConfig(session: Session): ReturnType<Session['platform']['getMcpConfig']> {
  const platformMcpConfig = session.platform.getMcpConfig();
  if (resolveApprovals(session.platform.approvals, isDcmThreadId(session.threadId)) === 'owner') {
    platformMcpConfig.allowedUsers = Array.from(session.sessionAllowedUsers);
  }
  return platformMcpConfig;
}

/**
 * The account a respawn must keep using: the session's history lives under that
 * account's HOME. Undefined in single-account mode.
 */
function sessionAccount(session: Session, ops: AccountOps): ClaudeCliAccount | undefined {
  const account = session.claudeAccountId ? ops.getClaudeAccount(session.claudeAccountId) : undefined;
  return account && { id: account.id, home: account.home, apiKey: account.apiKey };
}

export function buildRestartCliOptions(
  session: Session,
  ctx: RestartContext,
): Partial<ClaudeCliOptions> & Pick<ClaudeCliOptions, 'agentFeatures' | 'maxBudgetUsd'> {
  const platformMcpConfig = scopedMcpConfig(session);
  // Claude cannot run a command once its budget is gone, so whoever caused this
  // respawn is a person.
  grantBudgetIfExhausted(session);
  return {
    threadId: session.threadId,
    chrome: ctx.chromeEnabled,
    platformConfig: platformMcpConfig,
    logSessionId: session.sessionId,
    permissionTimeoutMs: ctx.permissionTimeoutMs,
    account: sessionAccount(session, ctx.ops),
    uploadDir: getSessionUploadDir(session.platformId, session.threadId),
    outboundFiles: platformMcpConfig.outboundFiles,
    sessionOwnerUsername: session.startedBy,
    // The bridge is session-scoped and survives respawns: the new MCP child
    // must reconnect to the same socket.
    decisionBridgePath: session.decisionBridge?.path,
    agentFeatures: sessionAgentFeatures(session, ctx.ops),
    maxBudgetUsd: remainingBudget(session, ctx.ops.getSpendLimits()),
  };
}
