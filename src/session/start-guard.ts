/** Which sessions are being started or resumed right now. */


/**
 * In-flight session starts/resumes keyed by composite session id
 * (`platformId:threadId`). Two messages arriving during an asynchronous start
 * must not spawn two Claude processes for the same key — likely in direct
 * channel mode, where every channel message maps to the same synthetic key,
 * but the window also exists for two quick replies in a brand-new thread.
 */
export const inFlightSessionStarts = new Map<string, Promise<void>>();

/**
 * True while a start/resume for this composite session id is in flight but
 * not yet registered in `ctx.state.sessions`. Unattended callers (watch
 * fires) must treat an in-flight start like an existing session: calling
 * startSession during the window would deliver their synthetic prompt into
 * the other start's session as a follow-up.
 */
export function isSessionStartInFlight(sessionId: string): boolean {
  return inFlightSessionStarts.has(sessionId);
}
