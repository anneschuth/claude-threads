/**
 * Ties the usernames that have rights to the accounts that own them.
 *
 * `allowedUsers`, session participants and creators of routines are stored as
 * usernames, but a username can move to another account: someone renames, or
 * leaves, and the name is given to a new person. So the first time the bot sees
 * the account behind a name that has rights, it remembers the account id. From
 * then on the platform clients translate every account to the name its rights
 * are under, and the rest of the code can keep comparing names.
 */

import type { UserIdsStore } from '../persistence/user-ids-store.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('identity');

/** Username → account id. */
export type UserIds = Readonly<Record<string, string>>;

function ownId(ids: UserIds, username: string): string | undefined {
  return Object.hasOwn(ids, username) ? ids[username] : undefined;
}

/**
 * The name the bot knows an account by.
 *
 * - An account that was renamed keeps the name its rights are under.
 * - An account that took over someone else's name gets `name#id`. No platform
 *   allows a `#` in a username, so that never matches a name with rights.
 */
export function knownUsername(
  ids: UserIds,
  allowedUsers: readonly string[],
  userId: string,
  currentUsername: string,
): string {
  const owner = ownId(ids, currentUsername);
  if (owner === userId) return currentUsername;
  const names = Object.keys(ids).filter((name) => ids[name] === userId);
  if (names.length > 0) return names.find((name) => allowedUsers.includes(name)) ?? names[0];
  return owner === undefined ? currentUsername : `${currentUsername}#${userId}`;
}

/** Posts of an incoming webhook have the author `webhook:<creator>`. */
function accountName(username: string): string {
  return username.replace(/^webhook:/, '');
}

/** The usernames with rights on one platform entry, and the accounts behind them. */
export class UserIdentities {
  private ids: UserIds;
  /** Names with rights whose account the bot has not seen yet. */
  private readonly unseen: Set<string>;
  /** The account last seen under each name, for names that get rights later. */
  private readonly lastSeen = new Map<string, string>();
  private readonly reported = new Set<string>();

  /**
   * @param scope the platform id; a derived DM instance uses its parent's
   * @param otherNames names with rights besides `allowedUsers`: session
   *   participants and creators of routines and watches
   */
  constructor(
    private readonly store: UserIdsStore,
    private readonly scope: string,
    private readonly allowedUsers: readonly string[],
    otherNames: Iterable<string> = [],
  ) {
    const names = new Set([...allowedUsers, ...otherNames].map(accountName));
    const stored = store.get(scope);
    // A name without any rights left is free again.
    this.ids = Object.fromEntries(Object.entries(stored).filter(([name]) => names.has(name)));
    if (Object.keys(this.ids).length !== Object.keys(stored).length) store.set(scope, this.ids);
    this.unseen = new Set([...names].filter((name) => ownId(this.ids, name) === undefined));
  }

  /** The name to use for an account the platform just told us about. */
  resolve(userId: string, currentUsername: string): string {
    if (this.unseen.has(currentUsername)) this.remember(currentUsername, userId);
    const known = knownUsername(this.ids, this.allowedUsers, userId, currentUsername);
    this.lastSeen.set(known, userId);
    if (known !== currentUsername) this.report(userId, currentUsername, known);
    return known;
  }

  /** These names have rights now: hold on to the accounts behind them. */
  grant(usernames: Iterable<string>): void {
    for (const name of usernames) {
      if (ownId(this.ids, name) !== undefined) continue;
      const userId = this.lastSeen.get(name);
      if (userId) this.remember(name, userId);
      else this.unseen.add(name);
    }
  }

  /** Names that still have to be looked up. */
  pending(): string[] {
    return [...this.unseen].filter((name) => !name.includes('#'));
  }

  /** For the MCP server, which looks up accounts by itself. */
  snapshot(): UserIds {
    return this.ids;
  }

  private remember(username: string, userId: string): void {
    this.unseen.delete(username);
    this.ids = { ...this.ids, [username]: userId };
    this.store.set(this.scope, this.ids);
    log.info(`@${username} on ${this.scope} is account ${userId}`);
  }

  private report(userId: string, current: string, known: string): void {
    const key = `${userId}:${current}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    if (known.startsWith(`${current}#`)) {
      log.warn(
        `@${current} on ${this.scope} is now a different account (${userId}) and does not get the rights of the old one. ` +
        `If it should, remove ${current} under ${this.scope} from ${this.store.file} and restart the bot.`,
      );
    } else {
      log.info(`@${current} on ${this.scope} keeps the rights of @${known}: same account, new name`);
    }
  }
}
