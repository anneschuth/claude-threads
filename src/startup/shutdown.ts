/** Stops the bot without losing what the sessions were doing. */

import { dim } from '../utils/colors.js';
import type { Bot } from './bot.js';

export interface Shutdown {
  /** Stop everything. Resolves when the process can exit. */
  shutdown(signal: string): Promise<void>;
  /** Stop everything for a restart after an update. */
  prepareForRestart(): Promise<void>;
}

export function createShutdown(bot: Bot): Shutdown {
  const { ui, session } = bot;

  // Shared by both ways of stopping.
  let isShuttingDown = false;
  // A second signal or Ctrl+C stops waiting for open turns.
  const drainAbort = new AbortController();
  // Set while an update restart is stopping the sessions, so that a signal
  // arriving in the meantime waits for that instead of exiting halfway.
  let restartStop: Promise<void> | null = null;

  // The in-flight shutdown, so a second caller AWAITS it rather than getting
  // an already-resolved promise and exiting mid-teardown. The old early
  // `return` made `shutdown().finally(() => process.exit())` fire immediately
  // on the second call — before persistence, before sessions were notified.
  // Two platforms exhausting at once, or SIGINT then SIGTERM, both hit it
  // (Codex review).
  let shutdownInFlight: Promise<void> | null = null;

  async function shutdown(signal: string): Promise<void> {
    if (shutdownInFlight || restartStop) {
      // A platform giving up is no reason to cut turns on the others short.
      if (!signal.startsWith('reconnect-exhausted')) drainAbort.abort();
    }
    if (shutdownInFlight) return shutdownInFlight;
    shutdownInFlight = runShutdown();
    return shutdownInFlight;
  }

  async function runShutdown(): Promise<void> {
    // Guard against multiple shutdown calls (SIGINT + SIGTERM)
    if (isShuttingDown) {
      await restartStop;
      return;
    }
    isShuttingDown = true;
    // Set the shutdown flag before ANY await: a service manager that signals
    // the whole process group (systemd KillMode=control-group) kills the
    // agent children at the same instant, and their exit events must not be
    // mistaken for resume failures while we are still yielding to React.
    session.setShuttingDown();

    // Update status bar to show shutdown in progress
    ui.setShuttingDown();

    // Give React a moment to render the shutdown state
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Update sticky messages to show shutdown state
    await session.updateAllStickyMessages();

    await session.drainOpenTurns(drainAbort.signal);

    // Post shutdown message to active sessions (updates existing timeout posts or creates new ones)
    const activeCount = session.registry.size;
    if (activeCount > 0) {
      ui.addLog({ level: 'info', component: '📤', message: `Notifying ${activeCount} active session(s)...` });
      await session.postShutdownMessages();
    }

    await session.killAllSessions();

    // Stop auto-update manager
    bot.autoUpdate?.stop();

    // Disconnect all platforms
    for (const client of bot.platforms.values()) {
      client.disconnect();
    }

    // Clear screen and restore cursor for clean exit (only in interactive mode)
    if (!bot.isHeadless) {
      process.stdout.write('\x1b[2J\x1b[H');  // Clear screen, cursor to home
      process.stdout.write('\x1b[?25h');       // Restore cursor visibility
      process.stdout.write(`\nThanks for using claude-threads! ${dim('♥ Support the project: https://github.com/sponsors/axolotl-systems')}\n\n`);
    }
    // Don't call process.exit() here - let the signal handler do it after we resolve
  }

  async function prepareForRestart(): Promise<void> {
    // Reuse shutdown logic to persist sessions before update restart
    if (isShuttingDown) return;
    isShuttingDown = true;

    ui.setShuttingDown();
    session.setShuttingDown();
    restartStop = (async () => {
      await session.updateAllStickyMessages();
      await session.drainOpenTurns(drainAbort.signal);
      await session.killAllSessions();
    })();
    await restartStop;
    bot.autoUpdate?.stop();

    // Await disconnects so the new bot process can re-establish
    // websockets without racing the old process. Self-respawn (added
    // for !update on TTY-without-supervisor) tightens this timing
    // because the new child starts within tens of milliseconds of
    // the old process exiting.
    await Promise.all(
      Array.from(bot.platforms.values()).map((client) =>
        client.disconnect().catch((err) => {
          ui.addLog({ level: 'warn', component: 'shutdown', message: `disconnect failed: ${err}` });
        })
      )
    );

    // Clear screen and restore cursor before daemon restarts us (only in interactive mode)
    if (!bot.isHeadless) {
      process.stdout.write('\x1b[2J\x1b[H');  // Clear screen, cursor to home
      process.stdout.write('\x1b[?25h');       // Restore cursor visibility
    }
  }

  return { shutdown, prepareForRestart };
}

/** Let Ctrl+C, signals and a platform that gave up on its connection stop the bot. */
export function installShutdownHandlers(bot: Bot, { shutdown }: Shutdown): void {
  // The decision to end the process belongs here, not in the platform class:
  // the graceful path persists state, notifies active sessions and restores
  // the terminal first. `shutdown()` guards against re-entry, so two platforms
  // exhausting at once still runs it once.
  bot.onReconnectExhausted = (platformId: string) => {
    const reason = `Platform "${platformId}" could not reconnect. Exiting so the supervisor can restart with a fresh socket (reconnectPolicy: exit).`;
    bot.ui.addLog({ level: 'error', component: '🔌', message: reason });
    // Straight to stderr as well: the Ink UI renders asynchronously, so an
    // interactive user would otherwise watch the screen clear with no reason.
    console.error(`\n${reason}\n`);
    shutdown(`reconnect-exhausted:${platformId}`).finally(() => process.exit(1));
  };

  // Remove any existing signal handlers (e.g., from 'when-exit' package)
  // and register our own to ensure graceful shutdown
  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');

  process.on('SIGINT', () => {
    shutdown('SIGINT').finally(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM').finally(() => process.exit(0));
  });
}
