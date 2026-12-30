#!/usr/bin/env node

import { fileURLToPath } from 'url';
import { AutoUpdateManager } from './auto-update/index.js';
import { resolveBugReportRepo, resolveBugReportsEnabled, type CliArgs, type Config } from './config/index.js';
import { configureBugReports } from './operations/post-helpers/index.js';
import { SessionStore } from './persistence/session-store.js';
import { planSlackEventSources } from './platform/slack/event-source-plan.js';
import { SessionManager } from './session/index.js';
import { recordConnected } from './setup/index.js';
import { showUpdatesInUi } from './startup/auto-update-ui.js';
import { isPlatformEnabled, type Bot, type StartingBot } from './startup/bot.js';
import { checkClaudeCli, lockInstance, warnAboutEnvScrub } from './startup/checks.js';
import { parseCommandLine, readCliArgs, runSubcommand } from './startup/cli-options.js';
import { shouldUseDaemon, startDaemon } from './startup/daemon.js';
import { loadStartupConfig } from './startup/load-config.js';
import { connectPlatforms, createPlatforms, lookUpUsers, setUpDmDiscovery } from './startup/platforms.js';
import { resolveRuntimeDefaults, type RuntimeDefaults } from './startup/runtime-settings.js';
import { createShutdown, installShutdownHandlers } from './startup/shutdown.js';
import { createToggleCallbacks } from './startup/toggles.js';
import { createTranscriber } from './transcription/index.js';
import { startUI, type UIProvider } from './ui/index.js';
import { checkForUpdates } from './update-notifier.js';
import { keepAlive } from './utils/keep-alive.js';
import { setLogHandler } from './utils/logger.js';
import { startReactMeasureCleanup } from './utils/perf-cleanup.js';
import { VERSION } from './version.js';

const { opts, isHeadless } = parseCommandLine(await runSubcommand());

async function main() {
  // Clear screen for a clean start (only in interactive mode)
  if (!isHeadless) {
    process.stdout.write('\x1b[2J\x1b[H');
  }

  if (shouldUseDaemon(opts, isHeadless)) {
    const runWithoutDaemon = () => { startBot().catch(exitOnStartupError); };
    if (startDaemon(fileURLToPath(import.meta.url), runWithoutDaemon)) return;
  }
  await startBot();
}

/** Start the bot in this process. */
async function startBot() {
  // Check for updates (non-blocking, shows notification if available)
  checkForUpdates();

  if (opts.debug) {
    process.env.DEBUG = '1';
  }

  const cliArgs: CliArgs = readCliArgs(opts);
  const { config, workingDir, warnings } = await loadStartupConfig(cliArgs, opts.setup === true);
  const claude = checkClaudeCli(opts.skipVersionCheck === true);
  lockInstance();
  warnAboutEnvScrub(config);

  // React 19 buffers a PerformanceMeasure per re-render on Node.js 25+, which
  // leaks until OOM. Nothing reads these entries, so drop them on a timer.
  // See src/utils/perf-cleanup.ts for the full rationale and safety notes.
  startReactMeasureCleanup();

  const defaults = resolveRuntimeDefaults(config, cliArgs);

  const sessionStore = new SessionStore();
  const platformEnabled = sessionStore.getPlatformEnabledState();
  const starting: StartingBot = {
    config,
    isHeadless,
    sessionStore,
    platforms: new Map(),
    identities: new Map(),
    platformEnabled,
    // Slack entries on one app token share one Socket Mode connection: Slack
    // round-robins envelopes across an app's connections, so a socket per entry
    // loses events in every channel (#502).
    eventSourcePlan: planSlackEventSources(
      config.platforms as ReadonlyArray<{ id: string; type: string; appToken?: string }>,
      (id) => isPlatformEnabled({ platformEnabled }, id),
    ),
  };

  // Set after all components are initialized
  let triggerShutdown = () => {};
  const ui: UIProvider = await startUI({
    config: {
      version: VERSION,
      workingDir,
      claudeVersion: claude.version || 'unknown',
      claudeStatus: claude.status,
      ...defaults,
    },
    headless: isHeadless,
    onQuit: () => triggerShutdown(),
    toggleCallbacks: createToggleCallbacks(starting),
  });
  starting.ui = ui;

  // Warnings printed before Ink took the screen are easy to miss.
  for (const message of warnings) {
    ui.addLog({ level: 'warn', component: 'config', message });
  }

  // Route all logger output through the UI
  setLogHandler((level, component, message, sessionId) => {
    ui.addLog({ level, component, message, sessionId });
  });

  // Now that log handler is set, enable keep-alive (will route logs through UI)
  keepAlive.setEnabled(defaults.keepAliveEnabled);

  const session = createSessionManager(config, workingDir, defaults, ui);
  starting.session = session;
  const bot = starting as Bot;

  // Wire up session events to UI (shared across all platforms)
  session.on('session:add', (info) => {
    ui.addSession(info);
  });
  session.on('session:update', (sessionId, updates) => {
    ui.updateSession(sessionId, updates);
  });
  session.on('session:remove', (sessionId) => {
    ui.removeSession(sessionId);
    bot.dmRuntime?.onSessionRemove(sessionId);
  });

  createPlatforms(bot);
  setUpDmDiscovery(bot);
  // Without a terminal nobody can retry from the UI, and a bot that hears
  // nothing looks just like a healthy one. Exit before any session state is
  // touched, so a supervisor retries and a script sees the failure.
  const { connected, allFailed } = await connectPlatforms(bot);
  void lookUpUsers(bot, connected);
  if (allFailed && isHeadless) process.exit(1);

  // Resume any persisted sessions from before restart
  await session.initialize();

  const stop = createShutdown(bot);
  const autoUpdate = new AutoUpdateManager(config.autoUpdate, {
    getSessionActivity: () => session.getActivityInfo(),
    getActiveSessionIds: () => session.registry.getAll().map((s) => s.sessionId),
    broadcastUpdate: (msg) => session.broadcastToAll(msg),
    postAskMessage: (ids, ver) => session.postUpdateAskMessage(ids, ver),
    refreshUI: () => session.updateAllStickyMessages(),
    prepareForRestart: stop.prepareForRestart,
  });
  bot.autoUpdate = autoUpdate;
  session.setAutoUpdateManager(autoUpdate); // for !update
  showUpdatesInUi(autoUpdate, ui);
  autoUpdate.start();

  ui.setReady();
  recordConnected(connected);

  // One free /usage probe per account: does it have claude.ai connectors
  // that sessions will not get (#560)? Logs and a sticky chip if so.
  void session.noticeClaudeAiConnectors();

  triggerShutdown = () => {
    stop.shutdown('Ctrl+C').finally(() => process.exit(0));
  };
  installShutdownHandlers(bot, stop);
}

function createSessionManager(
  config: Config,
  workingDir: string,
  defaults: RuntimeDefaults,
  ui: UIProvider,
): SessionManager {
  const threadLogsEnabled = config.threadLogs?.enabled ?? true;
  const threadLogsRetentionDays = config.threadLogs?.retentionDays ?? 30;
  const bugReportsEnabled = resolveBugReportsEnabled(config.bugReports);
  configureBugReports(bugReportsEnabled);
  const session = new SessionManager(
    workingDir,
    defaults.permissionMode,
    defaults.chromeEnabled,
    config.worktreeMode,
    undefined,  // sessionsPath - use default
    threadLogsEnabled,
    threadLogsRetentionDays,
    config.limits,  // Resource limits (optional, has sensible defaults)
    config.claudeAccounts,  // Claude account pool (undefined = single-account mode)
    config.respondOnlyWhenMentioned,  // Quiet-mode default for new sessions (#402)
    config.userAttribution,  // Per-message [@username]: attribution (default on; only applied once a thread has >1 participant)
    bugReportsEnabled,  // `!bug` files publicly; false removes the whole path
    config.usage,  // !usage output options (emails off unless turned on)
    resolveBugReportRepo(config.bugReports)  // Where `!bug` files its issue
  );

  // Set sticky message customization from config
  if (config.stickyMessage) {
    session.setStickyMessageCustomization(config.stickyMessage.description, config.stickyMessage.footer);
  }

  // Speech-to-text for inbound audio attachments. createTranscriber throws on
  // a bad block, so a misconfigured provider fails the boot, not the first
  // voice note. See docs/CONFIGURATION.md.
  if (config.transcription) {
    session.setTranscriber(createTranscriber(config.transcription));
    ui.addLog({ level: 'info', component: 'transcription', message: `🎙️ Audio attachments are transcribed via ${config.transcription.provider}` });
  }
  return session;
}

function exitOnStartupError(err: unknown): never {
  console.error(err);
  process.exit(1);
}

main().catch(exitOnStartupError);
