import { describe, expect, it } from 'bun:test';
import { DEFAULT_PLATFORM_SETTINGS, resolveDmSettings, resolvePlatformSettings } from './platform-settings.js';
import type { PlatformInstanceConfig } from './types.js';

const entry = (extra: Partial<PlatformInstanceConfig> = {}): PlatformInstanceConfig =>
  ({ id: 'mm', type: 'mattermost', displayName: 'Main', ...extra });

const OFF: Partial<PlatformInstanceConfig> = {
  memory: false, routines: false, watches: false, pullRequests: false, transcription: false,
  lifecycle: 'hidden', lifecycleDelivery: 'dedup', turnMarker: 'reaction', toolActivity: 'hidden',
};

describe('resolvePlatformSettings', () => {
  it('gives an entry that sets nothing the defaults', () => {
    expect(resolvePlatformSettings(entry(), 'platforms[mm]')).toEqual({ ...DEFAULT_PLATFORM_SETTINGS, permissionMode: 'default' });
  });

  it('reads the permission mode of the entry itself, the old field included', () => {
    const mode = (extra: object) => resolvePlatformSettings(entry(extra), 'platforms[mm]').permissionMode;
    expect([mode({ permissionMode: 'auto' }), mode({ skipPermissions: true }), mode({ skipPermissions: false })])
      .toEqual(['auto', 'bypass', 'default']);
  });

  it('names the place in the config when a value is wrong', () => {
    expect(() => resolvePlatformSettings(entry({ lifecycleDelivery: 'nope' as never }), 'platforms[mm]')).toThrow('platforms[mm].lifecycleDelivery');
  });
});

describe('resolveDmSettings', () => {
  // A DM instance is a copy of its parent's entry. A setting that is lost here
  // falls back to a default that allows more, such as memory of a private chat.
  it('differs from the parent only in the sticky message', () => {
    const parent = resolvePlatformSettings(entry(OFF), 'platforms[mm]');
    expect(parent.memory.enabled).toBe(false);
    expect([parent.routinesEnabled, parent.watchesEnabled, parent.pullRequestsEnabled, parent.transcriptionEnabled])
      .toEqual([false, false, false, false]);
    expect(resolveDmSettings(entry(OFF), 'dm[mm]')).toEqual({
      ...parent, overhead: { ...parent.overhead, stickyMessage: 'hidden' },
    });
  });
});
