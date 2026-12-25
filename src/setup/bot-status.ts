/**
 * What the running bot leaves behind for `setup` and `doctor`, which run in
 * another process: that it connected, and when Claude last answered someone.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { stateHome } from '../utils/state-home.js';

export interface BotStatus {
  pid: number;
  /** Platform ids that connected when the bot started. */
  connected: string[];
  /** ISO time of the last answered turn a person started, per platform id. */
  lastAnswer: Record<string, string>;
}

const statusPath = () => join(stateHome(), '.config', 'claude-threads', 'bot-status.json');

/** Often enough for setup and doctor, without a disk write for every turn. */
const ANSWER_INTERVAL_MS = 5_000;

let current: BotStatus | undefined;

export function readBotStatus(): BotStatus | undefined {
  try {
    const status = JSON.parse(readFileSync(statusPath(), 'utf8')) as Partial<BotStatus>;
    return typeof status.pid === 'number'
      ? { pid: status.pid, connected: status.connected ?? [], lastAnswer: status.lastAnswer ?? {} }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Never throws: a full disk must not take a working bot down over this. */
function write(): void {
  try {
    mkdirSync(dirname(statusPath()), { recursive: true, mode: 0o700 });
    writeFileSync(statusPath(), JSON.stringify(current), { mode: 0o600 });
  } catch { /* setup and doctor then report that the bot did not say it is ready */ }
}

/** Called once the bot listens. Answers from earlier runs are kept. */
export function recordConnected(connected: string[]): void {
  current = { pid: process.pid, connected, lastAnswer: readBotStatus()?.lastAnswer ?? {} };
  write();
}

/** Does nothing in a process that never called `recordConnected`, such as a test. */
export function recordAnswer(platformId: string, now: Date = new Date()): void {
  if (!current) return;
  const last = current.lastAnswer[platformId];
  if (last && now.getTime() - Date.parse(last) < ANSWER_INTERVAL_MS) return;
  current.lastAnswer[platformId] = now.toISOString();
  write();
}
