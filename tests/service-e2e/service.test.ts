/**
 * `claude-threads service` against the real launchd or systemd of this
 * machine: installed, back after a crash, restarted, removed.
 *
 * It installs a service for the current user (under a name of its own, see
 * CLAUDE_THREADS_HOME), so it only runs when asked: SERVICE_E2E=1.
 * Needs `bun run build` first.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { SlackMockServer } from '../integration/fixtures/slack/mock-server.js';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const DIST_INDEX = join(ROOT, 'dist', 'index.js');
const MOCK_CLAUDE = join(ROOT, 'tests', 'integration', 'fixtures', 'mock-claude', 'mock-claude');

describe.skipIf(!process.env.SERVICE_E2E)('claude-threads service', () => {
  let server: SlackMockServer;
  let root: string;

  beforeAll(async () => {
    server = new SlackMockServer({ port: 0 });
    await server.start();
    // A space in the path has to survive the service file.
    root = join(realpathSync(mkdtempSync(join(tmpdir(), 'ct-service-'))), 'state dir');
    mkdirSync(join(root, '.config', 'claude-threads'), { recursive: true });
    writeFileSync(join(root, '.config', 'claude-threads', 'config.yaml'), [
      'version: 2',
      `workingDir: "${root}"`,
      'keepAlive: false',
      'autoUpdate: { enabled: false }',
      'platforms:',
      '  - id: slack',
      '    type: slack',
      '    displayName: Test',
      `    botToken: ${server.getBotToken()}`,
      `    appToken: ${server.getAppToken()}`,
      `    channelId: ${server.getChannelId()}`,
      '    botName: claude-code',
      '    allowedUsers: [testuser1]',
      `    apiUrl: ${server.getUrl()}/api`,
      '',
    ].join('\n'), { mode: 0o600 });
  });

  afterAll(async () => {
    if (!server) return;
    await cli('service', 'uninstall');
    await server.stop();
    rmSync(resolve(root, '..'), { recursive: true, force: true });
  });

  // Not spawnSync: the Slack fake lives in this process and has to answer.
  function cli(...args: string[]): Promise<{ code: number | null; output: string }> {
    return new Promise((done) => {
      const child = spawn('node', [DIST_INDEX, ...args], {
        env: { ...process.env, CLAUDE_THREADS_HOME: root, CLAUDE_PATH: MOCK_CLAUDE, ANTHROPIC_API_KEY: 'sk-must-not-leak' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (c: Buffer) => { output += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { output += c.toString(); });
      child.on('close', (code) => done({ code, output }));
    });
  }

  const readyPid = () => {
    try {
      const status = JSON.parse(readFileSync(join(root, '.config', 'claude-threads', 'bot-status.json'), 'utf8')) as { pid: number };
      return status.pid;
    } catch {
      return undefined;
    }
  };

  async function waitForNewPid(old: number): Promise<number> {
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      const pid = readyPid();
      if (pid && pid !== old) return pid;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`No new bot after pid ${old}`);
  }

  test('installs, comes back after a crash, restarts and goes away', async () => {
    const installed = await cli('service', 'install');
    expect(installed.output).toContain('starts with this computer');
    expect(installed.code).toBe(0);
    const first = readyPid()!;
    expect((await cli('service', 'status')).output).toContain(`pid ${first}`);

    process.kill(first, 'SIGKILL');
    const second = await waitForNewPid(first);
    expect((await cli('service', 'status')).output).toContain(`pid ${second}`);

    expect((await cli('service', 'install')).code).toBe(0);
    expect(readyPid()).not.toBe(second);

    const { checks } = JSON.parse((await cli('doctor', '--json')).output) as { checks: Array<{ id: string; ok: boolean; warning?: boolean; detail: string }> };
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.find((c) => c.id === 'service')?.warning).toBeUndefined();

    const last = readyPid()!;
    expect((await cli('service', 'uninstall')).code).toBe(0);
    expect(() => process.kill(last, 0)).toThrow();
    expect((await cli('service', 'status')).output).toContain('No service installed');
  }, 240_000);
});
