/**
 * Following a pull request, through the real bot: the mock CLI opens one with
 * `gh pr create`, the follower looks it up with a stub `gh` on the PATH, and a
 * 👍 on the report reaches Claude, also after the session has been paused.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import type { PlatformType } from '../fixtures/platform-test-api.js';
import {
  initIsolatedTestContext,
  startSession,
  sendCommand,
  waitForPostMatching,
  getThreadPosts,
  addReaction,
  getPlatformBotOptions,
  type TestSessionContext,
} from '../helpers/session-helpers.js';
import { startTestBot, type TestBot } from '../helpers/bot-starter.js';
import { waitFor } from '../helpers/wait-for.js';
import { PullRequestsStore } from '../../../src/persistence/pull-requests-store.js';
import { killSession } from '../helpers/session-lookup.js';

const SKIP = !process.env.INTEGRATION_TEST;
const TEST_PLATFORMS = (process.env.TEST_PLATFORMS || 'mattermost').split(',') as PlatformType[];

describe.skipIf(SKIP)('Following pull requests', () => {
  describe.each(TEST_PLATFORMS)('%s platform', (platformType) => {
    let ctx: TestSessionContext;
    let cleanupContext: () => Promise<void> = async () => {};
    let bot: TestBot;
    let dir: string;
    let now: number;
    const realPath = process.env.PATH;

    beforeAll(async () => {
      ({ ctx, cleanup: cleanupContext } = await initIsolatedTestContext(platformType));
      dir = mkdtempSync(join(tmpdir(), 'ct-gh-'));
      writeFileSync(join(dir, 'gh'), `#!/bin/sh\n[ "$1 $2 $3" = "pr view https://github.com/acme/app/pull/12" ] || exit 1\ncat '${dir}/answer.json'\n`);
      chmodSync(join(dir, 'gh'), 0o755);
      process.env.PATH = `${dir}${delimiter}${realPath}`;
    });

    afterAll(async () => {
      process.env.PATH = realPath;
      rmSync(dir, { recursive: true, force: true });
      await cleanupContext();
    });

    beforeEach(async () => {
      now = Date.now();
      github({});
      bot = await startTestBot(getPlatformBotOptions(platformType, {
        scenario: 'open-pull-request',
        skipPermissions: true,
        debug: process.env.DEBUG === '1',
      }, ctx));
    });

    afterEach(async () => {
      await bot.stop();
    });

    /** What `gh pr view --json` answers from now on. */
    function github(overrides: Record<string, unknown>): void {
      writeFileSync(join(dir, 'answer.json'), JSON.stringify({
        state: 'OPEN', author: { login: 'anne' }, headRefOid: 'abc1234def', mergeable: 'MERGEABLE', mergedBy: null,
        statusCheckRollup: [], reviews: [], comments: [], ...overrides,
      }));
    }

    /** Run the follower's timer by hand, a minute further each time. */
    async function minutePasses(): Promise<void> {
      now += 60_000;
      const manager = bot.sessionManager as unknown as { pullRequestFollower: { tick(at: Date): Promise<void> } };
      await manager.pullRequestFollower.tick(new Date(now));
    }

    async function startAndOpenPullRequest(): Promise<string> {
      const root = await startSession(ctx, 'Fix it and open a PR', bot.botUsername);
      await waitForPostMatching(ctx, root.id, /I opened the pull request/, { timeout: 30000 });
      // The follower leaves a session alone while its turn is open.
      await waitFor(() => new PullRequestsStore().list(bot.platformId).length === 1 &&
        bot.sessionManager.registry.find(bot.platformId, root.id)?.openTurnAt === undefined,
      { timeout: 10000, interval: 50, description: 'the turn to end' });
      return root.id;
    }

    const failed = { statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-25T10:00:00Z' }] };

    it('reports what happens, and hands a failure to a paused session on 👍', async () => {
      const threadId = await startAndOpenPullRequest();
      await minutePasses();
      await waitForPostMatching(ctx, threadId, /Following.*12/, { timeout: 10000 });

      await killSession(bot.sessionManager, threadId, false);
      await waitFor(() => bot.sessionManager.registry.size === 0, { timeout: 10000, description: 'the session to be paused' });

      github(failed);
      await minutePasses();
      await minutePasses();
      const report = await waitForPostMatching(ctx, threadId, /Checks failed on .*unit/, { timeout: 10000 });

      await addReaction(ctx, report.id, '+1');
      await waitForPostMatching(ctx, threadId, /Looking into the pull request now/, { timeout: 30000 });
      expect(bot.sessionManager.registry.size).toBe(1);

      github({ ...failed, state: 'MERGED', mergedBy: { login: 'bob' } });
      await waitFor(async () => {
        await minutePasses();
        return (await getThreadPosts(ctx, threadId)).some((p) => /Merged by .*bob/.test(p.message));
      }, { timeout: 30000, interval: 250, description: 'the merge to be reported' });
      expect(new PullRequestsStore().list(bot.platformId)).toEqual([]);
    });

    it('hands a failure to a running session on 👍', async () => {
      const threadId = await startAndOpenPullRequest();
      github(failed);
      await minutePasses();
      await minutePasses();
      const report = await waitForPostMatching(ctx, threadId, /Checks failed on .*unit/, { timeout: 10000 });
      await addReaction(ctx, report.id, '+1');
      await waitForPostMatching(ctx, threadId, /Looking into the pull request now/, { timeout: 30000 });
    });

    it('!pr unfollow works in a paused thread', async () => {
      const threadId = await startAndOpenPullRequest();
      await killSession(bot.sessionManager, threadId, false);
      await waitFor(() => bot.sessionManager.registry.size === 0, { timeout: 10000, description: 'the session to be paused' });
      await sendCommand(ctx, threadId, '!pr unfollow 12');
      await waitForPostMatching(ctx, threadId, /No longer following/, { timeout: 10000 });
      expect(new PullRequestsStore().list(bot.platformId)).toEqual([]);
      expect(bot.sessionManager.registry.size).toBe(0);
    });
  });
});
