import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { handlePermissionWith, type PermissionHandlerConfig } from './permission-prompt.js';
import { handleAgentToolWith } from './tools/agent-features.js';
import { handleListThreadWith, listThreadInputSchema, type ListThreadHandlerConfig } from './tools/list-thread.js';
import { handleReactToPostWith, type ReactToPostHandlerConfig } from './tools/react-to-post.js';
import {
  handleReadChannelHistoryWith,
  readChannelHistoryInputSchema,
  type ReadChannelHistoryHandlerConfig,
} from './tools/read-channel-history.js';
import { handleReadPostWith, readPostInputSchema, type ReadPostHandlerConfig } from './tools/read-post.js';
import {
  handleSearchMessagesWith,
  searchMessagesInputSchema,
  type SearchMessagesHandlerConfig,
} from './tools/search-messages.js';
import { handleSendDmWith, type SendDmHandlerConfig } from './tools/send-dm.js';
import { handleSendFileWith, type SendFileHandlerConfig } from './tools/send-file.js';
import { handleUpdateOwnPostWith, type UpdateOwnPostHandlerConfig } from './tools/update-own-post.js';
import type { PromptNotice } from './decision-bridge.js';
import { z } from 'zod';
import type { McpPlatformApi, McpPost, ReactionEvent } from '../platform/mcp-platform-api.js';
import type { PlatformFormatter } from '../platform/formatter.js';

// =============================================================================
// Test fakes
// =============================================================================

class FakeFormatter implements Partial<PlatformFormatter> {
  formatBold(text: string): string { return `**${text}**`; }
  formatItalic(text: string): string { return `*${text}*`; }
  formatCode(text: string): string { return `\`${text}\``; }
  formatCodeBlock(text: string, lang?: string): string { return `\`\`\`${lang ?? ''}\n${text}\n\`\`\``; }
  formatStrikethrough(text: string): string { return `~~${text}~~`; }
  formatLink(text: string, url: string): string { return `[${text}](${url})`; }
  formatUserMention(username: string): string { return `@${username}`; }
  formatChannelMention(name: string): string { return `#${name}`; }
  formatHeading(text: string): string { return `# ${text}`; }
  formatListItem(text: string): string { return `- ${text}`; }
  formatNumberedListItem(n: number, text: string): string { return `${n}. ${text}`; }
  formatBlockquote(text: string): string { return `> ${text}`; }
  formatHorizontalRule(): string { return '---'; }
  formatTable(): string { return ''; }
  formatEmoji(name: string): string { return `:${name}:`; }
  escape(text: string): string { return text; }
  escapeText(text: string): string { return text; }
  unescape(text: string): string { return text; }
}

interface FakeApiOptions {
  allowedUsers?: string[];
  usernames?: Record<string, string | null>; // userId -> username
  reactions?: Array<ReactionEvent | null>;   // queue of reactions to return; null = timeout
  botUserId?: string;
  postId?: string;
  createPostShouldThrow?: boolean;
  getBotUserIdShouldThrow?: boolean;
}

class FakeApi implements McpPlatformApi {
  public createdPosts: Array<{ message: string; reactions: string[]; threadId?: string }> = [];
  public updatedPosts: Array<{ postId: string; message: string }> = [];
  public waitForReactionCalls: Array<{ postId: string; botUserId: string; timeoutMs: number }> = [];

  private readonly formatter = new FakeFormatter() as unknown as PlatformFormatter;
  private readonly allowedUsers: Set<string>;
  private readonly usernames: Record<string, string | null>;
  private readonly reactions: Array<ReactionEvent | null>;
  private readonly botUserId: string;
  private readonly postId: string;
  private readonly createPostShouldThrow: boolean;
  private readonly getBotUserIdShouldThrow: boolean;

  constructor(opts: FakeApiOptions = {}) {
    this.allowedUsers = new Set(opts.allowedUsers ?? ['alice']);
    this.usernames = opts.usernames ?? { 'u-alice': 'alice' };
    this.reactions = [...(opts.reactions ?? [])];
    this.botUserId = opts.botUserId ?? 'bot-1';
    this.postId = opts.postId ?? 'post-1';
    this.createPostShouldThrow = opts.createPostShouldThrow ?? false;
    this.getBotUserIdShouldThrow = opts.getBotUserIdShouldThrow ?? false;
  }

  getFormatter(): PlatformFormatter { return this.formatter; }
  async getBotUserId(): Promise<string> {
    if (this.getBotUserIdShouldThrow) throw new Error('bot-id-boom');
    return this.botUserId;
  }
  async getUsername(userId: string): Promise<string | null> {
    return userId in this.usernames ? this.usernames[userId] : null;
  }
  isUserAllowed(username: string): boolean { return this.allowedUsers.has(username); }

  async createInteractivePost(message: string, reactions: string[], threadId?: string) {
    if (this.createPostShouldThrow) throw new Error('create-boom');
    this.createdPosts.push({ message, reactions, threadId });
    return { id: this.postId };
  }

  async updatePost(postId: string, message: string): Promise<void> {
    this.updatedPosts.push({ postId, message });
  }

  async waitForReaction(postId: string, botUserId: string, timeoutMs: number): Promise<ReactionEvent | null> {
    this.waitForReactionCalls.push({ postId, botUserId, timeoutMs });
    if (this.reactions.length === 0) return null;
    return this.reactions.shift()!;
  }

  // Outbound file upload — overridden per-test via uploadFileImpl.
  public uploadFileCalls: Array<{ filePath: string; threadId: string; options?: { caption?: string; filename?: string } }> = [];
  public uploadFileImpl: ((filePath: string, threadId: string, options?: { caption?: string; filename?: string }) => Promise<{ postId: string }>) | undefined;
  uploadFile = async (filePath: string, threadId: string, options?: { caption?: string; filename?: string }) => {
    this.uploadFileCalls.push({ filePath, threadId, options });
    if (this.uploadFileImpl) return this.uploadFileImpl(filePath, threadId, options);
    return { postId: 'mock-post-id' };
  };

  // Post / thread reads — overridden per-test via readPostImpl / readThreadImpl.
  public readPostCalls: string[] = [];
  public readThreadCalls: Array<{ rootId: string; limit?: number }> = [];
  public readPostImpl: ((postId: string) => Promise<McpPost | null>) | undefined;
  public readThreadImpl: ((rootId: string, options?: { limit?: number }) => Promise<McpPost[]>) | undefined;
  readPost = async (postId: string) => {
    this.readPostCalls.push(postId);
    if (this.readPostImpl) return this.readPostImpl(postId);
    return null;
  };
  readThread = async (rootId: string, options?: { limit?: number }) => {
    this.readThreadCalls.push({ rootId, limit: options?.limit });
    if (this.readThreadImpl) return this.readThreadImpl(rootId, options);
    return [];
  };

  // Reactions — overridden per-test via addReactionImpl.
  public addReactionCalls: Array<{ postId: string; emojiName: string }> = [];
  public addReactionImpl: ((postId: string, emojiName: string) => Promise<void>) | undefined;
  addReaction = async (postId: string, emojiName: string) => {
    this.addReactionCalls.push({ postId, emojiName });
    if (this.addReactionImpl) return this.addReactionImpl(postId, emojiName);
  };

  // Channel history / info / search — overridden per-test.
  public readChannelHistoryCalls: Array<{ channelId: string; limit?: number }> = [];
  public getChannelInfoCalls: string[] = [];
  public searchMessagesCalls: Array<{ query: string; limit?: number }> = [];
  public readChannelHistoryImpl: ((channelId: string, options?: { limit?: number }) => Promise<McpPost[] | null>) | undefined;
  public getChannelInfoImpl: ((channelId: string) => Promise<{ id: string; channelType: 'public' | 'private' } | null>) | undefined;
  public searchMessagesImpl: ((query: string, options?: { limit?: number }) => Promise<McpPost[] | null>) | undefined;
  readChannelHistory = async (channelId: string, options?: { limit?: number }) => {
    this.readChannelHistoryCalls.push({ channelId, limit: options?.limit });
    if (this.readChannelHistoryImpl) return this.readChannelHistoryImpl(channelId, options);
    return [];
  };
  getChannelInfo = async (channelId: string) => {
    this.getChannelInfoCalls.push(channelId);
    if (this.getChannelInfoImpl) return this.getChannelInfoImpl(channelId);
    return null;
  };
  searchMessages = async (query: string, options?: { limit?: number }) => {
    this.searchMessagesCalls.push({ query, limit: options?.limit });
    if (this.searchMessagesImpl) return this.searchMessagesImpl(query, options);
    return [];
  };

  // send_dm hooks.
  public getChannelMembersCalls: string[] = [];
  public resolveRecipientCalls: string[] = [];
  public sendDirectMessageCalls: Array<{ recipientUserId: string; message: string }> = [];
  public getChannelMembersImpl: ((channelId: string) => Promise<string[] | null>) | undefined;
  public resolveRecipientImpl: ((recipient: string) => Promise<{ id: string; username: string | null } | null>) | undefined;
  public sendDirectMessageImpl: ((recipientUserId: string, message: string) => Promise<{ postId: string }>) | undefined;
  getChannelMembers = async (channelId: string) => {
    this.getChannelMembersCalls.push(channelId);
    if (this.getChannelMembersImpl) return this.getChannelMembersImpl(channelId);
    return [];
  };
  resolveRecipient = async (recipient: string) => {
    this.resolveRecipientCalls.push(recipient);
    if (this.resolveRecipientImpl) return this.resolveRecipientImpl(recipient);
    return null;
  };
  sendDirectMessage = async (recipientUserId: string, message: string) => {
    this.sendDirectMessageCalls.push({ recipientUserId, message });
    if (this.sendDirectMessageImpl) return this.sendDirectMessageImpl(recipientUserId, message);
    return { postId: 'dm-post-1' };
  };
}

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

// =============================================================================
// Tests
// =============================================================================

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

describe('handleAgentToolWith', () => {
  it('forwards the action over the bridge and passes the response through', async () => {
    const calls: unknown[] = [];
    const result = await handleAgentToolWith('remember_fact', { text: 'a fact' }, {
      bridgePath: '/tmp/b.sock',
      request: async (path, req, timeout) => {
        calls.push([path, req, timeout]);
        return { ok: true, result: { status: 'saved' } };
      },
    });
    expect(result).toEqual({ ok: true, result: { status: 'saved' } });
    expect(calls).toEqual([[
      '/tmp/b.sock',
      { kind: 'agent_action', action: 'remember_fact', input: { text: 'a fact' } },
      15_000,
    ]]);
  });

  it('degrades a bridge failure to { ok: false } instead of throwing', async () => {
    const result = await handleAgentToolWith('propose_routine', {}, {
      bridgePath: '/tmp/b.sock',
      request: async () => { throw new Error('socket gone'); },
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('socket gone');
    expect(result.reason).toContain('propose_routine');
  });
});

describe('handleSendFileWith', () => {
  let root: string;
  let allowedRoot: string;
  let okFile: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'send-file-test-')));
    allowedRoot = join(root, 'session');
    await mkdir(allowedRoot, { recursive: true });
    okFile = join(allowedRoot, 'screenshot.png');
    await writeFile(okFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function makeSendFileCfg(api: FakeApi, overrides: Partial<SendFileHandlerConfig> = {}): SendFileHandlerConfig {
    return {
      api,
      threadId: 'THREAD',
      enabled: true,
      allowedRoots: [allowedRoot],
      maxBytes: 10 * 1024 * 1024,
      ...overrides,
    };
  }

  it('uploads a valid file and returns the post id', async () => {
    const api = new FakeApi();
    api.uploadFileImpl = async () => ({ postId: 'POST-123' });
    const result = await handleSendFileWith({ path: okFile, caption: 'look' }, makeSendFileCfg(api));
    expect(result).toEqual({ ok: true, postId: 'POST-123' });
    expect(api.uploadFileCalls).toHaveLength(1);
    expect(api.uploadFileCalls[0].threadId).toBe('THREAD');
    expect(api.uploadFileCalls[0].options?.caption).toBe('look');
    expect(api.uploadFileCalls[0].options?.filename).toBe('screenshot.png');
  });

  it('returns ok:false when feature disabled, without calling uploadFile', async () => {
    const api = new FakeApi();
    const result = await handleSendFileWith({ path: okFile }, makeSendFileCfg(api, { enabled: false }));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/disabled/i);
    expect(api.uploadFileCalls).toHaveLength(0);
  });

  it('returns ok:false when threadId is missing', async () => {
    const api = new FakeApi();
    const result = await handleSendFileWith({ path: okFile }, makeSendFileCfg(api, { threadId: '' }));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/thread/i);
  });

  it('returns ok:false when no allowed roots configured', async () => {
    const api = new FakeApi();
    const result = await handleSendFileWith({ path: okFile }, makeSendFileCfg(api, { allowedRoots: [] }));
    expect(result.ok).toBe(false);
    expect(api.uploadFileCalls).toHaveLength(0);
  });

  it('rejects a path outside the allowed root', async () => {
    const api = new FakeApi();
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'sneak');
    const result = await handleSendFileWith({ path: outside }, makeSendFileCfg(api));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/outside/i);
    expect(api.uploadFileCalls).toHaveLength(0);
  });

  it('returns ok:false when the platform does not implement uploadFile', async () => {
    const api = new FakeApi();
    // Simulate a platform that doesn't support uploads by removing the method.
    (api as unknown as { uploadFile: unknown }).uploadFile = undefined;
    const result = await handleSendFileWith({ path: okFile }, makeSendFileCfg(api));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not support/i);
  });

  it('surfaces upload errors as ok:false with the error message', async () => {
    const api = new FakeApi();
    api.uploadFileImpl = async () => {
      throw new Error('Mattermost 413 file too large');
    };
    const result = await handleSendFileWith({ path: okFile }, makeSendFileCfg(api));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/413.*file too large/);
  });

  it('passes the realpath-resolved path to uploadFile (symlink case)', async () => {
    // Symlink inside the allowed root pointing at okFile — resolved path
    // should be okFile, not the symlink path. Otherwise an attacker could
    // craft a symlink chain that the validator approves but the upload
    // re-reads through.
    const { symlink } = await import('fs/promises');
    const link = join(allowedRoot, 'link.png');
    await symlink(okFile, link);
    const api = new FakeApi();
    api.uploadFileImpl = async () => ({ postId: 'P' });
    await handleSendFileWith({ path: link }, makeSendFileCfg(api));
    expect(api.uploadFileCalls[0].filePath).toBe(okFile);
  });
});

// =============================================================================
// handleReadPostWith — read_post MCP tool
// =============================================================================

const PLATFORM_URL = 'https://chat.example.test';
const POST_ID = 'a'.repeat(26);
const REPLY_ID = 'b'.repeat(26);

function makeReadPostCfg(api: FakeApi, overrides: Partial<ReadPostHandlerConfig> = {}): ReadPostHandlerConfig {
  return {
    api,
    platformUrl: PLATFORM_URL,
    platformType: 'mattermost',
    channelId: 'C-default',
    ...overrides,
  };
}

function fakePost(overrides: Partial<McpPost> = {}): McpPost {
  return {
    id: POST_ID,
    channelId: 'C-default',
    userId: 'u-1',
    username: 'alice',
    message: 'hello world',
    createAt: 1_000,
    threadRootId: undefined,
    ...overrides,
  };
}

describe('handleReadPostWith', () => {
  it('returns formatted markdown for a valid permalink on success', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost();
    const result = await handleReadPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}` },
      makeReadPostCfg(api),
    );
    expect(result.ok).toBe(true);
    expect(result.content).toContain('@alice');
    expect(result.content).toContain('> hello world');
    expect(api.readPostCalls).toEqual([POST_ID]);
    expect(api.readThreadCalls).toEqual([]); // no include_thread, no thread call
  });

  it('returns a friendly error for a URL on a different host', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost();
    const result = await handleReadPostWith(
      { url: `https://other.example.test/digilab/pl/${POST_ID}` },
      makeReadPostCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/can only follow links on its own instance/);
    expect(api.readPostCalls).toEqual([]); // never even attempted to fetch
  });

  it('returns a friendly error when the URL is not a permalink', async () => {
    const api = new FakeApi();
    const result = await handleReadPostWith(
      { url: `${PLATFORM_URL}/digilab/channels/town-square` },
      makeReadPostCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/not a Mattermost permalink/);
  });

  it('returns not-found when the post does not exist or is inaccessible', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => null;
    const result = await handleReadPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}` },
      makeReadPostCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/post not found.*does not have access/);
  });

  it('refuses to operate on unsupported platforms', async () => {
    const api = new FakeApi();
    const result = await handleReadPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}` },
      makeReadPostCfg(api, { platformType: 'discord' }),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/not supported on platform 'discord'/);
  });

  it('errors when platform URL is unconfigured', async () => {
    const api = new FakeApi();
    const result = await handleReadPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}` },
      makeReadPostCfg(api, { platformUrl: '' }),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/platform URL not configured/);
  });

  it('errors when channelId is unconfigured (Mattermost)', async () => {
    const api = new FakeApi();
    const result = await handleReadPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}` },
      makeReadPostCfg(api, { channelId: '' }),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/platform channel not configured/);
    // Must short-circuit: never call the API when the channel isn't set.
    expect(api.readPostCalls).toEqual([]);
  });

  it('returns wrong-channel when the resolved post is in another (private) channel', async () => {
    // Bot is on 'C-default' (set by makeReadPostCfg). The fetched post
    // claims to be in 'C-elsewhere' with no channelType (treated as private).
    // The handler must surface that as a distinct error string, not as a
    // generic "not found." Public channels on the same instance are in
    // scope (covered separately); this test specifically exercises the
    // private-channel rejection path.
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost({ channelId: 'C-elsewhere' });
    const result = await handleReadPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}` },
      makeReadPostCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/private channel/);
    // The error string must not say "not found" for this case.
    expect(result.reason).not.toMatch(/not found/);
  });

  it('fetches the thread when include_thread is true and renders it', async () => {
    const api = new FakeApi();
    const post = fakePost();
    const reply = fakePost({ id: REPLY_ID, username: 'bob', message: 'second', createAt: 2_000, threadRootId: POST_ID });
    api.readPostImpl = async () => post;
    api.readThreadImpl = async () => [post, reply];
    const result = await handleReadPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, include_thread: true },
      makeReadPostCfg(api),
    );
    expect(result.ok).toBe(true);
    expect(result.content).toContain('Thread context (2 messages)');
    expect(result.content).toContain('@alice ← linked post');
    expect(result.content).toContain('@bob');
    expect(api.readThreadCalls).toEqual([{ rootId: POST_ID, limit: 20 }]);
  });

  it('caps max_messages at MAX_THREAD_LIMIT', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost();
    api.readThreadImpl = async () => [];
    await handleReadPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, include_thread: true, max_messages: 999 },
      makeReadPostCfg(api),
    );
    expect(api.readThreadCalls[0].limit).toBe(50);
  });

  it('uses readPost on the API exactly once per call', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost();
    await handleReadPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}` },
      makeReadPostCfg(api),
    );
    expect(api.readPostCalls).toHaveLength(1);
  });
});

// =============================================================================
// handleReadPostWith — Slack
// =============================================================================

const SLACK_CHANNEL = 'C0123456789';
const SLACK_TS = '1234567890.123456';
const SLACK_PERMALINK = `https://acme.slack.com/archives/${SLACK_CHANNEL}/p1234567890123456`;

describe('handleReadPostWith — Slack', () => {
  function makeSlackCfg(api: FakeApi, overrides: Partial<ReadPostHandlerConfig> = {}): ReadPostHandlerConfig {
    return {
      api,
      platformUrl: '',
      platformType: 'slack',
      channelId: SLACK_CHANNEL,
      ...overrides,
    };
  }

  function fakeSlackPost(overrides: Partial<McpPost> = {}): McpPost {
    return {
      id: SLACK_TS,
      channelId: SLACK_CHANNEL,
      userId: 'U-1',
      username: 'alice',
      message: 'hello slack',
      createAt: 1_234_567_890_123,
      threadRootId: undefined,
      ...overrides,
    };
  }

  it('returns formatted markdown for a valid Slack permalink', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakeSlackPost();
    const result = await handleReadPostWith({ url: SLACK_PERMALINK }, makeSlackCfg(api));
    expect(result.ok).toBe(true);
    expect(result.content).toContain('Slack message by @alice');
    expect(result.content).toContain('> hello slack');
    // Slack handler doesn't pass expectedChannelId — the resolver gates on
    // channel before the API call, and conversations.history is already
    // channel-scoped via the `channel` param. See McpPlatformApi.readPost.
    expect(api.readPostCalls).toEqual([SLACK_TS]);
  });

  it('errors when the URL is for a different channel', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakeSlackPost();
    const result = await handleReadPostWith({ url: SLACK_PERMALINK }, makeSlackCfg(api, { channelId: 'C-OTHER' }));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/different channel/);
    expect(api.readPostCalls).toEqual([]);
  });

  it('errors when the URL is not a Slack permalink', async () => {
    const api = new FakeApi();
    const result = await handleReadPostWith(
      { url: 'https://acme.slack.com/messages/abc/123' },
      makeSlackCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/not a Slack permalink/);
  });

  it('errors when the URL is for a non-Slack host', async () => {
    const api = new FakeApi();
    const result = await handleReadPostWith(
      { url: `https://other.example.test/archives/${SLACK_CHANNEL}/p1234567890123456` },
      makeSlackCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/not a Slack permalink/);
  });

  it('returns not-found when the post is missing', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => null;
    const result = await handleReadPostWith({ url: SLACK_PERMALINK }, makeSlackCfg(api));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/message not found/);
  });

  it('errors when channelId is unconfigured', async () => {
    const api = new FakeApi();
    const result = await handleReadPostWith({ url: SLACK_PERMALINK }, makeSlackCfg(api, { channelId: '' }));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/platform channel not configured/);
  });

  it('passes the URL thread_ts as the thread root when include_thread is true', async () => {
    const api = new FakeApi();
    // URL: a reply (p1234567890123457) with thread_ts pointing at the parent.
    const replyTs = '1234567890.123457';
    const post = fakeSlackPost({ id: replyTs, threadRootId: SLACK_TS });
    api.readPostImpl = async () => post;
    api.readThreadImpl = async () => [post];
    const url = `https://acme.slack.com/archives/${SLACK_CHANNEL}/p1234567890123457?thread_ts=${SLACK_TS}&cid=${SLACK_CHANNEL}`;
    await handleReadPostWith({ url, include_thread: true }, makeSlackCfg(api));
    expect(api.readThreadCalls[0].rootId).toBe(SLACK_TS);
  });
});

// =============================================================================
// read_post auto-approval
// =============================================================================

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

// =============================================================================
// handleReactToPostWith — react_to_post MCP tool
// =============================================================================

function makeReactCfg(api: FakeApi, overrides: Partial<ReactToPostHandlerConfig> = {}): ReactToPostHandlerConfig {
  return {
    api,
    platformUrl: PLATFORM_URL,
    platformType: 'mattermost',
    channelId: 'C-default',
    sessionThreadId: 'session-thread-1',
    ...overrides,
  };
}

describe('handleReactToPostWith', () => {
  it('reacts to a post in the bot channel', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost(); // post is in C-default
    const result = await handleReactToPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, emoji: 'white_check_mark' },
      makeReactCfg(api),
    );
    expect(result).toEqual({ ok: true });
    expect(api.addReactionCalls).toEqual([{ postId: POST_ID, emojiName: 'white_check_mark' }]);
  });

  it('reacts to a post in a public channel on the same instance', async () => {
    // The scope rule allows reacting to public-channel posts even if they're
    // not in the bot's channel. This test fails if the scope predicate is
    // tightened to "bot channel only."
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost({ channelId: 'C-public', channelType: 'public' });
    const result = await handleReactToPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, emoji: 'eyes' },
      makeReactCfg(api),
    );
    expect(result.ok).toBe(true);
    expect(api.addReactionCalls).toHaveLength(1);
  });

  it('refuses to react to a post in a private channel that is not the bot channel', async () => {
    // RED test: this fails if the wrong-channel guard inside resolvePostFromUrl
    // is removed. The post is in C-elsewhere with channelType='private', so
    // the resolver must surface wrong-channel and the handler must short-circuit.
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost({ channelId: 'C-elsewhere', channelType: 'private' });
    const result = await handleReactToPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, emoji: '+1' },
      makeReactCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/private channel/);
    expect(api.addReactionCalls).toHaveLength(0);
  });

  it('refuses an emoji name that fails the safety regex', async () => {
    // RED test: if the emoji shape check is removed, garbage like a URL would
    // reach the platform API. The emoji set itself is platform-specific so we
    // don't validate against it, but we do gate on shape.
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost();
    const result = await handleReactToPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, emoji: 'https://evil.test/x' },
      makeReactCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/invalid emoji/);
    expect(api.addReactionCalls).toHaveLength(0);
  });

  it('returns ok:false when the platform does not support reactions', async () => {
    const api = new FakeApi();
    (api as unknown as { addReaction: unknown }).addReaction = undefined;
    const result = await handleReactToPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, emoji: '+1' },
      makeReactCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not support/);
  });

  it('surfaces platform errors as ok:false', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost();
    api.addReactionImpl = async () => { throw new Error('emoji not found'); };
    const result = await handleReactToPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, emoji: 'nonexistent_emoji' },
      makeReactCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/emoji not found/);
  });

  it('rejects URLs from a different host', async () => {
    const api = new FakeApi();
    const result = await handleReactToPostWith(
      { url: `https://other.example.test/team/pl/${POST_ID}`, emoji: '+1' },
      makeReactCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(api.readPostCalls).toHaveLength(0);
    expect(api.addReactionCalls).toHaveLength(0);
  });

  it('without a url, reacts to the most recent message in the session thread', async () => {
    // RED test: fails if the no-url path reacts to thread.at(0) (the root)
    // instead of thread.at(-1) (the latest reply) — exactly the bug #422 was
    // about, just moved server-side instead of via a per-message permalink.
    const api = new FakeApi();
    const root = fakePost({ id: 'root-post' });
    const latest = fakePost({ id: 'latest-post' });
    api.readThreadImpl = async () => [root, latest];
    const result = await handleReactToPostWith(
      { emoji: 'eyes' },
      makeReactCfg(api),
    );
    expect(result).toEqual({ ok: true });
    expect(api.readThreadCalls).toEqual([{ rootId: 'session-thread-1', limit: undefined }]);
    expect(api.addReactionCalls).toEqual([{ postId: 'latest-post', emojiName: 'eyes' }]);
    expect(api.readPostCalls).toHaveLength(0); // no permalink to resolve
  });

  it('without a url, fails gracefully when there is no session thread', async () => {
    const api = new FakeApi();
    const result = await handleReactToPostWith(
      { emoji: 'eyes' },
      makeReactCfg(api, { sessionThreadId: '' }),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no session thread/);
    expect(api.addReactionCalls).toHaveLength(0);
  });

  it('without a url, fails gracefully when the session thread is empty', async () => {
    const api = new FakeApi();
    api.readThreadImpl = async () => [];
    const result = await handleReactToPostWith(
      { emoji: 'eyes' },
      makeReactCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/empty/);
    expect(api.addReactionCalls).toHaveLength(0);
  });
});

describe('handleReactToPostWith — Slack', () => {
  function makeSlackReactCfg(api: FakeApi, overrides: Partial<ReactToPostHandlerConfig> = {}): ReactToPostHandlerConfig {
    return {
      api,
      platformUrl: '',
      platformType: 'slack',
      channelId: SLACK_CHANNEL,
      sessionThreadId: 'session-thread-1',
      ...overrides,
    };
  }

  it('reacts to a Slack post in the bot channel', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => ({
      id: SLACK_TS,
      channelId: SLACK_CHANNEL,
      userId: 'U-1',
      username: 'alice',
      message: 'hello',
      createAt: 1_234_567_890_123,
    });
    const result = await handleReactToPostWith(
      { url: SLACK_PERMALINK, emoji: 'eyes' },
      makeSlackReactCfg(api),
    );
    expect(result.ok).toBe(true);
    expect(api.addReactionCalls).toEqual([{ postId: SLACK_TS, emojiName: 'eyes' }]);
  });

  it('refuses Slack permalinks for a different channel', async () => {
    const api = new FakeApi();
    const result = await handleReactToPostWith(
      { url: SLACK_PERMALINK, emoji: '+1' },
      makeSlackReactCfg(api, { channelId: 'C-OTHER' }),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/different channel/);
    expect(api.readPostCalls).toHaveLength(0);
    expect(api.addReactionCalls).toHaveLength(0);
  });
});

// =============================================================================
// handleUpdateOwnPostWith — update_own_post MCP tool
// =============================================================================

const BOT_USER_ID = 'bot-1';

function makeUpdateCfg(api: FakeApi, overrides: Partial<UpdateOwnPostHandlerConfig> = {}): UpdateOwnPostHandlerConfig {
  return {
    api,
    platformUrl: PLATFORM_URL,
    platformType: 'mattermost',
    channelId: 'C-default',
    ...overrides,
  };
}

describe('handleUpdateOwnPostWith', () => {
  it('updates a post the bot itself authored', async () => {
    const api = new FakeApi(); // bot id defaults to 'bot-1'
    api.readPostImpl = async () => fakePost({ userId: BOT_USER_ID });
    const result = await handleUpdateOwnPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, message: 'updated' },
      makeUpdateCfg(api),
    );
    expect(result).toEqual({ ok: true });
    expect(api.updatedPosts).toEqual([{ postId: POST_ID, message: 'updated' }]);
  });

  it('refuses to update a post authored by someone else', async () => {
    // RED test: this fails if the author check is removed. The handler MUST
    // verify post.userId === botUserId before calling updatePost — otherwise
    // Claude could rewrite anyone's message via a permalink.
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost({ userId: 'u-victim' });
    const result = await handleUpdateOwnPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, message: 'malicious rewrite' },
      makeUpdateCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/only edit posts authored by the bot/);
    expect(api.updatedPosts).toHaveLength(0);
  });

  it('refuses an empty message', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost({ userId: BOT_USER_ID });
    const result = await handleUpdateOwnPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, message: '' },
      makeUpdateCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/non-empty/);
    expect(api.updatedPosts).toHaveLength(0);
  });

  it('rejects URLs in a different (private) channel before checking authorship', async () => {
    // Scope check must run first: a permalink to a private channel the bot
    // isn't in should fail with the channel reason, not leak any "you're not
    // the author" detail about a post the user can't see anyway.
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost({
      channelId: 'C-elsewhere',
      channelType: 'private',
      userId: BOT_USER_ID,
    });
    const result = await handleUpdateOwnPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, message: 'hi' },
      makeUpdateCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/private channel/);
    expect(api.updatedPosts).toHaveLength(0);
  });

  it('surfaces platform errors during updatePost', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost({ userId: BOT_USER_ID });
    // Patch updatePost to throw.
    api.updatePost = async () => { throw new Error('post too old to edit'); };
    const result = await handleUpdateOwnPostWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}`, message: 'updated' },
      makeUpdateCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/post too old/);
  });
});

// =============================================================================
// handleListThreadWith — list_thread MCP tool
// =============================================================================

function makeListThreadCfg(api: FakeApi, overrides: Partial<ListThreadHandlerConfig> = {}): ListThreadHandlerConfig {
  return {
    api,
    platformUrl: PLATFORM_URL,
    platformType: 'mattermost',
    channelId: 'C-default',
    sessionThreadId: 'session-thread-1',
    ...overrides,
  };
}

describe('handleListThreadWith', () => {
  it('reads the current session thread when no URL is given', async () => {
    const api = new FakeApi();
    api.readThreadImpl = async () => [
      fakePost({ id: 'a'.repeat(26), username: 'alice', message: 'first' }),
      fakePost({ id: 'b'.repeat(26), username: 'bob', message: 'second' }),
    ];
    const result = await handleListThreadWith({}, makeListThreadCfg(api));
    expect(result.ok).toBe(true);
    expect(result.content).toContain('Thread (2 messages)');
    expect(result.content).toContain('@alice');
    expect(result.content).toContain('> first');
    expect(result.content).toContain('@bob');
    expect(api.readThreadCalls).toEqual([{ rootId: 'session-thread-1', limit: 20 }]);
    expect(api.readPostCalls).toHaveLength(0); // No URL → no permalink resolve
  });

  it('reads the thread containing a permalinked post', async () => {
    const api = new FakeApi();
    const linked = fakePost({ threadRootId: 'root-1' });
    api.readPostImpl = async () => linked;
    api.readThreadImpl = async () => [linked];
    await handleListThreadWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}` },
      makeListThreadCfg(api),
    );
    // Used the post's threadRootId, not the session thread.
    expect(api.readThreadCalls).toEqual([{ rootId: 'root-1', limit: 20 }]);
  });

  it('uses the post id as root when the linked post is top-level', async () => {
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost({ threadRootId: undefined });
    api.readThreadImpl = async () => [];
    await handleListThreadWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}` },
      makeListThreadCfg(api),
    );
    expect(api.readThreadCalls[0].rootId).toBe(POST_ID);
  });

  it('refuses a permalinked URL in a private channel that is not the bot channel', async () => {
    // RED test: scope check must run before readThread is called.
    const api = new FakeApi();
    api.readPostImpl = async () => fakePost({ channelId: 'C-elsewhere', channelType: 'private' });
    const result = await handleListThreadWith(
      { url: `${PLATFORM_URL}/digilab/pl/${POST_ID}` },
      makeListThreadCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/private channel/);
    expect(api.readThreadCalls).toHaveLength(0);
  });

  it('caps max_messages at MAX_THREAD_LIMIT', async () => {
    const api = new FakeApi();
    api.readThreadImpl = async () => [];
    await handleListThreadWith({ max_messages: 999 }, makeListThreadCfg(api));
    expect(api.readThreadCalls[0].limit).toBe(50);
  });

  it('returns a friendly result for an empty thread', async () => {
    const api = new FakeApi();
    api.readThreadImpl = async () => [];
    const result = await handleListThreadWith({}, makeListThreadCfg(api));
    expect(result.ok).toBe(true);
    expect(result.content).toMatch(/empty|could not be read/);
  });

  it('errors when no URL and no session thread is available', async () => {
    const api = new FakeApi();
    const result = await handleListThreadWith({}, makeListThreadCfg(api, { sessionThreadId: '' }));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no session thread/);
  });

  it('returns ok:false when the platform does not support reading threads', async () => {
    const api = new FakeApi();
    (api as unknown as { readThread: unknown }).readThread = undefined;
    const result = await handleListThreadWith({}, makeListThreadCfg(api));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not support/);
  });
});

// =============================================================================
// handleReadChannelHistoryWith — read_channel_history MCP tool
// =============================================================================

const MM_BOT_CHANNEL = 'a'.repeat(26);
const MM_OTHER_CHANNEL = 'b'.repeat(26);
const MM_INVALID_CHANNEL = 'not-a-real-channel-id';

function makeReadChannelHistoryCfg(
  api: FakeApi,
  overrides: Partial<ReadChannelHistoryHandlerConfig> = {},
): ReadChannelHistoryHandlerConfig {
  return {
    api,
    platformType: 'mattermost',
    botChannelId: MM_BOT_CHANNEL,
    ...overrides,
  };
}

describe('handleReadChannelHistoryWith — Mattermost', () => {
  it('reads recent messages from the bot channel without a getChannelInfo lookup', async () => {
    // Bot channel is always in scope, so we should never need to call
    // getChannelInfo on it. Verifies the short-circuit in isChannelInScope.
    const api = new FakeApi();
    api.readChannelHistoryImpl = async () => [
      fakePost({ id: 'a'.repeat(26), username: 'alice', message: 'first', channelId: MM_BOT_CHANNEL }),
      fakePost({ id: 'b'.repeat(26), username: 'bob', message: 'second', channelId: MM_BOT_CHANNEL }),
    ];
    const result = await handleReadChannelHistoryWith(
      { channel_id: MM_BOT_CHANNEL },
      makeReadChannelHistoryCfg(api),
    );
    expect(result.ok).toBe(true);
    expect(result.content).toContain('@alice');
    expect(result.content).toContain('> first');
    expect(api.readChannelHistoryCalls).toEqual([{ channelId: MM_BOT_CHANNEL, limit: 20 }]);
    expect(api.getChannelInfoCalls).toEqual([]);
  });

  it('reads from a public channel after a successful scope check', async () => {
    const api = new FakeApi();
    api.getChannelInfoImpl = async () => ({ id: MM_OTHER_CHANNEL, channelType: 'public' });
    api.readChannelHistoryImpl = async () => [
      fakePost({ id: 'c'.repeat(26), username: 'carol', message: 'in another channel', channelId: MM_OTHER_CHANNEL }),
    ];
    const result = await handleReadChannelHistoryWith(
      { channel_id: MM_OTHER_CHANNEL },
      makeReadChannelHistoryCfg(api),
    );
    expect(result.ok).toBe(true);
    expect(api.getChannelInfoCalls).toEqual([MM_OTHER_CHANNEL]);
    expect(api.readChannelHistoryCalls).toHaveLength(1);
  });

  it('refuses to read from a private channel that is not the bot channel', async () => {
    // RED test: this fails if the in-scope predicate is loosened or the
    // getChannelInfo result is ignored.
    const api = new FakeApi();
    api.getChannelInfoImpl = async () => ({ id: MM_OTHER_CHANNEL, channelType: 'private' });
    const result = await handleReadChannelHistoryWith(
      { channel_id: MM_OTHER_CHANNEL },
      makeReadChannelHistoryCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/private/);
    expect(api.readChannelHistoryCalls).toEqual([]);
  });

  it('refuses an invalid channel id without calling the API', async () => {
    // RED test: shape check must run before any API call.
    const api = new FakeApi();
    const result = await handleReadChannelHistoryWith(
      { channel_id: MM_INVALID_CHANNEL },
      makeReadChannelHistoryCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/invalid channel id/);
    expect(api.getChannelInfoCalls).toEqual([]);
    expect(api.readChannelHistoryCalls).toEqual([]);
  });

  it('returns a clean error when the channel is not visible to the bot', async () => {
    const api = new FakeApi();
    api.getChannelInfoImpl = async () => null;
    const result = await handleReadChannelHistoryWith(
      { channel_id: MM_OTHER_CHANNEL },
      makeReadChannelHistoryCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/not found/);
  });

  it('returns a clean error when readChannelHistory returns null', async () => {
    const api = new FakeApi();
    api.readChannelHistoryImpl = async () => null;
    const result = await handleReadChannelHistoryWith(
      { channel_id: MM_BOT_CHANNEL },
      makeReadChannelHistoryCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/not accessible/);
  });

  it('caps max_messages at 100', async () => {
    const api = new FakeApi();
    api.readChannelHistoryImpl = async () => [];
    await handleReadChannelHistoryWith(
      { channel_id: MM_BOT_CHANNEL, max_messages: 999 },
      makeReadChannelHistoryCfg(api),
    );
    expect(api.readChannelHistoryCalls[0].limit).toBe(100);
  });

  it('returns ok:false when the platform does not support channel history', async () => {
    const api = new FakeApi();
    (api as unknown as { readChannelHistory: unknown }).readChannelHistory = undefined;
    const result = await handleReadChannelHistoryWith(
      { channel_id: MM_BOT_CHANNEL },
      makeReadChannelHistoryCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not support/);
  });
});

describe('handleReadChannelHistoryWith — Slack', () => {
  it('rejects non-membership with a Slack-flavored error', async () => {
    // Slack-only path: when readChannelHistory returns null we infer the
    // bot isn't a member, and the error tells the user how to fix it.
    const api = new FakeApi();
    api.readChannelHistoryImpl = async () => null;
    const result = await handleReadChannelHistoryWith(
      { channel_id: SLACK_CHANNEL },
      makeReadChannelHistoryCfg(api, { platformType: 'slack', botChannelId: SLACK_CHANNEL }),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/not a member/);
  });

  it('refuses an invalid Slack channel id', async () => {
    const api = new FakeApi();
    const result = await handleReadChannelHistoryWith(
      { channel_id: 'lowercase-not-slack' },
      makeReadChannelHistoryCfg(api, { platformType: 'slack', botChannelId: SLACK_CHANNEL }),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/invalid channel id/);
  });
});

// =============================================================================
// handleSearchMessagesWith — search_messages MCP tool
// =============================================================================

function makeSearchCfg(
  api: FakeApi,
  overrides: Partial<SearchMessagesHandlerConfig> = {},
): SearchMessagesHandlerConfig {
  return {
    api,
    platformType: 'mattermost',
    botChannelId: MM_BOT_CHANNEL,
    ...overrides,
  };
}

describe('handleSearchMessagesWith', () => {
  it('returns matches limited to in-scope channels', async () => {
    // Two of three matches are in scope (one in the bot channel, one in a
    // public channel); the private one must be filtered out.
    // RED test: this fails if the in-scope filter is removed or weakened.
    const api = new FakeApi();
    api.searchMessagesImpl = async () => [
      fakePost({ id: 'a'.repeat(26), username: 'alice', message: 'hit in bot channel', channelId: MM_BOT_CHANNEL, channelType: 'private' }),
      fakePost({ id: 'b'.repeat(26), username: 'bob', message: 'hit in public', channelId: MM_OTHER_CHANNEL, channelType: 'public' }),
      fakePost({ id: 'c'.repeat(26), username: 'mallory', message: 'private hit you must not see', channelId: 'd'.repeat(26), channelType: 'private' }),
    ];
    const result = await handleSearchMessagesWith(
      { query: 'hit' },
      makeSearchCfg(api),
    );
    expect(result.ok).toBe(true);
    expect(result.content).toContain('@alice');
    expect(result.content).toContain('@bob');
    expect(result.content).not.toContain('@mallory');
    expect(result.content).not.toContain('private hit you must not see');
  });

  it('treats undefined channelType as private (fail-safe)', async () => {
    // Posts where channelType is undefined must not slip through. The
    // resolver applies the same fail-safe rule; search must mirror it.
    const api = new FakeApi();
    api.searchMessagesImpl = async () => [
      fakePost({ id: 'a'.repeat(26), username: 'alice', message: 'no type info', channelId: MM_OTHER_CHANNEL, channelType: undefined }),
    ];
    const result = await handleSearchMessagesWith(
      { query: 'no type' },
      makeSearchCfg(api),
    );
    expect(result.ok).toBe(true);
    expect(result.content).toMatch(/No in-scope matches/);
  });

  it('refuses on Slack with an explicit user-token note', async () => {
    const api = new FakeApi();
    const result = await handleSearchMessagesWith(
      { query: 'anything' },
      makeSearchCfg(api, { platformType: 'slack' }),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/Slack/);
    expect(result.reason).toMatch(/user token/);
    expect(api.searchMessagesCalls).toEqual([]);
  });

  it('refuses an empty query', async () => {
    const api = new FakeApi();
    const result = await handleSearchMessagesWith(
      { query: '   ' },
      makeSearchCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/non-empty/);
    expect(api.searchMessagesCalls).toEqual([]);
  });

  it('caps max_results at 25', async () => {
    const api = new FakeApi();
    api.searchMessagesImpl = async () => [];
    await handleSearchMessagesWith(
      { query: 'q', max_results: 999 },
      makeSearchCfg(api),
    );
    // The handler over-fetches by 2x to defend against the in-scope filter;
    // both the requested limit and the over-fetch are capped.
    expect(api.searchMessagesCalls[0].limit).toBe(50);
  });

  it('returns a friendly empty result when nothing matches', async () => {
    const api = new FakeApi();
    api.searchMessagesImpl = async () => [];
    const result = await handleSearchMessagesWith(
      { query: 'nothing' },
      makeSearchCfg(api),
    );
    expect(result.ok).toBe(true);
    expect(result.content).toMatch(/No in-scope matches/);
  });

  it('surfaces platform errors as ok:false', async () => {
    const api = new FakeApi();
    api.searchMessagesImpl = async () => { throw new Error('upstream search timeout'); };
    const result = await handleSearchMessagesWith(
      { query: 'anything' },
      makeSearchCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/upstream search timeout/);
  });

  it('returns ok:false when the platform does not implement searchMessages', async () => {
    const api = new FakeApi();
    (api as unknown as { searchMessages: unknown }).searchMessages = undefined;
    const result = await handleSearchMessagesWith(
      { query: 'anything' },
      makeSearchCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not support/);
  });

  it('returns a "could not run" error when searchMessages returns null', async () => {
    // RED test: distinguish "search ran with zero hits" from "search couldn't
    // run at all." Returning null from searchMessages signals the latter
    // (e.g., bot configured against a DM with no team scope, search backend
    // disabled). The handler must NOT report this as "no in-scope matches."
    const api = new FakeApi();
    api.searchMessagesImpl = async () => null;
    const result = await handleSearchMessagesWith(
      { query: 'anything' },
      makeSearchCfg(api),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/could not be run/);
    expect(result.reason).not.toMatch(/no in-scope matches/i);
  });
});

// =============================================================================
// Auto-approval for the new tools
// =============================================================================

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

// =============================================================================
// handleSendDmWith — send_dm MCP tool
// =============================================================================

const DM_BOT_CHANNEL = 'a'.repeat(26);
const DM_RECIPIENT_ID = 'u-bob';
const DM_BOT_USER_ID = 'bot-1';

interface SendDmStateBag {
  counts: Map<string, number>;
  allowedRecipients: Set<string>;
  inFlightPrompts: Set<string>;
  memberCache: { value: { channelId: string; members: Set<string>; expiresAt: number } | null };
  channelLabelCache: { value: string | null };
}

function makeSendDmState(): SendDmStateBag {
  return {
    counts: new Map(),
    allowedRecipients: new Set(),
    inFlightPrompts: new Set(),
    memberCache: { value: null },
    channelLabelCache: { value: null },
  };
}

function makeSendDmCfg(
  api: FakeApi,
  state: SendDmStateBag,
  overrides: Partial<SendDmHandlerConfig> = {},
): SendDmHandlerConfig {
  return {
    api,
    platformType: 'mattermost',
    botChannelId: DM_BOT_CHANNEL,
    sessionOwnerUsername: 'anne',
    threadId: 'thread-x',
    promptTimeoutMs: 60_000,
    counts: state.counts,
    allowedRecipients: state.allowedRecipients,
    inFlightPrompts: state.inFlightPrompts,
    memberCache: state.memberCache,
    channelLabelCache: state.channelLabelCache,
    perRecipientLimit: 3,
    memberCacheTtlMs: 60_000,
    maxMessageChars: 4000,
    ...overrides,
  };
}

/**
 * Common harness: a recipient that exists, is in the channel, and the
 * permission prompt is pre-approved (allow-once via 👍 from alice).
 */
function setupHappyPath(api: FakeApi): void {
  api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
  api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID, DM_BOT_USER_ID, 'u-alice'];
  // The prompt response: alice (an allowed user) reacts with +1.
  // Note: FakeApi default allowedUsers is ['alice'], default usernames map u-alice → alice.
  api.uploadFileImpl = undefined;
}

describe('handleSendDmWith', () => {
  it('rejects when the platform does not support DMs', async () => {
    const api = new FakeApi();
    (api as unknown as { resolveRecipient: unknown }).resolveRecipient = undefined;
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'hi' },
      makeSendDmCfg(api, makeSendDmState()),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not support/);
  });

  it('rejects when botChannelId is not configured', async () => {
    const api = new FakeApi();
    setupHappyPath(api);
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'hi' },
      makeSendDmCfg(api, makeSendDmState(), { botChannelId: '' }),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/channel not configured/);
  });

  it('rejects an empty recipient', async () => {
    const api = new FakeApi();
    const result = await handleSendDmWith(
      { recipient: '   ', message: 'hi' },
      makeSendDmCfg(api, makeSendDmState()),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/recipient/);
    expect(api.resolveRecipientCalls).toEqual([]);
  });

  it('rejects an empty message', async () => {
    const api = new FakeApi();
    const result = await handleSendDmWith(
      { recipient: 'bob', message: '   ' },
      makeSendDmCfg(api, makeSendDmState()),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/message/);
  });

  it('rejects a message longer than the cap', async () => {
    const api = new FakeApi();
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'x'.repeat(5000) },
      makeSendDmCfg(api, makeSendDmState()),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/exceeds .* cap/);
  });

  it('rejects when the recipient cannot be resolved', async () => {
    const api = new FakeApi();
    api.resolveRecipientImpl = async () => null;
    const result = await handleSendDmWith(
      { recipient: 'ghost', message: 'hi' },
      makeSendDmCfg(api, makeSendDmState()),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/could not resolve/);
    expect(api.sendDirectMessageCalls).toEqual([]);
  });

  it('refuses to DM the bot itself', async () => {
    // RED test: this fails if the self-DM check is removed.
    const api = new FakeApi(); // bot is DM_BOT_USER_ID by default
    api.resolveRecipientImpl = async () => ({ id: DM_BOT_USER_ID, username: 'bot' });
    const result = await handleSendDmWith(
      { recipient: 'bot', message: 'hi' },
      makeSendDmCfg(api, makeSendDmState()),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/cannot send a DM to the bot/);
    expect(api.sendDirectMessageCalls).toEqual([]);
  });

  it('refuses when the recipient is not a member of the bot channel', async () => {
    // RED test: load-bearing membership gate. Fails if the membership check
    // is removed or the bot's-channel scope is broken.
    const api = new FakeApi();
    api.resolveRecipientImpl = async () => ({ id: 'u-stranger', username: 'stranger' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID, 'u-alice']; // stranger NOT in members
    const result = await handleSendDmWith(
      { recipient: 'stranger', message: 'hi' },
      makeSendDmCfg(api, makeSendDmState()),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/not a member/);
    expect(api.sendDirectMessageCalls).toEqual([]);
  });

  it('reuses the member cache within the TTL', async () => {
    const api = new FakeApi();
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID];
    // Pre-approve so we focus on the cache behavior.
    const state = makeSendDmState();
    state.allowedRecipients.add(DM_RECIPIENT_ID);
    const cfg = makeSendDmCfg(api, state);
    await handleSendDmWith({ recipient: 'bob', message: 'one' }, cfg);
    await handleSendDmWith({ recipient: 'bob', message: 'two' }, cfg);
    // Only one member-list fetch — second call hits the cache.
    expect(api.getChannelMembersCalls).toHaveLength(1);
  });

  it('refetches members after the cache expires', async () => {
    const api = new FakeApi();
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID];
    const state = makeSendDmState();
    state.allowedRecipients.add(DM_RECIPIENT_ID);
    let t = 1_000;
    const cfg = makeSendDmCfg(api, state, { now: () => t });
    await handleSendDmWith({ recipient: 'bob', message: 'one' }, cfg);
    t += 70_000; // past the 60s TTL
    await handleSendDmWith({ recipient: 'bob', message: 'two' }, cfg);
    expect(api.getChannelMembersCalls).toHaveLength(2);
  });

  it('asks for permission on the first DM and sends after approval', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '+1' }],
    });
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID, 'u-alice'];
    const state = makeSendDmState();
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'hello' },
      makeSendDmCfg(api, state),
    );
    expect(result.ok).toBe(true);
    expect(result.postId).toBe('dm-post-1');
    // A prompt was posted in the bot channel before sending.
    expect(api.createdPosts).toHaveLength(1);
    expect(api.createdPosts[0].message).toMatch(/Permission requested/);
    expect(api.createdPosts[0].message).toMatch(/@bob/);
    expect(api.createdPosts[0].message).toContain('hello');
    // The DM was sent.
    expect(api.sendDirectMessageCalls).toHaveLength(1);
    expect(api.sendDirectMessageCalls[0].recipientUserId).toBe(DM_RECIPIENT_ID);
    // Allow-once does NOT promote — second DM would prompt again.
    expect(state.allowedRecipients.has(DM_RECIPIENT_ID)).toBe(false);
    // Count incremented.
    expect(state.counts.get(DM_RECIPIENT_ID)).toBe(1);
  });

  it('promotes the recipient to no-prompt when ✅ allow-all is selected', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: 'white_check_mark' }],
    });
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID, 'u-alice'];
    const state = makeSendDmState();
    await handleSendDmWith(
      { recipient: 'bob', message: 'first' },
      makeSendDmCfg(api, state),
    );
    expect(state.allowedRecipients.has(DM_RECIPIENT_ID)).toBe(true);
  });

  it('with allowAllReaction off, ✅ is not offered and sends this one DM without promoting the recipient', async () => {
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: 'white_check_mark' }],
    });
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID, 'u-alice'];
    const offered: string[][] = [];
    const createInteractivePost = api.createInteractivePost.bind(api);
    api.createInteractivePost = async (message: string, reactions: string[], threadId?: string) => {
      offered.push(reactions);
      expect(message).not.toMatch(/Allow all/);
      return createInteractivePost(message, reactions, threadId);
    };
    const state = makeSendDmState();
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'first' },
      { ...makeSendDmCfg(api, state), allowAllReaction: false },
    );
    expect(result.ok).toBe(true);
    expect(offered).toHaveLength(1);
    expect(offered[0]).toHaveLength(2);
    expect(state.allowedRecipients.has(DM_RECIPIENT_ID)).toBe(false);
  });

  it('refuses when the user denies the prompt', async () => {
    // RED test: a deny reaction must abort. Fails if the deny path falls
    // through to send.
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '-1' }],
    });
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID, 'u-alice'];
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'hi' },
      makeSendDmCfg(api, makeSendDmState()),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/denied/);
    expect(api.sendDirectMessageCalls).toEqual([]);
  });

  it('skips the prompt for an already-allowed recipient (allow-all promotion)', async () => {
    const api = new FakeApi();
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID];
    const state = makeSendDmState();
    state.allowedRecipients.add(DM_RECIPIENT_ID);
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'no prompt' },
      makeSendDmCfg(api, state),
    );
    expect(result.ok).toBe(true);
    expect(api.createdPosts).toHaveLength(0); // no permission prompt posted
    expect(api.waitForReactionCalls).toHaveLength(0);
    expect(api.sendDirectMessageCalls).toHaveLength(1);
  });

  it('allow-all is per-recipient, NOT global (DMing a different user still prompts)', async () => {
    // RED test: the load-bearing per-recipient allow-all property. Fails
    // if allow-all is implemented as a global flag.
    const api = new FakeApi({
      // Two prompts: first is for u-bob (allow-all), second is for u-charlie.
      reactions: [
        { postId: 'post-1', userId: 'u-alice', emojiName: 'white_check_mark' }, // bob
        { postId: 'post-1', userId: 'u-alice', emojiName: '+1' }, // charlie
      ],
    });
    let nextRecipient: 'bob' | 'charlie' = 'bob';
    api.resolveRecipientImpl = async () => {
      const id = nextRecipient === 'bob' ? DM_RECIPIENT_ID : 'u-charlie';
      const username = nextRecipient;
      return { id, username };
    };
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID, 'u-charlie', 'u-alice'];
    const state = makeSendDmState();
    const cfg = makeSendDmCfg(api, state);

    nextRecipient = 'bob';
    await handleSendDmWith({ recipient: 'bob', message: 'hi' }, cfg);
    expect(state.allowedRecipients.has(DM_RECIPIENT_ID)).toBe(true);

    nextRecipient = 'charlie';
    await handleSendDmWith({ recipient: 'charlie', message: 'hi' }, cfg);
    // Two prompts posted (bob's allow-all did NOT cover charlie).
    expect(api.createdPosts).toHaveLength(2);
  });

  it('enforces the per-recipient rate limit', async () => {
    // RED test: load-bearing rate limit. Fails if the count check is
    // skipped or the counter doesn't increment.
    const api = new FakeApi();
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID];
    const state = makeSendDmState();
    state.allowedRecipients.add(DM_RECIPIENT_ID);
    const cfg = makeSendDmCfg(api, state, { perRecipientLimit: 2 });
    await handleSendDmWith({ recipient: 'bob', message: 'one' }, cfg);
    await handleSendDmWith({ recipient: 'bob', message: 'two' }, cfg);
    const result = await handleSendDmWith({ recipient: 'bob', message: 'three' }, cfg);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/rate-limited/);
    expect(api.sendDirectMessageCalls).toHaveLength(2); // third never sent
  });

  it('prepends the attribution prefix to every DM', async () => {
    // RED test: the load-bearing attribution. Fails if the prefix is omitted
    // or doesn't include the session owner / channel.
    const api = new FakeApi();
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID];
    const state = makeSendDmState();
    state.allowedRecipients.add(DM_RECIPIENT_ID);
    await handleSendDmWith(
      { recipient: 'bob', message: 'the body' },
      makeSendDmCfg(api, state),
    );
    expect(api.sendDirectMessageCalls).toHaveLength(1);
    const sent = api.sendDirectMessageCalls[0].message;
    expect(sent).toMatch(/automated message via claude-threads/);
    expect(sent).toMatch(/@anne/);
    expect(sent).toContain('the body');
    // Prefix appears before the body.
    const prefixIdx = sent.indexOf('claude-threads');
    const bodyIdx = sent.indexOf('the body');
    expect(prefixIdx).toBeLessThan(bodyIdx);
  });

  it('falls back gracefully when no session owner is configured', async () => {
    const api = new FakeApi();
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID];
    const state = makeSendDmState();
    state.allowedRecipients.add(DM_RECIPIENT_ID);
    await handleSendDmWith(
      { recipient: 'bob', message: 'hi' },
      makeSendDmCfg(api, state, { sessionOwnerUsername: '' }),
    );
    const sent = api.sendDirectMessageCalls[0].message;
    // Still has the bot-self-identification, just without the owner mention.
    expect(sent).toMatch(/automated message via claude-threads/);
    expect(sent).not.toMatch(/on behalf of/);
  });

  it('surfaces sendDirectMessage platform errors as ok:false', async () => {
    const api = new FakeApi();
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID];
    api.sendDirectMessageImpl = async () => { throw new Error('platform 500'); };
    const state = makeSendDmState();
    state.allowedRecipients.add(DM_RECIPIENT_ID);
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'hi' },
      makeSendDmCfg(api, state),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/platform 500/);
    // Counter must NOT have advanced — failed sends shouldn't burn the rate-limit budget.
    expect(state.counts.get(DM_RECIPIENT_ID) ?? 0).toBe(0);
  });

  it('rolls back the counter when the user denies the prompt', async () => {
    // RED test: optimistic counter increment must be rolled back on deny.
    // Without rollback, a denied prompt would silently consume one of the
    // 3 DM slots — the user reacts 👎 and then can only send 2 more before
    // hitting the rate limit on this recipient.
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '-1' }],
    });
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID, 'u-alice'];
    const state = makeSendDmState();
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'hi' },
      makeSendDmCfg(api, state),
    );
    expect(result.ok).toBe(false);
    expect(state.counts.get(DM_RECIPIENT_ID) ?? 0).toBe(0);
  });

  it('rolls back the counter when the prompt times out', async () => {
    // RED test: same property as deny, but for the timeout path.
    const api = new FakeApi({ reactions: [null] }); // null queue → timeout
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID];
    const state = makeSendDmState();
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'hi' },
      makeSendDmCfg(api, state),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/timed out/);
    expect(state.counts.get(DM_RECIPIENT_ID) ?? 0).toBe(0);
  });

  it('refuses a parallel call to the same recipient while a prompt is pending', async () => {
    // RED test: the in-flight guard. Without it, two parallel send_dm
    // tool_use blocks for the same recipient would each post a permission
    // prompt — a confusing UX where the user dismisses one and the other
    // is still hanging.
    //
    // Simulate "currently prompting" by pre-populating the in-flight set,
    // then attempting a send. The handler must short-circuit before
    // posting a second prompt.
    const api = new FakeApi();
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID];
    const state = makeSendDmState();
    state.inFlightPrompts.add(DM_RECIPIENT_ID); // a "first call" is mid-prompt
    const result = await handleSendDmWith(
      { recipient: 'bob', message: 'second call' },
      makeSendDmCfg(api, state),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/already pending/);
    expect(api.createdPosts).toHaveLength(0); // no duplicate prompt posted
    expect(api.sendDirectMessageCalls).toEqual([]);
    // Counter must also be rolled back — the optimistic increment for this
    // call should not stick after the in-flight rejection.
    expect(state.counts.get(DM_RECIPIENT_ID) ?? 0).toBe(0);
  });

  it('clears the in-flight flag after the prompt resolves', async () => {
    // After a prompt completes (either way), the recipient must be removed
    // from the in-flight set so a subsequent legitimate call can prompt
    // again. Without the finally-clause, the flag would stick and lock
    // out future DMs to that recipient for the whole session.
    const api = new FakeApi({
      reactions: [{ postId: 'post-1', userId: 'u-alice', emojiName: '+1' }],
    });
    api.resolveRecipientImpl = async () => ({ id: DM_RECIPIENT_ID, username: 'bob' });
    api.getChannelMembersImpl = async () => [DM_RECIPIENT_ID, 'u-alice'];
    const state = makeSendDmState();
    await handleSendDmWith(
      { recipient: 'bob', message: 'hi' },
      makeSendDmCfg(api, state),
    );
    expect(state.inFlightPrompts.has(DM_RECIPIENT_ID)).toBe(false);
  });
});

// =============================================================================
// Numeric input coercion — schemas must accept string-numerics
// =============================================================================
//
// Some MCP runtimes (observed with the Claude CLI itself) serialize numeric
// tool arguments as strings before they reach the server. The original
// `z.number()` schemas rejected those at the boundary, surfacing as an
// "expected number, received string" error from the MCP framework. The
// `z.coerce.number()` switch lets either form through; downstream
// clamp helpers already defend against non-finite / non-positive values
// so the contract isn't widened beyond the documented caps.

describe('numeric input schemas accept both number and string', () => {
  // Wrap the schema shape in a z.object so we can call .parse on it.
  const readPost = z.object(readPostInputSchema);
  const listThread = z.object(listThreadInputSchema);
  const readChannelHistory = z.object(readChannelHistoryInputSchema);
  const searchMessages = z.object(searchMessagesInputSchema);

  it.each([
    ['read_post.max_messages', () => readPost.parse({ url: 'x', max_messages: '5' as unknown as number }).max_messages],
    ['list_thread.max_messages', () => listThread.parse({ max_messages: '5' as unknown as number }).max_messages],
    ['read_channel_history.max_messages', () => readChannelHistory.parse({ channel_id: 'a', max_messages: '5' as unknown as number }).max_messages],
    ['search_messages.max_results', () => searchMessages.parse({ query: 'q', max_results: '5' as unknown as number }).max_results],
  ] as const)('coerces string-numeric for %s', (_name, parse) => {
    // RED test: this fails with `z.number()` (no coerce) — the parse throws
    // ZodError("Invalid input: expected number, received string"). With
    // `z.coerce.number()` the string is converted to 5 before validation.
    const result = parse();
    expect(result).toBe(5);
    expect(typeof result).toBe('number');
  });

  it.each([
    ['read_post.max_messages', () => readPost.parse({ url: 'x', max_messages: 5 }).max_messages],
    ['list_thread.max_messages', () => listThread.parse({ max_messages: 5 }).max_messages],
    ['read_channel_history.max_messages', () => readChannelHistory.parse({ channel_id: 'a', max_messages: 5 }).max_messages],
    ['search_messages.max_results', () => searchMessages.parse({ query: 'q', max_results: 5 }).max_results],
  ] as const)('still accepts native numbers for %s', (_name, parse) => {
    expect(parse()).toBe(5);
  });

  it.each([
    ['read_post.max_messages', () => readPost.parse({ url: 'x', max_messages: '1.5' as unknown as number })],
    ['list_thread.max_messages', () => listThread.parse({ max_messages: '1.5' as unknown as number })],
    ['read_channel_history.max_messages', () => readChannelHistory.parse({ channel_id: 'a', max_messages: '1.5' as unknown as number })],
    ['search_messages.max_results', () => searchMessages.parse({ query: 'q', max_results: '1.5' as unknown as number })],
  ] as const)('still rejects non-integer string for %s', (_name, parse) => {
    // .int() runs after coercion, so '1.5' coerces to 1.5 then fails
    // the integer check. Belt-and-suspenders: catches a future regression
    // where someone weakens the schema to plain coerce.number().
    expect(() => parse()).toThrow();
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
