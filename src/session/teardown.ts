/**
 * What every way of ending a session shares: timers, the thread log, the audit
 * trail and the registry entries.
 */

import type { SessionContext } from '../operations/session-context/index.js';
import { cleanupSessionUploads } from '../operations/streaming/handler.js';
import { auditLog } from '../persistence/audit-log.js';
import { keepAlive } from '../utils/keep-alive.js';
import { clearAllTimers } from './timer-manager.js';
import type { Session } from './types.js';


/** The sessions map, with its mutable type. */
export function mutableSessions(ctx: SessionContext): Map<string, Session> {
  return ctx.state.sessions as Map<string, Session>;
}

/**
 * Get postIndex map with correct mutable type.
 * Reduces type casting noise throughout the module.
 */
export function mutablePostIndex(ctx: SessionContext): Map<string, string> {
  return ctx.state.postIndex as Map<string, string>;
}

/**
 * Clean up session timers (typingTimer, statusBarTimer).
 * Call this before removing a session from the map.
 */
export function cleanupSessionTimers(session: Session): void {
  clearAllTimers(session.timers);
}

/**
 * Record the session's end in the audit trail exactly once, no matter which
 * cleanup path(s) run (cleanupSession, removeFromRegistry, inline failure
 * cleanups can overlap).
 */
export function auditSessionEnd(session: Session, reason: string): void {
  if (session.auditEndRecorded) return;
  session.auditEndRecorded = true;
  auditLog(session.platformId, {
    threadId: session.threadId,
    sessionId: session.sessionId,
    actor: session.lastActorUsername ?? session.startedBy,
    kind: 'session_end',
    detail: reason,
  });
}

export async function closeThreadLogger(session: Session, action?: string, details?: Record<string, unknown>, auditReason?: string): Promise<void> {
  // The audit reason can be more specific than the logger action (e.g. action
  // 'kill' with reason 'timeout') — without the override, the exactly-once
  // guard makes this first write win and the precise cause is lost.
  if (auditReason ?? action) {
    auditSessionEnd(session, (auditReason ?? action) as string);
  }
  if (session.threadLogger) {
    // Log the lifecycle event before closing
    if (action) {
      session.threadLogger.logLifecycle(action as 'exit' | 'timeout' | 'interrupt' | 'kill', details);
    }
    await session.threadLogger.close();
  }
}

/**
 * Remove all postIndex entries of a session.
 * Call this when cleaning up a session.
 */
function cleanupPostIndex(ctx: SessionContext, sessionId: string): void {
  const postIndex = mutablePostIndex(ctx);
  for (const [key, id] of postIndex.entries()) {
    if (id === sessionId) {
      postIndex.delete(key);
    }
  }
}

/**
 * Options for cleanupSession helper.
 */
interface CleanupSessionOptions {
  /** Lifecycle action for thread logger (e.g., 'exit', 'interrupt', 'kill') */
  action?: 'exit' | 'timeout' | 'interrupt' | 'kill';
  /** Additional details for thread logger */
  details?: Record<string, unknown>;
  /** Whether to close thread logger (default: true) */
  closeLogger?: boolean;
  /** Whether to clean up post index entries (default: true) */
  cleanupPostIndex?: boolean;
  /** Audit-trail cause when it is more specific than `action` (e.g. 'shutdown') */
  auditReason?: string;
}

/**
 * Clean up a session completely - stop timers, close logger, remove from registry.
 *
 * This consolidates the cleanup sequence that was previously duplicated across
 * multiple exit paths in the file.
 *
 * @param session - The session to clean up
 * @param ctx - Session context for state access
 * @param options - Cleanup options (action for logger, whether to clean post index)
 */
export async function cleanupSession(
  session: Session,
  ctx: SessionContext,
  options: CleanupSessionOptions = {}
): Promise<void> {
  const {
    action,
    details,
    closeLogger: doCloseLogger = true,
    cleanupPostIndex: doCleanupPostIndex = true,
    auditReason,
  } = options;

  ctx.ops.stopTyping(session);
  cleanupSessionTimers(session);
  if (doCloseLogger) {
    await closeThreadLogger(session, action, details, auditReason);
  } else if (auditReason ?? action) {
    auditSessionEnd(session, (auditReason ?? action) as string);
  }
  session.messageManager?.dispose();
  void session.decisionBridge?.close();
  session.decisionBridge = undefined;
  ctx.ops.emitSessionRemove(session.sessionId);
  mutableSessions(ctx).delete(session.sessionId);
  if (doCleanupPostIndex) {
    cleanupPostIndex(ctx, session.sessionId);
  }
  keepAlive.sessionEnded();
  releaseAccountIfHeld(session, ctx);
  // One-place rule, like releaseAccountIfHeld: every exit path must drop the
  // worktree reference or early exits leak it and block cleanup until restart.
  // unregisterWorktreeUser is set-based, so paths that already unregistered
  // are unaffected.
  if (session.worktreeInfo) {
    ctx.ops.unregisterWorktreeUser(session.worktreeInfo.worktreePath, session.sessionId);
  }
  await cleanupSessionUploads(session.platformId, session.threadId);
}

/**
 * Release the session's Claude account slot, if one was acquired. Safe to call
 * on every exit path — no-op in single-account mode or if the session never
 * held an account. This is the one-place rule that keeps pool accounting
 * honest across the many early-exit / failure branches.
 */
function releaseAccountIfHeld(session: Session, ctx: SessionContext): void {
  if (session.claudeAccountId) {
    ctx.ops.releaseClaudeAccount(session.claudeAccountId);
    // Guard against double-release: once released, stop tracking the id on
    // the session so a later cleanup path can't decrement again.
    session.claudeAccountId = undefined;
  }
}

/**
 * Remove a session from the registry (maps) and notify keep-alive.
 *
 * This is a lightweight cleanup helper for cases where timers and logger
 * are already handled separately (e.g., interrupted sessions that need
 * to post messages between cleanup steps).
 *
 * @param session - The session to remove from registry
 * @param ctx - Session context for state access
 */
export function removeFromRegistry(session: Session, ctx: SessionContext, auditReason?: string): void {
  if (auditReason) auditSessionEnd(session, auditReason);
  session.messageManager?.dispose();
  void session.decisionBridge?.close();
  session.decisionBridge = undefined;
  ctx.ops.emitSessionRemove(session.sessionId);
  mutableSessions(ctx).delete(session.sessionId);
  cleanupPostIndex(ctx, session.sessionId);
  keepAlive.sessionEnded();
  releaseAccountIfHeld(session, ctx);
}
