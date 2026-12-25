/** Delivers a message to a running session. */

import { renewBudgetForMessage } from '../operations/commands/handler.js';
import type { SessionContext } from '../operations/session-context/index.js';
import type { PlatformClient, PlatformFile } from '../platform/index.js';
import { createLogger } from '../utils/logger.js';
import { createSessionLog } from '../utils/session-log.js';
import { neutralizeFileMentions } from '../utils/untrusted-text.js';
import { isAuthorizedForSession } from './authorization.js';
import { handOverToPerson } from './budget.js';
import { inFlightSessionStarts } from './start-guard.js';
import type { Session } from './types.js';

const sessionLog = createSessionLog(createLogger('lifecycle'));


/**
 * An invited guest talks to Claude, but does not get to read the bot's files:
 * `@path` in their message would attach a file without the permission prompt
 * that a Read of the same path goes through.
 */
export function messageFrom(
  message: string,
  username: string | undefined,
  session: { startedBy: string },
  platform: Pick<PlatformClient, 'isUserAllowed'>,
): string {
  const trusted = username === session.startedBy || (username !== undefined && platform.isUserAllowed(username));
  return trusted ? message : neutralizeFileMentions(message);
}

/**
 * Send a follow-up message to an existing session.
 *
 * This function handles:
 * - Context prompt flow (offering to include thread history)
 * - Delegating to MessageManager.handleUserMessage() for the normal flow
 */
export async function sendFollowUp(
  session: Session,
  message: string,
  files: PlatformFile[] | undefined,
  ctx: SessionContext,
  username?: string,
  displayName?: string,
  options?: { system?: boolean }
): Promise<void> {
  // Another message is already renewing the budget; Claude is down meanwhile.
  await session.budgetRespawn;

  // The session is registered before its Claude process finishes starting.
  // A message landing in that window must not be dropped — but only wait
  // when a start for this exact key is actually in flight; a genuinely dead
  // session still returns immediately.
  if (!session.claude.isRunning()) {
    if (!inFlightSessionStarts.has(session.sessionId)) return;
    const deadline = Date.now() + 10_000;
    while (!session.claude.isRunning() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!session.claude.isRunning()) {
      sessionLog(session).warn('sendFollowUp: Claude did not come up in time — message dropped');
      return;
    }
  }

  // Fail-closed authorization gate (#388). Internal/system follow-ups (e.g.
  // passthrough slash commands like /context, already gated upstream by the
  // command executor's isAllowed check) pass `system: true` and skip the
  // identity check. Every user-driven follow-up must carry a username that
  // clears the global allowlist or the session's own allowlist.
  if (!options?.system) {
    if (!isAuthorizedForSession({ username, platform: session.platform, sessionAllowedUsers: session.sessionAllowedUsers })) {
      sessionLog(session).warn(`auth.denied.sendFollowUp: @${username || 'unknown'} not authorized`);
      return;
    }
    message = messageFrom(message, username, session, session.platform);
  }

  // Audit-actor attribution only AFTER the gate — a rejected follow-up must
  // not poison the attribution of subsequent tool calls.
  if (username && !options?.system) session.lastActorUsername = username;

  // A person is talking to the session again, so it stops being a routine's.
  if (!options?.system) handOverToPerson(session, ctx.ops.getSpendLimits());
  // System follow-ups are commands someone typed, so they count as well.
  await renewBudgetForMessage(session, ctx);

  // Check if we need to offer context prompt (e.g., after !cd)
  // This must happen BEFORE MessageManager handles the message
  if (session.needsContextPromptOnNextMessage) {
    session.needsContextPromptOnNextMessage = false;

    // Prepare for message (flush, reset) but don't send yet
    await session.messageManager?.prepareForUserMessage();

    // offerContextPrompt processes files itself and surfaces skipped-file warnings.
    // We pass the raw text — file content is attached downstream when Claude is sent to.
    const contextOffered = await ctx.ops.offerContextPrompt(session, message, files, undefined, username);
    if (contextOffered) {
      // Context prompt was posted, message is queued - don't send directly
      session.lastActivityAt = new Date();
      return;
    }
    // No thread history or context prompt declined, fall through to send directly
  }

  // Delegate to MessageManager for the normal message flow
  // MessageManager handles: logging, flush/reset/bump, send to Claude, typing indicator
  if (!session.messageManager) {
    sessionLog(session).error('MessageManager not initialized - this should never happen');
    return;
  }

  // Increment message counter
  session.messageCount++;

  await session.messageManager.handleUserMessage(message, files, username, displayName);
}
