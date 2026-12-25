/**
 * Spend limits, driven through the real start, resume and follow-up paths. The
 * CLI is a stub that records every launch, so the limit is asserted on what
 * the process was given.
 */

import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import * as lifecycle from './lifecycle.js';
import { remainingBudget } from './budget.js';
import { handleEventPostProcessing } from '../operations/events/handler.js';
import { changeDirectory, showOrSetBudget, showOrSetPausedBudget } from '../operations/commands/handler.js';
import { fireRoutine } from '../routines/runner.js';
import { detectRateLimit } from '../claude/rate-limit-detector.js';
import type { ClaudeEvent } from '../claude/cli.js';
import type { SpendLimits } from '../config/types.js';
import type { Routine } from '../persistence/routines-store.js';
import type { PersistedSession } from '../persistence/session-store.js';
import type { PlatformClient } from '../platform/index.js';
import type { Session } from './types.js';
import { createMockSessionContext } from '../test-utils/mock-session-context.js';
import { createMockFormatter } from '../test-utils/mock-formatter.js';

const PLATFORM = 'test-platform';
const THREAD = 'thread-budget';
const KEY = `${PLATFORM}:${THREAD}`;
const STARTED_AT = '2026-12-01T10:00:00.000Z';

let dir: string;
let launches: string;
let stdin: string;
let prevClaudePath: string | undefined;
let sessions: Map<string, Session>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ct-budget-'));
  launches = join(dir, 'launches');
  stdin = join(dir, 'stdin');
  const stub = join(dir, 'claude');
  // `$*` on one line would mix in the multi-line system prompt, so pick the flag out.
  writeFileSync(stub, `#!/bin/sh
[ "$1" = "-p" ] && exit 1
budget=none
while [ $# -gt 0 ]; do [ "$1" = "--max-budget-usd" ] && budget="$2"; shift; done
echo "$budget" >> '${launches}'
exec cat >> '${stdin}'
`);
  chmodSync(stub, 0o755);
  prevClaudePath = process.env.CLAUDE_PATH;
  process.env.CLAUDE_PATH = stub;
  sessions = new Map();
});

afterEach(async () => {
  for (const session of sessions.values()) {
    await session.claude?.kill?.();
    void session.decisionBridge?.close();
    session.messageManager?.dispose?.();
    clearInterval(session.timers?.statusBarTimer ?? undefined);
  }
  if (prevClaudePath === undefined) delete process.env.CLAUDE_PATH;
  else process.env.CLAUDE_PATH = prevClaudePath;
  rmSync(dir, { recursive: true, force: true });
});

function record(overrides: Partial<PersistedSession> = {}): PersistedSession {
  return {
    platformId: PLATFORM, threadId: THREAD, claudeSessionId: 'claude-1', startedBy: 'anne',
    startedAt: STARTED_AT, lastActivityAt: STARTED_AT, sessionNumber: 1, workingDir: process.cwd(),
    sessionAllowedUsers: ['anne'], forceInteractivePermissions: false, sessionStartPostId: null,
    tasksPostId: null, lastTasksContent: null, planApproved: false, isPaused: true, unattended: false,
    budget: { lastTotalUsd: 0 },
    ...overrides,
  };
}

function setup(limits: Partial<SpendLimits>, state?: PersistedSession, usage: number | null = null) {
  const posts: string[] = [];
  const platform = {
    approvals: undefined as string | undefined,
    platformId: PLATFORM, platformType: 'mattermost', displayName: 'Test',
    getFormatter: () => createMockFormatter(),
    isUserAllowed: (u: string) => u === 'anne',
    getPost: async () => ({ id: THREAD }),
    createPost: mock(async (m: string) => { posts.push(m); return { id: `p${posts.length}`, message: m, userId: 'bot' }; }),
    updatePost: mock(async (_id: string, m: string) => ({ id: 'p', message: m, userId: 'bot' })),
    getThreadHistory: async () => [], getThreadLink: () => 'https://example.test/thread',
    getUserByUsername: async () => null,
    pinPost: async () => {}, unpinPost: async () => {}, sendTyping: () => {},
    getMcpConfig: () => ({ type: 'mattermost', url: 'https://chat.example.com', token: 't', channelId: 'c', allowedUsers: ['anne'] }),
  } as unknown as PlatformClient;
  const ctx = createMockSessionContext(() => platform, sessions);
  (ctx.config as { workingDir: string }).workingDir = process.cwd();
  ctx.ops.getSpendLimits = () => ({ sessionBudgetUsd: 0, unattendedBudgetUsd: 0, unattendedMaxUsagePercent: 0, ...limits });
  const probe = mock(async (_accountId?: string) => usage);
  ctx.ops.getAccountUsagePercent = probe;
  (ctx.state.sessionStore.findByThreadIdAnyState as ReturnType<typeof mock>).mockImplementation(() => state);
  return { ctx, posts, probe, platform };
}

/** The budgets of all launches so far, once there are `count` of them. */
async function budgets(count: number): Promise<string[]> {
  for (let i = 0; i < 150; i++) {
    const lines = existsSync(launches) ? readFileSync(launches, 'utf8').trim().split('\n') : [];
    if (lines.length >= count) return lines;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`expected ${count} launches`);
}

async function received(text: string): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (existsSync(stdin) && readFileSync(stdin, 'utf8').includes(text)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`the CLI never received ${text}`);
}

const result = (total: number, outOfBudget = false) => ({
  type: 'result',
  subtype: outOfBudget ? 'error_max_budget_usd' : 'success',
  is_error: outOfBudget,
  total_cost_usd: total,
}) as ClaudeEvent;

type Setup = ReturnType<typeof setup>;

async function resumed({ ctx }: Setup, message = 'hello'): Promise<Session> {
  await lifecycle.resumePausedSession(THREAD, message, undefined, ctx, 'anne', PLATFORM);
  await received(message);
  const session = sessions.get(KEY)!;
  // Turns here end by hand; the stub CLI never answers.
  session.lifecycle.hasClaudeResponded = true;
  return session;
}

async function endTurn(session: Session, { ctx }: Setup, event: ClaudeEvent): Promise<void> {
  handleEventPostProcessing(session, event, ctx, Promise.resolve());
  await new Promise((r) => setTimeout(r, 5));
}

const routine = (overrides: Partial<Routine> = {}): Routine => ({
  id: 'r1', name: 'nightly', prompt: 'do the rounds', schedule: { preset: 'hourly', timezone: 'UTC' },
  createdBy: 'anne', createdAt: STARTED_AT, enabled: true, consecutiveFailures: 0, requireApproval: true,
  target: { threadId: THREAD, claudeSessionId: 'claude-1', sessionStartedAt: STARTED_AT, owner: 'anne' },
  ...overrides,
});

describe('the budget a CLI is launched with', () => {
  test('no flag without a limit', async () => {
    await resumed(setup({}, record()));
    expect(await budgets(1)).toEqual(['none']);
  });

  test('a resume gets what is left, because the CLI counts per process', async () => {
    await resumed(setup({ sessionBudgetUsd: 5 }, record({ budget: { spentUsd: 2, lastTotalUsd: 9 } })));
    expect(await budgets(1)).toEqual(['3']);
  });

  test('a boot resume of a session that ran out does not hand it a new budget', async () => {
    const { ctx } = setup({ sessionBudgetUsd: 5 });
    await lifecycle.resumeSession(record({ budget: { spentUsd: 5.1, exhausted: true } }), ctx);
    expect(await budgets(1)).toEqual(['0.01']);
    expect(sessions.get(KEY)!.budget?.exhausted).toBe(true);
  });

  test('a routine and a new unattended session use the unattended limit', async () => {
    const s = setup({ sessionBudgetUsd: 5, unattendedBudgetUsd: 1 }, record({ budget: { spentUsd: 4 } }));
    expect(await fireRoutine(routine(), PLATFORM, s.ctx)).toEqual({ status: 'ok' });
    expect(await budgets(1)).toEqual(['1']);

    await fireRoutine(routine({ target: undefined }), PLATFORM, s.ctx);
    expect(await budgets(2)).toEqual(['1', '1']);
  });
});

describe('running out', () => {
  test('is reported once, to the owner, and the next message continues with a new budget', async () => {
    const s = setup({ sessionBudgetUsd: 5 }, record());
    const session = await resumed(s);
    await endTurn(session, s, result(5.2, true));
    await endTurn(session, s, result(5.2, true));

    const notices = s.posts.filter((p) => p.includes('Budget reached'));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('@anne');
    expect(notices[0]).toContain('$5.20 of the $5.00');

    await lifecycle.sendFollowUp(session, 'carry on', undefined, s.ctx, 'anne');
    await received('carry on');
    expect(await budgets(2)).toEqual(['5', '5']);
    expect(session.budget).toMatchObject({ spentUsd: 0 });
    expect(session.budget?.exhausted).toBeUndefined();
  });

  test('two messages at once share one respawn and both arrive', async () => {
    const s = setup({ sessionBudgetUsd: 5 }, record());
    const session = await resumed(s);
    await endTurn(session, s, result(5.2, true));
    await Promise.all([
      lifecycle.sendFollowUp(session, 'first message', undefined, s.ctx, 'anne'),
      lifecycle.sendFollowUp(session, 'second message', undefined, s.ctx, 'anne'),
    ]);
    await received('first message');
    await received('second message');
    expect(await budgets(2)).toHaveLength(2);
  });

  test('a message that lands while Claude is down for the respawn is not lost', async () => {
    const s = setup({ sessionBudgetUsd: 5 }, record());
    const session = await resumed(s);
    await endTurn(session, s, result(5.2, true));
    // The respawn flushes right after the old process is gone.
    let second: Promise<void> | undefined;
    s.ctx.ops.flush = async () => {
      expect(session.claude.isRunning()).toBe(false);
      second ??= lifecycle.sendFollowUp(session, 'second message', undefined, s.ctx, 'anne');
    };
    await lifecycle.sendFollowUp(session, 'first message', undefined, s.ctx, 'anne');
    await second;
    await received('second message');
  });

  test("an invited guest's @path is not expanded, the owner's is", async () => {
    const s = setup({ sessionBudgetUsd: 5 }, record({ sessionAllowedUsers: ['anne', 'guest'] }));
    const session = await resumed(s);
    await lifecycle.sendFollowUp(session, 'guest says @/etc/hostname', undefined, s.ctx, 'guest');
    await received('guest says \u200B@/etc/hostname');
    await lifecycle.sendFollowUp(session, 'owner says @/etc/hostname', undefined, s.ctx, 'anne');
    await received('owner says @/etc/hostname');
  });

  test('a message from someone who is not allowed grants nothing', async () => {
    const s = setup({ sessionBudgetUsd: 5 }, record());
    const session = await resumed(s);
    await endTurn(session, s, result(5.2, true));
    await lifecycle.sendFollowUp(session, 'keep going', undefined, s.ctx, 'stranger');
    expect(session.budget?.exhausted).toBe(true);
    expect(await budgets(1)).toEqual(['5']);
  });

  test('a reply after the session timed out continues with a new budget', async () => {
    await resumed(setup({ sessionBudgetUsd: 5 }, record({ budget: { spentUsd: 5.1, exhausted: true } })));
    expect(await budgets(1)).toEqual(['5']);
  });

  test('is not mistaken for an account rate limit', () => {
    const event = { ...result(5, true), errors: ['Reached maximum budget ($5)'], terminal_reason: 'budget_exhausted' };
    expect(detectRateLimit(JSON.stringify(event)).detected).toBe(false);
  });
});

describe('taking over from a routine', () => {
  const s0 = { sessionBudgetUsd: 0, unattendedBudgetUsd: 1 };

  test('restarts Claude with the limit of the session, not of the routine', async () => {
    const s = setup({ sessionBudgetUsd: 5, unattendedBudgetUsd: 1 }, record());
    await fireRoutine(routine(), PLATFORM, s.ctx);
    await received('do the rounds');
    const session = sessions.get(KEY)!;
    session.lifecycle.hasClaudeResponded = true;
    await endTurn(session, s, result(0.8));
    await lifecycle.sendFollowUp(session, 'my turn', undefined, s.ctx, 'anne');
    await received('my turn');
    expect(await budgets(2)).toEqual(['1', '5']);
  });

  test('during the turn: the notice does not present the old budget as the current one', async () => {
    const s = setup(s0, record());
    await fireRoutine(routine(), PLATFORM, s.ctx);
    await received('do the rounds');
    const session = sessions.get(KEY)!;
    session.lifecycle.hasClaudeResponded = true;
    await lifecycle.sendFollowUp(session, 'during the turn', undefined, s.ctx, 'anne');
    await endTurn(session, s, result(1.05, true));
    const notice = s.posts.find((p) => p.includes('Budget reached'))!;
    expect(notice).toContain('continue with no limit');
    expect(notice).not.toContain('$0.00');
    await lifecycle.sendFollowUp(session, 'go on', undefined, s.ctx, 'anne');
    expect(await budgets(2)).toEqual(['1', 'none']);
  });

  test('does not restart Claude when the limits are the same', async () => {
    const s = setup({ sessionBudgetUsd: 1, unattendedBudgetUsd: 1 }, record());
    await fireRoutine(routine(), PLATFORM, s.ctx);
    await received('do the rounds');
    const session = sessions.get(KEY)!;
    session.lifecycle.hasClaudeResponded = true;
    await endTurn(session, s, result(0.2));
    await lifecycle.sendFollowUp(session, 'my turn', undefined, s.ctx, 'anne');
    await received('my turn');
    expect(await budgets(1)).toEqual(['1']);
  });
});

describe('the tally', () => {
  test('counts a whole turn after !cd, also when it costs more than all before it', async () => {
    const s = setup({ sessionBudgetUsd: 20 }, record());
    const session = await resumed(s);
    await endTurn(session, s, result(4));
    await changeDirectory(session, dir, 'anne', s.ctx);
    await endTurn(session, s, result(5));
    expect(session.budget?.spentUsd).toBe(9);
  });

  test('does the same after Claude was killed before it could save its total', async () => {
    const s = setup({ sessionBudgetUsd: 20 }, record());
    const session = await resumed(s);
    await endTurn(session, s, result(4));
    const { claude } = session;
    const exited = new Promise((r) => claude.once('exit', r));
    (claude as unknown as { process: { kill(signal: string): void } }).process.kill('SIGKILL');
    await exited;
    await lifecycle.handleExit(KEY, 137, s.ctx, claude);
    expect(session.budget).toMatchObject({ spentUsd: 4, lastTotalUsd: 0 });
  });

  test('does not charge the past of a session from before the tally existed', async () => {
    const s = setup({ sessionBudgetUsd: 5 }, record({ budget: undefined }));
    const session = await resumed(s);
    await endTurn(session, s, result(20));
    expect(session.budget?.spentUsd).toBe(0);
    await endTurn(session, s, result(21));
    expect(session.budget?.spentUsd).toBe(1);
  });

  test('adds up turns, and survives a total that starts over', async () => {
    const s = setup({ sessionBudgetUsd: 5 }, record({ budget: { spentUsd: 1, lastTotalUsd: 10 } }));
    const session = await resumed(s);
    await endTurn(session, s, result(10.5));
    await endTurn(session, s, result(11));
    expect(session.budget?.spentUsd).toBeCloseTo(2);
    await endTurn(session, s, result(0.25));
    expect(session.budget?.spentUsd).toBeCloseTo(2.25);
    expect(remainingBudget(session, s.ctx.ops.getSpendLimits())).toBeCloseTo(2.75);
  });
});

describe('!budget', () => {
  test('sets a limit that applies from the next message, not during a turn', async () => {
    const s = setup({}, record());
    const session = await resumed(s);
    expect(session.openTurnAt).toBeDefined();
    await showOrSetBudget(session, 'anne', '$2.50', s.ctx);
    await lifecycle.sendFollowUp(session, 'during the turn', undefined, s.ctx, 'anne');
    await received('during the turn');
    expect(await budgets(1)).toEqual(['none']);

    await endTurn(session, s, result(1));
    await lifecycle.sendFollowUp(session, 'after the turn', undefined, s.ctx, 'anne');
    await received('after the turn');
    expect((await budgets(2))[0]).toBe('none');
    // The dollar spent since the command counts.
    expect((await budgets(2))[1]).toBe('1.5');
  });

  test('off lifts the configured limit for this session', async () => {
    const s = setup({ sessionBudgetUsd: 5 }, record());
    const session = await resumed(s);
    await endTurn(session, s, result(5.2, true));
    await showOrSetBudget(session, 'anne', 'off', s.ctx);
    await lifecycle.sendFollowUp(session, 'go on', undefined, s.ctx, 'anne');
    expect(await budgets(2)).toEqual(['5', 'none']);
  });

  test('refuses zero, text and people who do not own the session', async () => {
    const s = setup({ sessionBudgetUsd: 5 }, record());
    const session = await resumed(s);
    await showOrSetBudget(session, 'anne', '0', s.ctx);
    await showOrSetBudget(session, 'anne', 'five dollars', s.ctx);
    expect(s.posts.filter((p) => p.includes('Use an amount above 0'))).toHaveLength(2);
    await showOrSetBudget(session, 'stranger', '100', s.ctx);
    expect(session.budget?.overrideUsd).toBeUndefined();
  });
});

describe('!budget in a paused thread', () => {
  const state = () => record({ budget: { spentUsd: 5.1, lastTotalUsd: 5.1, exhausted: true } });

  test('sets the limit on the record, and the resume uses it', async () => {
    const paused = state();
    const s = setup({ sessionBudgetUsd: 5 }, paused);
    await showOrSetPausedBudget(paused, s.platform, 'anne', undefined, s.ctx);
    expect(s.posts[0]).toContain('$5.10 of $5.00 used');
    await showOrSetPausedBudget(paused, s.platform, 'anne', '8', s.ctx);
    expect(s.posts[1]).toContain('Budget set to $8.00');
    expect(s.ctx.state.sessionStore.save).toHaveBeenCalledWith(KEY, paused);
    await resumed(s);
    expect(await budgets(1)).toEqual(['8']);
  });

  test('refuses people who could not change it on a running session', async () => {
    const paused = state();
    const s = setup({ sessionBudgetUsd: 5 }, paused);
    await showOrSetPausedBudget(paused, s.platform, 'stranger', '100', s.ctx);
    (s.platform as { approvals?: string }).approvals = 'owner';
    (s.platform as { isUserAllowed: unknown }).isUserAllowed = () => true;
    await showOrSetPausedBudget(paused, s.platform, 'bob', '100', s.ctx);
    expect(paused.budget?.overrideUsd).toBeUndefined();
    expect(s.posts).toHaveLength(2);
    expect(s.ctx.state.sessionStore.save).not.toHaveBeenCalled();
  });
});

describe('unattendedMaxUsagePercent', () => {
  test('skips a run on a full account and says why', async () => {
    const { ctx, posts, probe } = setup({ unattendedMaxUsagePercent: 80 }, record({ claudeAccountId: 'backup' }), 84);
    const outcome = await fireRoutine(routine(), PLATFORM, ctx);
    expect(outcome).toMatchObject({ status: 'skipped', reason: expect.stringContaining('84%') });
    // A resumed session cannot move, so its own account is the one that counts.
    expect(probe).toHaveBeenCalledWith('backup');
    expect(await fireRoutine(routine({ target: undefined }), PLATFORM, ctx)).toMatchObject({ status: 'skipped' });
    expect(posts).toEqual([]);
    expect(sessions.size).toBe(0);
  });

  test.each([[79], [null]])('runs at %p', async (usage) => {
    const { ctx } = setup({ unattendedMaxUsagePercent: 80 }, record(), usage);
    expect(await fireRoutine(routine(), PLATFORM, ctx)).toEqual({ status: 'ok' });
  });

  test('does not probe when it is off', async () => {
    const { ctx, probe } = setup({}, record(), 100);
    expect(await fireRoutine(routine(), PLATFORM, ctx)).toEqual({ status: 'ok' });
    expect(probe).not.toHaveBeenCalled();
  });
});
