/** Resumes a session from its persisted record. */

import { existsSync } from 'fs';
import type { OverheadVisibility, PermissionMode } from '../config/index.js';
import { DEFAULT_OVERHEAD_VISIBILITY } from '../config/index.js';
import { detectWorktreeInfo } from '../git/worktree.js';
import { postResumeCoAuthorOnboarding, renewBudgetForMessage } from '../operations/commands/handler.js';
import { post } from '../operations/post-helpers/index.js';
import type { SessionContext } from '../operations/session-context/index.js';
import { auditLog } from '../persistence/audit-log.js';
import type { PersistedSession } from '../persistence/session-store.js';
import { isRevivable } from '../persistence/session-store.js';
import { createThreadLogger } from '../persistence/thread-logger.js';
import type { PlatformClient, PlatformFile } from '../platform/index.js';
import { isDcmThreadId } from '../platform/utils.js';
import { withErrorHandling } from '../utils/error-handler/index.js';
import { createLogger } from '../utils/logger.js';
import { createSessionLog } from '../utils/session-log.js';
import { VERSION } from '../version.js';
import { isAuthorizedForSession, sessionAllowedUserSet } from './authorization.js';
import { grantBudget, grantBudgetIfExhausted, handOverToPerson } from './budget.js';
import type { SessionIdentity } from './claude-options.js';
import { prepareClaude, registerSession } from './claude-process.js';
import { messageFrom } from './follow-up.js';
import { deliverLifecycleNotice, updateLifecycleNotice } from './lifecycle-delivery.js';
import { shouldPostLifecycle } from './lifecycle-visibility.js';
import { compositeSessionId } from './registry.js';
import { inFlightSessionStarts } from './start-guard.js';
import { cleanupSession } from './teardown.js';
import type { Session } from './types.js';
import { createResumedLifecycle, createSessionTimers, transitionTo } from './types.js';

const log = createLogger('lifecycle');
const sessionLog = createSessionLog(log);

/**
 * Effective unattended flag for a resumed session. The flag is
 * security-load-bearing (it gates the agent memory-write and propose_*
 * tools), and sessions persisted by a pre-agent-tools bot have no
 * `unattended` field — failing OPEN there would re-arm exactly the
 * sessions the gate targets during an upgrade. Fall back to the
 * unattended prompt prefix both runners stamp on their synthetic first
 * prompt (stable since the features shipped).
 */
export function _resumedUnattended(state: PersistedSession): boolean {
  if (state.unattended !== undefined) return state.unattended;
  return /^\[(Scheduled routine|Watch) "/.test(state.firstPrompt ?? '');
}

/**
 * Resolve the effective per-thread session-header mode for a *resumed*
 * session.
 *
 * Precedence (highest first):
 *   1. `persisted` — the mode the session ran under before the bot restart.
 *      Important: if the user explicitly set `hidden` on the original
 *      session, we honor it on resume even if the platform config has since
 *      flipped back to `full`.
 *   2. `platformConfigured` — current platform-level setting. Used when
 *      `persisted` is absent (old `sessions.json` predating the field).
 *   3. DEFAULT (`'full'`).
 *
 * No `hidden`-needs-`replyToPostId` check here: resumed sessions already
 * have a `threadId`, so the constraint that motivates the downgrade in
 * `resolveSessionHeaderMode` does not apply.
 */
export function resumeSessionHeaderMode(
  persisted: OverheadVisibility | undefined,
  platformConfigured: OverheadVisibility | undefined,
): OverheadVisibility {
  return persisted ?? platformConfigured ?? DEFAULT_OVERHEAD_VISIBILITY;
}

/**
 * Why a resume happened, for the notice. `resumedBy` cannot answer this: it
 * only says whether a chat identity was supplied, and the daemon reaches
 * `resumeSession` for two different reasons without one — boot restore, and
 * an operator re-enabling a platform from the UI (Codex review). The third is
 * a routine that targets this session (#570), which also decides the posture
 * the CLI is respawned with.
 */
export type ResumeTrigger = 'boot' | 'platform-enabled' | RoutineResumeTrigger;

export interface RoutineResumeTrigger {
  kind: 'routine';
  /** The routine's name, for the notice in the thread. */
  name: string;
  /** Ask for approval per action during this run, whatever the platform's mode. */
  forceInteractive: boolean;
}

export async function resumeSession(
  state: PersistedSession,
  ctx: SessionContext,
  resumedBy?: string,
  trigger: ResumeTrigger = 'boot'
): Promise<void> {
  // Idempotency guard: a resume can be triggered from two sides at once
  // (startup resume-all and an incoming message via resumePausedSession).
  // If this key is already registered or a start/resume is in flight, there
  // is nothing to do — resumePausedSession delivers its message through the
  // registered session afterwards.
  if (state.threadId && state.platformId) {
    const sessionKey = compositeSessionId(state.platformId, state.threadId);
    // Defensive: some callers (and tests) construct minimal contexts — the
    // guard is an optimization, resumeSessionImpl revalidates everything.
    const sessions = ctx.state?.sessions as Map<string, Session> | undefined;
    if (sessions?.has(sessionKey)) {
      log.debug(`Session ${state.threadId.substring(0, 8)}... already active, skipping resume`);
      return;
    }
    const inFlight = inFlightSessionStarts.get(sessionKey);
    if (inFlight) {
      await inFlight.catch(() => {});
      return;
    }
    const attempt = resumeSessionImpl(state, ctx, resumedBy, trigger);
    inFlightSessionStarts.set(sessionKey, attempt);
    try {
      await attempt;
    } finally {
      inFlightSessionStarts.delete(sessionKey);
    }
    return;
  }
  await resumeSessionImpl(state, ctx, resumedBy, trigger);
}

async function resumeSessionImpl(
  state: PersistedSession,
  ctx: SessionContext,
  resumedBy?: string,
  trigger: ResumeTrigger = 'boot'
): Promise<void> {
  // Validate required fields - skip gracefully if critical data is missing
  if (!state.threadId || !state.platformId || !state.claudeSessionId || !state.workingDir) {
    const missing = [
      !state.threadId && 'threadId',
      !state.platformId && 'platformId',
      !state.claudeSessionId && 'claudeSessionId',
      !state.workingDir && 'workingDir',
    ].filter(Boolean).join(', ');
    log.warn(`Skipping session with missing required fields: ${missing}`);
    return;
  }

  const shortId = state.threadId.substring(0, 8);

  // Get platform for this session
  const platforms = ctx.state.platforms as Map<string, PlatformClient>;
  const platform = platforms.get(state.platformId);
  if (!platform) {
    log.warn(`Platform ${state.platformId} not registered, skipping resume for ${shortId}...`);
    return;
  }

  // A persisted DCM session must not resume when the platform no longer runs
  // in direct channel mode — it would keep posting channel-root messages into
  // a channel that has gone back to thread-per-session.
  if (isDcmThreadId(state.threadId) && !platform.directChannelMode?.enabled) {
    log.warn(`Direct channel mode disabled for ${state.platformId}, dropping persisted DCM session`);
    ctx.state.sessionStore.remove(`${state.platformId}:${state.threadId}`);
    return;
  }

  // Verify thread still exists. A synthetic DCM id is not a real post — the
  // "thread" is the channel itself, which always exists — so skip the check.
  if (!isDcmThreadId(state.threadId)) {
    const threadPost = await platform.getPost(state.threadId);
    if (!threadPost) {
      log.warn(`Thread ${shortId}... deleted, skipping resume`);
      ctx.state.sessionStore.remove(`${state.platformId}:${state.threadId}`);
      return;
    }
  }

  // Check max sessions limit
  if (ctx.state.sessions.size >= ctx.config.maxSessions) {
    log.warn(`Max sessions reached, skipping resume for ${shortId}...`);
    return;
  }

  // Verify working directory exists
  if (!existsSync(state.workingDir)) {
    log.warn(`Working directory ${state.workingDir} no longer exists, skipping resume for ${shortId}...`);
    ctx.state.sessionStore.remove(`${state.platformId}:${state.threadId}`);
    const resumeFormatter = platform.getFormatter();
    // Create a temporary pseudo-session just for posting the message
    const tempSession = {
      platform,
      threadId: state.threadId,
      sessionId: `${state.platformId}:${state.threadId}`,
    } as Session;
    await withErrorHandling(
      () => post(tempSession, 'warning', `${resumeFormatter.formatBold('Cannot resume session')} - working directory no longer exists:\n${resumeFormatter.formatCode(state.workingDir)}\n\nPlease start a new session.`),
      { action: 'Post resume failure notification' }
    );
    return;
  }

  const platformId = state.platformId;
  const sessionId = ctx.ops.getSessionId(platformId, state.threadId);

  // Resume: honor the bot's current permissionMode, with one asymmetry:
  // - A session that opted into `default` via `!permissions default|interactive`
  //   keeps `default` across bot restart (stickiness persists via
  //   `state.forceInteractivePermissions`). Safer-than-default overrides win.
  // - `auto` and `bypass` per-session overrides are NOT persisted — resumed
  //   sessions inherit whatever the bot-wide mode is at resume time. If a
  //   user had run `!permissions auto` before a crash, they pick up the
  //   bot-wide default on resume and would need to rerun the command.
  // - A run started by a routine brings its own approval posture. It can only
  //   narrow: an autonomous routine does not lift the user's own `default`.
  //   An "Allow all" from an earlier run needs no handling here, because it
  //   lives in the MCP child's memory and this resume spawns a new child.
  const routineTrigger = typeof trigger === 'object' ? trigger : undefined;
  const routineResume = routineTrigger
    ? {
        forceInteractive: routineTrigger.forceInteractive,
        // A second fire with no human in between must not record the first
        // fire's flag as the session's own.
        wasUnattended: state.routineResume?.wasUnattended ?? _resumedUnattended(state),
      }
    : state.routineResume;
  // Settled before the CLI options are built: the MCP child gets its tool
  // gates at spawn, so a flag set afterwards would withhold nothing.
  const unattended = routineTrigger !== undefined || _resumedUnattended(state);
  const routineForcesInteractive = routineResume?.forceInteractive === true;
  // Each scheduled run has its own budget, like one that starts a session.
  if (routineTrigger) grantBudget(state);
  const resumePermissionMode: PermissionMode =
    state.forceInteractivePermissions || routineForcesInteractive ? 'default' : ctx.ops.getPermissionMode(state.platformId);
  // Resume MUST re-use the same Claude account the session started on —
  // for OAuth accounts the conversation history lives under that HOME.
  // acquireClaudeAccount honors preferredId even if it is currently cooling.
  // threadId is passed as a fallback for legacy sessions persisted before
  // sticky-by-thread binding existed: when state.claudeAccountId is missing,
  // the pool can re-derive the same sticky account from the thread.
  const account = ctx.ops.acquireClaudeAccount(state.claudeAccountId, state.threadId);
  if (state.claudeAccountId && !account) {
    log.warn(
      `Persisted session referenced Claude account "${state.claudeAccountId}" ` +
      `which is no longer configured — resuming under default env`
    );
  }

  const identity: SessionIdentity = {
    platform,
    platformId,
    threadId: state.threadId,
    sessionId,
    claudeSessionId: state.claudeSessionId,
    workingDir: state.workingDir,
    startedBy: state.startedBy,
    sessionAllowedUsers: sessionAllowedUserSet(state),
    userAttribution: state.userAttribution ?? false,
    // An explicit false is kept: see `releaseRoutineResume` (routine-resume.ts).
    unattended: unattended || state.unattended,
    budget: state.budget && { ...state.budget, respawnNeeded: undefined },
    worktreeInfo: state.worktreeInfo,
  };
  const { claude, accountId, attach } = await prepareClaude(identity, ctx, {
    permissionMode: resumePermissionMode, resume: true, account,
  });

  // Rebuild Session object from persisted state
  const session: Session = {
    ...identity,
    claudeAccountId: accountId,
    routineResume,
    startedByDisplayName: state.startedByDisplayName,
    startedAt: new Date(state.startedAt),
    lastActivityAt: new Date(),
    sessionNumber: state.sessionNumber ?? 1,
    claude,
    planApproved: state.planApproved ?? false,
    forceInteractivePermissions: state.forceInteractivePermissions ?? false,
    // Not persisted, so the mode a routine imposed ends with this process.
    permissionModeOverride: routineForcesInteractive ? 'default' : undefined,
    respondOnlyWhenMentioned: state.respondOnlyWhenMentioned ?? false,
    sessionStartPostId: state.sessionStartPostId ?? null,
    sessionHeaderMode: resumeSessionHeaderMode(
      state.sessionHeaderMode,
      ctx.ops.getPlatformOverhead(platformId).sessionHeader,
    ),
    // NOTE: Task state (tasksPostId, lastTasksContent, etc.) is now managed by MessageManager.
    // These fields are NOT set here - MessageManager is hydrated with them below.
    timers: createSessionTimers(),
    lifecycle: createResumedLifecycle(state.resumeFailCount ?? 0),
    timeoutWarningPosted: false,
    isWorktreeOwner: state.isWorktreeOwner,
    pendingWorktreePrompt: state.pendingWorktreePrompt,
    worktreePromptDisabled: state.worktreePromptDisabled,
    queuedPrompt: state.queuedPrompt,
    queuedByUsername: state.queuedByUsername,
    queuedFiles: state.queuedFiles,
    firstPrompt: state.firstPrompt,
    needsContextPromptOnNextMessage: state.needsContextPromptOnNextMessage,
    sessionTitle: state.sessionTitle,
    sessionDescription: state.sessionDescription,
    sessionTags: state.sessionTags || [],
    pullRequestUrl: state.pullRequestUrl,
    messageCount: state.messageCount ?? 0,
    isProcessing: false,  // Resumed sessions are idle until user sends a message
    lifecyclePostId: state.lifecyclePostId,  // Pass through for resume message handling
    lifecycleNotice: state.lifecycleNotice,
    recentEvents: [],  // Bug report context: recent tool uses/errors (cleared on resume)
    // Thread logger for persisting events to disk (appends to existing log)
    threadLogger: createThreadLogger(platformId, state.threadId, state.claudeSessionId, {
      enabled: ctx.config.threadLogsEnabled ?? true,
    }),
  };

  // Auto-detect worktree info if workingDir is a worktree but worktreeInfo is not set
  // This handles sessions that were created before worktreeInfo tracking was added,
  // or sessions that were started directly in a worktree directory
  if (!session.worktreeInfo) {
    const detected = await detectWorktreeInfo(session.workingDir);
    if (detected) {
      session.worktreeInfo = {
        repoRoot: detected.repoRoot,
        worktreePath: detected.worktreePath,
        branch: detected.branch,
      };
      log.info(`Auto-detected worktree info for resumed session: branch=${detected.branch}`);
    }
  }

  attach(session);

  // Restore task list from persisted state (hydrates + bumps to bottom)
  await session.messageManager?.restoreTaskListFromPersistence({
    tasksPostId: state.tasksPostId,
    lastTasksContent: state.lastTasksContent,
    tasksCompleted: state.tasksCompleted,
    tasksMinimized: state.tasksMinimized,
  });

  // Restore the incremental task tracker: without it, post-resume TaskUpdate
  // calls hit an empty tracker and render "Task #N" placeholders instead of
  // real subjects (absent on pre-1.24.1 persisted data → starts empty).
  session.messageManager?.restoreTaskTracker(state.taskTrackerState);

  // Log session resume
  if (resumedBy) session.lastActorUsername = resumedBy;
  auditLog(session.platformId, {
    threadId: session.threadId,
    sessionId: session.sessionId,
    actor: resumedBy ?? session.startedBy,
    kind: 'session_resume',
    ...(routineTrigger ? { detail: `by routine: ${routineTrigger.name}` } : {}),
  });
  session.threadLogger?.logLifecycle('resume', {
    username: state.startedBy,
    workingDir: state.workingDir,
  });

  registerSession(session, ctx);

  // Register worktree user for reference counting (if session has a worktree)
  if (session.worktreeInfo) {
    ctx.ops.registerWorktreeUser(session.worktreeInfo.worktreePath, sessionId);
  }
  if (state.sessionStartPostId) {
    ctx.ops.registerPost(state.sessionStartPostId, state);
  }
  // Register task post for reaction routing (task collapse toggle)
  if (state.tasksPostId) {
    ctx.ops.registerPost(state.tasksPostId, state);
  }

  try {
    claude.start();
    sessionLog(session).info(`🔄 Session resumed (@${state.startedBy})`);

    await postResumeNotices(session, state, ctx, resumedBy, trigger);

    // Update session header
    await ctx.ops.updateSessionHeader(session);

    // Update sticky channel message with resumed session
    await ctx.ops.updateStickyMessage();

    // Co-author onboarding: if collaborators in this session haven't yet
    // registered a GitHub noreply email, remind them once on resume so
    // they get the chance to fix it before the next commit. Quiet for solo
    // sessions and for sessions where everyone has already registered.
    await postResumeCoAuthorOnboarding(session, ctx);

    // Update persistence with new activity time. Not when Claude already exited
    // again: handleExit stored that, and this would store it as active.
    if (ctx.state.sessions.get(sessionId) === session) ctx.ops.persistSession(session);
  } catch (err) {
    log.error(`Failed to resume session ${shortId}`, err instanceof Error ? err : undefined);
    await cleanupSession(session, ctx, { auditReason: 'resume-failed' });
    ctx.state.sessionStore.remove(sessionId);

    // Try to notify user
    const failFormatter = session.platform.getFormatter();
    await withErrorHandling(
      () => post(session, 'warning', `${failFormatter.formatBold('Could not resume previous session.')} Starting fresh.\n${failFormatter.formatItalic('Your previous conversation context is preserved, but Claude needs to re-read it.')}`),
      { action: 'Post resume failure notification', session }
    );

    // Update sticky message after session removal
    await ctx.ops.updateStickyMessage();
  }
}

/**
 * Tell the thread that the session is back, and that a turn was lost if one was
 * open when the bot went away.
 */
async function postResumeNotices(
  session: Session,
  state: PersistedSession,
  ctx: SessionContext,
  resumedBy: string | undefined,
  trigger: ResumeTrigger,
): Promise<void> {
  const routineTrigger = typeof trigger === 'object' ? trigger : undefined;

  // Post or update resume message
  // If we have a lifecyclePostId, this was a timeout/shutdown - update that post
  // Otherwise create a new post (normal for old persisted sessions without lifecyclePostId)
  const sessionFormatter = session.platform.getFormatter();
  // What to say depends on why this resume happened. A person who asked for it
  // is about to act, so inviting them to carry on is right. Nobody asked for the
  // other two, and there a turn that was in flight is simply gone:
  // `isProcessing` starts false and nothing is sent to the CLI (#533).
  const askedForByAPerson = resumedBy !== undefined;
  const outcome = askedForByAPerson
    ? 'Reconnected to Claude session. You can continue where you left off.'
    : routineTrigger
      ? 'This is a scheduled run. Send a message to take over.'
    : trigger === 'platform-enabled'
      ? 'Conversation history is intact, but anything that was still running when the platform was disabled has stopped — send a message to pick it up.'
      : 'Conversation history is intact, but anything that was still running when the bot stopped did not survive the restart — send a message to pick it up.';

  if (session.lifecyclePostId) {
    const postId = session.lifecyclePostId;
    // Attributed only when someone actually asked. On a boot resume the
    // daemon did it, and crediting the session owner reads as though they
    // were here (Gemini review).
    const by = askedForByAPerson
      ? ` by ${sessionFormatter.formatUserMention(session.startedBy)}`
      : routineTrigger
        ? ` by routine ${sessionFormatter.formatBold(routineTrigger.name)}`
      : trigger === 'platform-enabled'
        ? ' (platform re-enabled)'
        : ` after bot restart (v${VERSION})`;
    const resumeMsg = `🔄 ${sessionFormatter.formatBold('Session resumed')}${by}\n${sessionFormatter.formatItalic(outcome)}`;
    // The return is not kept: lifecyclePostId is cleared just below.
    const updated = updateLifecycleNotice(
      session,
      'resumed',
      () => withErrorHandling(
        () => session.platform.updatePost(postId, resumeMsg),
        { action: 'Update timeout/shutdown post for resume', session }
      ),
      () => withErrorHandling(
        () => session.platform.createPost(resumeMsg, session.threadId),
        { action: 'Post resume notice', session }
      ),
    );
    // Clear the paused state since we're now active again. Before the await, so
    // it cannot undo the pause of a process that exits in the meantime.
    session.lifecyclePostId = undefined;
    transitionTo(session, 'active');
    await updated;
  } else if (shouldPostLifecycle(
    ctx.ops.getPlatformOverhead(session.platformId).lifecycle,
    'resumed'
  )) {
    // Fallback: create new post if no lifecyclePostId (e.g., old persisted
    // sessions). Gated, unlike the branch above: that one EDITS the pause
    // post, this one adds a post and a push notification. At `hidden` the
    // pause post is suppressed, so this branch is the only one ever taken —
    // and a quiet thread announced a bot restart on every resume.
    const suffix = routineTrigger ? ` by routine ${sessionFormatter.formatBold(routineTrigger.name)}` : trigger === 'platform-enabled' ? ' (platform re-enabled)' : ` after bot restart (v${VERSION})`;
    const restartMsg = `${sessionFormatter.formatBold('Session resumed')}${suffix}\n${sessionFormatter.formatItalic(outcome)}`;
    await deliverLifecycleNotice(
      session,
      ctx.ops.getPlatformOverhead(session.platformId).lifecycleDelivery,
      'resumed',
      () => post(session, 'resume', restartMsg),
      (id) => session.platform.updatePost(id, `🔄 ${restartMsg}`),
    );
  }

  // A turn was open when the bot went away, and nobody has been told. The
  // notice above cannot carry this: it usually edits the shutdown post, which
  // notifies no one, and a quiet platform may not show it at all. Like
  // `abnormal-exit` this reports a failure, so no visibility setting hides it.
  if (state.openTurnAt && !askedForByAPerson) {
    const cause = trigger === 'platform-enabled' ? 'the platform was disabled' : 'the bot stopped';
    await withErrorHandling(
      () => post(
        session,
        'warning',
        `${sessionFormatter.formatBold('Turn cut off')} - Claude was still working when ${cause}, and that turn did not finish. ` +
        `Its last step may have taken effect without being recorded, so have Claude check before repeating it. Send a message to continue.`,
      ),
      { action: 'Post cut-off turn notice', session },
    );
  }
}

/**
 * Take a stale tombstone off a record that is about to be resumed. Callers
 * check `isRevivable` and authorization first.
 */
export function reviveTombstone(state: PersistedSession, ctx: SessionContext, by: string): void {
  if (!state.cleanedAt) return;
  log.info(`🪦 Reviving soft-deleted session ${state.threadId.substring(0, 8)}... (resumed by ${by})`);
  delete state.cleanedAt;
  // Both fields, or the record carries a reason for an ending that no longer
  // happened. `resolveEndReason` reads it as undefined without `cleanedAt`,
  // so this is hygiene rather than a bug — but the pair is written together
  // and has to be cleared together, or the next reader has to know that.
  delete state.endReason;
  // Written back here rather than left to the resume's own persistence: the
  // tombstone has to be off DISK, not just off this object, or a restart
  // before the next save puts the thread straight back in the trap.
  ctx.state.sessionStore.save(compositeSessionId(state.platformId, state.threadId), state);
}

/**
 * Resume a paused session and send a message to it.
 */
export async function resumePausedSession(
  threadId: string,
  message: string,
  files: PlatformFile[] | undefined,
  ctx: SessionContext,
  username: string,
  platformId: string
): Promise<void> {
  // Find persisted session by raw threadId, scoped to the message's platform.
  //
  // This MUST use the same any-state lookup the paused-session gate in
  // message-handler uses (`registry.getPersistedByThreadId`), not `load()`.
  // `load()` skips soft-deleted records; the gate does not. When the two
  // disagreed, a soft-deleted record routed every message into the paused
  // branch and then died here on "No persisted session found" — and because
  // the paused branch owns the message, the new-session path never ran
  // either. The thread was unreachable in both directions.
  //
  // In direct channel mode, where the channel IS the session, that made the
  // whole channel permanently deaf the moment `!stop` soft-deleted its record.
  const state = ctx.state.sessionStore.findByThreadIdAnyState(threadId, platformId);
  if (!state) {
    log.debug(`No persisted session found for ${threadId.substring(0, 8)}...`);
    return;
  }

  // The gate upstream already hides stopped records, but this is a public sink
  // and the rule belongs where the resurrection actually happens. Any-state
  // means any state — including one whose conversation is over.
  if (!isRevivable(state)) {
    log.debug(`Not resuming stopped session ${threadId.substring(0, 8)}... — it ended`);
    return;
  }

  const shortId = threadId.substring(0, 8);

  // Fail-closed authorization gate (#388). Resume previously ran purely from
  // persisted state with no identity check at the sink — the core gap that let
  // an unauthorized user reach Claude. Rebuild the session allowlist from the
  // persisted state (defensive default to the original owner if the array is
  // missing) and check it alongside the platform's global allowlist.
  const platform = (ctx.state.platforms as Map<string, PlatformClient>).get(state.platformId);
  if (!platform) {
    log.warn(`auth.denied.resume: platform '${state.platformId}' not found for ${shortId}...`);
    return;
  }
  const sessionAllowedUsers = sessionAllowedUserSet(state);
  if (!isAuthorizedForSession({ username, platform, sessionAllowedUsers })) {
    log.warn(`auth.denied.resume: @${username || 'unknown'} not authorized to resume ${shortId}...`);
    return;
  }
  message = messageFrom(message, username, state, platform);
  // A record we are about to revive must stop being a tombstone, or `load()`
  // hides it again and the thread is trapped on the next lookup that uses it.
  // Clearing it here — after the authorization gate, so a refused resume
  // cannot launder a soft-deleted session back into the visible set — makes
  // the revival stick.
  reviveTombstone(state, ctx, `@${username}`);

  // Released before the respawn, so the new process starts attended.
  handOverToPerson(state, ctx.ops.getSpendLimits());
  grantBudgetIfExhausted(state);

  log.info(`🔄 Resuming paused session ${shortId}... for new message`);

  // Resume the session
  await resumeSession(state, ctx, username);

  // Wait a moment for the session to be ready, then send the message.
  //
  // Resolved by COMPOSITE key, not by raw thread id. `findSessionByThreadId`
  // scans every platform and returns the first match, so if another platform
  // already had a live session under the same raw thread id, this message and
  // its attachments would be handed to that session's messageManager —
  // straight past its authorization gate. platformId is the store's hard
  // privacy boundary; the lookup that delivers the message has to honour it
  // too, not just the one that finds the record.
  const session = (ctx.state.sessions as Map<string, Session>).get(
    compositeSessionId(state.platformId, state.threadId)
  );
  if (session && session.claude.isRunning() && session.messageManager) {
    // Again on the live session: when a routine's resume was already in
    // flight, resumeSession above waited for that one instead of ours.
    handOverToPerson(session, ctx.ops.getSpendLimits());
    await renewBudgetForMessage(session, ctx);
    // Increment message counter and delegate to MessageManager
    session.messageCount++;
    await session.messageManager.handleUserMessage(message, files, username);
  } else {
    log.warn(`Failed to resume session ${shortId}..., could not send message`);
  }
}
