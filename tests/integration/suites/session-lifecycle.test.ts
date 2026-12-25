/**
 * Session Lifecycle Integration Tests
 *
 * Tests the complete session lifecycle: @mention -> session start -> response -> end
 * Uses the mock Claude CLI for deterministic testing.
 *
 * Parameterized to run against both Mattermost and Slack platforms.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { loadConfig } from '../setup/config.js';
import {
  createPlatformTestApi,
  type PlatformTestApi,
  type PlatformType,
  MattermostTestApi,
} from '../fixtures/platform-test-api.js';
import {
  initIsolatedTestContext,
  initAdminApi,
  startSession,
  waitForBotResponse,
  waitForPostMatching,
  sendFollowUp,
  getThreadPosts,
  waitForSessionEnded,
  waitForSessionActive,
  waitForStableBotPostCount,
  getPlatformBotOptions,
  type TestSessionContext,
} from '../helpers/session-helpers.js';
import { startTestBot, stopSharedBot, type TestBot } from '../helpers/bot-starter.js';
import { waitFor } from '../helpers/wait-for.js';
import { findSession, isInSessionThread } from '../helpers/session-lookup.js';

// Skip if not running integration tests
const SKIP = !process.env.INTEGRATION_TEST;

// Determine which platforms to test based on environment
const TEST_PLATFORMS = (process.env.TEST_PLATFORMS || 'mattermost').split(',') as PlatformType[];

describe.skipIf(SKIP)('Session Lifecycle', () => {
  // Run tests for each configured platform
  describe.each(TEST_PLATFORMS)('%s platform', (platformType) => {
    let config: ReturnType<typeof loadConfig>;
    let ctx: TestSessionContext;
    let bot: TestBot;
    const testThreadIds: string[] = [];

    // Mattermost-specific: admin API for privileged operations (cleanup)
    let adminApi: MattermostTestApi | null = null;
    let cleanupContext: () => Promise<void> = async () => {};

    // Helper to get bot username based on platform
    const getBotUsername = () => {
      if (platformType === 'mattermost') {
        return bot?.botUsername ?? (bot?.botUsername ?? config.mattermost.bot.username);
      }
      // Slack mock server uses 'claude-test-bot' by default
      return 'claude-test-bot';
    };

    // Helper to get test user token for platform
    const getUser2Token = () => {
      if (platformType === 'mattermost') {
        return config.mattermost.testUsers[1]?.token;
      }
      // Slack uses bot token for all operations in tests
      return config.slack?.botToken;
    };

    // Helper to get test user username
    const getUser1Username = () => {
      if (platformType === 'mattermost') {
        return config.mattermost.testUsers[0]?.username;
      }
      return config.slack?.testUsers[0]?.username || 'testuser1';
    };

    // Helper to create a second user API for unauthorized user tests (Mattermost only)
    const createUser2Api = (): PlatformTestApi | null => {
      if (platformType === 'mattermost') {
        const user2Token = config.mattermost.testUsers[1]?.token;
        if (!user2Token) return null;
        return createPlatformTestApi('mattermost', {
          baseUrl: config.mattermost.url,
          token: user2Token,
        });
      }
      // Slack doesn't support multiple user tokens in the same way
      return null;
    };

    beforeAll(async () => {
      config = loadConfig();

      // Set up admin API for Mattermost cleanup
      if (platformType === 'mattermost') {
        adminApi = initAdminApi();
      }

      // Isolated channel per suite so concurrent suites don't cross-talk
      // (sticky storms / thread write races) in the shared config channel.
      ({ ctx, cleanup: cleanupContext } = await initIsolatedTestContext(platformType));

      // Start the test bot with simple-response scenario
      bot = await startTestBot(getPlatformBotOptions(platformType, {
        scenario: 'simple-response',
        skipPermissions: true,
        debug: process.env.DEBUG === '1',
      }, ctx));
    });

    afterAll(async () => {
      // Stop the bot
      await stopSharedBot();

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

    afterEach(async () => {
      // Kill all sessions between tests to avoid interference
      await bot.sessionManager.killAllSessions();
      await new Promise((r) => setTimeout(r, 200));
    });

    describe('Session Start', () => {
      it('should start a session when @mentioned', async () => {
        const rootPost = await startSession(ctx, 'Hello, what can you do?', getBotUsername());
        testThreadIds.push(rootPost.id);

        // Wait for bot to respond
        const botResponses = await waitForBotResponse(ctx, rootPost.id, {
          timeout: 30000,
          minResponses: 1,
        });

        expect(botResponses.length).toBeGreaterThanOrEqual(1);

        // Bot should have posted something (session header or response)
        const allPosts = await getThreadPosts(ctx, rootPost.id);
        const botPosts = allPosts.filter((p) => ctx.botUserIds.includes(p.userId));
        expect(botPosts.length).toBeGreaterThanOrEqual(1);
      });

      it('should reject unauthorized users', async () => {
        // This test requires platform-specific user management
        // Only run for Mattermost which has proper multi-user support
        if (platformType !== 'mattermost') {
          console.log('Skipping unauthorized user test - platform does not support multi-user tokens');
          return;
        }

        // Create a second API client for unauthorized user
        // Note: We'll use testuser2 who should NOT be in allowed users
        const user2Token = getUser2Token();
        if (!user2Token) {
          console.log('Skipping unauthorized user test - no second test user');
          return;
        }

        // For this test, we need to restart the bot with ONLY testuser1 allowed
        // This explicitly excludes testuser2 from the allowed list
        const user1Username = getUser1Username();
        await bot.stop();
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'simple-response',
          skipPermissions: true,
          allowedUsersOverride: user1Username ? [user1Username] : [], // Only user1 allowed
        }, ctx));

        // Create API client for testuser2
        const user2Api = createUser2Api();
        if (!user2Api) {
          console.log('Skipping unauthorized user test - could not create user2 API');
          return;
        }

        // testuser2 tries to start a session (should be rejected since not in allowed list)
        const user2Id = config.mattermost.testUsers[1]?.userId || '';
        const rootPost = await user2Api.createPost({
          channelId: ctx.channelId,
          message: `@${getBotUsername()} hello`,
          userId: user2Id,
        });
        testThreadIds.push(rootPost.id);

        // Wait for bot to respond with authorization error
        const botResponse = await waitForBotResponse(ctx, rootPost.id, {
          timeout: 10000,
          minResponses: 1,
        });

        // Bot should post an authorization error message (not start a session)
        expect(botResponse.length).toBeGreaterThanOrEqual(1);
        const responseText = botResponse[0].message.toLowerCase();

        // The bot should indicate the user is not authorized
        expect(
          responseText.includes('not authorized') ||
          responseText.includes('not allowed') ||
          responseText.includes('permission') ||
          responseText.includes('allowed users')
        ).toBe(true);

        // Session should NOT be active for this unauthorized user
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(false);
      });

      it('should require a prompt with the mention', async () => {
        // Just mention the bot without a prompt
        const rootPost = await ctx.api.createPost({
          channelId: ctx.channelId,
          message: `@${getBotUsername()}`,
          userId: ctx.testUserId, // Pass user ID for Slack mock server
        });
        testThreadIds.push(rootPost.id);

        // Wait for bot response
        const botResponses = await waitForBotResponse(ctx, rootPost.id, {
          timeout: 30000,
          minResponses: 1,
        });

        // Bot should respond asking for a request
        expect(botResponses.length).toBeGreaterThanOrEqual(1);
        const response = botResponses[0].message;
        expect(response).toMatch(/mention|request/i);
      });
    });

    describe('Follow-up Messages', () => {
      it('should handle follow-up messages in a session', async () => {
        // Restart bot with the persistent scenario so we can send follow-ups
        await bot.stop();
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'persistent-session',
          skipPermissions: true,
        }, ctx));

        // Start a session
        const rootPost = await startSession(ctx, 'Start a conversation', getBotUsername());
        testThreadIds.push(rootPost.id);

        // Wait for initial response
        const initialResponses = await waitForBotResponse(ctx, rootPost.id, {
          timeout: 30000,
          minResponses: 1,
        });

        // Record initial bot post count
        const initialBotPostCount = initialResponses.length;
        expect(initialBotPostCount).toBeGreaterThanOrEqual(1);

        // Send a follow-up message
        await sendFollowUp(ctx, rootPost.id, 'This is a follow-up message');

        // Wait for follow-up response (should get at least one more bot post)
        const followUpResponses = await waitForBotResponse(ctx, rootPost.id, {
          timeout: 30000,
          minResponses: initialBotPostCount + 1, // Expect at least one more response
        });

        // Bot should have responded to the follow-up
        expect(followUpResponses.length).toBeGreaterThan(initialBotPostCount);
      });

      it('sends user turns to Claude raw when userAttribution is not configured (default off)', async () => {
        // PR-safety: a default config must produce the pre-feature wire
        // format — no [@username]: prefix on anything Claude receives.
        await bot.stop();
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'persistent-session',
          skipPermissions: true,
        }, ctx));

        const rootPost = await startSession(ctx, 'Attribution default check', getBotUsername());
        testThreadIds.push(rootPost.id);
        await waitForBotResponse(ctx, rootPost.id, { timeout: 30000, minResponses: 1 });
        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 10000 });

        await sendFollowUp(ctx, rootPost.id, 'raw follow-up please');

        // The mock Claude logs every stdin line to its own stderr (see
        // getLastStderr()); poll until the follow-up shows up there.
        const stderr = await waitFor(
          () => {
            const session = findSession(bot.sessionManager, rootPost.id);
            const s = session?.claude.getLastStderr() ?? '';
            return s.includes('raw follow-up please') ? s : null;
          },
          { timeout: 5000, interval: 200, description: 'mock Claude stderr to show the raw follow-up' },
        );

        // Neither the initial prompt nor the follow-up may carry a prefix.
        expect(stderr).not.toContain('[@');
      });

      it('should ignore side conversations (@other_user)', async () => {
        // Restart bot with simple-response to ensure session ends cleanly
        await bot.stop();
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'simple-response',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
        }, ctx));

        // Start a session
        const rootPost = await startSession(ctx, 'Hello bot', getBotUsername());
        testThreadIds.push(rootPost.id);

        // Wait for the reply itself. The session header also counts as a bot
        // response, and before the CLI has started "session ended" is already
        // true, so a slow start would let the message below reach a live session.
        await waitForPostMatching(ctx, rootPost.id, /mock response/, { timeout: 30000 });

        // Wait for session to end (result event processed)
        await waitForSessionEnded(bot.sessionManager, rootPost.id, { timeout: 5000 });

        // Let the ended session's output settle in the read API before acting.
        await waitForStableBotPostCount(ctx, rootPost.id, {
          timeout: 5000,
          stableFor: 500,
        });

        // Send a message to someone else in the thread (not @mentioning the bot).
        // Keep the created post so we can compare against its creation time.
        const sideConvo = await sendFollowUp(ctx, rootPost.id, 'Hey team, what do you think about this?');

        // Give the bot a window to (wrongly) respond, if it were going to.
        await waitForStableBotPostCount(ctx, rootPost.id, {
          timeout: 2000,
          stableFor: 500,
        });

        // Bot should not have started a new session or responded to the non-mention.
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(false);

        // Correct-by-construction check, immune to Mattermost's read-visibility lag:
        // a genuine bot *response* to the side conversation would be created AFTER
        // it, whereas any post from the just-ended session was created BEFORE it.
        // So assert no bot post exists that was created after the side-conversation
        // message. (The previous `afterCount === initialCount` assertion flaked when
        // a post from the ended session became readable via the API just after the
        // baseline window closed — a test read-timing race, not a resume bug: the
        // ended session is soft-deleted and `resumePausedSession` reads `load()`,
        // which excludes soft-deleted sessions, so the reply is a genuine no-op.)
        const postsAfter = await getThreadPosts(ctx, rootPost.id);
        const botRepliesAfterSideConvo = postsAfter.filter(
          (p) => ctx.botUserIds.includes(p.userId) && p.createAt > sideConvo.createAt,
        );
        expect(botRepliesAfterSideConvo).toEqual([]);
      });
    });

    describe('Session End', () => {
      it('should complete session after receiving result event', async () => {
        // Start a session with simple-response (ends after one response)
        await bot.stop();
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'simple-response',
          skipPermissions: true,
        }, ctx));

        const rootPost = await startSession(ctx, 'Give me a simple response', getBotUsername());
        testThreadIds.push(rootPost.id);

        // Wait for response
        await waitForBotResponse(ctx, rootPost.id, {
          timeout: 30000,
          minResponses: 1,
        });

        // Session should complete (mock sends result event)
        // Wait for the session to end
        await waitForSessionEnded(bot.sessionManager, rootPost.id, { timeout: 5000 });

        // Session should no longer be active
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(false);

        // Verify bot did respond
        const allPosts = await getThreadPosts(ctx, rootPost.id);
        const botPosts = allPosts.filter((p) => ctx.botUserIds.includes(p.userId));
        expect(botPosts.length).toBeGreaterThanOrEqual(1);
      });
    });

    describe('Concurrent Sessions', () => {
      it('should handle multiple sessions in different threads', async () => {
        // Start two sessions nearly simultaneously
        const rootPost1 = await startSession(ctx, 'Session 1', getBotUsername());
        const rootPost2 = await startSession(ctx, 'Session 2', getBotUsername());

        testThreadIds.push(rootPost1.id);
        testThreadIds.push(rootPost2.id);

        // Wait for both to respond
        await Promise.all([
          waitForBotResponse(ctx, rootPost1.id, { timeout: 30000, minResponses: 1 }),
          waitForBotResponse(ctx, rootPost2.id, { timeout: 30000, minResponses: 1 }),
        ]);

        // Both should have responses
        const posts1 = await getThreadPosts(ctx, rootPost1.id);
        const posts2 = await getThreadPosts(ctx, rootPost2.id);

        const botPosts1 = posts1.filter((p) => ctx.botUserIds.includes(p.userId));
        const botPosts2 = posts2.filter((p) => ctx.botUserIds.includes(p.userId));

        expect(botPosts1.length).toBeGreaterThanOrEqual(1);
        expect(botPosts2.length).toBeGreaterThanOrEqual(1);
      });
    });
  });
});
