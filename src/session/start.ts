/** Starts a session: a person or a routine/watch gives Claude its first message. */

import { randomUUID } from 'crypto';
import { existsSync, statSync } from 'fs';
import { resolve } from 'path';
import { resolveChannelWorkingDir } from '../claude/cli.js';
import type { OverheadVisibility, PermissionMode } from '../config/index.js';
import { DEFAULT_OVERHEAD_VISIBILITY } from '../config/index.js';
import { post, updateLastMessage } from '../operations/post-helpers/index.js';
import type { SessionContext } from '../operations/session-context/index.js';
import {
  getSessionUploadDir,
  postSkippedFilesFeedback,
  postTranscriptFeedback,
} from '../operations/streaming/handler.js';
import { formatUserTurn, shouldAttributeSession } from '../operations/user-attribution/index.js';
import { auditLog } from '../persistence/audit-log.js';
import { createThreadLogger } from '../persistence/thread-logger.js';
import type { PlatformClient, PlatformFile } from '../platform/index.js';
import { isDcmThreadId } from '../platform/utils.js';
import { logAndNotify, withErrorHandling } from '../utils/error-handler/index.js';
import { createLogger } from '../utils/logger.js';
import { createSessionLog } from '../utils/session-log.js';
import { isAuthorizedForSession } from './authorization.js';
import type { SessionIdentity } from './claude-options.js';
import { prepareClaude, registerSession } from './claude-process.js';
import { sendFollowUp } from './follow-up.js';
import { fireMetadataSuggestions } from './metadata-suggestions.js';
import { compositeSessionId } from './registry.js';
import { inFlightSessionStarts } from './start-guard.js';
import { cleanupSession, mutableSessions } from './teardown.js';
import type { InitialSessionOptions, Session } from './types.js';
import { createSessionLifecycle, createSessionTimers } from './types.js';

const log = createLogger('lifecycle');
const sessionLog = createSessionLog(log);

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Starts that passed the maxSessions check but are not in the sessions map yet.
 * Every await in between is a window where another start could pass the same
 * check, so these count along with the map's size.
 */
let pendingStartsCount = 0;

/** Take a slot. The returned function gives it back, once. */
function reserveStartSlot(): () => void {
  pendingStartsCount++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    pendingStartsCount--;
  };
}

/**
 * Resolve the effective per-thread session-header mode at session start.
 *
 * Rules:
 *  - `undefined` (platform never registered overhead) → DEFAULT (`'full'`).
 *  - `'hidden'` requires `replyToPostId`. If absent we degrade to `'minimal'`
 *    and log an error: better than silently posting the big header the user
 *    asked to hide. The bot's own message router (`message-handler.ts:59`,
 *    `post.rootId || post.id`) always supplies one, so this branch is
 *    defensive — but if it fires, the user gets a one-liner, not a table.
 *  - All other values pass through unchanged.
 *
 * Pure function — extracted from `startSession` so it can be tested without
 * the heavy harness around session start (ClaudeCli, MessageManager, etc.).
 */
export function resolveSessionHeaderMode(
  configured: OverheadVisibility | undefined,
  replyToPostId: string | undefined,
  platformId: string,
): OverheadVisibility {
  const mode = configured ?? DEFAULT_OVERHEAD_VISIBILITY;
  if (mode === 'hidden' && !replyToPostId) {
    log.error(
      `sessionHeader: hidden requires a replyToPostId for ${platformId}; ` +
      `downgrading this session to 'minimal' so the header post is still short.`
    );
    return 'minimal';
  }
  return mode;
}

interface StartOptions {
  prompt: string;
  files?: PlatformFile[];
  skipWorktreePrompt?: boolean;
  autoIncludeContext?: boolean;
  unattended?: boolean;
}

/**
 * Create a new session for a thread.
 *
 * @param options - Session options including the initial prompt
 * @param username - Username of the person starting the session
 * @param displayName - Display name of the person starting the session
 * @param replyToPostId - Thread root ID (for posting replies to the correct thread)
 * @param platformId - Platform identifier
 * @param ctx - Session context
 * @param triggeringPostId - The actual post ID that triggered the session (for excluding from context).
 *                           When starting mid-thread, this is the @mention message, not the thread root.
 */
export async function startSession(
  options: StartOptions,
  username: string,
  displayName: string | undefined,
  replyToPostId: string | undefined,
  platformId: string,
  ctx: SessionContext,
  triggeringPostId?: string,
  initialOptions?: InitialSessionOptions
): Promise<void> {
  const sessionKey = compositeSessionId(platformId, replyToPostId || '');

  // A start for this exact session key is already in flight: wait for it and
  // deliver this message as a follow-up instead of spawning a second Claude.
  // Loop: after a failed start, one waiter begins a retry and registers it
  // synchronously — the other waiters must wait for THAT attempt too, not
  // fan out into parallel retries of their own.
  for (;;) {
    const inFlight = inFlightSessionStarts.get(sessionKey);
    if (!inFlight) break;
    await inFlight.catch(() => {});
    const started = (ctx.state?.sessions as Map<string, Session> | undefined)?.get(sessionKey);
    if (started && started.claude.isRunning()) {
      await sendFollowUp(started, options.prompt, options.files, ctx, username, displayName);
      return;
    }
    // The awaited attempt failed — re-check the map: if another waiter
    // already started a retry, wait for it; otherwise it is our turn.
  }

  const attempt = startSessionImpl(options, username, displayName, replyToPostId, platformId, ctx, triggeringPostId, initialOptions);
  inFlightSessionStarts.set(sessionKey, attempt);
  try {
    await attempt;
  } finally {
    inFlightSessionStarts.delete(sessionKey);
  }
}

async function startSessionImpl(
  options: StartOptions,
  username: string,
  displayName: string | undefined,
  replyToPostId: string | undefined,
  platformId: string,
  ctx: SessionContext,
  triggeringPostId?: string,
  initialOptions?: InitialSessionOptions
): Promise<void> {
  const threadId = replyToPostId || '';

  // Check if session already exists for this thread
  const existingSessionId = ctx.ops.getSessionId(platformId, threadId);
  const existingSession = mutableSessions(ctx).get(existingSessionId);
  if (existingSession && existingSession.claude.isRunning()) {
    // Send as follow-up instead
    await sendFollowUp(existingSession, options.prompt, options.files, ctx, username, displayName);
    return;
  }

  const platforms = ctx.state.platforms as Map<string, PlatformClient>;
  const platform = platforms.get(platformId);
  if (!platform) {
    throw new Error(`Platform '${platformId}' not found. Call addPlatform() first.`);
  }

  // Fail-closed authorization gate (#388). A brand-new session has no
  // session allowlist yet, so only the platform's global allowlist applies.
  // The message-handler's new-session branch already posts "not authorized",
  // so we just refuse to start here without re-posting. (When a running
  // session already exists, the early-return above forwards to sendFollowUp,
  // which runs its own gate; this one covers the fresh-start path.)
  if (!isAuthorizedForSession({ username, platform, sessionAllowedUsers: undefined })) {
    log.warn(`auth.denied.startSession: @${username || 'unknown'} not authorized to start session in ${threadId.substring(0, 8)}...`);
    return;
  }

  // Check max sessions limit. Count pending starts alongside committed sessions
  // — without this, concurrent startSession() calls all see the same stale size
  // across the awaits below and over-admit above the configured cap.
  const activeOrPending = ctx.state.sessions.size + pendingStartsCount;
  if (activeOrPending >= ctx.config.maxSessions) {
    const formatter = platform.getFormatter();
    // Create a temporary pseudo-session just for posting the message
    // (we don't have a real session yet since we're at capacity)
    const tempSession = {
      platform,
      threadId: replyToPostId || '',
      sessionId: 'temp',
    } as Session;
    await post(tempSession, 'warning', `${formatter.formatBold('Too busy')} - ${activeOrPending} sessions active. Please try again later.`);
    return;
  }

  // Reserve a slot synchronously so concurrent starts see the correct count
  // at their own cap check. Released once the session is in the sessions map,
  // or here when the start ended before that.
  const releaseSlot = reserveStartSlot();
  try {
    await startInSlot(options, username, displayName, replyToPostId, platform, ctx, triggeringPostId, initialOptions, releaseSlot);
  } finally {
    releaseSlot();
  }
}

/** The start itself, once it is allowed and has a slot. */
async function startInSlot(
  options: StartOptions,
  username: string,
  displayName: string | undefined,
  replyToPostId: string | undefined,
  platform: PlatformClient,
  ctx: SessionContext,
  triggeringPostId: string | undefined,
  initialOptions: InitialSessionOptions | undefined,
  releaseSlot: () => void,
): Promise<void> {
  const { platformId } = platform;

  // Resolve per-platform header visibility once. See `resolveSessionHeaderMode`
  // for the rules — extracted so it's testable without spinning up a full
  // `startSession` (which would require mocking ClaudeCli, MessageManager, etc.).
  const sessionHeaderMode = resolveSessionHeaderMode(
    ctx.ops.getPlatformOverhead(platformId).sessionHeader,
    replyToPostId,
    platformId,
  );

  // Post initial session message (kept short to minimize popup notification size).
  // The full session info is shown when updateSessionHeader() is called shortly after.
  // For `hidden` we skip this — Claude's first response will be the first reply
  // in the thread, anchored at `replyToPostId`.
  const startFormatter = platform.getFormatter();
  const skipHeaderPost = sessionHeaderMode === 'hidden';
  let startPost: { id: string } | undefined;
  if (!skipHeaderPost) {
    startPost = await withErrorHandling(
      () => platform.createPost(
        startFormatter.formatItalic('Claude Threads session starting...'),
        replyToPostId
      ),
      { action: 'Create session post' }
    );
    if (!startPost) return;
  }
  const actualThreadId = replyToPostId || (startPost ? startPost.id : '');
  const sessionId = ctx.ops.getSessionId(platformId, actualThreadId);

  // Start typing indicator early so user sees activity during session setup
  // We'll set up a proper interval-based typing indicator once the session is created
  platform.sendTyping(actualThreadId);

  // Generate a unique session ID for this Claude session
  const claudeSessionId = randomUUID();

  // ---------------------------------------------------------------------------
  // Apply initial options from first-message commands (!cd, !permissions)
  // ---------------------------------------------------------------------------
  // Per-channel working directory (config.yaml `platforms[].workingDir`) overrides
  // the bot-wide default; `!cd` below still wins.
  const channelWorkingDir = platform.getMcpConfig().workingDir;
  let workingDir = resolveChannelWorkingDir(channelWorkingDir, ctx.config.workingDir);
  // Start from the bot-wide default. The legacy `skipPermissions` boolean is
  // still consumed by some callers, but the effective mode is what drives
  // Claude CLI spawn below.
  let permissionMode = ctx.config.permissionMode;
  let forceInteractivePermissions = false;
  // Per-session override tracked on the Session object so the header + any
  // subsequent `effectivePermissionMode` call sees the mode the user chose
  // in the first message (not just the bot-wide default).
  let sessionPermissionModeOverride: PermissionMode | undefined;
  const formatter = platform.getFormatter();

  /** Say in the thread why there will be no session. */
  const refuse = async (reason: string): Promise<void> => {
    if (startPost) await platform.updatePost(startPost.id, reason);
    else await platform.createPost(reason, replyToPostId);
  };

  if (initialOptions?.workingDir) {
    // Resolve and validate the directory from !cd command
    const requestedDir = initialOptions.workingDir.startsWith('~')
      ? initialOptions.workingDir.replace('~', process.env.HOME || '')
      : initialOptions.workingDir;
    const resolvedDir = resolve(requestedDir);

    if (!existsSync(resolvedDir)) {
      return refuse(`❌ Directory does not exist: ${formatter.formatCode(initialOptions.workingDir)}`);
    }

    if (!isExistingDirectory(resolvedDir)) {
      return refuse(`❌ Not a directory: ${formatter.formatCode(initialOptions.workingDir)}`);
    }

    workingDir = resolvedDir;
    log.info(`Starting session in directory: ${workingDir} (from !cd command)`);
  } else if (workingDir !== ctx.config.workingDir && !isExistingDirectory(workingDir)) {
    // The channel's own `workingDir` from config.yaml. Spawning Claude in a
    // directory that is not there fails with an ENOENT that reads like a
    // missing `claude` binary, so say what is actually wrong.
    return refuse(`❌ This channel's working directory does not exist: ${formatter.formatCode(workingDir)}. Fix ${formatter.formatCode('workingDir')} for this platform in config.yaml.`);
  }

  // First-message `!permissions <mode>` — honor the explicit mode.
  // `forceInteractivePermissions` is the only mode that's sticky across
  // bot restarts (matches legacy behavior); `auto` and `bypass` revert to
  // the bot-wide default on resume.
  if (initialOptions?.permissionMode) {
    permissionMode = initialOptions.permissionMode;
    forceInteractivePermissions = permissionMode === 'default';
    // Record the explicit override so the session header reflects it. Only
    // needed for 'auto' and 'bypass' — 'default' is covered by
    // forceInteractivePermissions, but we set the override uniformly for
    // clarity.
    sessionPermissionModeOverride = permissionMode;
    log.info(`Starting session with permission mode "${permissionMode}" (from !permissions command)`);
  } else if (initialOptions?.forceInteractivePermissions) {
    // Legacy alias: forceInteractivePermissions === 'default'.
    forceInteractivePermissions = true;
    permissionMode = 'default';
    log.info(`Starting session with interactive permissions (from !permissions command)`);
  }

  // Per-message [@username]: attribution — resolved once so the session seed
  // and the system-prompt note (see buildAppendSystemPrompt) can never disagree.
  const userAttribution = ctx.config.userAttribution ?? true;

  // The usage probe runs right here (no background polling), so the least loaded
  // account is picked on fresh data; it does nothing for pools with <2 accounts.
  // The chosen id is persisted, because the conversation history lives under
  // that account's HOME.
  await ctx.ops.refreshClaudeAccountUsage();
  const account = ctx.ops.acquireClaudeAccount(undefined, actualThreadId, { balanceByUsage: true });
  if (account) {
    log.info(`Session ${sessionId.substring(0, 20)} reserved Claude account "${account.id}"`);
  }

  const identity: SessionIdentity = {
    platform,
    platformId,
    threadId: actualThreadId,
    sessionId,
    claudeSessionId,
    workingDir,
    startedBy: username,
    sessionAllowedUsers: new Set([username]),
    userAttribution,
    unattended: options.unattended || undefined,
    budget: { lastTotalUsd: 0 },
  };
  const { claude, accountId, attach } = await prepareClaude(identity, ctx, {
    permissionMode, resume: false, account,
  });

  // Create the session object
  const session: Session = {
    ...identity,
    claudeAccountId: accountId,
    startedByDisplayName: displayName,
    startedAt: new Date(),
    lastActivityAt: new Date(),
    sessionNumber: ctx.state.sessions.size + 1,
    claude,
    planApproved: false,
    forceInteractivePermissions,
    // Seed from the config default (#402); users can still flip it per-session
    // with `!mentions`. Resumed sessions keep their own persisted value.
    // In direct channel mode the global default is NOT inherited (it would
    // silently disable DCM's whole point); instead the seed comes from the
    // platform's `directChannelMode.respondTo` option, and `!mentions` still
    // toggles it at runtime.
    respondOnlyWhenMentioned: isDcmThreadId(actualThreadId)
      ? platform.directChannelMode?.respondTo === 'mention'
      : (ctx.config.respondOnlyWhenMentioned ?? false),
    permissionModeOverride: sessionPermissionModeOverride,
    sessionStartPostId: startPost ? startPost.id : null,
    sessionHeaderMode,
    // NOTE: Task state (tasksPostId, lastTasksContent, etc.) is now managed by MessageManager.
    // These fields are intentionally NOT initialized here - MessageManager is the source of truth.
    timers: createSessionTimers(),
    lifecycle: createSessionLifecycle(),
    timeoutWarningPosted: false,
    firstPrompt: options.prompt,  // Set early so sticky message can use it
    messageCount: 0,  // Will be incremented when first message is sent
    isProcessing: true,  // Starts as true since we're sending initial prompt
    recentEvents: [],  // Bug report context: recent tool uses/errors
    // Thread logger for persisting events to disk
    threadLogger: createThreadLogger(platformId, actualThreadId, claudeSessionId, {
      enabled: ctx.config.threadLogsEnabled ?? true,
    }),
  };
  attach(session);

  // Log session start
  auditLog(session.platformId, {
    threadId: session.threadId,
    sessionId: session.sessionId,
    actor: session.startedBy,
    kind: 'session_start',
  });
  session.threadLogger?.logLifecycle('start', {
    username,
    workingDir,
  });

  // From here the session itself is counted, so the slot can go.
  registerSession(session, ctx);
  releaseSlot();
  if (startPost) {
    ctx.ops.registerPost(startPost.id, session);
  }
  ctx.ops.recordSessionStarted();
  sessionLog(session).info(`▶ Session started by @${username}`);

  // Fire out-of-band title/tag suggestions (don't block session startup)
  fireMetadataSuggestions(session, options.prompt, ctx);

  // Update the header with full session info
  await ctx.ops.updateSessionHeader(session);

  // Update sticky channel message with new session
  await ctx.ops.updateStickyMessage();

  // Start typing indicator
  ctx.ops.startTyping(session);

  try {
    claude.start();
  } catch (err) {
    await logAndNotify(err, { action: 'Start Claude', session });
    await cleanupSession(session, ctx, { auditReason: 'start-failed' });
    await ctx.ops.updateStickyMessage();
    return;
  }

  // Check if we should prompt for worktree
  // Skip if explicitly disabled (e.g., when branch was specified in initial message via !worktree)
  // Always run the check — it also detects (and records) an existing worktree
  // around workingDir. skipWorktreePrompt suppresses only the prompt itself,
  // otherwise unattended starts inside a worktree would miss worktreeInfo and
  // its reference-count protection.
  const worktreePromptReason = await ctx.ops.shouldPromptForWorktree(session);
  const shouldPrompt = options.skipWorktreePrompt ? null : worktreePromptReason;
  if (shouldPrompt) {
    session.queuedPrompt = options.prompt;
    session.queuedByUsername = username;   // owner — used when the worktree prompt later re-sends
    session.queuedFiles = options.files;
    session.pendingWorktreePrompt = true;
    await ctx.ops.postWorktreePrompt(session, shouldPrompt);
    ctx.ops.persistSession(session);
    await ctx.ops.updateStickyMessage();
    return;
  }

  // shouldPromptForWorktree may have detected that workingDir already IS a
  // worktree and recorded it on the session; register it for reference
  // counting like every other path that sets worktreeInfo, or another
  // session's cleanup can remove the directory under this live session.
  if (session.worktreeInfo) {
    ctx.ops.registerWorktreeUser(session.worktreeInfo.worktreePath, session.sessionId);
  }

  // Check if this is a mid-thread start (replyToPostId means we're replying in an existing thread)
  // Offer context prompt if there are previous messages in the thread.
  // Use triggeringPostId (the actual @mention message) to exclude from
  // context, not replyToPostId (thread root).
  //
  // offerContextPrompt's return value contract:
  // - returns true:  it posted a prompt (queued the message) — the message
  //   will be sent later when the user responds.
  // - returns false: it ALREADY sent the message itself (auto-include or
  //   no-context branches). Caller must not send again.
  //
  // The previous version of this code interpreted false as "didn't send,
  // please send", causing a duplicate send to Claude — visible in CI as
  // mock-claude receiving each user message twice and emitting all events
  // twice. Caught by stack-trace diagnostic in PR #340.
  // In direct channel mode the "thread root" is a synthetic id, not a real
  // post — there is no thread history to offer, so skip the context prompt
  // and take the plain send path below.
  if (replyToPostId && !isDcmThreadId(replyToPostId)) {
    // Human starts exclude the @mention message (its content already IS the
    // prompt). Unattended autoIncludeContext starts (watch fires) exclude
    // nothing: their prompt is synthetic and the triggering message is the
    // event the session must see — excluding the thread root here previously
    // fired "triage the incident" sessions that never saw the incident.
    const excludePostId = options.autoIncludeContext ? undefined : (triggeringPostId || replyToPostId);
    // Hand over the RAW prompt and files: every send path inside
    // offerContextPrompt builds the message content itself (sendWithContext →
    // buildMessageContent) and posts its own skipped-file / transcript
    // feedback. Building here as well used to download every attachment
    // twice and prepend the file-list header twice — and would transcribe a
    // voice note twice. Either path inside offerContextPrompt sends or
    // queues, so return: the fallback claude.sendMessage() below would be a
    // duplicate.
    await ctx.ops.offerContextPrompt(session, options.prompt, options.files, excludePostId, username, options.autoIncludeContext);
    return;
  }

  // Build message content (once — see the note above)
  const uploadDir = getSessionUploadDir(session.platformId, session.threadId);
  const { content, skipped, transcripts } = await ctx.ops.buildMessageContent(options.prompt, session.platform, uploadDir, options.files);

  // No replyToPostId — defensive path for callers that don't pass a thread
  // root. In practice handleMessage always supplies one (post.rootId ||
  // post.id), so this branch is unreachable through the bot's WebSocket
  // pipeline; kept because SessionManager.startSession's signature allows
  // omitting replyToPostId.
  session.messageCount++;
  claude.sendMessage(formatUserTurn(content, username, shouldAttributeSession(session, username)));
  session.openTurnAt ??= new Date();

  // Surface any skipped attachments to the user, then echo voice-note transcripts
  await postSkippedFilesFeedback(session.platform, actualThreadId, skipped, (post) => updateLastMessage(session, post));
  await postTranscriptFeedback(session.platform, actualThreadId, transcripts, (post) => updateLastMessage(session, post));

  // NOTE: We don't persist here. We wait for Claude to actually respond before persisting.
  // This prevents persisting sessions where Claude dies before saving its conversation,
  // which would result in "No conversation found" errors on resume.
  // Persistence happens in events.ts when we receive the first response from Claude.
}
