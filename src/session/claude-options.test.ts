/**
 * Tests for buildClaudeOptions, the options every start, resume and respawn uses.
 */

import { describe, it, expect } from 'bun:test';
import { buildClaudeOptions, CHAT_PLATFORM_PROMPT, type ClaudeOptionsContext } from './claude-options.js';
import type { Session } from './types.js';

const PLATFORM = {
  platformType: 'mattermost',
  displayName: 'Test',
  getThreadLink: () => '',
  getUserByUsername: async () => null,
};

const ctx = {
  config: { chromeEnabled: false, permissionTimeoutMs: 120000 },
  state: { githubEmailsStore: { get: () => undefined }, memoryStore: null },
  ops: {
    getPlatformMemoryConfig: () => ({ enabled: true, repoLayer: false, channelLayer: true, distillation: true }),
    isRoutinesEnabled: () => true,
    isWatchesEnabled: () => true,
    getSpendLimits: () => ({ sessionBudgetUsd: 0, unattendedBudgetUsd: 0, unattendedMaxUsagePercent: 0 }),
  },
} as unknown as ClaudeOptionsContext;

const process = {
  permissionMode: 'default',
  resume: false,
  account: undefined,
  decisionBridgePath: undefined,
} as const;

function makeSession(overrides: Record<string, unknown> = {}): Session {
  return {
    sessionId: 'test-platform:thread-1',
    platformId: 'test-platform',
    threadId: 'thread-1',
    startedBy: 'alice',
    claudeSessionId: 'uuid-1',
    workingDir: '/tmp',
    sessionAllowedUsers: new Set(['alice']),
    platform: {
      ...PLATFORM,
      getMcpConfig: () => ({
        type: 'mattermost',
        url: 'https://chat.example.com',
        token: 't',
        channelId: 'c',
        allowedUsers: ['alice'],
      }),
    },
    ...overrides,
  } as unknown as Session;
}

describe('buildClaudeOptions', () => {
  it('passes the process options on', async () => {
    const options = await buildClaudeOptions(makeSession(), ctx, {
      permissionMode: 'auto',
      resume: true,
      account: { id: 'a', home: '/homes/a', displayName: 'A' },
      decisionBridgePath: '/tmp/bridge-1.sock',
    });
    expect(options).toMatchObject({
      permissionMode: 'auto',
      resume: true,
      account: { id: 'a', home: '/homes/a' },
      decisionBridgePath: '/tmp/bridge-1.sock',
      sessionId: 'uuid-1',
    });
  });

  it('carries the agent-feature gates, including the unattended flag (respawn parity)', async () => {
    // A respawn (!cd, !permissions, worktrees) that dropped agentFeatures
    // would silently re-offer propose_* to an unattended session.
    const options = await buildClaudeOptions(makeSession({ unattended: true }), ctx, process);
    expect(options.agentFeatures).toEqual({
      memoryChannel: true,
      routines: true,
      watches: true,
      unattended: true,
      dcm: false,
    });
  });
});

describe('buildClaudeOptions — DCM approvals scoping', () => {
  function scopedSession(threadId: string, approvals?: 'owner' | 'all_users') {
    return makeSession({
      threadId,
      sessionId: `test-platform:${threadId}`,
      sessionAllowedUsers: new Set(['alice', 'invited']),
      platform: {
        ...PLATFORM,
        getMcpConfig: () => ({
          type: 'mattermost',
          url: 'https://mm.test',
          token: 't',
          channelId: 'c',
          allowedUsers: ['alice', 'bob', 'carol'],
        }),
        directChannelMode: { enabled: threadId.startsWith('dcm:'), respondTo: 'all_messages' },
        approvals,
      },
    } as Record<string, unknown>);
  }

  it('DCM default (unset) scopes the MCP allowlist to session participants on respawn', async () => {
    const opts = await buildClaudeOptions(scopedSession('dcm:test-platform'), ctx, process);
    expect(opts.platformConfig!.allowedUsers!.sort()).toEqual(['alice', 'invited']);
  });

  it('explicit all_users keeps the platform allowlist in DCM', async () => {
    const opts = await buildClaudeOptions(scopedSession('dcm:test-platform', 'all_users'), ctx, process);
    expect(opts.platformConfig!.allowedUsers).toEqual(['alice', 'bob', 'carol']);
  });

  it('thread default (unset) keeps the platform allowlist — non-breaking', async () => {
    const opts = await buildClaudeOptions(scopedSession('thread-1'), ctx, process);
    expect(opts.platformConfig!.allowedUsers).toEqual(['alice', 'bob', 'carol']);
  });

  it('explicit owner scopes a classic thread session too', async () => {
    const opts = await buildClaudeOptions(scopedSession('thread-1', 'owner'), ctx, process);
    expect(opts.platformConfig!.allowedUsers!.sort()).toEqual(['alice', 'invited']);
  });
});

describe('CHAT_PLATFORM_PROMPT', () => {
  it('contains version information', () => {
    expect(CHAT_PLATFORM_PROMPT).toContain('Claude Threads Version:');
  });

  it('contains user command documentation', () => {
    expect(CHAT_PLATFORM_PROMPT).toContain('!stop');
    expect(CHAT_PLATFORM_PROMPT).toContain('!escape');
    expect(CHAT_PLATFORM_PROMPT).toContain('!invite');
    expect(CHAT_PLATFORM_PROMPT).toContain('!kick');
    expect(CHAT_PLATFORM_PROMPT).toContain('!cd');
    expect(CHAT_PLATFORM_PROMPT).toContain('!permissions');
  });

  it('does not contain session metadata instructions (now handled out-of-band)', () => {
    // Session metadata (title, description) is now generated out-of-band via quickQuery
    // so Claude no longer needs to output [SESSION_TITLE:] markers
    expect(CHAT_PLATFORM_PROMPT).not.toContain('[SESSION_TITLE:');
    expect(CHAT_PLATFORM_PROMPT).not.toContain('[SESSION_DESCRIPTION:');
  });
});

describe('who may answer permission prompts with approvals: owner', () => {
  it('always names the owner, because the MCP server reads an empty list as everyone', async () => {
    const session = makeSession({ sessionAllowedUsers: new Set() });
    (session.platform as { approvals?: string }).approvals = 'owner';
    const options = await buildClaudeOptions(session, ctx, process);
    expect(options.platformConfig?.allowedUsers).toEqual(['alice']);
  });
});
