import { createMockSessionContext as createSharedMockSessionContext } from '../test-utils/mock-session-context.js';
import { describe, it, expect, mock } from 'bun:test';

import { startSession } from './start.js';
import { offerContextPrompt as offerContextPromptReal } from '../operations/context-prompt/handler.js';
import type { Session } from './types.js';
import type { PlatformClient } from '../platform/index.js';
import { createMockPlatform } from '../test-utils/mock-platform.js';
import { useEnv } from '../test-utils/env.js';

const createMockSessionContext = (sessions: Map<string, Session> = new Map()) =>
  createSharedMockSessionContext(createMockPlatform, sessions);

/** Any real executable works: it exits on the CLI's arguments, and the tests need no live child. */
const HARMLESS_CLI = '/bin/sh';

describe('decision-bridge listener wiring', () => {
  // startSession reaches a real ClaudeCli.start() in this harness; point it
  // at a harmless long-running binary so the spawn succeeds without the real
  // CLI (killed in teardown).
  useEnv('CLAUDE_PATH', HARMLESS_CLI);

  async function startSmokeSession() {
    const platform = createMockPlatform({
      isUserAllowed: mock((u: string) => u === 'alice') as any,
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
    // The mock config's '/test' does not exist — spawn would fail with
    // ENOENT on the cwd before the child even runs.
    (ctx.config as { workingDir: string }).workingDir = '/tmp';
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);

    await startSession(
      { prompt: 'do something' },
      'alice',
      'Alice',
      'thread-bridge',
      'test-platform',
      ctx,
    );
    const session = sessions.get('test-platform:thread-bridge');
    expect(session).toBeDefined();
    return { session: session!, ctx };
  }

  async function teardown(session: Session) {
    await session.claude.kill().catch(() => {});
    session.messageManager?.dispose();
    await session.decisionBridge?.close().catch(() => {});
  }

  it('a pending bridge plan request suppresses the stdin send; without one stdin falls back', async () => {
    const { session } = await startSmokeSession();
    try {
      const sendSpy = mock(() => {});
      (session.claude as unknown as { sendMessage: unknown }).sendMessage = sendSpy;

      // Modern-CLI path: a bridge request is pending → the approval resolves
      // it and MUST NOT also send 'approved' over stdin (stray user message).
      const pending = session.messageManager!.handleBridgeRequest({
        kind: 'plan_approval',
        toolName: 'ExitPlanMode',
        input: { plan: 'p' },
      });
      session.messageManager!.events.emit('approval:complete', { toolUseId: 't1', approved: true });
      expect((await pending).behavior).toBe('allow');
      expect(sendSpy).not.toHaveBeenCalled();

      // Legacy path: nothing pending → the stdin fallback must still fire.
      session.messageManager!.events.emit('approval:complete', { toolUseId: 't2', approved: true });
      expect(sendSpy).toHaveBeenCalledWith('approved');
    } finally {
      await teardown(session);
    }
  });

  it('a denied plan resolves the bridge with deny (no stdin send)', async () => {
    const { session } = await startSmokeSession();
    try {
      const sendSpy = mock(() => {});
      (session.claude as unknown as { sendMessage: unknown }).sendMessage = sendSpy;

      const pending = session.messageManager!.handleBridgeRequest({
        kind: 'plan_approval',
        toolName: 'ExitPlanMode',
        input: { plan: 'p' },
      });
      session.messageManager!.events.emit('approval:complete', { toolUseId: 't1', approved: false });
      expect((await pending).behavior).toBe('deny');
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      await teardown(session);
    }
  });

  it('question answers resolve a pending bridge request instead of stdin, with fallback', async () => {
    const { session } = await startSmokeSession();
    try {
      const sendSpy = mock(() => {});
      (session.claude as unknown as { sendMessage: unknown }).sendMessage = sendSpy;

      const pending = session.messageManager!.handleBridgeRequest({
        kind: 'question',
        toolName: 'AskUserQuestion',
        input: { questions: [{ question: 'Red or blue?', header: 'Color', options: [] }] },
      });
      session.messageManager!.events.emit('question:complete', {
        toolUseId: 't1',
        answers: [{ header: 'Color', answer: 'Blue' }],
      });
      const decision = await pending;
      expect(decision.behavior).toBe('allow');
      expect((decision.updatedInput as { answers: unknown }).answers).toEqual({ 'Red or blue?': 'Blue' });
      expect(sendSpy).not.toHaveBeenCalled();

      // Legacy path: no pending request → answers go over stdin as JSON.
      session.messageManager!.events.emit('question:complete', {
        toolUseId: 't2',
        answers: [{ header: 'Color', answer: 'Red' }],
      });
      expect(sendSpy).toHaveBeenCalledWith(JSON.stringify([{ header: 'Color', answer: 'Red' }]));
    } finally {
      await teardown(session);
    }
  });
});

describe('bug report card', () => {
  useEnv('CLAUDE_PATH', HARMLESS_CLI);

  it('hands the approved report and the person who approved it to the command', async () => {
    const platform = createMockPlatform({
      getMcpConfig: mock(() => ({ type: 'mattermost', url: 'https://chat.example.com', token: 't', channelId: 'c', allowedUsers: ['alice'] })) as any,
    });
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);
    (ctx.config as { workingDir: string }).workingDir = '/tmp';
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);
    await startSession({ prompt: 'x' }, 'alice', 'Alice', 'thread-bug', 'test-platform', ctx);
    const session = sessions.get('test-platform:thread-bug')!;
    try {
      const report = { postId: 'card-1', title: 'T', body: 'B', userDescription: 'd' };
      session.messageManager!.setPendingBugReport(report);
      expect(await session.messageManager!.handleReaction('card-1', '+1', 'guest', 'added')).toBe(true);
      expect(ctx.ops.handleBugReportApproval).toHaveBeenCalledWith(session, report, true, 'guest');
    } finally {
      await session.claude.kill().catch(() => {});
      session.messageManager?.dispose();
      await session.decisionBridge?.close().catch(() => {});
    }
  });
});

describe('context-prompt reaction route keeps queued attachments', () => {
  useEnv('CLAUDE_PATH', HARMLESS_CLI);

  async function waitFor(condition: () => boolean, attempts = 50): Promise<void> {
    for (let i = 0; i < attempts && !condition(); i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  it('files parked behind a context prompt are built, and their transcript echoed, when the user picks an option', async () => {
    const platform = createMockPlatform({
      isUserAllowed: mock(() => true) as any,
      getMcpConfig: mock(() => ({ type: 'mattermost', url: 'https://chat.example.com', token: 't', channelId: 'c', allowedUsers: ['alice'] })) as any,
      // Enough thread history that offerContextPrompt posts the prompt and parks the files
      getThreadHistory: mock(() => Promise.resolve([
        { id: 'm1', userId: 'u', username: 'bob', message: 'one', createAt: 1 },
        { id: 'm2', userId: 'u', username: 'bob', message: 'two', createAt: 2 },
        { id: 'm3', userId: 'u', username: 'bob', message: 'three', createAt: 3 },
      ])) as any,
    });
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);
    (ctx.config as { workingDir: string }).workingDir = '/tmp';
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);
    const files = [{ id: 'F1', name: 'voice.webm', size: 3, mimeType: 'audio/webm' }];

    await startSession({ prompt: 'listen', files }, 'alice', 'Alice', 'thread-deferred', 'test-platform', ctx, 'msg-trigger');
    const session = sessions.get('test-platform:thread-deferred')!;
    try {
      // Park the files exactly as production does: the real offerContextPrompt
      // with thread history posts the prompt and keeps the PlatformFile[] aside.
      const posted = await offerContextPromptReal(session, 'listen', files, {
        registerPost: ctx.ops.registerPost,
        startTyping: ctx.ops.startTyping,
        persistSession: ctx.ops.persistSession,
        injectMetadataReminder: (message) => message,
        buildMessageContent: (text, s, f) => ctx.ops.buildMessageContent(text, s.platform, '/tmp', f),
      }, 'msg-trigger', 'alice');
      expect(posted).toBe(true);

      (ctx.ops.buildMessageContent as any).mockClear();
      (ctx.ops.buildMessageContent as any).mockImplementation(() => Promise.resolve({
        content: 'built',
        skipped: [],
        transcripts: [{ name: 'voice.webm', provider: 'elevenlabs', text: 'hello from the deferred path' }],
      }));

      // The user reacts: the prompt executor emits completion with simplified refs only.
      session.messageManager!.events.emit('context-prompt:complete', {
        selection: 0,
        queuedPrompt: 'listen',
        queuedByUsername: 'alice',
        queuedFiles: [{ id: 'F1', name: 'voice.webm' }],
        threadMessageCount: 3,
      });
      await waitFor(() => (platform.createPost as any).mock.calls.some((c: unknown[]) => String(c[0]).startsWith('🎙️')));

      expect(ctx.ops.buildMessageContent).toHaveBeenCalledTimes(1);
      const [, , , filesArg] = (ctx.ops.buildMessageContent as any).mock.calls[0];
      expect(filesArg).toBe(files);
      expect(platform.createPost).toHaveBeenCalledWith('🎙️ **Transcript of voice.webm:**\n> hello from the deferred path', 'thread-deferred');
    } finally {
      await session.claude.kill().catch(() => {});
      session.messageManager?.dispose();
      await session.decisionBridge?.close().catch(() => {});
    }
  });
});

describe('context-prompt reaction route survives a failed feedback post', () => {
  useEnv('CLAUDE_PATH', HARMLESS_CLI);

  async function waitFor(condition: () => boolean, attempts = 50): Promise<void> {
    for (let i = 0; i < attempts && !condition(); i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  it('a rejected transcript echo is reported in the thread and the session state still advances', async () => {
    const platform = createMockPlatform({
      isUserAllowed: mock(() => true) as any,
      getMcpConfig: mock(() => ({ type: 'mattermost', url: 'https://chat.example.com', token: 't', channelId: 'c', allowedUsers: ['alice'] })) as any,
      // The transcript echo fails (rate limit, network); every other post succeeds
      createPost: mock((text: string) => text.startsWith('🎙️')
        ? Promise.reject(new Error('slack says no: ratelimited'))
        : Promise.resolve({ id: 'post-1', message: '', userId: 'bot' })) as any,
    });
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);
    (ctx.config as { workingDir: string }).workingDir = '/tmp';
    (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);

    await startSession({ prompt: 'listen' }, 'alice', 'Alice', 'thread-flaky', 'test-platform', ctx, 'msg-trigger');
    const session = sessions.get('test-platform:thread-flaky')!;
    try {
      (ctx.ops.persistSession as any).mockClear();
      (ctx.ops.buildMessageContent as any).mockImplementation(() => Promise.resolve({
        content: 'built',
        skipped: [],
        transcripts: [{ name: 'voice.webm', provider: 'elevenlabs', text: 'hello' }],
      }));

      session.messageManager!.events.emit('context-prompt:complete', {
        selection: 0,
        queuedPrompt: 'listen',
        queuedByUsername: 'alice',
        queuedFiles: undefined,
        threadMessageCount: 3,
      });
      await waitFor(() => (ctx.ops.persistSession as any).mock.calls.length > 0);

      const posts = (platform.createPost as any).mock.calls.map((c: unknown[]) => String(c[0]));
      expect(posts.some((p: string) => p.includes('Send queued message after context prompt failed') && p.includes('ratelimited'))).toBe(true);
      expect(ctx.ops.persistSession).toHaveBeenCalled();
    } finally {
      await session.claude.kill().catch(() => {});
      session.messageManager?.dispose();
      await session.decisionBridge?.close().catch(() => {});
    }
  });
});
