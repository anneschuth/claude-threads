/**
 * Session Resume Integration Tests
 *
 * Tests session persistence and resume functionality including:
 * - Resume via reaction emoji
 * - Resume after bot restart (simulated by stopping and starting bot)
 *
 * Parameterized to run against both Mattermost and Slack platforms.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { loadConfig } from '../setup/config.js';
import {
  type PlatformType,
  MattermostTestApi,
} from '../fixtures/platform-test-api.js';
import {
  initIsolatedTestContext,
  startSession,
  sendFollowUp,
  waitForBotResponse,
  waitForPostMatching,
  waitForSessionHeader,
  waitForSessionActive,
  waitForSessionEnded,
  addReaction,
  waitForReactionProcessed,
  getPlatformBotOptions,
  type TestSessionContext,
} from '../helpers/session-helpers.js';
import { startTestBot, type TestBot } from '../helpers/bot-starter.js';
import { readFileSync } from 'node:fs';
import { hasPausedSession, isInSessionThread, killSession } from '../helpers/session-lookup.js';

// Skip if not running integration tests
const SKIP = !process.env.INTEGRATION_TEST;

// Determine which platforms to test based on environment
const TEST_PLATFORMS = (process.env.TEST_PLATFORMS || 'mattermost').split(',') as PlatformType[];

describe.skipIf(SKIP)('Session Resume', () => {
  // Run tests for each configured platform
  describe.each(TEST_PLATFORMS)('%s platform', (platformType) => {
    let config: ReturnType<typeof loadConfig>;
    let ctx: TestSessionContext;
    let bot: TestBot;
    const testThreadIds: string[] = [];

    // Mattermost-specific: admin API for privileged operations (cleanup)
    let adminApi: MattermostTestApi | null = null;
    let cleanupContext: () => Promise<void> = async () => {};

    beforeAll(async () => {
      config = loadConfig();
      // Isolated channel per suite so concurrent suites don't cross-talk
      // (sticky storms / thread write races) in the shared config channel.
      ({ ctx, cleanup: cleanupContext } = await initIsolatedTestContext(platformType));

      if (platformType === 'mattermost') {
        adminApi = new MattermostTestApi(config.mattermost.url, config.mattermost.admin.token!);
      }

      // Start the test bot with persistent-session scenario
      bot = await startTestBot(getPlatformBotOptions(platformType, {
        scenario: 'persistent-session',
        skipPermissions: true,
        debug: process.env.DEBUG === '1',
      }, ctx));
    });

    afterAll(async () => {
      await bot.stop();

      // Clean up test threads (Mattermost only - Slack mock handles its own cleanup)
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
      // Longer delay in CI to ensure cleanup completes before next test
      await new Promise((r) => setTimeout(r, process.env.CI ? 500 : 200));
    });

    /**
     * Get the bot username for the current platform
     */
    function getBotUsername(): string {
      if (platformType === 'mattermost') {
        return bot?.botUsername ?? (bot?.botUsername ?? config.mattermost.bot.username);
      }
      // Slack - use default or config
      return config.slack?.botUsername || 'claude-test-bot';
    }

    /**
     * Get the test user's username for the current platform
     */
    function getTestUsername(): string {
      if (platformType === 'mattermost') {
        return config.mattermost.testUsers[0].username;
      }
      return config.slack?.testUsers[0]?.username || 'testuser1';
    }

    describe('Resume that keeps failing', () => {
      it('pauses the session after three failures and resumes it on a later message', async () => {
        const rootPost = await startSession(ctx, 'Test failing resume', getBotUsername());
        testThreadIds.push(rootPost.id);
        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 15000 });
        await waitForSessionHeader(ctx, rootPost.id, { timeout: 30000, sessionManager: bot.sessionManager });
        await new Promise((r) => setTimeout(r, 200));
        await killSession(bot.sessionManager, rootPost.id, false);
        await waitForSessionEnded(bot.sessionManager, rootPost.id, { timeout: 5000 });

        process.env.MOCK_RESUME_FAIL = '1';
        try {
          for (const notice of [/attempt 1\/3/, /attempt 2\/3/, /Session paused/]) {
            await sendFollowUp(ctx, rootPost.id, 'try again');
            await waitForPostMatching(ctx, rootPost.id, notice, { timeout: 15000 });
            await waitForSessionEnded(bot.sessionManager, rootPost.id, { timeout: 5000 });
          }
        } finally {
          delete process.env.MOCK_RESUME_FAIL;
        }
        // The failed resume still finishes its own posts; a message in that
        // window joins it. No human types that fast.
        await new Promise((r) => setTimeout(r, 2000));
        const stored = JSON.parse(readFileSync(bot.sessionsPath, 'utf-8')) as {
          sessions: Record<string, { threadId: string; isPaused?: boolean }>;
        };
        expect(Object.values(stored.sessions).find((s) => s.threadId === rootPost.id)?.isPaused).toBe(true);

        await sendFollowUp(ctx, rootPost.id, 'and now it works');
        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 15000 });
        await new Promise((r) => setTimeout(r, 1000));
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);
      });
    });

    describe('Resume via Emoji Reaction', () => {
      it('should resume killed session with arrows_counterclockwise reaction on session header', async () => {
        // Start a session
        const rootPost = await startSession(ctx, 'Test resume session', getBotUsername());
        testThreadIds.push(rootPost.id);

        // Wait for session to be registered
        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 15000 });

        // Get the session header post (the one with logo/version, NOT assistant response)
        const sessionHeaderPost = await waitForSessionHeader(ctx, rootPost.id, { timeout: 30000, sessionManager: bot.sessionManager });

        // Small delay to ensure session is persisted before we kill it
        // (persistence happens asynchronously after first response)
        await new Promise((r) => setTimeout(r, 200));

        // Kill the session but preserve persistence (simulating timeout)
        // Pass false to keep the session persisted for resume
        await killSession(bot.sessionManager, rootPost.id, false);
        await waitForSessionEnded(bot.sessionManager, rootPost.id, { timeout: 5000 });

        // Session should be ended
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(false);

        // React with arrows_counterclockwise to resume and wait for it to be processed
        await addReaction(ctx, sessionHeaderPost.id, 'arrows_counterclockwise');
        await waitForReactionProcessed(
          ctx,
          bot.sessionManager,
          bot.platformId,
          sessionHeaderPost.id,
          rootPost.id,
          'arrows_counterclockwise',
          getTestUsername(),
          'active',
          { timeout: 15000 }
        );

        // Session should be resumed
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);
      });

      it('should resume with arrow_forward emoji', async () => {
        const rootPost = await startSession(ctx, 'Test arrow forward resume', getBotUsername());
        testThreadIds.push(rootPost.id);

        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 15000 });

        // Get the session header post (the one with logo/version)
        const sessionHeaderPost = await waitForSessionHeader(ctx, rootPost.id, { timeout: 30000, sessionManager: bot.sessionManager });

        // Small delay to ensure session is persisted
        await new Promise((r) => setTimeout(r, 200));

        // Kill session but preserve for resume
        await killSession(bot.sessionManager, rootPost.id, false);
        await waitForSessionEnded(bot.sessionManager, rootPost.id, { timeout: 5000 });

        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(false);

        // React with arrow_forward and wait for it to be processed
        await addReaction(ctx, sessionHeaderPost.id, 'arrow_forward');
        await waitForReactionProcessed(
          ctx,
          bot.sessionManager,
          bot.platformId,
          sessionHeaderPost.id,
          rootPost.id,
          'arrow_forward',
          getTestUsername(),
          'active',
          { timeout: 15000 }
        );

        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);
      });

      it('should resume with repeat emoji', async () => {
        const rootPost = await startSession(ctx, 'Test repeat resume', getBotUsername());
        testThreadIds.push(rootPost.id);

        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 15000 });

        // Get the session header post (the one with logo/version)
        const sessionHeaderPost = await waitForSessionHeader(ctx, rootPost.id, { timeout: 30000, sessionManager: bot.sessionManager });

        // Small delay to ensure session is persisted
        await new Promise((r) => setTimeout(r, 200));

        // Kill session but preserve for resume
        await killSession(bot.sessionManager, rootPost.id, false);
        await waitForSessionEnded(bot.sessionManager, rootPost.id, { timeout: 5000 });

        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(false);

        // React with repeat and wait for it to be processed
        await addReaction(ctx, sessionHeaderPost.id, 'repeat');
        await waitForReactionProcessed(
          ctx,
          bot.sessionManager,
          bot.platformId,
          sessionHeaderPost.id,
          rootPost.id,
          'repeat',
          getTestUsername(),
          'active',
          { timeout: 15000 }
        );

        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);
      });

      it('should not resume if session is already active', async () => {
        const rootPost = await startSession(ctx, 'Test no double resume', getBotUsername());
        testThreadIds.push(rootPost.id);

        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 15000 });

        // Get the session header post (the one with logo/version)
        const sessionHeaderPost = await waitForSessionHeader(ctx, rootPost.id, { timeout: 30000, sessionManager: bot.sessionManager });

        // Session is active
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);

        // React with arrows_counterclockwise while session is still active
        await addReaction(ctx, sessionHeaderPost.id, 'arrows_counterclockwise');

        // Wait a bit for any potential processing
        await new Promise((r) => setTimeout(r, 500));

        // Session should still be active (no duplicate created)
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);
        expect(bot.sessionManager.registry.size).toBe(1);
      });
    });

    describe('Resume After Bot Restart', () => {
      it('should auto-resume sessions on bot restart', async () => {
        // Start a session
        const rootPost = await startSession(ctx, 'Test bot restart resume', getBotUsername());
        testThreadIds.push(rootPost.id);

        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 15000 });

        await waitForBotResponse(ctx, rootPost.id, {
          timeout: 30000,
          minResponses: 1,
        });

        // Verify session is active
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);

        // Save the sessions path before stopping (needed for restart)
        const savedSessionsPath = bot.sessionsPath;

        // Stop the bot but preserve sessions
        await bot.stopAndPreserveSessions();

        // Small delay
        await new Promise((r) => setTimeout(r, 200));

        // Restart the bot without clearing persisted sessions
        // Pass the same sessionsPath to find the persisted session
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'persistent-session',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
          clearPersistedSessions: false, // Keep persisted sessions
          sessionsPath: savedSessionsPath, // Reuse same sessions file
          platformIdOverride: bot.platformId, // As config.yaml does in production
        }, ctx));

        // The bot resumes persisted sessions when it starts
        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 15000 });
      });

      it('should keep real task subjects after restart (TaskTracker restore)', async () => {
        // Scenario: turn 1 creates two tasks ("Analyze requirements",
        // "Write the report") and leaves them incomplete; turn 2 — played
        // after the bot restarts — marks task #1 completed via TaskUpdate.
        // Without TaskTracker persistence the restarted tracker is empty, so
        // the turn-2 update renders a "Task #1" placeholder instead of the
        // real subject.
        await bot.stop();
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'task-list-partial',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
        }, ctx));

        const rootPost = await startSession(ctx, 'Track this work with tasks', getBotUsername());
        testThreadIds.push(rootPost.id);

        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 15000 });
        await waitForBotResponse(ctx, rootPost.id, { timeout: 30000, minResponses: 1 });

        // Turn 1 rendered: "Analyze requirements" in progress (real subject).
        await waitForPostMatching(ctx, rootPost.id, /🔄 \*{1,2}Analyze requirements/, {
          timeout: 30000,
        });

        // Pin the TURN-END persist path end-to-end: once turn 1's result has
        // been processed, the tracker snapshot must be on disk — BEFORE any
        // graceful-shutdown persist gets a chance to write it. (Persistence
        // is chained after the op chain settles, so poll briefly.)
        const persistDeadline = Date.now() + 20000;
        let persistedTracker: Array<{ subject?: string }> | undefined;
        while (Date.now() < persistDeadline) {
          try {
            const raw = JSON.parse(readFileSync(bot.sessionsPath, 'utf-8')) as {
              sessions?: Record<string, { taskTrackerState?: Array<{ subject?: string }> }>;
            };
            persistedTracker = Object.values(raw.sessions ?? {})
              .map((s) => s.taskTrackerState)
              .find((t) => Array.isArray(t) && t.length > 0);
            if (persistedTracker) break;
          } catch {
            // File mid-write or not yet created — keep polling
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        expect(persistedTracker?.map((t) => t.subject)).toEqual([
          'Analyze requirements',
          'Write the report',
        ]);

        // Restart the bot, preserving persisted sessions. The platform id
        // must survive the restart too (persisted sessions are keyed by
        // platformId:threadId) — in production it comes from config.yaml and
        // is stable; the test harness mints a fresh one per start unless
        // overridden.
        const savedSessionsPath = bot.sessionsPath;
        const savedPlatformId = bot.platformId;
        await bot.stopAndPreserveSessions();
        await new Promise((r) => setTimeout(r, 200));

        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'task-list-partial',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
          clearPersistedSessions: false,
          sessionsPath: savedSessionsPath,
          platformIdOverride: savedPlatformId,
        }, ctx));

        // Wait until the session is back (auto-resumed or paused-for-resume),
        // and fail HERE with a clear message if it never comes back — a
        // fall-through would surface later as an unhelpful post-wait timeout.
        const resumeDeadline = Date.now() + 15000;
        let sessionCameBack = false;
        while (Date.now() < resumeDeadline) {
          if (
            isInSessionThread(bot.sessionManager, rootPost.id) ||
            hasPausedSession(bot.sessionManager, rootPost.id)
          ) {
            sessionCameBack = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        expect(sessionCameBack).toBe(true);

        // Drive turn 2: the mock CLI resumes its persisted scenario state and
        // emits TaskUpdate(taskId: "1", status: completed).
        await sendFollowUp(ctx, rootPost.id, 'Continue with the tasks');

        // The re-rendered task list must show the REAL subject as completed
        // (✅ + strikethrough). This can only happen if the restored tracker
        // still maps task id 1 → "Analyze requirements".
        const taskPost = await waitForPostMatching(
          ctx,
          rootPost.id,
          /✅ ~{1,2}Analyze requirements~{1,2}/,
          { timeout: 30000 },
        );

        // And the rendered list must not have degraded to placeholders.
        expect(taskPost.message).not.toContain('Task #1');
        expect(taskPost.message).toContain('Write the report');
      });
    });
  });
});
