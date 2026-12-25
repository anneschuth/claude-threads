/**
 * Session Error Handling Integration Tests
 *
 * Tests error scenarios: Claude CLI errors, crashes, and unexpected exits.
 *
 * Parameterized to run against both Mattermost and Slack platforms.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { loadConfig } from '../setup/config.js';
import { MattermostTestApi } from '../fixtures/mattermost/api-helpers.js';
import {
  initIsolatedTestContext,
  startSession,
  waitForBotResponse,
  waitForSessionActive,
  waitForSessionEnded,
  getThreadPosts,
  getPlatformBotOptions,
  type TestSessionContext,
} from '../helpers/session-helpers.js';
import { startTestBot, type TestBot } from '../helpers/bot-starter.js';
import { type PlatformType } from '../fixtures/platform-test-api.js';
import { isInSessionThread } from '../helpers/session-lookup.js';

// Skip if not running integration tests
const SKIP = !process.env.INTEGRATION_TEST;

// Determine which platforms to test based on environment
const TEST_PLATFORMS = (process.env.TEST_PLATFORMS || 'mattermost').split(',') as PlatformType[];

describe.skipIf(SKIP)('Session Error Handling', () => {
  describe.each(TEST_PLATFORMS)('%s platform', (platformType) => {
    let config: ReturnType<typeof loadConfig>;
    let ctx: TestSessionContext;
    const testThreadIds: string[] = [];

    // Mattermost-specific: admin API for cleanup
    let adminApi: MattermostTestApi | null = null;
    let cleanupContext: () => Promise<void> = async () => {};

    beforeAll(async () => {
      config = loadConfig();
      // Isolated channel per suite so concurrent suites don't cross-talk
      // (sticky storms / thread write races) in the shared config channel.
      ({ ctx, cleanup: cleanupContext } = await initIsolatedTestContext(platformType));

      // Set up admin API for Mattermost cleanup
      if (platformType === 'mattermost') {
        adminApi = new MattermostTestApi(config.mattermost.url, config.mattermost.admin.token!);
      }
    });

    afterAll(async () => {
      // Clean up test threads (Mattermost only - has admin API)
      if (adminApi) {
        for (const threadId of testThreadIds) {
          try {
            await adminApi.deletePost(threadId);
          } catch {
            // Ignore cleanup errors
          }
        }
      }
      // Remove the isolated channel.
      await cleanupContext();
    });

    describe('Claude CLI Error Response', () => {
      let bot: TestBot;

      afterEach(async () => {
        if (bot) {
          await bot.stop();
        }
      });

      it('should handle error response from Claude CLI', async () => {
        // Start bot with error-response scenario
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'error-response',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
        }, ctx));

        const botUsername = platformType === 'mattermost'
          ? (bot?.botUsername ?? config.mattermost.bot.username)
          : 'claude-test-bot';

        // Start a session
        const rootPost = await startSession(ctx, 'Trigger an error', botUsername);
        testThreadIds.push(rootPost.id);

        // Wait for the error response
        await waitForBotResponse(ctx, rootPost.id, { timeout: 30000, minResponses: 1 });

        // Check for error indication in posts
        const allPosts = await getThreadPosts(ctx, rootPost.id);
        const botPosts = allPosts.filter((p) => ctx.botUserIds.includes(p.userId));

        // Should have at least the assistant response
        expect(botPosts.length).toBeGreaterThanOrEqual(1);

        // Wait for session to end after error result
        await waitForSessionEnded(bot.sessionManager, rootPost.id, { timeout: 2000 });
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(false);
      });

      it('should display error message to user', async () => {
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'error-response',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
        }, ctx));

        const botUsername = platformType === 'mattermost'
          ? (bot?.botUsername ?? config.mattermost.bot.username)
          : 'claude-test-bot';

        const rootPost = await startSession(ctx, 'Show me an error', botUsername);
        testThreadIds.push(rootPost.id);

        // Wait for response (includes error)
        await waitForBotResponse(ctx, rootPost.id, { timeout: 30000, minResponses: 1 });

        // Wait for session to end
        await new Promise((r) => setTimeout(r, 500));

        // Check that an error or session end message was posted
        const allPosts = await getThreadPosts(ctx, rootPost.id);
        const botPosts = allPosts.filter((p) => ctx.botUserIds.includes(p.userId));

        // Should have assistant message and potentially an error/end message
        expect(botPosts.length).toBeGreaterThanOrEqual(1);

        // Look for any indication of the session ending
        const hasEndMessage = botPosts.some((p) =>
          /error|ended|complete|session/i.test(p.message)
        );

        // Either there's an end message or the session just ended
        expect(hasEndMessage || !isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);
      });
    });

    describe('Claude CLI Unexpected Exit', () => {
      let bot: TestBot;

      afterEach(async () => {
        if (bot) {
          await bot.stop();
        }
      });

      it('should handle session ending with simple response', async () => {
        // Use simple-response which sends a result event
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'simple-response',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
        }, ctx));

        const botUsername = platformType === 'mattermost'
          ? (bot?.botUsername ?? config.mattermost.bot.username)
          : 'claude-test-bot';

        const rootPost = await startSession(ctx, 'Quick question', botUsername);
        testThreadIds.push(rootPost.id);

        // Wait for response
        await waitForBotResponse(ctx, rootPost.id, { timeout: 30000, minResponses: 1 });

        // Wait for the session to end. A fixed sleep raced teardown here:
        // the mock CLI's exit and the bot's cleanup are asynchronous, and
        // 500ms was only usually enough. Bounded wait instead of re-rolling.
        await waitForSessionEnded(bot.sessionManager, rootPost.id, { timeout: 10000 });

        // Session should have ended cleanly
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(false);

        // Should have the assistant response
        const allPosts = await getThreadPosts(ctx, rootPost.id);
        const botPosts = allPosts.filter((p) => ctx.botUserIds.includes(p.userId));
        expect(botPosts.length).toBeGreaterThanOrEqual(1);
      });
    });

    describe('Session Recovery', () => {
      let bot: TestBot;

      afterEach(async () => {
        if (bot) {
          await bot.stop();
        }
      });

      it('should allow starting new session after error', async () => {
        const botUsernameFor = (b: TestBot | undefined) =>
          platformType === 'mattermost'
            ? (b?.botUsername ?? config.mattermost.bot.username)
            : 'claude-test-bot';

        // First session with error
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'error-response',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
        }, ctx));

        const rootPost1 = await startSession(ctx, 'First session', botUsernameFor(bot));
        testThreadIds.push(rootPost1.id);

        await waitForBotResponse(ctx, rootPost1.id, { timeout: 30000, minResponses: 1 });

        // Wait for session to be cleaned up after error
        // We use try/catch since the important part is that a new session can start
        try {
          await waitForSessionEnded(bot.sessionManager, rootPost1.id, { timeout: 2000 });
        } catch {
          // Session might already be ended, that's fine
        }

        // Stop and restart with different scenario
        await bot.stop();

        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'persistent-session',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
        }, ctx));

        // Start second session — use the new bot's username (pool gives us a different one)
        const rootPost2 = await startSession(ctx, 'Second session', botUsernameFor(bot));
        testThreadIds.push(rootPost2.id);

        // Wait for session to be active (persistent-session keeps it alive)
        await waitForSessionActive(bot.sessionManager, rootPost2.id, { timeout: 10000 });
        await waitForBotResponse(ctx, rootPost2.id, { timeout: 30000, minResponses: 1 });

        // Second session should be active
        expect(isInSessionThread(bot.sessionManager, rootPost2.id)).toBe(true);
      });
    });
  });
});
