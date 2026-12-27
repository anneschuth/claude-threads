import { createMockSessionContext as createSharedMockSessionContext } from '../test-utils/mock-session-context.js';
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleExit, killAllSessions, killSession } from './exit.js';
import { cleanupIdleSessions } from './idle.js';
import type { Session } from './types.js';
import { createSessionLifecycle, createResumedLifecycle } from './types.js';
import { createMockPlatform } from '../test-utils/mock-platform.js';
import { configureAuditLog, _resetAuditLog } from '../persistence/audit-log.js';
import { createMockSession } from '../test-utils/mock-session.js';

const createMockSessionContext = (sessions: Map<string, Session> = new Map()) =>
  createSharedMockSessionContext(createMockPlatform, sessions);

/** A session as handleExit finds it, in the given lifecycle state. */
function createExitTestSession(overrides: Partial<Session> & {
  isPermanent?: boolean;
  permanentReason?: string;
  isRestarting?: boolean;
  isCancelled?: boolean;
  isResumed?: boolean;
  wasInterrupted?: boolean;
  hasClaudeResponded?: boolean;
  resumeFailCount?: number;
} = {}): Session {
  const {
    isPermanent, permanentReason, isRestarting, isCancelled, isResumed, wasInterrupted,
    hasClaudeResponded, resumeFailCount, ...sessionOverrides
  } = overrides;
  const session = createMockSession(sessionOverrides);
  if (!overrides.lifecycle) {
    session.lifecycle = isResumed ? createResumedLifecycle() : createSessionLifecycle();
    if (isRestarting) session.lifecycle.state = 'restarting';
    if (isCancelled) session.lifecycle.state = 'cancelling';
    if (wasInterrupted) session.lifecycle.state = 'interrupted';
    if (hasClaudeResponded) session.lifecycle.hasClaudeResponded = true;
  }
  if (resumeFailCount !== undefined) session.lifecycle.resumeFailCount = resumeFailCount;
  session.claude = {
    ...session.claude,
    isPermanentFailure: mock(() => isPermanent ?? false),
    getPermanentFailureReason: mock(() => permanentReason ?? null),
  } as any;
  return session;
}

describe('killSession', () => {
  it('kills the Claude CLI and removes session', async () => {
    const session = createMockSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killSession(session, true, ctx);

    expect(session.claude.kill).toHaveBeenCalled();
    expect(sessions.has('test-platform:thread-123')).toBe(false);
  });

  it('unpersists when requested', async () => {
    const session = createMockSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killSession(session, true, ctx);

    expect(ctx.ops.unpersistSession).toHaveBeenCalledWith('test-platform:thread-123');
  });

  it('preserves persistence when not unpersisting', async () => {
    const session = createMockSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killSession(session, false, ctx);

    expect(ctx.ops.unpersistSession).not.toHaveBeenCalled();
  });

  it('updates sticky message after killing', async () => {
    const session = createMockSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killSession(session, true, ctx);

    expect(ctx.ops.updateStickyMessage).toHaveBeenCalled();
  });

  it('stops typing indicator', async () => {
    const session = createMockSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killSession(session, true, ctx);

    expect(ctx.ops.stopTyping).toHaveBeenCalledWith(session);
  });

  // Regression test for issue #351 (memory leak). Without dispose() in
  // removeFromRegistry, PostTracker entries accumulated across every
  // kill/exit, eventually causing V8 OOM after long uptimes.
  it('disposes the message manager so post-tracker entries are released', async () => {
    const session = createMockSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killSession(session, true, ctx);

    expect(session.messageManager?.dispose).toHaveBeenCalled();
  });
});

describe('killSession edge cases', () => {
  it('clears session timers', async () => {
    const session = createMockSession();
    // Set up timers via the new timers object
    session.timers.statusBarTimer = setInterval(() => {}, 10000) as any;
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killSession(session, true, ctx);

    // Session should be removed and timers cleared
    expect(sessions.has('test-platform:thread-123')).toBe(false);
  });

  it('emits session remove event', async () => {
    const session = createMockSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killSession(session, true, ctx);

    expect(ctx.ops.emitSessionRemove).toHaveBeenCalledWith('test-platform:thread-123');
  });

  it('decrements keepAlive session count', async () => {
    const session = createMockSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    // Start a session to increment keepAlive
    const { keepAlive } = await import('../utils/keep-alive.js');
    const initialCount = keepAlive.getSessionCount();

    await killSession(session, true, ctx);

    // Count should have decremented (or stayed at 0 if already 0)
    expect(keepAlive.getSessionCount()).toBeLessThanOrEqual(initialCount);
  });
});

describe('killAllSessions', () => {
  it('kills all active sessions', async () => {
    const session1 = createMockSession({ sessionId: 'p:t1', threadId: 't1' });
    const session2 = createMockSession({ sessionId: 'p:t2', threadId: 't2' });
    const sessions = new Map([
      ['p:t1', session1],
      ['p:t2', session2],
    ]);
    const ctx = createMockSessionContext(sessions);

    await killAllSessions(ctx);

    expect(session1.claude.kill).toHaveBeenCalled();
    expect(session2.claude.kill).toHaveBeenCalled();
    expect(sessions.size).toBe(0);
  });

  it('preserves sessions in store for resume', async () => {
    const session = createMockSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killAllSessions(ctx);

    // killAllSessions preserves state for resume, so remove should NOT be called
    expect(ctx.state.sessionStore.remove).not.toHaveBeenCalled();
  });
});

describe('killAllSessions edge cases', () => {
  it('handles sessions with timers', async () => {
    const session = createMockSession();
    session.timers.statusBarTimer = setInterval(() => {}, 10000) as any;
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killAllSessions(ctx);

    expect(sessions.size).toBe(0);
  });

  it('handles empty sessions gracefully', async () => {
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);

    // Should not throw
    await killAllSessions(ctx);

    expect(sessions.size).toBe(0);
  });

  it('calls killSession for each session', async () => {
    const session = createMockSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killAllSessions(ctx);

    // Claude CLI kill should be called
    expect(session.claude.kill).toHaveBeenCalled();
  });
});

describe('handleExit and the lifecycle state', () => {
  it('skips cleanup when session is cancelled', async () => {
    const session = createExitTestSession({ isCancelled: true, isResumed: true });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    // handleExit should return early for cancelled sessions
    await handleExit('test-platform:thread-123', 1, ctx);

    // persistSession should NOT be called for cancelled sessions
    // (cancelled sessions are handled by killSession, not handleExit)
    expect(ctx.ops.persistSession).not.toHaveBeenCalled();
    expect(ctx.ops.unpersistSession).not.toHaveBeenCalled();
  });

  it('returns early when session is not found', async () => {
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);

    // Should not throw when session doesn't exist
    await handleExit('nonexistent-session', 1, ctx);

    expect(ctx.ops.persistSession).not.toHaveBeenCalled();
  });

  it('skips cleanup when session is restarting', async () => {
    const session = createExitTestSession({ isRestarting: true });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit('test-platform:thread-123', 1, ctx);

    expect(ctx.ops.persistSession).not.toHaveBeenCalled();
    expect(ctx.ops.unpersistSession).not.toHaveBeenCalled();
    // lifecycle state should be reset to active
    expect(session.lifecycle.state).toBe('active');
  });
});

describe('handleExit', () => {
  it('is a no-op when session is not found', async () => {
    const ctx = createMockSessionContext(new Map());
    await expect(handleExit('test-platform:missing', 0, ctx)).resolves.toBeUndefined();
    expect(ctx.ops.updateStickyMessage).not.toHaveBeenCalled();
  });

  it('skips cleanup and resets state when session is restarting', async () => {
    const session = createExitTestSession({ isRestarting: true });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 0, ctx);
    expect(session.lifecycle.state).toBe('active');
    expect(sessions.has(session.sessionId)).toBe(true);
    expect(ctx.ops.updateStickyMessage).not.toHaveBeenCalled();
  });

  it('skips cleanup when session was cancelled', async () => {
    const session = createExitTestSession({ isCancelled: true });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 137, ctx);
    // killSession handles cleanup; handleExit just returns.
    expect(ctx.ops.updateStickyMessage).not.toHaveBeenCalled();
    expect(ctx.ops.unpersistSession).not.toHaveBeenCalled();
  });

  it('preserves persistence when bot is shutting down', async () => {
    const session = createExitTestSession({ hasClaudeResponded: true });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);
    (ctx.state as { isShuttingDown: boolean }).isShuttingDown = true;

    await handleExit(session.sessionId, 0, ctx);
    expect(ctx.ops.unpersistSession).not.toHaveBeenCalled();
  });

  it('pauses session after interrupt when Claude has responded', async () => {
    const session = createExitTestSession({ hasClaudeResponded: true, wasInterrupted: true });
    const mockCreatePost = mock(() => Promise.resolve({
      id: 'pause-post', platformId: 'test-platform', channelId: 'c', userId: 'bot', message: '', createAt: 0,
    }));
    session.platform = createMockPlatform({ createPost: mockCreatePost as any });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 0, ctx);

    expect(session.lifecycle.state).toBe('paused');
    expect(ctx.ops.persistSession).toHaveBeenCalled();
    expect(sessions.has(session.sessionId)).toBe(false);
    expect(ctx.ops.updateStickyMessage).toHaveBeenCalled();
  });

  it('does not persist interrupt when Claude has not yet responded', async () => {
    const session = createExitTestSession({ hasClaudeResponded: false, wasInterrupted: true });
    session.platform = createMockPlatform({
      createPost: mock(() => Promise.resolve({
        id: 'p', platformId: 'test-platform', channelId: 'c', userId: 'bot', message: '', createAt: 0,
      })) as any,
    });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 0, ctx);
    expect(ctx.ops.persistSession).not.toHaveBeenCalled();
  });

  it('warns and cleans up when session exits before Claude responded', async () => {
    const session = createExitTestSession({ hasClaudeResponded: false });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 1, ctx);
    expect(sessions.has(session.sessionId)).toBe(false);
    expect(ctx.ops.updateStickyMessage).toHaveBeenCalled();
  });

  // Regression test for issue #351 (memory leak). Without dispose() in
  // cleanupSession, every early-exit/shutdown/resume-fail path leaked the
  // MessageManager's PostTracker entries.
  it('disposes the message manager on early exit', async () => {
    const session = createExitTestSession({ hasClaudeResponded: false });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 1, ctx);

    expect(session.messageManager?.dispose).toHaveBeenCalled();
  });

  it('immediately unpersists on permanent failure for a resumed session', async () => {
    const session = createExitTestSession({
      hasClaudeResponded: true,
      isPermanent: true,
      permanentReason: 'corrupt session state',
      resumeFailCount: 1,
    });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 2, ctx);
    expect(ctx.ops.unpersistSession).toHaveBeenCalledWith(session.sessionId);
    expect(ctx.ops.persistSession).not.toHaveBeenCalled();
  });

  it('pauses a resumed session after MAX_RESUME_FAILURES and keeps its data', async () => {
    const session = createExitTestSession({
      hasClaudeResponded: true,
      resumeFailCount: 2, // will increment to 3 = MAX
    });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 1, ctx);
    expect(ctx.ops.unpersistSession).not.toHaveBeenCalled();
    expect(ctx.ops.persistSession).toHaveBeenCalledWith(session);
    // Paused: not resumed at the next bot start. The count starts over for the next message.
    expect(session.lifecycle.state).toBe('paused');
    expect(session.lifecycle.resumeFailCount).toBe(0);
    expect(session.lifecyclePostId).toBeDefined();
  });

  it('persists resumed session with retries left after transient failure', async () => {
    const session = createExitTestSession({
      hasClaudeResponded: true,
      resumeFailCount: 0, // will increment to 1
    });
    // Force "resumed" state so handleExit hits the wasResumed branch.
    session.lifecycle.state = 'active';
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 1, ctx);
    expect(session.lifecycle.resumeFailCount).toBe(1);
    expect(ctx.ops.persistSession).toHaveBeenCalled();
    expect(ctx.ops.unpersistSession).not.toHaveBeenCalled();
  });

  it('unpersists on normal (code 0) exit', async () => {
    const session = createExitTestSession({ hasClaudeResponded: true });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 0, ctx);
    expect(ctx.ops.unpersistSession).toHaveBeenCalledWith(session.sessionId);
    expect(sessions.has(session.sessionId)).toBe(false);
  });

  it('preserves persistence on non-zero exit (retry on restart)', async () => {
    const session = createExitTestSession({ hasClaudeResponded: true });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 137, ctx);
    expect(ctx.ops.unpersistSession).not.toHaveBeenCalled();
    expect(sessions.has(session.sessionId)).toBe(false);
  });

  it('unregisters worktree user when session has worktreeInfo', async () => {
    const session = createExitTestSession({
      hasClaudeResponded: true,
      worktreeInfo: {
        worktreePath: '/tmp/wt/abc',
        branch: 'feature/x',
        createdAt: new Date().toISOString(),
      } as any,
    });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 0, ctx);
    expect(ctx.ops.unregisterWorktreeUser).toHaveBeenCalledWith('/tmp/wt/abc', session.sessionId);
  });

  it('ignores a stale exit from a replaced Claude process', async () => {
    // Race seen in CI (slack integration, "!cd should restart Claude CLI"):
    // the old process's 'exit' event can arrive after restartClaudeSession
    // already swapped session.claude to the new instance and the session is
    // back in 'active'. That exit must not tear down the restarted session.
    const session = createExitTestSession({ hasClaudeResponded: true });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    const replacedCli = { isPermanentFailure: () => false } as any;
    await handleExit(session.sessionId, 0, ctx, replacedCli);

    expect(sessions.has(session.sessionId)).toBe(true);
    expect(ctx.ops.unpersistSession).not.toHaveBeenCalled();
    expect(ctx.ops.updateStickyMessage).not.toHaveBeenCalled();
  });

  it('handles the exit normally when source is the current Claude process', async () => {
    const session = createExitTestSession({ hasClaudeResponded: true });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 0, ctx, session.claude);

    expect(sessions.has(session.sessionId)).toBe(false);
    expect(ctx.ops.unpersistSession).toHaveBeenCalledWith(session.sessionId);
  });

  it('posts [Exited: code] notification on non-zero exit', async () => {
    const session = createExitTestSession({ hasClaudeResponded: true });
    const mockCreatePost = mock(() => Promise.resolve({
      id: 'p', platformId: 'test-platform', channelId: 'c', userId: 'bot', message: '', createAt: 0,
    }));
    session.platform = createMockPlatform({ createPost: mockCreatePost as any });
    const sessions = new Map([[session.sessionId, session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit(session.sessionId, 42, ctx);
    const posts = (mockCreatePost as any).mock.calls.map((c: any[]) => c[0]);
    expect(posts.some((msg: string) => msg.includes('[Exited: 42]'))).toBe(true);
  });

  // A session that died must not look like one that finished, so the failure
  // report is a post under every lifecycleDelivery, even when the thread
  // already ends in a notice or has a post to react to (#606).
  for (const lifecycleDelivery of ['dedup', 'reaction'] as const) {
    it(`posts [Exited: code] under lifecycleDelivery: ${lifecycleDelivery}`, async () => {
      const session = createExitTestSession({ hasClaudeResponded: true });
      const mockCreatePost = mock(() => Promise.resolve({
        id: 'p', platformId: 'test-platform', channelId: 'c', userId: 'bot', message: '', createAt: 0,
      }));
      session.platform = createMockPlatform({ createPost: mockCreatePost as any });
      session.lastMessageId = 'reply-1';
      session.lifecycleNotice = { postId: 'reply-1', kind: 'resumed', reaction: false, trailing: true };
      const sessions = new Map([[session.sessionId, session]]);
      const ctx = createMockSessionContext(sessions);
      (ctx.ops.getPlatformOverhead as any).mockReturnValue({
        sessionHeader: 'full', stickyMessage: 'full', lifecycle: 'hidden', lifecycleDelivery,
      });

      await handleExit(session.sessionId, 42, ctx);

      const posts = (mockCreatePost as any).mock.calls.map((c: any[]) => c[0]);
      expect(posts.some((msg: string) => msg.includes('[Exited: 42]'))).toBe(true);
      expect(session.platform.addReaction).not.toHaveBeenCalled();
    });
  }
});

// =============================================================================
// closeThreadLogger runs before removeFromRegistry on every teardown path, and
// auditSessionEnd's exactly-once guard makes the first writer win. Without the
// auditReason override the trail recorded the generic logger action ('kill',
// 'exit') and the precise cause ('timeout', 'exit:<code>', 'pause') was
// unreachable — exactly the distinction an audit log exists for.

describe('session end audit causes', () => {
  let auditDir: string;
  let prevAuditDir: string | undefined;

  beforeEach(() => {
    auditDir = mkdtempSync(join(tmpdir(), 'ct-audit-lc-'));
    prevAuditDir = process.env.CLAUDE_THREADS_AUDIT_DIR;
    process.env.CLAUDE_THREADS_AUDIT_DIR = auditDir;
    _resetAuditLog();
    configureAuditLog('test-platform', true);
  });

  afterEach(() => {
    if (prevAuditDir === undefined) delete process.env.CLAUDE_THREADS_AUDIT_DIR;
    else process.env.CLAUDE_THREADS_AUDIT_DIR = prevAuditDir;
    _resetAuditLog();
    rmSync(auditDir, { recursive: true, force: true });
  });

  /** All session_end entries — every test asserts exactly one is recorded. */
  function sessionEndEntries(): Array<{ kind: string; detail?: string }> {
    const file = join(auditDir, 'test-platform.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf-8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
      .filter(entry => entry.kind === 'session_end');
  }

  function expectSingleEndCause(detail: string): void {
    const ends = sessionEndEntries();
    expect(ends).toHaveLength(1);
    expect(ends[0].detail).toBe(detail);
  }

  /** An 'active' session as production creates it once Claude responded. */
  function activeSession(overrides?: Parameters<typeof createMockSession>[0]) {
    return createMockSession({
      platformId: 'test-platform',
      lifecycle: { state: 'active', resumeFailCount: 0, hasClaudeResponded: true },
      claude: {
        isRunning: mock(() => true),
        kill: mock(() => Promise.resolve()),
        start: mock(() => {}),
        sendMessage: mock(() => {}),
        on: mock(() => {}),
        interrupt: mock(() => {}),
        isPermanentFailure: mock(() => false),
        getPermanentFailureReason: mock(() => undefined),
      } as any,
      ...overrides,
    });
  }

  it('idle timeout records "timeout", not the generic "kill"', async () => {
    const session = activeSession({ lastActivityAt: new Date(Date.now() - 10_000) });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await cleanupIdleSessions(1_000, 500, ctx);

    expectSingleEndCause('timeout');
  });

  it('a non-zero exit of an active session records the exit code', async () => {
    const session = activeSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit('test-platform:thread-123', 2, ctx);

    expectSingleEndCause('exit:2');
  });

  it('a clean exit of an active session records plain "exit"', async () => {
    const session = activeSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit('test-platform:thread-123', 0, ctx);

    expectSingleEndCause('exit');
  });

  it('a signal death (code null) records plain "exit", not "exit:null"', async () => {
    const session = activeSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit('test-platform:thread-123', null as unknown as number, ctx);

    expectSingleEndCause('exit');
  });

  it('a user kill still records "kill"', async () => {
    const session = createMockSession({ platformId: 'test-platform' });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killSession(session, true, ctx);

    expectSingleEndCause('kill');
  });

  it('an interrupt-pause records "pause"', async () => {
    const session = createExitTestSession({
      platformId: 'test-platform',
      wasInterrupted: true,
      hasClaudeResponded: true,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit('test-platform:thread-123', 0, ctx);

    expectSingleEndCause('pause');
  });

  it('a graceful shutdown records "shutdown", not "exit"', async () => {
    const session = activeSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);
    (ctx.state as { isShuttingDown: boolean }).isShuttingDown = true;

    await handleExit('test-platform:thread-123', 0, ctx);

    expectSingleEndCause('shutdown');
  });

  it('an exit before Claude responded records "early-exit"', async () => {
    const session = createMockSession({ platformId: 'test-platform' });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await handleExit('test-platform:thread-123', 1, ctx);

    expectSingleEndCause('early-exit');
  });

  it('emergency killAllSessions records "kill" per session', async () => {
    const session = activeSession();
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await killAllSessions(ctx);

    expectSingleEndCause('kill');
  });
});
