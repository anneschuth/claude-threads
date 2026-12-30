import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { UserIdsStore } from '../persistence/user-ids-store.js';
import { lookUpUsers } from '../startup/platforms.js';
import type { PlatformClient } from './client.js';
import { knownUsername, UserIdentities } from './user-identity.js';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'user-ids-'));
  file = join(dir, 'state', 'user-ids.yaml');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function start(allowedUsers: string[], others: string[] = [], scope = 'mm'): UserIdentities {
  return new UserIdentities(new UserIdsStore(file), scope, allowedUsers, others);
}

describe('knownUsername', () => {
  it('leaves names without rights alone', () => {
    expect(knownUsername({ alice: 'u1' }, ['alice'], 'u2', 'zoe')).toBe('zoe');
    expect(knownUsername({}, ['alice'], 'u1', 'alice')).toBe('alice');
  });

  it('is not fooled by names that exist on every object', () => {
    expect(knownUsername({}, [], 'u1', 'constructor')).toBe('constructor');
  });

  it('prefers the name on allowedUsers when an account has several', () => {
    expect(knownUsername({ old: 'u1', listed: 'u1' }, ['listed'], 'u1', 'newest')).toBe('listed');
  });
});

describe('UserIdentities', () => {
  it('refuses the rights of a name to an account that took it over, also after a restart', () => {
    expect(start(['alice']).resolve('u1', 'alice')).toBe('alice');

    const restarted = start(['alice']);
    expect(restarted.resolve('u2', 'alice')).toBe('alice#u2');
    expect(restarted.resolve('u1', 'alice')).toBe('alice');
  });

  it('keeps the rights with an account that was renamed', () => {
    const identities = start(['alice']);
    identities.resolve('u1', 'alice');
    expect(identities.resolve('u1', 'alicia')).toBe('alice');
  });

  it('follows the operator who lists the new name instead of the old one', () => {
    start(['alice']).resolve('u1', 'alice');
    expect(start(['alicia']).resolve('u1', 'alicia')).toBe('alicia');
    // Also while the old name still takes part in a session.
    start(['alice']).resolve('u1', 'alice');
    expect(start(['alicia'], ['alice']).resolve('u1', 'alicia')).toBe('alicia');
  });

  it('ties a participant to an account from the moment of the grant', () => {
    const identities = start(['alice']);
    identities.resolve('u7', 'guest');
    identities.grant(['alice', 'guest']);
    expect(start(['alice'], ['alice', 'guest']).resolve('u8', 'guest')).toBe('guest#u8');
  });

  it('can grant rights to the new owner of a name without giving them the old ones', () => {
    const identities = start(['alice']);
    identities.resolve('u1', 'alice');
    const known = identities.resolve('u2', 'alice');
    identities.grant([known]);

    const restarted = start(['alice'], [known]);
    expect(restarted.resolve('u2', 'alice')).toBe(known);
    expect(restarted.resolve('u2', 'renamed')).toBe(known);
    expect(restarted.pending()).toEqual([]);
  });

  it('frees a name that has no rights left', () => {
    start(['alice', 'bob']).resolve('u1', 'alice');
    start(['bob']);
    expect(start(['alice']).resolve('u2', 'alice')).toBe('alice');
  });

  it('ties the creator of a webhook on allowedUsers too', () => {
    const identities = start(['webhook:alice']);
    expect(identities.pending()).toEqual(['alice']);
    identities.resolve('u1', 'alice');
    expect(identities.resolve('u2', 'alice')).toBe('alice#u2');
  });

  it('keeps platform entries apart', () => {
    const store = new UserIdsStore(file);
    new UserIdentities(store, 'a', ['alice']).resolve('u1', 'alice');
    new UserIdentities(store, 'b', ['alice']).resolve('u9', 'alice');
    expect(start(['alice'], [], 'a').resolve('u1', 'alice')).toBe('alice');
    expect(start(['alice'], [], 'b').resolve('u9', 'alice')).toBe('alice');
  });
});

describe('UserIdsStore', () => {
  it.skipIf(process.platform === 'win32')('is readable by the owner only', () => {
    start(['alice']).resolve('u1', 'alice');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('does not overwrite a file it cannot read', () => {
    const broken = join(dir, 'broken.yaml');
    writeFileSync(broken, 'users: {a: [');
    new UserIdsStore(broken).set('mm', { alice: 'u1' });
    expect(readFileSync(broken, 'utf-8')).toBe('users: {a: [');
  });

  it('reads an unquoted numeric id as text', () => {
    const edited = join(dir, 'edited.yaml');
    writeFileSync(edited, 'users:\n  mm:\n    alice: 123\n');
    expect(new UserIdsStore(edited).get('mm')).toEqual({ alice: '123' });
  });
});

describe('lookUpUsers', () => {
  it('ties the names on allowedUsers to accounts at startup', async () => {
    const identities = start(['alice', 'ghost']);
    const client = {
      getUserByUsername: async (name: string) => {
        if (name === 'alice') identities.resolve('u1', 'alice');
        return null;
      },
    } as unknown as PlatformClient;
    await lookUpUsers({
      config: { platforms: [{ id: 'mm', allowedUsers: ['alice', 'ghost'] }] } as never,
      platforms: new Map([['mm', client]]),
      identities: new Map([['mm', identities]]),
    }, ['mm']);

    expect(identities.pending()).toEqual(['ghost']);
    expect(identities.resolve('u2', 'alice')).toBe('alice#u2');
  });
});
