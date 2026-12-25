/** Runs the bot under the wrapper that restarts it after an update or a crash. */

import { spawn } from 'child_process';
import type { OptionValues } from 'commander';
import { existsSync } from 'fs';
import { dirname, resolve } from 'path';
import { configExists, loadConfigWithMigration } from '../config/index.js';
import { findWindowsGitBash } from '../utils/spawn.js';

/** Priority: --no-auto-restart, then --auto-restart, then `autoUpdate.enabled`. */
export function shouldUseDaemon(opts: OptionValues, isHeadless: boolean): boolean {
  // Explicit CLI flags take precedence
  // opts.autoRestart is: true (--auto-restart), false (--no-auto-restart), or undefined (neither)
  if (opts.autoRestart === false) return false;
  if (opts.autoRestart === true) return true;

  // The daemon wrapper runs the child with piped stdio (bash `&`), so the
  // Ink TUI can't render. When the user has an interactive terminal and
  // hasn't explicitly asked for --headless, skip the daemon so they keep
  // the UI. They can opt in with --auto-restart or run --headless.
  if (!isHeadless && process.stdout.isTTY) return false;

  // Check config for autoUpdate.enabled (if config exists)
  // Default is enabled=true, so only disable if explicitly set to false
  if (configExists()) {
    try {
      const config = loadConfigWithMigration();
      if (!config) return false;
      return config.autoUpdate?.enabled !== false;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Hand over to the daemon wrapper. `entryPath` is the file that is running now,
 * so that the wrapper runs this version and not a global one. Returns false when
 * the wrapper cannot run here; `onUnavailable` is called when that only shows
 * after the attempt.
 */
export function startDaemon(entryPath: string, onUnavailable: () => void): boolean {
  const daemonPath = resolve(dirname(entryPath), '..', 'bin', 'claude-threads-daemon');

  // Without --no-auto-restart the wrapped bot would start a wrapper again.
  const args = process.argv.slice(2)
    .filter(arg => arg !== '--auto-restart' && arg !== '--no-auto-restart');
  const daemonArgs = ['--restart-on-error', ...args, '--no-auto-restart'];

  console.log('🔄 Starting with auto-restart enabled...');
  console.log('');

  let command = daemonPath;
  let commandArgs = daemonArgs;
  // On Windows, the daemon is a bash script that can't be spawned directly.
  // It needs Git for Windows' bash: the WSL launcher runs it inside Linux,
  // where these Windows paths don't exist (#600). Without one, skip the daemon.
  if (process.platform === 'win32') {
    const bashPath = findWindowsGitBash(process.env, existsSync);
    if (!bashPath) {
      console.error('Auto-restart requires Git for Windows (bash.exe). Starting without auto-restart...');
      console.error('');
      return false;
    }
    command = bashPath;
    commandArgs = [daemonPath, ...daemonArgs];
  }

  const child = spawn(command, commandArgs, {
    stdio: 'inherit',
    env: {
      ...process.env,
      CLAUDE_THREADS_BIN: entryPath,
      // Clear CLAUDE_THREADS_INTERACTIVE so the daemon subprocess detects
      // its own TTY state. The daemon runs with piped stdio (no TTY), so
      // forwarding the parent's TTY state would cause InkProvider to crash.
      CLAUDE_THREADS_INTERACTIVE: '',
    },
  });

  child.on('error', (err) => {
    console.error(`Failed to start daemon: ${err.message}`);
    if (process.platform !== 'win32') process.exit(1);
    console.error('Auto-restart requires bash (Git for Windows or WSL). Starting without auto-restart...');
    console.error('');
    onUnavailable();
  });

  child.on('exit', (code) => {
    process.exit(code ?? 0);
  });

  return true;
}
