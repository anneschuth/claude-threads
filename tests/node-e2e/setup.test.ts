/**
 * `claude-threads setup --json` from nothing to an answering bot, the way an
 * agent drives it: the BUILT program under Node, one command at a time,
 * following each report's `next.then`. Slack and Claude are fakes; the
 * token page, the config file and the background bot are real.
 *
 * Everything the agent gets to see is collected and searched for the tokens.
 * Needs `bun run build` first.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';
import { SlackMockServer } from '../integration/fixtures/slack/mock-server.js';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const DIST_INDEX = join(ROOT, 'dist', 'index.js');
const MOCK_CLAUDE = join(ROOT, 'tests', 'integration', 'fixtures', 'mock-claude', 'mock-claude');
const CHANNEL = 'C0123456789';

interface Report {
  status: string;
  message?: string;
  done: string[];
  next?: { say?: string; ask?: string; run?: string; then: string };
}

describe('setup --json with Slack', () => {
  let server: SlackMockServer;
  let home: string;
  let project: string;
  let env: NodeJS.ProcessEnv;
  let seen = '';

  beforeEach(async () => {
    server = new SlackMockServer({ port: 0 });
    await server.start();
    server.getState().channels.set(CHANNEL, { id: CHANNEL, name: 'dev', is_channel: true, is_private: false, is_member: false });

    seen = '';
    home = realpathSync(mkdtempSync(join(tmpdir(), 'ct-setup-')));
    project = join(home, 'project');
    const bin = join(home, 'bin');
    mkdirSync(project);
    mkdirSync(bin);
    // No service manager: a test must not install a service on this machine.
    for (const name of ['systemctl', 'launchctl', 'loginctl']) script(join(bin, name), 'exit 1');
    // The background bot gets a clean environment, so the scenario goes in here.
    script(join(bin, 'claude'), `export CLAUDE_SCENARIO=persistent-session\nexec "${MOCK_CLAUDE}" "$@"`);
    env = {
      ...process.env,
      HOME: home, USERPROFILE: home, CLAUDE_THREADS_HOME: '',
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      CLAUDE_PATH: join(bin, 'claude'),
      CLAUDE_THREADS_SLACK_API_URL: `${server.getUrl()}/api`,
      CLAUDE_THREADS_SETUP_WAIT_MS: '30000',
      CLAUDE_CODE_REMOTE: '',
      SSH_CONNECTION: '',
      DISPLAY: ':0',
      NO_COLOR: '1',
    };
  });

  afterEach(async () => {
    try {
      process.kill(Number(readFileSync(join(home, '.config', 'claude-threads', 'instance.lock'), 'utf8')), 'SIGKILL');
    } catch { /* never started */ }
    await server.stop();
    rmSync(home, { recursive: true, force: true });
  });

  function script(path: string, body: string): void {
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o755);
  }

  /** Run a command line as an agent's shell would. */
  function shell(command: string): Promise<{ code: number | null; output: string }> {
    return new Promise((done) => {
      const child = spawn('bash', ['-c', command], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', (c: Buffer) => { output += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { output += c.toString(); });
      child.on('close', (code) => { seen += output; done({ code, output }); });
    });
  }

  async function setup(command: string): Promise<Report> {
    const { output } = await shell(command);
    try {
      return JSON.parse(output) as Report;
    } catch {
      throw new Error(`Not a report: ${output}`);
    }
  }

  /** Put the person's answer where the report says it goes. */
  const answer = (report: Report, value = '') => report.next!.then.replace(/'<[^>]+>'/, `'${value}'`);

  test('goes from nothing to an answer in the channel, with tokens pasted in the page', async () => {
    const start = `node "${DIST_INDEX}" setup --json`;

    let report = await setup(start);
    expect(report.status).toBe('needs_human');
    expect(report.next?.say).toContain('Slack or Mattermost');
    expect(report.next?.say).toContain(project);

    // A link says it all: platform and channel.
    report = await setup(`${answer(report, `https://test-team.slack.com/archives/${CHANNEL}`)} --by-link`);
    const page = report.next?.say?.match(/http:\/\/127\.0\.0\.1:\d+\/[\w-]+/)?.[0];
    if (!page) throw new Error(`No page in: ${JSON.stringify(report)}`);

    const html = await (await fetch(page)).text();
    expect(html).toContain('api.slack.com/apps?new_app=1');
    // Only the exact address works, and only under its own name.
    expect((await fetch(new URL('/', page))).status).toBe(404);
    expect((await fetch(page, { headers: { Host: 'evil.example' } })).status).toBe(404);

    const submit = (botToken: string) => fetch(page, { method: 'POST', body: new URLSearchParams({ botToken, appToken: server.getAppToken() }) });
    const wrong = await submit('xoxb-wrong-token');
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).not.toContain('xoxb-wrong-token');
    // Running setup before the person is done asks for the same page again.
    expect((await setup(start)).next?.say).toContain(page);
    expect((await submit(server.getBotToken())).status).toBe(200);

    report = await setup(report.next!.then);
    expect(report.next?.say).toContain('your name in Slack');
    expect(server.getState().channels.get(CHANNEL)?.is_member).toBe(true);

    // A display name is not proof of who someone is: it is confirmed first.
    report = await setup(answer(report, 'Test User 1'));
    expect(report.next?.say).toContain('Is @testuser1 your username');
    expect(existsSync(join(home, '.config', 'claude-threads', 'config.yaml'))).toBe(false);

    report = await setup(answer(report));
    if (!report.done.includes('bot_running')) throw new Error(JSON.stringify(report, null, 2));
    expect(report.next?.say).toContain('hello');

    const configPath = join(home, '.config', 'claude-threads', 'config.yaml');
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    const config = yaml.load(readFileSync(configPath, 'utf8')) as { workingDir: string; platforms: Array<Record<string, unknown>> };
    expect(config.workingDir).toBe(project);
    expect(config.platforms).toHaveLength(1);
    expect(config.platforms[0]).toMatchObject({ type: 'slack', channelId: CHANNEL, allowedUsers: ['testuser1'], permissionMode: 'auto' });
    expect(existsSync(join(home, '.config', 'claude-threads', 'setup-tokens.json'))).toBe(false);

    server.simulateMessageEvent(CHANNEL, 'U_TEST_USER1', '<@U_BOT_USER> hello');
    report = await setup(report.next!.then);
    expect(report.status).toBe('ready');

    // Once more changes nothing, and doctor agrees.
    expect((await setup(start)).status).toBe('ready');
    const doctor = await shell(`node "${DIST_INDEX}" doctor --json`);
    const { ok, checks } = JSON.parse(doctor.output) as { ok: boolean; checks: Array<{ ok: boolean; detail: string }> };
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(ok).toBe(true);

    expect(seen).not.toContain(server.getBotToken());
    expect(seen).not.toContain(server.getAppToken());
  }, 150_000);

  /**
   * Stands in for Slack's CLI with what setup relies on: the printed ticket,
   * the credentials file, the deploy hook with the tokens in its environment
   * and the logout. NODE_E2E_SLACK_CLI runs the same test with another one,
   * such as the real CLI against a fake Slack.
   */
  function fakeSlackCli(): string {
    const path = join(home, 'bin', 'slack');
    script(path, `
echo "$1" >> "${join(home, 'slack-cli.log')}"
all=("$@")
while [ $# -gt 0 ]; do case "$1" in --config-dir) dir="$2";; --challenge) code="$2";; esac; shift; done
case "\${all[0]}" in
  login)
    if [ -z "$code" ]; then echo "/slackauthticket TICKET123"; exit 0; fi
    [ "$code" = GOOD1 ] || { echo "(invalid_challenge)"; exit 1; }
    echo '{"T1":{"token":"xoxe-user-secret","team_id":"T1","user_id":"U_TEST_USER1"}}' > "$dir/credentials.json";;
  deploy)
    eval "$(node -p 'JSON.parse(fs.readFileSync(".slack/hooks.json")).hooks["get-manifest"]')" | node -e 'JSON.parse(fs.readFileSync(0))' || exit 1
    export SLACK_BOT_TOKEN='${server.getBotToken()}' SLACK_APP_TOKEN='${server.getAppToken()}'
    eval "$(node -p 'JSON.parse(fs.readFileSync(".slack/hooks.json")).hooks.deploy')";;
esac`);
    return path;
  }

  test('makes the Slack app itself: one slash command, one code, no tokens', async () => {
    env.CLAUDE_THREADS_SLACK_CLI = process.env.NODE_E2E_SLACK_CLI ?? fakeSlackCli();
    const start = `node "${DIST_INDEX}" setup --json --channel https://test-team.slack.com/archives/${CHANNEL}`;

    let report = await setup(start);
    expect(report.next?.say).toContain('/slackauthticket TICKET123');
    if (!process.env.NODE_E2E_SLACK_CLI) {
      report = await setup(answer(report, 'WRONG'));
      expect(report.next?.say).toContain('did not accept that code');
    }

    // Slack knows who confirmed, so there is no question about the username.
    report = await setup(answer(report, 'GOOD1'));
    if (!report.done.includes('bot_running')) throw new Error(JSON.stringify(report, null, 2));
    const config = yaml.load(readFileSync(join(home, '.config', 'claude-threads', 'config.yaml'), 'utf8')) as { platforms: Array<Record<string, unknown>> };
    expect(config.platforms[0]).toMatchObject({ channelId: CHANNEL, allowedUsers: ['testuser1'], botToken: server.getBotToken() });

    // The sign-in is withdrawn and gone.
    expect(existsSync(join(home, '.config', 'claude-threads', 'slack-setup'))).toBe(false);
    if (!process.env.NODE_E2E_SLACK_CLI) expect(readFileSync(join(home, 'slack-cli.log'), 'utf8').trim().split('\n').at(-1)).toBe('logout');

    server.simulateMessageEvent(CHANNEL, 'U_TEST_USER1', '<@U_BOT_USER> hello');
    expect((await setup(report.next!.then)).status).toBe('ready');
    for (const secret of [server.getBotToken(), server.getAppToken(), 'xoxe-']) expect(seen).not.toContain(secret);
  }, 150_000);

  test('falls back to the page when the Slack CLI does not work', async () => {
    script(join(home, 'bin', 'slack'), 'echo "(internal_error)"; exit 1');
    env.CLAUDE_THREADS_SLACK_CLI = join(home, 'bin', 'slack');
    const report = await setup(`node "${DIST_INDEX}" setup --json --channel https://test-team.slack.com/archives/${CHANNEL}`);
    const page = report.next?.say?.match(/http:\/\/127\.0\.0\.1:\d+\/[\w-]+/)?.[0];
    if (!page) throw new Error(`No page in: ${JSON.stringify(report)}`);
    const saved = await fetch(page, { method: 'POST', body: new URLSearchParams({ botToken: server.getBotToken(), appToken: server.getAppToken() }) });
    expect(saved.status).toBe(200); // which also closes the page
  }, 30_000);
});
