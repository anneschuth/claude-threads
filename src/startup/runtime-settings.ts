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

  return {
    // `skipPermissions` is what older versions saved.
    permissionMode: restored?.permissionMode
      ?? (restored?.skipPermissions === true ? 'bypass'
        : restored?.skipPermissions === false ? 'default'
        : configuredPermissionMode(config, cliArgs)),
    chromeEnabled: restored?.chromeEnabled ?? config.chrome ?? false,
    keepAliveEnabled: restored?.keepAliveEnabled ?? config.keepAlive !== false,
  };
}

/**
 * The first platform's mode is the bot-wide default (for backwards
 * compatibility with single-platform setups). Precedence: --permission-mode >
 * --skip-permissions / --no-skip-permissions (legacy) > the platform's
 * `permissionMode` > its legacy `skipPermissions` > 'default'.
 */
function configuredPermissionMode(config: Config, cliArgs: CliArgs): PermissionMode {
  const firstPlatform = config.platforms[0] as MattermostPlatformConfig | SlackPlatformConfig;
  return resolvePermissionMode({
    permissionMode: cliArgs.permissionMode ?? firstPlatform.permissionMode,
    skipPermissions: cliArgs.skipPermissions ?? firstPlatform.skipPermissions,
  });
}
