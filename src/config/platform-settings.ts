/**
 * The settings of one platform instance that a session needs at runtime,
 * resolved from its config entry. One function for configured platforms and
 * for the DM instances derived from them, so a new setting cannot be wired up
 * for the one and forgotten for the other.
 */

import {
  resolvePullRequestsEnabled,
  resolveRoutinesEnabled,
  resolveTranscriptionEnabled,
  resolveWatchesEnabled,
} from './feature-toggles.js';
import { DEFAULT_MEMORY_CONFIG, resolveMemoryConfig, type ResolvedMemoryConfig } from './memory.js';
import {
  DEFAULT_LIFECYCLE_DELIVERY,
  DEFAULT_OVERHEAD_VISIBILITY,
  resolveLifecycleDelivery,
  resolvePresentationOverhead,
  type PlatformOverhead,
} from './presentation.js';
import { resolvePermissionMode, type PermissionMode } from './permission-mode.js';
import { DEFAULT_TOOL_ACTIVITY, resolveToolActivity } from './tool-activity.js';
import { DEFAULT_TURN_MARKER, resolveTurnMarker } from './turn-marker.js';
import { type PlatformInstanceConfig } from './types.js';

export interface PlatformSettings {
  overhead: PlatformOverhead;
  memory: ResolvedMemoryConfig;
  routinesEnabled: boolean;
  watchesEnabled: boolean;
  pullRequestsEnabled: boolean;
  transcriptionEnabled: boolean;
  /** Absent when the platform was registered without a config entry: the bot-wide mode applies. */
  permissionMode?: PermissionMode;
}

/** What a platform gets when its config sets nothing. */
export const DEFAULT_PLATFORM_SETTINGS: PlatformSettings = {
  overhead: {
    sessionHeader: DEFAULT_OVERHEAD_VISIBILITY,
    stickyMessage: DEFAULT_OVERHEAD_VISIBILITY,
    lifecycle: DEFAULT_OVERHEAD_VISIBILITY,
    lifecycleDelivery: DEFAULT_LIFECYCLE_DELIVERY,
    turnMarker: DEFAULT_TURN_MARKER,
    tools: DEFAULT_TOOL_ACTIVITY,
  },
  memory: DEFAULT_MEMORY_CONFIG,
  routinesEnabled: true,
  watchesEnabled: true,
  pullRequestsEnabled: true,
  transcriptionEnabled: true,
};

/**
 * @param path where the entry sits in the config, for error messages
 */
export function resolvePlatformSettings(config: PlatformInstanceConfig, path: string): PlatformSettings {
  return {
    overhead: {
      ...resolvePresentationOverhead(config, path),
      lifecycleDelivery: resolveLifecycleDelivery(config.lifecycleDelivery, `${path}.lifecycleDelivery`),
      turnMarker: resolveTurnMarker(config.turnMarker, config.turnMarkerEmoji, config.type, path),
      tools: resolveToolActivity(config.toolActivity, config.toolDetails, path),
    },
    memory: resolveMemoryConfig(config.memory, `${path}.memory`),
    routinesEnabled: resolveRoutinesEnabled(config.routines, `${path}.routines`),
    watchesEnabled: resolveWatchesEnabled(config.watches, `${path}.watches`),
    pullRequestsEnabled: resolvePullRequestsEnabled(config.pullRequests, `${path}.pullRequests`),
    transcriptionEnabled: resolveTranscriptionEnabled(config.transcription, `${path}.transcription`),
    permissionMode: resolvePermissionMode(config as { permissionMode?: PermissionMode; skipPermissions?: boolean }),
  };
}

/**
 * Settings of a DM instance. Its config is a copy of the parent's entry, so
 * everything carries over, including `memory: false` and the consent given for
 * transcription. A DM never has a channel sticky.
 */
export function resolveDmSettings(config: PlatformInstanceConfig, path: string): PlatformSettings {
  const settings = resolvePlatformSettings(config, path);
  return { ...settings, overhead: { ...settings.overhead, stickyMessage: 'hidden' } };
}
