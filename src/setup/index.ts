/**
 * The subcommands that get a bot running and keep it running:
 * `claude-threads setup | doctor | service`.
 */
import { parseArgs } from 'util';
import { runChecks } from './doctor.js';
import { installService, serviceManager, serviceStatus, startDetached, runningBotPid, uninstallService, waitForBot, lastLogLines } from './service.js';
import { runSetup } from './setup.js';
import { printSlackManifest, receiveSlackTokens } from './slack-cli.js';
import { loadState } from './state.js';
import { promptForTokens, serveTokenForm } from './token-form.js';

export { recordConnected } from './bot-status.js';

const COMMANDS = ['setup', 'doctor', 'service'];

export const SETUP_HELP = `
Commands:
  setup            Set up claude-threads step by step in this terminal
  setup --json     The same for an agent: does what it can, then reports one next step
                   (--channel, --platform, --url, --user, --dir, --add, --terminal, --take-over,
                   --slack-code, --by-link)
  setup tokens     Enter the bot's tokens in this terminal, hidden
  doctor [--json]  Check every link between your message and Claude's answer
  service install | uninstall | status
                   Start the bot with this computer (macOS and Linux)
`;

export function isSetupCommand(argv: string[]): boolean {
  return COMMANDS.includes(argv[0]);
}

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

/**
 * Run a subcommand. Returns the exit code, or 'wizard' when the person typed
 * `claude-threads setup` in a terminal and wants the interactive setup.
 */
export async function runSetupCommand(argv: string[], isTTY: boolean): Promise<number | 'wizard'> {
  const [command, ...rest] = argv;
  try {
    if (command === 'doctor') return await doctor(rest);
    if (command === 'service') return await service(rest);
    return await setup(rest, isTTY);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (rest.includes('--json')) print({ status: 'failed', message });
    else console.error(`  ❌ ${message}`);
    return 1;
  }
}

async function setup(argv: string[], isTTY: boolean): Promise<number | 'wizard'> {
  if (argv[0] === 'tokens') return promptForTokens();
  if (argv[0] === 'form') {
    await serveTokenForm(loadState(), (url) => console.log(url));
    return 0;
  }
  if (argv[0] === 'slack-hook') return receiveSlackTokens(process.env);
  if (argv[0] === 'slack-manifest') return printSlackManifest();
  const { values } = parseArgs({
    args: argv,
    options: {
      json: { type: 'boolean' },
      platform: { type: 'string' },
      url: { type: 'string' },
      channel: { type: 'string' },
      user: { type: 'string' },
      dir: { type: 'string' },
      add: { type: 'boolean' },
      terminal: { type: 'boolean' },
      'take-over': { type: 'boolean' },
      'slack-code': { type: 'string' },
      'by-link': { type: 'boolean' },
    },
  });
  if (!values.json && isTTY) return 'wizard';
  const report = await runSetup({ ...values, takeOver: values['take-over'], slackCode: values['slack-code'], byLink: values['by-link'] });
  print(report);
  return report.status === 'failed' || report.status === 'blocked' ? 1 : 0;
}

async function doctor(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { json: { type: 'boolean' } } });
  const checks = await runChecks();
  const ok = checks.every((c) => c.ok);
  if (values.json) {
    print({ ok, checks });
  } else {
    for (const c of checks) {
      console.log(`  ${c.ok ? (c.warning ? '⚠️ ' : '✓') : '❌'} ${c.detail}`);
      if (c.fix && (!c.ok || c.warning)) console.log(`     ${c.fix}`);
    }
  }
  return ok ? 0 : 1;
}

async function service(argv: string[]): Promise<number> {
  const [action] = argv;
  const kind = serviceManager();
  if (action === 'status') {
    const status = serviceStatus(kind);
    console.log(!status?.installed
      ? 'No service installed.'
      : status.pid ? `Installed and running (pid ${status.pid}).` : 'Installed, not running.');
    return status?.pid ? 0 : 1;
  }
  if (action === 'uninstall') {
    if (!kind) throw new Error('There is no service manager here that claude-threads can use.');
    uninstallService(kind);
    console.log('The service is stopped and removed. Your configuration is still there.');
    return 0;
  }
  if (action !== 'install') {
    console.error('Usage: claude-threads service install | uninstall | status');
    return 1;
  }

  const before = runningBotPid();
  if (before && serviceStatus(kind)?.pid !== before) {
    throw new Error(`The bot is already running (process ${before}), not as this service. Stop it first.`);
  }
  if (!kind) {
    startDetached();
    console.log('There is no service manager here that claude-threads can use, so the bot runs in the background until this computer restarts.');
  } else {
    for (const note of installService(kind)) console.log(note);
  }
  if (!await waitForBot(before, 60_000)) {
    throw new Error(`The bot did not start. Its last lines:\n${lastLogLines(kind)}`);
  }
  console.log(kind ? 'The bot is running and starts with this computer.' : 'The bot is running.');
  return 0;
}
