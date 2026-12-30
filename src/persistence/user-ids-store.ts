/**
 * Which account a username with rights belongs to, per platform entry.
 * `src/platform/user-identity.ts` explains what it is for.
 *
 * Storage: YAML at ~/.config/claude-threads/user-ids.yaml, 0600.
 * Shape: `{ version, users: { <platformId>: { <username>: <account id> } } }`.
 */

import { existsSync, mkdirSync, readFileSync } from 'fs';
import yaml from 'js-yaml';
import { dirname, join } from 'path';
import { createLogger } from '../utils/logger.js';
import { stateHome } from '../utils/state-home.js';
import { writeFileAtomic } from './atomic-file.js';

const log = createLogger('user-ids');

type Users = Record<string, Record<string, string>>;

export class UserIdsStore {
  readonly file: string;
  private readonly users: Users;
  /** Set when the file exists but cannot be read: writing would lose it. */
  private readonly unreadable: boolean = false;

  constructor(filePath?: string) {
    this.file = filePath ?? join(stateHome(), '.config', 'claude-threads', 'user-ids.yaml');
    this.users = {};
    if (!existsSync(this.file)) return;
    try {
      const parsed = (yaml.load(readFileSync(this.file, 'utf-8')) ?? {}) as { users?: Users | null };
      if (typeof parsed !== 'object') throw new Error('not a YAML map');
      for (const [scope, ids] of Object.entries(parsed.users ?? {})) {
        // An unquoted id of only digits would otherwise come back as a number.
        this.users[scope] = Object.fromEntries(Object.entries(ids ?? {}).map(([name, id]) => [name, String(id)]));
      }
    } catch (err) {
      this.unreadable = true;
      log.error(`Cannot read ${this.file}: ${(err as Error).message}. Usernames are not tied to accounts from before this start; fix or remove the file and restart.`);
    }
  }

  get(scope: string): Record<string, string> {
    return { ...this.users[scope] };
  }

  set(scope: string, ids: Readonly<Record<string, string>>): void {
    this.users[scope] = { ...ids };
    if (this.unreadable) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileAtomic(this.file, yaml.dump({ version: 1, users: this.users }, { sortKeys: true, lineWidth: -1 }));
    } catch (err) {
      log.error(`Cannot write ${this.file}: ${(err as Error).message}`);
    }
  }
}
