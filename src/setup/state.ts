/**
 * Where `claude-threads setup` keeps its place between two runs. Tokens live
 * in a file of their own: the token form runs in another process and writes
 * them while a setup run may be saving its answers.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { stateHome } from '../utils/state-home.js';

export type PlatformType = 'slack' | 'mattermost';

export interface SetupState {
  platform?: PlatformType;
  /** Mattermost server address, without a trailing slash. */
  url?: string;
  /** Mattermost team, when the person pasted a link to a channel. */
  team?: string;
  /** Channel name or id. */
  channel?: string;
  /** The username that will be on `allowedUsers`. */
  user?: string;
  dir?: string;
  /** A platform is being added to a config that already has one. */
  adding?: boolean;
  /** The local page that waits for a token, and the platform it asks for. */
  form?: { target: string; url: string };
  /** The sign-in the person was asked to approve in Slack. */
  slackTicket?: { ticket: string; at: string };
  /** The Slack CLI did not work out here; use the link and the token page. */
  slackByLink?: boolean;
  /** Slack member id of the person who signed in. */
  slackMember?: string;
  /** Id of the config entry setup wrote. The questions are over once this is set. */
  platformId?: string;
  /** ISO time the config was written; only an answer after it counts. */
  configuredAt?: string;
  /** Pid of the bot that still runs on the old config. */
  restartFrom?: number;
  /** The person was asked to say something to the bot. */
  asked?: boolean;
}

/** Tokens the person entered, until they are in config.yaml. */
export interface SetupTokens {
  mattermost?: { url: string; token: string };
  slack?: { botToken: string; appToken: string };
}

const file = (name: string) => join(stateHome(), '.config', 'claude-threads', name);
const STATE = 'setup.json';
const TOKENS = 'setup-tokens.json';

function read<T extends object>(name: string): T {
  try {
    return JSON.parse(readFileSync(file(name), 'utf8')) as T;
  } catch {
    return {} as T;
  }
}

function write(name: string, value: object): void {
  mkdirSync(dirname(file(name)), { recursive: true, mode: 0o700 });
  writeFileSync(file(name), JSON.stringify(value, null, 2), { mode: 0o600 });
}

export const loadState = (): SetupState => read<SetupState>(STATE);
export const saveState = (state: SetupState): void => write(STATE, state);
export const loadTokens = (): SetupTokens => read<SetupTokens>(TOKENS);
export const saveTokens = (tokens: SetupTokens): void => write(TOKENS, tokens);
export const clearTokens = (): void => rmSync(file(TOKENS), { force: true });
export const clearState = (): void => rmSync(file(STATE), { force: true });
