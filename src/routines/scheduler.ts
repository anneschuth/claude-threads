/**
 * RoutineScheduler — fires stored routines on their schedule.
 *
 * Due-ness is computed from the routine's WALL-CLOCK time in its own
 * timezone (via Intl), never from precomputed next-run timestamps — that
 * sidesteps DST arithmetic entirely: "daily at 09:00 Europe/Amsterdam" means
 * whatever instant 09:00 local is that day, on both sides of a DST switch.
 *
 * Double-fire and missed-fire protection is period anchoring: a routine
 * fires at most once per period (hour/day/week), tracked by comparing the
 * period key of `now` against the period key of `lastRunAt`. A window missed
 * entirely (bot down past the tolerance) is skipped, not back-filled —
 * documented v1 policy.
 *
 * The tick loop mirrors SessionMonitor (src/operations/monitor/handler.ts):
 * constructed by SessionManager, started in initialize(), stopped on
 * shutdown. All effects go through injected callbacks so the class is fully
 * unit-testable without a bot.
 */

import { createLogger } from '../utils/logger.js';
import {
  MAX_CONSECUTIVE_FAILURES,
  type Routine,
  type RoutinesStore,
  type RoutineFireOutcome,
} from '../persistence/routines-store.js';
import { recordFireOutcome } from '../persistence/fire-outcome.js';

const log = createLogger('routines');

const DEFAULT_INTERVAL_MS = 60 * 1000;

/**
 * A firing window stays open this long after the scheduled minute. Wide
 * enough to survive tick jitter and short pauses; period anchoring prevents
 * a second fire inside the same period regardless of the window width.
 */
export const FIRE_WINDOW_MS = 5 * 60 * 1000;

/** Wall-clock parts of an instant in a given IANA timezone. */
export interface LocalParts {
  year: number;
  month: number;   // 1-12
  day: number;     // 1-31
  hour: number;    // 0-23
  minute: number;  // 0-59
  isoWeekday: number; // 1 (Mon) – 7 (Sun)
}

const WEEKDAY_TO_ISO: Record<string, number> = {
  Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7,
};

/** Decompose an instant into wall-clock parts in `timeZone`. */
export function getLocalParts(date: Date, timeZone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) {
    parts[p.type] = p.value;
  }
  return {
    year: parseInt(parts.year, 10),
    month: parseInt(parts.month, 10),
    day: parseInt(parts.day, 10),
    // Intl may render midnight as "24" with hour12: false ("h24" quirk).
    hour: parseInt(parts.hour, 10) % 24,
    minute: parseInt(parts.minute, 10),
    isoWeekday: WEEKDAY_TO_ISO[parts.weekday] ?? 0,
  };
}

/**
 * The period key an instant belongs to for a schedule: at most one fire per
 * key. Hour-granular for hourly, day-granular otherwise (weekly is also
 * day-granular — the weekday gate makes at most one qualifying day per week).
 */
export function periodKey(routine: Routine, date: Date): string {
  const p = getLocalParts(date, routine.schedule.timezone);
  const day = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  return routine.schedule.preset === 'hourly' ? `${day}T${String(p.hour).padStart(2, '0')}` : day;
}

/**
 * Whether the routine's firing window is open at `now` (ignores lastRunAt).
 */
export function isInFireWindow(routine: Routine, now: Date): boolean {
  const { schedule } = routine;
  const p = getLocalParts(now, schedule.timezone);

  if (schedule.preset === 'hourly') {
    return p.minute * 60 * 1000 < FIRE_WINDOW_MS;
  }

  if (schedule.preset === 'weekdays' && (p.isoWeekday < 1 || p.isoWeekday > 5)) return false;
  if (schedule.preset === 'weekly' && p.isoWeekday !== schedule.weekday) return false;

  const [hh, mm] = (schedule.time ?? '00:00').split(':').map((s) => parseInt(s, 10));
  const nowMs = (p.hour * 60 + p.minute) * 60 * 1000;
  const schedMs = (hh * 60 + mm) * 60 * 1000;
  if (nowMs >= schedMs && nowMs - schedMs < FIRE_WINDOW_MS) return true;

  // DST spring-forward: a scheduled time inside the skipped hour (e.g. 02:30
  // Europe/Amsterdam on the last Sunday of March) is never rendered by the
  // wall clock, so the check above stays false all day. If the wall clock
  // jumped OVER the scheduled time within the last window-span, the window is
  // open now: fire at the first minutes after the gap. Same-day guard keeps
  // this from bleeding across midnight into the previous day's schedule.
  const prev = getLocalParts(new Date(now.getTime() - FIRE_WINDOW_MS), schedule.timezone);
  const sameDay = prev.year === p.year && prev.month === p.month && prev.day === p.day;
  const prevMs = (prev.hour * 60 + prev.minute) * 60 * 1000;
  return sameDay && prevMs < schedMs && nowMs >= schedMs;
}

/**
 * True when the routine should fire now: enabled, window open, and not
 * already fired in this period.
 */
export function isRoutineDue(routine: Routine, now: Date): boolean {
  if (!routine.enabled) return false;
  if (!isInFireWindow(routine, now)) return false;
  if (routine.lastRunAt) {
    const last = new Date(routine.lastRunAt);
    if (!Number.isNaN(last.getTime()) && periodKey(routine, last) === periodKey(routine, now)) {
      return false;
    }
  }
  return true;
}

/**
 * Bookkeeping for a skipped scheduled fire. A skip does not anchor the period,
 * so the scheduler retries every minute until the window closes; the streak
 * must grow once per period, not once per retry.
 */
function skipPatch(routine: Routine, now: Date, reason: string | undefined): Partial<Pick<Routine, 'consecutiveSkips' | 'lastSkippedAt' | 'lastSkipReason'>> {
  const last = routine.lastSkippedAt ? new Date(routine.lastSkippedAt) : undefined;
  const alreadyCounted = last !== undefined && !Number.isNaN(last.getTime()) &&
    periodKey(routine, last) === periodKey(routine, now);
  return {
    lastSkippedAt: now.toISOString(),
    lastSkipReason: reason ?? 'unknown',
    consecutiveSkips: (routine.consecutiveSkips ?? 0) + (alreadyCounted ? 0 : 1),
  };
}

export interface RoutineSchedulerOptions {
  store: RoutinesStore;
  /** Platform ids to scan each tick (only connected/registered platforms). */
  listPlatformIds(): string[];
  /** Per-platform feature toggle. */
  isRoutinesEnabled(platformId: string): boolean;
  /**
   * Fire one routine. Returns the run outcome; throwing counts as 'failed'.
   * 'skipped' (e.g. MAX_SESSIONS reached) does not advance the period anchor
   * or the failure counter — the routine retries within its window.
   * 'unauthorized' disables the routine (creator lost authorization).
   */
  fireRoutine(platformId: string, routine: Routine): Promise<RoutineFireOutcome>;
  /** Post a channel notice when a routine is auto-disabled. Best-effort. */
  notifyDisabled(platformId: string, routine: Routine, reason: string): Promise<void>;
  intervalMs?: number;
}

export class RoutineScheduler {
  private readonly opts: RoutineSchedulerOptions;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(opts: RoutineSchedulerOptions) {
    this.opts = opts;
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  start(): void {
    if (this.timer) return;
    // Floating promises MUST catch: an unhandled rejection here (e.g. an fs
    // error surfacing through a store write) would take down the whole bot
    // process. Same guard as SessionMonitor's runCheck().catch.
    const safeTick = () => this.tick(new Date()).catch((err) => {
      log.error(`Routine scheduler tick failed: ${(err as Error).message}`);
    });
    this.timer = setInterval(safeTick, this.intervalMs);
    // Immediate first pass: a restart that lands inside a firing window must
    // not lose the window to interval alignment (the first interval tick can
    // land just after the window closes).
    void safeTick();
    log.debug(`Routine scheduler started (interval: ${this.intervalMs / 1000}s)`);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One scheduler pass. Public for tests and for `!routines run` reuse. */
  async tick(now: Date): Promise<void> {
    if (this.ticking) return; // a slow tick must not overlap the next
    this.ticking = true;
    try {
      for (const platformId of this.opts.listPlatformIds()) {
        if (!this.opts.isRoutinesEnabled(platformId)) continue;
        for (const routine of this.opts.store.list(platformId)) {
          if (!isRoutineDue(routine, now)) continue;
          await this.fire(platformId, routine, now);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Fire one routine and record the outcome. Shared by the tick loop and the
   * manual `!routines run` path (manual runs pass `anchorPeriod: false` so
   * they never consume the scheduled fire of the current period).
   */
  async fire(platformId: string, routine: Routine, now: Date, anchorPeriod = true): Promise<RoutineFireOutcome> {
    let outcome: RoutineFireOutcome;
    try {
      outcome = await this.opts.fireRoutine(platformId, routine);
    } catch (err) {
      log.warn(`Routine "${routine.name}" (${platformId}) failed: ${(err as Error).message}`);
      outcome = { status: 'failed' };
    }
    const { status, reason } = outcome;
    if (status === 'skipped') {
      log.info(`Routine "${routine.name}" (${platformId}) skipped: ${reason ?? 'no reason given'}`);
    }

    // Shared state machine (recordFireOutcome) — it also guarantees the
    // bookkeeping never throws out of fire(): a store-write failure would
    // otherwise propagate into the scheduler's floating tick promise — or
    // the `!routines run` command path — and an unhandled rejection kills
    // the whole bot process. `counted: false` for manual runs: three manual
    // retries of a broken routine must not auto-disable it, and a manual
    // success must not mask scheduled failures that should disable it.
    await recordFireOutcome({
      status,
      counted: anchorPeriod,
      consecutiveFailures: routine.consecutiveFailures,
      maxConsecutiveFailures: MAX_CONSECUTIVE_FAILURES,
      createdBy: routine.createdBy,
      runNoun: 'runs',
      disableUnauthorized: () => this.opts.store.update(platformId, routine.id, { enabled: false, lastRunStatus: 'failed' }),
      recordStatusOnly: (s) => this.opts.store.update(platformId, routine.id, {
        lastRunStatus: s,
        // Manual runs leave the skip streak alone, like the failure streak.
        ...(s === 'skipped' && anchorPeriod ? skipPatch(routine, now, reason) : {}),
      }),
      recordCounted: (s, failures) => this.opts.store.update(platformId, routine.id, {
        lastRunAt: now.toISOString(),
        lastRunStatus: s,
        consecutiveFailures: failures,
        consecutiveSkips: 0,
      }),
      disable: () => this.opts.store.update(platformId, routine.id, { enabled: false }),
      notifyDisabled: (reason) => this.opts.notifyDisabled(platformId, routine, reason),
      logError: (message) => log.error(`Routine "${routine.name}" (${platformId}) bookkeeping failed: ${message}`),
    });
    return outcome;
  }
}
