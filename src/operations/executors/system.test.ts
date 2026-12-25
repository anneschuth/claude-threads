/**
 * Tests for SystemExecutor
 */

import { describe, it, expect, beforeEach } from 'bun:test';
import { SystemExecutor } from './system.js';
import { createTestContext } from '../../test-utils/executor-harness.js';
import type { ExecutorContext } from './types.js';
import type { PlatformClient, PlatformPost } from '../../platform/index.js';
import type { SystemMessageOp, StatusUpdateOp, LifecycleOp } from '../types.js';
import { createMessageManagerEvents } from '../message-manager-events.js';

describe('SystemExecutor', () => {
  let executor: SystemExecutor;
  let ctx: ExecutorContext;
  let registeredPosts: Map<string, unknown>;
  let statusUpdates: Partial<StatusUpdateOp>[];
  let lifecycleEvents: string[];

  beforeEach(() => {
    registeredPosts = new Map();
    statusUpdates = [];
    lifecycleEvents = [];

    // Create event emitter and subscribe to events
    const events = createMessageManagerEvents();
    events.on('status:update', (status) => {
      statusUpdates.push(status);
    });
    events.on('lifecycle:event', ({ event }) => {
      lifecycleEvents.push(event);
    });

    const registerPost = (postId: string, options: unknown) => {
      registeredPosts.set(postId, options);
    };
    const updateLastMessage = (_post: PlatformPost) => {
      // Track last message if needed
    };

    executor = new SystemExecutor({
      registerPost,
      updateLastMessage,
      events,
    });

    ctx = createTestContext(undefined, { registerPost, updateLastMessage });
  });

  describe('System Messages', () => {
    it('posts an info message', async () => {
      const op: SystemMessageOp = {
        type: 'system_message',
        sessionId: 'test:session-1',
        timestamp: Date.now(),
        message: 'Session started',
        level: 'info',
      };

      await executor.execute(op, ctx);

      expect(ctx.platform.createPost).toHaveBeenCalled();
      expect(registeredPosts.size).toBe(1);
    });

    it('posts a warning message with correct indicator', async () => {
      const op: SystemMessageOp = {
        type: 'system_message',
        sessionId: 'test:session-1',
        timestamp: Date.now(),
        message: 'Rate limit approaching',
        level: 'warning',
      };

      await executor.execute(op, ctx);

      const platform = ctx.platform as PlatformClient & { posts: Map<string, { content: string }> };
      const postContent = Array.from(platform.posts.values())[0]?.content;
      expect(postContent).toContain('⚠️');
    });

    it('posts an error message with correct indicator', async () => {
      const op: SystemMessageOp = {
        type: 'system_message',
        sessionId: 'test:session-1',
        timestamp: Date.now(),
        message: 'Connection failed',
        level: 'error',
      };

      await executor.execute(op, ctx);

      const platform = ctx.platform as PlatformClient & { posts: Map<string, { content: string }> };
      const postContent = Array.from(platform.posts.values())[0]?.content;
      expect(postContent).toContain('❌');
    });

    it('posts a success message with correct indicator', async () => {
      const op: SystemMessageOp = {
        type: 'system_message',
        sessionId: 'test:session-1',
        timestamp: Date.now(),
        message: 'Task completed',
        level: 'success',
      };

      await executor.execute(op, ctx);

      const platform = ctx.platform as PlatformClient & { posts: Map<string, { content: string }> };
      const postContent = Array.from(platform.posts.values())[0]?.content;
      expect(postContent).toContain('✅');
    });
  });

  describe('Status Updates', () => {
    it('notifies status update handler', async () => {
      const op: StatusUpdateOp = {
        type: 'status_update',
        sessionId: 'test:session-1',
        timestamp: Date.now(),
        modelId: 'claude-opus-4-5-20251101',
        modelDisplayName: 'Claude Opus 4.5',
        contextWindowSize: 200000,
        contextTokens: 50000,
        totalCostUSD: 1.25,
      };

      await executor.execute(op, ctx);

      expect(statusUpdates).toHaveLength(1);
      expect(statusUpdates[0].modelId).toBe('claude-opus-4-5-20251101');
      expect(statusUpdates[0].contextTokens).toBe(50000);
      expect(statusUpdates[0].totalCostUSD).toBe(1.25);
    });

    it('passes partial updates', async () => {
      const op: StatusUpdateOp = {
        type: 'status_update',
        sessionId: 'test:session-1',
        timestamp: Date.now(),
        contextTokens: 75000,
      };

      await executor.execute(op, ctx);

      expect(statusUpdates).toHaveLength(1);
      expect(statusUpdates[0].contextTokens).toBe(75000);
      expect(statusUpdates[0].modelId).toBeUndefined();
    });
  });

  describe('Lifecycle Events', () => {
    it('notifies lifecycle handler for started event', async () => {
      const op: LifecycleOp = {
        type: 'lifecycle',
        sessionId: 'test:session-1',
        timestamp: Date.now(),
        event: 'started',
      };

      await executor.execute(op, ctx);

      expect(lifecycleEvents).toHaveLength(1);
      expect(lifecycleEvents[0]).toBe('started');
    });

    it('notifies lifecycle handler for idle event', async () => {
      const op: LifecycleOp = {
        type: 'lifecycle',
        sessionId: 'test:session-1',
        timestamp: Date.now(),
        event: 'idle',
      };

      await executor.execute(op, ctx);

      expect(lifecycleEvents).toContain('idle');
    });

    it('notifies lifecycle handler for paused event', async () => {
      const op: LifecycleOp = {
        type: 'lifecycle',
        sessionId: 'test:session-1',
        timestamp: Date.now(),
        event: 'paused',
      };

      await executor.execute(op, ctx);

      expect(lifecycleEvents).toContain('paused');
    });
  });
});
