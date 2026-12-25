import { afterEach, describe, expect, it, spyOn, mock } from 'bun:test';
import * as installer from '../auto-update/installer.js';
import type { Config } from '../config/index.js';
import { resolveRuntimeDefaults } from './runtime-settings.js';

const makeConfig = () => ({
  version: 2,
  workingDir: '/tmp',
  chrome: false,
  worktreeMode: 'prompt',
  platforms: [
    { id: 'mm', type: 'mattermost', displayName: 'MM', permissionMode: 'bypass' },
    { id: 'strict', type: 'mattermost', displayName: 'Strict', permissionMode: 'default' },
  ],
}) as unknown as Config;
let config = makeConfig();
const modes = () => config.platforms.map((p) => (p as { permissionMode?: string }).permissionMode);

function afterUpdate(state: Record<string, unknown>) {
  spyOn(installer, 'loadUpdateState').mockReturnValue(state as never);
  return spyOn(installer, 'clearRuntimeSettings').mockImplementation(() => {});
}

afterEach(() => { mock.restore(); config = makeConfig(); });

describe('resolveRuntimeDefaults', () => {
  it('reads the config on a normal start', () => {
    const clear = afterUpdate({ runtimeSettings: { permissionMode: 'default' } });
    expect(resolveRuntimeDefaults(config, {})).toEqual({
      permissionMode: 'bypass', chromeEnabled: false, keepAliveEnabled: true,
    });
    expect(modes()).toEqual(['bypass', 'default']);
    expect(clear).not.toHaveBeenCalled();
  });

  it('keeps what was toggled before an update restart, once', () => {
    const clear = afterUpdate({
      justUpdated: true,
      runtimeSettings: { permissionMode: 'default', chromeEnabled: true, keepAliveEnabled: false },
    });
    expect(resolveRuntimeDefaults(config, {})).toEqual({
      permissionMode: 'default', chromeEnabled: true, keepAliveEnabled: false,
    });
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('reads the boolean that older versions saved', () => {
    afterUpdate({ justUpdated: true, runtimeSettings: { skipPermissions: false } });
    expect(resolveRuntimeDefaults(config, {}).permissionMode).toBe('default');
    expect(modes()).toEqual(['default', 'default']);
  });

  it('lets the command line win over the config', () => {
    afterUpdate({});
    expect(resolveRuntimeDefaults(config, { permissionMode: 'auto' }).permissionMode).toBe('auto');
    expect(modes()).toEqual(['auto', 'auto']);
  });
});
