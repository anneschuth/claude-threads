/** Routes what a session's Claude process reports to the bot. */

import type { ClaudeEvent, RateLimitHit } from '../claude/cli.js';
import { cooldownDeadline } from '../claude/rate-limit-detector.js';
import { post } from '../operations/post-helpers/index.js';
import type { SessionContext } from '../operations/session-context/index.js';
import { createLogger } from '../utils/logger.js';
import { createSessionLog } from '../utils/session-log.js';
import type { Session } from './types.js';

const sessionLog = createSessionLog(createLogger('lifecycle'));

/**
 * React to a rate-limit signal from Claude CLI.
 *
 * Puts the current account into cooldown so future `acquire()` calls route new
 * sessions to other accounts. Posts a heads-up in the session thread. The
 * session itself is not killed here — Claude CLI will surface the error in its
 * own output and the user can decide (wait, use another session, etc.).
 */
export function handleRateLimit(session: Session, hit: RateLimitHit, ctx: SessionContext): void {
  if (!session.claudeAccountId) {
    sessionLog(session).warn(`Rate limit hit in single-account mode — cannot reroute`);
    return;
  }
  const deadline = cooldownDeadline(hit);
  ctx.ops.markClaudeAccountCooling(session.claudeAccountId, deadline);
  const minutes = Math.max(1, Math.ceil((deadline - Date.now()) / 60_000));
  sessionLog(session).warn(
    `Rate limit on account "${session.claudeAccountId}" — cooling for ~${minutes}min`
  );
  void post(
    session,
    'warning',
    `⚠️ Claude account \`${session.claudeAccountId}\` hit a rate limit. ` +
      `New sessions will use another account until it resets (~${minutes}min).`
  );
}

/** Route the events of the session's current Claude process to the bot. */
export function bindClaudeEvents(session: Session, ctx: SessionContext): void {
  const { claude, sessionId } = session;
  claude.on('event', (e: ClaudeEvent) => ctx.ops.handleEvent(sessionId, e));
  claude.on('exit', (code: number) => ctx.ops.handleExit(sessionId, code, claude));
  claude.on('rate-limit', (hit: RateLimitHit) => handleRateLimit(session, hit, ctx));
}
