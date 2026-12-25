/**
 * How a lifecycle notice reaches the thread (#606).
 *
 * `lifecycle` (lifecycle-visibility.ts) decides WHETHER a notice is wanted;
 * `lifecycleDelivery` decides its shape. On a fleet of bots sharing one
 * workspace, a single restart drops a near-identical notice into every open
 * thread, each one a push notification, and teams want different amounts of
 * that.
 *
 * - `post` — a new post, exactly as before. Nothing here runs: the create is
 *   called and its result returned untouched.
 * - `dedup` — no new post when the bot's last post in the thread already shows
 *   the same notice. That post is rewritten to the new text in place (an edit
 *   notifies nobody) and becomes the anchor instead, so it never reads stale:
 *   "Session idle" refreshed to "No output for a while", a resume notice back
 *   to "Bot shutting down".
 * - `reaction` — an emoji on the bot's last post instead of a new post. A
 *   reaction notifies nobody. When that last post is a notice the bot had to
 *   post itself (nothing to react to at the time), it is refreshed in place
 *   like `dedup` instead, so its text and emoji never disagree.
 *
 * Two invariants:
 *
 * 1. The abnormal exit (`[Exited: <code>]`) never comes through here. It is a
 *    failure report, and a session that died must not look like one that
 *    finished.
 * 2. The post a notice lands on is returned as the anchor, and every caller
 *    stores it as `lifecyclePostId` exactly as it stores a new post. That is
 *    the field `findByPostId` matches, so a 🔄 on the deduped or reacted-to
 *    post resumes the session.
 *
 * The anchor of a reaction is usually Claude's own reply, so its text must
 * never be rewritten. `updateLifecycleNotice` covers the in-place edits (idle
 * warning → timed out, shutdown → resumed): on such an anchor it swaps the
 * emoji instead of editing.
 */

import type { LifecycleDelivery } from '../config/presentation.js';
import type { PlatformPost } from '../platform/index.js';
import { removeReaction } from '../operations/post-helpers/index.js';
import { createLogger } from '../utils/logger.js';
import { createSessionLog } from '../utils/session-log.js';
import type { LifecyclePost } from './lifecycle-visibility.js';
import type { Session } from './types.js';

const sessionLog = createSessionLog(createLogger('lifecycle'));

/**
 * Every lifecycle notice except the abnormal exit and the stalled turn, which
 * always post: an edit or a reaction notifies nobody, and being noticed is all
 * those two are for.
 */
export type LifecycleNoticeKind = Exclude<LifecyclePost, 'abnormal-exit' | 'stalled'>;

/**
 * The bot's latest lifecycle notice in a thread. Only tracked for `dedup` and
 * `reaction`, so `post` persists exactly what it always did.
 */
export interface LifecycleNotice {
  /** The post that shows the notice, or carries it as a reaction. */
  postId: string;
  kind: LifecycleNoticeKind;
  /** Carried as a reaction: the post's text is not ours to edit. */
  reaction: boolean;
  /**
   * Still the last post in the thread. Cleared by any other post there:
   * `SessionManager.noteThreadPost` sees every new reply over the platform
   * socket (users, other bots, the bot's own, the MCP child's), and
   * `updateLastMessage` clears it at once for the bot's own posts, before
   * their echo arrives. Posts made while the bot is down are not seen.
   */
  trailing: boolean;
}

/**
 * None of these is a reaction control (emoji.ts): the bot's own reaction must
 * not read as a 🔄 resume, a ⏸️ interrupt or a ❌ cancel, and a user clicking
 * it must not trigger one either. All exist on Slack and Mattermost.
 */
export const LIFECYCLE_REACTION_EMOJI: Record<LifecycleNoticeKind, string> = {
  'idle-warning': 'hourglass_flowing_sand',
  'timed-out': 'alarm_clock',
  paused: 'zzz',
  shutdown: 'electric_plug',
  resumed: 'sunrise',
};

/**
 * Whether a thread already shows `next` when its last bot notice is `shown`.
 *
 * A shutdown post exists to be rewritten into the resume notice when the bot
 * comes back, so after a restart the thread reads "Session resumed". The next
 * restart's shutdown notice is the start of that same post again. Without
 * this, back to back restarts (the case #606 is about) would never dedup.
 */
function showsSameNotice(shown: LifecycleNoticeKind, next: LifecycleNoticeKind): boolean {
  const restartNotice = (kind: LifecycleNoticeKind) => (kind === 'shutdown' ? 'resumed' : kind);
  return restartNotice(shown) === restartNotice(next);
}

async function react(
  session: Session,
  postId: string,
  kind: LifecycleNoticeKind,
  replacing?: LifecycleNoticeKind,
): Promise<boolean> {
  // Already up: adding it again is an error on Slack (`already_reacted`),
  // which would read as a failure and fall back to posting.
  if (replacing === kind) return true;
  const emoji = LIFECYCLE_REACTION_EMOJI[kind];
  try {
    await session.platform.addReaction(postId, emoji);
  } catch (err) {
    sessionLog(session).warn(`Lifecycle reaction on ${postId} failed: ${err}`);
    return false;
  }
  const previous = replacing && LIFECYCLE_REACTION_EMOJI[replacing];
  if (previous && previous !== emoji) await removeReaction(session, postId, previous);
  return true;
}

/**
 * Deliver a NEW lifecycle notice. `create` makes the post the way the call
 * site always did; it is what runs under `post`, and the fallback when there
 * is nothing to dedup against or react to. `refresh` rewrites a post the bot
 * made to this notice's text, for `dedup` and for `reaction`'s fallback post;
 * it throws when the edit fails.
 *
 * Returns the post now anchoring the notice — the caller stores it as
 * `lifecyclePostId` — or null when nothing does.
 */
export async function deliverLifecycleNotice(
  session: Session,
  delivery: LifecycleDelivery,
  kind: LifecycleNoticeKind,
  create: () => Promise<PlatformPost | undefined | null>,
  refresh: (postId: string) => Promise<unknown>,
): Promise<{ id: string } | null> {
  if (delivery === 'post') return (await create()) ?? null;

  const last = session.lifecycleNotice?.trailing ? session.lifecycleNotice : undefined;
  // A notice the bot posted itself, not one carried as a reaction on someone
  // else's text: ours to refresh.
  const own = last && !last.reaction ? last : undefined;

  // Under `reaction` that post is the fallback of an earlier notice. An emoji
  // on it would sit next to the old text, so its text is refreshed instead.
  if (own && (delivery === 'reaction' || showsSameNotice(own.kind, kind))) {
    try {
      await refresh(own.postId);
      own.kind = kind;
      sessionLog(session).debug(`Lifecycle ${kind} refreshed onto ${own.postId}`);
      return { id: own.postId };
    } catch (err) {
      sessionLog(session).warn(`Lifecycle ${kind} refresh of ${own.postId} failed, posting instead: ${err}`);
    }
  }

  if (delivery === 'reaction' && !own) {
    // The bot's last post: the notice it already carries if nothing came
    // after it, otherwise the last post the session made this run. Neither is
    // known after a restart until the bot posts again; then it posts. A fresh
    // target must be a reply or a status post: on a question, a plan or a
    // prompt the reactions are the answers.
    const fresh = last ? undefined : session.lastMessageId;
    const target = last?.postId
      ?? (fresh && session.messageManager?.isReactionAnchor(fresh) ? fresh : undefined);
    const replacing = last?.kind;
    const lastBefore = session.lastMessageId;
    if (target && (await react(session, target, kind, replacing))) {
      // A reply posted while the reaction was in flight already ends the thread.
      const trailing = session.lastMessageId === lastBefore;
      session.lifecycleNotice = { postId: target, kind, reaction: true, trailing };
      return { id: target };
    }
  }

  const created = await create();
  if (!created) return null;
  session.lifecycleNotice = { postId: created.id, kind, reaction: false, trailing: true };
  return created;
}

/**
 * Rewrite the notice the thread already has (`lifecyclePostId`) to `kind`.
 * `edit` is the call site's own update. When the anchor carries the notice as
 * a reaction its text is someone else's message, so the emoji is swapped and
 * the text left alone.
 *
 * When that swap fails, the old emoji would keep showing a state the session
 * has left (⏳ on a session that timed out), so the notice is posted with
 * `create` instead and the old emoji taken down. Returns the post anchoring
 * the notice now: `lifecyclePostId` unchanged, the new post, or null when the
 * swap failed and nothing could be posted.
 */
export async function updateLifecycleNotice(
  session: Session,
  kind: LifecycleNoticeKind,
  edit: () => Promise<unknown>,
  create: () => Promise<PlatformPost | undefined | null>,
): Promise<{ id: string } | null> {
  const anchor = session.lifecyclePostId ? { id: session.lifecyclePostId } : null;
  const notice = session.lifecycleNotice;
  const anchored = notice !== undefined && notice.postId === session.lifecyclePostId;
  if (anchored && notice.reaction) {
    if (!(await react(session, notice.postId, kind, notice.kind))) {
      await removeReaction(session, notice.postId, LIFECYCLE_REACTION_EMOJI[notice.kind]);
      const created = await create();
      if (!created) {
        session.lifecycleNotice = undefined;
        return null;
      }
      session.lifecycleNotice = { postId: created.id, kind, reaction: false, trailing: true };
      sessionLog(session).debug(`Lifecycle ${kind} posted as ${created.id}: reaction swap failed`);
      return created;
    }
  } else {
    await edit();
  }
  if (anchored) notice.kind = kind;
  return anchor;
}
