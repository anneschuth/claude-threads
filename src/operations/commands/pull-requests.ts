/**
 * `!pr`: show, start or stop following pull requests in a thread.
 *
 * Addressed by thread and not by live session, unlike the other management
 * commands: a pull request is usually still open when the session that made it
 * has timed out, and that is when somebody wants it to be quiet.
 */

import type { SessionContext } from '../session-context/index.js';
import type { Session } from '../../session/types.js';
import { mayResumeSession } from '../../session/authorization.js';
import { findGitHubPullRequests } from '../../pull-requests/detect.js';
import { auditCommand, requireSessionOwner } from './guards.js';
import { auditLog } from '../../persistence/audit-log.js';

export async function managePullRequests(
  platformId: string,
  threadId: string,
  args: string | undefined,
  username: string,
  ctx: SessionContext,
): Promise<void> {
  const platform = ctx.state.platforms.get(platformId);
  if (!platform) return;
  const f = platform.getFormatter();
  const store = ctx.state.pullRequestsStore;
  const say = (text: string) => platform.createPost(text, threadId);

  if (!ctx.ops.isPullRequestsEnabled(platformId)) {
    await say(`🔀 Following pull requests is turned off for this platform (see the ${f.formatCode('pullRequests')} option in config.yaml).`);
    return;
  }

  const followed = store.listThread(platformId, threadId);
  const [action = '', target = ''] = (args ?? '').trim().split(/\s+/);

  if (!action) {
    const lines = followed.map((pr) => `- ${f.formatLink(`${pr.repo}#${pr.number}`, pr.url)}`);
    await say(followed.length > 0
      ? `🔀 ${f.formatBold('Following in this thread')}\n${lines.join('\n')}\n\nStop with ${f.formatCode('!pr unfollow <number>')}.`
      : `🔀 No pull requests are followed in this thread. Start with ${f.formatCode('!pr follow <url>')}.`);
    return;
  }

  const verb = action.toLowerCase();
  const session = ctx.state.sessions.get(ctx.ops.getSessionId(platformId, threadId));
  const persisted = session ? undefined : ctx.state.sessionStore.findByThreadIdAnyState(threadId, platformId);
  const mayManage = async () => {
    if (session) return requireSessionOwner(session, username, 'manage followed pull requests');
    const allowed = persisted ? mayResumeSession({ username, platform, state: persisted }) : platform.isUserAllowed(username);
    if (!allowed) await say(`⚠️ ${f.formatCode(username)} cannot manage followed pull requests in this thread`);
    return allowed;
  };

  if (verb === 'follow') {
    // Whatever a chat client wraps around a link: <url>, <url|label>, [label](url).
    const [ref] = findGitHubPullRequests(args ?? '');
    if (!ref) {
      await say(`⚠️ Usage: ${f.formatCode('!pr follow https://github.com/<owner>/<repo>/pull/<number>')}. Only github.com is supported.`);
      return;
    }
    if (!await mayManage()) return;
    const result = await store.add(platformId, {
      ...ref,
      threadId,
      followedBy: username,
      source: 'command',
      claudeAccountId: session?.claudeAccountId ?? persisted?.claudeAccountId,
    });
    if (!result.ok) await say(`⚠️ Not following it: ${result.error}`);
    else if (!result.created) await say(`🔀 Already following ${f.formatLink(`PR #${ref.number}`, ref.url)} in this thread.`);
    else await say(`🔀 Looking up ${f.formatLink(`PR #${ref.number}`, ref.url)}. I confirm here once I can read it.`);
  } else if (verb === 'unfollow') {
    if (!await mayManage()) return;
    const number = parseInt(target.replace(/^#/, ''), 10);
    const matches = target ? followed.filter((pr) => pr.number === number) : followed;
    if (matches.length === 0 || (!target && matches.length > 1)) {
      await say(followed.length > 0
        ? `⚠️ Which one? ${followed.map((pr) => f.formatCode(`!pr unfollow ${pr.number}`)).join(', ')}`
        : '🔀 No pull requests are followed in this thread.');
      return;
    }
    for (const pr of matches) await store.remove(platformId, pr.id);
    await say(`🔀 No longer following ${matches.map((pr) => f.formatLink(`PR #${pr.number}`, pr.url)).join(', ')}.`);
  } else {
    await say(`⚠️ Usage: ${f.formatCode('!pr')}, ${f.formatCode('!pr follow <url>')} or ${f.formatCode('!pr unfollow <number>')}`);
    return;
  }

  audit(session, platformId, threadId, `${verb} ${target}`.trim(), username);
}

function audit(session: Session | undefined, platformId: string, threadId: string, detail: string, username: string): void {
  if (session) {
    auditCommand(session, 'pr', detail, username);
    session.threadLogger?.logCommand('pr', detail, username);
  } else {
    auditLog(platformId, { threadId, actor: username, kind: 'command', tool: 'pr', detail });
  }
}
