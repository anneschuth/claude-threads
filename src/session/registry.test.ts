/**
 * Tests for SessionRegistry
 *
 * Tests the session tracking, lookup, and persistence integration.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test';
import { SessionRegistry } from './registry.js';
import type { Session } from './types.js';
import type { SessionStore, PersistedSession } from '../persistence/session-store.js';

// =============================================================================
// Test Utilities
// =============================================================================

/**
 * Create a mock SessionStore for testing
 */
function createMockSessionStore(overrides?: Partial<SessionStore>): SessionStore {
  return {
    load: mock(() => new Map<string, PersistedSession>()),
    save: mock(() => {}),
    remove: mock(() => {}),
    softDelete: mock(() => {}),
    cleanStale: mock(() => []),
    cleanHistory: mock(() => 0),
    getHistory: mock(() => []),
    clear: mock(() => {}),
    saveStickyPostId: mock(() => {}),
    getStickyPostIds: mock(() => new Map()),
    removeStickyPostId: mock(() => {}),
    getPlatformEnabledState: mock(() => new Map()),
    isPlatformEnabled: mock(() => true),
    setPlatformEnabled: mock(() => {}),
    findByThread: mock(() => undefined),
    findByThreadIdAnyState: mock(() => undefined),
    findByPostId: mock(() => undefined),
    ...overrides,
  } as unknown as SessionStore;
}

/**
 * Create a minimal mock Session for testing
 */
function createMockSession(overrides?: Partial<Session>): Session {
  const defaultPlatformId = 'test-platform';
  const defaultThreadId = 'thread-123';
  const sessionId = `${overrides?.platformId ?? defaultPlatformId}:${overrides?.threadId ?? defaultThreadId}`;

  return {
    platformId: defaultPlatformId,
    threadId: defaultThreadId,
    sessionId,
    claudeSessionId: 'claude-session-1',
    startedBy: 'testuser',
    startedAt: new Date(),
    lastActivityAt: new Date(),
    sessionNumber: 1,
    platform: {} as any,
    workingDir: '/test',
    claude: {} as any,
    planApproved: false,
    sessionAllowedUsers: new Set(['testuser']),
    forceInteractivePermissions: false,
    respondOnlyWhenMentioned: false,
    sessionStartPostId: null,
    tasksPostId: null,
    lastTasksContent: null,
    tasksCompleted: false,
    tasksMinimized: false,
    timers: { updateTimer: null, typingTimer: null, statusBarTimer: null },
    lifecycle: { state: 'active', resumeFailCount: 0, hasClaudeResponded: false },
    timeoutWarningPosted: false,
    inProgressTaskStart: null,
    activeToolStarts: new Map(),
    messageCount: 0,
    isProcessing: false,
    recentEvents: [],
    ...overrides,
  } as Session;
}

// =============================================================================
// Tests
// =============================================================================

describe('SessionRegistry', () => {
  const thread1 = { platformId: 'test-platform', threadId: 'thread-1' };
  let registry: SessionRegistry;
  let mockStore: SessionStore;

  beforeEach(() => {
    mockStore = createMockSessionStore();
    registry = new SessionRegistry(mockStore);
  });

  // ---------------------------------------------------------------------------
  // Session ID Generation
  // ---------------------------------------------------------------------------

  describe('getSessionId', () => {
    it('generates composite ID from platform and thread', () => {
      const sessionId = registry.getSessionId('platform-1', 'thread-abc');
      expect(sessionId).toBe('platform-1:thread-abc');
    });

    it('handles special characters in IDs', () => {
      const sessionId = registry.getSessionId('plat:form', 'thread:id');
      expect(sessionId).toBe('plat:form:thread:id');
    });
  });

  // ---------------------------------------------------------------------------
  // Session Registration
  // ---------------------------------------------------------------------------

  describe('register', () => {
    it('registers a session', () => {
      const session = createMockSession();
      registry.register(session);

      expect(registry.size).toBe(1);
      expect(registry.get(session.sessionId)).toBe(session);
    });

    it('can register multiple sessions', () => {
      const session1 = createMockSession({ platformId: 'p1', threadId: 't1' });
      const session2 = createMockSession({ platformId: 'p2', threadId: 't2' });

      registry.register(session1);
      registry.register(session2);

      expect(registry.size).toBe(2);
    });

    it('overwrites existing session with same ID', () => {
      const session1 = createMockSession({ startedBy: 'user1' });
      const session2 = createMockSession({ startedBy: 'user2' });

      registry.register(session1);
      registry.register(session2);

      expect(registry.size).toBe(1);
      const retrieved = registry.get(session1.sessionId);
      expect(retrieved?.startedBy).toBe('user2');
    });
  });

  describe('unregister', () => {
    it('removes a session by ID', () => {
      const session = createMockSession();
      registry.register(session);

      registry.unregister(session.sessionId);

      expect(registry.size).toBe(0);
      expect(registry.get(session.sessionId)).toBeUndefined();
    });

    it('does nothing for non-existent session', () => {
      registry.unregister('nonexistent:session');
      expect(registry.size).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Session Lookup
  // ---------------------------------------------------------------------------

  describe('find', () => {
    it('keeps two platforms apart that share a thread id', () => {
      const onP1 = createMockSession({ platformId: 'p1', threadId: 'shared' });
      registry.register(onP1);
      expect(registry.find('p2', 'shared')).toBeUndefined();

      const onP2 = createMockSession({ platformId: 'p2', threadId: 'shared' });
      registry.register(onP2);
      expect(registry.find('p1', 'shared')).toBe(onP1);
      expect(registry.find('p2', 'shared')).toBe(onP2);
    });

    it('finds session by platform and thread ID', () => {
      const session = createMockSession();
      registry.register(session);

      const found = registry.find('test-platform', 'thread-123');
      expect(found).toBe(session);
    });

    it('returns undefined for non-existent session', () => {
      const found = registry.find('nonexistent', 'thread');
      expect(found).toBeUndefined();
    });
  });

  describe('get', () => {
    it('retrieves session by composite ID', () => {
      const session = createMockSession();
      registry.register(session);

      const found = registry.get('test-platform:thread-123');
      expect(found).toBe(session);
    });

    it('returns undefined for non-existent ID', () => {
      const found = registry.get('nonexistent:id');
      expect(found).toBeUndefined();
    });
  });

  describe('hasById', () => {
    it('returns true for existing session by composite ID', () => {
      const session = createMockSession();
      registry.register(session);

      expect(registry.hasById('test-platform:thread-123')).toBe(true);
    });

    it('returns false for non-existent ID', () => {
      expect(registry.hasById('nonexistent:id')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Post Index
  // ---------------------------------------------------------------------------

  describe('findByPost', () => {
    it('finds the session a post was registered for', () => {
      const session = createMockSession({ threadId: 'thread-1' });
      registry.register(session);
      registry.registerPost('post-1', session);
      registry.registerPost('post-2', session);

      expect(registry.findByPost('test-platform', 'post-1')).toBe(session);
      expect(registry.findByPost('test-platform', 'post-2')).toBe(session);
    });

    it('returns undefined for an unknown post', () => {
      expect(registry.findByPost('test-platform', 'unknown-post')).toBeUndefined();
    });

    it('returns undefined once the session is gone', () => {
      registry.registerPost('post-1', { platformId: 'test-platform', threadId: 'thread-without-session' });
      expect(registry.findByPost('test-platform', 'post-1')).toBeUndefined();
    });

    it('keeps two platforms apart that share thread and post ids', () => {
      const onP1 = createMockSession({ platformId: 'p1', threadId: 'shared' });
      const onP2 = createMockSession({ platformId: 'p2', threadId: 'shared' });
      registry.register(onP1);
      registry.register(onP2);
      registry.registerPost('post-1', onP1);
      registry.registerPost('post-1', onP2);

      expect(registry.findByPost('p1', 'post-1')).toBe(onP1);
      expect(registry.findByPost('p2', 'post-1')).toBe(onP2);
    });
  });

  describe('clearPosts', () => {
    it("forgets one session's posts and leaves the same thread id on another platform alone", () => {
      const onP1 = createMockSession({ platformId: 'p1', threadId: 'shared' });
      const onP2 = createMockSession({ platformId: 'p2', threadId: 'shared' });
      registry.register(onP1);
      registry.register(onP2);
      registry.registerPost('post-1', onP1);
      registry.registerPost('post-2', onP1);
      registry.registerPost('post-3', onP2);

      registry.clearPosts(onP1);

      expect(registry.findByPost('p1', 'post-1')).toBeUndefined();
      expect(registry.findByPost('p1', 'post-2')).toBeUndefined();
      expect(registry.findByPost('p2', 'post-3')).toBe(onP2);
    });
  });

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  describe('getAll', () => {
    it('returns empty array when no sessions', () => {
      expect(registry.getAll()).toEqual([]);
    });

    it('returns all registered sessions', () => {
      const session1 = createMockSession({ platformId: 'p1', threadId: 't1' });
      const session2 = createMockSession({ platformId: 'p2', threadId: 't2' });

      registry.register(session1);
      registry.register(session2);

      const all = registry.getAll();
      expect(all).toHaveLength(2);
      expect(all).toContain(session1);
      expect(all).toContain(session2);
    });
  });

  describe('size', () => {
    it('returns 0 for empty registry', () => {
      expect(registry.size).toBe(0);
    });

    it('returns correct count', () => {
      registry.register(createMockSession({ threadId: 't1' }));
      registry.register(createMockSession({ platformId: 'p2', threadId: 't2' }));

      expect(registry.size).toBe(2);
    });
  });

  // ---------------------------------------------------------------------------
  // Persistence Integration
  // ---------------------------------------------------------------------------

  describe('getPersistedByThreadId', () => {
    it('delegates to sessionStore.findByThreadIdAnyState', () => {
      const mockSession: PersistedSession = {
        platformId: 'platform-x',
        threadId: 'target-thread',
        claudeSessionId: 'claude-1',
        startedBy: 'user',
        startedAt: new Date().toISOString(),
        sessionNumber: 1,
        workingDir: '/test',
        sessionAllowedUsers: [],
        forceInteractivePermissions: false,
    respondOnlyWhenMentioned: false,
        sessionStartPostId: null,
        tasksPostId: null,
        lastTasksContent: null,
        lastActivityAt: new Date().toISOString(),
        planApproved: false,
      };

      mockStore = createMockSessionStore({
        findByThreadIdAnyState: mock((id: string) =>
          id === 'target-thread' ? mockSession : undefined
        ),
      });
      registry = new SessionRegistry(mockStore);

      const result = registry.getPersistedByThreadId('target-thread', 'platform-x');
      expect(result).toBe(mockSession);
    });

    it('returns undefined when thread not found', () => {
      mockStore = createMockSessionStore({
        findByThreadIdAnyState: mock(() => undefined),
      });
      registry = new SessionRegistry(mockStore);

      const result = registry.getPersistedByThreadId('nonexistent', 'platform-x');
      expect(result).toBeUndefined();
    });

    it('returns STALE soft-deleted sessions (reply-resume after restart)', () => {
      // Regression: a paused session that cleanStale() soft-deleted at bot
      // startup must still be reachable by threadId so a user reply in the
      // thread can resume it (same guarantee the 🔄 reaction already has).
      const softDeleted: PersistedSession = {
        endReason: 'stale',
        platformId: 'platform-x',
        threadId: 'target-thread',
        claudeSessionId: 'claude-1',
        startedBy: 'user',
        startedAt: new Date().toISOString(),
        sessionNumber: 1,
        workingDir: '/test',
        sessionAllowedUsers: [],
        forceInteractivePermissions: false,
    respondOnlyWhenMentioned: false,
        sessionStartPostId: null,
        tasksPostId: null,
        lastTasksContent: null,
        lastActivityAt: new Date().toISOString(),
        planApproved: false,
        isPaused: true,
        cleanedAt: new Date().toISOString(),
      };

      mockStore = createMockSessionStore({
        // Simulates load() hiding it while the raw-scan helper still sees it.
        load: mock(() => new Map()),
        findByThreadIdAnyState: mock((id: string) =>
          id === 'target-thread' ? softDeleted : undefined
        ),
      });
      registry = new SessionRegistry(mockStore);

      expect(registry.getPersistedByThreadId('target-thread', 'platform-x')).toBe(softDeleted);
    });

    it('hides STOPPED soft-deleted sessions so the thread starts fresh', () => {
      // The counterpart to the test above, and the fix for a channel that
      // `!stop` made permanently deaf. This lookup is the gate into the
      // paused-session branch, and that branch CLAIMS the message — so a
      // record it returns must be one the resume sink can actually revive.
      // A stopped session is not: it has already been distilled as ended.
      // Hiding it lets the message fall through to the new-session path,
      // which is what `!stop` means to whoever typed it.
      const stopped: PersistedSession = {
        endReason: 'stopped',
        platformId: 'platform-x',
        threadId: 'target-thread',
        claudeSessionId: 'claude-1',
        startedBy: 'user',
        startedAt: new Date().toISOString(),
        sessionNumber: 1,
        workingDir: '/test',
        sessionAllowedUsers: [],
        forceInteractivePermissions: false,
        respondOnlyWhenMentioned: false,
        sessionStartPostId: null,
        tasksPostId: null,
        lastTasksContent: null,
        lastActivityAt: new Date().toISOString(),
        planApproved: false,
        isPaused: false,
        cleanedAt: new Date().toISOString(),
      };

      mockStore = createMockSessionStore({
        load: mock(() => new Map()),
        findByThreadIdAnyState: mock((id: string) =>
          id === 'target-thread' ? stopped : undefined
        ),
      });
      registry = new SessionRegistry(mockStore);

      expect(registry.getPersistedByThreadId('target-thread', 'platform-x')).toBeUndefined();
    });

    it('reads a reasonless legacy tombstone as stopped', () => {
      // Records written before `endReason` existed carry no reason. Reading
      // them as stopped costs at most one fresh session; reading them as
      // stale would resurrect conversations their owners ended. `isPaused` is
      // not a usable substitute — shutdown persists still-active sessions
      // with `isPaused: false`, so cleanStale() ages those into `false +
      // cleanedAt` records that ARE revivable.
      const legacy: PersistedSession = {
        platformId: 'platform-x',
        threadId: 'target-thread',
        claudeSessionId: 'claude-1',
        startedBy: 'user',
        startedAt: new Date().toISOString(),
        sessionNumber: 1,
        workingDir: '/test',
        sessionAllowedUsers: [],
        forceInteractivePermissions: false,
        respondOnlyWhenMentioned: false,
        sessionStartPostId: null,
        tasksPostId: null,
        lastTasksContent: null,
        lastActivityAt: new Date().toISOString(),
        planApproved: false,
        isPaused: true,
        cleanedAt: new Date().toISOString(),
      };

      mockStore = createMockSessionStore({
        load: mock(() => new Map()),
        findByThreadIdAnyState: mock((id: string) =>
          id === 'target-thread' ? legacy : undefined
        ),
      });
      registry = new SessionRegistry(mockStore);

      expect(registry.getPersistedByThreadId('target-thread', 'platform-x')).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Clear
  // ---------------------------------------------------------------------------

  describe('clear', () => {
    it('removes all sessions and posts', () => {
      registry.register(createMockSession({ threadId: 't1' }));
      registry.register(createMockSession({ platformId: 'p2', threadId: 't2' }));
      registry.registerPost('post-1', { platformId: 'test-platform', threadId: 't1' });
      registry.registerPost('post-2', { platformId: 'p2', threadId: 't2' });

      registry.clear();

      expect(registry.size).toBe(0);
      expect(registry.findByPost('test-platform', 'post-1')).toBeUndefined();
      expect(registry.findByPost('p2', 'post-2')).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Public Utilities
  // ---------------------------------------------------------------------------

  describe('getSessions', () => {
    it('returns sessions map for context building', () => {
      const session = createMockSession();
      registry.register(session);

      const sessionsMap = registry.getSessions();
      expect(sessionsMap.get(session.sessionId)).toBe(session);
    });
  });

  describe('getPostIndex', () => {
    it('maps a post to its session, by platform', () => {
      registry.registerPost('post-1', thread1);

      expect([...registry.getPostIndex()]).toEqual([['test-platform:post-1', 'test-platform:thread-1']]);
    });
  });

  // A reaction is a live platform push that is never re-delivered. An
  // interactive post becomes reactable the moment the platform STORES it,
  // which is strictly before the create response gets back to us and we can
  // index the id — so a quick reactor can hit a post id we do not know yet.
  // awaitPendingPost lets the router wait for that registration instead of
  // dropping a decision the user really made.
  describe('awaitPendingPost', () => {
    it('returns immediately when the post is already registered', async () => {
      registry.registerPost('post-1', thread1);
      const started = Date.now();
      await registry.awaitPendingPost('test-platform', 'post-1', 5000);
      expect(Date.now() - started).toBeLessThan(50);
    });

    it('returns immediately for an unknown post when no create is in flight', async () => {
      const started = Date.now();
      await registry.awaitPendingPost('test-platform', 'never-seen', 5000);
      expect(Date.now() - started).toBeLessThan(50);
    });

    it('waits for a create that is in flight, then resolves on registration', async () => {
      const done = registry.beginInteractivePost('thread-1');
      expect(registry.hasInFlightInteractivePost()).toBe(true);

      let resolved = false;
      const waiting = registry.awaitPendingPost('test-platform', 'post-late', 5000).then(() => { resolved = true; });

      // Still parked while the create is outstanding.
      await new Promise((r) => setTimeout(r, 30));
      expect(resolved).toBe(false);

      // The create response lands and the id is indexed.
      registry.registerPost('post-late', thread1);
      done();
      await waiting;

      expect(resolved).toBe(true);
      expect([...registry.getPostIndex().values()]).toEqual(['test-platform:thread-1']);
    });

    it("is not woken by another platform's post with the same id", async () => {
      const done = registry.beginInteractivePost('thread-1');
      const started = Date.now();
      const waiting = registry.awaitPendingPost('test-platform', 'post-late', 60);
      registry.registerPost('post-late', { platformId: 'other', threadId: 'thread-1' });
      await waiting;
      expect(Date.now() - started).toBeGreaterThanOrEqual(50);
      done();
    });

    it('gives up after the timeout if the post never arrives', async () => {
      const done = registry.beginInteractivePost('thread-1');
      const started = Date.now();
      await registry.awaitPendingPost('test-platform', 'post-never', 60);
      expect(Date.now() - started).toBeGreaterThanOrEqual(50);
      done();
    });

    it('clears the in-flight marker only when every create has finished', () => {
      const done1 = registry.beginInteractivePost('thread-1');
      const done2 = registry.beginInteractivePost('thread-1');
      done1();
      expect(registry.hasInFlightInteractivePost()).toBe(true);
      done2();
      expect(registry.hasInFlightInteractivePost()).toBe(false);
      // Idempotent: a stray second call must not underflow the count.
      done2();
      expect(registry.hasInFlightInteractivePost()).toBe(false);
    });
  });
});
