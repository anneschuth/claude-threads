import { describe, expect, it } from 'bun:test';
import { drainOpenTurns } from './drain.js';
import type { Session } from './types.js';

function fakeSession(overrides: Partial<Session> = {}): Session {
  return { openTurnAt: new Date(), ...overrides } as Session;
}

const after = (ms: number, fn: () => void) => { setTimeout(fn, ms); };

describe('drainOpenTurns', () => {
  it('waits for the open turn to end', async () => {
    const session = fakeSession();
    let ended = false;
    after(50, () => { ended = true; session.openTurnAt = undefined; });

    expect(await drainOpenTurns(() => [session], { timeoutMs: 5000 })).toBe(0);
    expect(ended).toBe(true);
  });

  it('gives up at the timeout and says how many turns are left', async () => {
    const sessions = [fakeSession(), fakeSession()];
    expect(await drainOpenTurns(() => sessions, { timeoutMs: 50 })).toBe(2);
  });

  it('does not wait at all when disabled or when nothing is open', async () => {
    let waited = 0;
    const onWait = () => { waited++; };
    const open = fakeSession();
    const idle = fakeSession({ openTurnAt: undefined });
    await drainOpenTurns(() => [open], { timeoutMs: 0, onWait });
    await drainOpenTurns(() => [idle], { timeoutMs: 5000, onWait });
    expect(waited).toBe(0);
  });

  it('does not wait for a turn that is blocked on a person', async () => {
    const messageManager = { hasPendingApproval: () => false, hasPendingQuestions: () => false, hasOpenPermissionPrompt: () => true } as Session['messageManager'];
    const session = fakeSession({ messageManager });
    const started = Date.now();
    await drainOpenTurns(() => [session], { timeoutMs: 5000 });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('does not wait for a follow-up turn opened during the drain', async () => {
    const session = fakeSession({ openTurnAt: new Date(1000) });
    after(30, () => { session.openTurnAt = new Date(2000); });
    expect(await drainOpenTurns(() => [session], { timeoutMs: 5000 })).toBe(0);
  });

  it('does not sit out the timeout for a turn that ended in an error', async () => {
    const session = fakeSession({ isProcessing: true });
    after(30, () => { session.isProcessing = false; }); // openTurnAt stays, see handleEventPostProcessing
    expect(await drainOpenTurns(() => [session], { timeoutMs: 5000 })).toBe(0);
  });

  it('stops waiting for a session that is gone', async () => {
    const sessions = [fakeSession()];
    after(30, () => { sessions.length = 0; });
    expect(await drainOpenTurns(() => sessions, { timeoutMs: 5000 })).toBe(0);
  });

  it('can be cut short', async () => {
    const abort = new AbortController();
    after(30, () => abort.abort());
    const session = fakeSession();
    const started = Date.now();
    expect(await drainOpenTurns(() => [session], { timeoutMs: 5000, signal: abort.signal })).toBe(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
