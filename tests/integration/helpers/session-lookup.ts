/**
 * Find sessions by thread alone. The bot itself always addresses a session by
 * platform and thread; a test runs one bot and only has the thread at hand.
 */

import type { SessionManager } from '../../../src/session/index.js';
import type { Session } from '../../../src/session/types.js';
import type { PersistedSession } from '../../../src/persistence/session-store.js';

export function findSession(sessionManager: SessionManager, threadId: string): Session | undefined {
  return sessionManager.registry.getAll().find((s) => s.threadId === threadId);
}

function findPersisted(sessionManager: SessionManager, threadId: string): PersistedSession | undefined {
  for (const platformId of sessionManager.getContext().state.platforms.keys()) {
    const persisted = sessionManager.getPersistedSession(threadId, platformId);
    if (persisted) return persisted;
  }
  return undefined;
}

export function isInSessionThread(sessionManager: SessionManager, threadId: string): boolean {
  return findSession(sessionManager, threadId)?.claude.isRunning() ?? false;
}

export function hasPausedSession(sessionManager: SessionManager, threadId: string): boolean {
  return !findSession(sessionManager, threadId) && findPersisted(sessionManager, threadId) !== undefined;
}

/** The post with the session header, which also takes the control reactions. */
export function getSessionStartPostId(sessionManager: SessionManager, threadId: string): string | undefined {
  return findSession(sessionManager, threadId)?.sessionStartPostId
    ?? findPersisted(sessionManager, threadId)?.sessionStartPostId
    ?? undefined;
}

export async function killSession(sessionManager: SessionManager, threadId: string, unpersist = true): Promise<void> {
  const session = findSession(sessionManager, threadId);
  if (session) await sessionManager.killSession(session, unpersist);
}
