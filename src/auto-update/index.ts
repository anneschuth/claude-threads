/**
 * Auto-update module
 *
 * Provides automatic version checking, installation, and restart functionality.
 *
 * Usage:
 * ```typescript
 * import { AutoUpdateManager, type AutoUpdateConfig } from './auto-update/index.js';
 *
 * const manager = new AutoUpdateManager(config.autoUpdate, {
 *   getSessionActivity: () => sessionManager.getActivityInfo(),
 *   getActiveSessionIds: () => sessionManager.registry.getAll().map((s) => s.sessionId),
 *   broadcastUpdate: (msg) => sessionManager.broadcastToAll(msg),
 *   postAskMessage: (ids, ver) => sessionManager.postAskMessage(ids, ver),
 *   refreshUI: () => updateStickyMessages(),
 * });
 *
 * manager.start();
 * ```
 */

// Main manager
export { AutoUpdateManager } from './manager.js';
