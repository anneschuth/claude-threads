/**
 * Recognize the moment a session opens a GitHub pull request.
 *
 * `utils/pr-detector.ts` finds any pull request link Claude mentions, which is
 * right for a link in the session header and wrong here: a session that reviews
 * or merely quotes somebody else's pull request must not start following it.
 * So this looks at the tool call that creates one, and at that call's result.
 */

import type { ClaudeEvent } from '../claude/cli.js';

export interface GitHubPullRequestRef {
  url: string;
  repo: string;
  number: number;
}

const GITHUB_PR = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;

/** All distinct github.com pull requests in a text, as canonical URLs. */
export function findGitHubPullRequests(text: string): GitHubPullRequestRef[] {
  const found = new Map<string, GitHubPullRequestRef>();
  for (const [url, repo, number] of text.matchAll(GITHUB_PR)) {
    found.set(url, { url, repo, number: parseInt(number, 10) });
  }
  return [...found.values()];
}

/** `gh pr create` where a command can start, so not inside `grep "gh pr create"`. */
const GH_PR_CREATE = /(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*gh\s+pr\s+create\b/;

function opensPullRequest(name: string | undefined, input: unknown): boolean {
  if (!name) return false;
  if (name === 'Bash') {
    const command = (input as { command?: unknown } | undefined)?.command;
    return typeof command === 'string' && GH_PR_CREATE.test(command);
  }
  return /^mcp__.*create_pull_request$/.test(name);
}

/**
 * The pull requests a create call reports. The output can quote others too (an
 * MCP server returns the description), so prefer the unambiguous places.
 */
export function createdPullRequests(output: string): GitHubPullRequestRef[] {
  try {
    const json = JSON.parse(output) as { html_url?: unknown; url?: unknown } | null;
    for (const url of [json?.html_url, json?.url]) {
      const refs = typeof url === 'string' ? findGitHubPullRequests(url) : [];
      if (refs.length > 0) return refs;
    }
  } catch {
    // Not JSON: `gh` prints the URL on a line of its own.
  }
  const ownLine = output.split('\n').map((l) => l.trim()).filter((l) => /^https:\/\/github\.com\/\S+$/.test(l));
  const refs = findGitHubPullRequests(ownLine.join('\n'));
  return refs.length > 0 ? refs : findGitHubPullRequests(output).slice(0, 1);
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Array<{ type?: string; text?: string }>)
    .map((block) => (block.type === 'text' ? block.text ?? '' : ''))
    .join('\n');
}

/**
 * Feed every CLI event through this. Returns the pull requests that `event`
 * reports as opened. A failed `gh pr create` counts as well: it names the pull
 * request that already exists for the branch Claude just pushed.
 */
export function trackOpenedPullRequests(
  session: { pendingPrCreates?: Set<string> },
  event: ClaudeEvent,
): GitHubPullRequestRef[] {
  if (event.type !== 'assistant' && event.type !== 'user') return [];
  const content = (event.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];

  const opened: GitHubPullRequestRef[] = [];
  for (const block of content as Array<{ type?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown }>) {
    if (block.type === 'tool_use' && block.id && opensPullRequest(block.name, block.input)) {
      (session.pendingPrCreates ??= new Set()).add(block.id);
    }
    if (block.type === 'tool_result' && block.tool_use_id && session.pendingPrCreates?.delete(block.tool_use_id)) {
      opened.push(...createdPullRequests(resultText(block.content)));
    }
  }
  return opened;
}
