import { mock } from 'bun:test';
import type { PlatformClient } from '../platform/index.js';
import { createMockFormatter } from './mock-formatter.js';

/**
 * Create a mock platform client for testing
 */
export function createMockPlatform(overrides?: Partial<PlatformClient>): PlatformClient {
  return {
    platformId: 'test-platform',
    platformType: 'mattermost',
    displayName: 'Test Platform',
    createPost: mock(() => Promise.resolve({ id: 'post-1', message: '', userId: 'bot' })),
    updatePost: mock(() => Promise.resolve({ id: 'post-1', message: '', userId: 'bot' })),
    deletePost: mock(() => Promise.resolve()),
    addReaction: mock(() => Promise.resolve()),
    removeReaction: mock(() => Promise.resolve()),
    getBotUser: mock(() => Promise.resolve({ id: 'bot', username: 'testbot' })),
    getUser: mock(() => Promise.resolve({ id: 'user-1', username: 'testuser' })),
    getUserByUsername: mock(() => Promise.resolve({ id: 'user-1', username: 'testuser' })),
    getBotName: mock(() => 'testbot'),
    getMessageLimits: mock(() => ({ maxLength: 16000, hardThreshold: 14000 })),
    isBotMentioned: mock(() => false),
    extractPrompt: mock((message: string) => message),
    isUserAllowed: mock(() => true),
    connect: mock(() => Promise.resolve()),
    disconnect: mock(() => Promise.resolve()),
    on: mock(() => {}),
    off: mock(() => {}),
    emit: mock(() => true),
    getMcpConfig: mock(() => ({})),
    createInteractivePost: mock(() => Promise.resolve({ id: 'post-1', message: '', userId: 'bot' })),
    getChannelId: mock(() => 'channel-1'),
    getThreadHistory: mock(() => Promise.resolve([])),
    pinPost: mock(() => Promise.resolve()),
    unpinPost: mock(() => Promise.resolve()),
    getPinnedPosts: mock(() => Promise.resolve([])),
    getPost: mock(() => Promise.resolve(null)),
    getFormatter: mock(() => createMockFormatter()),
    sendTyping: mock(() => Promise.resolve()),
    getThreadLink: mock((threadId: string) => `https://test.example.com/_redirect/pl/${threadId}`),
    ...overrides,
  } as unknown as PlatformClient;
}
