/**
 * Session management types and interfaces
 */

import type { ClaudeCli } from '../claude/cli.js';
import type { PlatformClient, PlatformFile } from '../platform/index.js';
import type { OverheadVisibility, PermissionMode } from '../config/index.js';
import type { SessionInfo } from '../ui/types.js';
import type { SideConversation } from '../operations/side-conversation/formatter.js';
import type { ThreadLogger } from '../persistence/thread-logger.js';
import type { MessageManager } from '../operations/message-manager.js';
import type { DecisionBridgeServer } from '../mcp/decision-bridge.js';
import type { LifecyclePost } from './lifecycle-visibility.js';
import type { RoutineResumeState } from './routine-resume.js';
import type { SessionTimers } from './timer-manager.js';
import { checkTransition, type SessionLifecycleState } from './lifecycle-fsm.js';

// Re-export timer types
export type { SessionTimers };
export { createSessionTimers } from './timer-manager.js';

// =============================================================================
// Initial Session Options (for commands in first message)
// =============================================================================

/**
 * Options that can be set by commands in the first message.
 * These are parsed from the initial @mention message and applied before session creation.
 */
export interface InitialSessionOptions {
  /** Override working directory (from !cd command) */
  workingDir?: string;
  /**
   * Explicit permission mode for this session, overriding the bot-wide default.
   * Set from `!permissions <mode>` in the first message. When set, the session
   * starts with this mode AND the session tracks it as a sticky override so
   * resume after bot restart preserves the user's choice (via
   * `Session.forceInteractivePermissions` for the 'default' case).
   */
  permissionMode?: PermissionMode;
  /**
   * @deprecated Use `permissionMode` instead. Equivalent to
   * `permissionMode: 'default'`. Kept so existing callers keep working.
   */
  forceInteractivePermissions?: boolean;
  /** Switch to existing worktree instead of creating new (from !worktree switch) */
  switchToExisting?: boolean;
}

// =============================================================================
// Model and Usage Types
// =============================================================================

/**
 * Token usage for a single model
 */
export interface ModelTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  contextWindow: number;  // Maximum context window size
  costUSD: number;
}

/**
 * Aggregated usage stats from Claude CLI result events
 */
export interface SessionUsageStats {
  /** Primary model being used (e.g., "claude-opus-4-5-20251101") */
  primaryModel: string;
  /** Display name for the model (e.g., "Opus 4.5") */
  modelDisplayName: string;
  /** Maximum context window size */
  contextWindowSize: number;
  /** Estimated context tokens (primary model input + cache read only) */
  contextTokens: number;
  /** Total tokens used (input + output across all models, for billing display) */
  totalTokensUsed: number;
  /** Total cost in USD */
  totalCostUSD: number;
  /** Per-model usage breakdown */
  modelUsage: Record<string, ModelTokenUsage>;
  /** Last update timestamp */
  lastUpdated: Date;
}

// =============================================================================
// Interactive State Types
// =============================================================================

/**
 * Worktree information for a session
 */
export interface WorktreeInfo {
  repoRoot: string;      // Original git repo path
  worktreePath: string;  // Current worktree path
  branch: string;        // Branch name
}

/**
 * Recent event for bug report context (circular buffer)
 */
export interface RecentEvent {
  type: string;
  timestamp: number;
  summary: string;
}

/**
 * Error context for bug reports triggered by error reaction
 */
export interface ErrorContext {
  postId: string;
  message: string;
  timestamp: Date;
}

/**
 * Every lifecycle notice except the abnormal exit and the stalled turn, which
 * always post: an edit or a reaction notifies nobody, and being noticed is all
 * those two are for.
 */
export type LifecycleNoticeKind = Exclude<LifecyclePost, 'abnormal-exit' | 'stalled'>;

/**
 * The bot's latest lifecycle notice in a thread. Only tracked for `dedup` and
 * `reaction`, so `post` persists exactly what it always did.
 */
export interface LifecycleNotice {
  /** The post that shows the notice, or carries it as a reaction. */
  postId: string;
  kind: LifecycleNoticeKind;
  /** Carried as a reaction: the post's text is not ours to edit. */
  reaction: boolean;
  /**
   * Still the last post in the thread. Cleared by any other post there:
   * `SessionManager.noteThreadPost` sees every new reply over the platform
   * socket (users, other bots, the bot's own, the MCP child's), and
   * `updateLastMessage` clears it at once for the bot's own posts, before
   * their echo arrives. Posts made while the bot is down are not seen.
   */
  trailing: boolean;
}

/** Persisted with the session; every field is optional for older records. */
export interface BudgetState {
  /** Limit set with `!budget`, 0 for none. Absent: the configured limit applies. */
  overrideUsd?: number;
  /** Spent since the budget was last granted. */
  spentUsd?: number;
  /** `total_cost_usd` of the last result (0 for a new session), to turn a running total into a delta. */
  lastTotalUsd?: number;
  /** The CLI stopped on the budget and no person has written since. */
  exhausted?: boolean;
  /** The running CLI was launched with another limit than the current one. */
  respawnNeeded?: boolean;
}

/**
 * Pending prompt after worktree creation failed, asking user what to do
 */
export interface PendingWorktreeFailurePrompt {
  postId: string;
  failedBranch: string;
  errorMessage: string;
  username: string;  // User who triggered the original request
}

/**
 * Pending worktree prompt with branch suggestions
 */
export interface PendingWorktreeSuggestions {
  postId: string;
  suggestions: string[];  // Array of suggested branch names (0-3)
}

// =============================================================================
// Session Lifecycle State Machine
// =============================================================================

/**
 * Session lifecycle state container.
 * Replaces scattered boolean flags with a single state machine.
 */
export interface SessionLifecycle {
  /** Current lifecycle state */
  state: SessionLifecycleState;
  /** Count of consecutive resume failures (only relevant when paused) */
  resumeFailCount: number;
  /** Whether Claude has responded at least once (safe to persist) */
  hasClaudeResponded: boolean;
}

/**
 * Create a new SessionLifecycle with default starting state.
 */
export function createSessionLifecycle(): SessionLifecycle {
  return {
    state: 'starting',
    resumeFailCount: 0,
    hasClaudeResponded: false,
  };
}

/**
 * Create a SessionLifecycle for a resumed session.
 */
export function createResumedLifecycle(resumeFailCount: number = 0): SessionLifecycle {
  return {
    state: 'active',
    resumeFailCount,
    hasClaudeResponded: true, // Resumed sessions have already had responses
  };
}

/**
 * Check if session is being restarted (suppress exit handlers).
 */
export function isSessionRestarting(session: Session): boolean {
  return session.lifecycle.state === 'restarting';
}

/**
 * Check if session has been cancelled.
 */
export function isSessionCancelled(session: Session): boolean {
  return session.lifecycle.state === 'cancelling';
}

/**
 * Transition session to a new lifecycle state.
 *
 * Routes through the FSM in `lifecycle-fsm.ts` — illegal transitions are
 * logged at `warn` level by default, and throw when
 * `CLAUDE_THREADS_FSM_STRICT=1` is set. The state assignment still happens
 * either way (warn mode is observational, not enforcing).
 */
export function transitionTo(session: Session, newState: SessionLifecycleState): void {
  checkTransition(session.lifecycle.state, newState, session.sessionId);
  session.lifecycle.state = newState;
}

/**
 * Mark that Claude has responded (session is now safe to persist).
 */
export function markClaudeResponded(session: Session): void {
  session.lifecycle.hasClaudeResponded = true;
  // Also transition from starting to active if needed
  if (session.lifecycle.state === 'starting') {
    session.lifecycle.state = 'active';
  }
}

// =============================================================================
// Session Type
// =============================================================================

/**
 * Represents a single Claude Code session tied to a platform thread.
 * Each session has its own Claude CLI process and state.
 */
export interface Session {
  // Identity
  platformId: string;       // Which platform instance (e.g., 'mattermost-main')
  threadId: string;         // Thread ID within that platform
  sessionId: string;        // Composite key "platformId:threadId"
  claudeSessionId: string;  // UUID for --session-id / --resume
  startedBy: string;            // Username (for permissions)
  startedByDisplayName?: string; // Display name (for UI)
  startedAt: Date;
  lastActivityAt: Date;
  sessionNumber: number;  // Session # when created

  // Platform reference
  platform: PlatformClient;  // Reference to platform client

  // Working directory (can be changed per-session)
  workingDir: string;

  // Claude process
  claude: ClaudeCli;

  // Claude account id the session is running under (when the bot is configured
  // with a `claudeAccounts` pool). Undefined in single-account mode.
  claudeAccountId?: string;

  /**
   * True for unattended runs (routine fires, watch fires). Gates the
   * agent-initiated propose_routine/propose_watch MCP tools OFF for this
   * session — an unattended session proposing new unattended work would be
   * a self-replication loop. Persisted so resume keeps the gate.
   */
  unattended?: boolean;

  /**
   * Set while a thread-targeted routine is driving this session. A message
   * from a human releases it; see RoutineResumeState.
   */
  routineResume?: RoutineResumeState;

  /**
   * Count of agent-initiated remember_fact writes this process-lifetime of
   * the session (capped; see src/operations/agent-actions/handler.ts).
   * Deliberately not persisted: the cap bounds burst abuse, not history.
   */
  agentMemoryWrites?: number;

  // Interactive state (collaboration - not Claude events)
  planApproved: boolean;

  // Collaboration - per-session allowlist
  sessionAllowedUsers: Set<string>;

  /**
   * Sticky session-level opt-in to `permissionMode: 'default'`. When `true`,
   * this session runs with `default` mode (every tool-use prompts) even if
   * the bot-wide mode is `auto` or `bypass`, AND the opt-in is preserved
   * across bot restart (via `PersistedSession.forceInteractivePermissions`).
   *
   * Set by `!permissions default` (or the `!permissions interactive` alias).
   * The `auto` and `bypass` modes are NOT sticky per-session — they revert
   * to the bot-wide mode on resume.
   *
   * Historically this was the only way to express "force-interactive on
   * this session"; now there are three modes, but only `default` persists
   * because it's the only strictly-safer-than-default override.
   */
  forceInteractivePermissions: boolean;

  /**
   * When `true`, the bot only treats a thread reply as input for Claude if the
   * message explicitly @mentions the bot. Replies that don't mention it are
   * ignored (the way side conversations to other users already are), so users
   * can hold quiet side conversations in the thread without interrupting.
   *
   * Commands (`!...`) are still honored regardless, so `!mentions off` can
   * always turn it back off. Toggled by `!mentions [on|off]`. Defaults to
   * `false` (every approved-user reply is input). Persisted across restart.
   */
  respondOnlyWhenMentioned: boolean;

  /**
   * When `true`, every genuine user turn sent to Claude is prefixed with the
   * sender's `[@username]:` so Claude can tell who is speaking in a shared
   * thread (only actually applied once the session has more than one
   * participant — see `shouldAttribute`). Seeded from `Config.userAttribution`
   * at session start (default `true`); resumed sessions keep their persisted
   * value, and sessions persisted before the flag existed read as `false`.
   * No runtime toggle.
   */
  userAttribution: boolean;

  /**
   * Current effective permission mode for THIS session when it differs from
   * the bot-wide default. Set by `!permissions <mode>`. Not persisted —
   * on bot restart, `auto` and `bypass` overrides revert to bot-wide mode
   * (which is usually what operators want; see PR #343 doc). `default`
   * overrides persist via `forceInteractivePermissions`.
   *
   * `undefined` means "inherit bot-wide mode from `SessionConfig`".
   */
  permissionModeOverride?: PermissionMode;

  // Display state
  sessionStartPostId: string | null;  // The header post we update with participants

  /**
   * Per-thread session header visibility (resolved from the platform's
   * `sessionHeader` config). `'hidden'` means no header post was created
   * (`sessionStartPostId` will be `null`). `'minimal'` means only the
   * one-line status bar is rendered. Defaults to `'full'`.
   */
  sessionHeaderMode: OverheadVisibility;

  // Timer management (centralized)
  timers: SessionTimers;

  // Lifecycle state machine (replaces scattered boolean flags)
  lifecycle: SessionLifecycle;

  // Timeout warning state
  timeoutWarningPosted: boolean;

  // Worktree support
  worktreeInfo?: WorktreeInfo;              // Active worktree info
  isWorktreeOwner?: boolean;                // True if this session CREATED the worktree (vs joining existing)
  pendingWorktreePrompt?: boolean;          // Waiting for branch name response
  worktreePromptDisabled?: boolean;         // User opted out with !worktree off
  queuedPrompt?: string;                    // User's original message when waiting for worktree response
  queuedByUsername?: string;                // Sender login of queuedPrompt/firstPrompt, for send-boundary attribution
  queuedFiles?: PlatformFile[];             // Files attached to the queued prompt (for images)
  worktreePromptPostId?: string;            // Post ID of the worktree prompt (for ❌ reaction)
  worktreeResponsePostId?: string;          // Post ID of user's worktree branch response (to exclude from context)
  firstPrompt?: string;                     // First user message, sent again after mid-session worktree creation
  pendingWorktreeFailurePrompt?: PendingWorktreeFailurePrompt;  // Waiting for user to decide after worktree creation failed
  pendingWorktreeSuggestions?: PendingWorktreeSuggestions; // Branch suggestions for worktree prompt

  // Thread context prompt support
  needsContextPromptOnNextMessage?: boolean;   // Offer context prompt on next follow-up message (after !cd)
  previousWorkSummary?: string;                // Summary of work done before directory change (for context preservation)

  // Resume support
  lifecyclePostId?: string;  // Post ID of timeout message (for resume via reaction)
  lifecycleNotice?: LifecycleNotice;  // Latest notice under lifecycleDelivery dedup/reaction (lifecycle-delivery.ts)

  // Compaction support
  compactionPostId?: string;  // Post ID of "Compacting..." message (for updating on completion)
  /**
   * In-flight "Compacting context..." post creation. The failure/completion
   * handlers await this before deciding update-vs-new-post: a fast failure
   * (both status lines in one stdout chunk) would otherwise read
   * compactionPostId before the start post landed, post a second message,
   * and leave the late-arriving start post stale forever. In-memory only.
   */
  compactionPostPromise?: Promise<void>;
  /** Last auth_status error posted to the thread — dedupes repeated warnings. */
  lastAuthErrorPosted?: string;

  // Session title and description (auto-generated via quickQuery)
  sessionTitle?: string;       // Short title describing the session topic (3-6 words)
  sessionDescription?: string; // Longer description of what's happening (1-2 sentences)
  sessionTags?: string[];      // Auto-generated classification tags (e.g., 'bug-fix', 'feature')

  // Pull request URL (detected from Claude output when PR is created)
  pullRequestUrl?: string;     // Full URL to the PR (GitHub, GitLab, Bitbucket, Azure DevOps, etc.)

  // Message counter for periodic reminders
  messageCount: number;  // Number of user messages sent to Claude in this session

  // Processing state - true when Claude is actively processing a request
  isProcessing: boolean;

  /**
   * When the turn that is open right now started; undefined between turns.
   * Unlike `isProcessing` this is persisted, at the moment the turn opens: a
   * SIGKILL or OOM leaves no chance to write it on the way out. A record that
   * still has it at boot is a turn that never finished (#533).
   */
  openTurnAt?: Date;

  /** Tool calls in the open turn that have no result yet. In-memory only. */
  openToolUses?: Set<string>;

  /** `gh pr create` calls whose result is still to come, with how many each one opens. In-memory only (see pull-requests/detect.ts). */
  pendingPrCreates?: Map<string, number>;

  /** Set once an open turn was found quiet, until output resumes. In-memory only (see stall.ts). */
  stallNotice?: { quietSince: number; postId?: string };

  /** Spend limit state (see budget.ts). */
  budget?: BudgetState;
  /** A respawn that grants a new budget is under way; messages wait for it. In-memory only. */
  budgetRespawn?: Promise<void>;

  // Usage stats from Claude CLI (updated on each result event)
  usageStats?: SessionUsageStats;
  /**
   * Model the session currently runs on, from the per-turn system/init
   * event. Authoritative over usage-cost heuristics after a /model switch:
   * the OLD model keeps the larger cumulative spend for a while, but this
   * field always names what the next turn actually uses. In-memory only.
   */
  currentModel?: string;
  /**
   * "name (status), ..." of the MCP servers the CLI reported in its last
   * system/init event; used to log the set once per change. In-memory only.
   */
  mcpServersSummary?: string;

  // Last message posted to the thread (for jump-to-bottom links)
  lastMessageId?: string;
  lastMessageTs?: string;  // For Slack: timestamp of last message (needed for permalink)

  // Bug reporting support
  recentEvents: RecentEvent[];            // Circular buffer of recent events (max 10)
  lastError?: ErrorContext;               // Most recent error for bug reaction

  // Thread logging
  threadLogger?: ThreadLogger;            // Logger for persisting events to disk

  // Best-effort actor attribution for the audit trail: the username whose
  // message triggered the current turn (fallback: startedBy).
  lastActorUsername?: string;

  // Idempotency guard: the audit trail records exactly one session_end no
  // matter which cleanup path(s) run.
  auditEndRecorded?: boolean;

  // Side conversation tracking
  // Messages from approved users that are directed at other users (not the bot).
  // These are included as context with the next message sent to Claude.
  pendingSideConversations?: SideConversation[];

  // Dynamic slash commands (populated from Claude CLI init event)
  // Commands like /context, /cost, /compact, /init, /review, etc.
  availableSlashCommands?: Set<string>;

  /**
   * MessageManager for handling operations (content, tasks, questions, subagents).
   * Optional because it's assigned immediately after Session creation.
   * Always present in running sessions.
   */
  messageManager?: MessageManager;

  /**
   * Per-session decision bridge: the local socket the MCP permission server
   * uses to route ExitPlanMode approvals and AskUserQuestion answers through
   * the bot's reaction UI. Survives Claude respawns (!cd, !permissions) —
   * closed when the session is removed from the registry. Optional: a bridge
   * creation failure degrades to the MCP server's legacy prompts.
   */
  decisionBridge?: DecisionBridgeServer;
}

// =============================================================================
// Status Helpers
// =============================================================================

/**
 * Compute the UI status for a session based on its state.
 */
export function getSessionStatus(session: Session): SessionInfo['status'] {
  if (session.isProcessing) {
    return session.lifecycle.hasClaudeResponded ? 'active' : 'starting';
  }
  return 'idle';
}
