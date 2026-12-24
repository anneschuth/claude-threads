/**
 * Authorization decision helper for the session paths that invoke Claude.
 *
 * This is the single authoritative place that decides whether a given user is
 * allowed to drive Claude in a session. Every user-driven path routes through
 * it: startSession, sendFollowUp, resumePausedSession, and resume-from-reaction.
 * The two system-triggered resume paths (bulk restore after a bot restart)
 * carry no user identity and stay ungated by design.
 *
 * The decision is fail-closed: a missing, empty, or 'unknown' username is
 * denied. Authorization is granted only when the platform's global allowlist
 * accepts the user (which already returns true for an empty allowlist, i.e.
 * allow-all mode), or when the user is in the session's own allowlist (owner
 * plus anyone added via !invite or approved mid-session).
 */

import type { PlatformClient } from '../platform/index.js';
import { isDcmThreadId, resolveApprovals } from '../platform/utils.js';

export interface AuthorizationCheck {
  /** Username of the person trying to reach Claude. */
  username: string | undefined;
  /** Platform client whose global allowlist governs this session. */
  platform: PlatformClient;
  /**
   * Per-session allowlist (owner + invited/approved collaborators). Undefined
   * for a brand-new session that has no session allowlist yet, in which case
   * only the global allowlist applies.
   */
  sessionAllowedUsers?: Set<string>;
}

/**
 * Decide whether `username` may drive Claude in this session.
 *
 * Returns true when the platform's global allowlist accepts the user (empty
 * allowlist means allow-all), or when the user is present in the session's own
 * allowlist. Returns false for any missing, empty, or 'unknown' username.
 */
export function isAuthorizedForSession(check: AuthorizationCheck): boolean {
  const { username, platform, sessionAllowedUsers } = check;

  // Fail closed on a missing identity. 'unknown' is the sentinel some callers
  // use when they could not resolve a real username, so it is never authorized.
  if (!username || username === 'unknown') {
    return false;
  }

  if (platform.isUserAllowed(username)) {
    return true;
  }

  return sessionAllowedUsers?.has(username) ?? false;
}

/**
 * Decide whether `username` may wake a paused session.
 *
 * The one gate for both ways in: a message in the paused thread
 * (message-handler.ts) and a 🔄 reaction (reaction-router.ts). Under effective
 * approvals mode `owner` only participants may, unless the platform sets
 * `resumeBy: allowed_users`. That option opens waking alone: the caller is not
 * added to the session's allowlist, and the approval gates don't consult it.
 */
export function mayResumeSession(check: {
  username: string | undefined;
  platform: PlatformClient;
  state: { threadId: string; sessionAllowedUsers?: string[]; startedBy?: string };
}): boolean {
  const { username, platform, state } = check;
  const sessionAllowedUsers = sessionAllowedUserSet(state);
  if (!isAuthorizedForSession({ username, platform, sessionAllowedUsers })) return false;

  const participantsOnly =
    resolveApprovals(platform.approvals, isDcmThreadId(state.threadId)) === 'owner' &&
    platform.resumeBy !== 'allowed_users';
  return !participantsOnly || sessionAllowedUsers.has(username as string);
}

/**
 * A persisted session's allowlist as a Set, with the legacy fallback:
 * records from pre-collaboration versions lack `sessionAllowedUsers`, and
 * without falling back to the owner, `approvals: 'owner'` (which drops the
 * global-allowlist rescue) locks the owner out of their own session — the
 * CLAUDE.md backward-compat rule. This fallback used to be hand-copied at
 * six call sites; every reader of persisted allowlists must come through
 * here so a future fix lands once.
 */
export function sessionAllowedUserSet(state: {
  sessionAllowedUsers?: string[];
  startedBy?: string;
}): Set<string> {
  return new Set(state.sessionAllowedUsers || [state.startedBy].filter((u): u is string => !!u));
}
