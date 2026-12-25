/**
 * PullRequestsStore: the pull requests the bot follows, per platform instance.
 *
 * Separate from `sessions.json` on purpose. A pull request usually outlives the
 * session that opened it, and a session record is purged three days after it
 * ages out, while a review can take a week.
 *
 * Storage: YAML at ~/.config/claude-threads/pull-requests.yaml, 0600 atomic
 * writes, versioned. Override path with CLAUDE_THREADS_PULL_REQUESTS_PATH.
 */

import { join } from 'path';
import { randomUUID } from 'crypto';
import { createLogger } from '../utils/logger.js';
import { PlatformListStore, STORES_CONFIG_DIR } from './platform-list-store.js';

const log = createLogger('pull-requests');

const DEFAULT_FILE = join(STORES_CONFIG_DIR, 'pull-requests.yaml');

/** Every followed pull request costs a `gh` call every few minutes. */
const MAX_FOLLOWED = 25;

/** Older notices stay readable in the thread, but their 👍 no longer works. */
const MAX_NOTICES = 5;

/** A post whose 👍 hands `findings` to Claude. */
export interface PullRequestNotice {
  postId: string;
  findings: string[];
}

export interface FollowedPullRequest {
  id: string;
  /** Canonical https://github.com/<repo>/pull/<number>. */
  url: string;
  repo: string;
  number: number;
  /** Thread the news goes to. */
  threadId: string;
  followedBy: string;
  followedAt: string;
  /**
   * `session`: Claude opened it here. `command`: someone sent `!pr follow`.
   * Decides whether the author's own reviews can be Claude's.
   */
  source: 'session' | 'command';
  /** Pool account of the session, whose HOME holds the `gh` login it used. */
  claudeAccountId?: string;
  /** Set once the thread has been told that this is being followed. */
  announced?: boolean;
  /** Reviews and comments up to this moment have been handled. */
  cursor: string;
  headSha?: string;
  /** `<sha>:<outcome>` of the last reported check result, and for a failure when that run started. */
  reportedChecks?: string;
  conflicting?: boolean;
  /** Last push or reported event; following stops when it gets too old. */
  lastChangeAt: string;
  notices: PullRequestNotice[];
}

export type NewFollowedPullRequest = Pick<
  FollowedPullRequest,
  'url' | 'repo' | 'number' | 'threadId' | 'followedBy' | 'source' | 'claudeAccountId'
>;

export class PullRequestsStore extends PlatformListStore<FollowedPullRequest> {
  constructor(filePath?: string) {
    super('pullRequests', DEFAULT_FILE, filePath ?? process.env.CLAUDE_THREADS_PULL_REQUESTS_PATH);
  }

  protected applyItemDefaults(pr: FollowedPullRequest): void {
    pr.source = pr.source ?? 'command';
    pr.followedAt = pr.followedAt ?? new Date().toISOString();
    pr.cursor = pr.cursor ?? pr.followedAt;
    pr.lastChangeAt = pr.lastChangeAt ?? pr.followedAt;
    pr.notices = Array.isArray(pr.notices) ? pr.notices : [];
  }

  protected warn(message: string): void {
    log.warn(message);
  }

  protected override onRemoved(platformId: string, pr: FollowedPullRequest): void {
    log.info(`No longer following ${pr.repo}#${pr.number} on ${platformId}`);
  }

  /** Follow a pull request in a thread. Following it twice there is a no-op. */
  async add(
    platformId: string,
    input: NewFollowedPullRequest,
  ): Promise<{ ok: true; created: boolean } | { ok: false; error: string }> {
    const isSame = (p: FollowedPullRequest) => p.threadId === input.threadId && p.url === input.url;
    let duplicate = false;
    const result = await this.addItem(platformId, MAX_FOLLOWED, 'followed pull request', () => {
      // Inside the write lock, so two results in one turn cannot both pass.
      duplicate = this.list(platformId).some(isSame);
      if (duplicate) return 'already followed in this thread';
      const now = new Date().toISOString();
      return { ...input, id: randomUUID(), followedAt: now, cursor: now, lastChangeAt: now, notices: [] };
    });
    if (duplicate) return { ok: true, created: false };
    return result.ok ? { ok: true, created: true } : result;
  }

  listThread(platformId: string, threadId: string): FollowedPullRequest[] {
    return this.list(platformId).filter((pr) => pr.threadId === threadId);
  }

  /** Remember a post whose 👍 hands its findings to Claude. */
  addNotice(platformId: string, id: string, notice: PullRequestNotice): Promise<void> {
    return this.runExclusive(() => {
      const data = this.loadRaw(true);
      const pr = data.items[platformId]?.find((p) => p.id === id);
      if (!pr) return;
      pr.notices = [...pr.notices.filter((n) => n.postId !== notice.postId), notice].slice(-MAX_NOTICES);
      this.writeAtomic(data);
    });
  }

  /** Claim a notice. Only the first of two quick reactions gets it. */
  takeNotice(platformId: string, postId: string): Promise<{ pr: FollowedPullRequest; notice: PullRequestNotice } | undefined> {
    return this.runExclusive(() => {
      if (!this.hasNotice(platformId, postId)) return undefined;
      const data = this.loadRaw(true);
      for (const pr of data.items[platformId] ?? []) {
        const notice = pr.notices.find((n) => n.postId === postId);
        if (!notice) continue;
        pr.notices = pr.notices.filter((n) => n !== notice);
        this.writeAtomic(data);
        return structuredClone({ pr, notice });
      }
      return undefined;
    });
  }

  hasNotice(platformId: string, postId: string): boolean {
    return this.list(platformId).some((pr) => pr.notices.some((n) => n.postId === postId));
  }
}
