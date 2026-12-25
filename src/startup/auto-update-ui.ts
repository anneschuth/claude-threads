/** Shows the progress of auto-updates in the UI. */

import type { AutoUpdateManager } from '../auto-update/index.js';
import type { UIProvider } from '../ui/index.js';
import { VERSION } from '../version.js';

export function showUpdatesInUi(autoUpdate: AutoUpdateManager, ui: UIProvider): void {
  autoUpdate.on('update:available', (info) => {
    ui.addLog({ level: 'info', component: 'update', message: `🆕 Update available: v${info.currentVersion} → v${info.latestVersion}` });
    ui.setUpdateState({
      status: 'available',
      currentVersion: info.currentVersion,
      latestVersion: info.latestVersion,
    });
  });

  autoUpdate.on('update:countdown', (seconds) => {
    if (seconds === 60 || seconds === 30 || seconds === 10 || seconds <= 5) {
      ui.addLog({ level: 'info', component: 'update', message: `🔄 Restarting in ${seconds} seconds...` });
    }
    // Update scheduled restart time
    const restartAt = autoUpdate.getScheduledRestartAt();
    const updateInfo = autoUpdate.getUpdateInfo();
    if (restartAt) {
      ui.setUpdateState({
        status: 'scheduled',
        currentVersion: VERSION,
        latestVersion: updateInfo?.latestVersion,
        scheduledRestartAt: restartAt,
      });
    }
  });

  autoUpdate.on('update:status', (status, message) => {
    if (message) {
      ui.addLog({ level: 'info', component: 'update', message: `🔄 ${status}: ${message}` });
    }
    // Map auto-update status to UI status
    const updateInfo = autoUpdate.getUpdateInfo();
    const state = autoUpdate.getState();
    ui.setUpdateState({
      status: status as 'idle' | 'available' | 'scheduled' | 'installing' | 'pending_restart' | 'failed' | 'deferred',
      currentVersion: VERSION,
      latestVersion: updateInfo?.latestVersion,
      scheduledRestartAt: autoUpdate.getScheduledRestartAt() ?? undefined,
      errorMessage: state?.errorMessage,
    });
  });

  autoUpdate.on('update:failed', (error) => {
    ui.addLog({ level: 'error', component: 'update', message: `❌ Update failed: ${error}` });
    ui.setUpdateState({
      status: 'failed',
      currentVersion: VERSION,
      latestVersion: autoUpdate.getUpdateInfo()?.latestVersion,
      errorMessage: error,
    });
  });

  // Initialize update state
  ui.setUpdateState({
    status: 'idle',
    currentVersion: VERSION,
  });
}
