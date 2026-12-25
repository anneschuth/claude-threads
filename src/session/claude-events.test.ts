import { createMockSessionContext as createSharedMockSessionContext } from '../test-utils/mock-session-context.js';
import { describe, it, expect, mock } from 'bun:test';

import { handleRateLimit } from './claude-events.js';
import type { Session } from './types.js';
import { createMockPlatform } from '../test-utils/mock-platform.js';
import { createMockSession } from '../test-utils/mock-session.js';

const createMockSessionContext = (sessions: Map<string, Session> = new Map()) =>
  createSharedMockSessionContext(createMockPlatform, sessions);

describe('handleRateLimit (multi-account cooldown wiring)', () => {
  /**
   * Regression test for reviewer S1: without this coverage, the three
   * wiring bugs it pairs with (M1 restart-rebind, M2 false-positive, M3
   * account leak) could all regress silently. This test exercises the
   * actual handler function that bindings call.
   */
  it('cools the session account when a rate-limit hit fires', () => {
    const session = createMockSession({ claudeAccountId: 'alice' });
    const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

    handleRateLimit(
      session,
      { detected: true, matched: 'usage limit reached', resetAtEpochMs: Date.now() + 60_000 },
      ctx
    );

    expect(ctx.ops.markClaudeAccountCooling).toHaveBeenCalledTimes(1);
    const [acctId, deadlineMs] = (ctx.ops.markClaudeAccountCooling as ReturnType<typeof mock>).mock.calls[0];
    expect(acctId).toBe('alice');
    expect(deadlineMs).toBeGreaterThan(Date.now());
  });

  it('falls back to the default 1-hour cooldown when reset time is unknown', () => {
    const session = createMockSession({ claudeAccountId: 'bob' });
    const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

    const before = Date.now();
    handleRateLimit(session, { detected: true, matched: 'rate_limit_error' }, ctx);
    const after = Date.now();

    const [, deadlineMs] = (ctx.ops.markClaudeAccountCooling as ReturnType<typeof mock>).mock.calls[0];
    // Default is 1h — allow a wide window for clock drift in the test.
    expect(deadlineMs).toBeGreaterThanOrEqual(before + 59 * 60_000);
    expect(deadlineMs).toBeLessThanOrEqual(after + 61 * 60_000);
  });

  it('is a no-op in single-account mode (no account id on session)', () => {
    const session = createMockSession({ claudeAccountId: undefined });
    const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

    handleRateLimit(
      session,
      { detected: true, matched: 'usage limit reached' },
      ctx
    );

    expect(ctx.ops.markClaudeAccountCooling).not.toHaveBeenCalled();
  });
});
