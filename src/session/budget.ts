/**
 * Spend limits: stop a session that has spent its budget until a person says
 * something.
 *
 * The CLI does the enforcing, through `--max-budget-usd`. It checks before
 * every API request, so a turn that keeps going is stopped halfway, which the
 * bot could not do by itself: cost only reaches it in the `result` event. Three
 * things about that flag, measured against CLI 2.1.358, shape this module:
 *
 * - It counts what the PROCESS spent. The cost restored by `--resume` is not
 *   included, so every respawn needs what is left, not the whole limit. That
 *   is why `BudgetState` keeps its own tally.
 * - Once it is reached the process stays alive and answers every further
 *   message with the same error. More budget therefore means a respawn.
 * - Dollars are computed from tokens at API prices, on a subscription too.
 *   There they measure work, not money.
 *
 * A budget is a checkpoint, not a wall: a message from a person grants the same
 * amount again. What must not happen is spending that nobody is watching.
 */

import { post } from '../operations/post-helpers/index.js';
import type { ClaudeEvent } from '../claude/cli.js';
import type { SpendLimits } from '../config/limits.js';
import type { PlatformFormatter } from '../platform/formatter.js';
import { createLogger } from '../utils/logger.js';
import { withErrorHandling } from '../utils/error-handler/index.js';
import { createSessionLog } from '../utils/session-log.js';
import { releaseRoutineResume } from './routine-resume.js';
import type { Session } from './types.js';

const sessionLog = createSessionLog(createLogger('budget'));

/**
 * What a respawn gets when nothing is left. The flag rejects 0, and leaving it
 * out would lift the limit.
 */
const MIN_BUDGET_USD = 0.01;

/** Persisted with the session; every field is optional for older records. */
export interface BudgetState {
  /** Limit set with `!budget`, 0 for none. Absent: the configured limit applies. */
  overrideUsd?: number;
  /** Spent since the budget was last granted. */
  spentUsd?: number;
  /** `total_cost_usd` of the last result (0 for a new session), to turn a running total into a delta. */
  lastTotalUsd?: number;
  /** The CLI stopped on the budget and no person has written since. */
  exhausted?: boolean;
  /** The running CLI was launched with another limit than the current one. */
  respawnNeeded?: boolean;
}

/** The fields shared by the live `Session` and its `PersistedSession` record. */
interface BudgetHolder {
  unattended?: boolean;
  budget?: BudgetState;
}

/** The limit that applies to a session in USD, 0 for none. */
export function budgetLimit(holder: BudgetHolder, limits: SpendLimits): number {
  return holder.budget?.overrideUsd ??
    (holder.unattended ? limits.unattendedBudgetUsd : limits.sessionBudgetUsd);
}

/** The `--max-budget-usd` for a CLI spawned now, null for no limit. */
export function remainingBudget(holder: BudgetHolder, limits: SpendLimits): number | null {
  const limit = budgetLimit(holder, limits);
  if (limit <= 0) return null;
  return Math.max(limit - (holder.budget?.spentUsd ?? 0), MIN_BUDGET_USD);
}

/** Start counting from zero again. Takes effect in the next CLI process. */
export function grantBudget(holder: BudgetHolder): void {
  holder.budget = { ...holder.budget, spentUsd: 0, exhausted: undefined };
}

/** Grant a new budget if the last one ran out. For paths only a person can take. */
export function grantBudgetIfExhausted(holder: BudgetHolder): void {
  if (holder.budget?.exhausted) grantBudget(holder);
}

/**
 * `releaseRoutineResume`, plus what it means for the budget: the person who
 * takes over gets the session's own limit, counted from here, instead of what
 * the routine left. The running CLI still has the routine's.
 */
export function handOverToPerson(holder: BudgetHolder & Parameters<typeof releaseRoutineResume>[0], limits: SpendLimits): void {
  const before = budgetLimit(holder, limits);
  if (!releaseRoutineResume(holder) || budgetLimit(holder, limits) === before) return;
  grantBudget(holder);
  holder.budget = { ...holder.budget, respawnNeeded: true };
}

/**
 * Count the next total as a whole. For a new conversation, and for a resume
 * after a SIGKILL: the CLI saves its total when it exits, so then it continues
 * from zero or from an older save. In that last case the tally comes out too
 * high, which stops Claude early rather than late. A total below the last one
 * gives a restart away by itself, a higher one does not.
 */
export function expectTotalFromZero(holder: BudgetHolder): void {
  holder.budget = { ...holder.budget, lastTotalUsd: 0 };
}

/** Set the limit for this session, 0 for none. Counting starts at zero. */
export function overrideBudget(holder: BudgetHolder, limitUsd: number): void {
  holder.budget = { ...holder.budget, overrideUsd: limitUsd, spentUsd: 0, exhausted: undefined, respawnNeeded: true };
}

export function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/**
 * Add a turn's cost to the tally and note whether it ended on the budget.
 * Returns true the first time it did.
 */
export function recordSpend(session: Session, event: ClaudeEvent): boolean {
  const { subtype, total_cost_usd: total } = event as ClaudeEvent & { subtype?: string; total_cost_usd?: number };
  const budget: BudgetState = { ...session.budget };
  if (typeof total === 'number' && Number.isFinite(total)) {
    // No last total: a session from before this was tracked. Its total covers
    // its whole past, so this turn only sets the baseline.
    const last = budget.lastTotalUsd ?? total;
    // A total below the last one belongs to a conversation that started over.
    budget.spentUsd = (budget.spentUsd ?? 0) + (total >= last ? total - last : total);
    budget.lastTotalUsd = total;
  }
  const firstTime = subtype === 'error_max_budget_usd' && !budget.exhausted;
  if (firstTime) budget.exhausted = true;
  session.budget = budget;
  return firstTime;
}

/**
 * Tell the thread why Claude stopped. Mentions the owner, because the point is
 * that nobody may be looking, and is not subject to `lifecycle` visibility.
 */
export async function postBudgetReached(session: Session, limits: SpendLimits): Promise<void> {
  const f = session.platform.getFormatter();
  const limit = budgetLimit(session, limits);
  const intro = `${f.formatBold('Budget reached')} - ${f.formatUserMention(session.startedBy)}, `;
  // The limit changed while this CLI was running, so it stopped on the old one.
  const text = session.budget?.respawnNeeded
    ? `${intro}Claude stopped on the budget from before it was changed, possibly in the middle of its work. ` +
      `Send a message to continue with ${limit > 0 ? `a budget of ${formatUsd(limit)} at API prices` : 'no limit'}.`
    : intro + spentText(session, limit, f);
  await withErrorHandling(() => post(session, 'warning', text), { action: 'Post budget notice', session });
}

function spentText(session: Session, limit: number, f: PlatformFormatter): string {
  // The tally misses a turn that was killed; the CLI does not stop below the limit.
  const spent = Math.max(session.budget?.spentUsd ?? 0, limit);
  sessionLog(session).info(`💰 Budget reached: ${formatUsd(spent)} of ${formatUsd(limit)}`);
  return `Claude has used ${formatUsd(spent)} of the ${formatUsd(limit)} budget at API prices and stopped, ` +
    `possibly in the middle of its work. Send a message to continue with another ${formatUsd(limit)}, ` +
    `or change the limit with ${f.formatCode('!budget <amount>')}.`;
}
