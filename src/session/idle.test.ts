import { createMockSessionContext as createSharedMockSessionContext } from '../test-utils/mock-session-context.js';
import { describe, it, expect, mock } from 'bun:test';

import { cleanupIdleSessions } from './idle.js';
import type { Session } from './types.js';
import { createMockPlatform } from '../test-utils/mock-platform.js';
import { createMockMessageManager, createMockSession } from '../test-utils/mock-session.js';

const createMockSessionContext = (sessions: Map<string, Session> = new Map()) =>
  createSharedMockSessionContext(createMockPlatform, sessions);

describe('cleanupIdleSessions', () => {
  it('does not cleanup active sessions', async () => {
    const session = createMockSession({
      lastActivityAt: new Date(), // Just now
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await cleanupIdleSessions(
      30 * 60 * 1000, // 30 min timeout
      5 * 60 * 1000,  // 5 min warning
      ctx
    );

    expect(sessions.has('test-platform:thread-123')).toBe(true);
    expect(session.claude.kill).not.toHaveBeenCalled();
  });

  it('posts timeout warning before killing', async () => {
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 26 * 60 * 1000), // 26 min ago
      timeoutWarningPosted: false,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await cleanupIdleSessions(
      30 * 60 * 1000, // 30 min timeout
      5 * 60 * 1000,  // 5 min warning
      ctx
    );

    // Should post warning but not kill yet
    expect(session.timeoutWarningPosted).toBe(true);
    expect(sessions.has('test-platform:thread-123')).toBe(true);
  });

  /**
   * #548: the reaper decides idleness from `lastActivityAt` alone. That
   * clock is fed by every Claude event, so a streaming turn keeps it warm —
   * but a turn that goes silent (wedged CLI, dropped API connection, one
   * long tool call) is reaped with a message claiming inactivity, which is
   * false. These pin the two cases apart on the real function.
   */
  describe('a stalled mid-turn session is not reported as idle (#548)', () => {
    const postedText = (session: Session): string =>
      (session.platform.createPost as ReturnType<typeof mock>).mock.calls
        .map((c: unknown[]) => String(c[0]))
        .join('\n');

    it('says the session stopped responding when a turn was still open', async () => {
      const session = createMockSession({
        lastActivityAt: new Date(Date.now() - 40 * 60 * 1000),
        isProcessing: true,
      });
      const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

      await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

      const text = postedText(session);
      expect(text).toContain('stopped responding');
      expect(text).not.toContain('inactivity');
    });

    it('still reports genuine idleness as a timeout', async () => {
      const session = createMockSession({
        lastActivityAt: new Date(Date.now() - 40 * 60 * 1000),
        isProcessing: false,
      });
      const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

      await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

      const text = postedText(session);
      expect(text).toContain('inactivity');
      expect(text).not.toContain('stopped responding');
    });

    it('the pre-timeout warning does not call an open turn idle', async () => {
      const session = createMockSession({
        lastActivityAt: new Date(Date.now() - 26 * 60 * 1000),
        timeoutWarningPosted: false,
        isProcessing: true,
      });
      const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

      await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

      const text = postedText(session);
      expect(text).toContain('No output');
      expect(text).not.toContain('Session idle');
    });

    it('names a pending decision rather than blaming the CLI', async () => {
      const session = createMockSession({
        lastActivityAt: new Date(Date.now() - 40 * 60 * 1000),
        isProcessing: true,
      });
      // Plan approvals and questions are held in-process, so the reaper can
      // tell "waiting on you" apart from "went silent".
      (session.messageManager as unknown as { hasPendingApproval: () => boolean }).hasPendingApproval =
        () => true;
      const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

      await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

      const text = postedText(session);
      expect(text).toContain('still waiting');
      expect(text).not.toContain('stopped responding');
    });

    it('names an open permission prompt too, in the timeout and in the warning', async () => {
      for (const [idleMin, unexpected] of [[40, 'stopped responding'], [26, 'No output']] as const) {
        const session = createMockSession({
          lastActivityAt: new Date(Date.now() - idleMin * 60 * 1000),
          timeoutWarningPosted: false,
          isProcessing: true,
        });
        (session.messageManager as unknown as { hasOpenPermissionPrompt: () => boolean }).hasOpenPermissionPrompt =
          () => true;
        const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

        await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

        const text = postedText(session);
        expect(text).toContain('still waiting');
        expect(text).not.toContain(unexpected);
      }
    });

    it('the pre-timeout warning still says idle between turns', async () => {
      const session = createMockSession({
        lastActivityAt: new Date(Date.now() - 26 * 60 * 1000),
        timeoutWarningPosted: false,
        isProcessing: false,
      });
      const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

      await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

      expect(postedText(session)).toContain('Session idle');
    });
  });
});

describe('cleanupIdleSessions extended', () => {
  it('kills session that has exceeded timeout', async () => {
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 35 * 60 * 1000), // 35 min ago
      timeoutWarningPosted: true,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await cleanupIdleSessions(
      30 * 60 * 1000, // 30 min timeout
      5 * 60 * 1000,  // 5 min warning
      ctx
    );

    // Session should be killed
    expect(sessions.has('test-platform:thread-123')).toBe(false);
  });

  it('does not skip sessions with pending approval when timed out', async () => {
    // Note: The current implementation does NOT skip sessions with pending items when timing out
    // This tests the actual behavior
    const mockMsgManager = createMockMessageManager();
    (mockMsgManager.getPendingApproval as any).mockReturnValue({ postId: 'p1', toolUseId: 't1', type: 'action' });
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 35 * 60 * 1000), // 35 min ago
      timeoutWarningPosted: true,
      messageManager: mockMsgManager as any,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await cleanupIdleSessions(
      30 * 60 * 1000,
      5 * 60 * 1000,
      ctx
    );

    // Session is killed even with pending approval (current behavior)
    expect(sessions.has('test-platform:thread-123')).toBe(false);
  });

  it('does not skip sessions with pending question when timed out', async () => {
    // Note: The current implementation does NOT skip sessions with pending items when timing out
    const mockMsgManager = createMockMessageManager();
    (mockMsgManager.getPendingQuestionSet as any).mockReturnValue({ toolUseId: 't1', currentIndex: 0, currentPostId: 'p1', questions: [] });
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 35 * 60 * 1000),
      timeoutWarningPosted: true,
      messageManager: mockMsgManager as any,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await cleanupIdleSessions(
      30 * 60 * 1000,
      5 * 60 * 1000,
      ctx
    );

    // Session is killed even with pending question (current behavior)
    expect(sessions.has('test-platform:thread-123')).toBe(false);
  });

  it('does not skip sessions with pending worktree prompt when timed out', async () => {
    // Note: The current implementation does NOT skip sessions with pending items when timing out
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 35 * 60 * 1000),
      timeoutWarningPosted: true,
      pendingWorktreePrompt: true,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await cleanupIdleSessions(
      30 * 60 * 1000,
      5 * 60 * 1000,
      ctx
    );

    // Session is killed even with pending worktree prompt (current behavior)
    expect(sessions.has('test-platform:thread-123')).toBe(false);
  });

  it('handles empty sessions map', async () => {
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);

    // Should not throw
    await cleanupIdleSessions(30000, 5000, ctx);

    expect(sessions.size).toBe(0);
  });

  // Anne's review on #529: only the pure policy function was covered, so
  // removing the gate from cleanupIdleSessions left the whole suite green.
  // This pins the call site.
  it('posts no idle warning when the platform hides lifecycle notices', async () => {
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 26 * 60 * 1000), // inside the warning window
      timeoutWarningPosted: false,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);
    (ctx.ops.getPlatformOverhead as any).mockReturnValue({
      sessionHeader: 'full', stickyMessage: 'full', lifecycle: 'hidden',
    });

    await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

    expect(sessions.has('test-platform:thread-123')).toBe(true); // not killed, just warned-or-not
    expect(session.platform.createPost).not.toHaveBeenCalled();
  });

  it('posts the idle warning at full, so the gate is what silences it', async () => {
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 26 * 60 * 1000),
      timeoutWarningPosted: false,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

    expect(session.platform.createPost).toHaveBeenCalled();
  });

  // The timeout notice had the same vacuous coverage the idle warning had:
  // the policy function was tested, the call site was not, so the gate could
  // be deleted with a green suite. No lifecyclePostId here, which is what
  // sends it down the create branch rather than the (ungated) edit.
  it('posts no timeout notice when the platform hides lifecycle notices', async () => {
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 40 * 60 * 1000), // past the timeout
      timeoutWarningPosted: true,
      lifecyclePostId: undefined,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);
    (ctx.ops.getPlatformOverhead as any).mockReturnValue({
      sessionHeader: 'full', stickyMessage: 'full', lifecycle: 'hidden',
    });

    await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

    expect(session.platform.createPost).not.toHaveBeenCalled();
    // It really did time out, so the silence is the gate and not a no-op.
    expect(ctx.ops.persistSession).toHaveBeenCalled();
  });

  it('posts the timeout notice at full, so the gate is what silences it', async () => {
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 40 * 60 * 1000),
      timeoutWarningPosted: true,
      lifecyclePostId: undefined,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

    expect(session.platform.createPost).toHaveBeenCalled();
  });

  // lifecycleDelivery: reaction (#606). The idle warning lands on Claude's
  // last reply, which becomes the 🔄 anchor; the timeout then swaps the emoji
  // and must never rewrite that reply.
  it('delivers idle warning and timeout as reactions on the bot\'s last post', async () => {
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 26 * 60 * 1000),
      timeoutWarningPosted: false,
      lastMessageId: 'reply-1',
    });
    // reply-1 is Claude's reply, a post the emoji may land on.
    (session.messageManager as any).isReactionAnchor = (postId: string) => postId === 'reply-1';
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);
    (ctx.ops.getPlatformOverhead as any).mockReturnValue({
      sessionHeader: 'full', stickyMessage: 'full', lifecycle: 'full', lifecycleDelivery: 'reaction',
    });

    await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

    expect(session.platform.createPost).not.toHaveBeenCalled();
    expect(session.platform.addReaction).toHaveBeenCalledWith('reply-1', 'hourglass_flowing_sand');
    expect(session.lifecyclePostId).toBe('reply-1');
    expect(ctx.ops.registerPost).toHaveBeenCalledWith('reply-1', session);

    session.lastActivityAt = new Date(Date.now() - 40 * 60 * 1000);
    await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

    expect(session.platform.updatePost).not.toHaveBeenCalled();
    expect(session.platform.addReaction).toHaveBeenCalledWith('reply-1', 'alarm_clock');
    // Persisted with the reply as anchor: that is what a 🔄 resumes from.
    expect(session.lifecyclePostId).toBe('reply-1');
    expect(ctx.ops.persistSession).toHaveBeenCalled();
  });

  it('dedups a timeout notice onto the one already ending the thread, refreshed in place', async () => {
    const session = createMockSession({
      lastActivityAt: new Date(Date.now() - 40 * 60 * 1000),
      timeoutWarningPosted: true,
      lifecyclePostId: undefined,
      lifecycleNotice: { postId: 'timeout-1', kind: 'timed-out', reaction: false, trailing: true },
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);
    (ctx.ops.getPlatformOverhead as any).mockReturnValue({
      sessionHeader: 'full', stickyMessage: 'full', lifecycle: 'full', lifecycleDelivery: 'dedup',
    });

    await cleanupIdleSessions(30 * 60 * 1000, 5 * 60 * 1000, ctx);

    expect(session.platform.createPost).not.toHaveBeenCalled();
    expect(session.platform.updatePost).toHaveBeenCalledWith('timeout-1', expect.stringContaining('Session timed out'));
    expect(session.lifecyclePostId).toBe('timeout-1');
    expect(ctx.ops.registerPost).toHaveBeenCalledWith('timeout-1', session);
  });
});
