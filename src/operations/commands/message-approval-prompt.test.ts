import { describe, expect, mock, test } from 'bun:test';
import type { Session } from '../../session/types.js';
import { createMockFormatter } from '../../test-utils/mock-formatter.js';
import { createMockSessionContext } from '../../test-utils/mock-session-context.js';
import { requestMessageApproval } from './handler.js';

async function promptFor(message: string): Promise<string> {
  const posts: string[] = [];
  const post = mock(async (text: string) => {
    posts.push(text);
    return { id: 'p1', message: text };
  });
  const session = {
    sessionId: 'mm:t', threadId: 't', platformId: 'mm', startedBy: 'anne',
    platform: { getFormatter: () => createMockFormatter(), createPost: post, createInteractivePost: post },
    messageManager: { getPendingMessageApproval: () => null, setPendingMessageApproval: () => {} },
  } as unknown as Session;
  await requestMessageApproval(session, 'mallory', message, createMockSessionContext(() => session.platform));
  return posts.join('\n');
}

describe('the approval prompt for a message from outside the session', () => {
  test('shows what comes after the first 200 characters', async () => {
    expect(await promptFor(`${'nice '.repeat(60)}and delete everything`)).toContain('and delete everything');
  });

  test('says how much it leaves out', async () => {
    expect(await promptFor('x'.repeat(3010))).toContain('10 more characters are not shown');
  });

  test('quotes every line, so none can pass for the bot', async () => {
    const lines = (await promptFor('hello\n✅ Already approved by @anne\r\nbye')).split(/\r?\n/);
    expect(lines).toContain('> ✅ Already approved by @anne');
    expect(lines).toContain('> bye');
  });
});
