/**
 * Base Platform Client
 *
 * Abstract base class that provides shared functionality for all platform
 * client implementations. This eliminates ~400-500 lines of duplicated code
 * between Mattermost and Slack clients.
 *
 * Shared functionality:
 * - Connection state management (isConnected, isIntentionalDisconnect, isReconnecting)
 * - Heartbeat monitoring for dead connection detection
 * - Reconnection with exponential backoff
 * - User allowlist checking
 * - Interactive post creation pattern
 *
 * Platform-specific functionality (implemented by subclasses):
 * - API request methods (different rate limiting, error handling)
 * - Event handling (WebSocket vs Socket Mode)
 * - User lookup strategies
 * - Message normalization
 */

import { EventEmitter } from 'events';
import { wsLogger, createLogger } from '../utils/logger.js';
import { DEFAULT_RECONNECT_POLICY, type ReconnectPolicy } from '../config/reconnect-policy.js';
import type { PlatformClient } from './client.js';
import type {
  PlatformUser,
  PlatformPost,
  PlatformFile,
  ThreadMessage,
} from './types.js';
import type { PlatformFormatter } from './formatter.js';
import type { McpServerConfig } from '../config/mcp-servers.js';
import type { UserIdentities, UserIds } from './user-identity.js';

const log = createLogger('base-client');

/**
 * MCP configuration returned by getMcpConfig().
 * Extended by platform-specific configs.
 */
export interface BaseMcpConfig {
  type: string;
  url: string;
  token: string;
  channelId: string;
  allowedUsers: string[];
  /** Which account each username with rights belongs to (see user-identity.ts). */
  userIds?: UserIds;
  /** Operator-declared MCP servers for the `--mcp-config` blob (resolved at startup). */
  mcpServers?: Record<string, McpServerConfig>;
  /** Pass `--strict-mcp-config` (opt-in; see PlatformInstanceConfig). */
  strictMcpConfig?: boolean;
  /** Allow the account's claude.ai connectors (default off; see PlatformInstanceConfig). */
  claudeAiConnectors?: boolean;
  /** Offer the ✅ allow-all reaction (see PlatformInstanceConfig). */
  allowAllReaction?: boolean;
  /** Per-channel working directory (see PlatformInstanceConfig.workingDir). */
  workingDir?: string;
  /** Per-channel extra directories (see PlatformInstanceConfig.additionalDirectories). */
  additionalDirectories?: string[];
}

/**
 * Abstract base class for platform clients.
 *
 * Provides shared implementation for:
 * - Heartbeat monitoring
 * - Reconnection logic
 * - User allowlist
 * - Interactive post creation
 */
export abstract class BasePlatformClient extends EventEmitter implements PlatformClient {
  /**
   * Force-close a WebSocket and resolve when it is fully down (or after a
   * 1s safety timeout if the close handshake hangs). Strips all listeners
   * first and installs a one-shot close watcher. Shared by both clients'
   * forceCloseConnection() — the bodies were byte-identical copies.
   */
  protected closeSocket(ws: { readyState: number; close(): void; onopen: unknown; onmessage: unknown; onerror: unknown; onclose: unknown } | null): Promise<void> {
    if (!ws) return Promise.resolve();

    // Remove existing listeners; we install a one-shot close watcher below.
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;

    const CLOSED = 3; // WebSocket.CLOSED
    const OPEN = 1; // WebSocket.OPEN
    const CONNECTING = 0; // WebSocket.CONNECTING

    if (ws.readyState === CLOSED) {
      ws.onclose = null;
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      const done = () => {
        ws.onclose = null;
        resolve();
      };
      ws.onclose = done;
      // Safety: don't wait forever if the close handshake hangs.
      setTimeout(done, 1000);
      if (ws.readyState === OPEN || ws.readyState === CONNECTING) {
        try {
          ws.close();
        } catch {
          done();
        }
      }
    });
  }

  // ============================================================================
  // Identity (from PlatformClient interface)
  // ============================================================================

  abstract readonly platformId: string;
  abstract readonly platformType: string;
  abstract readonly displayName: string;

  // ============================================================================
  // Shared State
  // ============================================================================

  protected allowedUsers: string[] = [];
  private identities?: UserIdentities;
  protected botName: string = '';

  // Connection state
  protected isIntentionalDisconnect = false;
  protected isReconnecting = false;

  // Heartbeat monitoring
  protected heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  protected lastMessageAt = Date.now();
  protected readonly HEARTBEAT_INTERVAL_MS = 30000; // Check every 30s
  protected readonly HEARTBEAT_TIMEOUT_MS = 60000; // Reconnect if no message for 60s

  // Reconnection
  protected reconnectAttempts = 0;
  protected maxReconnectAttempts = 10;
  protected reconnectDelay = 1000;
  protected reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  /** What to do when the attempts run out. See ReconnectPolicy. */
  protected reconnectPolicy: ReconnectPolicy = DEFAULT_RECONNECT_POLICY;
  /**
   * A `retry` cool-down is waiting. Tracked explicitly because
   * `scheduleReconnect()` clears the pending timer at the top: without this,
   * any second trigger during the wait would replace the 60s cool-down with a
   * 1s attempt-1 backoff and the promised wait would silently evaporate.
   * Slack reaches that naturally — a close before `hello` both fires
   * `onConnectionClosed()` and rejects `connect()`, whose catch schedules
   * again (Codex review).
   */
  private cooldownActive = false;
  /**
   * `reconnect-exhausted` has been emitted for the current round. With
   * `exit` the attempt counter is deliberately NOT reset, so every later
   * trigger would otherwise re-enter the exhausted branch and ask for
   * shutdown again — and Slack produces two triggers per round on its own
   * (CodeRabbit review). Cleared when a new round begins.
   */
  private exhaustedEmitted = false;
  /**
   * How long `retry` waits before starting a fresh round of attempts. Long
   * enough not to hammer a provider that is genuinely down, short enough that
   * a laptop coming back from a tunnel reconnects without anyone noticing.
   */
  protected readonly RECONNECT_COOLDOWN_MS = 60000;

  // ============================================================================
  // Abstract Methods (must be implemented by subclasses)
  // ============================================================================

  /**
   * Connect to the platform.
   */
  abstract connect(): Promise<void>;

  /**
   * Get the bot's own user info.
   */
  abstract getBotUser(): Promise<PlatformUser>;

  /**
   * Get a user by their ID.
   */
  abstract getUser(userId: string): Promise<PlatformUser | null>;

  /**
   * Get a user by their username.
   */
  abstract getUserByUsername(username: string): Promise<PlatformUser | null>;

  /**
   * Create a new post/message.
   */
  abstract createPost(message: string, threadId?: string): Promise<PlatformPost>;

  /**
   * Update an existing post/message.
   */
  abstract updatePost(postId: string, message: string): Promise<PlatformPost>;

  /**
   * Get a post by ID.
   */
  abstract getPost(postId: string): Promise<PlatformPost | null>;

  /**
   * Delete a post.
   */
  abstract deletePost(postId: string): Promise<void>;

  /**
   * Add a reaction to a post.
   */
  abstract addReaction(postId: string, emojiName: string): Promise<void>;

  /**
   * Remove a reaction from a post.
   */
  abstract removeReaction(postId: string, emojiName: string): Promise<void>;

  /**
   * Pin a post to the channel.
   */
  abstract pinPost(postId: string): Promise<void>;

  /**
   * Unpin a post from the channel.
   */
  abstract unpinPost(postId: string): Promise<void>;

  /**
   * Get all pinned posts in the channel.
   */
  abstract getPinnedPosts(): Promise<string[]>;

  /**
   * Get platform-specific message size limits.
   */
  abstract getMessageLimits(): { maxLength: number; hardThreshold: number };

  /**
   * Get thread history (messages in a thread).
   */
  abstract getThreadHistory(
    threadId: string,
    options?: { limit?: number; excludeBotMessages?: boolean }
  ): Promise<ThreadMessage[]>;

  /**
   * Check if a message mentions the bot.
   */
  abstract isBotMentioned(message: string): boolean;

  /**
   * Extract the prompt from a message (remove bot mention).
   */
  abstract extractPrompt(message: string): string;

  /**
   * Send typing indicator.
   */
  abstract sendTyping(threadId?: string): void;

  /**
   * Drop any indicator `sendTyping` put up. Defaults to nothing, which is
   * correct for platforms whose indicator expires on its own.
   */
  clearTyping(_threadId?: string): void {
    // Intentionally empty — see the interface.
  }

  /**
   * Get a clickable link to a thread.
   */
  abstract getThreadLink(threadId: string, lastMessageId?: string, lastMessageTs?: string): string;

  /**
   * Permalink to one specific post. Default builds it from the post ID via
   * getThreadLink's `lastMessageId` slot, which is correct for Mattermost-style
   * `/pl/{id}` links. Slack overrides this (its permalinks are ts-based).
   */
  getPostPermalink(post: PlatformPost): string {
    return this.getThreadLink(post.rootId || post.id, post.id);
  }

  /**
   * Get MCP config for permission server.
   */
  abstract getMcpConfig(): BaseMcpConfig;

  /**
   * Get the platform-specific markdown formatter.
   */
  abstract getFormatter(): PlatformFormatter;

  /**
   * Download a file attachment (optional).
   */
  abstract downloadFile(fileId: string): Promise<Buffer>;

  /**
   * Get file metadata (optional).
   */
  abstract getFileInfo(fileId: string): Promise<PlatformFile>;

  /**
   * Force close the connection (called by heartbeat when connection is dead).
   * Subclasses should close their WebSocket/connection here. Returns a Promise
   * that resolves when the close has fully propagated; production callers may
   * fire-and-forget, but tests should await it to avoid bot-restart races.
   */
  protected abstract forceCloseConnection(): Promise<void>;

  /**
   * Recover messages that were posted while disconnected.
   */
  protected abstract recoverMissedMessages(): Promise<void>;

  // ============================================================================
  // Shared Implementations
  // ============================================================================

  /** From here on, usernames with rights are tied to the accounts behind them. */
  useIdentities(identities: UserIdentities): void {
    this.identities = identities;
  }

  /** The username of an account, as the rest of the bot should know it. */
  protected knownUsername(userId: string, currentUsername: string): string {
    return this.identities?.resolve(userId, currentUsername) ?? currentUsername;
  }

  protected userIds(): UserIds | undefined {
    return this.identities?.snapshot();
  }

  grantRights(usernames: Iterable<string>): void {
    this.identities?.grant(usernames);
  }

  /**
   * Check if a username is in the allowed users list.
   * If no allowlist is configured, allows all users.
   */
  isUserAllowed(username: string): boolean {
    if (this.allowedUsers.length === 0) {
      // If no allowlist configured, allow all
      return true;
    }
    return this.allowedUsers.includes(username);
  }

  /**
   * Get the bot's mention name.
   */
  getBotName(): string {
    return this.botName;
  }

  /**
   * Create a post with reaction options for user interaction.
   *
   * This is a common pattern for interactive posts that need user response
   * via reactions (e.g., approval prompts, questions, permission requests).
   *
   * `onPostCreated` fires as soon as the post exists and BEFORE the option
   * reactions are added. Adding the options costs one API round trip each, so
   * the post is visible — and reactable — for the whole of that window. A
   * caller that only learns the post id from the returned promise cannot
   * route a reaction that lands inside it: the session registry's post index
   * would still be missing the id and `findByPost` drops the event with no
   * retry and no fallback. Registering in the callback closes that window.
   */
  async createInteractivePost(
    message: string,
    reactions: string[],
    threadId?: string,
    onPostCreated?: (post: PlatformPost) => void
  ): Promise<PlatformPost> {
    const post = await this.createPost(message, threadId);

    // Let the caller start routing reactions on this post before the options
    // exist — a fast user can beat our own addReaction calls.
    onPostCreated?.(post);

    // Add each reaction option, continuing even if some fail
    for (const emoji of reactions) {
      try {
        await this.addReaction(post.id, emoji);
      } catch (err) {
        log.warn(`Failed to add reaction ${emoji}: ${err}`);
      }
    }

    return post;
  }

  /**
   * Disconnect from the platform.
   *
   * Returns a Promise that resolves when the underlying socket has fully
   * closed. Production callers may fire-and-forget (the Promise rejects
   * cleanly with no listeners), but tests should `await` to avoid the next
   * `connect()` racing a still-bound prior session on the same bot token.
   *
   * Subclasses can override but must preserve the await-able semantics.
   */
  disconnect(): Promise<void> {
    wsLogger.info('Disconnecting (intentional)');
    this.isIntentionalDisconnect = true;
    this.stopHeartbeat();
    // Cancel any pending reconnect, including a `retry` cool-down: its timer
    // would otherwise hold the event loop open through shutdown and then
    // reconnect a client that was deliberately closed (Gemini review).
    this.clearReconnectTimer();
    // A platform that was disabled must not replay what it missed when it is
    // enabled again, whether or not the socket happened to be reconnecting.
    this.isReconnecting = false;
    // From here emit() delivers nothing (see below), so an in-flight
    // 'message' handler the websocket queued just before close cannot still
    // trigger startSession on a half-shut-down bot.
    return this.forceCloseConnection();
  }

  /**
   * Deliver nothing while the client is intentionally disconnected.
   *
   * Critical for integration tests: without it, back-to-back
   * startTestBot/bot.stop sees the previous bot's listener still react to the
   * next test's @mention, producing two concurrent sessions on the same
   * Mattermost bot token (visible in CI as a "Session started" log
   * immediately followed by another from a different bot, two mock-claude
   * pids, and downstream test failures).
   *
   * The listeners stay attached. They are added once, at startup, and a
   * platform that is disabled and enabled again in the terminal UI reuses this
   * client: detaching them here left it connected and deaf until a restart.
   */
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (this.isIntentionalDisconnect) return false;
    return super.emit(event, ...args);
  }

  /**
   * Prepare for reconnection after intentional disconnect.
   * Resets the intentional disconnect flag and reconnect attempts
   * so that connect() will work again.
   */
  prepareForReconnect(): void {
    wsLogger.debug('Preparing for reconnect (resetting intentional disconnect flag)');
    this.isIntentionalDisconnect = false;
    this.reconnectAttempts = 0;
    this.exhaustedEmitted = false;
  }

  /**
   * Send a request the server answers immediately (platform-specific). The
   * reply must flow through the normal message path so it updates
   * lastMessageAt. Default: no probe (heartbeat relies on organic traffic).
   */
  protected sendHeartbeatProbe(): void {}

  /**
   * Start heartbeat monitoring to detect dead connections.
   * If no activity is detected for HEARTBEAT_TIMEOUT_MS, forces a reconnect.
   */
  protected startHeartbeat(): void {
    this.stopHeartbeat(); // Clear any existing
    this.lastMessageAt = Date.now();

    this.heartbeatInterval = setInterval(() => {
      const silentFor = Date.now() - this.lastMessageAt;

      // If no message received for too long, connection is dead
      if (silentFor > this.HEARTBEAT_TIMEOUT_MS) {
        log.warn(`Connection dead (no activity for ${Math.round(silentFor / 1000)}s), reconnecting...`);
        this.stopHeartbeat();
        // Don't just close - actually trigger reconnection!
        // forceCloseConnection() removes the onclose handler, so we must call scheduleReconnect() explicitly
        this.scheduleReconnect();
        return;
      }

      // A quiet channel produces no traffic at all, which is indistinguishable
      // from a dead socket. Ask the server for something cheap; its reply
      // counts as activity, so only a socket that really stopped answering
      // trips the timeout above.
      // Half the interval, not the full one: the first tick lands a few ms
      // short of INTERVAL and would skip the probe, and the next tick then
      // trips TIMEOUT (= 2 × INTERVAL) by the same few ms.
      if (silentFor >= this.HEARTBEAT_INTERVAL_MS / 2) {
        this.sendHeartbeatProbe();
      }
      wsLogger.debug(`Heartbeat check (last activity ${Math.round(silentFor / 1000)}s ago)`);
    }, this.HEARTBEAT_INTERVAL_MS);
  }

  /**
   * Set what happens when reconnection attempts run out. Called by each
   * platform's constructor from its resolved config.
   */
  setReconnectPolicy(policy: ReconnectPolicy): void {
    this.reconnectPolicy = policy;
  }

  /** Cancel a pending reconnect, cool-down included. */
  clearReconnectTimer(): void {
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.cooldownActive = false;
  }

  /**
   * Stop heartbeat monitoring.
   */
  protected stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  /**
   * Schedule a reconnection with exponential backoff.
   * Can be overridden by subclasses to add platform-specific behavior.
   */
  protected scheduleReconnect(): void {
    // Already cooling down: let it finish rather than restarting the backoff.
    if (this.cooldownActive) return;

    // Clear any existing reconnect timeout to prevent duplicate attempts
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      // A dead socket with a live process is a zombie nobody can see: the
      // supervisor keeps the unit "active" while no events ever arrive, and
      // the user just sees a bot that stopped answering (#500). Returning
      // quietly, as this used to, is the one unacceptable outcome.
      if (this.reconnectPolicy === 'exit') {
        // The decision to end the process is not this class's to make: one
        // platform's dead socket must not kill sessions on healthy platforms,
        // and `process.exit` here would skip the graceful path entirely.
        // `index.ts` owns it.
        if (!this.exhaustedEmitted) {
          this.exhaustedEmitted = true;
          log.error(
            `${this.platformId}: reconnection attempts exhausted — handing over for supervisor restart`
          );
          this.emit('reconnect-exhausted', this.platformId);
        }
        return;
      }

      // `retry`: recover without a supervisor. Reset and start a fresh round
      // after a cool-down rather than giving up.
      log.error(
        `${this.platformId}: reconnection attempts exhausted — retrying in ${Math.round(this.RECONNECT_COOLDOWN_MS / 1000)}s`
      );
      this.reconnectAttempts = 0;
      this.cooldownActive = true;
      this.reconnectTimeout = setTimeout(() => {
        this.reconnectTimeout = null;
        this.cooldownActive = false;
        this.scheduleReconnect();
      }, this.RECONNECT_COOLDOWN_MS);
      return;
    }

    // Clean up any existing connection before reconnecting
    // This is critical for recovery after long idle periods where the socket may be stale
    this.forceCloseConnection();

    // Mark that we're reconnecting (to trigger message recovery)
    this.isReconnecting = true;

    this.reconnectAttempts++;
    const delay = this.reconnectDelay * Math.pow(2, this.reconnectAttempts - 1);
    wsLogger.info(`Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts})`);
    this.emit('reconnecting', this.reconnectAttempts);

    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      // Check if disconnect was called while we were waiting
      if (this.isIntentionalDisconnect) {
        wsLogger.debug('Skipping reconnect: intentional disconnect was called');
        return;
      }
      this.connect().catch((err) => {
        wsLogger.error(`Reconnection failed: ${err}`);
        // Auto-retry: schedule another reconnect attempt on failure
        this.scheduleReconnect();
      });
    }, delay);
  }

  /**
   * Handle successful connection.
   * Call this from connect() after authentication is complete.
   */
  protected onConnectionEstablished(): void {
    // Drop any pending reconnect — a `retry` cool-down most of all. The socket
    // is up; letting that timer fire would call scheduleReconnect(), which
    // force-closes before reconnecting, so recovering from an outage would
    // kill the connection that recovered it (CodeRabbit review).
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    // A round that ended in a live socket: a later death is news again.
    this.exhaustedEmitted = false;
    this.startHeartbeat();
    this.emit('connected');

    // Recover missed messages after reconnection
    if (this.isReconnecting) {
      this.recoverMissedMessages().catch((err) => {
        log.warn(`Failed to recover missed messages: ${err}`);
      });
    }
    this.isReconnecting = false;
  }

  /**
   * Handle connection closed.
   * Call this from WebSocket onclose handler.
   */
  protected onConnectionClosed(): void {
    this.stopHeartbeat();
    this.emit('disconnected');

    // Only reconnect if this wasn't an intentional disconnect
    if (!this.isIntentionalDisconnect) {
      wsLogger.debug('Scheduling reconnect...');
      this.scheduleReconnect();
    } else {
      wsLogger.debug('Intentional disconnect, not reconnecting');
    }
  }

  /**
   * Update last message timestamp (call on every incoming message).
   */
  protected updateLastMessageTime(): void {
    this.lastMessageAt = Date.now();
  }
}
