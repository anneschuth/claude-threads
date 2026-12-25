import { describe, it, expect } from 'bun:test';
import {
    handleReadChannelHistoryWith, type ReadChannelHistoryHandlerConfig
} from './read-channel-history.js';
import { FakeApi, fakePost } from '../../test-utils/fake-mcp-api.js';

const SLACK_CHANNEL = 'C0123456789';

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
