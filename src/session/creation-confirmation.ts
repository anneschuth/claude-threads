/** Saves a routine or watch once a person has approved its confirmation card. */

import { auditLog } from '../persistence/audit-log.js';
import { withErrorHandling } from '../utils/error-handler/index.js';
import { createLogger } from '../utils/logger.js';
import { createSessionLog } from '../utils/session-log.js';
import type { Session } from './types.js';

const sessionLog = createSessionLog(createLogger('lifecycle'));


/**
 * Shared body of the routine/watch creation-confirmation listeners: audit,
 * thread-log, and — on approval — a crash-guarded store write followed by a
 * confirmation-card update. EventEmitter never awaits listeners, so the
 * store write is try/caught into the visible-failure path: an fs error at
 * 👍-time must not become a process-killing unhandled rejection.
 */
export async function handleCreationConfirmation(
  session: Session,
  payload: { approved: boolean; parsed: { name: string; target?: 'thread' }; requestedBy: string; decidedBy: string; postId: string; proposedByAgent?: boolean; requireApproval?: boolean },
  flavor: {
    /** Audit tool name and user-facing noun ('routine' | 'watch'). */
    tool: string;
    /** Log prefix incl. emoji (e.g. '🕘 Routine'). */
    logPrefix: string;
    /** Store file noun for the write-failure message ('routines' | 'watches'). */
    fileNoun: string;
    /** Perform the store write; returns the saved name and list position. */
    save(): Promise<{ ok: true; name: string; position: number } | { ok: false; error: string }>;
    /** Confirmation-card text for a successful save. */
    savedText(formatter: ReturnType<Session['platform']['getFormatter']>, position: number, name: string): string;
  },
): Promise<void> {
  const { approved, parsed, requestedBy, decidedBy, postId, proposedByAgent } = payload;
  // Agent proposals skip the owner gate the `!routine`/`!watch` commands
  // apply at REQUEST time (Claude has no requesting user to gate), so the
  // equivalent gate applies at APPROVAL time: only the session owner or a
  // platform-allowlisted user may approve — a temporarily `!invite`d guest
  // passes the reaction-router's participant check but must not be able to
  // stand up unattended work running as the owner.
  if (proposedByAgent && approved &&
      decidedBy !== session.startedBy && !session.platform.isUserAllowed(decidedBy)) {
    auditLog(session.platformId, {
      threadId: session.threadId,
      sessionId: session.sessionId,
      actor: decidedBy,
      kind: 'command',
      tool: flavor.tool,
      detail: `unauthorized-approval: ${parsed.name} (proposed by Claude in @${requestedBy}'s session)`,
    });
    const fmt = session.platform.getFormatter();
    await withErrorHandling(
      () => session.platform.updatePost(
        postId,
        `⚠️ Only ${fmt.formatUserMention(session.startedBy)} or allowed users can approve a ${flavor.tool} Claude proposed — nothing was saved.`,
      ),
      { action: `Update ${flavor.tool} confirmation post`, session },
    );
    sessionLog(session).warn(`${flavor.logPrefix} agent proposal "${parsed.name}": unauthorized approval by @${decidedBy} refused`);
    return;
  }
  // A thread-targeted routine wakes this very conversation as its owner, so
  // only the owner may stand one up (#570): not an allowlisted colleague, and
  // not a guest reacting to the owner's own card.
  if (parsed.target === 'thread' && approved && decidedBy !== session.startedBy) {
    auditLog(session.platformId, {
      threadId: session.threadId,
      sessionId: session.sessionId,
      actor: decidedBy,
      kind: 'command',
      tool: flavor.tool,
      detail: `unauthorized-approval: ${parsed.name} (resumes @${session.startedBy}'s session)`,
    });
    const fmt = session.platform.getFormatter();
    await withErrorHandling(
      () => session.platform.updatePost(
        postId,
        `⚠️ Only ${fmt.formatUserMention(session.startedBy)} can approve a ${flavor.tool} that resumes this session. Nothing was saved.`,
      ),
      { action: `Update ${flavor.tool} confirmation post`, session },
    );
    sessionLog(session).warn(`${flavor.logPrefix} "${parsed.name}": approval by non-owner @${decidedBy} refused`);
    return;
  }
  // The actor is the user whose REACTION decided the confirmation — the
  // requester is carried in the detail. Matches plan approvals, which audit
  // the reacting user; an auditor asking "who approved this unattended
  // trigger" must get the decider.
  auditLog(session.platformId, {
    threadId: session.threadId,
    sessionId: session.sessionId,
    actor: decidedBy,
    kind: 'command',
    tool: flavor.tool,
    detail: `${approved ? 'created' : 'discarded'}: ${parsed.name} (${proposedByAgent ? `proposed by Claude in @${requestedBy}'s session` : `requested by @${requestedBy}`})`,
  });
  session.threadLogger?.logCommand(flavor.tool, approved ? 'created' : 'discarded', decidedBy);
  if (!approved) {
    sessionLog(session).info(`${flavor.logPrefix} "${parsed.name}" discarded before saving`);
    return;
  }
  let result: { ok: true; name: string; position: number } | { ok: false; error: string };
  try {
    result = await flavor.save();
  } catch (err) {
    result = { ok: false, error: `could not write the ${flavor.fileNoun} file (${(err as Error).message})` };
  }
  const formatter = session.platform.getFormatter();
  if (result.ok) {
    const { position, name } = result;
    await withErrorHandling(
      () => session.platform.updatePost(postId, flavor.savedText(formatter, position, name)),
      { action: `Update ${flavor.tool} confirmation post`, session },
    );
    sessionLog(session).info(`${flavor.logPrefix} "${name}" saved by @${requestedBy}`);
  } else {
    const { error } = result;
    await withErrorHandling(
      () => session.platform.updatePost(postId, `⚠️ Could not save ${flavor.tool}: ${error}`),
      { action: `Update ${flavor.tool} confirmation post`, session },
    );
    sessionLog(session).warn(`${flavor.logPrefix} save failed: ${error}`);
  }
}
