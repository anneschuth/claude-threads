/**
 * `claude-threads doctor`: every link between "someone types @claude" and
 * "Claude answers", checked from the outside, each failure with its fix.
 */
import { statSync } from 'fs';
import { CONFIG_PATH, loadConfigWithMigration, type Config, type MattermostPlatformConfig, type SlackPlatformConfig } from '../config/index.js';
import { resolveAllowedUsers } from '../config/startup.js';
import { expandHomeDir } from '../claude/cli.js';
import { SessionStore } from '../persistence/session-store.js';
import { CLAUDE_CLI_LATEST_VERIFIED, isClaudeSignedIn, validateClaudeCli } from '../claude/version-check.js';
import { ChatApiError, getSlackBot, validateMattermostCredentials, validateSlackCredentials } from './chat-api.js';
import { readBotStatus } from './bot-status.js';
import { missingSlackScopes } from './slack-manifest.js';
import { botEnv, runningBotPid, serviceStatus } from './service.js';

export interface Check {
  id: string;
  ok: boolean;
  /** Works, but the person should know. */
  warning?: boolean;
  detail: string;
  /** The command or the sentence that solves it. */
  fix?: string;
}

type ChatPlatform = MattermostPlatformConfig | SlackPlatformConfig;

/** Claude Code itself. The bot runs without the credentials in this shell, so they don't count. */
export function checkClaude(config: Config | null): Check[] {
  const cli = validateClaudeCli();
  if (!cli.installed || !cli.compatible) {
    return [{
      id: 'claude_code', ok: false, detail: cli.message,
      fix: `npm install -g @anthropic-ai/claude-code@${CLAUDE_CLI_LATEST_VERIFIED}`,
    }];
  }
  const checks: Check[] = [cli.securityWarning
    ? {
      id: 'claude_code', ok: true, warning: true, detail: cli.securityWarning,
      fix: `npm install -g @anthropic-ai/claude-code@${CLAUDE_CLI_LATEST_VERIFIED}`,
    }
    : { id: 'claude_code', ok: true, detail: `Claude Code ${cli.version}` }];
  if (config?.claudeAccounts?.length) {
    checks.push({ id: 'claude_signed_in', ok: true, detail: `${config.claudeAccounts.length} Claude accounts in config.yaml (their sign-in is not checked)` });
  } else if (isClaudeSignedIn(undefined, botEnv()) === false) {
    checks.push({
      id: 'claude_signed_in', ok: false,
      detail: 'Claude Code is not signed in for a background service. An API key that is only set in a shell does not reach the bot.',
      fix: 'claude auth login',
    });
  } else {
    checks.push({ id: 'claude_signed_in', ok: true, detail: 'Claude Code is signed in' });
  }
  return checks;
}

/** Plain http to another computer: anyone on the way can read the bot's token. */
export function sendsTokenUnencrypted(address: string): boolean {
  try {
    const { protocol, hostname } = new URL(address);
    return protocol === 'http:' && !/^(localhost|127\..*|\[::1\])$/.test(hostname);
  } catch {
    return false;
  }
}

export async function checkPlatform(p: ChatPlatform): Promise<Check[]> {
  const id = (what: string) => `${p.id}.${what}`;
  const checks: Check[] = [];
  try {
    const users = resolveAllowedUsers(p.allowedUsers, 'allowedUsers');
    checks.push(users.length > 0
      ? { id: id('allowed_users'), ok: true, detail: `Listens to ${users.map((u) => `@${u}`).join(', ')}` }
      : { id: id('allowed_users'), ok: true, warning: true, detail: 'Everyone in the channel can use the bot', fix: `List the usernames under allowedUsers in ${CONFIG_PATH}` });
  } catch (err) {
    checks.push({ id: id('allowed_users'), ok: false, detail: (err as Error).message, fix: `Edit ${CONFIG_PATH}` });
  }

  if (p.type === 'mattermost' && sendsTokenUnencrypted(p.url)) {
    checks.push({
      id: id('https'), ok: true, warning: true, detail: `The bot sends its token to ${p.url} without encryption`,
      fix: `Use the https:// address of the server in ${CONFIG_PATH}, if it has one`,
    });
  }

  const result = p.type === 'mattermost'
    ? await validateMattermostCredentials(p.url, p.token, p.channelId)
    : await validateSlackCredentials(p.botToken, p.appToken, p.channelId, p.apiUrl);
  checks.push(result.success
    ? { id: id('chat'), ok: true, detail: `The tokens work and @${result.botUsername} is in the channel` }
    : {
      id: id('chat'), ok: false, detail: result.error ?? 'Unknown error',
      fix: /channel/i.test(result.error ?? '')
        ? `In the channel, type: /invite @${p.botName}`
        : 'If the token was replaced or withdrawn, enter the new one with: claude-threads --setup (in a terminal)',
    });

  if (p.type === 'slack' && result.success) {
    try {
      const { scopes } = await getSlackBot(p.botToken);
      const missing = scopes ? missingSlackScopes(scopes) : [];
      if (missing.length > 0) {
        checks.push({
          id: id('scopes'), ok: true, warning: true, detail: `The Slack app lacks ${missing.join(', ')}`,
          fix: 'Add them at https://api.slack.com/apps under "OAuth & Permissions" and reinstall the app',
        });
      }
    } catch (err) {
      if (!(err instanceof ChatApiError)) throw err;
    }
  }
  return checks;
}

function checkRunning(platforms: ChatPlatform[]): Check[] {
  const pid = runningBotPid();
  if (!pid) {
    return [{ id: 'running', ok: false, detail: 'The bot is not running', fix: 'claude-threads service install' }];
  }
  const status = readBotStatus();
  if (status?.pid !== pid) {
    return [{ id: 'running', ok: false, detail: `The bot (pid ${pid}) is starting, or runs an older version`, fix: 'Wait a few seconds and run doctor again. If it stays like this, restart the bot.' }];
  }
  const checks: Check[] = [{ id: 'running', ok: true, detail: `The bot is running (pid ${pid})` }];
  for (const p of platforms) {
    if (!status.connected.includes(p.id)) {
      checks.push({ id: `${p.id}.connected`, ok: false, detail: `${p.id} was not connected when the bot started`, fix: 'claude-threads service install (this restarts the bot)' });
    }
  }
  const service = serviceStatus();
  checks.push(service?.pid === pid
    ? { id: 'service', ok: true, detail: 'Starts by itself with this computer' }
    : { id: 'service', ok: true, warning: true, detail: 'The bot does not start by itself after a reboot', fix: 'Stop the bot, then run: claude-threads service install' });
  return checks;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export async function runChecks(): Promise<Check[]> {
  let config: Config | null;
  try {
    config = loadConfigWithMigration();
  } catch (err) {
    return [{ id: 'config', ok: false, detail: `${CONFIG_PATH} is not valid YAML: ${(err as Error).message.split('\n')[0]}`, fix: `Edit ${CONFIG_PATH}` }];
  }
  if (!config?.platforms?.length) {
    return [{ id: 'config', ok: false, detail: 'claude-threads is not set up yet', fix: 'claude-threads setup --json' }, ...checkClaude(config)];
  }

  // A platform can be switched off in the terminal UI; the bot then leaves it alone.
  const switches = new SessionStore().getPlatformEnabledState();
  const platforms = config.platforms.filter((p) => switches.get(p.id) !== false) as ChatPlatform[];
  const checks: Check[] = [{ id: 'config', ok: true, detail: CONFIG_PATH }, ...checkClaude(config)];
  if (config.workingDir) {
    checks.push(isDirectory(expandHomeDir(config.workingDir))
      ? { id: 'working_dir', ok: true, detail: `Works in ${config.workingDir}` }
      : { id: 'working_dir', ok: false, detail: `workingDir ${config.workingDir} does not exist`, fix: `Edit ${CONFIG_PATH}` });
  }
  for (const found of await Promise.all(platforms.map(checkPlatform))) checks.push(...found);
  checks.push(...checkRunning(platforms));

  const answers = readBotStatus()?.lastAnswer ?? {};
  for (const p of platforms) {
    checks.push(answers[p.id]
      ? { id: `${p.id}.last_answer`, ok: true, detail: `Claude last answered in ${p.id} at ${answers[p.id]}` }
      : { id: `${p.id}.last_answer`, ok: true, warning: true, detail: `Claude has not answered anyone in ${p.id} yet`, fix: `In the channel, say: @${p.botName} hello` });
  }
  return checks;
}
