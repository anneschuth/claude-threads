import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import type { ClaudeEvent } from '../claude/cli.js';
import { createMockPlatform } from '../test-utils/executor-harness.js';
import { createMockSessionContext } from '../test-utils/mock-session-context.js';
import { handleEventPreProcessing } from '../operations/events/handler.js';
import type { SessionContext } from '../operations/session-context/index.js';
import { noticeStalledTurns, trackOpenToolUses } from './stall.js';
import { createResumedLifecycle, createSessionTimers, type Session } from './types.js';

const MIN = 60_000;
const START = new Date('2026-01-01T12:00:00Z').getTime();
const text = { type: 'assistant', message: { content: [{ type: 'text', text: 'working on it' }] } };
const toolUse = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } };
const toolResult = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } };

describe('noticeStalledTurns', () => {
  let platform: ReturnType<typeof createMockPlatform>;
  let session: Session;
  let ctx: SessionContext;

  const at = (minutes: number) => setSystemTime(new Date(START + minutes * MIN));
  const check = () => noticeStalledTurns(10 * MIN, ctx);
  const notices = (): string[] =>
    (platform.createPost as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
  const edits = (): string[] =>
    (platform.updatePost as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[1]));

  beforeEach(() => {
    at(0);
    platform = createMockPlatform();
    session = {
      sessionId: 'p:t', platformId: 'p', threadId: 't', platform, startedBy: 'alice',
      lastActivityAt: new Date(), timers: createSessionTimers(), lifecycle: createResumedLifecycle(), recentEvents: [],
    } as unknown as Session;
    ctx = createMockSessionContext(() => platform as never, new Map([['p:t', session]]));
    handleEventPreProcessing(session, text, ctx);
  });
  afterEach(() => { setSystemTime(); });

  it('posts once after the silence, and corrects the post when output resumes', async () => {
    at(9);
    await check();
    expect(notices()).toHaveLength(0);

    at(11);
    await check();
    at(12);
    await check();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain('No output for 11 minutes');

    at(14);
    handleEventPreProcessing(session, text, ctx);
    await Promise.resolve();
    expect(edits().at(-1)).toContain('Output resumed');
    expect(edits().at(-1)).toContain('14 minutes');

    at(25);
    await check();
    expect(notices()).toHaveLength(2);
  });

  it('stays quiet while a tool runs, and starts counting when it returns', async () => {
    handleEventPreProcessing(session, toolUse, ctx);
    at(40);
    await check();
    expect(notices()).toHaveLength(0);

    handleEventPreProcessing(session, toolResult, ctx);
    at(45);
    await check();
    expect(notices()).toHaveLength(0);
    at(51);
    await check();
    expect(notices()).toHaveLength(1);
  });

  it('stays quiet between turns', async () => {
    session.openTurnAt = undefined;
    at(30);
    await check();
    expect(notices()).toHaveLength(0);
  });

  it.each(['hasPendingApproval', 'hasPendingQuestions', 'hasOpenPermissionPrompt'])('stays quiet when %s', async (method) => {
    const manager = { hasPendingApproval: () => false, hasPendingQuestions: () => false, hasOpenPermissionPrompt: () => false };
    session.messageManager = { ...manager, [method]: () => true } as unknown as Session['messageManager'];
    at(30);
    await check();
    expect(notices()).toHaveLength(0);
  });

  it('counts from the turn, not from older activity', async () => {
    at(30);
    session.openTurnAt = new Date();
    at(31);
    await check();
    expect(notices()).toHaveLength(0);
  });

  it('respects 0 and a hidden lifecycle', async () => {
    at(30);
    await noticeStalledTurns(0, ctx);
    const overhead = ctx.ops.getPlatformOverhead('p');
    ctx.ops.getPlatformOverhead = () => ({ ...overhead, lifecycle: 'hidden' });
    await check();
    expect(notices()).toHaveLength(0);
  });
});

describe('trackOpenToolUses against real CLI captures', () => {
  const dir = join(import.meta.dir, '../../tests/integration/fixtures/real-cli-captures');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.jsonl') && f !== 'interrupt.jsonl')) {
    it(`${file}: every tool call is closed by the time the turn ends`, () => {
      const session = {} as Session;
      for (const line of readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean)) {
        const event = JSON.parse(line) as ClaudeEvent;
        if (event.type === 'result') expect([...(session.openToolUses ?? [])]).toEqual([]);
        trackOpenToolUses(session, event);
      }
    });
  }
});
