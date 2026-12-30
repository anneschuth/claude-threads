/**
 * A Slack app without copying tokens. Slack's own command line program makes
 * the app from our manifest, installs it, and hands both tokens to a "deploy
 * hook": a command we choose, which is this program (`setup slack-hook`).
 *
 * The person proves who they are by pasting one slash command in Slack and
 * reading back a code. That sign-in can do more than we need, so it lives in
 * a directory of its own and is revoked as soon as the tokens are in.
 */
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import yaml from 'js-yaml';
import { stateHome } from '../utils/state-home.js';
import { botEntry } from './service.js';
import { readSlackManifest } from './slack-manifest.js';
import { loadTokens, saveTokens } from './state.js';

/** Pinned: the hook contract below was tested against it. */
const SLACK_CLI_VERSION = '4.16.0';
/**
 * SHA-256 of each archive of that version. Slack publishes none, so these come
 * from our own download; Homebrew's cask for 4.16.0 lists the same ones,
 * except for Linux on ARM. A new version needs new ones.
 */
const SLACK_CLI_SHA256: Record<string, string> = {
  macOS_amd64: '25c12bad391250e795660e6ca1e86393d595eb423b0f4361b301a8155b3f9c28',
  macOS_arm64: '8042a77a7fe7a71621a426b11113c1db47d146f90a61525c653861797bfe9766',
  linux_amd64: 'b18170ee1b76b3650f2640790965a5d5b8c5339a04dc6103c7666341d8dc050c',
  linux_arm64: '8728f5c0a16d8c6ff6f9963bf2166dbe3df3ee06971a7ef4a8c658073db3b308',
};
const DOWNLOAD_TIMEOUT_MS = 90_000;

const workDir = () => join(stateHome(), '.config', 'claude-threads', 'slack-setup');
const configDir = () => join(workDir(), 'login');
const projectDir = () => join(workDir(), 'app');

/** The CLI said no, or something we do not understand. Setup then falls back to the link route. */
export class SlackCliError extends Error {}

/** The workspace wants an administrator to approve the app. */
export class SlackApprovalPending extends Error {}

function downloadTarget(): string | undefined {
  const os = { darwin: 'macOS', linux: 'linux' }[process.platform as string];
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch as string];
  return os && arch ? `${os}_${arch}` : undefined;
}

/** Throws unless these bytes are the archive we tested with. */
export function checkSlackCliArchive(target: string, archive: Uint8Array): void {
  const actual = createHash('sha256').update(archive).digest('hex');
  if (actual !== SLACK_CLI_SHA256[target]) throw new Error(`its checksum is not the expected one (${actual})`);
}

export const slackCliSupported = (): boolean => !!process.env.CLAUDE_THREADS_SLACK_CLI || downloadTarget() !== undefined;

/** Path of the CLI, downloaded from Slack on first use. */
async function slackCli(): Promise<string> {
  if (process.env.CLAUDE_THREADS_SLACK_CLI) return process.env.CLAUDE_THREADS_SLACK_CLI;
  const dir = join(stateHome(), '.claude-threads', 'slack-cli', SLACK_CLI_VERSION);
  const binary = join(dir, 'bin', 'slack');
  if (existsSync(binary)) return binary;

  const target = downloadTarget();
  if (!target) throw new SlackCliError('Slack has no CLI for this computer');
  const partial = `${dir}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true, mode: 0o700 });
  const archive = join(partial, 'slack-cli.tar.gz');
  try {
    const response = await fetch(`https://downloads.slack-edge.com/slack-cli/slack_cli_${SLACK_CLI_VERSION}_${target}.tar.gz`, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    checkSlackCliArchive(target, bytes);
    writeFileSync(archive, bytes);
  } catch (err) {
    throw new SlackCliError(`Could not download the Slack CLI: ${(err as Error).message}`);
  }
  if (spawnSync('tar', ['-xzf', archive, '-C', partial, 'bin/slack']).status !== 0) {
    throw new SlackCliError('Could not unpack the Slack CLI');
  }
  rmSync(archive);
  chmodSync(join(partial, 'bin', 'slack'), 0o700);
  rmSync(dir, { recursive: true, force: true });
  renameSync(partial, dir);
  return binary;
}

function run(cli: string, args: string[]): { ok: boolean; output: string } {
  const result = spawnSync(cli, [...args, '--config-dir', configDir(), '--skip-update', '--no-color'], {
    cwd: projectDir(),
    encoding: 'utf8',
    timeout: 90_000,
    input: '', // never wait for an answer to a prompt
    env: { ...process.env, SLACK_DISABLE_TELEMETRY: 'true', SLACK_AUTO_REQUEST_AAA: 'true' },
  });
  return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/** The CLI's error code, such as `invalid_challenge`; its full output stays out of reports. */
function reason(output: string): string {
  return output.match(/\(([a-z]+(?:_[a-z]+)+)\)/)?.[1] ?? 'unknown error';
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The project the CLI deploys: only our manifest and the hook that receives the tokens. */
function writeProject(): void {
  mkdirSync(join(projectDir(), '.slack'), { recursive: true, mode: 0o700 });
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const self = `${quote(process.execPath)} ${quote(botEntry())} setup`;
  writeFileSync(join(projectDir(), '.slack', 'hooks.json'), JSON.stringify({
    hooks: { 'get-manifest': `${self} slack-manifest`, deploy: `${self} slack-hook` },
  }), { mode: 0o600 });
}

/** The slash command the person pastes in Slack, and the ticket that goes with their code. */
export async function startSlackLogin(): Promise<{ ticket: string }> {
  const cli = await slackCli();
  writeProject();
  const { ok, output } = run(cli, ['login', '--no-prompt']);
  const ticket = output.match(/\/slackauthticket (\S+)/)?.[1];
  if (!ok || !ticket) throw new SlackCliError(`Slack gave no sign-in ticket (${reason(output)})`);
  return { ticket };
}

/** False when Slack does not accept the code. */
export async function finishSlackLogin(ticket: string, code: string): Promise<boolean> {
  return run(await slackCli(), ['login', '--ticket', ticket, '--challenge', code]).ok && signedIn() !== undefined;
}

function signedIn(): { teamId: string; userId: string } | undefined {
  try {
    const all = JSON.parse(readFileSync(join(configDir(), 'credentials.json'), 'utf8')) as Record<string, { team_id: string; user_id: string }>;
    const [login] = Object.values(all);
    return login?.team_id ? { teamId: login.team_id, userId: login.user_id } : undefined;
  } catch {
    return undefined;
  }
}

export const slackLoginDone = (): boolean => signedIn() !== undefined;

/**
 * Create and install the app. The tokens land in setup-tokens.json through
 * the hook. Returns the Slack member id of the person who signed in.
 */
export async function installSlackApp(): Promise<string> {
  const login = signedIn();
  if (!login) throw new SlackCliError('Not signed in to Slack');
  writeProject();
  const { ok, output } = run(await slackCli(), ['deploy', '--team', login.teamId, '--hide-triggers']);
  if (loadTokens().slack) return login.userId;
  if (/request to install the app is pending|app_approval_request_(pending|eligible)/i.test(output)) throw new SlackApprovalPending();
  throw new SlackCliError(ok ? 'Slack installed the app without handing over its tokens' : `Slack could not install the app (${reason(output)})`);
}

/** Revoke the sign-in and remove everything it left here. */
export async function endSlackLogin(): Promise<void> {
  if (!existsSync(workDir())) return;
  if (slackLoginDone()) {
    try { run(await slackCli(), ['logout', '--all']); } catch { /* the files go either way */ }
  }
  rmSync(workDir(), { recursive: true, force: true });
}

/** `setup slack-hook`, run by the Slack CLI with the tokens in its environment. */
export function receiveSlackTokens(env: NodeJS.ProcessEnv): number {
  const { SLACK_BOT_TOKEN: botToken, SLACK_APP_TOKEN: appToken } = env;
  if (!botToken || !appToken) return 1;
  saveTokens({ ...loadTokens(), slack: { botToken, appToken } });
  return 0;
}

/** `setup slack-manifest`: the CLI wants JSON. */
export function printSlackManifest(): number {
  process.stdout.write(JSON.stringify(yaml.load(readSlackManifest())));
  return 0;
}
