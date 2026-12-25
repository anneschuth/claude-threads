import { createMockSessionContext as createSharedMockSessionContext } from '../test-utils/mock-session-context.js';
import { describe, it, expect, mock, afterEach } from 'bun:test';

import { sendFollowUp } from './follow-up.js';
import { resumePausedSession } from './resume.js';
import { resolveSessionHeaderMode, startSession } from './start.js';
import { inFlightSessionStarts } from './start-guard.js';
import type { Session } from './types.js';
import type { PlatformClient } from '../platform/index.js';
import { createMockPlatform } from '../test-utils/mock-platform.js';
import { createMockMessageManager, createMockSession } from '../test-utils/mock-session.js';
import { useEnv } from '../test-utils/env.js';

const createMockSessionContext = (sessions: Map<string, Session> = new Map()) =>
  createSharedMockSessionContext(createMockPlatform, sessions);

/** Any real executable works: it exits on the CLI's arguments, and the tests need no live child. */
const HARMLESS_CLI = '/bin/sh';

describe('resolveSessionHeaderMode', () => {
  it('returns full when configured is undefined (platform never registered overhead)', () => {
    expect(resolveSessionHeaderMode(undefined, 'thread-1', 'mm')).toBe('full');
  });

  it('passes full and minimal through unchanged regardless of replyToPostId', () => {
    expect(resolveSessionHeaderMode('full', 'thread-1', 'mm')).toBe('full');
    expect(resolveSessionHeaderMode('full', undefined, 'mm')).toBe('full');
    expect(resolveSessionHeaderMode('minimal', 'thread-1', 'mm')).toBe('minimal');
    expect(resolveSessionHeaderMode('minimal', undefined, 'mm')).toBe('minimal');
  });

  it('honors hidden when a replyToPostId is supplied', () => {
    expect(resolveSessionHeaderMode('hidden', 'thread-1', 'mm')).toBe('hidden');
  });

  it('downgrades hidden to minimal when replyToPostId is missing (defensive fallback)', () => {
    // The bot's message router always supplies post.rootId || post.id, so
    // this branch only fires for a programmer-error caller. Verify the
    // downgrade so the user does NOT silently get the full table they
    // explicitly hid.
    expect(resolveSessionHeaderMode('hidden', undefined, 'mm')).toBe('minimal');
    expect(resolveSessionHeaderMode('hidden', '', 'mm')).toBe('minimal');
  });
});

describe('startSession authorization (#388)', () => {
  it('refuses to start for an unauthorized user (no Claude account acquired)', async () => {
    // Platform with a non-empty allowlist that excludes jonas.gn.
    const platform = createMockPlatform({
      isUserAllowed: mock((u: string) => u === 'alice') as any,
    });
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);

    await startSession(
      { prompt: 'do something' },
      'jonas.gn',
      'Jonas',
      'thread-new',
      'test-platform',
      ctx,
    );

    // The Claude-invoking path is reached only after the gate. If the gate
    // is removed, startSession reserves an account and commits a session.
    expect(ctx.ops.acquireClaudeAccount).not.toHaveBeenCalled();
    expect(sessions.size).toBe(0);
    expect(ctx.ops.emitSessionAdd).not.toHaveBeenCalled();
  });

  it('starts for a globally allowlisted user', async () => {
    const platform = createMockPlatform({
      isUserAllowed: mock((u: string) => u === 'alice') as any,
    });
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);

    await startSession(
      { prompt: 'do something' },
      'alice',
      'Alice',
      'thread-new',
      'test-platform',
      ctx,
    );

    // Gate passed: startSession proceeded to reserve a Claude account.
    expect(ctx.ops.acquireClaudeAccount).toHaveBeenCalled();
  });

  it('starts for any user when the allowlist is empty (allow-all)', async () => {
    const platform = createMockPlatform({ isUserAllowed: mock(() => true) as any });
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);

    await startSession(
      { prompt: 'do something' },
      'anyone',
      'Anyone',
      'thread-new',
      'test-platform',
      ctx,
    );

    expect(ctx.ops.acquireClaudeAccount).toHaveBeenCalled();
  });
});

describe('userAttribution flag seeding', () => {
  // startSession fails at claude.start() in this mock environment and rolls
  // the session back out of the registry, so assertions read the session from
  // the updateSessionHeader call — it fires after the Session object is built
  // and registered, before the spawn attempt.
  async function startAndCaptureSession(userAttribution?: boolean): Promise<Session> {
    const platform = createMockPlatform();
    const ctx = createMockSessionContext(new Map());
    if (userAttribution !== undefined) {
      ctx.config.userAttribution = userAttribution;
    }
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);

    await startSession(
      { prompt: 'do something' }, 'alice', 'Alice', 'thread-new', 'test-platform', ctx,
    );

    const calls = (ctx.ops.updateSessionHeader as any).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    return calls[0][0] as Session;
  }

  it('seeds Session.userAttribution from the config default', async () => {
    const session = await startAndCaptureSession(true);
    expect(session.userAttribution).toBe(true);
  });

  it('defaults Session.userAttribution to true when the config omits it', async () => {
    const session = await startAndCaptureSession(undefined);
    expect(session.userAttribution).toBe(true);
  });

  // Resume registers the session (and emits session:add) before claude.start(),
  // so the added session is observable even though the spawn fails in mocks.
  function resumeCtx(stateOverrides: Record<string, unknown>) {
    const platform = createMockPlatform({
      getPost: mock(() => Promise.resolve({ id: 'thread-paused' })) as any,
    });
    const ctx = createMockSessionContext(new Map());
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);
    (ctx.state.sessionStore.load as any).mockReturnValue(
      new Map([['test-platform:thread-paused', {
        threadId: 'thread-paused',
        platformId: 'test-platform',
        claudeSessionId: 'claude-session-1',
        workingDir: process.cwd(),
        startedBy: 'alice',
        sessionAllowedUsers: ['alice'],
        ...stateOverrides,
      }]]),
    );
    return ctx;
  }

  it('seeds userAttribution from persisted state on resume', async () => {
    const ctx = resumeCtx({ userAttribution: true });

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'alice', 'test-platform');

    const added = (ctx.ops.emitSessionAdd as any).mock.calls[0]?.[0] as Session;
    expect(added.userAttribution).toBe(true);
  });

  it('reads absent persisted userAttribution as false (pre-flag sessions.json)', async () => {
    const ctx = resumeCtx({});

    await resumePausedSession('thread-paused', 'continue', undefined, ctx, 'alice', 'test-platform');

    const added = (ctx.ops.emitSessionAdd as any).mock.calls[0]?.[0] as Session;
    expect(added.userAttribution).toBe(false);
  });
});

describe('inFlightSessionStarts (start dedup and retry hand-off)', () => {
  const KEY = 'test-platform:thread-123';

  afterEach(() => {
    inFlightSessionStarts.delete(KEY);
  });

  it('delivers a message arriving during an in-flight start as a follow-up', async () => {
    const mockMsgManager = createMockMessageManager();
    const session = createMockSession({ messageManager: mockMsgManager as any });
    const sessions = new Map([[KEY, session]]);
    const ctx = createMockSessionContext(sessions);

    // A start for this key is in flight and succeeds.
    let resolveStart!: () => void;
    inFlightSessionStarts.set(KEY, new Promise<void>((res) => { resolveStart = res; }));

    const call = startSession(
      { prompt: 'queued while starting' },
      'user',
      'User Name',
      'thread-123',
      'test-platform',
      ctx
    );
    resolveStart();
    await call;

    // Delivered as follow-up to the session the attempt registered — no
    // second attempt was placed into the in-flight map by this caller.
    expect(mockMsgManager.handleUserMessage).toHaveBeenCalledWith(
      'queued while starting',
      undefined,
      'user',
      'User Name'
    );
  });

  it('waits for a retry registered by another waiter after a failed attempt', async () => {
    const mockMsgManager = createMockMessageManager();
    const session = createMockSession({ messageManager: mockMsgManager as any });
    // The first attempt failed: no session registered yet.
    const sessions = new Map<string, any>();
    const ctx = createMockSessionContext(sessions as any);

    let rejectFirst!: (e: Error) => void;
    const firstAttempt = new Promise<void>((_, rej) => { rejectFirst = rej; });
    let resolveRetry!: () => void;
    const retryAttempt = new Promise<void>((res) => { resolveRetry = res; });

    // Simulates the OTHER waiter: on failure it synchronously registers its
    // retry, which succeeds shortly after and registers the session.
    const handoff = firstAttempt.catch(() => {
      inFlightSessionStarts.set(KEY, retryAttempt);
      setTimeout(() => {
        sessions.set(KEY, session);
        resolveRetry();
      }, 10);
    });

    inFlightSessionStarts.set(KEY, firstAttempt);
    const call = startSession(
      { prompt: 'queued behind retry' },
      'user',
      'User Name',
      'thread-123',
      'test-platform',
      ctx
    );

    rejectFirst(new Error('first attempt failed'));
    await handoff;
    await call;

    // The caller waited out BOTH attempts instead of fanning out its own
    // parallel retry, then delivered its message to the retried session.
    expect(mockMsgManager.handleUserMessage).toHaveBeenCalledWith(
      'queued behind retry',
      undefined,
      'user',
      'User Name'
    );
  });

  it('sendFollowUp waits for a registered-but-not-yet-running session when its start is in flight', async () => {
    const mockMsgManager = createMockMessageManager();
    const session = createMockSession({ messageManager: mockMsgManager as any });
    let running = false;
    (session.claude.isRunning as any).mockImplementation(() => running);
    const sessions = new Map([[KEY, session]]);
    const ctx = createMockSessionContext(sessions);

    // Session is registered, Claude still coming up, start in flight.
    inFlightSessionStarts.set(session.sessionId, new Promise<void>(() => {}));
    setTimeout(() => { running = true; }, 300);

    await sendFollowUp(session, 'early message', undefined, ctx, 'user', 'User Name');

    expect(mockMsgManager.handleUserMessage).toHaveBeenCalledWith(
      'early message',
      undefined,
      'user',
      'User Name'
    );
    inFlightSessionStarts.delete(session.sessionId);
  });
});

describe('startSession builds attachments once', () => {
  // Same harness as the decision-bridge tests: point ClaudeCli.start() at a
  // harmless executable so startSession runs to the send/queue branch.
  useEnv('CLAUDE_PATH', HARMLESS_CLI);

  function harness() {
    const platform = createMockPlatform({
      isUserAllowed: mock(() => true) as any,
      getMcpConfig: mock(() => ({
        type: 'mattermost',
        url: 'https://chat.example.com',
        token: 't',
        channelId: 'c',
        allowedUsers: ['alice'],
      })) as any,
    });
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);
    (ctx.config as { workingDir: string }).workingDir = '/tmp';
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);
    return { platform, sessions, ctx };
  }

  async function teardown(sessions: Map<string, Session>) {
    for (const session of sessions.values()) {
      await session.claude.kill().catch(() => {});
      session.messageManager?.dispose();
      await session.decisionBridge?.close().catch(() => {});
    }
  }

  it('a thread start hands the raw prompt and files to offerContextPrompt without building content first', async () => {
    const { sessions, ctx } = harness();
    const files = [{ id: 'F1', name: 'voice.webm', size: 3, mimeType: 'audio/webm' }];

    await startSession(
      { prompt: 'listen to this', files },
      'alice',
      'Alice',
      'thread-voice',
      'test-platform',
      ctx,
      'msg-trigger',
    );

    try {
      expect(ctx.ops.buildMessageContent).not.toHaveBeenCalled();
      expect(ctx.ops.offerContextPrompt).toHaveBeenCalledTimes(1);
      const [, queuedPrompt, queuedFiles] = (ctx.ops.offerContextPrompt as any).mock.calls[0];
      expect(queuedPrompt).toBe('listen to this');
      expect(queuedFiles).toBe(files);
    } finally {
      await teardown(sessions);
    }
  });

  it('a direct-channel start builds content exactly once and echoes the transcript into the channel', async () => {
    const { platform, sessions, ctx } = harness();
    const dcmThreadId = 'dcm:test-platform';
    (ctx.ops.buildMessageContent as any).mockImplementation(() => Promise.resolve({
      content: 'built once',
      skipped: [],
      transcripts: [{ name: 'voice.webm', provider: 'elevenlabs', text: 'rerun the backfill' }],
    }));

    await startSession(
      { prompt: 'listen to this', files: [{ id: 'F1', name: 'voice.webm', size: 3, mimeType: 'audio/webm' }] },
      'alice',
      'Alice',
      dcmThreadId,
      'test-platform',
      ctx,
    );

    try {
      expect(ctx.ops.buildMessageContent).toHaveBeenCalledTimes(1);
      expect(ctx.ops.offerContextPrompt).not.toHaveBeenCalled();
      expect(platform.createPost).toHaveBeenCalledWith(
        '🎙️ **Transcript of voice.webm:**\n> rerun the backfill',
        dcmThreadId,
      );
    } finally {
      await teardown(sessions);
    }
  });
});
