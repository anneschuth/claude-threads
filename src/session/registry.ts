/**
 * SessionRegistry - Simple session tracking
 *
 * This is a pure data structure for tracking active sessions.
 * It does NOT contain business logic - just lookup and registration.
 *
 * Operations should find sessions via the registry, then call
 * operation handlers directly with the session.
 */

import type { Session } from './types.js';
import { isRevivable } from '../persistence/session-store.js';
import type { SessionStore, PersistedSession } from '../persistence/session-store.js';

/**
 * THE composite session id format (`platformId:threadId`). Every producer —
 * the registry, SessionManager, and lifecycle's in-flight-start keys — must
 * build ids through this function: the watch/routine runners consult
 * `isSessionStartInFlight` with ids from `ctx.ops.getSessionId`, so a
 * format drift between producers would silently disable that guard.
 */
export function compositeSessionId(platformId: string, threadId: string): string {
  return `${platformId}:${threadId}`;
}

/** The session a post belongs to. A `Session` or `PersistedSession` fits. */
export type PostOwner = Pick<Session, 'platformId' | 'threadId'>;

/** Post ids are only unique within a platform, so the index key carries both. */
function postKey(platformId: string, postId: string): string {
  return `${platformId}:${postId}`;
}

/**
 * Registry for tracking active sessions and their posts.
 *
 * Responsibilities:
 * - Track active sessions by composite ID (platformId:threadId)
 * - Map posts to sessions for reaction handling
 * - Provide session lookup methods
 * - Interface with persistence layer for paused sessions
 */
export class SessionRegistry {
  private sessions: Map<string, Session> = new Map();
  /** Post key (see `postKey`) -> composite session id. */
  private postIndex: Map<string, string> = new Map();
  private sessionStore: SessionStore;

  constructor(sessionStore: SessionStore) {
    this.sessionStore = sessionStore;
  }

  // ---------------------------------------------------------------------------
  // Session ID Generation
  // ---------------------------------------------------------------------------

  /**
   * Generate composite session ID from platform and thread.
   */
  getSessionId(platformId: string, threadId: string): string {
    return compositeSessionId(platformId, threadId);
  }

  // ---------------------------------------------------------------------------
  // Session Lookup
  // ---------------------------------------------------------------------------

  /**
   * Find active session by platform and thread ID.
   */
  find(platformId: string, threadId: string): Session | undefined {
    return this.sessions.get(this.getSessionId(platformId, threadId));
  }

  /**
   * Find active session by post ID (for reaction handling).
   */
  findByPost(platformId: string, postId: string): Session | undefined {
    const sessionId = this.postIndex.get(postKey(platformId, postId));
    return sessionId === undefined ? undefined : this.sessions.get(sessionId);
  }

  /**
   * Get session by composite session ID.
   */
  get(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  // ---------------------------------------------------------------------------
  // Session Registration
  // ---------------------------------------------------------------------------

  /**
   * Register a new active session.
   */
  register(session: Session): void {
    this.sessions.set(session.sessionId, session);
  }

  /**
   * Unregister an active session.
   */
  unregister(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /**
   * Remember which session a post belongs to, so a reaction on it can be
   * routed: a reaction event carries only the post id.
   */
  registerPost(postId: string, owner: PostOwner): void {
    const key = postKey(owner.platformId, postId);
    this.postIndex.set(key, compositeSessionId(owner.platformId, owner.threadId));
    // Wake anyone parked in awaitPendingPost for this post.
    const waiters = this.pendingPostWaiters.get(key);
    if (waiters) {
      this.pendingPostWaiters.delete(key);
      for (const resolve of waiters) resolve();
    }
  }

  // ---------------------------------------------------------------------------
  // In-flight interactive posts
  //
  // A reaction arrives as a live platform push and is never re-delivered. But
  // an interactive post is reactable from the instant the SERVER stores it,
  // which is strictly before the create response travels back and we can index
  // its id. Anyone quick (or any client whose response is slower than the
  // reacting user's) lands in that window, and `findByPost` would drop a
  // decision the user really made — leaving a bridged AskUserQuestion /
  // ExitPlanMode blocked until MCP_TOOL_TIMEOUT.
  //
  // So a thread announces that it is creating an interactive post BEFORE it
  // issues the create call. A reaction on an unknown post waits only while
  // some create is outstanding, then re-checks the index. A reaction on a
  // genuinely unrelated post still returns immediately: with nothing in
  // flight there is nothing to wait for.
  //
  // The in-flight check is deliberately global rather than per-thread: the
  // whole problem is that we do not yet know which thread the reacted post
  // belongs to (that is exactly what the index would tell us). The waiter is
  // keyed by post id, so a concurrent create on another thread only makes this
  // reaction wait until its own id lands or the grace elapses; it can never
  // resolve it against the wrong session.
  // ---------------------------------------------------------------------------

  /** Threads with an interactive-post create outstanding (thread id -> depth). */
  private inFlightInteractivePosts: Map<string, number> = new Map();
  /** Post key -> resolvers parked in awaitPendingPost. */
  private pendingPostWaiters: Map<string, Array<() => void>> = new Map();

  /** True while any thread is mid-create of an interactive post. */
  hasInFlightInteractivePost(): boolean {
    return this.inFlightInteractivePosts.size > 0;
  }

  /**
   * Mark the start of an interactive-post create on a thread. Returns the
   * matching `done` callback; callers MUST invoke it (a finally block) or the
   * marker leaks and later stray reactions pay the wait.
   */
  beginInteractivePost(threadId: string): () => void {
    this.inFlightInteractivePosts.set(threadId, (this.inFlightInteractivePosts.get(threadId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const depth = (this.inFlightInteractivePosts.get(threadId) ?? 1) - 1;
      if (depth <= 0) this.inFlightInteractivePosts.delete(threadId);
      else this.inFlightInteractivePosts.set(threadId, depth);
    };
  }

  /**
   * Wait (bounded) for `postId` to be registered, but only while an
   * interactive-post create is actually outstanding. Resolves as soon as the
   * id lands, or when the wait elapses / nothing is in flight.
   */
  async awaitPendingPost(platformId: string, postId: string, timeoutMs: number): Promise<void> {
    const key = postKey(platformId, postId);
    if (this.postIndex.has(key)) return;
    if (!this.hasInFlightInteractivePost()) return;

    await new Promise<void>((resolve) => {
      const waiters = this.pendingPostWaiters.get(key) ?? [];
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const list = this.pendingPostWaiters.get(key);
        if (list) {
          const idx = list.indexOf(finish);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.pendingPostWaiters.delete(key);
        }
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      // Never hold the process open for this.
      (timer as unknown as { unref?: () => void }).unref?.();
      waiters.push(finish);
      this.pendingPostWaiters.set(key, waiters);
    });
  }

  /**
   * Forget all posts of a session.
   */
  clearPosts(owner: PostOwner): void {
    const sessionId = compositeSessionId(owner.platformId, owner.threadId);
    for (const [key, id] of this.postIndex.entries()) {
      if (id === sessionId) {
        this.postIndex.delete(key);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  /**
   * Get all active sessions.
   */
  getAll(): Session[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Get count of active sessions.
   */
  get size(): number {
    return this.sessions.size;
  }

  // ---------------------------------------------------------------------------
  // Persistence Integration
  // ---------------------------------------------------------------------------

  /**
   * Get the persisted session of a thread that a new message may revive.
   *
   * Intentionally includes STALE soft-deleted sessions: when a user replies in
   * a thread whose paused session was soft-deleted by `cleanStale()` on the
   * most recent bot restart, we still want to be able to resume it — that
   * matches the 🔄-reaction resume path (which uses `findByPostId`, also
   * reading raw data) and honors the "send a new message to continue"
   * promise in the timeout message. Sessions permanently deleted by
   * `cleanHistory()` are gone from the file and won't be found here.
   *
   * It excludes `'stopped'` tombstones — see the body, and `EndReason`.
   */
  getPersistedByThreadId(threadId: string, platformId: string): PersistedSession | undefined {
    const persisted = this.sessionStore.findByThreadIdAnyState(threadId, platformId);
    // Live records and STALE tombstones only. A stale one is aged-out, not
    // ended, and a reply is meant to revive it — that is the whole reason this
    // lookup sees past `cleanedAt` instead of using `load()`.
    //
    // A `'stopped'` tombstone must stay invisible here. This lookup is the gate
    // into the paused-session branch, and that branch CLAIMS the message: a
    // record visible here but not resumable leaves the thread unreachable in
    // both directions — which is exactly how `!stop` used to make a
    // direct-channel-mode channel permanently deaf. Invisible means the message
    // falls through to the new-session path and the user gets the fresh session
    // `!stop` implies.
    return persisted && isRevivable(persisted) ? persisted : undefined;
  }

  // ---------------------------------------------------------------------------
  // Public Utilities
  // ---------------------------------------------------------------------------

  /**
   * Check if session exists by composite ID.
   */
  hasById(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /**
   * Clear all sessions and post mappings.
   */
  clear(): void {
    this.sessions.clear();
    this.postIndex.clear();
  }

  /**
   * Get the sessions map for context building.
   * Used by SessionManager.getContext() to provide session state to operations.
   */
  getSessions(): Map<string, Session> {
    return this.sessions;
  }

  /**
   * Get the post index map for context building.
   * Used by SessionManager.getContext() to provide post mappings to operations.
   */
  getPostIndex(): Map<string, string> {
    return this.postIndex;
  }
}
