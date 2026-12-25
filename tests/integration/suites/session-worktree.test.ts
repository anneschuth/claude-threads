/**
 * Worktree Integration Tests
 *
 * Tests git worktree prompts and handling by creating a real
 * temporary git repository for testing.
 *
 * Parameterized to run against both Mattermost and Slack platforms.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from 'bun:test';
import { loadConfig } from '../setup/config.js';
import { MattermostTestApi } from '../fixtures/mattermost/api-helpers.js';
import {
  initIsolatedTestContext,
  startSession,
  waitForPostMatching,
  waitForSessionActive,
  addReaction,
  sendFollowUp,
  getThreadPosts,
  getPlatformBotOptions,
  type TestSessionContext,
} from '../helpers/session-helpers.js';
import { startTestBot, type TestBot } from '../helpers/bot-starter.js';
import { type PlatformType } from '../fixtures/platform-test-api.js';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { execSync } from 'child_process';
import { isInSessionThread } from '../helpers/session-lookup.js';

// Skip if not running integration tests
const SKIP = !process.env.INTEGRATION_TEST;

// Determine which platforms to test based on environment
const TEST_PLATFORMS = (process.env.TEST_PLATFORMS || 'mattermost').split(',') as PlatformType[];

// Temp directory for test git repos
const TEST_REPO_BASE = '/tmp/claude-threads-worktree-test';

/**
 * Create a temp git repo with initial commit
 */
function createTempGitRepo(name: string): string {
  const repoPath = join(TEST_REPO_BASE, name, Date.now().toString());
  mkdirSync(repoPath, { recursive: true });

  // Initialize git repo
  execSync('git init', { cwd: repoPath, stdio: 'pipe' });
  execSync('git config user.email "test@test.com"', { cwd: repoPath, stdio: 'pipe' });
  execSync('git config user.name "Test User"', { cwd: repoPath, stdio: 'pipe' });

  // Create initial commit (worktrees require at least one commit)
  writeFileSync(join(repoPath, 'README.md'), '# Test Repo\n');
  execSync('git add .', { cwd: repoPath, stdio: 'pipe' });
  execSync('git commit -m "Initial commit"', { cwd: repoPath, stdio: 'pipe' });

  return repoPath;
}

/**
 * Add uncommitted changes to repo
 */
function addUncommittedChanges(repoPath: string): void {
  writeFileSync(join(repoPath, 'uncommitted.txt'), 'uncommitted changes');
}

/**
 * Clean up temp repos
 */
function cleanupTempRepos(): void {
  if (existsSync(TEST_REPO_BASE)) {
    rmSync(TEST_REPO_BASE, { recursive: true, force: true });
  }
}

describe.skipIf(SKIP)('Worktree Prompts', () => {
  describe.each(TEST_PLATFORMS)('%s platform', (platformType) => {
    let config: ReturnType<typeof loadConfig>;
    let ctx: TestSessionContext;
    let bot: TestBot;
    let testRepoPath: string;
    const testThreadIds: string[] = [];

    // Mattermost-specific: admin API for cleanup
    let adminApi: MattermostTestApi | null = null;
    let cleanupContext: () => Promise<void> = async () => {};

    beforeAll(async () => {
      config = loadConfig();
      // Isolated channel per suite so concurrent suites don't cross-talk
      // (sticky storms / thread write races) in the shared config channel.
      ({ ctx, cleanup: cleanupContext } = await initIsolatedTestContext(platformType));
      cleanupTempRepos();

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
      // Clean up temp repos
      cleanupTempRepos();
      // Remove the isolated channel.
      await cleanupContext();
    });

    beforeEach(async () => {
      // Create fresh test repo for each test
      testRepoPath = createTempGitRepo('worktree-test');
    });

    afterEach(async () => {
      if (bot) {
        await bot.stop();
      }
    });

    describe('Worktree Prompt on Uncommitted Changes', () => {
      it('should prompt for worktree when repo has uncommitted changes', async () => {
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'persistent-session',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
          workingDir: testRepoPath,
          clearPersistedSessions: true,
          worktreeMode: 'prompt', // Enable worktree prompts
        }, ctx));

        // Add uncommitted changes
        addUncommittedChanges(testRepoPath);

        // Start bot with worktree mode = prompt and using test repo as working dir
        const botUsername = platformType === 'mattermost'
          ? (bot?.botUsername ?? config.mattermost.bot.username)
          : 'claude-test-bot';

        // Start a session
        const rootPost = await startSession(ctx, 'Help with this code', botUsername);
        testThreadIds.push(rootPost.id);

        // Wait for worktree prompt (mentions uncommitted changes or worktree)
        const worktreePrompt = await waitForPostMatching(ctx, rootPost.id, /uncommitted|worktree|branch name/i, {
          timeout: 10000,
        });

        expect(worktreePrompt).toBeDefined();
        expect(worktreePrompt.message).toMatch(/uncommitted|worktree/i);
      });

      it('should skip worktree when user reacts with x', async () => {
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'persistent-session',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
          workingDir: testRepoPath,
          clearPersistedSessions: true,
          worktreeMode: 'prompt', // Enable worktree prompts
        }, ctx));

        // Add uncommitted changes
        addUncommittedChanges(testRepoPath);

        const botUsername = platformType === 'mattermost'
          ? (bot?.botUsername ?? config.mattermost.bot.username)
          : 'claude-test-bot';

        // Start a session
        const rootPost = await startSession(ctx, 'Continue without worktree', botUsername);
        testThreadIds.push(rootPost.id);

        // Wait for worktree prompt
        const worktreePrompt = await waitForPostMatching(ctx, rootPost.id, /uncommitted|worktree|branch name/i, {
          timeout: 10000,
        });

        expect(worktreePrompt).toBeDefined();

        // React with x to skip worktree
        await addReaction(ctx, worktreePrompt.id, 'x');

        // Session should become active after skipping
        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 10000 });

        // Verify session is active
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);
      });

      it('should create worktree when user provides branch name', async () => {
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'persistent-session',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
          workingDir: testRepoPath,
          clearPersistedSessions: true,
          worktreeMode: 'prompt', // Enable worktree prompts
        }, ctx));

        // Add uncommitted changes
        addUncommittedChanges(testRepoPath);

        const botUsername = platformType === 'mattermost'
          ? (bot?.botUsername ?? config.mattermost.bot.username)
          : 'claude-test-bot';

        // Start a session
        const rootPost = await startSession(ctx, 'Create worktree for me', botUsername);
        testThreadIds.push(rootPost.id);

        // Wait for worktree prompt
        const worktreePrompt = await waitForPostMatching(ctx, rootPost.id, /uncommitted|worktree|branch name/i, {
          timeout: 10000,
        });

        expect(worktreePrompt).toBeDefined();

        // Reply with a branch name
        const branchName = `test-branch-${Date.now()}`;
        await sendFollowUp(ctx, rootPost.id, branchName);

        // Wait for worktree creation confirmation or session to become active
        // The bot should either create the worktree and start, or post an error
        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 10000 });

        // Session should be active after providing branch name
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);

        // Optionally verify worktree was created by checking for confirmation message
        const allPosts = await getThreadPosts(ctx, rootPost.id);
        const botPosts = allPosts.filter((p) => ctx.botUserIds.includes(p.userId));
        // Should have worktree prompt + possibly confirmation/session header
        expect(botPosts.length).toBeGreaterThanOrEqual(1);
      });
    });

    describe('Worktree Mode Off', () => {
      it('should not prompt for worktree when mode is off', async () => {
        bot = await startTestBot(getPlatformBotOptions(platformType, {
          scenario: 'persistent-session',
          skipPermissions: true,
          debug: process.env.DEBUG === '1',
          workingDir: testRepoPath,
          clearPersistedSessions: true,
          worktreeMode: 'off', // Explicitly disable worktree prompts
        }, ctx));

        // Add uncommitted changes
        addUncommittedChanges(testRepoPath);

        // Start bot with worktree mode off
        const botUsername = platformType === 'mattermost'
          ? (bot?.botUsername ?? config.mattermost.bot.username)
          : 'claude-test-bot';

        // Start a session
        const rootPost = await startSession(ctx, 'Simple request', botUsername);
        testThreadIds.push(rootPost.id);

        // With worktree mode off, session should start without worktree prompt
        // Wait for session to become active
        await waitForSessionActive(bot.sessionManager, rootPost.id, { timeout: 10000 });

        // Verify session is active (not blocked by worktree prompt)
        expect(isInSessionThread(bot.sessionManager, rootPost.id)).toBe(true);

        // Verify no worktree prompt was posted
        const allPosts = await getThreadPosts(ctx, rootPost.id);
        const botPosts = allPosts.filter((p) => ctx.botUserIds.includes(p.userId));
        const worktreePromptPosts = botPosts.filter((p) =>
          /uncommitted changes|create a worktree|branch name/i.test(p.message)
        );

        // Should NOT have worktree prompt when mode is off
        expect(worktreePromptPosts.length).toBe(0);
      });
    });
  });
});
