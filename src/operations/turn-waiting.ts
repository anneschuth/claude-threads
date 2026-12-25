/**
 * Turn-waiting marker (docs/turn-marker-spec.md): tells an integration that a
 * turn is blocked on a human decision, and when that stops being true.
 *
 * `opened` stamps the prompt post with `claude_threads_turn_waiting`;
 * `resolved` replaces that with `claude_threads_turn_resumed`. Replacing is
 * not optional: Slack keeps a message's metadata when `chat.update` leaves the
 * field out, so the edit that shows the outcome would otherwise leave the post
 * marked as waiting forever.
 *
 * The open prompts are tracked whether or not markers are written, because the
 * bot also needs to know that a permission prompt is pending (the MCP child
 * posts those and reports them over the decision bridge).
 */

import {
  TURN_COMPLETE_PAYLOAD_VERSION,
  TURN_RESUMED_EVENT_TYPE,
  TURN_WAITING_EVENT_TYPE,
} from '../config/turn-marker.js';
import type { PromptKind, PromptOption, PromptOutcome } from '../mcp/decision-bridge.js';
import type { PlatformClient } from '../platform/index.js';
import type { PostMetadata } from '../platform/types.js';
import type { Logger } from '../utils/logger.js';

/** Labels come from Claude's questions; keep the payload well under Slack's metadata cap. */
const MAX_LABEL_CHARS = 150;
/** How long past its own deadline a permission prompt still counts as open. */
const EXPIRY_GRACE_MS = 10_000;

export interface OpenedPrompt {
  kind: PromptKind;
  options: PromptOption[];
  /** The post's current text; Slack needs it re-sent to attach metadata. */
  text: string;
  /** Epoch ms after which the prompt answers itself. Omitted when it waits indefinitely. */
  expiresAt?: number;
}

interface TrackedPrompt extends OpenedPrompt {
  turn: number;
}

export interface TurnWaitingOptions {
  platform: PlatformClient;
  sessionId: string;
  /** Write markers. When false the prompts are tracked and nothing is sent. */
  enabled: boolean;
  /** Number the turn in progress will carry in its `turn_complete` marker. */
  currentTurn: () => number;
  logger: Logger;
}

export class TurnWaitingTracker {
  private readonly open = new Map<string, TrackedPrompt>();
  /**
   * Last write per post. A fast answer arrives while the `opened` write is
   * still in flight; without ordering that write could land last and put the
   * prompt text and the waiting marker back on an answered post.
   */
  private readonly writes = new Map<string, Promise<void>>();

  constructor(private readonly options: TurnWaitingOptions) {}

  /** A prompt post went up. Returns when its marker is written; callers need not wait. */
  opened(postId: string, prompt: OpenedPrompt): Promise<void> {
    const turn = this.options.currentTurn();
    this.open.set(postId, { ...prompt, turn });
    return this.write(postId, prompt.text, {
      event_type: TURN_WAITING_EVENT_TYPE,
      event_payload: {
        v: TURN_COMPLETE_PAYLOAD_VERSION,
        session: this.options.sessionId,
        turn,
        kind: prompt.kind,
        options: prompt.options.map((o) => ({ ...o, label: o.label.slice(0, MAX_LABEL_CHARS) })),
        ...(prompt.expiresAt === undefined ? {} : { expires_at: prompt.expiresAt }),
      },
    });
  }

  /**
   * The prompt no longer waits. `text` is what the post should read from now
   * on. Works for a post this process never saw open: a question answered
   * after a bot restart still carries the marker from before it.
   */
  resolved(postId: string, kind: PromptKind, text: string, outcome: PromptOutcome): Promise<void> {
    const turn = this.open.get(postId)?.turn ?? this.options.currentTurn();
    this.open.delete(postId);
    return this.write(postId, text, {
      event_type: TURN_RESUMED_EVENT_TYPE,
      event_payload: {
        v: TURN_COMPLETE_PAYLOAD_VERSION,
        session: this.options.sessionId,
        turn,
        kind,
        outcome,
      },
    });
  }

  /** The MCP child that was waiting on these prompts is gone; nothing can answer them. */
  cancelPermissionPrompts(): void {
    for (const [postId, prompt] of [...this.open]) {
      if (prompt.kind === 'permission') void this.resolved(postId, 'permission', prompt.text, 'cancelled');
    }
  }

  /** Whether a permission prompt is waiting for a reaction right now. */
  hasOpenPermissionPrompt(now: number = Date.now()): boolean {
    for (const prompt of this.open.values()) {
      if (prompt.kind !== 'permission') continue;
      // A lost "closed" line must not make the session look blocked forever.
      if (prompt.expiresAt === undefined || now <= prompt.expiresAt + EXPIRY_GRACE_MS) return true;
    }
    return false;
  }

  private write(postId: string, text: string, metadata: PostMetadata): Promise<void> {
    if (!this.options.enabled) return Promise.resolve();
    const previous = this.writes.get(postId) ?? Promise.resolve();
    const running = previous
      .then(async () => { await this.options.platform.updatePost(postId, text, { metadata }); })
      .catch((err) => {
        this.options.logger.warn(`${metadata.event_type} marker failed on ${postId}: ${err}`);
      })
      .finally(() => {
        if (this.writes.get(postId) === running) this.writes.delete(postId);
      });
    this.writes.set(postId, running);
    return running;
  }
}
