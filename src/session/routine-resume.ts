/**
 * The posture a session carries while a routine, not a person, is driving it.
 *
 * A thread-targeted routine (#570) resumes a paused session that a human
 * started. For that run the session is `unattended`, like any other scheduled
 * run. Unlike those, it has a normal life to return to, so the marker records
 * what to go back to.
 *
 * WHEN IT COMES OFF: a message from a human in the thread releases it, and
 * nothing else does. A 🔄 reaction, a bot restart or the end of the run leaves
 * it in place. After the release the session is attended again in full,
 * including end-of-session distillation over the whole history, the routine
 * turns included. That is deliberate: a routine's prompt is written by the
 * session owner and confirmed with a 👍. A watch fires on channel content
 * anyone can post, which is why watch-fired sessions stay unattended (and
 * undistilled) for good, and why `wasUnattended` exists: a routine that
 * resumes a watch-fired session must not launder it into an attended one.
 */
export interface RoutineResumeState {
  /**
   * This run must ask for approval per action, whatever the platform's mode.
   * Kept apart from `forceInteractivePermissions`, which is the user's own
   * sticky `!permissions` choice and must survive the run untouched.
   */
  forceInteractive: boolean;
  /** The session's `unattended` value before the first routine took over. */
  wasUnattended: boolean;
}

/** The fields shared by the live `Session` and its `PersistedSession` record. */
interface PostureHolder {
  unattended?: boolean;
  routineResume?: RoutineResumeState;
}

/**
 * Hand a routine-driven session back to people. Call it wherever a human
 * message is about to reach Claude, after the authorization gate. Returns true
 * when there was something to release.
 *
 * On a live session this lifts the bot-side gates at once (memory writes,
 * proposals, distillation). The running CLI keeps the permission mode and tool
 * list it was launched with until its next respawn, because those cannot
 * change in a live process.
 */
export function releaseRoutineResume(holder: PostureHolder): boolean {
  if (!holder.routineResume) return false;
  // Explicit `false`, never undefined: a missing flag on a persisted record is
  // read as "old data" and falls back to a guess from the first prompt.
  holder.unattended = holder.routineResume.wasUnattended;
  holder.routineResume = undefined;
  return true;
}
