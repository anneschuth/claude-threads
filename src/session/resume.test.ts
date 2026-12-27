import { createMockSessionContext as createSharedMockSessionContext } from '../test-utils/mock-session-context.js';
import { describe, it, expect, mock } from 'bun:test';

import { resumePausedSession, resumeSession, resumeSessionHeaderMode } from './resume.js';
import type { Session } from './types.js';
import type { PlatformClient } from '../platform/index.js';
import { createMockPlatform } from '../test-utils/mock-platform.js';
import { createMockMessageManager, createMockSession } from '../test-utils/mock-session.js';
import { useEnv } from '../test-utils/env.js';

const createMockSessionContext = (sessions: Map<string, Session> = new Map()) =>
  createSharedMockSessionContext(createMockPlatform, sessions);

/** Any real executable works: it exits on the CLI's arguments, and the tests need no live child. */
const HARMLESS_CLI = '/bin/sh';

describe('the resume notice tells the truth about what continued', () => {
  // A resume with no `resumedBy` was nobody's request: the daemon restarted
  // and restored the session. `isProcessing` starts false and nothing is
  // sent to the CLI, so a turn that was in flight when the bot stopped is
  // simply gone — and the notice used to say "you can continue where you
  // left off" regardless (#533).
  useEnv('CLAUDE_PATH', '/bin/echo');

  function bootState(overrides?: Record<string, unknown>) {
    return {
      threadId: 'thread-boot',
      platformId: 'test-platform',
      claudeSessionId: 'claude-session-1',
      workingDir: process.cwd(),
      startedBy: 'alice',
      sessionAllowedUsers: ['alice'],
      ...overrides,
    };
  }

  function bootContext() {
    const platform = createMockPlatform({
      isUserAllowed: mock(() => true) as any,
      getPost: mock(() => Promise.resolve({ id: 'thread-boot' })) as any,
      // Resume builds real CLI options from this; without allowedUsers it
      // throws long before the notice.
      getMcpConfig: mock(() => ({
        type: 'mattermost', url: 'https://chat.example.com',
        token: 't', channelId: 'c', allowedUsers: ['alice'],
      })) as any,
    });
    const ctx = createMockSessionContext(new Map());
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);
    return { ctx, platform };
  }

  const notices = (platform: PlatformClient) => [
    ...(platform.createPost as any).mock.calls.map((c: unknown[]) => String(c[0])),
    ...(platform.updatePost as any).mock.calls.map((c: unknown[]) => String(c[1])),
  ].filter((t) => t.includes('Session resumed'));

  it('stores nothing when Claude exits again while the resume is still posting', async () => {
    const { ctx } = bootContext();
    // handleExit removes the session and stores the outcome itself, for example as paused.
    ctx.ops.updateSessionHeader = mock(async () => {
      (ctx.state.sessions as Map<string, Session>).clear();
    }) as never;

    await resumeSession(bootState() as never, ctx, 'alice');

    expect(ctx.ops.updateSessionHeader).toHaveBeenCalled();
    expect(ctx.ops.persistSession).not.toHaveBeenCalled();
  });

  it('a restart-triggered resume does not promise the interrupted work continued', async () => {
    const { ctx, platform } = bootContext();

    await resumeSession(bootState() as never, ctx);  // no resumedBy: the daemon did this

    const notice = notices(platform).at(-1) as string;
    expect(notice).toBeDefined();
    expect(notice).not.toContain('continue where you left off');
    expect(notice.toLowerCase()).toContain('did not survive');
  });

  it('a person-triggered resume still says the work continues, because their message follows', async () => {
    const { ctx, platform } = bootContext();

    await resumeSession(bootState({ threadId: 'thread-asked' }) as never, ctx, 'alice');

    const notice = notices(platform).at(-1) as string;
    expect(notice).toContain('continue where you left off');
  });

  it('a platform re-enable does not blame a restart that never happened', async () => {
    // `resumedBy` only says whether a chat identity was supplied. The daemon
    // reaches resumeSession without one for TWO different reasons, and an
    // operator toggling a platform back on in the UI is the second — the
    // bot never stopped (Codex review).
    const { ctx, platform } = bootContext();

    await resumeSession(bootState({ threadId: 'thread-toggle' }) as never, ctx, undefined, 'platform-enabled');

    const notice = notices(platform).at(-1) as string;
    expect(notice).not.toContain('restart');
    expect(notice).toContain('platform');
    expect(notice).not.toContain('continue where you left off');
  });

  it('says the same thing whether or not there is a pause post to edit', async () => {
    // The truth of "did anything continue" turns on WHY the resume happened,
    // not on whether a shutdown left a post behind. Both branches used the
    // same wording before, and both were wrong for a restart.
    const { ctx, platform } = bootContext();

    await resumeSession(
      bootState({ threadId: 'thread-paused-post', lifecyclePostId: 'post-9' }) as never,
      ctx,
    );

    const notice = notices(platform).at(-1) as string;
    expect(notice).not.toContain('continue where you left off');
    // ...and it no longer credits a person who did not ask for it.
    expect(notice).not.toContain('by @');
  });

  describe('a turn that was open when the bot went away', () => {
    const openTurnAt = new Date(Date.now() - 60_000).toISOString();
    const cutOffPosts = (platform: PlatformClient) =>
      (platform.createPost as any).mock.calls.map((c: unknown[]) => String(c[0])).filter((t: string) => t.includes('Turn cut off'));

    it('is reported in a new post, also when there is a shutdown post to edit', async () => {
      const { ctx, platform } = bootContext();
      await resumeSession(bootState({ threadId: 'thread-cut', openTurnAt, lifecyclePostId: 'post-9' }) as never, ctx);
      expect(cutOffPosts(platform)).toHaveLength(1);
      expect(cutOffPosts(platform)[0]).toContain('the bot stopped');
    });

    it('is reported on a platform that hides lifecycle notices', async () => {
      const { ctx, platform } = bootContext();
      const overhead = ctx.ops.getPlatformOverhead('test-platform');
      ctx.ops.getPlatformOverhead = mock(() => ({ ...overhead, lifecycle: 'hidden' as const }));
      await resumeSession(bootState({ threadId: 'thread-cut-quiet', openTurnAt }) as never, ctx);
      expect(notices(platform)).toHaveLength(0);
      expect(cutOffPosts(platform)).toHaveLength(1);
    });

    it('names the platform toggle, not a bot stop', async () => {
      const { ctx, platform } = bootContext();
      await resumeSession(bootState({ threadId: 'thread-cut-toggle', openTurnAt }) as never, ctx, undefined, 'platform-enabled');
      expect(cutOffPosts(platform)[0]).toContain('platform was disabled');
    });

    it('is not mentioned when no turn was open', async () => {
      const { ctx, platform } = bootContext();
      await resumeSession(bootState({ threadId: 'thread-idle' }) as never, ctx);
      expect(cutOffPosts(platform)).toHaveLength(0);
    });
  });
});

describe('resumePausedSession authorization (#388)', () => {
  // These tests now reach `claude.start()` (the harness supplies a
  // getMcpConfig, without which resume threw before the notice). Spawning
  // must therefore be deterministic: another test file sets CLAUDE_PATH to
  // a nonexistent binary, and in a shared process that leaks in as ENOENT.
  useEnv('CLAUDE_PATH', '/bin/echo');

  function persistedState(overrides?: Record<string, unknown>) {
    return {
      threadId: 'thread-paused',
      platformId: 'test-platform',
      claudeSessionId: 'claude-session-1',
      // Use a directory that actually exists so resumeSession proceeds past
      // its existsSync check and reaches acquireClaudeAccount when the gate
      // allows it. The negative test bails at the gate before this matters.
      workingDir: process.cwd(),
      startedBy: 'alice',
      sessionAllowedUsers: ['alice'],
      ...overrides,
    };
  }

  function contextWithPersisted(state: Record<string, unknown>) {
    // Platform with a non-empty allowlist excluding the resumer, and a
    // getPost that returns a thread so resumeSession would proceed if the
    // gate were absent.
    const platform = createMockPlatform({
      isUserAllowed: mock((u: string) => u === 'alice') as any,
      getPost: mock(() => Promise.resolve({ id: 'thread-paused' })) as any,
      // Resume builds real CLI options from this; without allowedUsers it
      // throws before ever reaching the resume notice.
      getMcpConfig: mock(() => ({
        type: 'mattermost', url: 'https://chat.example.com',
        token: 't', channelId: 'c', allowedUsers: ['alice'],
      })) as any,
    });
    const ctx = createMockSessionContext(new Map());
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);
    (ctx.state.sessionStore.load as any).mockReturnValue(
      new Map([['test-platform:thread-paused', state]]),
    );
    return ctx;
  }

  it('does not resume for an unauthorized user (no Claude account acquired)', async () => {
    const ctx = contextWithPersisted(persistedState());

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'jonas.gn', 'test-platform');

    // resumeSession (reached only past the gate) acquires a Claude account.
    expect(ctx.ops.acquireClaudeAccount).not.toHaveBeenCalled();
  });

  it('proceeds past the gate for the session owner', async () => {
    const ctx = contextWithPersisted(persistedState());

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'alice', 'test-platform');

    // Owner clears the gate, so resumeSession runs and acquires an account.
    expect(ctx.ops.acquireClaudeAccount).toHaveBeenCalled();
  });

  it('proceeds for an invited collaborator from persisted sessionAllowedUsers', async () => {
    const ctx = contextWithPersisted(
      persistedState({ sessionAllowedUsers: ['alice', 'invited'] }),
    );

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'invited', 'test-platform');

    expect(ctx.ops.acquireClaudeAccount).toHaveBeenCalled();
  });

  // Anne's review on #529: at `hidden` the pause post is suppressed, so no
  // lifecyclePostId is stored and resume created a BRAND NEW post claiming
  // a bot restart. The quiet setting made a pause/resume cycle noisier
  // than `full`, and wrong.
  it('posts no resume notice when the platform hides lifecycle notices', async () => {
    const ctx = contextWithPersisted(persistedState());
    (ctx.ops.getPlatformOverhead as any).mockReturnValue({
      sessionHeader: 'full', stickyMessage: 'full', lifecycle: 'hidden',
    });
    const platform = (ctx.state.platforms as Map<string, PlatformClient>).get('test-platform')!;

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'alice', 'test-platform');

    expect(ctx.ops.acquireClaudeAccount).toHaveBeenCalled();  // it really did resume
    const created = (platform.createPost as any).mock.calls.map((c: unknown[]) => String(c[0]));
    expect(created.some((t: string) => t.includes('Session resumed'))).toBe(false);
  });

  it('posts the resume notice at full, so the gate is what silences it', async () => {
    const ctx = contextWithPersisted(persistedState());
    const platform = (ctx.state.platforms as Map<string, PlatformClient>).get('test-platform')!;

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'alice', 'test-platform');

    const created = (platform.createPost as any).mock.calls.map((c: unknown[]) => String(c[0]));
    expect(created.some((t: string) => t.includes('Session resumed'))).toBe(true);
  });

  it('does not resume a session from another platform (cross-platform threadId collision)', async () => {
    // SECURITY regression: a session lives under platform-a. A message
    // arrives on platform-b whose threadId collides. The resume sink must be
    // scoped to the message's platform — without scoping, platform-b's
    // message would resume platform-a's session (importing its allowlist,
    // working dir, worktree and Claude account), and the authorization check
    // would run against platform-a's allowlist instead of platform-b's.
    const platformA = createMockPlatform({
      isUserAllowed: mock((u: string) => u === 'alice') as any,
      getPost: mock(() => Promise.resolve({ id: 'shared-thread' })) as any,
    });
    const ctx = createMockSessionContext(new Map());
    (ctx.state.platforms as Map<string, PlatformClient>).set('platform-a', platformA);
    (ctx.state.sessionStore.load as any).mockReturnValue(
      new Map([[
        'platform-a:shared-thread',
        persistedState({ threadId: 'shared-thread', platformId: 'platform-a' }),
      ]]),
    );

    // Alice is authorized on platform-a; the message arrives on platform-b.
    await resumePausedSession('shared-thread', 'continue', undefined, ctx, 'alice', 'platform-b');

    // Scoped out: no session resolves for platform-b, so nothing is resumed.
    // (Without the platformId scope, platform-a's session would be found and
    // resumed here — acquireClaudeAccount would be called.)
    expect(ctx.ops.acquireClaudeAccount).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------
  // Regression: the trapped-thread bug.
  //
  // `registry.getPersistedByThreadId()` deliberately returns SOFT-DELETED
  // records so a plain reply can revive a session `cleanStale()` tombstoned
  // at startup (see registry.test.ts, "returns soft-deleted sessions too").
  // That gate is what routes a message into the paused-session branch.
  //
  // But this sink resolved its state through `load()`, which SKIPS records
  // with `cleanedAt`. So the two lookups disagreed: the gate said "a paused
  // session lives here", the sink said "No persisted session found" and
  // returned — silently. The thread was then unreachable in both
  // directions: the paused branch owns the message, so the new-session path
  // never runs either.
  //
  // In a DCM channel, where the channel IS the session, that is terminal:
  // `!stop` soft-deletes the record and nothing can ever start a session in
  // that channel again. Observed 2026-09-05 and reproduced on demand.
  // -----------------------------------------------------------------------
  function contextWithTombstone(state: Record<string, unknown>) {
    const platform = createMockPlatform({
      isUserAllowed: mock((u: string) => u === 'alice') as any,
      getPost: mock(() => Promise.resolve({ id: 'thread-paused' })) as any,
    });
    const ctx = createMockSessionContext(new Map());
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);
    // The real store's asymmetry, mocked exactly: load() hides it, the
    // raw scan still returns it.
    (ctx.state.sessionStore.load as any).mockReturnValue(new Map());
    (ctx.state.sessionStore.findByThreadIdAnyState as any).mockImplementation(
      (threadId: string, platformId?: string) =>
        threadId === state.threadId && (platformId === undefined || platformId === state.platformId)
          ? state
          : undefined,
    );
    return ctx;
  }

  it('resumes a soft-deleted record instead of dropping the message', async () => {
    const ctx = contextWithTombstone(
      persistedState({ isPaused: true, cleanedAt: new Date().toISOString(), endReason: 'stale' }),
    );

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'alice', 'test-platform');

    // Before the fix this returned at "No persisted session found".
    expect(ctx.ops.acquireClaudeAccount).toHaveBeenCalled();
  });

  it('clears the tombstone it resurrected, so the record stops being half-dead', async () => {
    const state = persistedState({ isPaused: true, cleanedAt: new Date().toISOString(), endReason: 'stale' });
    const ctx = contextWithTombstone(state);

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'alice', 'test-platform');

    // Leaving `cleanedAt` set would put the record straight back into the
    // state where load() hides it — reviving the thread for exactly one
    // message and then trapping it again on the next restart.
    expect((state as { cleanedAt?: string }).cleanedAt).toBeUndefined();
  });

  it('writes the revived record back to the store, not just the object', async () => {
    // Clearing the field in memory is not enough: a restart before the next
    // save would reload the tombstone from disk and trap the thread again.
    const state = persistedState({ isPaused: true, cleanedAt: new Date().toISOString(), endReason: 'stale' });
    const ctx = contextWithTombstone(state);

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'alice', 'test-platform');

    const saved = (ctx.state.sessionStore.save as any).mock.calls
      .find(([id]: [string]) => id === 'test-platform:thread-paused');
    expect(saved).toBeDefined();
    expect(saved[1].cleanedAt).toBeUndefined();
    // The pair is written together and must be cleared together, or the
    // record keeps a reason for an ending that no longer happened.
    expect(saved[1].endReason).toBeUndefined();
  });

  it('does not revive the tombstone for a refused user', async () => {
    // The write-back sits after the #388 gate on purpose: a refused resume
    // must not launder a soft-deleted session back into the visible set.
    const state = persistedState({ isPaused: true, cleanedAt: new Date().toISOString(), endReason: 'stale' });
    const ctx = contextWithTombstone(state);

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'jonas.gn', 'test-platform');

    expect((state as { cleanedAt?: string }).cleanedAt).toBeDefined();
    expect(ctx.state.sessionStore.save).not.toHaveBeenCalled();
  });

  it('still refuses an unauthorized user when the record is soft-deleted', async () => {
    // Resurrecting a tombstone must not become a way around the #388
    // identity gate: the authorization check runs on the same state either
    // way.
    const ctx = contextWithTombstone(
      persistedState({ isPaused: true, cleanedAt: new Date().toISOString(), endReason: 'stale' }),
    );

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'jonas.gn', 'test-platform');

    expect(ctx.ops.acquireClaudeAccount).not.toHaveBeenCalled();
  });
});

describe('resumeSessionHeaderMode', () => {
  it('honors the persisted mode when present', () => {
    // Even if the platform config has flipped back to 'full' since the
    // session was started, the user's original choice wins on resume.
    expect(resumeSessionHeaderMode('hidden', 'full')).toBe('hidden');
    expect(resumeSessionHeaderMode('minimal', 'full')).toBe('minimal');
    expect(resumeSessionHeaderMode('full', 'hidden')).toBe('full');
  });

  it('falls back to platform config when persisted is missing (old sessions.json)', () => {
    // Backward compat: pre-PR-384 sessions.json files have no
    // sessionHeaderMode — they should pick up whatever the platform is
    // currently set to.
    expect(resumeSessionHeaderMode(undefined, 'minimal')).toBe('minimal');
    expect(resumeSessionHeaderMode(undefined, 'hidden')).toBe('hidden');
  });

  it('falls back to full when both are missing (legacy + unconfigured platform)', () => {
    expect(resumeSessionHeaderMode(undefined, undefined)).toBe('full');
  });
});

describe('resumeSession backward compatibility', () => {
  // Persisted sessions written before sessionAllowedUsers existed lack the
  // field entirely. Restoring them as an empty set silently drops the owner
  // from their own session — under `approvals: owner` that locks them out of
  // every approval gate. The rebuild must fall back to [startedBy], like the
  // restore sites at resumePausedSession and pause-state reconstruction do.
  it('restores the owner into sessionAllowedUsers when the persisted field is missing (legacy data)', async () => {
    const platform = createMockPlatform({
      getPost: mock(() => Promise.resolve({ id: 'thread-legacy' })) as any,
    });
    const ctx = createMockSessionContext(new Map());
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);

    const legacyState = {
      threadId: 'thread-legacy',
      platformId: 'test-platform',
      claudeSessionId: 'claude-session-legacy',
      workingDir: process.cwd(),
      startedBy: 'alice',
      startedAt: new Date().toISOString(),
      // no sessionAllowedUsers — the legacy shape under test
    };

    // emitSessionAdd fires with the rebuilt Session after registration and
    // before the spawn attempt, so the assertion holds even though
    // claude.start() fails and rolls the session back in this mock harness.
    await resumeSession(legacyState as never, ctx);

    const calls = (ctx.ops.emitSessionAdd as ReturnType<typeof mock>).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const session = calls[0][0] as Session;
    expect(session.sessionAllowedUsers.has('alice')).toBe(true);
  });
});

describe('resumePausedSession sender attribution (regression)', () => {
  it('sends the reviving username, not the persisted session owner, as the message sender', async () => {
    // Owner 'alice' started the session; 'bob' (an invited collaborator) is
    // the one reviving it now. handleUserMessage's 3rd arg must be the real
    // sender so [@bob]: (not [@alice]:) is what Claude sees when
    // userAttribution is on.
    const platform = createMockPlatform({
      isUserAllowed: mock((u: string) => u === 'alice') as any,
      getPost: mock(() => Promise.resolve({ id: 'thread-paused' })) as any,
    });
    // resumeSession's internal ClaudeCli.start() throws in this mock
    // environment (no real platformConfig), so the session it builds gets
    // rolled back out of the registry before resumePausedSession looks it
    // up. Seed the sessions map under the COMPOSITE key with a mock session
    // (and a mock messageManager) so handleUserMessage's call args are
    // observable — that map, keyed `platformId:threadId`, is the same seam
    // resumePausedSession queries to find the session to message.
    const mockMsgManager = createMockMessageManager();
    const mockSession = createMockSession({ messageManager: mockMsgManager as any });
    const ctx = createMockSessionContext(
      new Map([['test-platform:thread-paused', mockSession]]),
    );
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);
    (ctx.state.sessionStore.load as any).mockReturnValue(
      new Map([['test-platform:thread-paused', {
        threadId: 'thread-paused',
        platformId: 'test-platform',
        claudeSessionId: 'claude-session-1',
        workingDir: process.cwd(),
        startedBy: 'alice',
        sessionAllowedUsers: ['alice', 'bob'],
      }]]),
    );

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'bob', 'test-platform');

    expect(mockMsgManager.handleUserMessage).toHaveBeenCalledTimes(1);
    const sender = (mockMsgManager.handleUserMessage as any).mock.calls[0][2];
    expect(sender).toBe('bob');
  });
});

describe('resumeSession with direct channel mode', () => {
  // resumeSessionImpl drives all the way into ClaudeCli.start(), which spawns
  // the CLI binary. On dev machines the real `claude` exists (the test would
  // silently launch one); on CI runners it does not (ENOENT → red). Same shim
  // as the decision-bridge describe: point CLAUDE_PATH at a harmless
  // executable so the spawn succeeds without the real CLI.
  useEnv('CLAUDE_PATH', HARMLESS_CLI);

  function dcmState(threadId: string) {
    return {
      threadId,
      platformId: 'test-platform',
      claudeSessionId: 'claude-session-dcm',
      workingDir: process.cwd(),
      startedBy: 'alice',
      sessionAllowedUsers: ['alice'],
    } as any;
  }

  const dcmEnabled = { enabled: true, respondTo: 'all_messages' } as const;

  it('skips the thread-existence check for a synthetic DCM session id', async () => {
    // getPost resolves null (a real thread id would be treated as deleted).
    const getPost = mock(() => Promise.resolve(null));
    const platform = createMockPlatform({ getPost: getPost as any, directChannelMode: dcmEnabled as any });
    const ctx = createMockSessionContext(new Map());
    (ctx.state.platforms as Map<string, unknown>).set('test-platform', platform);

    await resumeSession(dcmState('dcm:test-platform'), ctx);

    // The synthetic id must never be looked up as a post, and resume must
    // get past the thread-existence gate to account acquisition. (Later
    // steps may still fail in this mocked environment — the gate is what
    // this test pins down.)
    expect(getPost).not.toHaveBeenCalled();
    expect(ctx.ops.acquireClaudeAccount).toHaveBeenCalled();
  });

  it('drops a persisted DCM session when direct channel mode was turned off', async () => {
    const platform = createMockPlatform({ getPost: mock(() => Promise.resolve(null)) as any });
    const ctx = createMockSessionContext(new Map());
    (ctx.state.platforms as Map<string, unknown>).set('test-platform', platform);

    await resumeSession(dcmState('dcm:test-platform'), ctx);

    expect(ctx.state.sessionStore.remove).toHaveBeenCalledWith('test-platform:dcm:test-platform');
    expect(ctx.ops.acquireClaudeAccount).not.toHaveBeenCalled();
  });

  it('still drops a regular session whose thread was deleted', async () => {
    const platform = createMockPlatform({ getPost: mock(() => Promise.resolve(null)) as any });
    const ctx = createMockSessionContext(new Map());
    (ctx.state.platforms as Map<string, unknown>).set('test-platform', platform);

    await resumeSession(dcmState('a1b2c3realthread'), ctx);

    expect(ctx.state.sessionStore.remove).toHaveBeenCalledWith('test-platform:a1b2c3realthread');
    expect(ctx.ops.acquireClaudeAccount).not.toHaveBeenCalled();
  });
});
