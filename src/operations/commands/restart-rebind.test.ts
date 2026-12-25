/**
 * Regression test for reviewer M1: `restartClaudeSession` must rebind the
 * `'rate-limit'` listener in addition to `'event'` and `'exit'`.
 *
 * Without the rebind, a !cd or !permissions interactive run would spawn a
 * fresh Claude process whose rate-limit signals go nowhere — the account
 * never enters cooldown until the next cold start. The bug slipped past
 * typecheck + existing tests because the binding was missing, not malformed.
 *
 * The assertion here is deliberately structural: after the restart, the new
 * ClaudeCli instance must have listeners registered for all three events.
 * Anything more "behavioral" (emit + check side effect) would need wiring
 * through the full SessionContext, which is covered by the handleRateLimit
 * tests in claude-events.test.ts.
 */
import { afterAll, describe, it, expect, mock } from 'bun:test';
import { EventEmitter } from 'events';
import * as cliModule from '../../claude/cli.js';

// `mock.module` below is process-global: put the real CLI back, or every test
// file that runs after this one gets the fake. Copied, because the namespace
// object itself changes along with the mock.
const realCli = { ...cliModule };
afterAll(() => { mock.module('../../claude/cli.js', () => realCli); });

// Mock ClaudeCli with a minimal EventEmitter so .on() counts are observable.
// Must be declared before importing handler so the module cache picks it up.
//
// NOTE: we deliberately do NOT mock `session/claude-events.js`. `mock.module` in
// bun is process-global — stubbing `handleRateLimit` here would leak into
// claude-events.test.ts and break its own tests of the real handler. Since this
// test only checks listener counts (never fires the event), the real import
// is harmless.
//
// Records the options the LAST `new ClaudeCli(...)` was constructed with, so a
// test can assert what a restart site (e.g. !permissions) actually wired.
let lastCliOptions: ClaudeCliOptions | null = null;
mock.module('../../claude/cli.js', () => ({
  ClaudeCli: class MockClaudeCli extends EventEmitter {
    constructor(opts?: ClaudeCliOptions) { super(); lastCliOptions = opts ?? null; }
    isRunning() { return true; }
    kill() { return Promise.resolve(); }
    start() {}
    sendMessage() {}
    interrupt() {}
  },
}));

import { respawnClaude, restartClaudeSession, setSessionPermissionMode } from './handler.js';
import type { ClaudeCliOptions } from '../../claude/cli.js';
import type { Session } from '../../session/types.js';
import type { SessionContext } from '../session-context/index.js';
import { createSessionTimers, createSessionLifecycle } from '../../session/types.js';
import { createMockFormatter } from '../../test-utils/mock-formatter.js';
import { USER_ATTRIBUTION_NOTE } from '../../commands/system-prompt-generator.js';

function makeSession(): Session {
  return {
    sessionId: 'test:thread-1',
    platformId: 'test',
    threadId: 'thread-1',
    claudeSessionId: 'uuid-1',
    startedBy: 'tester',
    startedAt: new Date(),
    lastActivityAt: new Date(),
    sessionNumber: 1,
    workingDir: '/tmp',
    // stub — restartClaudeSession calls .kill() on this, then replaces it
    claude: new (class extends EventEmitter {
      isRunning() { return true; }
      kill() { return Promise.resolve(); }
    })() as unknown as Session['claude'],
    planApproved: false,
    sessionAllowedUsers: new Set(['tester']),
    forceInteractivePermissions: false,
    respondOnlyWhenMentioned: false,
    sessionStartPostId: null,
    timers: createSessionTimers(),
    lifecycle: createSessionLifecycle(),
    timeoutWarningPosted: false,
    messageCount: 0,
    isProcessing: false,
    platform: { getFormatter: () => ({}) } as Session['platform'],
  } as unknown as Session;
}

function makeCtx(): SessionContext {
  return {
    config: {} as SessionContext['config'],
    state: {} as SessionContext['state'],
    ops: {
      stopTyping: mock(() => {}),
      flush: mock(async () => {}),
      handleEvent: mock(() => {}),
      handleExit: mock(async () => {}),
    } as unknown as SessionContext['ops'],
  };
}

// A session/ctx rich enough to drive setSessionPermissionMode end-to-end.
// sessionHeaderMode 'hidden' makes updateSessionHeader a no-op; the owner is
// 'tester' so the ownership gate passes.
function makePermSession(userAttribution: boolean): Session {
  const platform = {
    platformId: 'test',
    platformType: 'mattermost',
    displayName: 'Test',
    getThreadLink: (t: string) => `https://chat.example/${t}`,
    getMcpConfig: () => ({ type: 'mattermost', url: '', token: '', channelId: '', allowedUsers: [] }),
    getUserByUsername: async () => null,
    isUserAllowed: () => false,
    getFormatter: () => createMockFormatter(),
    createPost: async (message: string) => ({ id: 'p1', platformId: 'test', channelId: 'c', userId: 'bot', message }),
    updatePost: async () => {},
  } as unknown as Session['platform'];

  return {
    sessionId: 'test:thread-1',
    platformId: 'test',
    threadId: 'thread-1',
    claudeSessionId: 'uuid-1',
    startedBy: 'tester',
    startedAt: new Date(),
    lastActivityAt: new Date(),
    sessionNumber: 1,
    workingDir: '/tmp',
    userAttribution,
    sessionHeaderMode: 'hidden',
    platform,
    claude: new (class extends EventEmitter {
      isRunning() { return true; }
      kill() { return Promise.resolve(); }
    })() as unknown as Session['claude'],
    planApproved: false,
    sessionAllowedUsers: new Set(['tester']),
    forceInteractivePermissions: false,
    respondOnlyWhenMentioned: false,
    sessionStartPostId: null,
    timers: createSessionTimers(),
    lifecycle: createSessionLifecycle(),
    timeoutWarningPosted: false,
    messageCount: 0,
    isProcessing: false,
  } as unknown as Session;
}

function makePermCtx(): SessionContext {
  return {
    config: { chromeEnabled: false, permissionTimeoutMs: 30000 } as SessionContext['config'],
    state: {
      githubEmailsStore: { get: () => undefined },
      memoryStore: { buildChannelMemoryBlock: () => null },
    } as unknown as SessionContext['state'],
    ops: {
      stopTyping: mock(() => {}),
      flush: mock(async () => {}),
      handleEvent: mock(() => {}),
      handleExit: mock(async () => {}),
      getClaudeAccount: mock(() => undefined),
      getPermissionMode: mock(() => 'default'),
      getPlatformMemoryConfig: mock(() => ({ enabled: false, repoLayer: false, channelLayer: false, distillation: false })),
      isRoutinesEnabled: mock(() => true),
      isWatchesEnabled: mock(() => true),
      getSpendLimits: () => ({ sessionBudgetUsd: 0, unattendedBudgetUsd: 0, unattendedMaxUsagePercent: 0 }),
    } as unknown as SessionContext['ops'],
  };
}

describe('setSessionPermissionMode — appendSystemPrompt on respawn', () => {
  it('rebuilds the append-system-prompt (session context + attribution note) when the session opted into attribution', async () => {
    // Regression-defender: !permissions respawns Claude, and --append-system-prompt is
    // not brought back by --resume. Without an explicit rebuild,
    // the respawned Claude loses the platform context, command list, co-author
    // rules, AND the [@username]: note — silently degrading behavior after a
    // common command. Mirrors what !cd already does.
    const session = makePermSession(true);
    const ctx = makePermCtx();

    await setSessionPermissionMode(session, 'tester', 'default', ctx);

    expect(lastCliOptions?.appendSystemPrompt).toBeDefined();
    expect(lastCliOptions?.appendSystemPrompt).toContain(USER_ATTRIBUTION_NOTE);
    expect(lastCliOptions?.appendSystemPrompt).toContain('Working Directory:');
  });

  it('teaches the platform prompt but OMITS the attribution note when the session did not opt in', async () => {
    const session = makePermSession(false);
    const ctx = makePermCtx();

    await setSessionPermissionMode(session, 'tester', 'default', ctx);

    expect(lastCliOptions?.appendSystemPrompt).toBeDefined();
    expect(lastCliOptions?.appendSystemPrompt).not.toContain(USER_ATTRIBUTION_NOTE);
    expect(lastCliOptions?.appendSystemPrompt).toContain('chat platform');
  });
});

describe('restartClaudeSession', () => {
  it('binds listeners for event, exit, AND rate-limit on the new Claude CLI', async () => {
    const session = makeSession();
    const ctx = makeCtx();
    const cliOptions = { workingDir: '/tmp' } as ClaudeCliOptions;

    const ok = await restartClaudeSession(session, cliOptions, ctx, 'test');
    expect(ok).toBe(true);

    // session.claude was replaced — verify the NEW instance has all three
    // listeners wired. If anyone removes the rate-limit binding, the final
    // expect fails.
    const claudeEmitter = session.claude as unknown as EventEmitter;
    expect(claudeEmitter.listenerCount('event')).toBe(1);
    expect(claudeEmitter.listenerCount('exit')).toBe(1);
    expect(claudeEmitter.listenerCount('rate-limit')).toBe(1);
  });
});

describe('respawnClaude', () => {
  it('keeps the pooled account and starts a new conversation in the new directory', async () => {
    const session = makePermSession(false);
    session.claudeAccountId = 'acc-1';
    session.lifecycle.hasClaudeResponded = true;
    session.workingDir = '/repo-worktrees/feature';
    session.budget = { spentUsd: 4, lastTotalUsd: 4 };
    const ctx = makePermCtx();
    ctx.ops.getClaudeAccount = (id) => ({ id, home: `/accounts/${id}` });

    expect(await respawnClaude(session, ctx, { actionName: 'test', newConversation: true })).toBe(true);

    expect(lastCliOptions?.account).toEqual({ id: 'acc-1', home: '/accounts/acc-1', apiKey: undefined });
    expect(lastCliOptions?.workingDir).toBe('/repo-worktrees/feature');
    expect(lastCliOptions?.resume).toBe(false);
    expect(lastCliOptions?.sessionId).toBe(session.claudeSessionId);
    expect(session.claudeSessionId).not.toBe('uuid-1');
    // A new conversation counts its cost from zero.
    expect(session.budget).toEqual({ spentUsd: 4, lastTotalUsd: 0 });
  });

  it('resumes the conversation in place, but only once Claude has responded', async () => {
    const session = makePermSession(false);
    const ctx = makePermCtx();

    await respawnClaude(session, ctx, { actionName: 'test' });
    expect(lastCliOptions?.resume).toBe(false);

    session.lifecycle.hasClaudeResponded = true;
    await respawnClaude(session, ctx, { actionName: 'test' });
    expect(lastCliOptions?.resume).toBe(true);
    expect(lastCliOptions?.sessionId).toBe('uuid-1');
  });
});
