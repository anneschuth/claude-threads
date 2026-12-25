/**
 * Resource limits and timeouts configuration
 * All fields are optional with sensible defaults. Additions here must stay
 * backward-compatible (optional + defaulted) — `config.yaml` files in the
 * wild predate most of these fields.
 */
export interface LimitsConfig {
  /** Maximum concurrent sessions (default: 5) */
  maxSessions?: number;
  /** Idle timeout before auto-terminate session, in minutes (default: 30) */
  sessionTimeoutMinutes?: number;
  /** Warn user N minutes before session timeout (default: 5) */
  sessionWarningMinutes?: number;
  /** Background cleanup run frequency, in minutes (default: 60) */
  cleanupIntervalMinutes?: number;
  /** Cleanup orphaned worktrees older than N hours (default: 24) */
  maxWorktreeAgeHours?: number;
  /** Enable automatic cleanup of orphaned worktrees (default: true) */
  cleanupWorktrees?: boolean;
  /** Timeout for permission approval reactions, in seconds (default: 120) */
  permissionTimeoutSeconds?: number;
  /**
   * Delay between the first streaming chunk and flushing the batched output
   * to the platform, in ms (default: 500). Lower = snappier updates +
   * more API calls. Higher = fewer posts + coarser visible streaming.
   */
  flushDelayMs?: number;
  /** Maximum routines per platform instance (default: 10). */
  maxRoutines?: number;
  /** Maximum watches (event triggers) per platform instance (default: 10). */
  maxWatches?: number;
  /** Minimum minutes between fires of one watch (default: 5). */
  watchCooldownMinutes?: number;
  /** Maximum fires per watch per day (default: 20). */
  watchDailyCap?: number;
  /**
   * Post a notice when an open turn has produced nothing for this many minutes
   * while no tool is running (default: 10, 0 disables).
   */
  stallNoticeMinutes?: number;
  /**
   * On shutdown or an update restart, wait up to this many seconds for open
   * turns to finish (default: 0, stop right away).
   */
  shutdownDrainSeconds?: number;
  /**
   * Stop Claude once a session has used this much, in USD at API prices, until
   * someone writes in the thread (default: 0, no limit). See session/budget.ts.
   */
  sessionBudgetUsd?: number;
  /** The same for each routine run or watch fire (default: `sessionBudgetUsd`). */
  unattendedBudgetUsd?: number;
  /**
   * Skip routine runs and watch fires while the Claude account has used at
   * least this percentage of a subscription limit (default: 0, never skip).
   */
  unattendedMaxUsagePercent?: number;
}

/** The limits on what sessions may spend; 0 turns one off. */
export type SpendLimits = Pick<ResolvedLimits, 'sessionBudgetUsd' | 'unattendedBudgetUsd' | 'unattendedMaxUsagePercent'>;

/**
 * Resolved limits. Every field is non-optional so downstream code doesn't
 * defend itself.
 */
export interface ResolvedLimits {
  maxSessions: number;
  sessionTimeoutMinutes: number;
  sessionWarningMinutes: number;
  cleanupIntervalMinutes: number;
  maxWorktreeAgeHours: number;
  cleanupWorktrees: boolean;
  permissionTimeoutSeconds: number;
  flushDelayMs: number;
  maxRoutines: number;
  maxWatches: number;
  watchCooldownMinutes: number;
  watchDailyCap: number;
  stallNoticeMinutes: number;
  shutdownDrainSeconds: number;
  sessionBudgetUsd: number;
  unattendedBudgetUsd: number;
  unattendedMaxUsagePercent: number;
}

/**
 * Default values for LimitsConfig
 */
export const LIMITS_DEFAULTS: ResolvedLimits = {
  maxSessions: 5,
  sessionTimeoutMinutes: 30,
  sessionWarningMinutes: 5,
  cleanupIntervalMinutes: 60,
  maxWorktreeAgeHours: 24,
  cleanupWorktrees: true,
  permissionTimeoutSeconds: 120,
  flushDelayMs: 500,
  maxRoutines: 10,
  maxWatches: 10,
  watchCooldownMinutes: 5,
  watchDailyCap: 20,
  stallNoticeMinutes: 10,
  shutdownDrainSeconds: 0,
  sessionBudgetUsd: 0,
  unattendedBudgetUsd: 0,
  unattendedMaxUsagePercent: 0,
};

/**
 * Read a spend limit. A typo here is an error, not a fallback: the fallback is
 * "no limit", and nobody would notice until the money or the quota was gone.
 */
function spendLimit(limits: LimitsConfig | undefined, key: keyof SpendLimits, fallback: number): number {
  const value: unknown = limits?.[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid limits.${key}: expected a number of 0 or more, got ${JSON.stringify(value)}`);
  }
  if (key === 'unattendedMaxUsagePercent' && value > 100) {
    throw new Error(`Invalid limits.${key}: expected a percentage from 0 to 100, got ${value}`);
  }
  return value;
}

/**
 * Resolve limits config with defaults, supporting env var fallback for backward compatibility
 */
export function resolveLimits(limits?: LimitsConfig): ResolvedLimits {
  // Support legacy env vars as fallback
  const envMaxSessions = process.env.MAX_SESSIONS ? parseInt(process.env.MAX_SESSIONS, 10) : undefined;
  const envSessionTimeout = process.env.SESSION_TIMEOUT_MS
    ? Math.round(parseInt(process.env.SESSION_TIMEOUT_MS, 10) / 60000) // Convert ms to minutes
    : undefined;

  const sessionBudgetUsd = spendLimit(limits, 'sessionBudgetUsd', LIMITS_DEFAULTS.sessionBudgetUsd);

  return {
    maxSessions: limits?.maxSessions ?? envMaxSessions ?? LIMITS_DEFAULTS.maxSessions,
    sessionTimeoutMinutes: limits?.sessionTimeoutMinutes ?? envSessionTimeout ?? LIMITS_DEFAULTS.sessionTimeoutMinutes,
    sessionWarningMinutes: limits?.sessionWarningMinutes ?? LIMITS_DEFAULTS.sessionWarningMinutes,
    cleanupIntervalMinutes: limits?.cleanupIntervalMinutes ?? LIMITS_DEFAULTS.cleanupIntervalMinutes,
    maxWorktreeAgeHours: limits?.maxWorktreeAgeHours ?? LIMITS_DEFAULTS.maxWorktreeAgeHours,
    cleanupWorktrees: limits?.cleanupWorktrees ?? LIMITS_DEFAULTS.cleanupWorktrees,
    permissionTimeoutSeconds: limits?.permissionTimeoutSeconds ?? LIMITS_DEFAULTS.permissionTimeoutSeconds,
    flushDelayMs: limits?.flushDelayMs ?? LIMITS_DEFAULTS.flushDelayMs,
    maxRoutines: limits?.maxRoutines ?? LIMITS_DEFAULTS.maxRoutines,
    maxWatches: limits?.maxWatches ?? LIMITS_DEFAULTS.maxWatches,
    watchCooldownMinutes: limits?.watchCooldownMinutes ?? LIMITS_DEFAULTS.watchCooldownMinutes,
    watchDailyCap: limits?.watchDailyCap ?? LIMITS_DEFAULTS.watchDailyCap,
    stallNoticeMinutes: limits?.stallNoticeMinutes ?? LIMITS_DEFAULTS.stallNoticeMinutes,
    shutdownDrainSeconds: limits?.shutdownDrainSeconds ?? LIMITS_DEFAULTS.shutdownDrainSeconds,
    sessionBudgetUsd,
    unattendedBudgetUsd: spendLimit(limits, 'unattendedBudgetUsd', sessionBudgetUsd),
    unattendedMaxUsagePercent: spendLimit(limits, 'unattendedMaxUsagePercent', LIMITS_DEFAULTS.unattendedMaxUsagePercent),
  };
}
