/**
 * The state of a pull request as `gh` reports it, and what changed since the
 * last look. Everything except `fetchPullRequest` is pure.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import type { FollowedPullRequest } from '../persistence/pull-requests-store.js';
import { singleLine } from '../utils/format.js';

const execFileAsync = promisify(execFile);

const GH_TIMEOUT_MS = 20_000;
const FIELDS = 'state,author,headRefOid,mergeable,mergedBy,statusCheckRollup,reviews,comments';

export type ChecksOutcome = 'none' | 'pending' | 'passed' | 'failed';

interface Remark {
  author: string;
  at: string;
  /** Written by the account `gh` is signed in with, as far as we can tell. */
  own: boolean;
}

export interface PullRequestSnapshot {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  headSha: string;
  mergedBy?: string;
  /** Undefined while GitHub is still working it out. */
  conflicting?: boolean;
  checks: {
    outcome: ChecksOutcome;
    failed: string[];
    /** Start of the newest failed run. Tells a re-run that failed again from the failure before it. */
    failedAt?: string;
  };
  reviews: Array<Remark & { verdict: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' }>;
  comments: Remark[];
}

interface GhCheck {
  name?: string;
  workflowName?: string;
  status?: string;
  conclusion?: string;
  context?: string;
  state?: string;
  startedAt?: string;
}

interface GhPullRequest {
  state?: string;
  author?: { login?: string };
  headRefOid?: string;
  mergeable?: string;
  mergedBy?: { login?: string } | null;
  statusCheckRollup?: GhCheck[] | null;
  reviews?: Array<{ author?: { login?: string }; state?: string; submittedAt?: string | null }> | null;
  comments?: Array<{ author?: { login?: string }; authorAssociation?: string; createdAt?: string; viewerDidAuthor?: boolean }> | null;
}

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED']);
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

export function summarizeChecks(rollup: GhCheck[]): PullRequestSnapshot['checks'] {
  // A re-run leaves the old run in the list; only the newest one counts.
  const latest = new Map<string, GhCheck>();
  for (const check of rollup) {
    const key = check.context ?? `${check.workflowName ?? ''}/${check.name ?? ''}`;
    const known = latest.get(key);
    if (!known || (check.startedAt ?? '') >= (known.startedAt ?? '')) latest.set(key, check);
  }

  const failed: string[] = [];
  let failedAt: string | undefined;
  let pending = false;
  let passed = false;
  let inconclusive = false;
  for (const check of latest.values()) {
    // Waits for somebody to approve a deployment, which can take forever.
    if (check.status === 'WAITING') continue;
    const running = check.context ? check.state === 'PENDING' || check.state === 'EXPECTED' : check.status !== 'COMPLETED';
    const result = (check.context ? check.state : check.conclusion) ?? '';
    if (running) pending = true;
    else if (FAILED.has(result)) {
      failed.push(check.context ?? check.name ?? 'unnamed check');
      if (check.startedAt && check.startedAt > (failedAt ?? '')) failedAt = check.startedAt;
    }
    else if (PASSED.has(result)) passed = true;
    else inconclusive = true;
  }
  if (pending) return { outcome: 'pending', failed };
  if (failed.length > 0) return { outcome: 'failed', failed: failed.sort(), ...(failedAt ? { failedAt } : {}) };
  // A cancelled run is no failure, and it is no reason to say "all passed".
  return { outcome: passed && !inconclusive ? 'passed' : 'none', failed };
}

/**
 * Bots that comment on every push (coverage, deploy previews) have no standing
 * in the repository, and neither does a passer-by. Their reviews still count.
 */
const COMMENT_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);

export function parsePullRequest(raw: GhPullRequest): PullRequestSnapshot {
  if (!raw.headRefOid || (raw.state !== 'OPEN' && raw.state !== 'CLOSED' && raw.state !== 'MERGED')) {
    throw new Error('unexpected answer from gh');
  }
  const opener = raw.author?.login;
  return {
    state: raw.state,
    headSha: raw.headRefOid,
    mergedBy: raw.mergedBy?.login,
    conflicting: raw.mergeable === 'CONFLICTING' ? true : raw.mergeable === 'MERGEABLE' ? false : undefined,
    checks: summarizeChecks(raw.statusCheckRollup ?? []),
    reviews: (raw.reviews ?? []).flatMap((r) => {
      const verdict = r.state;
      if (!r.submittedAt || (verdict !== 'APPROVED' && verdict !== 'CHANGES_REQUESTED' && verdict !== 'COMMENTED')) return [];
      const author = r.author?.login || 'ghost';
      return [{ author, at: r.submittedAt, own: author === opener, verdict }];
    }),
    comments: (raw.comments ?? []).flatMap((c) =>
      c.createdAt && COMMENT_ASSOCIATIONS.has(c.authorAssociation ?? '')
        ? [{ author: c.author?.login || 'ghost', at: c.createdAt, own: c.viewerDidAuthor === true }]
        : []),
  };
}

/** Ask GitHub, through the `gh` login the session itself uses. */
export async function fetchPullRequest(url: string, home?: string): Promise<PullRequestSnapshot> {
  const { stdout } = await execFileAsync('gh', ['pr', 'view', url, '--json', FIELDS], {
    timeout: GH_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      ...(home ? { HOME: home, USERPROFILE: home } : {}),
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
    },
  });
  return parsePullRequest(JSON.parse(stdout) as GhPullRequest);
}

export interface PullRequestFinding {
  text: string;
  /** Something Claude could work on. */
  actionable: boolean;
}

export interface PullRequestChanges {
  findings: PullRequestFinding[];
  /** Merged or closed: say so and stop following. */
  finished: boolean;
  patch: Partial<Pick<FollowedPullRequest, 'headSha' | 'reportedChecks' | 'conflicting' | 'cursor'>>;
  /** A check result seen for the first time, reported once the next look agrees. */
  unconfirmedChecks?: string;
}

const MAX_NAMES = 8;

/** Names come from GitHub and end up in chat and in a prompt: keep them to one inert line. */
function names(list: string[]): string {
  const unique = [...new Set(list)];
  const shown = unique.slice(0, MAX_NAMES).map((n) => `\`${singleLine(n).replace(/`/g, "'").slice(0, 80)}\``);
  return shown.join(', ') + (unique.length > MAX_NAMES ? ` and ${unique.length - MAX_NAMES} more` : '');
}

/**
 * What is new in `snapshot`.
 *
 * @param unconfirmedChecks the previous call's value. Right after a push GitHub
 *   lists the quick workflows before it knows about the slow ones, so one look
 *   can show "all passed" halfway. Two equal looks in a row settle it.
 * @param ownUntil the account's own reviews and comments up to this moment are
 *   taken to be Claude's work in the thread, not news for it.
 */
export function diffPullRequest(
  pr: FollowedPullRequest,
  snapshot: PullRequestSnapshot,
  unconfirmedChecks: string | undefined,
  ownUntil: string | undefined,
): PullRequestChanges {
  const findings: PullRequestFinding[] = [];
  const patch: PullRequestChanges['patch'] = {};
  const open = snapshot.state === 'OPEN';
  const sha = snapshot.headSha.slice(0, 7);
  const say = (text: string, actionable = false) => findings.push({ text, actionable: actionable && open });
  if (pr.headSha !== snapshot.headSha) patch.headSha = snapshot.headSha;

  let unconfirmed: string | undefined;
  const { outcome, failed, failedAt } = snapshot.checks;
  // Not "forget it once checks are pending again": Claude often watches a re-run
  // to the end within its turn, and then nobody looked while it was pending.
  const result = `${snapshot.headSha}:${outcome}${outcome === 'failed' && failedAt ? `:${failedAt}` : ''}`;
  if (open && (outcome === 'passed' || outcome === 'failed') && result !== pr.reportedChecks) {
    if (result === unconfirmedChecks) {
      patch.reportedChecks = result;
      if (outcome === 'failed') say(`❌ Checks failed on \`${sha}\`: ${names(failed)}`, true);
      else say(`✅ Checks passed on \`${sha}\``);
    } else {
      unconfirmed = result;
    }
  }

  if (open && snapshot.conflicting !== undefined && snapshot.conflicting !== (pr.conflicting ?? false)) {
    patch.conflicting = snapshot.conflicting;
    if (snapshot.conflicting) say('⚠️ Conflicts with the base branch', true);
  }

  const time = (iso: string) => new Date(iso).getTime();
  const isNew = (r: Remark) => time(r.at) > time(pr.cursor);
  const isNews = (r: Remark) => isNew(r) && !(r.own && ownUntil !== undefined && time(r.at) <= time(ownUntil));
  const isNewsReview = (r: PullRequestSnapshot['reviews'][number]) =>
    // On someone else's pull request the opener is not the account Claude uses.
    isNews(pr.source === 'session' ? r : { ...r, own: false });

  const reviews = snapshot.reviews.filter(isNewsReview);
  const by = (verdict: string) => reviews.filter((r) => r.verdict === verdict).map((r) => r.author);
  const approved = by('APPROVED');
  const changes = by('CHANGES_REQUESTED');
  const remarks = by('COMMENTED');
  if (approved.length > 0) say(`👍 Approved by ${names(approved)}`);
  if (changes.length > 0) say(`📝 Changes requested by ${names(changes)}`, true);
  if (remarks.length > 0) say(`💬 Review comments from ${names(remarks)}`, true);
  const comments = snapshot.comments.filter(isNews).map((c) => c.author);
  if (comments.length > 0) say(`💬 ${comments.length === 1 ? 'Comment' : `${comments.length} comments`} from ${names(comments)}`, true);

  const latest = [...snapshot.reviews, ...snapshot.comments].filter(isNew).map((r) => r.at)
    .sort((a, b) => time(a) - time(b)).at(-1);
  if (latest) patch.cursor = latest;

  if (snapshot.state === 'MERGED') say(`🎉 Merged${snapshot.mergedBy ? ` by ${names([snapshot.mergedBy])}` : ''}`);
  if (snapshot.state === 'CLOSED') say('🚪 Closed without merging');

  return { findings, finished: !open, patch, unconfirmedChecks: unconfirmed };
}
