import { describe, it, expect } from 'bun:test';
import {
    handleSearchMessagesWith, type SearchMessagesHandlerConfig
} from './search-messages.js';
import { FakeApi, fakePost } from '../../test-utils/fake-mcp-api.js';

const MM_BOT_CHANNEL = 'a'.repeat(26);
const MM_OTHER_CHANNEL = 'b'.repeat(26);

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
