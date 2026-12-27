import { describe, it, expect } from 'bun:test';
import { handlePermissionWith, type PermissionHandlerConfig } from './permission-prompt.js';
import type { PromptNotice } from './decision-bridge.js';
import { FakeApi, type FakeApiOptions } from '../test-utils/fake-mcp-api.js';

interface HarnessOptions extends FakeApiOptions {
  platformConfigured?: boolean;
  threadId?: string;
  timeoutMs?: number;
  initialAllowAll?: boolean;
  fakeNow?: () => number;
}

function makeCfg(api: FakeApi, opts: HarnessOptions = {}): PermissionHandlerConfig & { getAllowAllState: () => boolean } {
  let allowAll = opts.initialAllowAll ?? false;
  return {
    api,
    threadId: opts.threadId,
    timeoutMs: opts.timeoutMs ?? 120_000,
    platformConfigured: opts.platformConfigured ?? true,
    getAllowAll: () => allowAll,
    setAllowAll: (v) => { allowAll = v; },
    getAllowAllState: () => allowAll,
    now: opts.fakeNow,
  };
}

describe('handlePermissionWith', () => {
  it('denies when platform is not configured', async () => {
    const api = new FakeApi();
    const cfg = makeCfg(api, { platformConfigured: false });
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result).toEqual({ behavior: 'deny', message: 'Permission service not configured' });
    expect(api.createdPosts).toHaveLength(0);
  });

  it('auto-allows when allow-all session flag is set', async () => {
    const api = new FakeApi();
    const cfg = makeCfg(api, { initialAllowAll: true });
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
    expect(api.createdPosts).toHaveLength(0);
    expect(api.waitForReactionCalls).toHaveLength(0);
  });

  it('allows when authorized user reacts with +1', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '+1' }],
    });
    const cfg = makeCfg(api);
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result.behavior).toBe('allow');
    expect(result.updatedInput).toEqual({ command: 'ls' });
    expect(cfg.getAllowAllState()).toBe(false);
    expect(api.createdPosts).toHaveLength(1);
    expect(api.updatedPosts).toHaveLength(1);
    expect(api.updatedPosts[0].message).toContain('Allowed');
  });

  it('allows and sets allow-all when authorized user reacts with white_check_mark', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: 'white_check_mark' }],
    });
    const cfg = makeCfg(api);
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result.behavior).toBe('allow');
    expect(cfg.getAllowAllState()).toBe(true);
    expect(api.updatedPosts[0].message).toContain('Allowed all');
  });

  it('allow-all sticks across subsequent calls — second call auto-approves without the reaction loop', async () => {
    const api = new FakeApi({
      // Only one queued reaction: used by the FIRST call. If the second call
      // reached `waitForReaction` it would hit the empty queue and time out,
      // causing the assertion on behavior='allow' to fail.
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: 'white_check_mark' }],
    });
    const cfg = makeCfg(api);

    const first = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(first.behavior).toBe('allow');
    expect(cfg.getAllowAllState()).toBe(true);
    expect(api.waitForReactionCalls).toHaveLength(1);
    expect(api.createdPosts).toHaveLength(1);

    const second = await handlePermissionWith('Write', { path: '/tmp/x' }, cfg);
    expect(second.behavior).toBe('allow');
    expect(second.updatedInput).toEqual({ path: '/tmp/x' });
    // Second call short-circuited: no new post, no new reaction poll.
    expect(api.waitForReactionCalls).toHaveLength(1);
    expect(api.createdPosts).toHaveLength(1);
  });

  it('allowAllReaction: false offers only 👍 / 👎', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '+1' }],
    });
    const cfg = { ...makeCfg(api), allowAllReaction: false };
    await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(api.createdPosts[0].message).not.toContain('Allow all');
    expect(api.createdPosts[0].reactions).toEqual(['+1', '-1']);
  });

  it('allowAllReaction: false treats a ✅ as allow-once, so the next call prompts again', async () => {
    const api = new FakeApi({
      reactions: [
        { postId: 'post-1', userId: 'u-alice', emojiName: 'white_check_mark' },
        { postId: 'post-2', userId: 'u-alice', emojiName: '-1' },
      ],
    });
    const cfg = { ...makeCfg(api), allowAllReaction: false };
    const first = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(first.behavior).toBe('allow');
    expect(cfg.getAllowAllState()).toBe(false);
    expect(api.updatedPosts[0].message).not.toContain('Allowed all');
    const second = await handlePermissionWith('Bash', { command: 'git push --force' }, cfg);
    expect(second.behavior).toBe('deny');
    expect(api.createdPosts).toHaveLength(2);
  });

  it('denies when authorized user reacts with -1', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '-1' }],
    });
    const cfg = makeCfg(api);
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result).toEqual({ behavior: 'deny', message: 'User denied permission' });
    expect(api.updatedPosts[0].message).toContain('Denied');
  });

  it('ignores unauthorized user reactions and waits for authorized user', async () => {
    const api = new FakeApi({
      allowedUsers: ['alice'],
      usernames: { 'u-mallory': 'mallory', 'u-alice': 'alice' },
      reactions: [
        { postId: 'post-1', userId: 'u-mallory', emojiName: '+1' }, // unauthorized
        { postId: 'post-1', userId: 'u-alice', emojiName: '+1' },   // authorized
      ],
    });
    const cfg = makeCfg(api);
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result.behavior).toBe('allow');
    // Two polls: first ignored, second accepted
    expect(api.waitForReactionCalls).toHaveLength(2);
  });

  it('ignores reaction when username cannot be resolved', async () => {
    const api = new FakeApi({
      allowedUsers: ['alice'],
      usernames: { 'u-ghost': null, 'u-alice': 'alice' },
      reactions: [
        { postId: 'post-1', userId: 'u-ghost', emojiName: '+1' },
        { postId: 'post-1', userId: 'u-alice', emojiName: '-1' },
      ],
    });
    const cfg = makeCfg(api);
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result.behavior).toBe('deny');
    expect(api.waitForReactionCalls).toHaveLength(2);
  });

  it('times out and denies when waitForReaction returns null', async () => {
    const api = new FakeApi({ reactions: [null] });
    const cfg = makeCfg(api);
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result).toEqual({ behavior: 'deny', message: 'Permission request timed out' });
    expect(api.updatedPosts[0].message).toContain('Timed out');
  });

  it('stops waiting when the turn is interrupted, and a later 👍 allows nothing', async () => {
    const api = new FakeApi();
    let react: (r: { postId: string; userId: string; emojiName: string }) => void = () => {};
    api.waitForReaction = () => new Promise((resolve) => { react = resolve; });
    const aborter = new AbortController();
    const pending = handlePermissionWith('Bash', { command: 'ls' }, { ...makeCfg(api), signal: aborter.signal });
    await new Promise((r) => setTimeout(r, 0));

    aborter.abort();
    react({ postId: 'post-1', userId: 'u-alice', emojiName: 'white_check_mark' });
    expect(await pending).toEqual({ behavior: 'deny', message: 'The turn was interrupted' });
    expect(api.updatedPosts.map((p) => p.message)).toEqual([expect.stringContaining('Interrupted')]);
  });

  it('times out when cumulative elapsed time exceeds timeoutMs', async () => {
    // fake clock: start at 0, then each call advances by 60s; timeout is 100s.
    let fakeTime = 0;
    const ticks = [0, 60_000, 120_000]; // third call exceeds timeout
    const now = () => {
      const t = ticks.length > 0 ? ticks.shift()! : fakeTime;
      fakeTime = t;
      return t;
    };
    const api = new FakeApi({
      allowedUsers: ['alice'],
      usernames: { 'u-mallory': 'mallory' },
      reactions: [
        { postId: 'post-1', userId: 'u-mallory', emojiName: '+1' }, // unauthorized, loop again
      ],
    });
    const cfg = makeCfg(api, { timeoutMs: 100_000, fakeNow: now });
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result.behavior).toBe('deny');
    expect(result.message).toBe('Permission request timed out');
  });

  it('denies with error message when API throws during createInteractivePost', async () => {
    const api = new FakeApi({ createPostShouldThrow: true });
    const cfg = makeCfg(api);
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result.behavior).toBe('deny');
    expect(result.message).toContain('create-boom');
  });

  it('denies when getBotUserId throws', async () => {
    const api = new FakeApi({ getBotUserIdShouldThrow: true });
    const cfg = makeCfg(api);
    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(result.behavior).toBe('deny');
    expect(result.message).toContain('bot-id-boom');
  });

  it('passes the threadId through to createInteractivePost', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '+1' }],
    });
    const cfg = makeCfg(api, { threadId: 'thread-xyz' });
    await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(api.createdPosts[0].threadId).toBe('thread-xyz');
  });

  it('posts with the three canonical reaction options', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '+1' }],
    });
    const cfg = makeCfg(api);
    await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(api.createdPosts[0].reactions).toEqual(['+1', 'white_check_mark', '-1']);
  });

  it('decrements remaining timeout across unauthorized-reaction loop iterations', async () => {
    let t = 0;
    const now = () => t;
    const api = new FakeApi({
      allowedUsers: ['alice'],
      usernames: { 'u-mallory': 'mallory', 'u-alice': 'alice' },
      reactions: [
        { postId: 'post-1', userId: 'u-mallory', emojiName: '+1' },
        { postId: 'post-1', userId: 'u-alice', emojiName: '+1' },
      ],
    });
    const cfg = makeCfg(api, { timeoutMs: 100_000, fakeNow: now });

    // Increment the fake clock between the two waitForReaction calls by hooking the mock
    const origWait = api.waitForReaction.bind(api);
    api.waitForReaction = async (postId, botId, remaining) => {
      t += 30_000;
      return origWait(postId, botId, remaining);
    };

    await handlePermissionWith('Bash', { command: 'ls' }, cfg);
    expect(api.waitForReactionCalls).toHaveLength(2);
    // First call sees full 100s, second call sees 70s remaining.
    expect(api.waitForReactionCalls[0].timeoutMs).toBe(100_000);
    expect(api.waitForReactionCalls[1].timeoutMs).toBe(70_000);
  });

  it('auto-allows the send_file MCP tool without prompting the user', async () => {
    const api = new FakeApi();
    const cfg = makeCfg(api, { initialAllowAll: false });
    const result = await handlePermissionWith(
      'mcp__claude-threads-mcp__send_file',
      { path: '/some/file.png' },
      cfg,
    );
    expect(result.behavior).toBe('allow');
    expect(api.createdPosts).toHaveLength(0); // No approval message posted to thread.
    expect(api.waitForReactionCalls).toHaveLength(0); // No reaction wait.
  });
});

describe('handlePermissionWith — read_post auto-approval', () => {
  it('auto-allows the read_post tool without posting a permission prompt', async () => {
    const api = new FakeApi();
    const cfg = makeCfg(api);
    const result = await handlePermissionWith(
      'mcp__claude-threads-mcp__read_post',
      { url: 'https://example.test/team/pl/abc' },
      cfg,
    );
    expect(result.behavior).toBe('allow');
    expect(api.createdPosts).toHaveLength(0);
    expect(api.waitForReactionCalls).toHaveLength(0);
  });
});

describe('handlePermissionWith — auto-approval for new tools', () => {
  it.each([
    ['mcp__claude-threads-mcp__react_to_post', { url: 'x', emoji: 'x' }],
    ['mcp__claude-threads-mcp__update_own_post', { url: 'x', message: 'x' }],
    ['mcp__claude-threads-mcp__list_thread', { url: 'x' }],
  ] as const)('auto-allows %s without prompting', async (toolName, input) => {
    const api = new FakeApi();
    const cfg = makeCfg(api);
    const result = await handlePermissionWith(toolName, input as Record<string, unknown>, cfg);
    expect(result.behavior).toBe('allow');
    expect(api.createdPosts).toHaveLength(0);
    expect(api.waitForReactionCalls).toHaveLength(0);
  });
});

describe('handlePermissionWith — auto-approval for read_channel_history and search_messages', () => {
  it.each([
    ['mcp__claude-threads-mcp__read_channel_history', { channel_id: 'x' }],
    ['mcp__claude-threads-mcp__search_messages', { query: 'x' }],
    ['mcp__claude-threads-mcp__send_dm', { recipient: 'x', message: 'x' }],
  ] as const)('skips standard prompt for %s (handler runs its own gate)', async (toolName, input) => {
    const api = new FakeApi();
    const cfg = makeCfg(api);
    const result = await handlePermissionWith(toolName, input as Record<string, unknown>, cfg);
    expect(result.behavior).toBe('allow');
    expect(api.createdPosts).toHaveLength(0);
    expect(api.waitForReactionCalls).toHaveLength(0);
  });
});

describe('handlePermissionWith - AskUserQuestion', () => {
  it('auto-allows without posting a duplicate permission prompt', async () => {
    const api = new FakeApi();
    const cfg = makeCfg(api);
    const input = { questions: [{ header: 'Choice', question: 'Red or blue?', options: [] }] };

    const result = await handlePermissionWith('AskUserQuestion', input, cfg);

    expect(result).toEqual({ behavior: 'allow', updatedInput: input });
    // The main bot renders the question UI from the AskUserQuestion tool_use
    // block in the assistant event; the MCP
    // server must not post its own generic prompt for it.
    expect(api.createdPosts).toHaveLength(0);
    expect(api.waitForReactionCalls).toHaveLength(0);
  });
});

describe('handlePermissionWith - decision bridge routing', () => {
  const bridgeCfg = (
    api: FakeApi,
    request: (path: string, req: unknown, timeout: number) => Promise<unknown>
  ) => ({
    ...makeCfg(api),
    decisionBridge: { path: '/tmp/fake-bridge.sock', timeoutMs: 5000, request: request as never },
  });

  it('routes ExitPlanMode through the bridge and returns its decision', async () => {
    const api = new FakeApi();
    const requests: unknown[] = [];
    const cfg = bridgeCfg(api, async (_path, req) => {
      requests.push(req);
      return { behavior: 'allow', updatedInput: { plan: 'p' } };
    });

    const result = await handlePermissionWith('ExitPlanMode', { plan: 'p' }, cfg);

    expect(result.behavior).toBe('allow');
    expect(requests).toEqual([
      { kind: 'plan_approval', toolName: 'ExitPlanMode', input: { plan: 'p' } },
    ]);
    // No generic prompt was posted
    expect(api.createdPosts).toHaveLength(0);
  });

  it('returns a bridge deny for a rejected plan', async () => {
    const api = new FakeApi();
    const cfg = bridgeCfg(api, async () => ({ behavior: 'deny', message: 'The user rejected the plan.' }));

    const result = await handlePermissionWith('ExitPlanMode', { plan: 'p' }, cfg);

    expect(result.behavior).toBe('deny');
    expect(result.message).toContain('rejected');
    expect(api.createdPosts).toHaveLength(0);
  });

  it('routes AskUserQuestion through the bridge, answers riding in updatedInput', async () => {
    const api = new FakeApi();
    const input = { questions: [{ question: 'Red or blue?', header: 'Color', options: [] }] };
    const cfg = bridgeCfg(api, async () => ({
      behavior: 'allow',
      updatedInput: { ...input, answers: { 'Red or blue?': 'Blue' } },
    }));

    const result = await handlePermissionWith('AskUserQuestion', input, cfg);

    expect(result.behavior).toBe('allow');
    expect((result.updatedInput as { answers: unknown }).answers).toEqual({ 'Red or blue?': 'Blue' });
    expect(api.createdPosts).toHaveLength(0);
  });

  it('falls back to the legacy auto-allow when the bridge fails for AskUserQuestion', async () => {
    const api = new FakeApi();
    const input = { questions: [] };
    const cfg = bridgeCfg(api, async () => {
      throw new Error('bridge down');
    });

    const result = await handlePermissionWith('AskUserQuestion', input, cfg);

    // Legacy behavior: auto-allow with unchanged input, no prompt posted
    expect(result).toEqual({ behavior: 'allow', updatedInput: input });
    expect(api.createdPosts).toHaveLength(0);
  });

  it('falls back to the generic prompt when the bridge fails for ExitPlanMode', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '+1' }],
    });
    const cfg = bridgeCfg(api, async () => {
      throw new Error('bridge down');
    });

    const result = await handlePermissionWith('ExitPlanMode', { plan: 'p' }, cfg);

    // Legacy behavior: a prompt was posted and the reaction allowed it
    expect(result.behavior).toBe('allow');
    expect(api.createdPosts).toHaveLength(1);
  });

  it('does not touch the bridge for ordinary tools', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '+1' }],
    });
    let called = 0;
    const cfg = bridgeCfg(api, async () => {
      called++;
      return { behavior: 'deny' };
    });

    const result = await handlePermissionWith('Bash', { command: 'ls' }, cfg);

    expect(called).toBe(0);
    expect(result.behavior).toBe('allow'); // via the normal prompt flow
  });
});

describe('handlePermissionWith - bridge edge cases', () => {
  it('echoes toolInput when a bridge allow carries no updatedInput', async () => {
    const api = new FakeApi();
    const cfg = {
      ...makeCfg(api),
      decisionBridge: {
        path: '/tmp/fake.sock',
        timeoutMs: 5000,
        request: (async () => ({ behavior: 'allow' })) as never,
      },
    };

    const result = await handlePermissionWith('ExitPlanMode', { plan: 'p' }, cfg);

    expect(result.behavior).toBe('allow');
    expect(result.updatedInput).toEqual({ plan: 'p' });
  });

  it('skips the bridge for multiSelect questions (answer format unverified) and auto-allows', async () => {
    const api = new FakeApi();
    let called = 0;
    const input = {
      questions: [
        { question: 'Pick several', header: 'Multi', options: [], multiSelect: true },
      ],
    };
    const cfg = {
      ...makeCfg(api),
      decisionBridge: {
        path: '/tmp/fake.sock',
        timeoutMs: 5000,
        request: (async () => { called++; return { behavior: 'deny' }; }) as never,
      },
    };

    const result = await handlePermissionWith('AskUserQuestion', input, cfg);

    expect(called).toBe(0);
    // Legacy fallback: auto-allow with unchanged input
    expect(result).toEqual({ behavior: 'allow', updatedInput: input });
  });
});

describe('permission prompt notices to the bot (#533, #660)', () => {
  const flushNotices = () => new Promise((resolve) => setTimeout(resolve, 0));
  function recorder() {
    const notices: PromptNotice[] = [];
    return { notices, notifyPrompt: async (n: PromptNotice) => { notices.push(n); } };
  }

  it.each([
    ['+1', 'allowed'],
    ['white_check_mark', 'allowed'],
    ['-1', 'denied'],
    [null, 'timed_out'],
  ] as const)('reports open, then closed after %s with outcome %s and the text on the post', async (emoji, outcome) => {
    const api = new FakeApi({ reactions: [emoji && { postId: 'post-1', userId: 'u-alice', emojiName: emoji }] });
    const { notices, notifyPrompt } = recorder();
    await handlePermissionWith('Bash', { command: 'ls' }, { ...makeCfg(api, { fakeNow: () => 1000 }), notifyPrompt });
    await flushNotices();

    expect(notices).toEqual([
      {
        kind: 'prompt_opened',
        input: {
          postId: 'post-1',
          text: api.createdPosts[0].message,
          options: [
            { reaction: '+1', answer: 'allow', label: 'Allow' },
            { reaction: 'white_check_mark', answer: 'allow_all', label: 'Allow all' },
            { reaction: '-1', answer: 'deny', label: 'Deny' },
          ],
          expiresAt: 121_000,
        },
      },
      { kind: 'prompt_closed', input: { postId: 'post-1', text: api.updatedPosts[0].message, outcome } },
    ]);
  });

  it('does not offer allow_all when the prompt does not', async () => {
    const api = new FakeApi({ reactions: [null] });
    const { notices, notifyPrompt } = recorder();
    await handlePermissionWith('Bash', { command: 'ls' }, { ...makeCfg(api), allowAllReaction: false, notifyPrompt });

    const opened = notices[0] as Extract<PromptNotice, { kind: 'prompt_opened' }>;
    expect(opened.input.options.map((o) => o.reaction)).toEqual(api.createdPosts[0].reactions);
    expect(opened.input.options.map((o) => o.answer)).toEqual(['allow', 'deny']);
  });

  it('decides without waiting for the bot, and closes only after the open was acknowledged', async () => {
    const api = new FakeApi({ reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '+1' }] });
    const kinds: string[] = [];
    let acknowledge: () => void = () => {};
    const notifyPrompt = (n: PromptNotice) => {
      kinds.push(n.kind);
      return new Promise<void>((resolve) => { acknowledge = resolve; });
    };

    const result = await handlePermissionWith('Bash', { command: 'ls' }, { ...makeCfg(api), notifyPrompt });
    await flushNotices();
    expect(result.behavior).toBe('allow');
    expect(kinds).toEqual(['prompt_opened']);

    acknowledge();
    await flushNotices();
    expect(kinds).toEqual(['prompt_opened', 'prompt_closed']);
  });

  it('closes the prompt as cancelled when waiting for the reaction fails', async () => {
    const api = new FakeApi();
    api.waitForReaction = async () => { throw new Error('socket gone'); };
    const { notices, notifyPrompt } = recorder();
    const result = await handlePermissionWith('Bash', { command: 'ls' }, { ...makeCfg(api), notifyPrompt });
    await flushNotices();

    expect(result.behavior).toBe('deny');
    expect(notices[1]).toMatchObject({ kind: 'prompt_closed', input: { outcome: 'cancelled' } });
  });

  it('stays silent when no prompt is posted', async () => {
    const { notices, notifyPrompt } = recorder();
    await handlePermissionWith('Bash', { command: 'ls' }, { ...makeCfg(new FakeApi(), { initialAllowAll: true }), notifyPrompt });
    expect(notices).toHaveLength(0);
  });
});
