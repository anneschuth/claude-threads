/**
 * Tests for ReactionRouter — the reaction dispatch module extracted from
 * `SessionManager` in PR 4.
 *
 * Focus:
 * - Security gate (unauthorized users never reach dispatch).
 * - Dispatch priority (session-level reactions checked before
 *   MessageManager delegation).
 * - Emoji normalization (`thumbsup` vs `+1`).
 * - Same-platform check (reaction from a different platform dropped).
 *
 * These are integration-shaped (the router is plumbed to real deps via a
 * lightweight fake), not unit tests — the point is to pin the contract
 * that `handleReaction` presents to platform clients.
 */

import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { handleReaction, type ReactionRouterDeps } from './reaction-router.js';
import { resetResumeRefusalLimiter } from './refusal-limiter.js';

// The refusal limiter is module-global state; every test starts unthrottled.
beforeEach(() => resetResumeRefusalLimiter());
import type { Session } from './types.js';
import type { PlatformClient } from '../platform/index.js';
import type { SessionRegistry } from './registry.js';
import type { SessionStore } from '../persistence/session-store.js';
import type { ResolvedLimits } from '../config/index.js';
import type { SessionContext } from '../operations/session-context/index.js';
import type { ContextPromptHandler } from '../operations/context-prompt/index.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    platformId: 'test',
    threadId: 't1',
    sessionId: 'test:t1',
    startedBy: 'alice',
    sessionAllowedUsers: new Set(['alice']),
    sessionStartPostId: null,
    worktreePromptPostId: undefined,
    pendingWorktreeSuggestions: undefined,
    lastError: undefined,
    platform: {
      isUserAllowed: mock(() => false),
    } as unknown as PlatformClient,
    messageManager: {
      handleReaction: mock(() => Promise.resolve(false)),
    } as any,
    ...overrides,
  } as unknown as Session;
}

function makeDeps(
  session: Session | null,
  overrides: Partial<ReactionRouterDeps> = {},
): ReactionRouterDeps {
  const registry: Partial<SessionRegistry> = {
    findByPost: mock(() => session ?? undefined),
    hasById: mock(() => false),
    // Nothing in flight by default: an unknown post resolves at once, so
    // these tests keep their original timing.
    hasInFlightInteractivePost: mock(() => false),
    awaitPendingPost: mock(() => Promise.resolve()),
    get size() { return 0; },
  };
  const sessionStore: Partial<SessionStore> = {
    findByPostId: mock(() => undefined),
  };
  return {
    registry: registry as SessionRegistry,
    sessionStore: sessionStore as SessionStore,
    platforms: new Map(),
    limits: { maxSessions: 5 } as ResolvedLimits,
    getContext: () => ({} as SessionContext),
    getContextPromptHandler: () => ({} as ContextPromptHandler),
    persistSession: mock(() => {}),
    createAndSwitchToWorktree: mock(() => Promise.resolve()),
    ...overrides,
  };
}

describe('ReactionRouter.handleReaction', () => {
  describe('no session', () => {
    test('is a no-op when no session matches the post', async () => {
      const deps = makeDeps(null);
      // Non-resume emoji on unknown post: no crash, no dispatch.
      await expect(
        handleReaction(deps, 'test', 'unknown-post', 'x', 'alice', 'added'),
      ).resolves.toBeUndefined();
      expect(deps.registry.findByPost).toHaveBeenCalledWith('test', 'unknown-post');
    });

    test('checks the persistence store when the emoji is a resume emoji', async () => {
      const deps = makeDeps(null);
      // 🔄 (arrows_counterclockwise) is the resume emoji — the router must
      // probe the session store to see if a timed-out session can be revived.
      await handleReaction(deps, 'test', 'any-post', 'arrows_counterclockwise', 'alice', 'added');
      expect(deps.sessionStore.findByPostId).toHaveBeenCalled();
    });
  });

  describe('security gate', () => {
    test('drops reactions from users not in sessionAllowedUsers nor platform allowlist', async () => {
      const session = makeSession();
      const deps = makeDeps(session);
      await handleReaction(deps, 'test', 'any', 'x', 'mallory', 'added');
      // MessageManager must not have been consulted.
      expect(session.messageManager!.handleReaction).not.toHaveBeenCalled();
    });

    test('allows users in sessionAllowedUsers through to dispatch', async () => {
      const session = makeSession();
      const deps = makeDeps(session);
      await handleReaction(deps, 'test', 'any', 'x', 'alice', 'added');
      // MessageManager IS consulted for unknown postId — no session-level
      // handler matched so the reaction falls through.
      expect(session.messageManager!.handleReaction).toHaveBeenCalled();
    });

    test('allows users permitted by the platform allowlist even if not session-local', async () => {
      // Session allowlist is `{alice}` (from the default fixture) and does
      // NOT contain `bob`. Only the platform's `isUserAllowed` returning
      // true can open the gate — if the router ever stopped consulting it,
      // `bob` would be dropped and `handleReaction` would never be called.
      const isUserAllowed = mock((user: string) => user === 'bob');
      const session = makeSession({
        platform: { isUserAllowed } as unknown as PlatformClient,
      });
      const deps = makeDeps(session);
      await handleReaction(deps, 'test', 'any', 'x', 'bob', 'added');
      expect(isUserAllowed).toHaveBeenCalledWith('bob');
      expect(session.messageManager!.handleReaction).toHaveBeenCalled();
    });
  });

  describe('resume-from-reaction authorization (#388)', () => {
    // A timed-out session lives only in the persistence store. The resume
    // path can't use the live session's allowlist, so it authorizes against
    // the persisted sessionAllowedUsers + the platform allowlist via the same
    // isAuthorizedForSession helper as the lifecycle sinks. These tests guard
    // that an unauthorized user reacting 🔄 cannot revive someone's session.
    function persistedFixture() {
      return {
        threadId: 'thread-paused',
        platformId: 'test',
        sessionAllowedUsers: ['alice'],
        startedBy: 'alice',
      };
    }

    test('🔄 on a STOPPED session does not resurrect it', async () => {
      // The other door into resume. This path finds the record by post id, so
      // it never passes the paused-session gate that hides stopped records
      // from messages — and a stopped session keeps its sessionStartPostId and
      // lifecyclePostId, so its old posts still carry a 🔄 that looks live.
      // Without the check, `!stop` could be undone by reacting to any message
      // from before it, reviving a conversation already distilled as ended.
      const createPost = mock(() => Promise.resolve({ id: 'p' }));
      const platform = {
        isUserAllowed: mock((u: string) => u === 'alice'),
        createPost,
        getFormatter: mock(() => ({ formatBold: (s: string) => s })),
      } as unknown as PlatformClient;
      const deps = makeDeps(null, {
        sessionStore: {
          findByPostId: mock(() => ({
            ...persistedFixture(),
            cleanedAt: new Date().toISOString(),
            endReason: 'stopped' as const,
          })),
        } as unknown as SessionStore,
        platforms: new Map([['test', platform]]),
      });

      // alice IS authorized — the refusal here is about the session being
      // over, not about who is asking.
      await handleReaction(deps, 'test', 'header-post', 'arrows_counterclockwise', 'alice', 'added');

      // The revivability check comes before the already-active lookup, so an
      // untouched `hasById` proves the resume path was abandoned rather than
      // merely failing further down for some unrelated reason.
      expect(deps.registry.hasById).not.toHaveBeenCalled();
      expect(createPost).not.toHaveBeenCalled();
    });

    test('🔄 on a STALE tombstone still resumes it', async () => {
      // The counterpart: aged out by cleanStale(), nothing ended it, and the
      // timeout post's "send a new message to continue" promise applies to the
      // reaction too. Hiding these would trade one bug for another.
      const createPost = mock(() => Promise.resolve({ id: 'p' }));
      const platform = {
        isUserAllowed: mock((u: string) => u === 'alice'),
        createPost,
        getFormatter: mock(() => ({ formatBold: (s: string) => s })),
      } as unknown as PlatformClient;
      const deps = makeDeps(null, {
        sessionStore: {
          findByPostId: mock(() => ({
            ...persistedFixture(),
            cleanedAt: new Date().toISOString(),
            endReason: 'stale' as const,
          })),
        } as unknown as SessionStore,
        platforms: new Map([['test', platform]]),
      });

      await handleReaction(deps, 'test', 'header-post', 'arrows_counterclockwise', 'alice', 'added');

      // Reached the resume path rather than being filtered out: no
      // "not authorized" refusal, and the store lookup was consulted.
      expect(deps.sessionStore.findByPostId).toHaveBeenCalled();
      const refusals = createPost.mock.calls.filter(
        ([m]: unknown[]) => typeof m === 'string' && m.includes('not authorized'),
      );
      expect(refusals).toHaveLength(0);
    });

    test('rejects an unauthorized resumer with a not-authorized post', async () => {
      const createPost = mock(() => Promise.resolve({ id: 'p' }));
      const platform = {
        isUserAllowed: mock((u: string) => u === 'alice'),
        createPost,
        getFormatter: mock(() => ({ formatCode: (s: string) => `\`${s}\`` })),
      } as unknown as PlatformClient;
      const deps = makeDeps(null, {
        sessionStore: {
          findByPostId: mock(() => persistedFixture()),
        } as unknown as SessionStore,
        platforms: new Map([['test', platform]]),
      });

      await handleReaction(deps, 'test', 'header-post', 'arrows_counterclockwise', 'mallory', 'added');

      // mallory is in neither the persisted session allowlist nor the platform
      // allowlist, so the resume is refused and the rejection is posted.
      expect(createPost).toHaveBeenCalledWith(
        expect.stringContaining('not authorized'),
        'thread-paused',
      );
      // The refusal must not @-mention the refused user — when that user is
      // another claude-threads bot, the mention wakes it into replying and
      // the two bots loop (#491). Inline code notifies nobody.
      const refusal = (createPost.mock.calls[0] as unknown as string[])[0];
      expect(refusal).toContain('`mallory`');
      expect(refusal).not.toContain('@mallory');
    });

    test('repeat unauthorized reactions post the refusal only once per window (#491)', async () => {
      const createPost = mock(() => Promise.resolve({ id: 'p' }));
      const platform = {
        isUserAllowed: mock((u: string) => u === 'alice'),
        createPost,
        getFormatter: mock(() => ({ formatCode: (s: string) => `\`${s}\`` })),
      } as unknown as PlatformClient;
      const deps = makeDeps(null, {
        sessionStore: {
          findByPostId: mock(() => persistedFixture()),
        } as unknown as SessionStore,
        platforms: new Map([['test', platform]]),
      });

      for (let i = 0; i < 3; i++) {
        await handleReaction(deps, 'test', 'header-post', 'arrows_counterclockwise', 'mallory', 'added');
      }

      expect(createPost).toHaveBeenCalledTimes(1);
    });

    test('lets the session owner past the resume gate (no rejection post)', async () => {
      const createPost = mock((_message: string, _threadId: string) => Promise.resolve({ id: 'p' }));
      const platform = {
        isUserAllowed: mock((u: string) => u === 'alice'),
        createPost,
        getFormatter: mock(() => ({ formatBold: (s: string) => s })),
      } as unknown as PlatformClient;
      // registry.size >= maxSessions would trip the capacity guard; keep it 0.
      const deps = makeDeps(null, {
        sessionStore: {
          findByPostId: mock(() => persistedFixture()),
        } as unknown as SessionStore,
        platforms: new Map([['test', platform]]),
      });

      await handleReaction(deps, 'test', 'header-post', 'arrows_counterclockwise', 'alice', 'added');

      // alice owns the session: the gate must not post a not-authorized message.
      const postedNotAuthorized = createPost.mock.calls.some(
        (call) => typeof call[0] === 'string' && call[0].includes('not authorized'),
      );
      expect(postedNotAuthorized).toBe(false);
    });
  });

  describe('cross-platform isolation', () => {
    test('ignores a reaction from a different platform than the session', async () => {
      const { SessionRegistry } = await import('./registry.js');
      const registry = new SessionRegistry({} as SessionStore);
      const session = makeSession({ platformId: 'mattermost', sessionId: 'mattermost:thread-1', threadId: 'thread-1' });
      registry.register(session);
      registry.registerPost('any', session);
      const deps = makeDeps(null, { registry });
      await handleReaction(deps, 'slack', 'any', 'x', 'alice', 'added');
      // Even though alice is allowed, the platform mismatch drops it before
      // dispatch.
      expect(session.messageManager!.handleReaction).not.toHaveBeenCalled();

      // Control: from its own platform it does arrive.
      await handleReaction(deps, 'mattermost', 'any', 'x', 'alice', 'added');
      expect(session.messageManager!.handleReaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('emoji normalization', () => {
    test('normalizes thumbsup to +1 before dispatch', async () => {
      const session = makeSession();
      const deps = makeDeps(session);
      await handleReaction(deps, 'test', 'any', 'thumbsup', 'alice', 'added');
      // MessageManager receives the normalized form — this is what executors
      // depend on for consistent emoji matching across platforms.
      expect(session.messageManager!.handleReaction).toHaveBeenCalledWith(
        'any',
        '+1',
        'alice',
        'added',
      );
    });
  });

  describe('MessageManager fallthrough', () => {
    test('skips MessageManager if the session has none (edge case)', async () => {
      const session = makeSession({ messageManager: undefined });
      const deps = makeDeps(session);
      // Should not throw.
      await expect(
        handleReaction(deps, 'test', 'any', 'x', 'alice', 'added'),
      ).resolves.toBeUndefined();
    });
  });
});

describe('DCM approvals scoping (reaction gate)', () => {
  test('owner mode: resume reaction from a platform-allowed non-participant is rejected', async () => {
    const createPost = mock((_m: string, _t: string) => Promise.resolve({ id: 'p' }));
    const platform = {
      isUserAllowed: mock(() => true), // bob is platform-allowed…
      createPost,
      getFormatter: mock(() => ({ formatBold: (t: string) => t, formatCode: (t: string) => `\`${t}\`` })),
      directChannelMode: { enabled: true, respondTo: 'all_messages' },
    } as unknown as PlatformClient;
    const deps = makeDeps(null, {
      sessionStore: {
        findByPostId: mock(() => ({
          threadId: 'dcm:test',
          platformId: 'test',
          sessionAllowedUsers: ['alice'],
          startedBy: 'alice',
        })),
      } as unknown as SessionStore,
      platforms: new Map([['test', platform]]),
    });

    await handleReaction(deps, 'test', 'header-post', 'arrows_counterclockwise', 'bob', 'added');

    // …but not a session participant: the DCM owner scoping rejects the resume.
    expect(createPost).toHaveBeenCalledWith(
      expect.stringContaining('not authorized'),
      'dcm:test',
    );
  });

  test('owner mode: a platform-allowed non-participant is rejected', async () => {
    const session = makeSession({
      threadId: 'dcm:test',
      platform: {
        isUserAllowed: mock(() => true), // bob IS on the platform allowlist
        directChannelMode: { enabled: true, respondTo: 'all_messages' },
      } as unknown as PlatformClient,
    });
    const deps = makeDeps(session);

    await handleReaction(deps, 'test', 'post-1', '+1', 'bob', 'added');

    expect((session.messageManager as any).handleReaction).not.toHaveBeenCalled();
  });

  test('owner mode: a session participant passes the gate', async () => {
    const session = makeSession({
      threadId: 'dcm:test',
      platform: {
        isUserAllowed: mock(() => false),
        directChannelMode: { enabled: true, respondTo: 'all_messages' },
      } as unknown as PlatformClient,
    });
    const deps = makeDeps(session);

    await handleReaction(deps, 'test', 'post-1', '+1', 'alice', 'added');

    expect((session.messageManager as any).handleReaction).toHaveBeenCalled();
  });

  test('all_users mode keeps the classic platform-allowlist fallback', async () => {
    const session = makeSession({
      threadId: 'dcm:test',
      platform: {
        isUserAllowed: mock(() => true),
        directChannelMode: { enabled: true, respondTo: 'all_messages' },
        approvals: 'all_users',
      } as unknown as PlatformClient,
    });
    const deps = makeDeps(session);

    await handleReaction(deps, 'test', 'post-1', '+1', 'bob', 'added');

    expect((session.messageManager as any).handleReaction).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Regression: a reaction that beats the create response.
//
// An interactive post is reactable from the moment the platform stores it,
// which happens before the create response gets back to the bot and the post
// id can be indexed. The reaction arrives as a live push and is never
// re-delivered, so dropping it there loses a decision the user really made and
// leaves a bridged AskUserQuestion / ExitPlanMode blocked until
// MCP_TOOL_TIMEOUT. The router must wait for the registration instead.
// ---------------------------------------------------------------------------
describe('reaction arriving before the post is registered', () => {
  test('waits for the in-flight registration and then dispatches', async () => {
    const { SessionRegistry } = await import('./registry.js');
    const registry = new SessionRegistry(
      { findByPostId: mock(() => undefined) } as unknown as SessionStore,
    );

    const session = makeSession({
      platform: { isUserAllowed: mock(() => true) } as unknown as PlatformClient,
    });
    registry.register(session);

    // The bot has started creating the post but its id is not known yet.
    const done = registry.beginInteractivePost(session.threadId);

    const deps = makeDeps(null, { registry: registry as unknown as SessionRegistry });

    // The reaction lands in the window.
    const routing = handleReaction(deps, 'test', 'post-inflight', 'one', 'alice', 'added');

    // The create response finally arrives and the id is indexed.
    await new Promise((r) => setTimeout(r, 20));
    registry.registerPost('post-inflight', session);
    done();

    await routing;

    expect((session.messageManager as any).handleReaction).toHaveBeenCalled();
  });

  test('still drops a reaction on an unrelated post with nothing in flight', async () => {
    const { SessionRegistry } = await import('./registry.js');
    const registry = new SessionRegistry(
      { findByPostId: mock(() => undefined) } as unknown as SessionStore,
    );
    const session = makeSession({
      platform: { isUserAllowed: mock(() => true) } as unknown as PlatformClient,
    });
    registry.register(session);

    const deps = makeDeps(null, { registry: registry as unknown as SessionRegistry });

    const started = Date.now();
    await handleReaction(deps, 'test', 'some-other-post', 'one', 'alice', 'added');

    // No create outstanding, so no waiting and no dispatch.
    expect(Date.now() - started).toBeLessThan(100);
    expect((session.messageManager as any).handleReaction).not.toHaveBeenCalled();
  });
});
