/** Ends sessions: Claude exiting by itself, a kill, and shutdown. */

import type { ClaudeCli } from '../claude/cli.js';
import { scheduleDistillation } from '../memory/distiller.js';
import { post, postError } from '../operations/post-helpers/index.js';
import type { SessionContext } from '../operations/session-context/index.js';
import { withErrorHandling } from '../utils/error-handler/index.js';
import { keepAlive } from '../utils/keep-alive.js';
import { createLogger } from '../utils/logger.js';
import { createSessionLog } from '../utils/session-log.js';
import { expectTotalFromZero } from './budget.js';
import { deliverLifecycleNotice } from './lifecycle-delivery.js';
import { shouldPostLifecycle } from './lifecycle-visibility.js';
import {
  auditSessionEnd,
  cleanupSession,
  cleanupSessionTimers,
  closeThreadLogger,
  mutablePostIndex,
  mutableSessions,
  removeFromRegistry,
} from './teardown.js';
import type { Session } from './types.js';
import { isSessionCancelled, isSessionRestarting, transitionTo } from './types.js';

const log = createLogger('lifecycle');
const sessionLog = createSessionLog(log);


/**
 * Handle Claude CLI exit event.
 */
export async function handleExit(
  sessionId: string,
  code: number,
  ctx: SessionContext,
  source?: ClaudeCli
): Promise<void> {
  const session = mutableSessions(ctx).get(sessionId);
  const shortId = sessionId.substring(0, 8);

  sessionLog(session).debug(`handleExit called code=${code} isShuttingDown=${ctx.state.isShuttingDown}`);

  if (!session) {
    log.debug(`Session ${shortId}... not found (already cleaned up)`);
    return;
  }

  // A respawn (!cd, !permissions, worktree switch) replaces session.claude
  // and kills the old process. kill() can resolve before the old process's
  // 'exit' event is delivered, so that exit may arrive after the restart
  // already completed — by which point the 'restarting' state guard below
  // has been reset to 'active' by the confirmation post. Treating the stale
  // exit as the current process dying would tear down the freshly restarted
  // session. Only the session's current CLI may drive exit handling.
  if (source && session.claude !== source) {
    sessionLog(session).debug(`Ignoring exit from replaced Claude process`);
    return;
  }

  // Before the paths below persist the session. A respawn does this itself.
  if (source?.wasSigkilled) expectTotalFromZero(session);

  // If we're intentionally restarting (e.g., !cd), don't clean up
  if (isSessionRestarting(session)) {
    sessionLog(session).debug(`Restarting, skipping cleanup`);
    transitionTo(session, 'active');
    return;
  }

  // If session was cancelled (via !stop or ❌), don't clean up or re-persist
  // The killSession function handles all cleanup - we just exit early here
  if (isSessionCancelled(session)) {
    sessionLog(session).debug(`Cancelled, skipping cleanup (handled by killSession)`);
    return;
  }

  // If bot is shutting down, preserve persistence
  if (ctx.state.isShuttingDown) {
    sessionLog(session).debug(`Bot shutting down, preserving persistence`);
    await cleanupSession(session, ctx, {
      action: 'exit',
      details: { reason: 'shutdown', exitCode: code },
      cleanupPostIndex: false,  // Preserve for faster shutdown
      auditReason: 'shutdown',
    });
    return;
  }

  // The process is gone, and every path below tells the thread so. Leaving the
  // turn open would blame the next bot restart for it as well.
  session.openTurnAt = undefined;

  // If session was interrupted, preserve for resume (only if Claude has responded)
  if (session.lifecycle.state === 'interrupted') {
    sessionLog(session).debug(`Exited after interrupt, preserving for resume`);
    ctx.ops.stopTyping(session);
    cleanupSessionTimers(session);
    await closeThreadLogger(session, 'interrupt', { exitCode: code }, 'pause');

    // Notify user first, then persist with the lifecyclePostId
    // This ensures the session won't auto-resume on bot restart
    const message = session.lifecycle.hasClaudeResponded
      ? `ℹ️ Session paused. Send a new message to continue.`
      : `ℹ️ Session ended before Claude could respond. Send a new message to start fresh.`;
    const pausePost = shouldPostLifecycle(
      ctx.ops.getPlatformOverhead(session.platformId).lifecycle,
      'paused'
    )
      ? await deliverLifecycleNotice(
          session,
          ctx.ops.getPlatformOverhead(session.platformId).lifecycleDelivery,
          'paused',
          () => withErrorHandling(
            () => post(session, 'info', message),
            { action: 'Post session pause notification', session }
          ),
          (id) => session.platform.updatePost(id, message),
        )
      : null;

    // Only persist if Claude actually responded (otherwise there's nothing to resume)
    if (session.lifecycle.hasClaudeResponded) {
      // Mark as paused so it won't auto-resume on bot restart
      transitionTo(session, 'paused');
      if (pausePost) {
        session.lifecyclePostId = pausePost.id;
        ctx.ops.registerPost(pausePost.id, session);
      }
      ctx.ops.persistSession(session);
    }
    removeFromRegistry(session, ctx, 'pause');
    sessionLog(session).info(`⏸ Session paused`);
    // Update sticky channel message after session pause
    await ctx.ops.updateStickyMessage();
    return;
  }

  // If session exits before Claude responded, notify user (no point trying to resume)
  const wasResumed = session.lifecycle.resumeFailCount > 0 || session.lifecycle.state !== 'starting';
  if (!session.lifecycle.hasClaudeResponded && !wasResumed) {
    sessionLog(session).debug(`Exited before Claude responded, not persisting`);
    await cleanupSession(session, ctx, {
      action: 'exit',
      details: { reason: 'early_exit', exitCode: code },
      auditReason: 'early-exit',
    });
    // Notify user (session object still valid, just removed from map)
    const earlyExitFormatter = session.platform.getFormatter();
    // The CLI refuses --strict-mcp-config next to an enterprise-managed MCP
    // config. The startup check for that file is best-effort (the CLI has
    // more sources than the file), so when it missed, say what happened
    // instead of a bare exit code.
    const lastStderr = typeof session.claude?.getLastStderr === 'function' ? session.claude.getLastStderr() : '';
    const strictRefused = lastStderr.includes('You cannot use --strict-mcp-config');
    const earlyExitText = strictRefused
      ? `${earlyExitFormatter.formatBold('Session ended')} before Claude could respond: the Claude CLI refuses ${earlyExitFormatter.formatCode('--strict-mcp-config')} because an enterprise-managed MCP config is present. Set ${earlyExitFormatter.formatCode('strictMcpConfig: false')} on this platform and restart the bot.`
      : `${earlyExitFormatter.formatBold('Session ended')} before Claude could respond (exit code ${code}). Please start a new session.`;
    await withErrorHandling(
      () => post(session, 'warning', earlyExitText),
      { action: 'Post early exit notification', session }
    );
    sessionLog(session).info(`⚠ Session ended early (exit code ${code})`);
    await ctx.ops.updateStickyMessage();
    return;
  }

  // For resumed sessions that exit with error, track failures and give up after too many
  if (wasResumed && code !== 0) {
    const MAX_RESUME_FAILURES = 3;
    session.lifecycle.resumeFailCount = (session.lifecycle.resumeFailCount || 0) + 1;

    // Check if this is a permanent failure that shouldn't be retried
    const isPermanent = session.claude.isPermanentFailure();
    const permanentReason = session.claude.getPermanentFailureReason();

    sessionLog(session).debug(`Resumed session failed with code ${code}, attempt ${session.lifecycle.resumeFailCount}/${MAX_RESUME_FAILURES}, permanent=${isPermanent}`);
    // Skip closeLogger (session is already persisted, logger may be closed)
    // Skip cleanupPostIndex (was already cleaned on original session end)
    // Every non-starting session lands here on a non-zero exit ('wasResumed'
    // is a proxy, not a real resume marker), so the audit trail records the
    // plain fact — exit with this code — not a guessed resume history. A
    // signal death (code null) matches the normal-exit path's plain 'exit'.
    auditSessionEnd(session, code === null ? 'exit' : `exit:${code}`);
    if (isPermanent || session.lifecycle.resumeFailCount >= MAX_RESUME_FAILURES) {
      session.messageManager?.cancelWaitingMarkers();
    }
    await cleanupSession(session, ctx, {
      closeLogger: false,
      cleanupPostIndex: false,
    });

    // Immediately give up on permanent failures
    const resumeFailFormatter = session.platform.getFormatter();
    if (isPermanent) {
      sessionLog(session).warn(`Detected permanent failure, removing from persistence: ${permanentReason}`);
      // Unregister from worktree but don't cleanup - user may want to recover work
      // Orphan cleanup will handle it after 24h
      if (session.worktreeInfo) {
        ctx.ops.unregisterWorktreeUser(session.worktreeInfo.worktreePath, session.sessionId);
      }
      ctx.ops.unpersistSession(session.sessionId);
      await withErrorHandling(
        () => postError(session, `${resumeFailFormatter.formatBold('Session cannot be resumed')} — ${permanentReason}\n\nPlease start a new session.`),
        { action: 'Post session permanent failure', session }
      );
      await ctx.ops.updateStickyMessage();
      return;
    }

    if (session.lifecycle.resumeFailCount >= MAX_RESUME_FAILURES) {
      // Too many failures - give up and delete from persistence
      sessionLog(session).warn(`Exceeded ${MAX_RESUME_FAILURES} resume failures, removing from persistence`);
      // Unregister from worktree but don't cleanup - user may want to recover work
      // Orphan cleanup will handle it after 24h
      if (session.worktreeInfo) {
        ctx.ops.unregisterWorktreeUser(session.worktreeInfo.worktreePath, session.sessionId);
      }
      ctx.ops.unpersistSession(session.sessionId);
      await withErrorHandling(
        () => postError(session, `${resumeFailFormatter.formatBold('Session permanently failed')} after ${MAX_RESUME_FAILURES} resume attempts (exit code ${code}). Session data has been removed. Please start a new session.`),
        { action: 'Post session permanent failure', session }
      );
    } else {
      // Still have retries left - persist with updated fail count
      ctx.ops.persistSession(session);
      await withErrorHandling(
        () => post(session, 'warning', `${resumeFailFormatter.formatBold('Session resume failed')} (exit code ${code}, attempt ${session.lifecycle.resumeFailCount}/${MAX_RESUME_FAILURES}). Will retry on next bot restart.`),
        { action: 'Post session resume failure', session }
      );
    }

    // Update sticky channel message after session failure
    await ctx.ops.updateStickyMessage();
    return;
  }

  // Normal exit cleanup
  sessionLog(session).debug(`Normal exit, cleaning up`);

  // Distill the thread into channel memory (fire-and-forget; never blocks teardown)
  scheduleDistillation(session, ctx, 'exit');

  ctx.ops.stopTyping(session);
  cleanupSessionTimers(session);
  await closeThreadLogger(session, 'exit', { exitCode: code }, code === 0 || code === null ? 'exit' : `exit:${code}`);

  // Unpin task post on session exit (get from MessageManager, source of truth)
  const exitTaskState = session.messageManager?.getTaskListState();
  if (exitTaskState?.postId) {
    await session.platform.unpinPost(exitTaskState.postId).catch(() => {});
  }

  await ctx.ops.flush(session);

  if (
    code !== 0 &&
    code !== null &&
    shouldPostLifecycle(ctx.ops.getPlatformOverhead(session.platformId).lifecycle, 'abnormal-exit')
  ) {
    const exitFormatter = session.platform.getFormatter();
    await post(session, 'info', exitFormatter.formatBold(`[Exited: ${code}]`));
  }

  // Unregister from worktree reference counting, but DON'T cleanup automatically
  // Worktrees are preserved for potential reuse - cleanup happens via:
  // - !worktree cleanup command (manual)
  // - Orphan cleanup on startup (worktrees > 24h old with no session)
  if (session.worktreeInfo) {
    ctx.ops.unregisterWorktreeUser(session.worktreeInfo.worktreePath, session.sessionId);
  }

  // Same condition as the unpersist below: nothing can answer a prompt then.
  if (code === 0 || code === null) session.messageManager?.cancelWaitingMarkers();

  // Clean up session from maps and notify keep-alive. A signal death
  // (code null) is a clean end like code 0 — matching closeThreadLogger and
  // the unpersist branch below, so no path can label it 'exit:null'.
  removeFromRegistry(session, ctx, code === 0 || code === null ? 'exit' : `exit:${code}`);

  // Only unpersist for normal exits
  if (code === 0 || code === null) {
    ctx.ops.unpersistSession(session.sessionId);
  } else {
    sessionLog(session).debug(`Non-zero exit, preserving for potential retry`);
  }

  sessionLog(session).info(`■ Session ended`);

  // Update sticky channel message after session end
  await ctx.ops.updateStickyMessage();
}

/**
 * Kill a specific session.
 */
export async function killSession(
  session: Session,
  unpersist: boolean,
  ctx: SessionContext,
  auditCause: string = 'kill'
): Promise<void> {
  // Set restarting state to prevent handleExit from also unpersisting
  if (!unpersist) {
    transitionTo(session, 'restarting');
  }

  // A real kill (not a pause/respawn) ends the conversation — distill it into
  // channel memory. Fire-and-forget; snapshots state before teardown.
  if (unpersist) {
    scheduleDistillation(session, ctx, 'stop');
  }

  ctx.ops.stopTyping(session);
  await closeThreadLogger(session, 'kill', { unpersist }, auditCause);
  session.claude.kill();

  // Unpin task post on session kill (get from MessageManager, source of truth)
  const killTaskState = session.messageManager?.getTaskListState();
  if (killTaskState?.postId) {
    await session.platform.unpinPost(killTaskState.postId).catch(() => {});
  }

  // Unregister from worktree reference counting, but DON'T cleanup automatically
  // Worktrees are preserved for potential reuse - cleanup via !worktree cleanup or orphan cleanup
  if (unpersist && session.worktreeInfo) {
    ctx.ops.unregisterWorktreeUser(session.worktreeInfo.worktreePath, session.sessionId);
  }

  if (unpersist) session.messageManager?.cancelWaitingMarkers();

  // Clean up session from maps and notify keep-alive
  removeFromRegistry(session, ctx, auditCause);

  // Explicitly unpersist if requested
  if (unpersist) {
    ctx.ops.unpersistSession(session.sessionId);
  }

  sessionLog(session).info(`✖ Session killed`);

  // Update sticky channel message after session kill
  await ctx.ops.updateStickyMessage();
}

/**
 * Kill all active sessions.
 * If isShuttingDown is true, persists sessions before killing so they can resume on restart.
 * Returns a Promise that resolves when all processes have exited.
 */
export async function killAllSessions(ctx: SessionContext): Promise<void> {
  const killPromises: Promise<void>[] = [];

  for (const session of ctx.state.sessions.values()) {
    ctx.ops.stopTyping(session);
    // Persist session state before killing if we're shutting down gracefully
    if (ctx.state.isShuttingDown) {
      ctx.ops.persistSession(session);
    }
    // Record the cause before the raw kill: the per-session exit handlers
    // only see a generic exit and may even be skipped when the registry is
    // cleared below first — the exactly-once guard makes their write a no-op.
    auditSessionEnd(session, ctx.state.isShuttingDown ? 'shutdown' : 'kill');
    killPromises.push(session.claude.kill());
  }

  // Wait for all processes to exit
  await Promise.all(killPromises);

  mutableSessions(ctx).clear();
  mutablePostIndex(ctx).clear();

  // Force stop keep-alive
  keepAlive.forceStop();
}
