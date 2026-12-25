/**
 * Tests for session/manager.ts - SessionManager
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { SessionManager } from './manager.js';
import type { SessionContext } from '../operations/session-context/index.js';
import { MEMORY_DISABLED } from '../config/index.js';
import type { PlatformClient, PlatformPost } from '../platform/index.js';
import { createMockFormatter } from '../test-utils/mock-formatter.js';
import { setLogHandler } from '../utils/logger.js';
import * as path from 'path';
import * as os from 'os';

// Create mock platform client
function createMockPlatform(platformId = 'test-platform') {
  const posts: Map<string, string> = new Map();
  let postIdCounter = 1;

  const mockPlatform: any = {
    platformId,
    platformType: 'mattermost',
    displayName: 'Test Platform',
    on: mock(() => mockPlatform),
    off: mock(() => mockPlatform),
    emit: mock(() => false),
    createPost: mock(async (message: string, threadId?: string): Promise<PlatformPost> => {
      const id = `post_${postIdCounter++}`;
      posts.set(id, message);
      return {
        id,
        platformId,
        channelId: 'channel1',
        userId: 'bot',
        message,
        rootId: threadId || '',
        createAt: Date.now(),
      };
    }),
    createInteractivePost: mock(async (message: string, _reactions: string[], threadId?: string): Promise<PlatformPost> => {
      const id = `post_${postIdCounter++}`;
      posts.set(id, message);
      return {
        id,
        platformId,
        channelId: 'channel1',
        userId: 'bot',
        message,
        rootId: threadId || '',
        createAt: Date.now(),
      };
    }),
    updatePost: mock(async (postId: string, message: string): Promise<PlatformPost> => {
      posts.set(postId, message);
      return {
        id: postId,
        platformId,
        channelId: 'channel1',
        userId: 'bot',
        message,
        rootId: '',
        createAt: Date.now(),
      };
    }),
    deletePost: mock(async (_postId: string): Promise<void> => {
      // No-op
    }),
    addReaction: mock(async (_postId: string, _emoji: string): Promise<void> => {}),
    removeReaction: mock(async (_postId: string, _emoji: string): Promise<void> => {}),
    pinPost: mock(async (_postId: string): Promise<void> => {}),
    unpinPost: mock(async (_postId: string): Promise<void> => {}),
    getPinnedPosts: mock(async (): Promise<string[]> => []),
    sendTyping: mock(() => {}),
    getFormatter: () => createMockFormatter(),
    getMcpConfig: () => ({ type: 'mattermost', url: '', token: '', channelId: '', allowedUsers: [] }),
    isUserAllowed: mock((username: string) => username === 'admin' || username === 'allowed-user'),
    getBotUser: mock(async () => ({ id: 'bot-id', username: 'bot', displayName: 'Bot' })),
    disconnect: mock(() => {}),
    posts,
  };

  return mockPlatform as unknown as PlatformClient & { posts: Map<string, string> };
}

describe('SessionManager', () => {
  let manager: SessionManager;
  let platform: ReturnType<typeof createMockPlatform>;
  const testSessionsPath = path.join(os.tmpdir(), `test-sessions-${Date.now()}.json`);

  beforeEach(() => {
    platform = createMockPlatform();
    manager = new SessionManager('/test/dir', true, false, 'prompt', testSessionsPath);
    manager.addPlatform('test-platform', platform as unknown as PlatformClient);
  });

  describe('thread_post (lifecycleDelivery trailing)', () => {
    function threadPostHandler(): (postId: string, threadId: string) => void {
      const call = (platform.on as ReturnType<typeof mock>).mock.calls.find((c: unknown[]) => c[0] === 'thread_post');
      if (!call) throw new Error('thread_post listener not registered');
      return call[1] as (postId: string, threadId: string) => void;
    }

    function sessionWithNotice() {
      const session = {
        threadId: 'test-thread',
        sessionId: 'test-platform:test-thread',
        lifecycleNotice: { postId: 'notice-1', kind: 'idle-warning', reaction: false, trailing: true },
      };
      (manager.registry as any).sessions.set('test-platform:test-thread', session);
      return session;
    }

    // A permission prompt from the MCP child, a !help reply, another user:
    // none of them pass updateLastMessage, all of them arrive here.
    test('any other post in the thread ends the notice\'s trailing', () => {
      const session = sessionWithNotice();
      threadPostHandler()('mcp-permission-prompt', 'test-thread');
      expect(session.lifecycleNotice.trailing).toBe(false);
    });

    test('the notice\'s own post echoing back keeps it trailing', () => {
      const session = sessionWithNotice();
      threadPostHandler()('notice-1', 'test-thread');
      expect(session.lifecycleNotice.trailing).toBe(true);
    });

    test('a post in another thread leaves it alone', () => {
      const session = sessionWithNotice();
      threadPostHandler()('other-post', 'other-thread');
      expect(session.lifecycleNotice.trailing).toBe(true);
    });
  });

  describe('constructor', () => {
    test('creates instance with default options', () => {
      const m = new SessionManager('/test');
      expect(m).toBeDefined();
    });

    test('creates instance with all options', () => {
      const m = new SessionManager('/test', false, true, 'require', '/tmp/sessions.json');
      expect(m).toBeDefined();
    });

    test('respondOnlyWhenMentioned defaults to false in the session config (#402)', () => {
      const m = new SessionManager('/test');
      expect(m.getContext().config.respondOnlyWhenMentioned).toBe(false);
    });

    test('respondOnlyWhenMentioned=true flows into the session config (#402)', () => {
      // Positional: workingDir, permMode, chrome, worktreeMode, sessionsPath,
      // threadLogsEnabled, retentionDays, limits, claudeAccounts, respondOnlyWhenMentioned.
      const m = new SessionManager(
        '/test', 'default', false, 'prompt', undefined,
        true, 30, undefined, undefined, true,
      );
      expect(m.getContext().config.respondOnlyWhenMentioned).toBe(true);
    });

    test('userAttribution defaults to true in the session config', () => {
      const m = new SessionManager('/test');
      expect(m.getContext().config.userAttribution).toBe(true);
    });

    test('userAttribution=true flows into the session config', () => {
      // Positional: workingDir, permMode, chrome, worktreeMode, sessionsPath,
      // threadLogsEnabled, retentionDays, limits, claudeAccounts,
      // respondOnlyWhenMentioned, userAttribution.
      const m = new SessionManager(
        '/test', 'default', false, 'prompt', undefined,
        true, 30, undefined, undefined, false, true,
      );
      expect(m.getContext().config.userAttribution).toBe(true);
    });
  });

  describe('addPlatform / removePlatform', () => {
    test('keeps a removed platform on its own settings, not on the more permissive defaults', () => {
      const removed = createMockPlatform('removed');
      manager.addPlatform('removed', removed as unknown as PlatformClient, { memory: MEMORY_DISABLED, watchesEnabled: false });
      manager.removePlatform('removed');
      const { ops } = (manager as unknown as { getContext(): SessionContext }).getContext();
      expect(ops.getPlatformMemoryConfig('removed').enabled).toBe(false);
      expect(ops.isWatchesEnabled('removed')).toBe(false);
    });

    test('adds platform and registers event handlers', () => {
      const newPlatform = createMockPlatform('new-platform');
      manager.addPlatform('new-platform', newPlatform as unknown as PlatformClient);
      expect(newPlatform.on).toHaveBeenCalled();
    });

    test('removes platform', () => {
      manager.removePlatform('test-platform');
      // No error should be thrown
    });
  });

  describe('isSessionActive', () => {
    test('returns false when no sessions', () => {
      expect(manager.isSessionActive()).toBe(false);
    });
  });

  describe('isInSessionThread', () => {
    test('returns false for unknown thread', () => {
      expect(manager.isInSessionThread('unknown-thread')).toBe(false);
    });
  });

  describe('hasPausedSession', () => {
    test('returns false for unknown thread', () => {
      expect(manager.hasPausedSession('unknown-thread')).toBe(false);
    });
  });

  describe('getPersistedSession', () => {
    test('returns undefined for unknown thread', () => {
      expect(manager.getPersistedSession('unknown-thread')).toBeUndefined();
    });
  });

  describe('getActiveThreadIds', () => {
    test('returns empty array when no sessions', () => {
      expect(manager.getActiveThreadIds()).toEqual([]);
    });
  });

  describe('getSessionStartPostId', () => {
    test('returns undefined for unknown thread', () => {
      expect(manager.getSessionStartPostId('unknown-thread', 'test-platform')).toBeUndefined();
    });
  });

  describe('isUserAllowedInSession', () => {
    test('returns false for unknown thread with unknown user', () => {
      expect(manager.isUserAllowedInSession('unknown-thread', 'random-user', 'test-platform')).toBe(false);
    });
  });

  describe('hasPendingWorktreePrompt', () => {
    test('returns false for unknown thread', () => {
      expect(manager.hasPendingWorktreePrompt('unknown-thread')).toBe(false);
    });
  });

  describe('hasPendingContextPrompt', () => {
    test('returns false for unknown thread', () => {
      expect(manager.hasPendingContextPrompt('unknown-thread')).toBe(false);
    });
  });

  describe('isSessionInteractive', () => {
    test('returns false when skipPermissions is true', () => {
      // Manager was created with skipPermissions = true
      expect(manager.isSessionInteractive('unknown-thread')).toBe(false);
    });

    test('returns true when skipPermissions is false', () => {
      const m = new SessionManager('/test', false);
      expect(m.isSessionInteractive('any-thread')).toBe(true);
    });
  });

  describe('setSkipPermissions', () => {
    test('changes skipPermissions value', () => {
      manager.setSkipPermissions(false);
      // After setting to false, isSessionInteractive should return true
      expect(manager.isSessionInteractive('unknown-thread')).toBe(true);
    });
  });

  describe('setChromeEnabled', () => {
    test('changes chromeEnabled value', () => {
      manager.setChromeEnabled(true);
      // No direct getter, but should not throw
    });
  });

  describe('setShuttingDown', () => {
    test('sets shutting down flag', () => {
      manager.setShuttingDown();
      // No direct getter, but should not throw
    });
  });

  describe('session events', () => {
    test('emits session:add event', () => {
      const listener = mock(() => {});
      manager.on('session:add', listener);
      // Can't easily test without starting a session
    });

    test('emits session:update event', () => {
      const listener = mock(() => {});
      manager.on('session:update', listener);
      // Can't easily test without starting a session
    });

    test('emits session:remove event', () => {
      const listener = mock(() => {});
      manager.on('session:remove', listener);
      // Can't easily test without starting a session
    });
  });

  describe('killSession', () => {
    test('does nothing for unknown thread', async () => {
      await manager.killSession('unknown-thread');
      // Should not throw
    });
  });

  describe('killAllSessions', () => {
    test('does nothing when no sessions', () => {
      manager.killAllSessions();
      // Should not throw
    });
  });

  describe('cancelSession', () => {
    test('does nothing for unknown thread', async () => {
      await manager.cancelSession('unknown-thread', 'user');
      // Should not throw
    });
  });

  describe('interruptSession', () => {
    test('does nothing for unknown thread', async () => {
      await manager.interruptSession('unknown-thread', 'user');
      // Should not throw
    });
  });

  describe('changeDirectory', () => {
    test('does nothing for unknown thread', async () => {
      await manager.changeDirectory('unknown-thread', '/new/path', 'user');
      // Should not throw
    });
  });

  describe('inviteUser', () => {
    test('does nothing for unknown thread', async () => {
      await manager.inviteUser('unknown-thread', 'newuser', 'inviter');
      // Should not throw
    });
  });

  describe('kickUser', () => {
    test('does nothing for unknown thread', async () => {
      await manager.kickUser('unknown-thread', 'kickeduser', 'kicker');
      // Should not throw
    });
  });

  describe('enableInteractivePermissions', () => {
    test('does nothing for unknown thread', async () => {
      await manager.enableInteractivePermissions('unknown-thread', 'user');
      // Should not throw
    });
  });

  describe('requestMessageApproval', () => {
    test('does nothing for unknown thread', async () => {
      await manager.requestMessageApproval('unknown-thread', 'user', 'message');
      // Should not throw
    });
  });

  describe('sendFollowUp', () => {
    test('does nothing for unknown thread', async () => {
      await manager.sendFollowUp('unknown-thread', 'message');
      // Should not throw
    });
  });

  describe('resumePausedSession', () => {
    test('handles unknown thread gracefully', async () => {
      // This will try to find a persisted session which doesn't exist
      await manager.resumePausedSession('unknown-thread', 'message', undefined, 'someuser', 'test-platform');
      // Should not throw - method handles missing session internally
    });
  });

  describe('worktree commands', () => {
    test('handleWorktreeBranchResponse does nothing for unknown thread', async () => {
      const result = await manager.handleWorktreeBranchResponse('unknown-thread', 'branch', 'user', 'post1');
      expect(result).toBe(false);
    });

    test('handleWorktreeSkip does nothing for unknown thread', async () => {
      await manager.handleWorktreeSkip('unknown-thread', 'user');
      // Should not throw
    });

    test('createAndSwitchToWorktree does nothing for unknown thread', async () => {
      await manager.createAndSwitchToWorktree('unknown-thread', 'branch', 'user');
      // Should not throw
    });

    test('switchToWorktree does nothing for unknown thread', async () => {
      await manager.switchToWorktree('unknown-thread', 'branch', 'user');
      // Should not throw
    });

    test('listWorktreesCommand does nothing for unknown thread', async () => {
      await manager.listWorktreesCommand('unknown-thread', 'user');
      // Should not throw
    });

    test('removeWorktreeCommand does nothing for unknown thread', async () => {
      await manager.removeWorktreeCommand('unknown-thread', 'branch', 'user');
      // Should not throw
    });

    test('disableWorktreePrompt does nothing for unknown thread', async () => {
      await manager.disableWorktreePrompt('unknown-thread', 'user');
      // Should not throw
    });
  });

  describe('postShutdownMessages', () => {
    test('does nothing when no sessions', async () => {
      await manager.postShutdownMessages();
      // Should not throw
    });

    // A deploy is the single noisiest event for an assistant-style bot: one
    // post plus one push notification in every open thread, at a moment
    // nobody asked for anything. `hidden` has to cover it, or the setting
    // does not deliver what its doc row promises.
    test('creates no shutdown post when the platform hides lifecycle notices', async () => {
      const quiet = new SessionManager('/test/dir', true, false, 'prompt', testSessionsPath);
      quiet.addPlatform('test-platform', platform as unknown as PlatformClient, {
        overhead: { sessionHeader: 'full', stickyMessage: 'full', lifecycle: 'hidden' },
      });
      injectSession(quiet, platform as unknown as PlatformClient, 'thread-quiet');

      await quiet.postShutdownMessages();

      const created = (platform.createPost as any).mock.calls.map((c: unknown[]) => String(c[0]));
      expect(created.some((t: string) => t.includes('Bot shutting down'))).toBe(false);
    });

    test('creates the shutdown post at full, so the gate is what silences it', async () => {
      injectSession(manager, platform as unknown as PlatformClient, 'thread-loud');

      await manager.postShutdownMessages();

      const created = (platform.createPost as any).mock.calls.map((c: unknown[]) => String(c[0]));
      expect(created.some((t: string) => t.includes('Bot shutting down'))).toBe(true);
    });

    // The edit is deliberately ungated: the post already exists, so replacing
    // it adds nothing, and leaving a stale "session idle" up across a restart
    // would be worse than the edit.
    test('still edits an existing lifecycle post at hidden', async () => {
      const quiet = new SessionManager('/test/dir', true, false, 'prompt', testSessionsPath);
      quiet.addPlatform('test-platform', platform as unknown as PlatformClient, {
        overhead: { sessionHeader: 'full', stickyMessage: 'full', lifecycle: 'hidden' },
      });
      const session = injectSession(quiet, platform as unknown as PlatformClient, 'thread-edit');
      session.lifecyclePostId = 'existing-post';

      await quiet.postShutdownMessages();

      const edited = (platform.updatePost as any).mock.calls.map((c: unknown[]) => String(c[1]));
      expect(edited.some((t: string) => t.includes('Bot shutting down'))).toBe(true);
    });

    // lifecycleDelivery (#606). A restart is the one event that hits every
    // open thread of every bot at once.
    describe('lifecycleDelivery', () => {
      function managerWith(overhead: Record<string, string>): SessionManager {
        const m = new SessionManager('/test/dir', true, false, 'prompt', testSessionsPath);
        m.addPlatform('test-platform', platform as unknown as PlatformClient, { overhead: overhead as any });
        return m;
      }
      const created = () => (platform.createPost as any).mock.calls.map((c: unknown[]) => String(c[0]));
      // Persistable, unlike a bare injected session: the 🔄 lookup reads the
      // anchor back from sessions.json.
      function inject(m: SessionManager, threadId: string, overrides: Record<string, unknown>) {
        const session = injectSession(m, platform as unknown as PlatformClient, threadId, overrides);
        session.messageManager.serialize = () => ({});
        return session;
      }

      // The anchor must still be a resume door: a 🔄 on it reaches the resume
      // decision. Filling every slot stops the resume just short of spawning
      // Claude, and the "Too busy" reply in the thread proves the router got
      // there through that post.
      async function reactResume(m: SessionManager, threadId: string, postId: string): Promise<string[]> {
        (m.registry as any).sessions.delete(`test-platform:${threadId}`);
        for (let i = 0; i < 5; i++) injectSession(m, platform as unknown as PlatformClient, `busy-${i}`);
        (platform.createPost as any).mockClear();
        await (m as any).handleReaction('test-platform', postId, 'arrows_counterclockwise', 'alice', 'added');
        return (platform.createPost as any).mock.calls
          .filter((c: unknown[]) => c[1] === threadId)
          .map((c: unknown[]) => String(c[0]));
      }

      test('reaction: reacts to the bot\'s last post instead of posting, and 🔄 on it resumes', async () => {
        const m = managerWith({ lifecycleDelivery: 'reaction' });
        const session = inject(m, 'thread-react', { lastMessageId: 'reply-1' });
        // reply-1 is Claude's reply, a post the emoji may land on.
        session.messageManager.isReactionAnchor = (postId: string) => postId === 'reply-1';

        await m.postShutdownMessages();

        expect(created().some((t: string) => t.includes('Bot shutting down'))).toBe(false);
        expect(platform.addReaction).toHaveBeenCalledWith('reply-1', 'electric_plug');
        expect(session.lifecyclePostId).toBe('reply-1');
        expect(await reactResume(m, 'thread-react', 'reply-1')).toEqual([expect.stringContaining('Too busy')]);
      });

      test('dedup: reuses the resume notice a restart left instead of posting, and 🔄 on it resumes', async () => {
        const m = managerWith({ lifecycleDelivery: 'dedup' });
        const session = inject(m, 'thread-dedup', {
          lifecycleNotice: { postId: 'resumed-1', kind: 'resumed', reaction: false, trailing: true },
        });

        await m.postShutdownMessages();

        expect(created().some((t: string) => t.includes('Bot shutting down'))).toBe(false);
        expect(platform.updatePost).toHaveBeenCalledWith('resumed-1', expect.stringContaining('Bot shutting down'));
        expect(session.lifecyclePostId).toBe('resumed-1');
        expect(await reactResume(m, 'thread-dedup', 'resumed-1')).toEqual([expect.stringContaining('Too busy')]);
      });

      test('dedup: posts when the bot\'s last post is not a notice', async () => {
        const m = managerWith({ lifecycleDelivery: 'dedup' });
        inject(m, 'thread-dedup-first', { lastMessageId: 'reply-1' });

        await m.postShutdownMessages();

        expect(created().some((t: string) => t.includes('Bot shutting down'))).toBe(true);
      });

      test('hidden still wins: no post and no reaction', async () => {
        const m = managerWith({ lifecycle: 'hidden', lifecycleDelivery: 'reaction' });
        const session = inject(m, 'thread-hidden', { lastMessageId: 'reply-1' });

        await m.postShutdownMessages();

        expect(created().some((t: string) => t.includes('Bot shutting down'))).toBe(false);
        expect(platform.addReaction).not.toHaveBeenCalled();
        expect(session.lifecyclePostId).toBeUndefined();
      });

      test('an existing notice post is still edited in place', async () => {
        const m = managerWith({ lifecycleDelivery: 'reaction' });
        inject(m, 'thread-edit-react', {
          lastMessageId: 'reply-1',
          lifecyclePostId: 'notice-1',
        });

        await m.postShutdownMessages();

        expect(platform.updatePost).toHaveBeenCalledWith('notice-1', expect.stringContaining('Bot shutting down'));
        expect(platform.addReaction).not.toHaveBeenCalled();
      });
    });
  });

  describe('shutdown', () => {
    test('shuts down gracefully with no sessions', async () => {
      await manager.shutdown('Shutting down');
      // Should not throw
    });
  });

  describe('offerContextPrompt', () => {
    test('returns false for unknown thread', async () => {
      // Can't easily test without a session, but the method requires a session object
    });
  });

  describe('pauseSessionsForPlatform', () => {
    test('does nothing when no sessions for platform', async () => {
      await manager.pauseSessionsForPlatform('test-platform');
      // Should not throw
    });

    test('creates no pause post when the platform hides lifecycle notices', async () => {
      const quiet = new SessionManager('/test/dir', true, false, 'prompt', testSessionsPath);
      quiet.addPlatform('test-platform', platform as unknown as PlatformClient, {
        overhead: { sessionHeader: 'full', stickyMessage: 'full', lifecycle: 'hidden' },
      });
      injectSession(quiet, platform as unknown as PlatformClient, 'thread-pause-quiet');

      await quiet.pauseSessionsForPlatform('test-platform');

      const created = (platform.createPost as any).mock.calls.map((c: unknown[]) => String(c[0]));
      expect(created.some((t: string) => t.includes('Platform disabled'))).toBe(false);
    });

    test('creates the pause post at full, so the gate is what silences it', async () => {
      injectSession(manager, platform as unknown as PlatformClient, 'thread-pause-loud');

      await manager.pauseSessionsForPlatform('test-platform');

      const created = (platform.createPost as any).mock.calls.map((c: unknown[]) => String(c[0]));
      expect(created.some((t: string) => t.includes('Platform disabled'))).toBe(true);
    });
  });

  describe('resumePausedSessionsForPlatform', () => {
    test('does nothing when no paused sessions for platform', async () => {
      await manager.resumePausedSessionsForPlatform('test-platform');
      // Should not throw
    });
  });

  describe('addSideConversation', () => {
    test('does nothing for unknown thread', () => {
      // Should not throw
      manager.addSideConversation('unknown-thread', {
        fromUser: 'alice',
        mentionedUser: 'bob',
        message: 'test message',
        timestamp: new Date(),
        postId: 'post1',
      });
    });

    test('tracks side conversation for known thread', () => {
      // Create a mock session in the registry
      const mockSession = {
        threadId: 'test-thread',
        sessionId: 'test-platform:test-thread',
        pendingSideConversations: undefined as any,
      };
      // Access registry directly (it's public)
      (manager.registry as any).sessions.set('test-platform:test-thread', mockSession);

      manager.addSideConversation('test-thread', {
        fromUser: 'alice',
        mentionedUser: 'bob',
        message: 'test message',
        timestamp: new Date(),
        postId: 'post1',
      });

      expect(mockSession.pendingSideConversations).toBeDefined();
      expect(mockSession.pendingSideConversations.length).toBe(1);
      expect(mockSession.pendingSideConversations[0].fromUser).toBe('alice');
    });

    test('enforces max count limit', () => {
      const mockSession = {
        threadId: 'test-thread',
        sessionId: 'test-platform:test-thread',
        pendingSideConversations: [] as any[],
      };
      (manager.registry as any).sessions.set('test-platform:test-thread', mockSession);

      // Add 7 conversations (more than the 5 limit)
      for (let i = 0; i < 7; i++) {
        manager.addSideConversation('test-thread', {
          fromUser: `user${i}`,
          mentionedUser: 'bob',
          message: `message ${i}`,
          timestamp: new Date(),
          postId: `post${i}`,
        });
      }

      // Should only keep the last 5
      expect(mockSession.pendingSideConversations.length).toBe(5);
      expect(mockSession.pendingSideConversations[0].fromUser).toBe('user2');
      expect(mockSession.pendingSideConversations[4].fromUser).toBe('user6');
    });

    test('enforces max character limit', () => {
      const mockSession = {
        threadId: 'test-thread',
        sessionId: 'test-platform:test-thread',
        pendingSideConversations: [] as any[],
      };
      (manager.registry as any).sessions.set('test-platform:test-thread', mockSession);

      // Add conversations with 500 chars each (exceeds 2000 total after 5 messages)
      for (let i = 0; i < 5; i++) {
        manager.addSideConversation('test-thread', {
          fromUser: `user${i}`,
          mentionedUser: 'bob',
          message: 'A'.repeat(500),
          timestamp: new Date(),
          postId: `post${i}`,
        });
      }

      // Should only keep messages that fit in 2000 chars (4 messages = 2000 chars exactly)
      expect(mockSession.pendingSideConversations.length).toBe(4);
    });

    test('enforces max age limit', () => {
      const mockSession = {
        threadId: 'test-thread',
        sessionId: 'test-platform:test-thread',
        pendingSideConversations: [] as any[],
      };
      (manager.registry as any).sessions.set('test-platform:test-thread', mockSession);

      // Add an old conversation (31 minutes ago)
      const oldTimestamp = new Date(Date.now() - 31 * 60 * 1000);
      manager.addSideConversation('test-thread', {
        fromUser: 'olduser',
        mentionedUser: 'bob',
        message: 'old message',
        timestamp: oldTimestamp,
        postId: 'old-post',
      });

      // Add a recent conversation
      manager.addSideConversation('test-thread', {
        fromUser: 'newuser',
        mentionedUser: 'bob',
        message: 'new message',
        timestamp: new Date(),
        postId: 'new-post',
      });

      // Should only have the recent message (old one filtered by age)
      expect(mockSession.pendingSideConversations.length).toBe(1);
      expect(mockSession.pendingSideConversations[0].fromUser).toBe('newuser');
    });
  });

  // ==========================================================================
  // PR 1 safety net — targeted tests that exercise injected-session paths
  // ==========================================================================

  /** Inject a realistic-ish session directly into the registry. */
  function injectSession(
    mgr: SessionManager,
    platform: PlatformClient,
    threadId: string,
    overrides: Record<string, unknown> = {},
    platformId = 'test-platform'
  ) {
    const sessionId = `${platformId}:${threadId}`;
    const session: any = {
      platformId,
      threadId,
      sessionId,
      claudeSessionId: `claude-${threadId}`,
      startedBy: 'alice',
      startedByDisplayName: 'Alice',
      startedAt: new Date(),
      lastActivityAt: new Date(),
      sessionNumber: 1,
      workingDir: '/test/dir',
      platform,
      claude: {
        isRunning: mock(() => true),
        kill: mock(() => Promise.resolve()),
        isPermanentFailure: mock(() => false),
        getPermanentFailureReason: mock(() => null),
      },
      planApproved: false,
      sessionAllowedUsers: new Set(['alice']),
      forceInteractivePermissions: false,
    respondOnlyWhenMentioned: false,
      userAttribution: false,
      sessionStartPostId: null,
      timers: { timeoutTimer: null, warningTimer: null, cleanupTimer: null },
      lifecycle: { state: 'active', resumeFailCount: 0, hasClaudeResponded: true },
      timeoutWarningPosted: false,
      messageCount: 0,
      messageManager: {
        getPendingContextPrompt: mock(() => null),
        getTaskListState: mock(() => ({ postId: null, content: null, isCompleted: false, isMinimized: false })),
        dispose: mock(() => {}),
        cancelWaitingMarkers: mock(() => {}),
      },
      ...overrides,
    };
    (mgr.registry as any).sessions.set(sessionId, session);
    return session;
  }

  describe('isSessionActive with injected session', () => {
    test('returns true when at least one session is registered', () => {
      injectSession(manager, platform as unknown as PlatformClient, 'thread-X');
      expect(manager.isSessionActive()).toBe(true);
    });
  });

  describe('isInSessionThread', () => {
    test('returns true for a registered thread', () => {
      injectSession(manager, platform as unknown as PlatformClient, 'thread-X');
      expect(manager.isInSessionThread('thread-X')).toBe(true);
    });
  });

  describe('getActiveThreadIds', () => {
    test('returns registered thread ids', () => {
      injectSession(manager, platform as unknown as PlatformClient, 'A');
      injectSession(manager, platform as unknown as PlatformClient, 'B');
      expect(manager.getActiveThreadIds().sort()).toEqual(['A', 'B']);
    });
  });

  describe('isUserAllowedInSession', () => {
    test('returns true for session owner', () => {
      injectSession(manager, platform as unknown as PlatformClient, 'thread-X', {
        sessionAllowedUsers: new Set(['alice']),
      });
      expect(manager.isUserAllowedInSession('thread-X', 'alice', 'test-platform')).toBe(true);
    });

    test('returns true for globally-allowed user', () => {
      injectSession(manager, platform as unknown as PlatformClient, 'thread-X', {
        sessionAllowedUsers: new Set(['alice']),
      });
      expect(manager.isUserAllowedInSession('thread-X', 'admin', 'test-platform')).toBe(true);
    });

    test('returns false for random user not invited', () => {
      injectSession(manager, platform as unknown as PlatformClient, 'thread-X', {
        sessionAllowedUsers: new Set(['alice']),
      });
      expect(manager.isUserAllowedInSession('thread-X', 'mallory', 'test-platform')).toBe(false);
    });

    test('scopes the active-session check to the platform (cross-platform thread-id collision)', () => {
      // SECURITY: two platforms host an active session on the same thread id,
      // each with its own allowlist. The active-session authorization must be
      // scoped to the message's platform — a user allowed on platform A's
      // session must NOT be authorized when the query is scoped to platform B.
      injectSession(manager, platform as unknown as PlatformClient, 'shared', {
        sessionAllowedUsers: new Set(['alice']),
      }); // default platformId 'test-platform'
      injectSession(manager, platform as unknown as PlatformClient, 'shared', {
        sessionAllowedUsers: new Set(['bob']),
      }, 'other-platform');

      // Each user is authorized only on their own platform's session.
      expect(manager.isUserAllowedInSession('shared', 'alice', 'test-platform')).toBe(true);
      expect(manager.isUserAllowedInSession('shared', 'bob', 'other-platform')).toBe(true);
      // The boundary: alice (allowed on test-platform) is NOT authorized when
      // the query is scoped to other-platform. Without the scoping, the unscoped
      // first-match lookup would wrongly authorize her here.
      expect(manager.isUserAllowedInSession('shared', 'alice', 'other-platform')).toBe(false);
      expect(manager.isUserAllowedInSession('shared', 'bob', 'test-platform')).toBe(false);
    });
  });

  describe('killSession (injected)', () => {
    test('kills an active session and drops it from registry', async () => {
      const session = injectSession(manager, platform as unknown as PlatformClient, 'thread-X');
      await manager.killSession('thread-X');
      expect(session.claude.kill).toHaveBeenCalled();
      expect((manager.registry as any).sessions.has('test-platform:thread-X')).toBe(false);
    });
  });

  describe('handleReaction (injected) — security gate', () => {
    test('ignores reactions from unauthorized users', async () => {
      const session = injectSession(manager, platform as unknown as PlatformClient, 'thread-X', {
        sessionStartPostId: 'start-post',
        sessionAllowedUsers: new Set(['alice']),
      });
      // Register the post so getSessionByPost finds it.
      (manager as any).registry.postIndex = (manager as any).registry.postIndex || new Map();
      (manager as any).registry.registerPost?.('start-post', 'thread-X', session.sessionId);
      // The test platform mock's isUserAllowed accepts 'admin'/'allowed-user'.
      // 'mallory' is NOT allowed anywhere.
      await (manager as any).handleReaction('test-platform', 'start-post', 'x', 'mallory', 'added');
      // killSession should not have been called (cancel would trigger it).
      expect(session.claude.kill).not.toHaveBeenCalled();
    });

    test('logs an audit entry when rejecting an unauthorized reaction', async () => {
      const session = injectSession(manager, platform as unknown as PlatformClient, 'thread-X', {
        sessionStartPostId: 'start-post',
        sessionAllowedUsers: new Set(['alice']),
      });
      (manager as any).registry.postIndex = (manager as any).registry.postIndex || new Map();
      (manager as any).registry.registerPost?.('start-post', 'thread-X', session.sessionId);

      // Logger emits through globalLogHandler when one is set (the UI layer
      // installs one at startup). In tests we install our own capture.
      const captured: Array<{ level: string; msg: string }> = [];
      setLogHandler((level, _component, msg) => {
        captured.push({ level, msg });
      });
      try {
        await (manager as any).handleReaction('test-platform', 'start-post', 'x', 'mallory', 'added');
      } finally {
        setLogHandler(null);
      }

      const audit = captured.find(entry => entry.msg.includes('reaction.rejected'));
      expect(audit).toBeDefined();
      expect(audit?.level).toBe('info');
      expect(audit?.msg).toContain('mallory');
    });
  });

  describe('handlePostDeleted', () => {
    test('is a no-op for unknown posts', () => {
      // Smoke test — any explicit post-delete cleanup hooks should tolerate unknown posts.
      // We simply confirm the method (if present) doesn't throw.
      if (typeof (manager as any).handlePostDeleted === 'function') {
        expect(() => (manager as any).handlePostDeleted('test-platform', 'unknown-post')).not.toThrow();
      }
    });
  });

  describe('setSkipPermissions + isSessionInteractive (injected session)', () => {
    test('forceInteractivePermissions overrides a skipPermissions=true manager', () => {
      // Fresh manager created with skipPermissions=true in outer beforeEach.
      injectSession(manager, platform as unknown as PlatformClient, 'thread-F', {
        forceInteractivePermissions: true,
      });
      expect(manager.isSessionInteractive('thread-F')).toBe(true);
    });
  });

  // ==========================================================================
  // persistSession byte-level snapshot — guarantees PR 3's refactor of
  // persistSession (use MessageManager.serialize() instead of the two per-
  // getter reaches) doesn't change the on-disk shape of `sessions.json`.
  //
  // CLAUDE.md's backward-compat rule is strict: field set must remain
  // identical to what existing users have on disk. If a PR changes the
  // byte-level shape, this test fails before the persisted state does.
  // ==========================================================================
  describe('persistSession snapshot (backward compat)', () => {
    test('persists a fully-populated session with the expected field set', () => {
      const savedCalls: Array<{ sessionId: string; data: unknown }> = [];
      // Intercept sessionStore.save to capture the written payload without
      // actually writing to disk.
      (manager as any).sessionStore.save = (sessionId: string, data: unknown) => {
        savedCalls.push({ sessionId, data });
      };

      const session = injectSession(manager, platform as unknown as PlatformClient, 'thread-snap', {
        claudeSessionId: 'claude-uuid-1',
        startedByDisplayName: 'Alice',
        sessionAllowedUsers: new Set(['alice', 'bob']),
        forceInteractivePermissions: true,
        userAttribution: true,
        planApproved: true,
        sessionStartPostId: 'start-1',
        messageCount: 3,
        sessionTitle: 'Test session',
        sessionDescription: 'A description',
        sessionTags: ['bug-fix'],
        pullRequestUrl: 'https://github.com/x/y/pull/1',
        lifecyclePostId: 'lifecycle-1',
        firstPrompt: 'Hello',
        queuedByUsername: 'alice',
      });

      session.messageManager = {
        serialize: () => ({
          taskList: { postId: 'tasks-1', content: '- [ ] a', isMinimized: false, isCompleted: false },
          taskTracker: [
            { taskId: '7', subject: 'Migrate schema', status: 'in_progress' },
          ],
          contextPrompt: {
            postId: 'ctx-1',
            queuedPrompt: 'followup',
            queuedFiles: undefined,
            threadMessageCount: 5,
            createdAt: 1_700_000_000_000,
            availableOptions: [],
          },
        }),
        // Keep legacy getters working as fallback if something probes them.
        getTaskListState: () => ({ postId: 'tasks-1', content: '- [ ] a', isMinimized: false, isCompleted: false }),
        getPendingContextPrompt: () => ({
          postId: 'ctx-1',
          queuedPrompt: 'followup',
          queuedFiles: undefined,
          threadMessageCount: 5,
          createdAt: 1_700_000_000_000,
          availableOptions: [],
        }),
      } as any;

      (manager as any).persistSession(session);

      expect(savedCalls).toHaveLength(1);
      const written = savedCalls[0].data as Record<string, unknown>;

      // Field set must match the pre-PR-3 shape exactly. Extra or missing
      // keys would signal schema drift.
      const expectedKeys = new Set([
        'platformId', 'threadId', 'claudeSessionId', 'startedBy', 'startedByDisplayName',
        'startedAt', 'lastActivityAt', 'sessionNumber', 'workingDir', 'planApproved',
        'sessionAllowedUsers', 'forceInteractivePermissions', 'respondOnlyWhenMentioned', 'userAttribution',
        'sessionStartPostId',
        'tasksPostId', 'lastTasksContent', 'tasksCompleted', 'tasksMinimized',
        'worktreeInfo', 'isWorktreeOwner', 'pendingWorktreePrompt', 'worktreePromptDisabled',
        'queuedPrompt', 'queuedByUsername', 'queuedFiles', 'firstPrompt', 'pendingContextPrompt',
        'needsContextPromptOnNextMessage', 'lifecyclePostId', 'lifecycleNotice', 'isPaused', 'sessionTitle',
        'sessionDescription', 'sessionTags', 'pullRequestUrl', 'messageCount',
        'resumeFailCount', 'claudeAccountId', 'sessionHeaderMode', 'taskTrackerState',
        'unattended', 'routineResume', 'openTurnAt', 'budget',
      ]);
      expect(new Set(Object.keys(written))).toEqual(expectedKeys);

      // Spot-check a few critical fields — the ones sourced from
      // `MessageManager.serialize()` rather than `session.*`.
      expect(written.tasksPostId).toBe('tasks-1');
      expect(written.taskTrackerState).toEqual([
        { taskId: '7', subject: 'Migrate schema', status: 'in_progress' },
      ]);
      expect(written.lastTasksContent).toBe('- [ ] a');
      expect(written.tasksCompleted).toBe(false);
      expect(written.tasksMinimized).toBe(false);
      const ctxPrompt = written.pendingContextPrompt as Record<string, unknown>;
      expect(ctxPrompt.postId).toBe('ctx-1');
      expect(ctxPrompt.queuedPrompt).toBe('followup');
      expect(written.forceInteractivePermissions).toBe(true);
      expect(written.userAttribution).toBe(true);
      expect(written.sessionTitle).toBe('Test session');
      expect(written.queuedByUsername).toBe('alice');
    });

    test('persists a minimal session (no task list, no context prompt)', () => {
      const savedCalls: Array<{ sessionId: string; data: unknown }> = [];
      (manager as any).sessionStore.save = (sessionId: string, data: unknown) => {
        savedCalls.push({ sessionId, data });
      };

      const session = injectSession(manager, platform as unknown as PlatformClient, 'thread-min');
      session.messageManager = {
        serialize: () => ({
          taskList: { postId: null, content: null, isMinimized: false, isCompleted: false },
          contextPrompt: null,
        }),
        getTaskListState: () => ({ postId: null, content: null, isMinimized: false, isCompleted: false }),
        getPendingContextPrompt: () => null,
      } as any;

      (manager as any).persistSession(session);
      const written = savedCalls[0].data as Record<string, unknown>;

      // Null task-list fields: critical that we write `null`, not `undefined`.
      // Persistence readers expect these to always be present.
      expect(written.tasksPostId).toBeNull();
      expect(written.lastTasksContent).toBeNull();
      expect(written.tasksCompleted).toBe(false);
      expect(written.tasksMinimized).toBe(false);
      expect(written.pendingContextPrompt).toBeUndefined();
    });

    test('caps oversized free-text fields so sessions.json cannot be inflated', () => {
      const savedCalls: Array<{ sessionId: string; data: unknown }> = [];
      (manager as any).sessionStore.save = (sessionId: string, data: unknown) => {
        savedCalls.push({ sessionId, data });
      };

      const huge = 'x'.repeat(500_000);
      const session = injectSession(manager, platform as unknown as PlatformClient, 'thread-huge', {
        firstPrompt: huge,
        queuedPrompt: huge,
      });
      session.messageManager = {
        serialize: () => ({
          taskList: { postId: 't', content: huge, isMinimized: false, isCompleted: false },
          contextPrompt: null,
        }),
        getTaskListState: () => ({ postId: 't', content: huge, isMinimized: false, isCompleted: false }),
        getPendingContextPrompt: () => null,
      } as any;

      (manager as any).persistSession(session);
      const written = savedCalls[0].data as Record<string, string>;

      // Each capped field is bounded (100k + short marker), not the raw 500k.
      for (const field of ['firstPrompt', 'queuedPrompt', 'lastTasksContent']) {
        expect(written[field].length).toBeLessThanOrEqual(100_020);
        expect(written[field].endsWith('…[truncated]')).toBe(true);
      }
    });

    test('leaves normal-sized free-text fields byte-identical', () => {
      const savedCalls: Array<{ sessionId: string; data: unknown }> = [];
      (manager as any).sessionStore.save = (sessionId: string, data: unknown) => {
        savedCalls.push({ sessionId, data });
      };
      const session = injectSession(manager, platform as unknown as PlatformClient, 'thread-normal', {
        firstPrompt: 'a normal prompt',
      });
      session.messageManager = {
        serialize: () => ({
          taskList: { postId: null, content: null, isMinimized: false, isCompleted: false },
          contextPrompt: null,
        }),
        getTaskListState: () => ({ postId: null, content: null, isMinimized: false, isCompleted: false }),
        getPendingContextPrompt: () => null,
      } as any;

      (manager as any).persistSession(session);
      const written = savedCalls[0].data as Record<string, unknown>;
      expect(written.firstPrompt).toBe('a normal prompt');
    });
  });
});
