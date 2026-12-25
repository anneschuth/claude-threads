import { describe, expect, test } from 'bun:test';
import { homedir } from 'os';
import { configFromCliArgs, resolveAllowedUsers, resolveBotWorkingDir } from './startup.js';

describe('resolveAllowedUsers', () => {
  const resolve = (value: unknown) => resolveAllowedUsers(value, 'platforms[x].allowedUsers');

  test('keeps a list, and an explicitly empty one', () => {
    expect(resolve(['alice', 'bob'])).toEqual(['alice', 'bob']);
    expect(resolve([])).toEqual([]);
  });

  test('reads a string as a comma-separated list', () => {
    expect(resolve('alice, bob')).toEqual(['alice', 'bob']);
  });

  test('turns an all-digit YAML username back into a string', () => {
    expect(resolve([1234])).toEqual(['1234']);
  });

  test('never turns a missing or blank value into "everyone"', () => {
    for (const value of [undefined, null, '', {}, true, [null], ['alice', ' ']]) {
      expect(() => resolve(value)).toThrow('platforms[x].allowedUsers');
    }
  });
});

describe('resolveBotWorkingDir', () => {
  const exists = () => true;

  test('uses the directory the bot was started in when none is configured', () => {
    expect(resolveBotWorkingDir(undefined, '/start', exists)).toEqual({ workingDir: '/start' });
    expect(resolveBotWorkingDir('/start', '/start', exists)).toEqual({ workingDir: '/start' });
  });

  test('the configured directory wins, and says so', () => {
    const result = resolveBotWorkingDir('/project', '/start', exists);
    expect(result.workingDir).toBe('/project');
    expect(result.warning).toContain('/project');
    expect(result.warning).toContain('/start');
  });

  test('expands ~', () => {
    expect(resolveBotWorkingDir('~/code', '/start', exists).workingDir).toBe(`${homedir()}/code`);
  });

  test('falls back with a warning when the directory is gone or not a path', () => {
    for (const value of ['/gone', 42]) {
      const result = resolveBotWorkingDir(value, '/start', () => false);
      expect(result.workingDir).toBe('/start');
      expect(result.warning).toContain(String(value));
    }
  });
});

describe('configFromCliArgs', () => {
  const args = { url: 'https://chat.example.com/', token: 't', channel: 'c', allowedUsers: 'alice,bob' };

  test('builds one Mattermost platform', () => {
    const config = configFromCliArgs(args, '/start');
    expect(config.workingDir).toBe('/start');
    expect(config.platforms).toHaveLength(1);
    expect(config.platforms[0]).toMatchObject({
      type: 'mattermost', url: 'https://chat.example.com', token: 't', channelId: 'c',
      botName: 'claude-code', allowedUsers: ['alice', 'bob'],
    });
  });

  test('refuses to run without knowing who may use the bot', () => {
    expect(() => configFromCliArgs({ ...args, allowedUsers: undefined }, '/start')).toThrow('--allowed-users');
  });

  test('refuses an incomplete set', () => {
    expect(() => configFromCliArgs({ ...args, channel: undefined }, '/start')).toThrow('--channel');
  });
});
