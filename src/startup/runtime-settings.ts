/** The settings that can be changed from the terminal while the bot runs. */

import { clearRuntimeSettings, loadUpdateState } from '../auto-update/installer.js';
import {
  resolvePermissionMode,
  type CliArgs,
  type Config,
  type MattermostPlatformConfig,
  type PermissionMode,
  type SlackPlatformConfig,
} from '../config/index.js';

export interface RuntimeDefaults {
  /** The first platform's mode: what the terminal UI shows until somebody toggles it. */
  permissionMode: PermissionMode;
  chromeEnabled: boolean;
  keepAliveEnabled: boolean;
}

/**
 * What new sessions start with. After an update restart these are the settings
 * as they were toggled before it; otherwise they come from the config.
 */
export function resolveRuntimeDefaults(config: Config, cliArgs: CliArgs): RuntimeDefaults {
  const updateState = loadUpdateState();
  const restored = updateState.justUpdated ? updateState.runtimeSettings : undefined;
  if (restored) {
    // Clear settings after reading so next manual start uses config defaults
    clearRuntimeSettings();
    if (restored.debugEnabled) process.env.DEBUG = '1';
  }

  // A mode toggled in the terminal UI or given on the command line is for every
  // platform; otherwise each platform keeps the mode of its own config entry.
  // `skipPermissions` is what older versions saved.
  const forced = restored?.permissionMode ?? modeFromSkipFlag(restored?.skipPermissions)
    ?? cliArgs.permissionMode ?? modeFromSkipFlag(cliArgs.skipPermissions);
  if (forced) {
    for (const platform of config.platforms as Array<MattermostPlatformConfig | SlackPlatformConfig>) {
      platform.permissionMode = forced;
      platform.skipPermissions = forced === 'bypass';
    }
  }

  return {
    permissionMode: resolvePermissionMode(config.platforms[0] as MattermostPlatformConfig | SlackPlatformConfig),
    chromeEnabled: restored?.chromeEnabled ?? config.chrome ?? false,
    keepAliveEnabled: restored?.keepAliveEnabled ?? config.keepAlive !== false,
  };
}

function modeFromSkipFlag(skip: boolean | undefined): PermissionMode | undefined {
  if (skip === undefined) return undefined;
  return skip ? 'bypass' : 'default';
}
