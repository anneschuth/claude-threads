/**
 * A start or resume that fails gives back everything it took: the session slot,
 * the pool account and the keep-alive.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { ClaudeCli } from '../claude/cli.js';
import type { SessionContext } from '../operations/session-context/index.js';
import type { PersistedSession } from '../persistence/session-store.js';
import type { PlatformClient } from '../platform/index.js';
import { createMockPlatform } from '../test-utils/mock-platform.js';
import { createMockSessionContext } from '../test-utils/mock-session-context.js';
import { keepAlive } from '../utils/keep-alive.js';
import { resumeSession } from './resume.js';
import { startSession } from './start.js';

const KEY = 'test-platform:thread-1';

function setup(platformOverrides: Record<string, unknown> = {}) {
  const platform = createMockPlatform({
    getPost: mock(() => Promise.resolve({ id: 'thread-1' })),
    ...platformOverrides,
  } as never);
  const ctx = createMockSessionContext(() => platform, new Map());
  (ctx.state.platforms as Map<string, PlatformClient>).set('test-platform', platform);
  ctx.config.maxSessions = 1;
  ctx.ops.acquireClaudeAccount = mock(() => ({ id: 'pool-1', home: '/homes/pool-1' })) as never;
  return { platform, ctx };
}

const start = (ctx: SessionContext) =>
  startSession({ prompt: 'hi' }, 'alice', 'Alice', 'thread-1', 'test-platform', ctx);

const record = () => ({
  threadId: 'thread-1',
  platformId: 'test-platform',
  claudeSessionId: 'uuid-1',
  workingDir: process.cwd(),
  startedBy: 'alice',
  startedAt: new Date().toISOString(),
  sessionAllowedUsers: ['alice'],
}) as unknown as PersistedSession;

const brokenConfig = { getMcpConfig: () => { throw new Error('no config'); } };

let active: number;
beforeEach(() => { active = keepAlive.getSessionCount(); });
afterEach(() => { mock.restore(); });

describe('Claude cannot be prepared', () => {
  it('a failed start releases its account and does not keep the slot', async () => {
    const { platform, ctx } = setup();
    ctx.ops.getSpendLimits = () => { throw new Error('no limits'); };

    await expect(start(ctx)).rejects.toThrow('no limits');
    expect(ctx.ops.releaseClaudeAccount).toHaveBeenCalledWith('pool-1');

    // With maxSessions 1, a slot that stayed taken would refuse this one.
    await expect(start(ctx)).rejects.toThrow('no limits');
    const posts = (platform.createPost as ReturnType<typeof mock>).mock.calls.map(([text]) => String(text));
    expect(posts.some((text) => text.includes('Too busy'))).toBe(false);
  });

  it('a failed resume releases its account', async () => {
    const { ctx } = setup(brokenConfig);
    await expect(resumeSession(record(), ctx)).rejects.toThrow('no config');
    expect(ctx.ops.releaseClaudeAccount).toHaveBeenCalledTimes(1);
  });
});

describe('Claude does not start', () => {
  const attempts: [string, (ctx: SessionContext) => Promise<void>][] = [
    ['start', start],
    ['resume', (ctx) => resumeSession(record(), ctx)],
  ];

  for (const [name, attempt] of attempts) {
    it(`a failed ${name} leaves nothing behind`, async () => {
      spyOn(ClaudeCli.prototype, 'start').mockImplementation(() => { throw new Error('spawn failed'); });
      const { ctx } = setup();

      await attempt(ctx);

      expect(ctx.state.sessions.has(KEY)).toBe(false);
      expect(ctx.ops.releaseClaudeAccount).toHaveBeenCalledTimes(1);
      expect(ctx.ops.emitSessionRemove).toHaveBeenCalledWith(KEY);
      expect(keepAlive.getSessionCount()).toBe(active);
    });
  }
});
