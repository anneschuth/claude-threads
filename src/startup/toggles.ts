/** What the keyboard toggles in the terminal UI do. */

import { getRuntimeSettings, saveRuntimeSettings } from '../auto-update/installer.js';
import type { MattermostPlatformConfig, SlackPlatformConfig } from '../config/index.js';
import { DM_PLATFORM_SEP } from '../platform/dm-discovery.js';
import { SlackClient, type PlatformClient } from '../platform/index.js';
import { secondariesOf } from '../platform/slack/event-source-plan.js';
import type { ToggleCallbacks } from '../ui/types.js';
import { keepAlive } from '../utils/keep-alive.js';
import { createSerialByKey } from '../utils/serial-by-key.js';
import { isPlatformEnabled, type StartingBot } from './bot.js';

export function createToggleCallbacks(bot: StartingBot): ToggleCallbacks {
  const log = toggleLog(bot);
  const togglePlatformSerially = createSerialByKey<string>();

  return {
    onDebugToggle: (enabled) => {
      // process.env.DEBUG is already updated in App.tsx
      // Persist for daemon restart
      saveRuntimeSettings({ ...getRuntimeSettings(), debugEnabled: enabled });
      log('info', `Debug mode ${enabled ? 'enabled' : 'disabled'}`);
      // Trigger sticky message update to reflect debug state
      bot.session?.updateAllStickyMessages();
    },
    onPermissionsToggle: (mode) => {
      // Persist for daemon restart. We also write the legacy
      // `skipPermissions` boolean (derived) so older daemon-restart paths
      // that still read it keep working; precedence in resolvePermissionMode
      // keeps `permissionMode` authoritative on next startup.
      saveRuntimeSettings({
        ...getRuntimeSettings(),
        permissionMode: mode,
        skipPermissions: mode === 'bypass',
      });
      // Update ALL platform configs so new sessions use this setting.
      for (const platformConfig of bot.config.platforms) {
        const pc = platformConfig as MattermostPlatformConfig | SlackPlatformConfig;
        pc.permissionMode = mode;
        pc.skipPermissions = mode === 'bypass';
      }
      // Update SessionManager's internal state for sticky message
      bot.session?.setPermissionMode(mode);
      log('info', `Permission mode: ${mode}`);
      bot.session?.updateAllStickyMessages();
    },
    onChromeToggle: (enabled) => {
      bot.config.chrome = enabled;
      // Persist for daemon restart
      saveRuntimeSettings({ ...getRuntimeSettings(), chromeEnabled: enabled });
      // Update SessionManager's internal state for sticky message
      bot.session?.setChromeEnabled(enabled);
      log('info', `Chrome integration ${enabled ? 'enabled' : 'disabled'} for new sessions`);
      bot.session?.updateAllStickyMessages();
    },
    onKeepAliveToggle: (enabled) => {
      keepAlive.setEnabled(enabled);
      // Persist for daemon restart
      saveRuntimeSettings({ ...getRuntimeSettings(), keepAliveEnabled: enabled });
      log('info', `Keep-alive ${enabled ? 'enabled' : 'disabled'}`);
      bot.session?.updateAllStickyMessages();
    },
    onPlatformToggle: (platformId, enabled) => {
      // One toggle at a time per platform. A disable that lands while an
      // enable is still connecting would otherwise leave that connect
      // running, and the next enable would open a second socket beside it.
      void togglePlatformSerially(platformId, () => togglePlatform(bot, platformId, enabled)).catch((err) => {
        log('error', `Toggling ${platformId} failed: ${err}`);
      });
    },
    onForceUpdate: () => {
      if (bot.autoUpdate?.hasUpdate()) {
        bot.ui?.addLog({ level: 'info', component: 'update', message: '🚀 Force updating via Shift+U...' });
        bot.autoUpdate.forceUpdate().catch((err) => {
          bot.ui?.addLog({ level: 'error', component: 'update', message: `Force update failed: ${err}` });
        });
      } else {
        bot.ui?.addLog({ level: 'info', component: 'update', message: 'No update available to install' });
      }
    },
  };
}

function toggleLog(bot: StartingBot) {
  return (level: 'info' | 'warn' | 'error', message: string): void =>
    bot.ui?.addLog({ level, component: 'toggle', message });
}

async function togglePlatform(bot: StartingBot, platformId: string, enabled: boolean): Promise<void> {
  const log = toggleLog(bot);
  const client = bot.platforms.get(platformId);
  if (!client) {
    // A derived DM instance may legitimately have no live client (torn
    // down, or skipped at boot because it was disabled). Persist the
    // desired state anyway — enabling means the next incoming DM
    // re-discovers the channel.
    if (platformId.includes(DM_PLATFORM_SEP)) {
      bot.sessionStore.setPlatformEnabled(platformId, enabled);
      bot.platformEnabled.set(platformId, enabled);
      log('info', `DM instance ${platformId} ${enabled ? 'enabled (re-discovered on next DM)' : 'disabled'}`);
      return;
    }
    log('error', `Platform ${platformId} not found`);
    return;
  }

  if (enabled) await enablePlatform(bot, platformId, client);
  else await disablePlatform(bot, platformId, client);
}

/** Reconnect, and resume the sessions that were paused with the platform. */
async function enablePlatform(bot: StartingBot, platformId: string, client: PlatformClient): Promise<void> {
  const log = toggleLog(bot);
  log('info', `Enabling platform ${platformId}...`);
  try {
    client.prepareForReconnect();
    await client.connect();
    // Persist enabled state after successful connect — including the
    // in-memory snapshot the DM discovery runtime consults.
    bot.sessionStore.setPlatformEnabled(platformId, true);
    bot.platformEnabled.set(platformId, true);
    const sharedWith = bot.eventSourcePlan.get(platformId);
    if (sharedWith && client instanceof SlackClient && !client.eventSourceConnected) {
      // Registered, but its only event feed is a connection that is down.
      bot.ui?.setPlatformStatus(platformId, { connected: false, reconnecting: false });
      log('warn', `Platform ${platformId} is enabled but receives nothing: it shares ${sharedWith}'s connection, which is down. Enable ${sharedWith} too, or restart the bot.`);
    } else {
      log('info', `✓ Platform ${platformId} reconnected`);
    }
    // Resume paused sessions for this platform
    await bot.session?.resumePausedSessionsForPlatform(platformId);
  } catch (err) {
    log('error', `Failed to reconnect ${platformId}: ${err}`);
    // Revert UI state since connect failed
    bot.ui?.setPlatformStatus(platformId, { enabled: false });
    // And switch the client off again. The failed connect may have
    // scheduled a background reconnect, and a platform that shows as
    // disabled must not come back on its own and start answering.
    try {
      client.disconnect().catch(() => undefined);
    } catch {
      // nothing left to close
    }
  }
}

/** Pause the platform's sessions and disconnect. */
async function disablePlatform(bot: StartingBot, platformId: string, client: PlatformClient): Promise<void> {
  const log = toggleLog(bot);
  log('info', `Disabling platform ${platformId}...`);
  // Pause all active sessions for this platform first
  await bot.session?.pauseSessionsForPlatform(platformId);
  client.disconnect();
  // Persist disabled state — including the in-memory snapshot the DM
  // discovery runtime consults, so the next incoming DM cannot
  // silently re-enable this instance.
  bot.sessionStore.setPlatformEnabled(platformId, false);
  bot.platformEnabled.set(platformId, false);
  bot.ui?.setPlatformStatus(platformId, { connected: false, reconnecting: false });
  log('info', `✓ Platform ${platformId} disabled`);
  // The socket this entry owned also fed every entry on the same Slack
  // app. They are deaf now, so say so instead of showing them connected.
  const cutOff = secondariesOf(bot.eventSourcePlan, platformId)
    .filter((id) => isPlatformEnabled(bot, id));
  for (const id of cutOff) {
    bot.ui?.setPlatformStatus(id, { connected: false, reconnecting: false });
  }
  if (cutOff.length > 0) {
    log('warn', `${cutOff.join(', ')} shared ${platformId}'s connection and now receive nothing. Enable ${platformId} again to restore them, or restart the bot to move the connection to another entry.`);
  }
}
