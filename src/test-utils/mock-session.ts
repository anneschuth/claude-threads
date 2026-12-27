/**
 * The mock Session and MessageManager for unit tests. A test file that needs
 * other values passes overrides, or wraps these in a small factory of its own.
 */

import { mock } from 'bun:test';
import type { MessageManager } from '../operations/message-manager.js';
import type { Session } from '../session/types.js';
import { createSessionLifecycle, createSessionTimers } from '../session/types.js';
import { createMockPlatform } from './mock-platform.js';

/** A MessageManager with nothing pending, on which every method can be asserted. */
export function createMockMessageManager(overrides: Partial<Record<keyof MessageManager, unknown>> = {}) {
  const methods = {
    clearClaudeSessionState: mock(() => {}),
    clearTurnState: mock(() => {}),
    denyPendingBridgeRequests: mock(() => {}),
    abandonPendingDecisions: mock(() => {}),
    resolveBridgePlan: mock(() => false),
    closeCurrentPost: mock(() => Promise.resolve()),
    handleEvent: mock(() => Promise.resolve()),
    handleReaction: mock(() => Promise.resolve(false)),
    flush: mock(() => Promise.resolve()),
    prepareForUserMessage: mock(() => Promise.resolve()),
    handleUserMessage: mock(() => Promise.resolve(true)),
    getCurrentPostContent: mock(() => ''),
    hasPendingQuestions: mock(() => false),
    hasPendingApproval: mock(() => false),
    hasOpenPermissionPrompt: mock(() => false),
    getPendingApproval: mock(() => null),
    getPendingQuestionSet: mock(() => null),
    getPendingMessageApproval: mock(() => null),
    getPendingContextPrompt: mock(() => null),
    clearPendingApproval: mock(() => {}),
    clearPendingQuestionSet: mock(() => {}),
    hasPendingExistingWorktreePrompt: mock(() => false),
    getPendingExistingWorktreePrompt: mock(() => null),
    setPendingExistingWorktreePrompt: mock(() => {}),
    setPendingRoutinePrompt: mock(() => {}),
    setPendingWatchPrompt: mock(() => {}),
    getTaskListState: mock(() => ({ postId: null, content: null, isMinimized: false, isCompleted: false })),
    hydrateTaskListState: mock(() => {}),
    bumpTaskList: mock(() => Promise.resolve()),
    setWorktreeInfo: mock(() => {}),
    clearWorktreeInfo: mock(() => {}),
    dispose: mock(() => {}),
    cancelWaitingMarkers: mock(() => {}),
    markPlanApproved: mock(() => {}),
  } satisfies Partial<Record<keyof MessageManager, unknown>>;
  return { ...methods, ...overrides } as typeof methods & MessageManager;
}

/** A running session of `testuser` in thread `thread-123`. */
export function createMockSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'test-platform:thread-123',
    platformId: 'test-platform',
    threadId: 'thread-123',
    platform: createMockPlatform(),
    claude: {
      isRunning: mock(() => true),
      kill: mock(() => Promise.resolve()),
      start: mock(() => {}),
      sendMessage: mock(() => {}),
      on: mock(() => {}),
      interrupt: mock(() => true),
    } as unknown as Session['claude'],
    claudeSessionId: 'claude-session-1',
    startedBy: 'testuser',
    startedAt: new Date(),
    lastActivityAt: new Date(),
    sessionNumber: 1,
    sessionAllowedUsers: new Set(['testuser']),
    workingDir: '/test',
    planApproved: false,
    forceInteractivePermissions: false,
    respondOnlyWhenMentioned: false,
    userAttribution: false,
    sessionStartPostId: 'start-post-id',
    sessionHeaderMode: 'full',
    timers: createSessionTimers(),
    lifecycle: createSessionLifecycle(),
    timeoutWarningPosted: false,
    messageCount: 0,
    isProcessing: false,
    recentEvents: [],
    messageManager: createMockMessageManager(),
    ...overrides,
  };
}
