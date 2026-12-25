import { describe, expect, test } from 'bun:test';
import type { ClaudeEvent } from '../claude/cli.js';
import { createdPullRequests, findGitHubPullRequests, trackOpenedPullRequests } from './detect.js';

const URL_12 = 'https://github.com/acme/app/pull/12';

const toolUse = (name: string, input: unknown, id = 't1') =>
  ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }) as unknown as ClaudeEvent;
const toolResult = (content: unknown, id = 't1') =>
  ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } }) as unknown as ClaudeEvent;

function opened(name: string, input: unknown, output: unknown): string[] {
  const session = {};
  expect(trackOpenedPullRequests(session, toolUse(name, input))).toEqual([]);
  return trackOpenedPullRequests(session, toolResult(output)).map((pr) => pr.url);
}

describe('trackOpenedPullRequests', () => {
  test.each([
    'gh pr create --fill',
    'cd app && gh pr create --title x --body y',
    'git push -u origin fix\ngh pr create --fill',
    'GH_TOKEN=x gh pr create --fill',
    'URL=$(gh pr create --fill); echo "$URL"',
    'if git push; then gh pr create --fill; fi',
    'gh -R acme/app pr create --fill',
    'gh pr --repo=acme/app create --fill',
    'gh pr new --fill',
    'timeout 60 gh pr create --fill',
  ])('follows the result of %j', (command) => {
    expect(opened('Bash', { command }, `${URL_12}\n`)).toEqual([URL_12]);
  });

  test.each([
    'gh pr view 12 --json url',
    'grep -rn "gh pr create" docs',
    'gh pr list',
    'gh pr create-something',
    'echo see https://github.com/acme/app/pull/12',
  ])('ignores the result of %j', (command) => {
    expect(opened('Bash', { command }, URL_12)).toEqual([]);
  });

  test('takes one pull request per create call, not what the command lists after it', () => {
    const urls = [12, 3, 4].map((n) => `https://github.com/acme/app/pull/${n}`);
    expect(opened('Bash', { command: "gh pr create --fill; gh pr list --json url -q '.[].url'" }, urls.join('\n'))).toEqual([URL_12]);
    expect(opened('Bash', { command: 'gh pr create -H a; gh pr create -H b' }, urls.slice(0, 2).join('\n'))).toHaveLength(2);
  });

  test('reads tool results that arrive as text blocks', () => {
    expect(opened('Bash', { command: 'gh pr create --fill' }, [{ type: 'text', text: `Creating pull request\n${URL_12}` }])).toEqual([URL_12]);
  });

  test('follows the existing pull request when gh says the branch has one', () => {
    const output = `Exit code 1\na pull request for branch "fix" into branch "main" already exists:\n${URL_12}`;
    expect(opened('Bash', { command: 'gh pr create --fill' }, output)).toEqual([URL_12]);
  });

  test('takes the created one from an MCP answer, not one its description mentions', () => {
    const output = JSON.stringify({ body: 'Follow-up to https://github.com/acme/app/pull/3', html_url: URL_12 });
    expect(opened('mcp__github__create_pull_request', {}, output)).toEqual([URL_12]);
  });

  test('a denied command opens nothing', () => {
    expect(opened('Bash', { command: 'gh pr create --fill' }, "The user doesn't want to proceed")).toEqual([]);
  });

  test('a mention in text opens nothing', () => {
    const event = { type: 'assistant', message: { content: [{ type: 'text', text: `Reviewed ${URL_12}` }] } } as unknown as ClaudeEvent;
    expect(trackOpenedPullRequests({}, event)).toEqual([]);
  });
});

describe('createdPullRequests', () => {
  test('a link on its own line wins from one in a sentence', () => {
    expect(createdPullRequests(`closes https://github.com/acme/app/pull/3 later\n${URL_12}`).map((p) => p.number)).toEqual([12]);
  });
});

describe('findGitHubPullRequests', () => {
  test('returns canonical URLs without duplicates, whatever is wrapped around them', () => {
    expect(findGitHubPullRequests(`<${URL_12}/files|the PR> and [again](${URL_12})`)).toEqual([
      { url: URL_12, repo: 'acme/app', number: 12 },
    ]);
  });

  test('ignores other hosts', () => {
    expect(findGitHubPullRequests('https://github.com.evil.example/a/b/pull/1 https://gitlab.com/a/b/-/merge_requests/1')).toEqual([]);
  });
});
