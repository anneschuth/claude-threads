/**
 * RoutinesStore — persistence for scheduled routines (Claude Tag-style
 * recurring work: "every weekday at 9am, summarize open threads").
 *
 * Routines are scoped per platform instance (platformId ≈ one channel — the
 * same hard privacy boundary the memory store uses): a routine created on one
 * platform never fires on, or is visible from, another.
 *
 * Storage: YAML at ~/.config/claude-threads/routines.yaml, 0600 atomic
 * writes, versioned. Override path with CLAUDE_THREADS_ROUTINES_PATH.
 * Mutations serialize through an in-process mutex (single bot process owns
 * the file), mirroring MemoryStore.
 */

import { join } from 'path';
import { randomUUID } from 'crypto';
import { createLogger } from '../utils/logger.js';
import { singleLine } from '../utils/format.js';
import { PlatformListStore, STORES_CONFIG_DIR } from './platform-list-store.js';

const log = createLogger('routines');

const DEFAULT_FILE = join(STORES_CONFIG_DIR, 'routines.yaml');

/** Routines are disabled after this many consecutive failed runs. */
export const MAX_CONSECUTIVE_FAILURES = 3;

/** Hard cap default; overridable via limits.maxRoutines. */
export const DEFAULT_MAX_ROUTINES = 10;

export const SCHEDULE_PRESETS = ['hourly', 'daily', 'weekdays', 'weekly'] as const;
export type SchedulePreset = (typeof SCHEDULE_PRESETS)[number];

/**
 * A routine's schedule. Sub-hourly cadences are intentionally unrepresentable
 * (the presets are the floor), mirroring Claude Tag's hourly minimum.
 */
export interface RoutineSchedule {
  preset: SchedulePreset;
  /** "HH:MM" 24h local time in `timezone`. Required for all presets except hourly. */
  time?: string;
  /** ISO weekday 1 (Mon) – 7 (Sun). Required for weekly. */
  weekday?: number;
  /** IANA timezone the schedule is evaluated in, e.g. "Europe/Amsterdam". */
  timezone: string;
}

export type RoutineRunStatus = 'ok' | 'failed' | 'skipped';

/** What one fire came to. `reason` explains a skip in words a user can read. */
export interface RoutineFireOutcome {
  status: RoutineRunStatus | 'unauthorized';
  reason?: string;
}

/**
 * The existing session a routine resumes instead of starting a new one (#570).
 *
 * Bound to the SESSION, not the thread: a thread can host a different session
 * later (the old one stopped, someone started fresh), and that conversation
 * must not receive this routine's prompt. `claudeSessionId` identifies the
 * conversation; `!cd` and worktree switches replace that id inside the same
 * session, which `sessionStartedAt` survives. Either one matching, together
 * with the owner, means it is still the same session.
 */
export interface RoutineTarget {
  threadId: string;
  claudeSessionId: string;
  sessionStartedAt: string;
  owner: string;
}

export interface Routine {
  id: string;
  /** Short human name, shown in lists and as the routine thread's root post. */
  name: string;
  /** The task each run asks Claude to do. */
  prompt: string;
  schedule: RoutineSchedule;
  /**
   * Username the routine fires as. startSession re-gates this against the
   * platform allowlist at every fire — a creator who loses authorization
   * disables the routine (mirrors Claude Tag's "stops when creator removed").
   */
  createdBy: string;
  createdAt: string;
  enabled: boolean;
  /**
   * Whether each run must ask for per-action approval in-thread (interactive
   * permissions) even when the platform is configured `skipPermissions: true`.
   * Chosen explicitly by the human at creation. Routine prompts are
   * creator-authored (less exposed than watches), but the same posture applies
   * so an autonomous run is a deliberate choice. Optional for backward-compat;
   * `applyItemDefaults` fills the safe default (`true`) on read.
   */
  requireApproval?: boolean;
  /** Resume this session on each run. Absent: every run starts a new thread. */
  target?: RoutineTarget;
  lastRunAt?: string;
  lastRunStatus?: RoutineRunStatus;
  /**
   * Scheduled periods skipped in a row, counted once per period (the
   * scheduler retries every minute inside a firing window). Shown in
   * `!routines`, so a routine that never gets to run does not pass for a
   * working one.
   */
  consecutiveSkips?: number;
  lastSkippedAt?: string;
  /** Why the most recent scheduled period was skipped. */
  lastSkipReason?: string;
  consecutiveFailures: number;
}

/** Input for creating a routine; id/bookkeeping fields are filled in by the store. */
export type NewRoutine = Pick<Routine, 'name' | 'prompt' | 'schedule' | 'createdBy' | 'requireApproval' | 'target'>;

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** True when the value is a well-formed IANA timezone this runtime knows. */
export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate a schedule shape (defensively — schedules come from an LLM parse).
 * Returns an error string, or null when valid.
 */
export function validateSchedule(schedule: RoutineSchedule): string | null {
  if (!SCHEDULE_PRESETS.includes(schedule.preset)) {
    return `unknown preset "${String(schedule.preset)}" (expected ${SCHEDULE_PRESETS.join('/')})`;
  }
  if (!isValidTimezone(schedule.timezone)) {
    return `invalid timezone "${String(schedule.timezone)}"`;
  }
  if (schedule.preset === 'hourly') {
    return null; // time/weekday ignored
  }
  if (!schedule.time || !TIME_RE.test(schedule.time)) {
    return `invalid time "${String(schedule.time)}" (expected HH:MM, 24h)`;
  }
  if (schedule.preset === 'weekly') {
    const weekday = schedule.weekday;
    if (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
      return `invalid weekday "${String(weekday)}" (expected 1=Mon … 7=Sun)`;
    }
  }
  return null;
}

/** Human-readable schedule summary for lists and confirmation posts. */
export function describeSchedule(schedule: RoutineSchedule): string {
  const WEEKDAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  switch (schedule.preset) {
    case 'hourly':
      return `hourly (${schedule.timezone})`;
    case 'daily':
      return `daily at ${schedule.time} (${schedule.timezone})`;
    case 'weekdays':
      return `weekdays at ${schedule.time} (${schedule.timezone})`;
    case 'weekly':
      return `weekly on ${WEEKDAYS[schedule.weekday ?? 0] || '?'} at ${schedule.time} (${schedule.timezone})`;
  }
}

export class RoutinesStore extends PlatformListStore<Routine> {
  constructor(filePath?: string) {
    super('routines', DEFAULT_FILE, filePath ?? process.env.CLAUDE_THREADS_ROUTINES_PATH);
  }

  protected applyItemDefaults(r: Routine): void {
    r.enabled = r.enabled ?? true;
    r.consecutiveFailures = r.consecutiveFailures ?? 0;
    // Fail safe: a routine with no recorded posture requires approval.
    r.requireApproval = r.requireApproval ?? true;
  }

  protected warn(message: string): void {
    log.warn(message);
  }

  protected override onRemoved(platformId: string, routine: Routine): void {
    log.info(`Routine "${routine.name}" removed from ${platformId}`);
  }

  /**
   * Add a routine. Rejects (returns an error string) on invalid schedules or
   * when the platform is at `maxRoutines` — validation lives here so no
   * caller can bypass it.
   */
  async add(platformId: string, routine: NewRoutine, maxRoutines = DEFAULT_MAX_ROUTINES): Promise<{ ok: true; routine: Routine } | { ok: false; error: string }> {
    const result = await this.addItem(platformId, maxRoutines, 'routine', () => {
      const scheduleError = validateSchedule(routine.schedule);
      if (scheduleError) return scheduleError;
      // The name renders in lists, cards and fire announcements — collapse
      // to one line at the authoritative gate. The prompt is task text for
      // the fired session; multi-line stays legal there.
      const name = singleLine(routine.name).slice(0, 80);
      const prompt = routine.prompt.trim().slice(0, 2000);
      if (!name || !prompt) return 'name and prompt are required';
      return {
        ...routine,
        name,
        prompt,
        // Default to the safe posture unless the creator explicitly opted out.
        requireApproval: routine.requireApproval ?? true,
        id: randomUUID().slice(0, 8),
        createdAt: new Date().toISOString(),
        enabled: true,
        consecutiveFailures: 0,
      };
    });
    if (!result.ok) return result;
    log.info(`Routine "${result.item.name}" created on ${platformId} by @${result.item.createdBy}`);
    return { ok: true, routine: result.item };
  }

  /** Merge a partial update into one routine. Returns the updated routine or undefined. */
  override update(platformId: string, id: string, patch: Partial<Pick<Routine, 'enabled' | 'requireApproval' | 'lastRunAt' | 'lastRunStatus' | 'consecutiveFailures' | 'consecutiveSkips' | 'lastSkippedAt' | 'lastSkipReason'>>): Promise<Routine | undefined> {
    return super.update(platformId, id, patch);
  }
}
