/**
 * turn_waiting marker, end to end (#660).
 *
 * Message metadata exists only on Slack, so this suite runs only there. The
 * permission case goes through the real MCP server and the real decision
 * bridge: that child posts the prompt, and the bot marks it.
 */

import { describe, it, expect, beforeAll, afterEach } from 'bun:test';
import {
  initIsolatedTestContext,
  startSession,
  getPlatformBotOptions,
  waitForPostMatching,
  addReaction,
  type TestSessionContext,
} from '../helpers/session-helpers.js';
import { startTestBot, type TestBot } from '../helpers/bot-starter.js';
import { loadConfig } from '../setup/config.js';
import { killSession } from '../helpers/session-lookup.js';

const SKIP = !process.env.INTEGRATION_TEST ||
  !(process.env.TEST_PLATFORMS || 'mattermost').split(',').includes('slack');

interface Marker { event_type: string; event_payload: Record<string, unknown> }

describe.skipIf(SKIP)('turn_waiting marker (slack)', () => {
  let ctx: TestSessionContext;
  let bot: TestBot | undefined;

  beforeAll(async () => {
    ({ ctx } = await initIsolatedTestContext('slack'));
  });

  afterEach(async () => {
    await bot?.stop();
    bot = undefined;
  });

  async function start(scenario: string): Promise<string> {
    bot = await startTestBot(getPlatformBotOptions('slack', {
      scenario,
      skipPermissions: false,
      turnMarker: { mode: 'metadata' },
      debug: process.env.DEBUG === '1',
    }, ctx));
    const root = await startSession(ctx, 'Do the thing', loadConfig().slack?.botUsername || 'claude-test-bot');
    return root.id;
  }

  /** Read the post the way an integration does: raw history, metadata included. */
  async function waitForMarker(threadId: string, postId: string, eventType: string): Promise<{ marker: Marker; text: string }> {
    const { slackMockPort, slackBotToken, slackChannelId } = getPlatformBotOptions('slack', {}, ctx);
    const url = `http://localhost:${slackMockPort}/api/conversations.replies?channel=${slackChannelId}&ts=${threadId}&include_all_metadata=true`;
    const deadline = Date.now() + 15_000;
    let last: unknown;
    while (Date.now() < deadline) {
      const response = await fetch(url, { headers: { Authorization: `Bearer ${slackBotToken}` } });
      const { messages } = await response.json() as { messages: Array<{ ts: string; text: string; metadata?: Marker }> };
      const post = messages.find((m) => m.ts === postId);
      last = post?.metadata;
      if (post?.metadata?.event_type === eventType) return { marker: post.metadata, text: post.text };
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`no ${eventType} on ${postId}; last metadata: ${JSON.stringify(last)}`);
  }

  it.each([
    ['permission', 'permission-request', /Permission requested/i, 'thumbsup', 'allowed', /Allowed.*by/i],
    ['plan', 'plan-approval', /Plan ready for approval/i, 'thumbsup', 'allowed', /Plan approved/i],
    ['question', 'ask-question', /Which approach would you prefer/i, 'one', 'answered', /Option A/],
  ] as const)('%s: waiting on the prompt, resumed once answered', async (kind, scenario, prompt, emoji, outcome, outcomeText) => {
    const threadId = await start(scenario);
    const post = await waitForPostMatching(ctx, threadId, prompt, { timeout: 20000 });

    const waiting = await waitForMarker(threadId, post.id, 'claude_threads_turn_waiting');
    expect(waiting.marker.event_payload).toMatchObject({ v: 1, session: `test-slack:${threadId}`, turn: 1, kind });
    expect((waiting.marker.event_payload.options as unknown[]).length).toBeGreaterThanOrEqual(2);

    await addReaction(ctx, post.id, emoji);
    const resumed = await waitForMarker(threadId, post.id, 'claude_threads_turn_resumed');
    expect(resumed.marker.event_payload).toMatchObject({ kind, outcome, turn: 1 });
    // The marker write re-sends the text; it must not bring the prompt back.
    await new Promise((r) => setTimeout(r, 500));
    expect((await waitForMarker(threadId, post.id, 'claude_threads_turn_resumed')).text).toMatch(outcomeText);
  });

  it.each([
    ['permission', 'permission-request', /Permission requested/i],
    ['question', 'ask-question', /Which approach would you prefer/i],
  ] as const)('%s: !stop lifts the marker as cancelled', async (kind, scenario, prompt) => {
    const threadId = await start(scenario);
    const post = await waitForPostMatching(ctx, threadId, prompt, { timeout: 20000 });
    await waitForMarker(threadId, post.id, 'claude_threads_turn_waiting');

    await killSession(bot!.sessionManager, threadId, true);

    const resumed = await waitForMarker(threadId, post.id, 'claude_threads_turn_resumed');
    expect(resumed.marker.event_payload).toMatchObject({ kind, outcome: 'cancelled' });
  });
});
