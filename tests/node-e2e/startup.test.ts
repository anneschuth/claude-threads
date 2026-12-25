/**
 * How the BUILT bot starts, or refuses to, without a terminal. A script, a
 * service manager or an agent only sees the exit code and the output, so
 * both are checked on the real process. Needs `bun run build` first.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const DIST_INDEX = process.env.NODE_E2E_DIST ?? join(ROOT, 'dist', 'index.js');
const MOCK_CLAUDE = join(ROOT, 'tests', 'integration', 'fixtures', 'mock-claude', 'mock-claude');

describe('starting without a terminal', () => {
  let home: string;
  let start: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'ct-startup-')));
    start = join(home, 'start');
    mkdirSync(start);
    mkdirSync(join(home, 'project'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  /** Nothing listens on port 9, so connecting fails at once. */
  function writeConfig(platformLines: string[]): void {
    mkdirSync(join(home, '.config', 'claude-threads'), { recursive: true });
    writeFileSync(join(home, '.config', 'claude-threads', 'config.yaml'), [
      'version: 2',
      `workingDir: ${join(home, 'project')}`,
      'keepAlive: false',
      'autoUpdate: { enabled: false }',
      'platforms:',
      '  - id: slack',
      '    type: slack',
      '    displayName: Test',
      '    botToken: xoxb-x',
      '    appToken: xapp-x',
      '    channelId: C1',
      '    botName: claude',
      '    apiUrl: http://127.0.0.1:9/api',
      ...platformLines,
      '',
    ].join('\n'), { mode: 0o600 });
  }

  function run(args: string[]): Promise<{ code: number | string; output: string }> {
    return new Promise((done) => {
      const child = spawn('node', [DIST_INDEX, '--no-auto-restart', ...args], {
        cwd: start,
        env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_THREADS_HOME: '', CLAUDE_PATH: MOCK_CLAUDE, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (c: Buffer) => { output += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { output += c.toString(); });
      const timer = setTimeout(() => { child.kill('SIGKILL'); done({ code: 'still running', output }); }, 20_000);
      child.on('close', (code) => { clearTimeout(timer); done({ code: code ?? 'killed', output }); });
    });
  }

  test('the wizard fails instead of ending with exit code 0', async () => {
    const { code, output } = await run([]);
    expect(code).toBe(1);
    expect(output).toContain('needs an interactive terminal');
    expect(existsSync(join(home, '.config', 'claude-threads', 'config.yaml'))).toBe(false);
  }, 30_000);

  test('no connected platform is an error, and the configured directory is used', async () => {
    writeConfig(['    allowedUsers: [alice]']);
    const { code, output } = await run([]);
    expect(code).toBe(1);
    expect(output).toContain('No platforms connected');
    expect(output).not.toContain('Bot ready');
    expect(output).toContain(`Working directory: ${join(home, 'project')}`);
  }, 30_000);

  test('a missing allowedUsers is named before anything connects', async () => {
    writeConfig(['    allowdUsers: [alice]']);
    const { code, output } = await run([]);
    expect(code).toBe(1);
    expect(output).toContain('platforms[slack].allowedUsers');
    expect(output).not.toContain('Connecting');
  }, 30_000);

  test('the connection flags work without a config file', async () => {
    const { code, output } = await run([
      '--url', 'http://127.0.0.1:9', '--token', 't', '--channel', 'c', '--allowed-users', 'alice',
    ]);
    expect(code).toBe(1); // nothing listens there
    expect(output).toContain('Failed to connect to mattermost');
  }, 30_000);
});
