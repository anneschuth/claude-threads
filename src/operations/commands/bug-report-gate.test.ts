/**
 * `bugReports: false` has to remove the whole path, not just the command.
 *
 * `!bug` files session context, recent daemon log lines and attached
 * screenshots as an issue on a GitHub repository, public by default. `claudeCanExecute: true` means the agent can trigger it with no
 * human typing anything, and a report card can already be pending from before
 * the switch was thrown. An operator who turns this off in a regulated
 * environment needs all of those closed.
 */
import { describe, it, expect, mock } from 'bun:test';
import * as commands from './handler.js';
import { createMockSessionContext } from '../../test-utils/mock-session-context.js';
import type { Session } from '../../session/types.js';
import type { PlatformClient } from '../../platform/index.js';
import { createMockFormatter } from '../../test-utils/mock-formatter.js';
import { configureBugReports, postError } from '../post-helpers/index.js';

function sessionWith() {
  const createPost = mock(async (content: string) => ({
    id: 'p1', platformId: 'test', channelId: 'c', message: content, createAt: 0, userId: 'bot',
  }));
  const setPendingBugReport = mock(() => {});
  // Screenshots are fetched just before they are attached, so this is the
  // earliest observable sign that data started leaving the host.
  const downloadFile = mock(async () => Buffer.from('not-a-real-image'));
  const session = {
    sessionId: 'test-platform:thread-1',
    platformId: 'test-platform',
    threadId: 'thread-1',
    workingDir: process.cwd(),
    startedBy: 'alice',
    claudeSessionId: 'claude-session-1',
    startedAt: new Date(),
    platform: {
      createPost,
      createInteractivePost: mock(async (content: string) => ({
        id: 'preview-1', platformId: 'test', channelId: 'c', message: content, createAt: 0, userId: 'bot',
      })),
      downloadFile,
      getFormatter: () => createMockFormatter(),
    } as unknown as PlatformClient,
    messageManager: { setPendingBugReport } as never,
  } as unknown as Session;
  return { session, createPost, setPendingBugReport, downloadFile };
}

function ctxWithBugReports(enabled: boolean) {
  const ctx = createMockSessionContext(() => ({ getFormatter: () => createMockFormatter() }) as unknown as PlatformClient);
  (ctx.config as { bugReportsEnabled: boolean }).bugReportsEnabled = enabled;
  return ctx;
}

describe('bugReports: false', () => {
  it('refuses !bug and never builds a report', async () => {
    const { session, createPost, setPendingBugReport } = sessionWith();

    await commands.reportBug(session, 'something broke', 'alice', ctxWithBugReports(false));

    // Nothing is uploaded and no approval card is left for someone to press.
    expect(setPendingBugReport).not.toHaveBeenCalled();
    const posted = createPost.mock.calls.map((c) => String(c[0])).join('\n');
    expect(posted.toLowerCase()).toContain('disabled');
  });

  it('refuses a report triggered by an error reaction, not just the typed command', async () => {
    // The 🐛 reaction path reaches the same function with an errorContext and
    // no description — it must not slip past a gate placed on the argument.
    const { session, setPendingBugReport } = sessionWith();

    await commands.reportBug(session, undefined, 'alice', ctxWithBugReports(false), {
      postId: 'err-post-1', message: 'boom', timestamp: new Date(),
    });

    expect(setPendingBugReport).not.toHaveBeenCalled();
  });

  it('does not download or upload an attachment — the gate sits ABOVE the upload', async () => {
    // The whole value of this switch is being in front of the egress, not
    // merely refusing at the end. Without this assertion the gate could be
    // moved below the attachment download and every other test here stays green.
    const { session, downloadFile, setPendingBugReport } = sessionWith();
    const screenshot = { id: 'f1', name: 'screenshot.png', size: 10 } as never;

    await commands.reportBug(session, 'look at this', 'alice', ctxWithBugReports(false), undefined, [screenshot]);

    expect(downloadFile).not.toHaveBeenCalled();
    expect(setPendingBugReport).not.toHaveBeenCalled();
  });

  it('refuses to file a report card that is already pending', async () => {
    // The approval callback is the ONLY caller of createGitHubIssue and does
    // not pass through reportBug, so the gate there does not cover it.
    // Unreachable today — reportBug refuses before a card is ever created,
    // and serialize() does not persist one — which is precisely why it needs
    // a test, or the next reader removes it as dead code (maintainer review).
    const { session } = sessionWith();
    const updatePost = mock(async () => {});
    const report = {
      postId: 'card-1', title: 'T', body: 'B', description: 'd', screenshots: [],
    } as never;
    (session.platform as unknown as Record<string, unknown>).updatePost = updatePost;

    // Stub the subprocess. Without this the mutation that proves this gate is
    // load-bearing — removing the check and watching this test go red — runs
    // `gh issue create` against the real repository and files a public issue
    // titled "T". It did exactly that three times (#581, #582, #583) before
    // #586 made the command injectable.
    const exec = mock(() => 'https://github.com/anneschuth/claude-threads/issues/999\n');

    await commands.handleBugReportApproval(session, report, true, 'alice', ctxWithBugReports(false), exec);

    // The direct assertion: the gate is upstream of the subprocess, so the
    // command is never even built, let alone run.
    expect(exec).not.toHaveBeenCalled();

    // And nothing reached the card either: the only route to createGitHubIssue
    // reports success by editing it with an issue URL.
    const edits = updatePost.mock.calls.map((c) => String((c as unknown[])[1])).join('\n');
    expect(edits).not.toContain('github.com');
    expect(edits.toLowerCase()).not.toContain('submitted');
  });

  it('files through the injected command when bug reports are enabled', async () => {
    // The counterpart, and the reason `exec` not being called above means
    // something: with the gate open this same path DOES reach the subprocess.
    // Without this case, a stub that is never wired up would pass the test
    // above for the wrong reason.
    const { session } = sessionWith();
    const updatePost = mock(async () => {});
    const report = {
      postId: 'card-1', title: 'T', body: 'B', description: 'd', screenshots: [],
    } as never;
    (session.platform as unknown as Record<string, unknown>).updatePost = updatePost;

    // Answers the `gh --version` / `gh auth status` probes too, so the test
    // does not need a real authenticated CLI on the runner.
    const exec = mock(() => 'https://github.com/anneschuth/claude-threads/issues/999\n');

    await commands.handleBugReportApproval(session, report, true, 'alice', ctxWithBugReports(true), exec);

    const ranCommands = exec.mock.calls.map((c) => ((c as unknown[])[0] as string[]).join(' '));
    expect(ranCommands.some((c) => c.startsWith('issue create'))).toBe(true);
  });

  it('does not offer the 🐛 quick-report reaction on error posts', async () => {
    // The reaction is an invitation to a path that will refuse. In the
    // deployments this switch exists for, the button should not be on the
    // wall at all (maintainer review called this optional; it was cheap via
    // the same module-level configure pattern as the audit log).
    const addReaction = mock(async () => {});
    const errSession = {
      sessionId: 'test-platform:thread-1', platformId: 'test-platform', threadId: 'thread-1',
      platform: {
        createPost: mock(async (content: string) => ({
          id: 'e1', platformId: 'test', channelId: 'c', message: content, createAt: 0, userId: 'bot',
        })),
        addReaction,
        getFormatter: () => createMockFormatter(),
      },
    } as unknown as Session;

    configureBugReports(false);
    try {
      await postError(errSession, 'something failed');
      expect(addReaction).not.toHaveBeenCalled();

      configureBugReports(true);
      await postError(errSession, 'something failed');
      expect(addReaction).toHaveBeenCalled();
    } finally {
      configureBugReports(true);
    }
  });

  it('leaves the feature working when enabled, so the gate is what stops it', async () => {
    // The same call with the flag on reaches the end of the preview flow and
    // registers an approval card. Nothing is sent anywhere yet — the GitHub
    // issue is only created once a human approves that card.
    // Deliberately NOT asserting that the report completes: past the gate the
    // flow's `gh` is stubbed, so nothing here depends on the machine. What
    // matters is that the refusal is absent.
    const { session, createPost } = sessionWith();

    await commands.reportBug(session, 'something broke', 'alice', ctxWithBugReports(true), undefined, undefined, () => '{}');

    const posted = createPost.mock.calls.map((c) => String(c[0])).join('\n');
    expect(posted).not.toContain('Bug reporting is disabled');
  });
});

describe('bug report screenshots', () => {
  const screenshot = { id: 'f1', name: 'shot.png', size: 10, mimeType: 'image/png' };
  const issueUrl = 'https://github.com/test-owner/test-repo/issues/1';

  const gh = (repo = { viewerPermission: 'WRITE', visibility: 'PUBLIC' }) =>
    mock((args: string[]) => {
      if (args[0] === '--version') return 'gh version 2.103.3 (2026-10-26)\n';
      if (args[0] === 'repo') return JSON.stringify(repo);
      if (args[0] === 'issue') return `${issueUrl}\n`;
      return '';
    });

  function pendingCard(session: Session, screenshots: unknown[]) {
    (session.platform as unknown as Record<string, unknown>).updatePost = mock(async () => {});
    return { postId: 'card-1', title: 'T', body: 'B', userDescription: 'd', screenshots } as never;
  }

  it('sends nothing anywhere before someone approves the preview', async () => {
    // Screenshots used to go to a file host while the preview was being built,
    // so denying the card did not undo anything.
    const { session, downloadFile, setPendingBugReport } = sessionWith();
    const exec = gh();

    await commands.reportBug(session, 'look', 'alice', ctxWithBugReports(true), undefined, [screenshot as never], exec);

    expect(downloadFile).not.toHaveBeenCalled();
    expect(exec.mock.calls.some(([args]) => args[0] === 'issue')).toBe(false);
    expect(setPendingBugReport.mock.calls[0]).toMatchObject([{ screenshots: [screenshot] }]);
  });

  it('files on the configured repository with the screenshot attached', async () => {
    const { session, downloadFile } = sessionWith();
    const report = pendingCard(session, [screenshot]);
    const exec = gh();

    await commands.handleBugReportApproval(session, report, true, 'alice', ctxWithBugReports(true), exec);

    expect(downloadFile).toHaveBeenCalledWith('f1');
    const create = exec.mock.calls.map(([args]) => args).find((args) => args[0] === 'issue')!;
    expect(create[create.indexOf('--repo') + 1]).toBe('test-owner/test-repo');
    expect(create.join(' ')).toContain('screenshot-1.png#Screenshot 1');
  });

  it('does not download a screenshot when the report is cancelled', async () => {
    const { session, downloadFile } = sessionWith();
    const report = pendingCard(session, [screenshot]);
    const exec = gh();

    await commands.handleBugReportApproval(session, report, false, 'alice', ctxWithBugReports(true), exec);

    expect(downloadFile).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('files a report that was pending from before this change', async () => {
    // No `screenshots` field on a card written by an older version.
    const { session } = sessionWith();
    pendingCard(session, []);
    const report = {
      postId: 'card-1', title: 'T', body: 'B', userDescription: 'd', imageUrls: [], imageErrors: [],
    } as never;
    const exec = gh();

    await commands.handleBugReportApproval(session, report, true, 'alice', ctxWithBugReports(true), exec);

    expect(exec.mock.calls.some(([args]) => args[0] === 'issue')).toBe(true);
  });

  it('lets an invited guest cancel a report but not send it out', async () => {
    const { session } = sessionWith();
    (session as { sessionAllowedUsers: Set<string> }).sessionAllowedUsers = new Set(['alice', 'guest']);
    (session.platform as { isUserAllowed: unknown }).isUserAllowed = (u: string) => u === 'bob';
    const report = pendingCard(session, []);
    const exec = gh();

    await commands.handleBugReportApproval(session, report, true, 'guest', ctxWithBugReports(true), exec);
    expect(exec).not.toHaveBeenCalled();

    await commands.handleBugReportApproval(session, report, true, 'bob', ctxWithBugReports(true), exec);
    expect(exec.mock.calls.some(([args]) => args[0] === 'issue')).toBe(true);
  });
});
