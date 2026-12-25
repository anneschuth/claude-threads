/** Warns about idle sessions and stops the ones that timed out. */

import { scheduleDistillation } from '../memory/distiller.js';
import { post } from '../operations/post-helpers/index.js';
import type { SessionContext } from '../operations/session-context/index.js';
import { withErrorHandling } from '../utils/error-handler/index.js';
import { createLogger } from '../utils/logger.js';
import { createSessionLog } from '../utils/session-log.js';
import { killSession } from './exit.js';
import { deliverLifecycleNotice, updateLifecycleNotice } from './lifecycle-delivery.js';
import { shouldPostLifecycle } from './lifecycle-visibility.js';
import { isWaitingOnHuman } from './stall.js';
import { transitionTo } from './types.js';

const sessionLog = createSessionLog(createLogger('lifecycle'));


/**
 * Clean up idle sessions that have timed out.
 */
export async function cleanupIdleSessions(
  timeoutMs: number,
  warningMs: number,
  ctx: SessionContext
): Promise<void> {
  const now = Date.now();

  for (const [_sessionId, session] of ctx.state.sessions) {
    const idleMs = now - session.lastActivityAt.getTime();

    // Check for timeout
    if (idleMs > timeoutMs) {
      const waitingOnHuman = session.isProcessing && isWaitingOnHuman(session);
      sessionLog(session).info(
        waitingOnHuman
          ? `⏰ Session stopped after ${Math.round(idleMs / 60000)}min waiting on a human decision`
          : session.isProcessing
            ? `⏰ Session stopped responding - no events for ${Math.round(idleMs / 60000)}min with a turn open`
            : `⏰ Session timed out after ${Math.round(idleMs / 60000)}min idle`
      );

      const timeoutFormatter = session.platform.getFormatter();
      // A session reaped while `isProcessing` was never idle: it had an open
      // turn. Claiming inactivity there is false and sends the user looking in
      // the wrong place, so the cases get different text (#548). Three of them:
      // the turn is blocked on a human decision (the bot is waiting on *them*),
      // the turn went silent on its own (wedged CLI, dropped API connection, one
      // long-running tool), or the session was genuinely idle between turns.
      //
      // Plan approvals and questions are held in-process. An ordinary
      // permission prompt is owned by the MCP child, which reports it over the
      // decision bridge (#533).
      const timeoutMessage = waitingOnHuman
        ? `${timeoutFormatter.formatBold('Session still waiting')} for a reply - no answer for ${Math.round(idleMs / 60000)} minutes, so the turn was stopped\n\n💡 React with 🔄 to resume, or send a new message to continue.`
        : session.isProcessing
          ? `${timeoutFormatter.formatBold('Session stopped responding')} - no output for ${Math.round(idleMs / 60000)} minutes while a turn was still running\n\n💡 React with 🔄 to resume, or send a new message to continue.`
          : `${timeoutFormatter.formatBold('Session timed out')} after ${Math.round(idleMs / 60000)} minutes of inactivity\n\n💡 React with 🔄 to resume, or send a new message to continue.`;

      // Update existing warning post or create a new one
      if (session.lifecyclePostId) {
        // Update the existing warning post to show timeout
        const postId = session.lifecyclePostId;
        const anchor = await updateLifecycleNotice(
          session,
          'timed-out',
          () => withErrorHandling(
            () => session.platform.updatePost(postId, `⏱️ ${timeoutMessage}`),
            { action: 'Update timeout post', session }
          ),
          () => withErrorHandling(
            () => post(session, 'timeout', timeoutMessage),
            { action: 'Post session timeout', session }
          ),
        );
        if (anchor && anchor.id !== postId) {
          session.lifecyclePostId = anchor.id;
          ctx.ops.registerPost(anchor.id, session);
        }
      } else {
        // Create new timeout post (no warning was posted)
        const timeoutPost = shouldPostLifecycle(
          ctx.ops.getPlatformOverhead(session.platformId).lifecycle,
          'timed-out'
        )
          ? await deliverLifecycleNotice(
              session,
              ctx.ops.getPlatformOverhead(session.platformId).lifecycleDelivery,
              'timed-out',
              () => withErrorHandling(
                () => post(session, 'timeout', timeoutMessage),
                { action: 'Post session timeout', session }
              ),
              (id) => session.platform.updatePost(id, `⏱️ ${timeoutMessage}`),
            )
          : null;
        if (timeoutPost) {
          session.lifecyclePostId = timeoutPost.id;
          ctx.ops.registerPost(timeoutPost.id, session);
        }
      }
      // Mark as paused so it won't auto-resume on bot restart
      transitionTo(session, 'paused');
      ctx.ops.persistSession(session);

      // A timed-out thread is usually done — distill it into channel memory.
      // If it resumes and ends again later, the dedupe pass absorbs the second
      // distillation. (killSession(unpersist=false) itself does not distill.)
      scheduleDistillation(session, ctx, 'timeout');

      // Kill without unpersisting to allow resume
      await killSession(session, false, ctx, 'timeout');
      continue;
    }

    // Check for warning threshold (warn when X minutes before timeout)
    // warningMs = how long before timeout to warn (e.g., 5 min = 300000)
    // So warn when: idleMs > (timeoutMs - warningMs)
    const warningThresholdMs = timeoutMs - warningMs;
    const idleWarningWanted = shouldPostLifecycle(
      ctx.ops.getPlatformOverhead(session.platformId).lifecycle,
      'idle-warning'
    );
    if (idleWarningWanted && idleMs > warningThresholdMs && !session.timeoutWarningPosted) {
      const remainingMins = Math.max(0, Math.round((timeoutMs - idleMs) / 60000));
      const warningFormatter = session.platform.getFormatter();
      // Same distinction as the timeout branch (#548): with a turn open this
      // is not idleness, it is silence from a turn that should be producing
      // events. Naming it that way is the difference between "you forgot
      // about me" and "something may be wrong".
      const warnWaiting = session.isProcessing && isWaitingOnHuman(session);
      const warningMessage = warnWaiting
        ? `${warningFormatter.formatBold('Session still waiting')} for a reply - will stop in ~${remainingMins} minutes without one`
        : session.isProcessing
          ? `${warningFormatter.formatBold('No output for a while')} - a turn is still running; will stop in ~${remainingMins} minutes if nothing arrives`
          : `${warningFormatter.formatBold('Session idle')} - will timeout in ~${remainingMins} minutes without activity`;

      // Create the warning post and store its ID for later updates
      const warningPost = await deliverLifecycleNotice(
        session,
        ctx.ops.getPlatformOverhead(session.platformId).lifecycleDelivery,
        'idle-warning',
        () => withErrorHandling(
          () => post(session, 'timeout', warningMessage),
          { action: 'Post timeout warning', session }
        ),
        (id) => session.platform.updatePost(id, `⏱️ ${warningMessage}`),
      );
      if (warningPost) {
        session.lifecyclePostId = warningPost.id;
        ctx.ops.registerPost(warningPost.id, session);
      }
      session.timeoutWarningPosted = true;
      sessionLog(session).debug(`⏰ Idle warning posted`);
    }
  }
}
