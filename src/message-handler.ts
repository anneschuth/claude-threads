/**
 * Message Handler Module
 *
 * Extracted from index.ts to allow reuse in both the main bot and integration tests.
 * This ensures tests exercise the actual bot logic, not a duplicate.
 */

import { mayResumeSession, sessionAllowedUserSet } from './session/authorization.js';
import type { PlatformFormatter } from './platform/formatter.js';
import type { PlatformClient, PlatformPost, PlatformUser } from './platform/index.js';
import type { SessionManager } from './session/index.js';
import {
  parseCommand,
  parseCommandWithRemainder,
  COMMAND_REGISTRY,
} from './commands/index.js';
import { executeCommand, handleDynamicSlashCommand, isDynamicSlashCommand } from './commands/executor.js';
import type { CommandExecutorContext } from './commands/types.js';
import { managePullRequests, requestMessageApproval } from './operations/commands/index.js';
import type { InitialSessionOptions, Session } from './session/types.js';
import { logSilentError } from './utils/error-handler/index.js';
import { dcmThreadId, resolveAckReaction, resolveDirectChannelMode, type DirectChannelModeConfig } from './platform/utils.js';
import { auditLog } from './persistence/audit-log.js';
import { createLogger } from './utils/logger.js';
import { shouldPostResumeRefusal } from './session/refusal-limiter.js';

const ackLog = createLogger('ack');

/**
 * Commands the paused-session branch may answer without a live session.
 *
 * Deliberately an explicit list rather than `worksInFirstMessage`: that flag
 * means "may appear before a session exists", which is a different question.
 * `!worktree remove` / `cleanup` / `off` carry it and still call
 * active-session-only methods — dispatched in a paused thread they find
 * nothing, do nothing, and report success.
 *
 * Every entry here has to produce its answer from something other than a
 * session: the command registry, the changelog, the account pool.
 */
const PAUSED_SAFE_COMMANDS: ReadonlySet<string> = new Set(['help', 'release-notes', 'usage']);

/**
 * Machine-generated status posts from claude-threads itself (any instance,
 * any version). When several bots share a server, one bot's status output
 * must never read as a request to another — a refusal that @-mentioned a
 * fellow bot once produced an unbounded two-bot loop (#491). Matching is
 * anchored to the exact emoji + phrase shapes the bot emits (with either
 * platform's bold markers), so a human message that merely *starts* with one
 * of these emoji still gets through.
 */
const BOLD = String.raw`(?:\*{1,2}|_{1,2})?`;
const STATUS_POST_PATTERNS: RegExp[] = [
  // Authorization refusals — the addressee may render as @name, `name`, or a
  // raw <@U…> token depending on platform and version.
  //
  // `\S+?` is lazy deliberately (#551): greedy `\S+` made this quadratic,
  // because every message that is NOT a refusal forces the engine to retry the
  // `\s+`/`\S+` split at every position before failing. This runs on every
  // inbound message on the event loop, so a single long token cost ~150 ms at
  // Mattermost's 16k post limit and 3.7 s at 80k. Lazy matches exactly the
  // same strings — the addressee is one whitespace-free token — in ~0 ms.
  //
  // Measured under JSC (Bun), which is what we ship on. V8 optimizes the
  // greedy form away, so re-measuring this under Node shows nothing — that is
  // the engine hiding it, not the problem being absent.
  /^⚠️\s+\S+? is not authorized\b/u,
  new RegExp(`^⚠️\\s+${BOLD}Too busy${BOLD} -`, 'u'),
  // Keep in sync with cleanupIdleSessions in src/session/idle.ts: a
  // stalled or decision-blocked turn reports differently from a genuinely
  // idle one (#548), and every variant must stay invisible to other bots.
  new RegExp(`^⏱️\\s+${BOLD}Session (?:timed out|idle)${BOLD}`, 'u'),
  new RegExp(`^⏱️\\s+${BOLD}Session stopped responding${BOLD} - no output for `, 'u'),
  new RegExp(`^⏱️\\s+${BOLD}Session still waiting${BOLD} for a reply - `, 'u'),
  new RegExp(`^⏱️\\s+${BOLD}No output for a while${BOLD} - a turn is still running;`, 'u'),
  new RegExp(`^🛑\\s+${BOLD}Session cancelled${BOLD}`, 'u'),
  new RegExp(`^🔴\\s+${BOLD}EMERGENCY SHUTDOWN${BOLD}`, 'u'),
  new RegExp(`^🔄\\s+${BOLD}Session resumed${BOLD}`, 'u'),
];

/**
 * Whether a message is one of claude-threads' own status posts (#491).
 * Exported for tests.
 */
export function isClaudeThreadsStatusPost(message: string): boolean {
  const trimmed = message.trim();
  return STATUS_POST_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Logger interface for message handler
 */
export interface MessageHandlerLogger {
  error(message: string): void;
  debug?(message: string): void;
}

/**
 * Options for message handler
 */
export interface MessageHandlerOptions {
  platformId: string;
  logger?: MessageHandlerLogger;
  /**
   * Called when !kill command is executed. In production this calls process.exit(0).
   * In tests this can just disconnect without exiting.
   */
  onKill?: (username: string) => void | Promise<void>;
  /**
   * Direct channel mode (DCM): the whole channel is one session. All messages
   * route to the synthetic `dcm:<platformId>` session key regardless of which
   * thread they were posted in. Accepts the raw config value (shorthand
   * boolean or options object); defaults are applied here. See
   * `PlatformInstanceConfig.directChannelMode`.
   */
  directChannelMode?: DirectChannelModeConfig;
}

/**
 * Read receipt: acknowledge a message the bot has ACCEPTED for processing
 * with an instant reaction. Unlike the typing indicator this is persistent,
 * so users in busy channels see at a glance that their message landed —
 * including messages queued behind an in-flight session start, which
 * otherwise produce no visible signal until Claude responds.
 * Fire-and-forget: a failed reaction must never block message handling.
 */
function ackReceipt(client: PlatformClient, postId: string): void {
  const emoji = resolveAckReaction(client.ackReaction);
  if (!emoji) return;
  void Promise.resolve(client.addReaction(postId, emoji)).catch((err) => {
    // Typically a nonexistent custom emoji name — visible at debug level so a
    // typo in the config is diagnosable, while a flaky reaction stays silent.
    ackLog.debug(`ack reaction '${emoji}' failed on ${postId}: ${err}`);
  });
}

/**
 * The user a message opens by addressing, when that user is NOT the bot —
 * i.e. a human-to-human side conversation the bot must stay out of.
 * Understands both mention syntaxes: plain '@name' (Mattermost, and typed
 * names on Slack) and Slack's raw '<@U0…>' / '<@U0…|label>' forms — the raw
 * form is what Slack actually delivers, so matching only '@name' silently
 * disabled this guard on Slack. Returns the mentioned identifier, or null
 * when the message doesn't open with a mention, opens by addressing the
 * bot, or mentions the bot ANYWHERE — '@bob can you review? @bot summarize'
 * explicitly asks the bot and must reach it (parity with the DCM
 * new-session guard's isBotMentioned exemption).
 */
function leadingOtherUserMention(client: PlatformClient, message: string): string | null {
  if (client.isBotMentioned(message)) return null;
  const trimmed = message.trim();
  const named = trimmed.match(/^@([\w.-]+)/);
  if (named) {
    return named[1].toLowerCase() === client.getBotName().toLowerCase() ? null : named[1];
  }
  // The raw token form exists only on Slack. Mattermost never produces it,
  // so a literal '<@…>' there (pasted Slack output) is ordinary text, not
  // an address — matching it would silently drop real follow-ups.
  if (client.platformType !== 'slack') return null;
  const raw = trimmed.match(/^<@([A-Z0-9]+)(?:\|[^>]*)?>/i);
  if (raw) {
    return raw[1];
  }
  return null;
}

/** A message, with what every step of handling it needs. */
interface IncomingMessage {
  client: PlatformClient;
  session: SessionManager;
  post: PlatformPost;
  user: PlatformUser | null;
  username: string;
  message: string;
  threadRoot: string;
  platformId: string;
  formatter: PlatformFormatter;
  dcm: ReturnType<typeof resolveDirectChannelMode>;
  logger?: MessageHandlerLogger;
  onKill?: MessageHandlerOptions['onKill'];
}

/**
 * Handle an incoming message from a platform. Both the main bot and the
 * integration tests use this.
 */
export async function handleMessage(
  client: PlatformClient,
  session: SessionManager,
  post: PlatformPost,
  user: PlatformUser | null,
  options: MessageHandlerOptions
): Promise<void> {
  const { platformId, logger, onKill } = options;
  const dcm = resolveDirectChannelMode(options.directChannelMode);
  const username = user?.username || 'unknown';
  const message = post.message;
  // In DCM every message in the channel — top-level or inside any thread —
  // belongs to the one channel session, so the session key is the synthetic
  // per-platform id instead of the post's own thread root.
  const threadRoot = dcm.enabled ? dcmThreadId(platformId) : (post.rootId || post.id);
  const incoming: IncomingMessage = {
    client, session, post, user, username, message, threadRoot, platformId,
    formatter: client.getFormatter(), dcm, logger, onKill,
  };

  try {
    // Another claude-threads instance's status output is machine output,
    // never a request — dropping it here breaks bot-to-bot loops (#491)
    // regardless of which refusal or notice shape triggered them.
    if (isClaudeThreadsStatusPost(message)) {
      logger?.debug?.(`Ignoring claude-threads status post from @${username}`);
      return;
    }

    const lowerMessage = message.trim().toLowerCase();
    if (
      lowerMessage === '!kill' ||
      (client.isBotMentioned(message) && client.extractPrompt(message).toLowerCase() === '!kill')
    ) {
      return await killEverything(incoming);
    }

    const activeSession = session.registry.find(platformId, threadRoot);
    if (activeSession) return await continueSession(incoming, activeSession);

    if (session.registry.getPersistedByThreadId(threadRoot, platformId) !== undefined) {
      return await handleInPausedThread(incoming);
    }

    await handleWithoutSession(incoming);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    logger?.error(`Error handling message: ${errorMessage}`);
    // Try to notify user if possible
    try {
      await client.createPost(`⚠️ An error occurred: ${errorMessage}`, threadRoot);
    } catch (postErr) {
      logSilentError('error-notification-post', postErr);
    }
  }
}

/** `!kill`: tell every open thread, stop all sessions and end the bot. */
async function killEverything(incoming: IncomingMessage): Promise<void> {
  const { client, session, username, threadRoot, platformId, formatter, logger, onKill } = incoming;

  if (!client.isUserAllowed(username)) {
    await client.createPost(`⛔ Only authorized users can use ${formatter.formatCode('!kill')}`, threadRoot);
    return;
  }
  auditLog(platformId, {
    threadId: threadRoot,
    actor: username,
    kind: 'command',
    tool: 'kill',
  });
  // Post confirmation to the channel where !kill was issued
  const activeCount = session.registry.size;
  try {
    await client.createPost(
      `🔴 ${formatter.formatBold('EMERGENCY SHUTDOWN')} initiated by ${formatter.formatUserMention(username)} - killing ${activeCount} active session${activeCount !== 1 ? 's' : ''}`,
      threadRoot
    );
  } catch (err) {
    logSilentError('kill-confirmation-post', err);
  }

  // Notify all other active sessions before killing
  for (const { platform, platformId: pid, threadId } of session.registry.getAll()) {
    if (pid === platformId && threadId === threadRoot) continue; // Skip the thread where we already posted
    // Each thread gets its notice from its own platform. A mention only
    // means something on the platform the command came from.
    const fmt = platform.getFormatter();
    const by = pid === platformId ? fmt.formatUserMention(username) : fmt.formatCode(username);
    try {
      await platform.createPost(`🔴 ${fmt.formatBold('EMERGENCY SHUTDOWN')} by ${by}`, threadId);
    } catch (err) {
      logSilentError('kill-notify-session', err);
    }
  }
  logger?.error(`EMERGENCY SHUTDOWN initiated by @${username}`);
  await session.killAllSessions();
  client.disconnect();
  // Call the kill callback (production calls process.exit, tests just return)
  await onKill?.(username);
}

/** What the message says to the bot, without the mention. */
function contentFor(client: PlatformClient, message: string): string {
  return client.isBotMentioned(message) ? client.extractPrompt(message) : message.trim();
}

/** A message in a thread with a running session. */
async function continueSession(incoming: IncomingMessage, activeSession: Session): Promise<void> {
  const { client, session, post, user, username, message, threadRoot, platformId, formatter } = incoming;

  // A message opening by addressing someone else is a side conversation:
  // track it (if from an approved user) and don't interrupt Claude.
  const sideMentionActive = leadingOtherUserMention(client, message);
  if (sideMentionActive) {
    if (session.isUserAllowedInSession(threadRoot, username, platformId)) {
      session.addSideConversation(activeSession, {
        fromUser: username,
        mentionedUser: sideMentionActive,
        message: message,
        timestamp: new Date(),
        postId: post.id,
      });
    }
    return; // Side conversation, don't interrupt
  }

  const content = contentFor(client, message);

  // Parse command using shared parser
  const parsed = parseCommand(content);
  if (parsed) {
    const isAllowed = session.isUserAllowedInSession(threadRoot, username, platformId);

    // Build executor context
    const ctx: CommandExecutorContext = {
      session: activeSession,
      threadId: threadRoot,
      username,
      client,
      sessionManager: session,
      formatter,
      isAllowed,
      files: post.metadata?.files,
    };

    // Try unified command executor
    const result = await executeCommand(parsed.command, parsed.args, ctx);
    if (result.handled) {
      return;
    }

    // Handle dynamic slash commands (from Claude CLI's init event)
    const defaultPassthroughCommands = new Set(['context', 'cost', 'compact']);
    const availableCommands = activeSession.availableSlashCommands ?? defaultPassthroughCommands;

    if (isDynamicSlashCommand(parsed.command, availableCommands)) {
      const dynamicResult = await handleDynamicSlashCommand(parsed.command, parsed.args, ctx);
      if (dynamicResult.handled) {
        return;
      }
    }

    // Kill is handled earlier in the code, so we just return
    if (parsed.command === 'kill') {
      return;
    }

    // Unknown command - don't treat as regular message
    return;
  }

  // Check for pending worktree prompt - treat message as branch name response.
  // This runs BEFORE the quiet-mode gate below: a pending interactive prompt
  // means the bot just asked the user for a branch name, so their plain reply
  // (typically without an @mention) is clearly directed at the bot and must be
  // consumed even in quiet mode. Mirrors how commands bypass the gate.
  if (activeSession.pendingWorktreePrompt) {
    // Only session owner can respond
    if (session.isUserAllowedInSession(threadRoot, username, platformId)) {
      const handled = await session.handleWorktreeBranchResponse(
        activeSession,
        content,
        username,
        post.id
      );
      if (handled) return;
    }
  }

  // Quiet mode (#402): when the session opts into "respond only when
  // mentioned", a non-command reply that doesn't @mention the bot is a side
  // conversation between users — ignore it so it doesn't interrupt Claude.
  // Commands and pending worktree-prompt responses are already handled above
  // and so always work, including `!mentions off` to leave quiet mode.
  if (activeSession.respondOnlyWhenMentioned && !client.isBotMentioned(message)) {
    return;
  }

  // Check if user is allowed in this session
  if (!session.isUserAllowedInSession(threadRoot, username, platformId)) {
    // Request approval for their message
    if (content) await requestMessageApproval(activeSession, username, content, session.getContext());
    return;
  }

  // Get any attached files (images)
  const files = post.metadata?.files;

  if (content || files?.length) {
    ackReceipt(client, post.id);
    await session.sendFollowUp(activeSession, content, files, username, user?.displayName);
  }
}

/** A message in a thread whose session is paused. */
async function handleInPausedThread(incoming: IncomingMessage): Promise<void> {
  const { client, session, post, username, message, threadRoot, platformId, formatter } = incoming;

  // A message opening by addressing someone else is a side conversation.
  if (leadingOtherUserMention(client, message)) {
    return; // Side conversation, don't interrupt
  }

  const content = contentFor(client, message);

  // Commands do not wake the session: !stop should cancel, not resume
  const parsed = parseCommand(content);
  if (parsed) return handlePausedCommand(incoming, parsed);

  // Check if user may wake the paused session. The 🔄 reaction goes through
  // the same gate in reaction-router.ts.
  const persistedSession = session.getPersistedSession(threadRoot, platformId);
  if (persistedSession) {
    if (!mayResumeSession({ username, platform: client, state: { ...persistedSession, threadId: threadRoot } })) {
      // Not allowed - could request approval but that would require the
      // session to be active. The refusal deliberately does NOT @-mention
      // the refused user (inline code reads the same to a human and
      // notifies nobody) and is rate-limited per (thread, user): a message
      // whose purpose is "stop talking to me" must not be the one shape
      // guaranteed to wake another bot into replying (#491).
      if (shouldPostResumeRefusal(platformId, threadRoot, username)) {
        await client.createPost(
          `⚠️ ${formatter.formatCode(username)} is not authorized to resume this session`,
          threadRoot
        );
      }
      return;
    }
  }

  // Quiet mode (#402, fix #410): a session that opted into "respond only
  // when mentioned" keeps that setting while paused. A plain reply that
  // doesn't @mention the bot must not silently resume the session — the
  // persisted flag survives the idle pause, so honor it here just like the
  // active-session gate above. Commands (incl. !stop) are handled earlier
  // and so still bypass this gate.
  if (persistedSession?.respondOnlyWhenMentioned && !client.isBotMentioned(message)) {
    return;
  }

  // Get any attached files (images)
  const files = post.metadata?.files;

  if (content || files?.length) {
    ackReceipt(client, post.id);
    await session.resumePausedSession(threadRoot, content, files, username, platformId);
  }
}

/** A command in a paused thread. Always consumed, also when it cannot run. */
async function handlePausedCommand(
  incoming: IncomingMessage,
  parsed: NonNullable<ReturnType<typeof parseCommand>>,
): Promise<void> {
  const { client, session, post, username, threadRoot, platformId, formatter, logger } = incoming;

  if (parsed.command === 'stop') {
    // Clean up the paused session instead of resuming it
    const persistedSession = session.getPersistedSession(threadRoot, platformId);
    if (persistedSession) {
      const allowedUsers = sessionAllowedUserSet(persistedSession);
      if (allowedUsers.has(username) || client.isUserAllowed(username)) {
        auditLog(platformId, {
          threadId: threadRoot,
          actor: username,
          kind: 'command',
          tool: 'stop',
          detail: 'paused session cancelled',
        });
        session.cancelPausedSession(threadRoot, platformId);
        await client.createPost(
          `🛑 ${formatter.formatBold('Session cancelled')} by ${formatter.formatUserMention(username)}`,
          threadRoot
        );
      }
    }
    return;
  }

  // Every other command is consumed here. In silence, it was the wrong
  // default for the commands that need no session at all: `!help` above
  // all, which is exactly what someone reaches for when a thread has
  // stopped answering — and which answered with nothing, making a stuck
  // thread look like a dead bot.
  //
  // ⚠️ Gated on the platform allowlist FIRST, mirroring the new-session
  // path, which checks `isUserAllowed` before it reaches the executor.
  // Without this, the paused branch would be the one place a
  // non-allowlisted user could run first-message commands — and
  // `worksInFirstMessage` is not a synonym for harmless: it covers
  // `!worktree list` and `!worktree switch`, which post repository
  // branches and absolute paths. Several handlers never consult
  // `ctx.isAllowed` themselves, so passing it is not a substitute for
  // refusing here.
  if (!client.isUserAllowed(username)) {
    logger?.debug?.(
      `!${parsed.command} from unauthorized @${username} in paused thread ${threadRoot} — dropped`
    );
    return;
  }

  if (parsed.command === 'budget') {
    await session.handlePausedBudgetCommand(threadRoot, platformId, username, parsed.args);
    return;
  }

  // Belongs to the thread, not to the session: a pull request is often
  // still followed when its session has timed out. Not in the set below,
  // because it is no first-message command.
  if (parsed.command === 'pr') {
    await managePullRequests(platformId, threadRoot, parsed.args, username, session.getContext());
    return;
  }

  // ⚠️ An explicit allowlist, NOT `worksInFirstMessage`. The two are not
  // the same question: `worksInFirstMessage` means "can appear before a
  // session exists", and `!worktree remove` / `cleanup` / `off` qualify
  // while still calling active-session-only methods. Dispatched here they
  // would find no session, do nothing, and return `handled: true` — a
  // silent no-op that also skips the diagnostic log below, which is the
  // exact failure this branch is being fixed for.
  //
  // These three answer from nothing: help renders the registry,
  // release-notes reads the changelog, usage probes the account pool.
  if (!PAUSED_SAFE_COMMANDS.has(parsed.command)) {
    logger?.debug?.(
      `!${parsed.command} from @${username} needs an active session; thread ${threadRoot} is paused — dropped`
    );
    return;
  }

  const immediateCtx: CommandExecutorContext = {
    threadId: threadRoot,
    username,
    client,
    sessionManager: session,
    formatter,
    isAllowed: true, // refused above; every handler here has cleared the allowlist
    files: post.metadata?.files,
  };
  const immediate = await executeCommand(parsed.command, parsed.args, immediateCtx);
  if (immediate.handled) return;

  // Consumed, but never silently: a command that vanishes with no reply
  // and no log is indistinguishable from a bot that has stopped
  // receiving events, and sends whoever is debugging it down the wrong
  // path entirely.
  logger?.debug?.(
    `!${parsed.command} from @${username} needs an active session; thread ${threadRoot} is paused — dropped`
  );
}

/** A message in a thread without a session: start one, or leave it to the watches. */
async function handleWithoutSession(incoming: IncomingMessage): Promise<void> {
  const { client, session, post, user, username, message, threadRoot, platformId, formatter, dcm } = incoming;

  // New session requires @mention — except in DCM with the default
  // `respondTo: all_messages`, where every channel message is implicitly
  // addressed to the bot (the channel is the session). With
  // `respondTo: mention` the DCM session also starts only on a mention.
  const mentionRequired = !dcm.enabled || dcm.respondTo === 'mention';
  if (mentionRequired && !client.isBotMentioned(message)) {
    // The bot is about to ignore this message — the one moment event
    // triggers (watches) evaluate it. Fire-and-forget: evaluation must
    // never delay or break message handling. Session and paused-session
    // threads returned above, so a fired session's own thread can never
    // re-trigger a watch. Watches are inert in DCM: every message in a DCM
    // channel routes to the synthetic channel-session key (line ~94), so a
    // session fired on the message's REAL thread root would be unreachable
    // — replies and !stop in its thread would never route to it.
    if (!dcm.enabled) {
      // A voice note reaches here as an empty string with a file beside it.
      // Transcribe first, so a watch on "deploy" fires when someone SAYS
      // deploy — the transcript is user input like any typed message and
      // goes through the same path, rather than around it. Returns '' fast
      // unless this platform has watches and transcription enabled and the
      // post actually carries audio.
      // ⚠️ Allowlist FIRST, and this gate is about money rather than
      // secrecy. Evaluating a watch is free, so the line below has always
      // run for anyone in the channel; transcribing is a paid call to an
      // external vendor. Without this, any member of an invited channel —
      // allowlisted or not — could drop a hundred voice notes and spend the
      // operator's transcription quota. Their typed messages still reach
      // the evaluator exactly as before; only the vendor call is withheld.
      const spoken = client.isUserAllowed(username)
        ? await session.transcribeForWatch(platformId, post)
        : '';
      const evaluated = spoken ? [message, spoken].filter(Boolean).join('\n') : message;
      session.evaluateWatches(platformId, post, username, evaluated);
    }
    return;
  }

  // DCM: a channel message opening with @someone-else is a human-to-human
  // side conversation. The active- and paused-session paths ignore those
  // (and docs promise it) — the new-session path must too, or the bot
  // injects itself into the exchange the moment no session is running.
  if (dcm.enabled && leadingOtherUserMention(client, message)) {
    return;
  }

  if (!client.isUserAllowed(username)) {
    // Warn only when the user explicitly addressed the bot. In DCM
    // all-messages mode EVERY channel message from a non-allowlisted
    // member reaches this branch — an unconditional warning would be
    // unbounded channel spam, and on Mattermost (which deliberately lets
    // other bots' posts through) two bots could warn at each other in an
    // endless loop.
    if (client.isBotMentioned(message)) {
      // No @-mention and rate-limited, for the same loop-safety reasons as
      // the resume refusal above (#491).
      if (shouldPostResumeRefusal(platformId, threadRoot, username)) {
        await client.createPost(`⚠️ ${formatter.formatCode(username)} is not authorized`, threadRoot);
      }
    }
    return;
  }

  const content = contentFor(client, message);
  const files = post.metadata?.files;

  if (!content && !files?.length) {
    await client.createPost(`Mention me with your request`, threadRoot);
    return;
  }

  const request = await readFirstMessageCommands(incoming, content);
  if (!request) return;
  const { prompt, initialOptions, worktreeBranch } = request;

  // If no prompt remains and no files and no worktree, don't start session
  // But if we have a worktree branch, we can start session with empty prompt
  if (!prompt.trim() && !files?.length && !worktreeBranch) {
    // Options were set but no actual prompt - could optionally start session anyway
    // For now, require a prompt or files (unless worktree specified)
    await client.createPost(`Mention me with your request`, threadRoot);
    return;
  }

  // Start session with worktree if branch specified
  ackReceipt(client, post.id);

  if (worktreeBranch) {
    await session.startSessionWithWorktree(
      { prompt, files },
      worktreeBranch,
      username,
      threadRoot,
      platformId,
      user?.displayName,
      post.id,  // triggeringPostId
      initialOptions
    );
    return;
  }

  await session.startSession(
    { prompt, files },
    username,
    threadRoot,
    platformId,
    user?.displayName,
    post.id,  // triggeringPostId - the actual message that started the session
    initialOptions
  );
}

interface FirstRequest {
  prompt: string;
  initialOptions: InitialSessionOptions;
  worktreeBranch: string | undefined;
}

/**
 * Run the commands a first message opens with, and return what is left to start
 * a session with. Null when a command answered the message, or when it needs a
 * session that is not there.
 */
async function readFirstMessageCommands(incoming: IncomingMessage, content: string): Promise<FirstRequest | null> {
  const { client, session, post, username, threadRoot, formatter, logger } = incoming;

  let prompt = content;
  const files = post.metadata?.files;
  const initialOptions: InitialSessionOptions = {};
  let worktreeBranch: string | undefined;

  // Build executor context for first-message commands
  const ctx: CommandExecutorContext = {
    threadId: threadRoot,
    username,
    client,
    sessionManager: session,
    formatter,
    isAllowed: true, // Already verified authorization above
    files,
  };

  // A session-only command typed on its own starts nothing.
  //
  // `parseCommandWithRemainder` below only recognises the first-message
  // commands, so anything else — `!stop`, `!escape`, `!approve` — falls
  // straight through and becomes the opening PROMPT of a brand-new session.
  // `!stop` is the one that bites: once a stopped thread routes here (which
  // is the point of the `EndReason` split), typing `!stop` again would
  // answer a request to stop by starting.
  //
  // Scoped to the command being the whole message. "!stop the deploy" is
  // someone talking, and still reaches Claude as a prompt.
  const firstMessageCommand = parseCommand(prompt);
  if (firstMessageCommand && !firstMessageCommand.args?.trim()) {
    const def = COMMAND_REGISTRY.find(c => c.command === firstMessageCommand.command);
    if (def && !def.worksInFirstMessage) {
      logger?.debug?.(
        `!${firstMessageCommand.command} needs an active session; ${threadRoot} has none — dropped`
      );
      return null;
    }
  }

  // Process commands that can appear at the start of the first message
  for (;;) {
    // Try to parse a first-message command
    const parsed = parseCommandWithRemainder(prompt);
    if (!parsed) break;

    // Check if this command works in first message
    const cmdDef = COMMAND_REGISTRY.find(c => c.command === parsed.command);
    if (!cmdDef?.worksInFirstMessage) break;

    // Execute the command
    const result = await executeCommand(parsed.command, parsed.args, ctx);

    // If command fully handled (immediate commands like !help), we're done
    if (result.handled) {
      return null;
    }

    // Apply any session options from the command
    if (result.sessionOptions) {
      Object.assign(initialOptions, result.sessionOptions);
    }

    // Set worktree branch if returned
    if (result.worktreeBranch) {
      worktreeBranch = result.worktreeBranch;
    }

    // Use remainder text for next iteration or as final prompt
    // For worktree branch creation, use remainingText if provided
    if (result.remainingText !== undefined) {
      prompt = result.remainingText;
    } else if (parsed.remainder !== undefined) {
      prompt = parsed.remainder;
    } else {
      prompt = '';
    }

    // Continue if this is a stackable command with more text to process
    if (!prompt || !(cmdDef.isStackable || result.continueProcessing === true)) break;
  }

  // Check for inline branch syntax: "on branch X" (legacy support)
  if (!worktreeBranch) {
    const branchMatch = prompt.match(/on branch\s+(\S+)/i);
    if (branchMatch) {
      worktreeBranch = branchMatch[1];
      prompt = prompt.replace(/on branch\s+\S+/i, '').trim();
    }
  }

  return { prompt, initialOptions, worktreeBranch };
}
