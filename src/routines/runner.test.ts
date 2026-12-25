/**
 * Thread-targeted routines (#570), driven through the real `fireRoutine` and
 * the real resume path. The Claude CLI is a stub script that records its
 * arguments and stdin, so posture is asserted on what the process was actually
 * spawned with, not on a flag set beside it.
 */

import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { fireRoutine } from './runner.js';
import { sendFollowUp } from '../session/follow-up.js';
import { resumePausedSession, resumeSession } from '../session/resume.js';
import { inFlightSessionStarts } from '../session/start-guard.js';
import type { Routine } from '../persistence/routines-store.js';
import type { PersistedSession } from '../persistence/session-store.js';
import type { Session } from '../session/types.js';
import type { PlatformClient } from '../platform/index.js';
import type { SessionContext } from '../operations/session-context/index.js';
import { createMockSessionContext } from '../test-utils/mock-session-context.js';
import { createMockFormatter } from '../test-utils/mock-formatter.js';

const PLATFORM = 'test-platform';
const THREAD = 'thread-paused';
const KEY = `${PLATFORM}:${THREAD}`;
const STARTED_AT = '2026-12-01T10:00:00.000Z';

let dir: string;
let argsFile: string;
let stdinFile: string;
let prevClaudePath: string | undefined;
let sessions: Map<string, Session>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ct-routine-resume-'));
  argsFile = join(dir, 'args');
  stdinFile = join(dir, 'stdin');
  const stub = join(dir, 'claude');
  // Title suggestions spawn `claude -p` in the background. Recording those too
  // would overwrite the session's arguments at a random moment.
  writeFileSync(stub, `#!/bin/sh\n[ "$1" = "-p" ] && exit 1\nprintf '%s\\n' "$@" > '${argsFile}'\nexec cat >> '${stdinFile}'\n`);
  chmodSync(stub, 0o755);
  prevClaudePath = process.env.CLAUDE_PATH;
  process.env.CLAUDE_PATH = stub;
  sessions = new Map();
});

afterEach(async () => {
  for (const session of sessions.values()) {
    // Fakes seeded by a test have no process to stop.
    await session.claude?.kill?.();
    void session.decisionBridge?.close();
    session.messageManager?.dispose?.();
  }
  if (prevClaudePath === undefined) delete process.env.CLAUDE_PATH;
  else process.env.CLAUDE_PATH = prevClaudePath;
  rmSync(dir, { recursive: true, force: true });
});

function makeRoutine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: 'r1',
    name: 'watchdog',
    prompt: 'check the migration and continue or report',
    schedule: { preset: 'hourly', timezone: 'UTC' },
    createdBy: 'anne',
    createdAt: STARTED_AT,
    enabled: true,
    consecutiveFailures: 0,
    requireApproval: true,
    target: { threadId: THREAD, claudeSessionId: 'claude-1', sessionStartedAt: STARTED_AT, owner: 'anne' },
    ...overrides,
  };
}

function pausedRecord(overrides: Partial<PersistedSession> = {}): PersistedSession {
  return {
    platformId: PLATFORM,
    threadId: THREAD,
    claudeSessionId: 'claude-1',
    startedBy: 'anne',
    startedAt: STARTED_AT,
    lastActivityAt: STARTED_AT,
    sessionNumber: 1,
    workingDir: process.cwd(),
    sessionAllowedUsers: ['anne'],
    forceInteractivePermissions: false,
    sessionStartPostId: null,
    tasksPostId: null,
    lastTasksContent: null,
    planApproved: false,
    isPaused: true,
    ...overrides,
  };
}

function setup(record?: PersistedSession, opts: { allowed?: string[] } = {}) {
  const posts: string[] = [];
  const platform = {
    platformId: PLATFORM,
    platformType: 'mattermost',
    displayName: 'Test',
    getFormatter: () => createMockFormatter(),
    isUserAllowed: (u: string) => (opts.allowed ?? ['anne']).includes(u),
    getPost: async () => ({ id: THREAD }),
    createPost: mock(async (m: string) => { posts.push(m); return { id: `p${posts.length}`, message: m, userId: 'bot' }; }),
    updatePost: mock(async (_id: string, m: string) => { posts.push(m); return { id: 'p', message: m, userId: 'bot' }; }),
    getThreadHistory: async () => [],
    getThreadLink: () => 'https://example.test/thread',
    pinPost: async () => {},
    unpinPost: async () => {},
    sendTyping: () => {},
    getMcpConfig: () => ({
      type: 'mattermost', url: 'https://chat.example.com', token: 't', channelId: 'c', allowedUsers: ['anne'],
    }),
  } as unknown as PlatformClient;
  const ctx = createMockSessionContext(() => platform, sessions);
  (ctx.config as { workingDir: string }).workingDir = process.cwd();
  (ctx.state.sessionStore.findByThreadIdAnyState as ReturnType<typeof mock>).mockImplementation(
    (threadId: string, platformId?: string) =>
      record && record.threadId === threadId && record.platformId === platformId ? record : undefined,
  );
  return { ctx, posts };
}

const fire = (ctx: SessionContext, overrides?: Partial<Routine>) => fireRoutine(makeRoutine(overrides), PLATFORM, ctx);

async function readWhenWritten(file: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    if (existsSync(file) && readFileSync(file, 'utf8')) return readFileSync(file, 'utf8');
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`stub CLI never wrote ${file}`);
}

describe('fireRoutine with a target: waking the session', () => {
  test('resumes the paused conversation and delivers the framed prompt', async () => {
    const { ctx, posts } = setup(pausedRecord());

    expect(await fire(ctx)).toEqual({ status: 'ok' });

    const args = await readWhenWritten(argsFile);
    expect(args).toContain('--resume\nclaude-1');
    const sent = await readWhenWritten(stdinFile);
    expect(sent).toContain('check the migration and continue or report');
    expect(sent).toContain('not sent by a live user');
    expect(sent).toContain('check whether it took effect before repeating it');
    // The notice names the routine; no restart happened and nobody asked.
    const notice = posts.find((p) => p.includes('Session resumed'))!;
    expect(notice).toContain('by routine');
    expect(notice).toContain('watchdog');
    expect(notice).not.toContain('restart');
    expect(notice).not.toContain('continue where you left off');
  });

  test('a routine without a target still starts a session of its own', async () => {
    const { ctx, posts } = setup(pausedRecord());
    await fire(ctx, { target: undefined });
    expect(posts[0]).toContain('Routine: watchdog');
    expect(ctx.state.sessionStore.findByThreadIdAnyState).not.toHaveBeenCalled();
  });

  test('revives a session that merely aged out', async () => {
    const record = pausedRecord({ cleanedAt: STARTED_AT, endReason: 'stale' });
    const { ctx } = setup(record);
    expect(await fire(ctx)).toEqual({ status: 'ok' });
    expect(record.cleanedAt).toBeUndefined();
  });

  test('still recognizes the session after !cd replaced its conversation id', async () => {
    const { ctx } = setup(pausedRecord({ claudeSessionId: 'claude-after-cd' }));
    expect(await fire(ctx)).toEqual({ status: 'ok' });
    expect(await readWhenWritten(argsFile)).toContain('claude-after-cd');
  });
});

describe('fireRoutine in direct channel mode', () => {
  test('resumes the channel session', async () => {
    const threadId = `dcm:${PLATFORM}`;
    const { ctx } = setup(pausedRecord({ threadId }));
    const platform = (ctx.state.platforms as Map<string, PlatformClient>).get(PLATFORM)!;
    (platform as { directChannelMode?: unknown }).directChannelMode = { enabled: true, respondTo: 'all_messages' };

    const outcome = await fire(ctx, { target: { ...makeRoutine().target!, threadId } });

    expect(outcome).toEqual({ status: 'ok' });
    expect([...sessions.keys()]).toEqual([`${PLATFORM}:${threadId}`]);
  });
});

describe('fireRoutine with a target: what it leaves alone', () => {
  const cases: Array<[string, PersistedSession | undefined, string]> = [
    ['no record', undefined, 'no longer exists'],
    ['a session the user stopped', pausedRecord({ cleanedAt: STARTED_AT, endReason: 'stopped' }), 'stopped'],
    ['a different session in the same thread',
      pausedRecord({ claudeSessionId: 'claude-2', startedAt: '2026-12-05T10:00:00.000Z' }), 'different session'],
    ['the same conversation under another owner', pausedRecord({ startedBy: 'bob' }), 'different session'],
  ];
  test.each(cases)('skips %s, silently and with a reason', async (_label, record, reason) => {
    const { ctx, posts } = setup(record);
    const outcome = await fire(ctx);
    expect(outcome.status).toBe('skipped');
    expect(outcome.reason).toContain(reason);
    expect(posts).toHaveLength(0);
    expect(sessions.size).toBe(0);
  });

  test('skips an active session, also when that session fills the last slot', async () => {
    const { ctx, posts } = setup(pausedRecord());
    sessions.set(KEY, {} as Session);
    (ctx.config as { maxSessions: number }).maxSessions = 1;
    expect(await fire(ctx)).toEqual({ status: 'skipped', reason: 'the session was active' });
    expect(posts).toHaveLength(0);
  });

  test('starts nothing while the bot is waiting to shut down', async () => {
    const { ctx, posts } = setup(pausedRecord());
    (ctx.state as { isShuttingDown: boolean }).isShuttingDown = true;
    expect(await fire(ctx)).toEqual({ status: 'skipped', reason: 'the bot was restarting' });
    expect(posts).toHaveLength(0);
    expect(sessions.size).toBe(0);
  });

  test('skips while a person is already resuming it', async () => {
    const { ctx } = setup(pausedRecord());
    inFlightSessionStarts.set(KEY, Promise.resolve());
    try {
      expect(await fire(ctx)).toEqual({ status: 'skipped', reason: 'the session was active' });
    } finally {
      inFlightSessionStarts.delete(KEY);
    }
  });

  test('reports a creator who lost access, so the scheduler can disable it', async () => {
    const { ctx } = setup(pausedRecord(), { allowed: [] });
    expect(await fire(ctx)).toEqual({ status: 'unauthorized' });
    expect(sessions.size).toBe(0);
  });
});

describe('fireRoutine with a target: posture', () => {
  // The mock context runs in 'bypass', the mode where a lost posture hurts.
  test('requireApproval spawns the CLI interactive and unattended', async () => {
    const { ctx } = setup(pausedRecord());
    await fire(ctx);
    const args = await readWhenWritten(argsFile);
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).toContain('--permission-prompt-tool');
    expect(sessions.get(KEY)!.unattended).toBe(true);
    // The user's own sticky choice is not rewritten by the run.
    expect(sessions.get(KEY)!.forceInteractivePermissions).toBe(false);
  });

  test('an autonomous routine gets the platform mode', async () => {
    const { ctx } = setup(pausedRecord());
    await fire(ctx, { requireApproval: false });
    expect(await readWhenWritten(argsFile)).toContain('--dangerously-skip-permissions');
    expect(sessions.get(KEY)!.unattended).toBe(true);
  });

  test('an autonomous routine does not lift a stricter session override', async () => {
    const { ctx } = setup(pausedRecord({ forceInteractivePermissions: true }));
    await fire(ctx, { requireApproval: false });
    expect(await readWhenWritten(argsFile)).not.toContain('--dangerously-skip-permissions');
  });

  test('a restart in the middle of a run keeps the posture', async () => {
    const { ctx } = setup();
    await resumeSession(
      pausedRecord({ unattended: true, routineResume: { forceInteractive: true, wasUnattended: false } }), ctx,
    );
    expect(await readWhenWritten(argsFile)).not.toContain('--dangerously-skip-permissions');
    expect(sessions.get(KEY)!.unattended).toBe(true);
  });
});

describe('a human message ends the unattended posture', () => {
  test('on the running session', async () => {
    const { ctx } = setup(pausedRecord());
    await fire(ctx);
    const session = sessions.get(KEY)!;

    // A system follow-up is not a person.
    await sendFollowUp(session, '/context', undefined, ctx, undefined, undefined, { system: true });
    expect(session.unattended).toBe(true);
    // Neither is someone the gate refuses.
    await sendFollowUp(session, 'hi', undefined, ctx, 'stranger');
    expect(session.unattended).toBe(true);

    await sendFollowUp(session, 'thanks, I will take it from here', undefined, ctx, 'anne');
    expect(session.unattended).toBe(false);
    expect(session.routineResume).toBeUndefined();
  });

  test('on a session that paused again: the next process starts attended, in the platform mode', async () => {
    const { ctx } = setup(pausedRecord({
      unattended: true, routineResume: { forceInteractive: true, wasUnattended: false },
    }));
    await resumePausedSession(THREAD, 'how did it go?', undefined, ctx, 'anne', PLATFORM);
    expect(await readWhenWritten(argsFile)).toContain('--dangerously-skip-permissions');
    expect(sessions.get(KEY)!.unattended).toBe(false);
  });

  test('but never launders a watch-fired session into an attended one', async () => {
    const { ctx } = setup(pausedRecord({ unattended: true }));
    await fire(ctx);
    const session = sessions.get(KEY)!;
    await sendFollowUp(session, 'hello', undefined, ctx, 'anne');
    expect(session.unattended).toBe(true);
  });

  test('and a second fire does not mistake the first fire for the original state', async () => {
    const { ctx } = setup(pausedRecord({
      unattended: true, routineResume: { forceInteractive: true, wasUnattended: false },
    }));
    await fire(ctx);
    expect(sessions.get(KEY)!.routineResume).toEqual({ forceInteractive: true, wasUnattended: false });
  });

  test('a person who writes while the resume is still finishing keeps the turn', async () => {
    const { ctx } = setup(pausedRecord());
    // The header update runs after the CLI is up and before the resume returns.
    (ctx.ops.updateSessionHeader as ReturnType<typeof mock>).mockImplementation(async (session: Session) => {
      await sendFollowUp(session, 'I am back', undefined, ctx, 'anne');
    });

    expect(await fire(ctx)).toEqual({ status: 'skipped', reason: 'someone picked up the session' });

    expect(sessions.get(KEY)!.unattended).toBe(false);
    const sent = await readWhenWritten(stdinFile);
    expect(sent).toContain('I am back');
    expect(sent).not.toContain('watchdog');
  });

  test('a person who resumes it at the same moment gets an attended session', async () => {
    const { ctx } = setup(pausedRecord());
    await Promise.all([
      fire(ctx),
      resumePausedSession(THREAD, 'I am back', undefined, ctx, 'anne', PLATFORM),
    ]);
    expect(sessions.get(KEY)!.unattended).toBe(false);
    expect(await readWhenWritten(stdinFile)).toContain('I am back');
  });
});
