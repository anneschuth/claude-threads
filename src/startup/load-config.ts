/** Reads the config for this run: onboarding when there is none, then command-line overrides and validation. */

import {
  configExists,
  loadConfigWithMigration,
  presentationOverridesAgainstPreset,
  resolvePlatformMcpPosture,
  type CliArgs,
  type Config,
  type MattermostPlatformConfig,
  type SlackPlatformConfig,
} from '../config/index.js';
import { configFromCliArgs, resolveAllowedUsers, resolveBotWorkingDir } from '../config/startup.js';
import { runOnboarding } from '../onboarding.js';
import { red } from '../utils/colors.js';
import { isDirectory } from '../utils/is-directory.js';

export interface StartupConfig {
  config: Config;
  workingDir: string;
  /** Already printed; the UI repeats them once it owns the screen. */
  warnings: string[];
}

/** Exits with a message when the config cannot be used. */
export async function loadStartupConfig(cliArgs: CliArgs, setup: boolean): Promise<StartupConfig> {
  // Check if we need onboarding
  if (setup) {
    await runOnboarding(true); // reconfigure mode
  } else if (!configExists() && !(cliArgs.url && cliArgs.token && cliArgs.channel)) {
    await runOnboarding(false); // first-time mode
  }

  const cwd = process.cwd();
  let config = loadConfigWithMigration();
  const warnings: string[] = [];

  if (config) {
    if (cliArgs.url || cliArgs.token || cliArgs.channel || cliArgs.botName || cliArgs.allowedUsers) {
      warnings.push(
        '  ⚠️  --url, --token, --channel, --bot-name and --allowed-users only apply without a config file. Using config.yaml.',
      );
    }
  } else {
    try {
      config = configFromCliArgs(cliArgs, cwd);
    } catch (err) {
      console.error(red(`  ❌ ${err instanceof Error ? err.message : String(err)}`));
      process.exit(1);
    }
  }

  const { workingDir, warning: workingDirWarning } = resolveBotWorkingDir(config.workingDir, cwd, isDirectory);
  if (workingDirWarning) warnings.push(`  ⚠️  ${workingDirWarning}`);

  // Validate we have at least one platform configured
  if (!config.platforms || config.platforms.length === 0) {
    throw new Error('No platforms configured. Run with --setup to configure.');
  }

  // CLI args can override global settings
  if (cliArgs.chrome !== undefined) {
    config.chrome = cliArgs.chrome;
  }
  if (cliArgs.worktreeMode !== undefined) {
    config.worktreeMode = cliArgs.worktreeMode;
  }
  if (cliArgs.keepAlive !== undefined) {
    config.keepAlive = cliArgs.keepAlive;
  }
  // A `mode:` preset that an explicit field countermands is legal and resolves
  // exactly as written, but it is worth saying out loud: the onboarding wizard
  // writes `sessionHeader` / `stickyMessage` whenever the answer differed from
  // the default, so adding `mode: assistant` to a wizard-made config can move
  // only `lifecycle` while looking like it moved everything. Collected BEFORE
  // the CLI flags below write those same fields: `--session-header` is a
  // deliberate per-run override and warning about it would be noise.
  const presetOverrideWarnings = config.platforms.flatMap((platformConfig) => {
    const overridden = presentationOverridesAgainstPreset(platformConfig);
    if (overridden.length === 0) return [];
    const one = overridden.length === 1;
    return [
      `  ⚠️  platforms[${platformConfig.id}]: mode: ${String(platformConfig.mode)} is overridden for ` +
      `${overridden.join(', ')} by ${one ? 'an explicit field' : 'explicit fields'}. ` +
      `Remove ${one ? 'it' : 'them'} to let the preset apply.`,
    ];
  });

  // Apply overhead-visibility overrides to every platform. These flags are
  // global-scoped (one value, applied everywhere) — the per-platform YAML
  // is the right place when you want different values per platform.
  if (cliArgs.sessionHeader !== undefined) {
    for (const p of config.platforms) {
      p.sessionHeader = cliArgs.sessionHeader;
    }
  }
  if (cliArgs.stickyMessage !== undefined) {
    for (const p of config.platforms) {
      p.stickyMessage = cliArgs.stickyMessage;
    }
  }

  // MCP posture per platform (#560), resolved here, before the UI owns the
  // screen and before any client exists: the top-level `mcpServers` merged
  // with the platform's own, and the two booleans. A malformed server entry
  // is a plain startup error with the field path, like a bad
  // --permission-mode, not a throw from inside the platform loop. Derived DM
  // instances spread these entries, so they inherit the validated values.
  try {
    for (const p of config.platforms) {
      const entry = p as MattermostPlatformConfig | SlackPlatformConfig;
      entry.allowedUsers = resolveAllowedUsers(entry.allowedUsers, `platforms[${p.id}].allowedUsers`);
    }
    warnings.push(...resolvePlatformMcpPosture(config.platforms, config.mcpServers).warnings);
  } catch (err) {
    console.error(red(`  ❌ ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  }
  warnings.push(...presetOverrideWarnings);
  for (const w of warnings) console.warn(w);

  return { config, workingDir, warnings };
}
