import { describe, it, expect } from 'bun:test';
import { handleReadPostWith, type ReadPostHandlerConfig } from './read-post.js';
import type { McpPost } from '../../platform/mcp-platform-api.js';
import { FakeApi, fakePost } from '../../test-utils/fake-mcp-api.js';

const PLATFORM_URL = 'https://chat.example.test';
const POST_ID = 'a'.repeat(26);
const REPLY_ID = 'b'.repeat(26);

const SLACK_CHANNEL = 'C0123456789';
const SLACK_TS = '1234567890.123456';
const SLACK_PERMALINK = `https://acme.slack.com/archives/${SLACK_CHANNEL}/p1234567890123456`;

function makeReadPostCfg(api: FakeApi, overrides: Partial<ReadPostHandlerConfig> = {}): ReadPostHandlerConfig {
  return {
    api,
    platformUrl: PLATFORM_URL,
    platformType: 'mattermost',
    channelId: 'C-default',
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
