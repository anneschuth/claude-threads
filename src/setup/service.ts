/**
 * Keeping the bot running: a LaunchAgent on macOS, a systemd user service on
 * Linux, and a detached process where neither exists. A bot started from an
 * agent's shell would end with that shell.
 */
import { spawn, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { homedir, userInfo } from 'os';
import { delimiter, dirname, join } from 'path';
import { hasStateHomeOverride, stateHome } from '../utils/state-home.js';
import { readBotStatus } from './bot-status.js';

export type ServiceKind = 'launchd' | 'systemd';

/**
 * Environment the bot gets. Everything else is left out: an agent's shell
 * carries settings meant for that agent, and credentials that would end up in
 * a service file.
 */
const KEPT_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ',
  'CLAUDE_PATH', 'CLAUDE_CONFIG_DIR', 'CLAUDE_THREADS_HOME', 'CLAUDE_THREADS_SLACK_API_URL',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
  // Windows
  'SystemRoot', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'ProgramFiles',
];

export function botEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value && KEPT_ENV.includes(name)) kept[name] = value;
  }
  if (kept.PATH) {
    // npx and npm scripts prepend directories that disappear again.
    kept.PATH = kept.PATH.split(delimiter)
      .filter((dir) => !/[\\/](_npx|node_modules)[\\/]|node-gyp-bin/.test(dir))
      .join(delimiter);
  }
  return kept;
}

/** `dist/index.js` of this installation, not the link npm puts on PATH. */
export function botEntry(): string {
  return realpathSync(process.argv[1]);
}

/**
 * The runtime to start the bot with. `process.execPath` can be a versioned
 * path that the next Node upgrade removes, so prefer the name on PATH when it
 * is the same program.
 */
export function runtimePath(env: NodeJS.ProcessEnv = process.env): string {
  const own = realpathSync(process.execPath);
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    for (const name of ['node', 'bun']) {
      const candidate = join(dir, name);
      try {
        if (dir && realpathSync(candidate) === own) return candidate;
      } catch { /* not there */ }
    }
  }
  return process.execPath;
}

/** `--no-auto-restart`: the service manager restarts the bot, also after an update (exit 42). */
const botArgs = () => [botEntry(), '--headless', '--no-auto-restart'];

/** A second bot (CLAUDE_THREADS_HOME) gets a service of its own. */
function serviceSuffix(): string {
  return hasStateHomeOverride() ? `-${createHash('sha256').update(stateHome()).digest('hex').slice(0, 8)}` : '';
}

const launchdLabel = () => `run.claude-threads.bot${serviceSuffix()}`;
const systemdUnit = () => `claude-threads${serviceSuffix()}.service`;
const launchdFile = () => join(homedir(), 'Library', 'LaunchAgents', `${launchdLabel()}.plist`);
const systemdFile = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', systemdUnit());
const launchdDomain = () => `gui/${userInfo().uid}`;

const serviceFile = (kind: ServiceKind) => (kind === 'launchd' ? launchdFile() : systemdFile());

export const botLogFile = () => join(stateHome(), '.claude-threads', 'logs', 'bot.log');

const escapeXml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function launchdPlist(command: string[], env: Record<string, string>, cwd: string, log: string, label: string): string {
  const str = (s: string) => `<string>${escapeXml(s)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(label)}
  <key>ProgramArguments</key>
  <array>
${command.map((c) => `    ${str(c)}`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${escapeXml(k)}</key>${str(v)}`).join('\n')}
  </dict>
  <key>WorkingDirectory</key>${str(cwd)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>StandardOutPath</key>${str(log)}
  <key>StandardErrorPath</key>${str(log)}
</dict>
</plist>
`;
}

/** Quote for a unit file: systemd expands `%`, and `$` in ExecStart only. */
function unitQuote(value: string, inExec: boolean): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${inExec ? escaped.replace(/\$/g, '$$$$') : escaped}"`;
}

export function systemdUnitFile(command: string[], env: Record<string, string>, cwd: string): string {
  return `[Unit]
Description=claude-threads - Work on code with Claude, together, in your team chat
Documentation=https://claude-threads.run

[Service]
Type=simple
WorkingDirectory=${cwd.replace(/%/g, '%%')}
${Object.entries(env).map(([k, v]) => `Environment=${unitQuote(`${k}=${v}`, false)}`).join('\n')}
ExecStart=${command.map((c) => unitQuote(c, true)).join(' ')}
Restart=on-failure
RestartSec=10
# Exit 3: another bot already uses this configuration. A retry would only collide again.
RestartPreventExitStatus=3
TimeoutStopSec=60

[Install]
WantedBy=default.target
`;
}

function run(command: string, args: string[]): { ok: boolean; output: string } {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 90_000 });
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() || (result.error?.message ?? '') };
}

/** The service manager of this machine, if it can run services for this user. */
export function serviceManager(): ServiceKind | undefined {
  if (process.platform === 'darwin') return run('launchctl', ['print', launchdDomain()]).ok ? 'launchd' : undefined;
  if (process.platform === 'linux') return run('systemctl', ['--user', 'show-environment']).ok ? 'systemd' : undefined;
  return undefined;
}

export interface ServiceStatus { kind: ServiceKind; installed: boolean; pid?: number }

export function serviceStatus(kind: ServiceKind | undefined = serviceManager()): ServiceStatus | undefined {
  if (!kind) return undefined;
  const installed = existsSync(serviceFile(kind));
  const output = kind === 'launchd'
    ? run('launchctl', ['print', `${launchdDomain()}/${launchdLabel()}`]).output.match(/^\s*pid = (\d+)/m)
    : run('systemctl', ['--user', 'show', '--property=MainPID', systemdUnit()]).output.match(/MainPID=(\d+)/);
  return { kind, installed, pid: Number(output?.[1]) || undefined };
}

/**
 * Write the service, and (re)start it. Returns what the person should know,
 * or throws with the service manager's own message.
 */
export function installService(kind: ServiceKind): string[] {
  const env = botEnv();
  const command = [runtimePath(env), ...botArgs()];
  mkdirSync(dirname(botLogFile()), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(serviceFile(kind)), { recursive: true });
  const content = kind === 'launchd'
    ? launchdPlist(command, env, homedir(), botLogFile(), launchdLabel())
    : systemdUnitFile(command, env, homedir());
  writeFileSync(serviceFile(kind), content, { mode: 0o600 });
  chmodSync(serviceFile(kind), 0o600);

  const must = (cmd: string, args: string[]) => {
    const result = run(cmd, args);
    if (!result.ok) throw new Error(`${cmd} ${args[0] === '--user' ? args[1] : args[0]} failed: ${result.output}`);
  };
  if (kind === 'launchd') {
    unloadLaunchd();
    must('launchctl', ['bootstrap', launchdDomain(), launchdFile()]);
    return [];
  }
  must('systemctl', ['--user', 'daemon-reload']);
  must('systemctl', ['--user', 'enable', systemdUnit()]);
  must('systemctl', ['--user', 'restart', systemdUnit()]);
  // Without lingering, systemd stops the user's services at logout.
  const user = userInfo().username;
  if (run('loginctl', ['show-user', user, '--property=Linger']).output.includes('Linger=yes')) return [];
  return run('loginctl', ['enable-linger', user]).ok
    ? []
    : [`The bot stops when you log out of this computer. To keep it running: sudo loginctl enable-linger ${user}`];
}

/** bootout returns before the job is gone, and bootstrap refuses while it is there. */
function unloadLaunchd(): void {
  const target = `${launchdDomain()}/${launchdLabel()}`;
  if (!run('launchctl', ['print', target]).ok) return;
  run('launchctl', ['bootout', target]);
  for (let i = 0; i < 60 && run('launchctl', ['print', target]).ok; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
  }
}

export function uninstallService(kind: ServiceKind): void {
  if (kind === 'launchd') unloadLaunchd();
  else run('systemctl', ['--user', 'disable', '--now', systemdUnit()]);
  rmSync(serviceFile(kind), { force: true });
  if (kind === 'systemd') run('systemctl', ['--user', 'daemon-reload']);
}

/** Start the bot on its own, outside the shell that runs setup. */
export function startDetached(): void {
  mkdirSync(dirname(botLogFile()), { recursive: true, mode: 0o700 });
  const log = openSync(botLogFile(), 'a', 0o600);
  const child = spawn(process.execPath, botArgs(), {
    cwd: homedir(), env: botEnv(), detached: true, stdio: ['ignore', log, log], windowsHide: true,
  });
  child.on('error', () => { /* waitForBot reports that nothing came up */ });
  child.unref();
  closeSync(log);
}

/** Pid of the bot that holds this state directory. */
export function runningBotPid(): number | undefined {
  try {
    const pid = Number(readFileSync(join(stateHome(), '.config', 'claude-threads', 'instance.lock'), 'utf8').trim());
    process.kill(pid, 0);
    return pid || undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM' ? -1 : undefined;
  }
}

/** Wait for a bot that is connected and is not `notPid`. */
export async function waitForBot(notPid: number | undefined, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const pid = runningBotPid();
    if (pid && pid !== notPid && readBotStatus()?.pid === pid) return true;
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (runningBotPid() === pid) {
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
  return true;
}

/** The last lines the bot wrote, for a report on why it did not start. */
export function lastLogLines(kind: ServiceKind | undefined, count = 15): string {
  if (kind === 'systemd') return run('journalctl', ['--user', '-u', systemdUnit(), '-n', String(count), '-o', 'cat', '--no-pager']).output;
  try {
    return readFileSync(botLogFile(), 'utf8').trimEnd().split('\n').slice(-count).join('\n');
  } catch {
    return '';
  }
}
