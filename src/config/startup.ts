/**
 * Startup-time resolution of the settings that decide where the bot works and
 * who may use it. Pure (the directory probe is injected), so the rules are
 * unit-testable; `src/startup/load-config.ts` owns the exit and the
 * logging.
 */
import { resolve } from 'path';
import { expandHomeDir } from '../claude/cli.js';
import type { CliArgs } from './index.js';
import type { Config, MattermostPlatformConfig } from './types.js';

/**
 * A platform's `allowedUsers` as a list of usernames.
 *
 * An empty list means everyone in the channel, so it has to be written out:
 * a missing or mistyped key is an error, never an open channel. A plain
 * string is read as a comma-separated list.
 */
export function resolveAllowedUsers(value: unknown, fieldPath: string): string[] {
  const names = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(names)) {
    throw new Error(
      `${fieldPath} is missing or not a list. List who may use the bot, for example ` +
      `\`allowedUsers: [alice, bob]\`, or write \`allowedUsers: []\` to allow everyone in the channel.`,
    );
  }
  return names.map((name) => {
    // YAML reads an all-digit username as a number.
    const username = typeof name === 'number' ? String(name) : name;
    if (typeof username !== 'string' || username.trim() === '') {
      throw new Error(`${fieldPath} contains ${JSON.stringify(name)}, which is not a username.`);
    }
    return username.trim();
  });
}

/**
 * The bot-wide working directory: `workingDir` from the config, or `cwd` when
 * the config sets none. Falls back to `cwd` with a warning when the configured
 * directory does not exist, so a stale value cannot stop the bot from starting.
 */
export function resolveBotWorkingDir(
  configured: unknown,
  cwd: string,
  isDirectory: (path: string) => boolean,
): { workingDir: string; warning?: string } {
  if (configured === undefined || configured === null || configured === '') return { workingDir: cwd };
  if (typeof configured !== 'string') {
    return { workingDir: cwd, warning: `workingDir must be a path, got ${JSON.stringify(configured)}. Using ${cwd}.` };
  }
  const workingDir = resolve(cwd, expandHomeDir(configured));
  if (!isDirectory(workingDir)) {
    return { workingDir: cwd, warning: `workingDir ${configured} is not an existing directory. Using ${cwd}.` };
  }
  if (workingDir !== resolve(cwd)) {
    return {
      workingDir,
      warning: `Working in ${workingDir} (workingDir in config.yaml), not in ${cwd}, where the bot was started.`,
    };
  }
  return { workingDir };
}

/**
 * The config for a run on `--url`, `--token` and `--channel` alone: one
 * Mattermost platform, nothing written to disk.
 */
export function configFromCliArgs(args: CliArgs, cwd: string): Config {
  if (!args.url || !args.token || !args.channel) {
    throw new Error('Running without a config file needs --url, --token and --channel.');
  }
  if (!args.allowedUsers) {
    throw new Error('Running without a config file needs --allowed-users, for example --allowed-users alice,bob.');
  }
  const platform: MattermostPlatformConfig = {
    id: 'mattermost',
    type: 'mattermost',
    displayName: 'Mattermost',
    url: args.url.replace(/\/+$/, ''),
    token: args.token,
    channelId: args.channel,
    botName: args.botName ?? 'claude-code',
    allowedUsers: resolveAllowedUsers(args.allowedUsers, '--allowed-users'),
  };
  return { version: 2, workingDir: cwd, chrome: false, worktreeMode: 'prompt', platforms: [platform] };
}
