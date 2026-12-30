/**
 * `claude-threads setup --json`: setup for an agent. Every run does what it
 * can by itself and stops at the first point where a person is needed. The
 * report names exactly one next step, so the knowledge of how to set up
 * claude-threads lives here and not in a prompt.
 *
 * Tokens never appear in a report or an argument; see token-form.ts.
 */
import { spawn } from 'child_process';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { parse, resolve } from 'path';
import { CONFIG_PATH, loadConfigWithMigration, saveConfig, type Config, type MattermostPlatformConfig, type SlackPlatformConfig } from '../config/index.js';
import { expandHomeDir } from '../claude/cli.js';
import { resolveClaudeThreadsBin } from '../auto-update/respawn.js';
import {
  ChatApiError, findMattermostUser, findSlackChannel, findSlackUsers, getMattermostBot, getSlackBot, getSlackUsername,
  isMattermostServer, joinSlackChannel, listMattermostChannels,
} from './chat-api.js';
import { readBotStatus } from './bot-status.js';
import { checkClaude } from './doctor.js';
import {
  botEntry, installService, lastLogLines, runningBotPid, serviceManager, serviceStatus, startDetached, waitForBot, waitForExit,
} from './service.js';
import { endSlackLogin, finishSlackLogin, installSlackApp, SlackApprovalPending, SlackCliError, slackCliSupported, slackLoginDone, startSlackLogin } from './slack-cli.js';
import { clearState, clearTokens, loadState, loadTokens, saveState, type PlatformType, type SetupState } from './state.js';
import { tokenSteps } from './token-form.js';

type ChatPlatform = MattermostPlatformConfig | SlackPlatformConfig;

export interface SetupArgs {
  platform?: string;
  url?: string;
  channel?: string;
  user?: string;
  dir?: string;
  add?: boolean;
  terminal?: boolean;
  takeOver?: boolean;
  /** The code Slack showed after the slash command. */
  slackCode?: string;
  /** Make the Slack app through a link instead of the Slack CLI. */
  byLink?: boolean;
}

interface NextStep {
  /** For the person, to be passed on in their own language. */
  say?: string;
  /** What the person's answer is. */
  ask?: string;
  /** For the agent to run itself. */
  run?: string;
  /** The command after that. */
  then: string;
}

export interface SetupReport {
  status: 'needs_human' | 'needs_agent' | 'failed' | 'blocked' | 'ready';
  /** What setup has established so far. */
  done: string[];
  next?: NextStep;
  /** On `ready`: what the person now has. On `failed` and `blocked`: why. */
  message?: string;
  notes?: string[];
  how: string;
}

const HOW =
  'Pass on `next.say` to the person in their own language, then run `next.then` with their answer in place of <...>. ' +
  'Run `next.run` yourself. Repeat until status is "ready". Never ask for a token in this conversation: setup collects tokens itself.';

/** Ends the run with a report. Thrown, so that every step can stop from any depth. */
class Stop extends Error {
  constructor(readonly report: Omit<SetupReport, 'done' | 'how'>) {
    super(report.status);
  }
}

const BOT_START_MS = 45_000;
const BOT_STOP_MS = 60_000;
const ANSWER_WAIT_MS = Number(process.env.CLAUDE_THREADS_SETUP_WAIT_MS) || 60_000;

const shellQuote = (arg: string) => (/^[\w@%+=:,./<>-]+$/.test(arg) && !/[<>]/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`);

/** How this very program is called from a shell. */
export function selfCommand(): string {
  return resolveClaudeThreadsBin() ? 'claude-threads' : `${shellQuote(process.execPath)} ${shellQuote(botEntry())}`;
}

const setupCommand = (...args: string[]) => [selfCommand(), 'setup', '--json', ...args.map(shellQuote)].join(' ');

const askHuman = (say: string, then: string, ask?: string, notes?: string[]) =>
  new Stop({ status: 'needs_human', next: { say, ...(ask ? { ask } : {}), then }, ...(notes?.length ? { notes } : {}) });

const isDirectory = (path: string) => {
  try { return statSync(path).isDirectory(); } catch { return false; }
};

export async function runSetup(args: SetupArgs): Promise<SetupReport> {
  const done: string[] = [];
  const state = loadState();
  try {
    await advance(state, args, done);
    throw new Error('setup ended without a report');
  } catch (err) {
    if (err instanceof Stop) {
      if (err.report.status === 'ready') {
        clearState();
        clearTokens();
      } else {
        saveState(state);
      }
      return { ...err.report, done, how: HOW };
    }
    saveState(state);
    const message = err instanceof Error ? err.message : String(err);
    return { status: 'failed', message, done, next: { then: setupCommand() }, how: HOW };
  }
}

async function advance(state: SetupState, args: SetupArgs, done: string[]): Promise<never> {
  if (process.env.CLAUDE_CODE_REMOTE === 'true') {
    throw new Stop({
      status: 'blocked',
      message: 'This is a cloud session, which ends. claude-threads needs a computer or server that stays on. Run setup there, for example from Claude Code on that machine.',
    });
  }
  if (/[\\/]_npx[\\/]/.test(botEntry())) {
    throw new Stop({
      status: 'needs_agent',
      message: 'This copy came from npx and disappears again. The bot needs an installed one.',
      next: { run: 'npm install -g claude-threads', then: 'claude-threads setup --json' },
    });
  }

  let config: Config | null;
  try {
    config = loadConfigWithMigration();
  } catch (err) {
    throw new Stop({ status: 'blocked', message: `${CONFIG_PATH} is not valid YAML, and setup will not overwrite it: ${(err as Error).message.split('\n')[0]}` });
  }

  for (const check of checkClaude(config)) {
    if (check.ok) { done.push(check.id); continue; }
    if (check.id === 'claude_code') {
      throw new Stop({ status: 'needs_agent', message: check.detail, next: { run: check.fix, then: setupCommand() } });
    }
    throw askHuman(`${check.detail} In a terminal on this computer, run: ${check.fix}`, setupCommand());
  }

  if (args.add && !state.adding) {
    for (const key of Object.keys(state) as Array<keyof SetupState>) delete state[key];
    state.adding = (config?.platforms?.length ?? 0) > 0;
  }
  const entries = (config?.platforms ?? []) as ChatPlatform[];
  if (state.platformId && !entries.some((p) => p.id === state.platformId)) {
    state.platformId = undefined; // config.yaml was edited or removed since
  }
  let entry = entries.find((p) => p.id === state.platformId);
  if (!entry && entries.length > 0 && !state.adding) {
    if (args.channel || args.platform || args.url) {
      throw new Stop({
        status: 'blocked',
        message: `claude-threads is already set up for ${entries.map((p) => p.id).join(', ')}. To add a channel, run setup with --add. To check what is there, run: ${selfCommand()} doctor --json`,
      });
    }
    entry = entries[0];
  }
  if (!entry) {
    readAnswers(state, args);
    entry = state.platform === 'slack'
      ? await setUpSlack(state, args, config, done)
      : await setUpMattermost(state, args, config, done);
    writeConfig(state, config, entry);
  }
  done.push('config_written');

  const notes = await ensureRunning(state, args, entry, done);
  return await waitForAnswer(state, entry, loadConfigWithMigration()?.workingDir, notes, done);
}

// ----------------------------------------------------------------------------
// Questions
// ----------------------------------------------------------------------------

/** What a pasted link to a channel says about where it is. */
export function parseChannelLink(link: string): Pick<SetupState, 'platform' | 'url' | 'team' | 'channel'> | undefined {
  let url: URL;
  try { url = new URL(link); } catch { return undefined; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname === 'slack.com' || url.hostname.endsWith('.slack.com')) {
    const id = parts.find((p) => /^[CG][A-Z0-9]{7,}$/.test(p));
    return id ? { platform: 'slack', channel: id } : undefined;
  }
  const at = parts.lastIndexOf('channels');
  if (at < 1 || !parts[at + 1]) return undefined;
  // A server can live under a path: https://example.com/chat/<team>/channels/<name>
  const base = parts.slice(0, at - 1).join('/');
  return {
    platform: 'mattermost',
    url: `${url.origin}${base ? `/${base}` : ''}`,
    team: parts[at - 1],
    channel: parts[at + 1].toLowerCase(),
  };
}

function readAnswers(state: SetupState, args: SetupArgs): void {
  if (args.platform) {
    if (args.platform !== 'slack' && args.platform !== 'mattermost') {
      throw new Error(`--platform is slack or mattermost, not ${args.platform}`);
    }
    if (state.platform !== args.platform) state.channel = state.user = undefined;
    state.platform = args.platform as PlatformType;
  }
  if (args.url) {
    const url = args.url.replace(/\/+$/, '');
    if (!/^https?:\/\/[^/]/.test(url)) throw new Error('--url is the address of the Mattermost server and starts with https://');
    state.url = url;
    state.platform ??= 'mattermost';
  }
  if (args.channel) {
    if (/^https?:/.test(args.channel)) {
      const link = parseChannelLink(args.channel);
      if (!link) throw new Error('That link does not point to a channel. Ask for the link of the channel itself, not of a direct message.');
      Object.assign(state, link);
    } else {
      state.channel = args.channel.replace(/^[#~]/, '');
    }
  }
  if (args.user) state.user = args.user.replace(/^@/, '');

  const dir = args.dir ? resolve(expandHomeDir(args.dir)) : state.dir ?? process.cwd();
  if (args.dir && !isDirectory(dir)) throw new Error(`${dir} is not an existing directory`);
  const usable = dir !== homedir() && dir !== parse(dir).root;
  if (usable || args.dir) state.dir = dir;

  const needsChannel = !state.platform || (state.platform === 'slack' ? !state.channel : !state.url);
  if (!needsChannel && state.dir) return;
  const say = [
    needsChannel
      ? 'In which Slack or Mattermost channel do you want to work with Claude? Paste a link to it. In Slack: right-click the channel, then Copy > Copy link. In Mattermost: open the channel in a browser and copy the address.'
      : '',
    state.dir
      ? `Claude will work in ${state.dir}. Say so if it has to be another folder.`
      : 'And in which folder on this computer should Claude work?',
  ].filter(Boolean).join(' ');
  throw askHuman(
    say,
    setupCommand(...(needsChannel ? ['--channel', '<link>'] : []), ...(state.dir ? [] : ['--dir', '<folder>'])),
    [needsChannel ? 'a link to the channel' : '', state.dir ? '' : 'a folder'].filter(Boolean).join(' and '),
    state.dir ? ['For another folder, add: --dir <folder>'] : undefined,
  );
}

/** Ask for the tokens through the local page, or through the person's own terminal. */
async function askForTokens(state: SetupState, args: SetupArgs, problem?: string, notes: string[] = []): Promise<never> {
  const then = setupCommand();
  const intro = problem ? `${problem} ` : '';
  const remote = !!process.env.SSH_CONNECTION ||
    (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.WSL_DISTRO_NAME);
  if (args.terminal || remote) {
    const steps = tokenSteps(state).map((s, i) => `${i + 1}. ${s.text}${s.href ? ` ${s.href}` : ''}`).join('\n');
    throw askHuman(
      `${intro}Claude needs a bot account of its own.\n${steps}\nThen run this in a terminal on the computer where the bot will run, and paste what you copied there, not here: ${selfCommand()} setup tokens`,
      then, 'only whether it worked', notes);
  }
  state.form = await openForm(state);
  throw askHuman(
    `${intro}Claude needs a bot account of its own. Open this page on this computer and follow the steps: ${state.form.url}. Paste the token there, not here, and tell me when the page says it is saved.`,
    then, 'only whether it worked',
    [
      ...notes,
      state.platform === 'mattermost'
        ? 'If the person is not a Mattermost administrator, they can forward this to one: "Could you make a bot account called claude for me, under Integrations > Bot Accounts, with post:channels on, and send me its token privately?"'
        : 'If Slack wants an administrator to approve the app, setup can continue later with the same command.',
      'If the person cannot open the page, run setup again with --terminal.',
    ]);
}

/** Reuse the page that is still open, or start one in a process that outlives this run. */
async function openForm(state: SetupState): Promise<NonNullable<SetupState['form']>> {
  const target = `${state.platform} ${state.url ?? ''} ${state.team ?? ''}`;
  const open = state.form;
  if (open?.target === target) {
    const alive = await fetch(open.url, { signal: AbortSignal.timeout(2_000) }).then((r) => r.ok, () => false);
    if (alive) return open;
  }
  saveState(state); // the page reads from it what to ask for
  const child = spawn(process.execPath, [botEntry(), 'setup', 'form'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const url = await new Promise<string>((done, fail) => {
    const timer = setTimeout(() => fail(new Error('The page for the token did not start. Run setup again with --terminal.')), 15_000);
    child.stdout.once('data', (chunk: Buffer) => { clearTimeout(timer); done(chunk.toString().trim()); });
    child.once('error', fail);
    child.once('exit', () => fail(new Error('The page for the token did not start. Run setup again with --terminal.')));
  });
  child.stdout.destroy();
  child.unref();
  return { target, url };
}

/** A ticket that lies around does not stay valid; ask for a new one after this. */
const TICKET_LIFETIME_MS = 10 * 60_000;

/** Let the Slack CLI make the app. Returns only when the tokens are in. */
async function makeSlackApp(state: SetupState, args: SetupArgs, done: string[]): Promise<void> {
  if (!slackLoginDone()) {
    let problem = '';
    if (args.slackCode && state.slackTicket) {
      if (await finishSlackLogin(state.slackTicket.ticket, args.slackCode.trim())) {
        state.slackTicket = undefined;
      } else {
        state.slackTicket = undefined;
        problem = 'Slack did not accept that code, so here is a new command. ';
      }
    }
    if (!slackLoginDone()) {
      if (!state.slackTicket || Date.now() - Date.parse(state.slackTicket.at) > TICKET_LIFETIME_MS) {
        state.slackTicket = { ...await startSlackLogin(), at: new Date().toISOString() };
      }
      throw askHuman(
        `${problem}Paste this as a message in any Slack channel, in the workspace where you want Claude, and click Confirm: /slackauthticket ${state.slackTicket.ticket} . Slack then shows a code. Which code do you see?`,
        setupCommand('--slack-code', '<code>'), 'the code Slack shows',
        ['Give the person the /slackauthticket command on a line of its own, exactly as it is. Only they see it in Slack.',
          'It lets setup make the Slack app for them. Setup withdraws that permission when it is done.',
          'If this does not work in their workspace, run setup again with --by-link.']);
    }
  }
  done.push('slack_signed_in');
  try {
    state.slackMember = await installSlackApp();
  } catch (err) {
    if (!(err instanceof SlackApprovalPending)) throw err;
    throw askHuman('An administrator of your Slack workspace has to approve the app first. The request has been sent, and Slackbot tells you when it is approved. Tell me then, and I will finish the setup.',
      setupCommand(), 'that the app is approved');
  }
  await endSlackLogin();
}

// ----------------------------------------------------------------------------
// Platforms
// ----------------------------------------------------------------------------

/** Run a step with a token; a token the server refuses leads back to the form. */
async function withToken<T>(state: SetupState, args: SetupArgs, fromConfig: boolean, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    const refused = err instanceof ChatApiError &&
      ['invalid_token', 'invalid_auth', 'token_revoked', 'account_inactive', 'not_a_bot'].includes(err.code);
    if (!refused) throw err;
    if (fromConfig) throw new Error(`The token in ${CONFIG_PATH} no longer works: ${err.message}`, { cause: err });
    clearTokens();
    return await askForTokens(state, args, `${err.message}.`);
  }
}

async function setUpMattermost(state: SetupState, args: SetupArgs, config: Config | null, done: string[]): Promise<MattermostPlatformConfig> {
  const url = state.url as string;
  if (!await isMattermostServer(url)) {
    state.url = undefined;
    throw askHuman(`There is no Mattermost server at ${url}. Paste a link to the channel, copied from your browser.`, setupCommand('--channel', '<link>'), 'a link to the channel');
  }
  done.push('mattermost_found');

  const known = (config?.platforms as ChatPlatform[] | undefined)?.find((p): p is MattermostPlatformConfig => p.type === 'mattermost' && p.url.replace(/\/+$/, '') === url);
  const entered = loadTokens().mattermost;
  const token = known?.token ?? (entered?.url === url ? entered.token : undefined);
  if (!token) return await askForTokens(state, args);

  const bot = await withToken(state, args, !!known, () => getMattermostBot(url, token));
  done.push('token_works');

  const { teams, channels } = await listMattermostChannels(url, token, bot.id);
  const wanted = state.channel;
  // Mattermost puts everyone in the default channels, so being in one says nothing. An invite does.
  const invited = channels.filter((c) => c.addedBy);
  const matches = wanted
    ? channels.filter((c) => c.id === wanted || c.name === wanted.toLowerCase() || c.displayName.toLowerCase() === wanted.toLowerCase())
    : invited;
  const taken = new Set(((config?.platforms ?? []) as ChatPlatform[]).map((p) => p.channelId));
  const candidates = matches.filter((c) => !taken.has(c.id));
  if (matches.length > 0 && candidates.length === 0) throw new Error(`claude-threads already works in ${matches[0].name}. Pick another channel.`);
  if (candidates.length === 0) {
    const joinTeam = teams.length === 0
      ? `First add the bot to your team: open the team menu, choose Invite people, and invite ${bot.username}. Then, in`
      : 'In';
    throw askHuman(`${joinTeam} the channel${wanted ? ` ${wanted}` : ' where you want Claude'}, type: /invite @${bot.username}`, setupCommand(), 'only whether it worked');
  }
  if (candidates.length > 1) {
    throw askHuman(`The bot is in ${candidates.map((c) => c.name).join(', ')}. In which of these should Claude work?`, setupCommand('--channel', '<channel>'), 'one of the channels');
  }
  const [channel] = candidates;
  done.push('bot_in_channel');

  if (!state.user) {
    throw channel.addedBy
      ? askHuman(`The bot is in ${channel.name}, invited by @${channel.addedBy}. Is that you? Then Claude will listen only to @${channel.addedBy}. Otherwise tell me your Mattermost username.`,
        setupCommand('--user', channel.addedBy), 'yes, or their own username', ['If they give another username, put that after --user.'])
      : askHuman('What is your username in Mattermost? Claude will listen only to you.', setupCommand('--user', '<username>'), 'their username');
  }
  const user = await findMattermostUser(url, token, state.user);
  if (!user) {
    const wrong = state.user;
    state.user = undefined;
    throw askHuman(`Mattermost has no person called @${wrong}. What is your username there?`, setupCommand('--user', '<username>'), 'their username');
  }
  done.push('user_known');

  return {
    id: freeId('mattermost', config), type: 'mattermost', displayName: state.team ?? teams[0] ?? 'Mattermost',
    url, token, channelId: channel.id, botName: bot.username, allowedUsers: [user], permissionMode: 'auto',
  };
}

async function setUpSlack(state: SetupState, args: SetupArgs, config: Config | null, done: string[]): Promise<SlackPlatformConfig> {
  const known = (config?.platforms as ChatPlatform[] | undefined)?.find((p): p is SlackPlatformConfig => p.type === 'slack');
  if (args.byLink) state.slackByLink = true;
  const notes: string[] = [];
  if (!known && !loadTokens().slack && !state.slackByLink && !args.terminal && slackCliSupported()) {
    try {
      await makeSlackApp(state, args, done);
    } catch (err) {
      if (!(err instanceof SlackCliError)) throw err;
      await endSlackLogin();
      state.slackByLink = true;
      notes.push(`${err.message}. Setup now uses the page for the tokens instead.`);
    }
  }
  const tokens = known ?? loadTokens().slack;
  if (!tokens) return await askForTokens(state, args, undefined, notes);
  const { botToken, appToken } = tokens;

  const bot = await withToken(state, args, !!known, () => getSlackBot(botToken));
  done.push('token_works');

  const wanted = state.channel as string;
  const channel = await findSlackChannel(botToken, wanted);
  if (!channel) {
    throw askHuman(`Slack does not show me the channel ${wanted}. If it is private, type this in that channel: /invite @${bot.username}. If the name is wrong, paste a link to the channel.`,
      setupCommand(), 'that it is done, or a link', ['With a link, add: --channel <link>']);
  }
  if ((config?.platforms as ChatPlatform[] | undefined)?.some((p) => p.channelId === channel.id)) {
    throw new Error(`claude-threads already works in #${channel.name}. Pick another channel.`);
  }
  if (!channel.is_member) {
    try {
      await joinSlackChannel(botToken, channel.id);
    } catch (err) {
      if (!(err instanceof ChatApiError)) throw err;
      throw askHuman(`In #${channel.name}, type: /invite @${bot.username}`, setupCommand(), 'only whether it worked');
    }
  }
  done.push('bot_in_channel');

  // Whoever approved the sign-in in Slack is known to Slack, so there is nothing to ask.
  if (state.slackMember) {
    state.user = await getSlackUsername(botToken, state.slackMember);
    state.slackMember = undefined;
  }
  if (!state.user) {
    throw askHuman('What is your name in Slack? Claude will listen only to you.', setupCommand('--user', '<name>'), 'their name or username');
  }
  const who = state.user;
  const users = await findSlackUsers(botToken, who);
  // Anyone can call themselves anything in Slack, so a name is confirmed by username.
  if (users.length !== 1 || users[0].toLowerCase() !== who.toLowerCase()) {
    state.user = undefined;
    if (users.length === 0) {
      throw askHuman(`Slack has nobody called ${who}. How is your name written in your Slack profile?`, setupCommand('--user', '<name>'), 'their name or username');
    }
    throw users.length === 1
      ? askHuman(`Is @${users[0]} your username in Slack?`, setupCommand('--user', users[0]), 'yes, or another username')
      : askHuman(`Which of these is your username in Slack: ${users.map((u) => `@${u}`).join(', ')}?`, setupCommand('--user', '<username>'), 'one of these usernames');
  }
  done.push('user_known');

  return {
    id: freeId('slack', config), type: 'slack', displayName: bot.team,
    botToken, appToken, channelId: channel.id, botName: bot.username, allowedUsers: [users[0]], permissionMode: 'auto',
    ...(process.env.CLAUDE_THREADS_SLACK_API_URL ? { apiUrl: process.env.CLAUDE_THREADS_SLACK_API_URL } : {}),
  };
}

function freeId(base: string, config: Config | null): string {
  const taken = new Set((config?.platforms ?? []).map((p) => p.id));
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

const SECRET_KEY = /(token|apiKey|secret|password)$/i;
const REMOVED = 'removed-by-setup';

/** The text of a config file, comments and all, without its tokens and keys. */
export function withoutSecrets(text: string, config: unknown): string {
  const secrets: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) return;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string' && child && SECRET_KEY.test(key)) secrets.push(child);
      else collect(child);
    }
  };
  collect(config);
  // Longest first: one secret can be the start of another.
  for (const secret of secrets.sort((a, b) => b.length - a.length)) text = text.replaceAll(secret, REMOVED);
  // A line someone commented out is not in the parsed config.
  return text.replace(/^(\s*#.*?(?:token|apiKey|secret|password)["']?\s*:\s*)\S+/gim, `$1${REMOVED}`);
}

function writeConfig(state: SetupState, config: Config | null, entry: ChatPlatform): void {
  const dir = state.dir as string;
  if (config) {
    // Rewriting the file loses its comments, so keep the original next to it.
    const copy = `${CONFIG_PATH}.before-setup`;
    writeFileSync(copy, withoutSecrets(readFileSync(CONFIG_PATH, 'utf8'), config), { mode: 0o600 });
    chmodSync(copy, 0o600);
    if (config.workingDir && resolve(expandHomeDir(config.workingDir)) !== dir) entry.workingDir = dir;
    saveConfig({ ...config, workingDir: config.workingDir || dir, platforms: [...(config.platforms ?? []), entry] });
  } else {
    saveConfig({ version: 2, workingDir: dir, chrome: false, worktreeMode: 'prompt', platforms: [entry] });
  }
  state.platformId = entry.id;
  state.configuredAt = new Date().toISOString();
  state.restartFrom = runningBotPid();
  state.asked = undefined;
  clearTokens();
}

// ----------------------------------------------------------------------------
// Running and answering
// ----------------------------------------------------------------------------

async function ensureRunning(state: SetupState, args: SetupArgs, entry: ChatPlatform, done: string[]): Promise<string[]> {
  const kind = serviceManager();
  const notes: string[] = [];
  let pid = runningBotPid();
  const outdated = pid !== undefined && pid === state.restartFrom;

  if (pid && !outdated && !args.takeOver) {
    if (!await waitForBot(undefined, BOT_START_MS)) throw new Stop({ ...botTrouble('The bot runs, but did not say that it is ready.', kind) });
  } else {
    const ours = pid !== undefined && serviceStatus(kind)?.pid === pid;
    if (pid && !ours) {
      if (!args.takeOver) {
        throw askHuman(
          `The bot is already running (process ${pid}), but not as a service. It has to restart to use the new channel. Shall I stop it and start it again${kind ? ', from now on as a service that starts with this computer' : ' in the background'}? Open conversations continue afterwards.`,
          setupCommand('--take-over'), 'yes or no',
          ['If they say no, they restart the bot themselves. Then run setup again without --take-over.']);
      }
      process.kill(pid, 'SIGTERM');
      if (!await waitForExit(pid, BOT_STOP_MS)) throw new Error(`The running bot (process ${pid}) did not stop. Stop it by hand and run setup again.`);
      pid = undefined;
    }
    if (kind) notes.push(...installService(kind));
    else startDetached();
    if (!await waitForBot(pid, BOT_START_MS + (pid ? BOT_STOP_MS : 0))) {
      throw new Stop({ ...botTrouble('The bot did not start.', kind) });
    }
    state.restartFrom = undefined;
  }
  if (!readBotStatus()?.connected.includes(entry.id)) {
    throw new Stop({ ...botTrouble(`The bot runs, but is not connected to ${entry.id}.`, kind) });
  }
  done.push('bot_running');
  if (!kind) notes.push(`This computer has no service manager setup can use, so the bot does not come back by itself after a reboot. Start it then with: ${selfCommand()} --headless`);
  return notes;
}

function botTrouble(message: string, kind: ReturnType<typeof serviceManager>): Omit<SetupReport, 'done' | 'how'> {
  return {
    status: 'failed',
    message: `${message} Its last lines:\n${lastLogLines(kind)}`,
    next: { run: `${selfCommand()} doctor --json`, then: setupCommand() },
  };
}

async function waitForAnswer(state: SetupState, entry: ChatPlatform, workingDir: string | undefined, notes: string[], done: string[]): Promise<never> {
  const answered = () => {
    const last = readBotStatus()?.lastAnswer[entry.id];
    return last !== undefined && (!state.configuredAt || last > state.configuredAt);
  };
  const users = entry.allowedUsers ?? [];
  const mention = `@${entry.botName} hello`;
  const until = Date.now() + (state.asked ? ANSWER_WAIT_MS : 0);
  while (!answered() && Date.now() < until) await new Promise((r) => setTimeout(r, 500));

  if (!answered()) {
    const again = state.asked;
    state.asked = true;
    const only = users.length > 0 ? ` It has to come from ${users.map((u) => `@${u}`).join(' or ')}.` : '';
    throw askHuman(
      again
        ? `I have not seen Claude answer yet. Is there a reply in the thread under your message? In the channel, say: ${mention}.${only}`
        : `Almost done. In the channel, say: ${mention}`,
      setupCommand(), 'that they did it, or what they see',
      [...notes, ...(again ? [`To find out what is wrong, run: ${selfCommand()} doctor --json`] : [])]);
  }
  done.push('claude_answered');
  throw new Stop({
    status: 'ready',
    message: [
      `Claude answers as @${entry.botName} and works in ${entry.workingDir ?? workingDir}.`,
      users.length > 0
        ? `It listens only to ${users.map((u) => `@${u}`).join(', ')}. To let a colleague join a thread, type there: !invite @colleague.`
        : 'It listens to everyone in the channel.',
    ].join(' '),
    ...(notes.length ? { notes } : {}),
  });
}
