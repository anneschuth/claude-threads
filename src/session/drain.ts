/**
 * Let open turns finish before a deliberate restart (#533 item 4).
 *
 * A turn killed halfway can leave a push or an API call that happened but was
 * never recorded. Waiting for the turn's `result` avoids that, which beats
 * reporting it afterwards.
 */

import type { Session } from './types.js';

const POLL_MS = 200;

export interface DrainOptions {
  timeoutMs: number;
  /** Ends the wait early, e.g. on a second Ctrl+C. */
  signal?: AbortSignal;
  /** Called once, with the number of turns, when there is something to wait for. */
  onWait?: (turns: number) => void;
}

/** Waiting for a person's answer can take hours, and the turn cannot finish without it. */
function waitsOnHuman(session: Session): boolean {
  return session.messageManager?.hasPendingApproval() === true ||
    session.messageManager?.hasPendingQuestions() === true;
}

/**
 * Wait until the turns that are open now have ended, or the timeout passes.
 * Turns opened during the wait are not waited for, so a busy channel cannot
 * hold up the restart. Returns how many turns were still open.
 */
export async function drainOpenTurns(
  getSessions: () => Iterable<Session>,
  { timeoutMs, signal, onWait }: DrainOptions,
): Promise<number> {
  const open = new Map<Session, { openedAt: Date; wasProcessing: boolean }>();
  for (const session of getSessions()) {
    if (session.openTurnAt) open.set(session, { openedAt: session.openTurnAt, wasProcessing: session.isProcessing });
  }

  // A turn that ends in an error during shutdown keeps its `openTurnAt` (the
  // event handler cannot tell it from the kill), so look at isProcessing too.
  const ended = (session: Session, { openedAt, wasProcessing }: { openedAt: Date; wasProcessing: boolean }) =>
    session.openTurnAt !== openedAt || (wasProcessing && !session.isProcessing);

  const drop = (): number => {
    const alive = new Set(getSessions());
    for (const [session, turn] of open) {
      if (ended(session, turn) || !alive.has(session) || waitsOnHuman(session)) open.delete(session);
    }
    return open.size;
  };

  if (timeoutMs <= 0 || drop() === 0) return open.size;
  onWait?.(open.size);

  const deadline = Date.now() + timeoutMs;
  while (drop() > 0 && Date.now() < deadline && !signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, Math.max(1, deadline - Date.now()))));
  }
  return open.size;
}
