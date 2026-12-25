/** The command line: which options there are, and whether their values are valid. */

import { program, type OptionValues } from 'commander';
import {
  isOverheadVisibility,
  OVERHEAD_VISIBILITY_VALUES,
  type CliArgs,
  type OverheadVisibility,
  type PermissionMode,
} from '../config/index.js';
import { isSetupCommand, runSetupCommand, SETUP_HELP } from '../setup/index.js';
import { red } from '../utils/colors.js';
import { VERSION } from '../version.js';

/**
 * `setup`, `doctor` and `service` do their work and exit. Only the wizard goes
 * on to start the bot. Returns the arguments to start it with.
 */
export async function runSubcommand(): Promise<string[]> {
  const argv = process.argv.slice(2);
  if (!isSetupCommand(argv)) return argv;
  const code = await runSetupCommand(argv, !!process.stdin.isTTY && !!process.stdout.isTTY);
  if (code !== 'wizard') process.exit(code);
  return ['--setup'];
}

export function parseCommandLine(argv: string[]): { opts: OptionValues; isHeadless: boolean } {
  program
    .name('claude-threads')
    .version(VERSION)
    .description('Work on code with Claude, together, in your team chat (Slack or Mattermost)')
    .option('--url <url>', 'Mattermost server URL (only without a config file)')
    .option('--token <token>', 'Mattermost bot token (only without a config file)')
    .option('--channel <id>', 'Mattermost channel ID (only without a config file)')
    .option('--bot-name <name>', 'Bot mention name (default: claude-code)')
    .option('--allowed-users <users>', 'Comma-separated allowed usernames')
    .option('--permission-mode <mode>', 'Permission mode: default | auto | bypass (default: from config)')
    .option('--skip-permissions', '[deprecated] Alias for --permission-mode bypass')
    .option('--no-skip-permissions', '[deprecated] Alias for --permission-mode default')
    .option('--chrome', 'Enable Claude in Chrome integration')
    .option('--no-chrome', 'Disable Claude in Chrome integration')
    .option('--worktree-mode <mode>', 'Git worktree mode: off, prompt, require (default: prompt)')
    .option('--session-header <mode>', 'Per-thread session header: full | minimal | hidden. Overrides per-platform config.')
    .option('--sticky-message <mode>', 'Channel sticky message: full | minimal | hidden. Overrides per-platform config.')
    .option('--keep-alive', 'Enable system sleep prevention (default: enabled)')
    .option('--no-keep-alive', 'Disable system sleep prevention')
    .option('--setup', 'Run interactive setup wizard (reconfigure existing settings)')
    .option('--debug', 'Enable debug logging')
    .option('--skip-version-check', 'Skip Claude CLI version compatibility check')
    .option('--auto-restart', 'Enable auto-restart on updates (default when autoUpdate enabled)')
    .option('--no-auto-restart', 'Disable auto-restart on updates')
    .option('--headless', 'Run without interactive UI (logs to stdout)')
    .addHelpText('after', SETUP_HELP)
    .parse(argv, { from: 'user' });

  const opts = program.opts();

  // Headless: the explicit flag, or no TTY. The daemon wrapper sets
  // CLAUDE_THREADS_INTERACTIVE to override that detection, since background jobs
  // (&) lose their TTY even when the parent terminal is interactive.
  const forcedInteractive = !!process.env.CLAUDE_THREADS_INTERACTIVE;
  const isHeadless = opts.headless || (!forcedInteractive && (!process.stdout.isTTY || !process.stdin.isTTY));
  return { opts, isHeadless: !!isHeadless };
}

/** The options that override the config. Exits when one has an invalid value. */
export function readCliArgs(opts: OptionValues): CliArgs {
  // Commander passes values through verbatim.
  if (
    opts.permissionMode !== undefined &&
    !['default', 'auto', 'bypass'].includes(opts.permissionMode)
  ) {
    console.error(red(`  ❌ Invalid --permission-mode: "${opts.permissionMode}". Must be one of: default, auto, bypass.`));
    process.exit(1);
  }
  if (opts.sessionHeader !== undefined && !isOverheadVisibility(opts.sessionHeader)) {
    console.error(red(`  ❌ Invalid --session-header: "${opts.sessionHeader}". Must be one of: ${OVERHEAD_VISIBILITY_VALUES.join(', ')}.`));
    process.exit(1);
  }
  if (opts.stickyMessage !== undefined && !isOverheadVisibility(opts.stickyMessage)) {
    console.error(red(`  ❌ Invalid --sticky-message: "${opts.stickyMessage}". Must be one of: ${OVERHEAD_VISIBILITY_VALUES.join(', ')}.`));
    process.exit(1);
  }

  return {
    url: opts.url,
    token: opts.token,
    channel: opts.channel,
    botName: opts.botName,
    allowedUsers: opts.allowedUsers,
    skipPermissions: opts.skipPermissions,
    permissionMode: opts.permissionMode as PermissionMode | undefined,
    chrome: opts.chrome,
    worktreeMode: opts.worktreeMode,
    keepAlive: opts.keepAlive,
    sessionHeader: opts.sessionHeader as OverheadVisibility | undefined,
    stickyMessage: opts.stickyMessage as OverheadVisibility | undefined,
  };
}
