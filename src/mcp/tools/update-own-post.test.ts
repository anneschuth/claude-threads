import { describe, it, expect } from 'bun:test';
import { handleUpdateOwnPostWith, type UpdateOwnPostHandlerConfig } from './update-own-post.js';
import { FakeApi, fakePost } from '../../test-utils/fake-mcp-api.js';

const PLATFORM_URL = 'https://chat.example.test';
const POST_ID = 'a'.repeat(26);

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
