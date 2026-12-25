/**
 * The options a session's Claude process is spawned with.
 *
 * Starting, resuming and respawning a session all go through
 * `buildClaudeOptions`, so an option cannot reach one of them and be missing
 * from another.
 */

import type { ClaudeCliAccount, ClaudeCliOptions } from '../claude/cli.js';
import { buildAppendSystemPrompt, generateChatPlatformPrompt } from '../commands/index.js';
import type { PermissionMode } from '../config/permission-mode.js';
import type { ClaudeAccount } from '../config/types.js';
import { activeWorktreeRepoRoot, resolveSessionMemory } from '../memory/store.js';
import type { SessionContext } from '../operations/session-context/index.js';
import { getSessionUploadDir } from '../operations/streaming/index.js';
import { isDcmThreadId, resolveApprovals } from '../platform/utils.js';
import { remainingBudget } from './budget.js';
import type { Session } from './types.js';

/**
 * System prompt that gives Claude context about running in a chat platform.
 * This is appended to Claude's system prompt via --append-system-prompt.
 *
 * GENERATED from the unified command registry in src/commands/registry.ts.
 * Edit the registry to update this prompt - do not edit this constant directly.
 */
export const CHAT_PLATFORM_PROMPT = generateChatPlatformPrompt();

/** What the options are derived from. Known before the Session object exists. */
export type SessionIdentity = Pick<
  Session,
  | 'platform'
  | 'platformId'
  | 'threadId'
  | 'sessionId'
  | 'claudeSessionId'
  | 'workingDir'
  | 'startedBy'
  | 'sessionAllowedUsers'
  | 'userAttribution'
  | 'unattended'
  | 'budget'
  | 'worktreeInfo'
>;

export interface ProcessOptions {
  permissionMode: PermissionMode;
  /** Continue the conversation `claudeSessionId` instead of starting it. */
  resume: boolean;
  /** Pool account, or undefined in single-account mode. */
  account: ClaudeAccount | undefined;
  /** Socket the MCP child sends its decisions to. */
  decisionBridgePath: string | undefined;
}

type FeatureOps = Pick<
  SessionContext['ops'],
  'getPlatformMemoryConfig' | 'isRoutinesEnabled' | 'isWatchesEnabled'
>;

/** The part of SessionContext the options are read from. */
export interface ClaudeOptionsContext {
  config: Pick<SessionContext['config'], 'chromeEnabled' | 'permissionTimeoutMs'>;
  state: Pick<SessionContext['state'], 'githubEmailsStore' | 'memoryStore'>;
  ops: FeatureOps & Pick<SessionContext['ops'], 'getSpendLimits'>;
}

/**
 * Compute the agent-feature tool gates for a session spawn/respawn: which
 * agent-initiated MCP tools (remember_fact, propose_routine, …) the child
 * may register. Advisory — the bot re-checks per bridge request — but keep
 * it truthful so disabled features' tools never appear in the model's list.
 */
function sessionAgentFeatures(
  session: SessionIdentity,
  ops: FeatureOps,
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
 * Platform MCP config with approvals scoping applied. With the effective mode
 * `owner` only the session's participants may answer permission prompts
 * (`all_users` = the platform allowlist; see `resolveApprovals` for the
 * defaults). The list is fixed at spawn: a later `!invite` extends message
 * access, and reaches the approval set when Claude is respawned.
 */
function scopedMcpConfig(session: SessionIdentity): ReturnType<Session['platform']['getMcpConfig']> {
  const platformMcpConfig = session.platform.getMcpConfig();
  if (resolveApprovals(session.platform.approvals, isDcmThreadId(session.threadId)) === 'owner') {
    // The MCP server reads an empty list as "everyone", so always name the owner.
    platformMcpConfig.allowedUsers = Array.from(new Set([session.startedBy, ...session.sessionAllowedUsers]));
  }
  return platformMcpConfig;
}

function cliAccount(account: ClaudeAccount | undefined): ClaudeCliAccount | undefined {
  return account && { id: account.id, home: account.home, apiKey: account.apiKey };
}

export async function buildClaudeOptions(
  session: SessionIdentity,
  ctx: ClaudeOptionsContext,
  { permissionMode, resume, account, decisionBridgePath }: ProcessOptions,
): Promise<ClaudeCliOptions> {
  const { platformId, threadId, workingDir } = session;
  const platformConfig = scopedMcpConfig(session);
  const memoryConfig = ctx.ops.getPlatformMemoryConfig(platformId);

  return {
    workingDir,
    threadId,
    permissionMode,
    sessionId: session.claudeSessionId,
    resume,
    chrome: ctx.config.chromeEnabled,
    platformConfig,
    // Per invocation: `--resume` does not bring the earlier prompt back.
    appendSystemPrompt: await buildAppendSystemPrompt(
      session.platform,
      platformId,
      workingDir,
      threadId,
      session.startedBy,
      session.sessionAllowedUsers,
      CHAT_PLATFORM_PROMPT,
      ctx.state.githubEmailsStore,
      memoryConfig.enabled && memoryConfig.channelLayer ? ctx.state.memoryStore : null,
      { userAttribution: session.userAttribution },
    ),
    logSessionId: session.sessionId, // Route logs to session panel
    permissionTimeoutMs: ctx.config.permissionTimeoutMs,
    account: cliAccount(account),
    uploadDir: getSessionUploadDir(platformId, threadId),
    outboundFiles: platformConfig.outboundFiles,
    sessionOwnerUsername: session.startedBy,
    decisionBridgePath,
    // Repo memory layer: redirect Claude's native auto-memory into the
    // bot-managed per-(platform, repo) directory. Null disables it entirely.
    // Recomputed on resume, so a moved or deleted repo can't strand a session.
    memory: await resolveSessionMemory(
      ctx.state.memoryStore, memoryConfig, platformId, workingDir,
      activeWorktreeRepoRoot(workingDir, session.worktreeInfo),
    ),
    agentFeatures: sessionAgentFeatures(session, ctx.ops),
    maxBudgetUsd: remainingBudget(session, ctx.ops.getSpendLimits()),
  };
}
