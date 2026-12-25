import { describe, it, expect } from 'bun:test';
import { handleReactToPostWith, type ReactToPostHandlerConfig } from './react-to-post.js';
import { FakeApi, fakePost } from '../../test-utils/fake-mcp-api.js';

const PLATFORM_URL = 'https://chat.example.test';
const POST_ID = 'a'.repeat(26);

const SLACK_CHANNEL = 'C0123456789';
const SLACK_TS = '1234567890.123456';
const SLACK_PERMALINK = `https://acme.slack.com/archives/${SLACK_CHANNEL}/p1234567890123456`;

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
