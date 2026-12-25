/**
 * The shared admission shell for unattended session starts — routine runs
 * and watch fires. One policy for the gates both runners had hand-copied:
 *
 *   platform registered?      → else 'skipped'
 *   bot not shutting down?    → else 'skipped'
 *   creator still authorized? → else 'unauthorized' (observable, so the
 *                               caller can disable the routine/watch —
 *                               startSession's own fail-closed gate returns
 *                               silently, indistinguishable from success)
 *   session capacity left?    → else 'skipped'
 *   anchor thread free?       → else 'skipped' (re-checked HERE, with no
 *                               await between the check and startSession:
 *                               calling startSession while a start for the
 *                               same key is in flight would deliver the
 *                               synthetic prompt into that other session as
 *                               a follow-up)
 *   started and registered?   → else 'skipped' (phantom-'ok' would burn a
 *                               cooldown/period without a run)
 *
 * `resumeUnattendedSession` is the counterpart for routines bound to an
 * existing session. It shares the first four gates and adds its own.
 */

import type { SessionContext } from '../operations/session-context/index.js';
import type { PlatformClient } from '../platform/index.js';
import type { Session } from './types.js';
import { isAuthorizedForSession } from './authorization.js';
import { resumeSession, reviveTombstone, type RoutineResumeTrigger } from './resume.js';
import { startSession } from './start.js';
import { isSessionStartInFlight } from './start-guard.js';
import { isRevivable } from '../persistence/session-store.js';
import type { RoutineFireOutcome, RoutineTarget } from '../persistence/routines-store.js';

interface AdmissionRequest {
  ctx: SessionContext;
  platformId: string;
  /** The user the session runs as; re-gated against the platform allowlist per fire. */
  createdBy: string;
  /** Log prefix, e.g. `Routine "daily standup"`. */
  label: string;
  log: { debug(message: string): void; warn(message: string): void };
}

/** The gates every unattended run passes, whether it starts or resumes a session. */
function admit(opts: AdmissionRequest): { platform: PlatformClient } | { refused: RoutineFireOutcome } {
  const { ctx, platformId, createdBy, label, log } = opts;
  const platform = (ctx.state.platforms as ReadonlyMap<string, PlatformClient>).get(platformId);
  if (!platform) {
    log.debug(`${label}: platform ${platformId} not registered — skipping`);
    return { refused: { status: 'skipped', reason: 'the platform is not connected' } };
  }

  // Shutdown can wait minutes for open turns, and does not wait for new ones.
  // A run started now would be killed halfway; a skipped routine is retried
  // after the restart if its window is still open.
  if (ctx.state.isShuttingDown) {
    log.debug(`${label}: the bot is shutting down — skipping this run`);
    return { refused: { status: 'skipped', reason: 'the bot was restarting' } };
  }

  if (!isAuthorizedForSession({ username: createdBy, platform, sessionAllowedUsers: undefined })) {
    log.warn(`${label}: creator @${createdBy} no longer authorized on ${platformId}`);
    return { refused: { status: 'unauthorized' } };
  }

  if (ctx.state.sessions.size >= ctx.config.maxSessions) {
    log.debug(`${label}: at MAX_SESSIONS — skipping this run`);
    return { refused: { status: 'skipped', reason: 'the session limit was reached' } };
  }
  return { platform };
}

/**
 * The subscription gate: leave the rest of the quota to people. Costs one free
 * `/usage` probe, so it runs after the gates that need no I/O. An unknown
 * percentage lets the run through; an API key has none, and a failing probe
 * should not silently stop every routine.
 */
export async function unattendedUsageReason(ctx: SessionContext, accountId?: string): Promise<string | null> {
  const max = ctx.ops.getSpendLimits().unattendedMaxUsagePercent;
  if (max <= 0) return null;
  const used = await ctx.ops.getAccountUsagePercent(accountId);
  if (used === null || used < max) return null;
  return `Claude usage was at ${used}%, over the ${max}% limit for unattended runs`;
}

async function overUsageLimit(opts: AdmissionRequest, accountId?: string): Promise<RoutineFireOutcome | null> {
  const reason = await unattendedUsageReason(opts.ctx, accountId);
  if (!reason) return null;
  opts.log.warn(`${opts.label}: ${reason} — skipping this run`);
  return { status: 'skipped', reason };
}

export async function runUnattendedSession(opts: AdmissionRequest & {
  /**
   * Resolve the thread to anchor the session on — may post a root message
   * (routines) or return the triggering message's thread (watches). Runs
   * after the platform/authorization/capacity gates; return null to skip.
   */
  resolveAnchor(platform: PlatformClient): Promise<string | null> | string | null;
  /** Full session prompt, including any unattended-run framing prefix. */
  prompt: string;
  /** Force auto-inclusion of thread context (watch fires; see offerContextPrompt). */
  autoIncludeContext?: boolean;
  /**
   * When true, the fired session runs with interactive permissions even if the
   * platform is configured `skipPermissions: true` — every tool action then
   * needs a human 👍 in the thread. This is the watch/routine's per-item
   * `requireApproval` posture: an unattended run acting on untrusted content
   * must not silently execute tools unless the creator explicitly opted out.
   */
  forceApproval?: boolean;
}): Promise<RoutineFireOutcome> {
  const { ctx, platformId, createdBy, label, log } = opts;

  const admission = admit(opts);
  if ('refused' in admission) return admission.refused;
  const overLimit = await overUsageLimit(opts);
  if (overLimit) return overLimit;

  const threadRoot = await opts.resolveAnchor(admission.platform);
  if (!threadRoot) return { status: 'skipped', reason: 'there was no thread to run in' };

  const sessions = ctx.state.sessions as ReadonlyMap<string, Session>;
  const sessionKey = ctx.ops.getSessionId(platformId, threadRoot);
  if (sessions.has(sessionKey) || isSessionStartInFlight(sessionKey)) {
    log.debug(`${label}: thread already hosts a session (or one is starting) — skipping`);
    return { status: 'skipped', reason: 'the thread already had a session' };
  }

  await startSession(
    {
      prompt: opts.prompt,
      // Autonomous runs must not stall on interactive prompts.
      skipWorktreePrompt: true,
      autoIncludeContext: opts.autoIncludeContext,
      // Marks the session so the agent propose_routine/propose_watch tools
      // are suppressed — unattended work must not schedule more unattended
      // work (self-replication loop).
      unattended: true,
    },
    createdBy,
    undefined,
    threadRoot,
    platformId,
    ctx,
    undefined,
    // Per-item approval posture: force interactive permissions (persisted via
    // Session.forceInteractivePermissions) so tool actions require a human 👍
    // even under a skipPermissions platform. No-op on platforms already
    // running interactive. Omitted (undefined) when the creator chose autonomous.
    opts.forceApproval ? { forceInteractivePermissions: true } : undefined,
  );

  // startSession reports admission failures by posting, not throwing —
  // verify the session actually registered before reporting success.
  if (!sessions.has(sessionKey)) {
    log.debug(`${label}: startSession declined to start a session — skipping`);
    return { status: 'skipped', reason: 'the session could not start' };
  }
  return { status: 'ok' };
}

/**
 * Resume the session a routine is bound to and hand it the routine's prompt
 * (#570). Only a session that is not running qualifies: permissions and tool
 * gates are fixed when the CLI is spawned, so the respawn is the one moment
 * this run's posture can be applied.
 *
 * Everything that is not a resumable session is a skip, never a fresh start.
 * The user asked for this conversation, not for a new one.
 */
export async function resumeUnattendedSession(opts: AdmissionRequest & {
  target: RoutineTarget;
  /** Full prompt, including the framing that says no live user sent it. */
  prompt: string;
  trigger: RoutineResumeTrigger;
}): Promise<RoutineFireOutcome> {
  const { ctx, platformId, target, label, log } = opts;
  const skip = (reason: string): RoutineFireOutcome => {
    log.debug(`${label}: ${reason} — skipping`);
    return { status: 'skipped', reason };
  };

  const sessions = ctx.state.sessions as ReadonlyMap<string, Session>;
  const sessionKey = ctx.ops.getSessionId(platformId, target.threadId);
  // Ahead of the shared gates: an active session is the ordinary reason to
  // skip, and at MAX_SESSIONS it would otherwise be reported as a full bot.
  if (sessions.has(sessionKey) || isSessionStartInFlight(sessionKey)) {
    return skip('the session was active');
  }

  const admission = admit(opts);
  if ('refused' in admission) return admission.refused;

  if (ctx.ops.getSpendLimits().unattendedMaxUsagePercent > 0) {
    // Ahead of the checks on the record, which have to hold at the moment of
    // the resume: the probe takes long enough for someone to step in.
    const accountId = ctx.state.sessionStore.findByThreadIdAnyState(target.threadId, platformId)?.claudeAccountId;
    const overLimit = await overUsageLimit(opts, accountId);
    if (overLimit) return overLimit;
    if (sessions.has(sessionKey) || isSessionStartInFlight(sessionKey)) return skip('the session was active');
  }

  const state = ctx.state.sessionStore.findByThreadIdAnyState(target.threadId, platformId);
  if (!state) return skip('the session no longer exists');

  const sameSession =
    state.startedBy === target.owner &&
    (state.claudeSessionId === target.claudeSessionId || state.startedAt === target.sessionStartedAt);
  if (!sameSession) return skip('the thread now has a different session');
  // Stopped by the user stays stopped; only an aged-out record may come back.
  if (!isRevivable(state)) return skip('the session was stopped');

  reviveTombstone(state, ctx, label);
  await resumeSession(state, ctx, undefined, opts.trigger);

  const session = sessions.get(sessionKey);
  if (!session?.messageManager || !session.claude.isRunning()) {
    log.warn(`${label}: the session could not be resumed`);
    return { status: 'failed' };
  }
  // Someone wrote in the thread while the CLI was starting. It is their
  // session again, and the prompt would interleave with their turn.
  if (!session.routineResume) return skip('someone picked up the session');

  session.messageCount++;
  // No username: this turn must not be attributed to the owner.
  const sent = await session.messageManager.handleUserMessage(opts.prompt);
  return sent ? { status: 'ok' } : { status: 'failed' };
}
