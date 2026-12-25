import { createMockSessionContext as createSharedMockSessionContext } from '../test-utils/mock-session-context.js';
import { describe, it, expect, mock } from 'bun:test';

import { sendFollowUp } from './follow-up.js';
import type { Session } from './types.js';
import { createMockPlatform } from '../test-utils/mock-platform.js';
import { createMockMessageManager, createMockSession } from '../test-utils/mock-session.js';

const createMockSessionContext = (sessions: Map<string, Session> = new Map()) =>
  createSharedMockSessionContext(createMockPlatform, sessions);

describe('sendFollowUp', () => {
  it('delegates to messageManager.handleUserMessage', async () => {
    // Mock messageManager with handleUserMessage
    const mockMsgManager = createMockMessageManager();
    const session = createMockSession({
      messageManager: mockMsgManager as any,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await sendFollowUp(session, 'New message', undefined, ctx, 'user', 'User Name');

    // Should have delegated to handleUserMessage
    expect(mockMsgManager.handleUserMessage).toHaveBeenCalledWith('New message', undefined, 'user', 'User Name');
  });

  it('does not send if Claude is not running', async () => {
    const session = createMockSession();
    (session.claude.isRunning as any).mockReturnValue(false);

    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await sendFollowUp(session, 'New message', undefined, ctx, 'user');

    // Should not have called handleUserMessage (early return)
    const mockMsgManager = session.messageManager as any;
    expect(mockMsgManager.handleUserMessage).not.toHaveBeenCalled();
  });

  it('increments message counter', async () => {
    const mockMsgManager = createMockMessageManager();
    const session = createMockSession({
      messageCount: 5,
      messageManager: mockMsgManager as any,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await sendFollowUp(session, 'New message', undefined, ctx, 'user');

    expect(session.messageCount).toBe(6);
  });
});

describe('sendFollowUp authorization (#388)', () => {
  it('does not reach handleUserMessage for an unauthorized user', async () => {
    const mockMsgManager = createMockMessageManager();
    const session = createMockSession({
      platform: createMockPlatform({ isUserAllowed: mock((u: string) => u === 'alice') as any }),
      sessionAllowedUsers: new Set(['alice']),
      messageManager: mockMsgManager as any,
    });
    const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

    await sendFollowUp(session, 'do it', undefined, ctx, 'jonas.gn');

    expect(mockMsgManager.handleUserMessage).not.toHaveBeenCalled();
  });

  it('reaches handleUserMessage for a per-session invited user', async () => {
    const mockMsgManager = createMockMessageManager();
    const session = createMockSession({
      platform: createMockPlatform({ isUserAllowed: mock((u: string) => u === 'alice') as any }),
      sessionAllowedUsers: new Set(['alice', 'invited']),
      messageManager: mockMsgManager as any,
    });
    const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

    await sendFollowUp(session, 'do it', undefined, ctx, 'invited');

    expect(mockMsgManager.handleUserMessage).toHaveBeenCalled();
  });

  it('reaches handleUserMessage for a system follow-up with no username', async () => {
    const mockMsgManager = createMockMessageManager();
    const session = createMockSession({
      platform: createMockPlatform({ isUserAllowed: mock((u: string) => u === 'alice') as any }),
      sessionAllowedUsers: new Set(['alice']),
      messageManager: mockMsgManager as any,
    });
    const ctx = createMockSessionContext(new Map([['test-platform:thread-123', session]]));

    await sendFollowUp(session, '/context', undefined, ctx, undefined, undefined, {
      system: true,
    });

    expect(mockMsgManager.handleUserMessage).toHaveBeenCalled();
  });
});
