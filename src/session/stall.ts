/**
 * Say so when an open turn goes quiet (#533 item 3).
 *
 * A dropped API connection or a wedged CLI leaves a turn open with nothing
 * arriving, and nobody finds out until they look. The bot cannot know that a
 * turn is stuck, but it can see that one is open, that no tool is running, that
 * it is not waiting for a person, and that nothing has come in for a while.
 *
 * It only posts. Interrupting stays with the people in the thread, and the idle
 * timeout still applies after this.
 */

import { post, updatePost } from '../operations/post-helpers/index.js';
import type { SessionContext } from '../operations/session-context/index.js';
import type { ClaudeEvent } from '../claude/cli.js';
import { createLogger } from '../utils/logger.js';
import { withErrorHandling } from '../utils/error-handler/index.js';
import { createSessionLog } from '../utils/session-log.js';
import { shouldPostLifecycle } from './lifecycle-visibility.js';
import type { Session } from './types.js';

const sessionLog = createSessionLog(createLogger('stall'));

const minutes = (ms: number): number => Math.round(ms / 60_000);

/** Whether the open turn cannot go on until a person reacts. */
export function isWaitingOnHuman(session: Session): boolean {
  const manager = session.messageManager;
  return manager?.hasPendingApproval() === true ||
    manager?.hasPendingQuestions() === true ||
    manager?.hasOpenPermissionPrompt() === true;
}

/**
 * Keep `openToolUses` current. Events bracket a tool call, with nothing in
 * between, so a 40-minute build is 40 minutes of healthy silence. Subagent
 * events count: their tools run just as long.
 */
export function trackOpenToolUses(session: Session, event: ClaudeEvent): void {
  if (event.type === 'result') {
    session.openToolUses = undefined;
    return;
  }
  if (event.type !== 'assistant' && event.type !== 'user') return;

  const content = (event.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return;
  for (const block of content as Array<{ type?: string; id?: string; tool_use_id?: string }>) {
    if (block.type === 'tool_use' && block.id) (session.openToolUses ??= new Set()).add(block.id);
    if (block.type === 'tool_result' && block.tool_use_id) session.openToolUses?.delete(block.tool_use_id);
  }
}

/** Post once per silence for every open turn that has been quiet for `stallMs`. */
export async function noticeStalledTurns(stallMs: number, ctx: SessionContext): Promise<void> {
  if (stallMs <= 0) return;

  for (const session of ctx.state.sessions.values()) {
    if (!session.openTurnAt || session.stallNotice || session.openToolUses?.size || isWaitingOnHuman(session)) continue;

    // The first prompt can be sent long after the session's last activity,
    // when it waited for an answer to the worktree or context question.
    const quietSince = Math.max(session.lastActivityAt.getTime(), session.openTurnAt.getTime());
    const quietMs = Date.now() - quietSince;
    if (quietMs < stallMs) continue;

    sessionLog(session).warn(`Open turn has been quiet for ${minutes(quietMs)}min with no tool running`);
    const notice: { quietSince: number; postId?: string } = { quietSince };
    session.stallNotice = notice;
    if (!shouldPostLifecycle(ctx.ops.getPlatformOverhead(session.platformId).lifecycle, 'stalled')) continue;

    const f = session.platform.getFormatter();
    const posted = await withErrorHandling(
      () => post(
        session,
        'warning',
        `${f.formatBold(`No output for ${minutes(quietMs)} minutes`)} - Claude is in the middle of a turn, but nothing is arriving and no tool is running. ` +
        `It may still be thinking, or its connection may have dropped. To stop it, send ${f.formatCode('!escape')} and then a new message.`,
      ),
      { action: 'Post stalled turn notice', session },
    );
    notice.postId = posted?.id;
    // Output that came back while the post was being made found no post to edit.
    if (session.stallNotice !== notice) await resolveNotice(session, notice);
  }
}

/** Claude is producing output again: correct the notice instead of leaving it up. */
export function clearStallNotice(session: Session): void {
  const notice = session.stallNotice;
  if (!notice) return;
  session.stallNotice = undefined;
  void resolveNotice(session, notice);
}

async function resolveNotice(session: Session, notice: { quietSince: number; postId?: string }): Promise<void> {
  if (!notice.postId) return;
  const f = session.platform.getFormatter();
  await updatePost(session, notice.postId, `✅ ${f.formatBold('Output resumed')} after ${minutes(Date.now() - notice.quietSince)} minutes of silence.`);
}
