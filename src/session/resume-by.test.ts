/**
 * `resumeBy` (#646): who may wake a paused session under `approvals: owner`,
 * and what waking it does not give them.
 *
 * Both ways in (a message in the paused thread, a 🔄 reaction) run through the
 * real message handler, reaction router and lifecycle, so the session these
 * tests inspect is the one the wake itself produced.
 */

import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { handleMessage } from '../message-handler.js';
import { handleReaction, type ReactionRouterDeps } from './reaction-router.js';
import { mayResumeSession } from './authorization.js';
import { resetResumeRefusalLimiter } from './refusal-limiter.js';
import * as lifecycle from './lifecycle.js';
import * as commands from '../operations/commands/index.js';
import { MattermostClient } from '../platform/mattermost/client.js';
import { SlackClient } from '../platform/slack/client.js';
import { dcmThreadId, resolveResumeBy, type ApprovalsMode, type ResumeByMode } from '../platform/utils.js';
import { createMockFormatter } from '../test-utils/mock-formatter.js';
import { createMockSessionContext } from '../test-utils/mock-session-context.js';
import type { PlatformClient } from '../platform/index.js';
import type { SessionManager } from './manager.js';
import type { Session } from './types.js';

const PLATFORM_ID = 'test-platform';
const THREAD_ID = 'thread-paused';
const ALLOWLIST = ['alice', 'bob'];

type WakeRoute = 'message' | 'reaction';
const ROUTES: WakeRoute[] = ['message', 'reaction'];

function makeHarness(settings: { approvals?: ApprovalsMode; resumeBy?: ResumeByMode }) {
  const threadId = THREAD_ID;
  const mcpConfig = {
    type: 'mattermost', url: 'https://chat.example.com', token: 't', channelId: 'c',
    allowedUsers: [...ALLOWLIST],
  };
  const createPost = mock((message: string, _threadId?: string) =>
    Promise.resolve({ id: 'post-1', message, userId: 'bot' }));
  const platform = {
    platformId: PLATFORM_ID,
    platformType: 'mattermost',
    displayName: 'Test Platform',
    ...settings,
    createPost,
    updatePost: mock(() => Promise.resolve({ id: 'post-1', message: '', userId: 'bot' })),
    deletePost: mock(() => Promise.resolve()),
    createInteractivePost: mock(() => Promise.resolve({ id: 'post-1', message: '', userId: 'bot' })),
    addReaction: mock(() => Promise.resolve()),
    removeReaction: mock(() => Promise.resolve()),
    pinPost: mock(() => Promise.resolve()),
    unpinPost: mock(() => Promise.resolve()),
    getPost: mock(() => Promise.resolve({ id: threadId })),
    getThreadHistory: mock(() => Promise.resolve([])),
    getFormatter: () => createMockFormatter(),
    getMcpConfig: () => mcpConfig,
    getUser: mock(() => Promise.resolve(null)),
    getUserByUsername: mock(() => Promise.resolve({ id: 'u-carol', username: 'carol' })),
    getThreadLink: () => 'https://example.test/thread',
    sendTyping: mock(() => {}),
    isUserAllowed: (u: string) => ALLOWLIST.includes(u),
    isBotMentioned: () => false,
    extractPrompt: (m: string) => m,
    getBotName: () => 'claude',
  } as unknown as PlatformClient;

  const persisted = {
    threadId,
    platformId: PLATFORM_ID,
    claudeSessionId: 'claude-session-1',
    workingDir: process.cwd(),
    startedBy: 'alice',
    startedAt: new Date().toISOString(),
    sessionAllowedUsers: ['alice'],
  };

  const ctx = createMockSessionContext(() => platform);
  (ctx.state.sessionStore.load as ReturnType<typeof mock>).mockReturnValue(
    new Map([[`${PLATFORM_ID}:${threadId}`, persisted]]),
  );
  (ctx.state.sessionStore.findByPostId as ReturnType<typeof mock>).mockReturnValue(persisted);

  const manager = {
    registry: {
      findByThreadId: () => undefined,
      getPersistedByThreadId: () => persisted,
    },
    getPersistedSession: () => persisted,
    resumePausedSession: (tid: string, message: string, files: undefined, username: string, pid: string) =>
      lifecycle.resumePausedSession(tid, message, files, ctx, username, pid),
  } as unknown as SessionManager;

  const routerDeps = (session?: Session): ReactionRouterDeps => ({
    registry: {
      findByPost: () => session,
      hasById: () => session !== undefined,
      hasInFlightInteractivePost: () => false,
      awaitPendingPost: () => Promise.resolve(),
      size: 0,
    },
    sessionStore: ctx.state.sessionStore,
    platforms: new Map([[PLATFORM_ID, platform]]),
    limits: { maxSessions: 5 },
    getContext: () => ctx,
    getContextPromptHandler: () => ({}),
    persistSession: () => {},
    createAndSwitchToWorktree: () => Promise.resolve(),
  } as unknown as ReactionRouterDeps);

  async function wake(route: WakeRoute, username: string): Promise<Session | undefined> {
    if (route === 'message') {
      await handleMessage(
        platform,
        manager,
        {
          id: 'msg-1', platformId: PLATFORM_ID, channelId: 'c', userId: `u-${username}`,
          message: 'here is the result', rootId: threadId, createAt: Date.now(),
        },
        { id: `u-${username}`, username, displayName: username },
        { platformId: PLATFORM_ID },
      );
    } else {
      await handleReaction(routerDeps(), PLATFORM_ID, 'header-post', 'arrows_counterclockwise', username, 'added');
    }
    // Emitted once the resumed Session is built and registered.
    return (ctx.ops.emitSessionAdd as ReturnType<typeof mock>).mock.calls[0]?.[0] as Session | undefined;
  }

  const refusals = () => createPost.mock.calls.filter(([m]) => m.includes('not authorized to resume'));

  return { platform, ctx, mcpConfig, createPost, routerDeps, wake, refusals };
}

let prevClaudePath: string | undefined;
beforeEach(() => {
  resetResumeRefusalLimiter();
  prevClaudePath = process.env.CLAUDE_PATH;
  process.env.CLAUDE_PATH = '/bin/echo';
});
afterEach(() => {
  if (prevClaudePath === undefined) delete process.env.CLAUDE_PATH;
  else process.env.CLAUDE_PATH = prevClaudePath;
});

describe.each(ROUTES)('waking a paused session by %s', (route) => {
  it('resumeBy: allowed_users lets an allowlisted non-participant wake it', async () => {
    const h = makeHarness({ approvals: 'owner', resumeBy: 'allowed_users' });
    expect(await h.wake(route, 'bob')).toBeDefined();
    expect(h.refusals()).toHaveLength(0);
  });

  it.each([undefined, 'participants' as const])('resumeBy: %p keeps it to participants', async (resumeBy) => {
    const h = makeHarness({ approvals: 'owner', resumeBy });
    expect(await h.wake(route, 'bob')).toBeUndefined();
    expect(h.refusals()).toHaveLength(1);
    expect(await h.wake(route, 'alice')).toBeDefined();
  });

  it('still refuses someone outside the allowlist, once per window (#491)', async () => {
    const h = makeHarness({ approvals: 'owner', resumeBy: 'allowed_users' });
    for (let i = 0; i < 3; i++) {
      expect(await h.wake(route, 'mallory')).toBeUndefined();
    }
    expect(h.refusals()).toHaveLength(1);
  });

  describe('does not make the waker a participant', () => {
    async function wokenByBob() {
      const h = makeHarness({ approvals: 'owner', resumeBy: 'allowed_users' });
      const session = await h.wake(route, 'bob');
      if (!session) throw new Error('bob could not wake the session');
      return { ...h, session };
    }

    it('is left out of the session allowlist and the permission-prompt approvers', async () => {
      const { session, mcpConfig } = await wokenByBob();
      expect([...session.sessionAllowedUsers]).toEqual(['alice']);
      // What the MCP permission server checks reactions against.
      expect(mcpConfig.allowedUsers).toEqual(['alice']);
    });

    it('cannot answer a plan or question by reaction', async () => {
      const { session, routerDeps } = await wokenByBob();
      const dispatched = mock(() => Promise.resolve(true));
      session.messageManager = { handleReaction: dispatched } as unknown as Session['messageManager'];

      await handleReaction(routerDeps(session), PLATFORM_ID, 'plan-post', '+1', 'bob', 'added');
      await handleReaction(routerDeps(session), PLATFORM_ID, 'question-post', 'one', 'bob', 'added');
      expect(dispatched).not.toHaveBeenCalled();

      // Control: the same reaction from the owner does arrive.
      await handleReaction(routerDeps(session), PLATFORM_ID, 'plan-post', '+1', 'alice', 'added');
      expect(dispatched).toHaveBeenCalledTimes(1);
    });

    it('cannot run !approve, !invite, !kick or !permissions', async () => {
      const { session, ctx, createPost } = await wokenByBob();
      session.sessionAllowedUsers.add('guest');
      createPost.mockClear();

      await commands.approvePendingPlan(session, 'bob', ctx);
      await commands.inviteUser(session, 'bob', 'bob', ctx);
      await commands.kickUser(session, 'guest', 'bob', ctx);
      await commands.setSessionPermissionMode(session, 'bob', 'default', ctx);

      expect([...session.sessionAllowedUsers]).toEqual(['alice', 'guest']);
      const posts = createPost.mock.calls.map(([m]) => m);
      expect(posts).toHaveLength(4);
      for (const post of posts) expect(post).toContain('Only session participants can');
    });
  });
});

describe('mayResumeSession', () => {
  const state = { threadId: THREAD_ID, startedBy: 'alice', sessionAllowedUsers: ['alice'] };

  it('resumeBy changes nothing under approvals: all_users', () => {
    for (const resumeBy of [undefined, 'participants', 'allowed_users'] as const) {
      const { platform } = makeHarness({ approvals: 'all_users', resumeBy });
      expect(mayResumeSession({ username: 'bob', platform, state })).toBe(true);
      expect(mayResumeSession({ username: 'mallory', platform, state })).toBe(false);
    }
  });

  it('applies to direct channel mode, where owner approvals are the default', () => {
    const dcmState = { ...state, threadId: dcmThreadId(PLATFORM_ID) };
    const closed = makeHarness({}).platform;
    const open = makeHarness({ resumeBy: 'allowed_users' }).platform;
    expect(mayResumeSession({ username: 'bob', platform: closed, state: dcmState })).toBe(false);
    expect(mayResumeSession({ username: 'bob', platform: open, state: dcmState })).toBe(true);
  });

  it('denies a missing identity', () => {
    const { platform } = makeHarness({ approvals: 'owner', resumeBy: 'allowed_users' });
    expect(mayResumeSession({ username: undefined, platform, state })).toBe(false);
    expect(mayResumeSession({ username: 'unknown', platform, state })).toBe(false);
  });
});

describe('resumeBy config', () => {
  it('defaults to participants, and falls back to it with a warning on a typo', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(resolveResumeBy(undefined)).toBe('participants');
      expect(resolveResumeBy('participants')).toBe('participants');
      expect(resolveResumeBy('allowed_users')).toBe('allowed_users');
      expect(warn).not.toHaveBeenCalled();
      expect(resolveResumeBy('allowedUsers', 'platforms[x].resumeBy')).toBe('participants');
      expect(String(warn.mock.calls[0]?.[0])).toContain('platforms[x].resumeBy');
    } finally {
      warn.mockRestore();
    }
  });

  it('reaches both platform clients', () => {
    const common = { displayName: 'X', channelId: 'C1', botName: 'claude', allowedUsers: [], resumeBy: 'allowed_users' as const };
    expect(new MattermostClient({
      ...common, id: 'mm', type: 'mattermost', url: 'https://chat.example.com', token: 't',
    }).resumeBy).toBe('allowed_users');
    expect(new SlackClient({
      ...common, id: 'sl', type: 'slack', botToken: 'xoxb-t', appToken: 'xapp-t',
    }).resumeBy).toBe('allowed_users');
  });
});
