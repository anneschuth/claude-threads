import { describe, it, expect } from 'bun:test';
import { handleListThreadWith, type ListThreadHandlerConfig } from './list-thread.js';
import { FakeApi, fakePost } from '../../test-utils/fake-mcp-api.js';

const PLATFORM_URL = 'https://chat.example.test';
const POST_ID = 'a'.repeat(26);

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
