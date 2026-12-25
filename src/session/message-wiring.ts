/** Connects a session's MessageManager to the bot: what each answered prompt does. */

import { takeContextPromptFiles } from '../operations/context-prompt/handler.js';
import { formatContextForClaude, getThreadMessagesForContext } from '../operations/context-prompt/index.js';
import { renewBudgetForMessage } from '../operations/commands/handler.js';
import { MessageManager } from '../operations/message-manager.js';
import { PostTracker } from '../operations/post-tracker.js';
import { updateLastMessage } from '../operations/post-helpers/index.js';
import type { SessionContext } from '../operations/session-context/index.js';
import {
  getSessionUploadDir,
  postSkippedFilesFeedback,
  postTranscriptFeedback,
} from '../operations/streaming/handler.js';
import { formatUserTurn, shouldAttributeSession } from '../operations/user-attribution/index.js';
import { logAndNotify } from '../utils/error-handler/index.js';
import { createLogger } from '../utils/logger.js';
import { createSessionLog } from '../utils/session-log.js';
import { neutralizeFileMentions } from '../utils/untrusted-text.js';
import { handOverToPerson } from './budget.js';
import { handleCreationConfirmation } from './creation-confirmation.js';
import { maybeInjectMetadataReminder } from './metadata-suggestions.js';
import type { Session } from './types.js';

const sessionLog = createSessionLog(createLogger('lifecycle'));


/**
 * Format an approved message with source attribution.
 * Similar to context message formatting, this tells Claude who sent the message
 * and who approved it, so Claude knows it came from a different user.
 *
 * @param originalMessage - The original message content
 * @param fromUser - The user who sent the message
 * @param approvedBy - The user who approved the message
 * @returns Formatted message with source attribution
 */
function formatApprovedMessage(originalMessage: string, fromUser: string, approvedBy: string): string {
  return `[Message from @${fromUser}, approved by @${approvedBy}]\n${neutralizeFileMentions(originalMessage)}`;
}

/**
 * Create a MessageManager for a session.
 * Handles all content, task list, question, and subagent operations.
 *
 * Uses event subscriptions to handle callbacks from MessageManager.
 * This replaces the old callback-based approach for cleaner code.
 */
export function createMessageManager(
  session: Session,
  ctx: SessionContext
): MessageManager {
  const postTracker = new PostTracker();

  // Create the MessageManager with session reference and callbacks
  const messageManager = new MessageManager({
    session, // Direct session access for Claude CLI, logger, etc.
    platform: session.platform,
    postTracker,
    threadId: session.threadId,
    sessionId: session.sessionId,
    worktreePath: session.worktreeInfo?.worktreePath,
    worktreeBranch: session.worktreeInfo?.branch,
    toolActivity: ctx.ops.getPlatformOverhead(session.platformId).tools,
    turnMarker: ctx.ops.getPlatformOverhead(session.platformId).turnMarker,
    registerPost: (postId, options) => {
      ctx.ops.registerPost(postId, session);
      postTracker.register(postId, session.threadId, session.sessionId, options);
    },
    beginInteractivePost: (threadId) => ctx.ops.beginInteractivePost(threadId),
    updateLastMessage: (post) => {
      updateLastMessage(session, post);
    },
    // Callback to build message content (saves attachments to per-session
    // upload dir, gives Claude their absolute paths).
    buildMessageContent: (text, platform, files) => {
      const uploadDir = getSessionUploadDir(session.platformId, session.threadId);
      return ctx.ops.buildMessageContent(text, platform, uploadDir, files);
    },
    // Callback to start typing indicator
    startTyping: () => {
      ctx.ops.startTyping(session);
    },
    // Callback to emit session update events
    emitSessionUpdate: (updates) => {
      ctx.ops.emitSessionUpdate(session.sessionId, updates);
    },
    persistSession: () => {
      ctx.ops.persistSession(session);
    },
    // Tunable streaming cadence (ResolvedLimits.flushDelayMs → SessionConfig).
    flushDelayMs: ctx.config.flushDelayMs,
  });

  // Subscribe to events from MessageManager
  // These replace the callback-based approach for cleaner separation of concerns

  messageManager.events.on('question:complete', ({ toolUseId: _toolUseId, answers }) => {
    // On modern CLIs AskUserQuestion blocks on the MCP permission prompt; the
    // decision bridge delivers the answers through the permission response's
    // updatedInput, and a stdin send would arrive as a stray extra user
    // message. Older CLIs (no bridge request pending) keep the stdin path.
    if (messageManager.resolveBridgeQuestion(answers)) {
      sessionLog(session).info('Question answered via decision bridge');
      ctx.ops.startTyping(session);
      return;
    }
    const answerJson = JSON.stringify(answers);
    session.claude.sendMessage(answerJson);
  });

  messageManager.events.on('approval:complete', ({ toolUseId: _toolUseId, approved }) => {
    // Same split as questions: on modern CLIs the plan approval resolves the
    // blocked ExitPlanMode permission request via the bridge — the CLI then
    // tells Claude "User has approved your plan" itself.
    if (messageManager.resolveBridgePlan(approved)) {
      sessionLog(session).info(`Plan ${approved ? 'approved' : 'denied'} via decision bridge`);
      ctx.ops.startTyping(session);
      return;
    }
    const response = approved ? 'approved' : 'denied';
    session.claude.sendMessage(response);
  });

  messageManager.events.on('message-approval:complete', async ({ decision, fromUser, originalMessage, approvedBy }) => {
    if (decision !== 'deny') {
      handOverToPerson(session, ctx.ops.getSpendLimits());
      await renewBudgetForMessage(session, ctx);
    }
    if (decision === 'allow') {
      // Allow this single message - format with source attribution
      const formattedMessage = formatApprovedMessage(originalMessage, fromUser, approvedBy);
      session.claude.sendMessage(formattedMessage);
      session.lastActivityAt = new Date();
      ctx.ops.startTyping(session);
      sessionLog(session).info(`Message from @${fromUser} approved by @${approvedBy}`);
    } else if (decision === 'invite') {
      // Invite user to session and send their message - format with source attribution
      session.sessionAllowedUsers.add(fromUser);
      await ctx.ops.updateSessionHeader(session);
      const formattedMessage = formatApprovedMessage(originalMessage, fromUser, approvedBy);
      session.claude.sendMessage(formattedMessage);
      session.lastActivityAt = new Date();
      ctx.ops.startTyping(session);
      sessionLog(session).info(`@${fromUser} invited to session by @${approvedBy}`);
    }
    // 'deny' - nothing extra to do, post already updated by MessageManager
  });

  messageManager.events.on('routine-prompt:complete', (payload) =>
    handleCreationConfirmation(session, payload, {
      tool: 'routine',
      logPrefix: '🕘 Routine',
      fileNoun: 'routines',
      save: async () => {
        const result = await ctx.state.routinesStore.add(
          session.platformId,
          { name: payload.parsed.name, prompt: payload.parsed.prompt, schedule: payload.parsed.schedule, createdBy: payload.requestedBy, requireApproval: payload.requireApproval ?? true,
            // Bound now, from the live session: the parse only says "this
            // thread", and the session may have changed since the card went up.
            ...(payload.parsed.target === 'thread' ? { target: {
              threadId: session.threadId,
              claudeSessionId: session.claudeSessionId,
              sessionStartedAt: session.startedAt.toISOString(),
              owner: session.startedBy,
            } } : {}) },
          ctx.config.maxRoutines,
        );
        if (!result.ok) return result;
        return { ok: true, name: result.routine.name, position: ctx.state.routinesStore.list(session.platformId).length };
      },
      savedText: (formatter, position, name) =>
        `✅ ${formatter.formatBold(`Routine ${position}: ${name}`)} saved — ${payload.parsed.target === 'thread'
          ? 'each run resumes this session, if it is paused by then.'
          : 'it will post its runs as new threads in this channel.'} ` +
        `${formatter.formatItalic(`Manage with ${'`!routines`'}. Each run ${payload.parsed.target === 'thread' ? 'uses' : 'starts'} a full Claude session.`)}`,
    }));

  messageManager.events.on('watch-prompt:complete', (payload) =>
    handleCreationConfirmation(session, payload, {
      tool: 'watch',
      logPrefix: '👁️ Watch',
      fileNoun: 'watches',
      save: async () => {
        const result = await ctx.state.watchesStore.add(
          session.platformId,
          { name: payload.parsed.name, condition: payload.parsed.condition, prompt: payload.parsed.prompt, keywords: payload.parsed.keywords, createdBy: payload.requestedBy, requireApproval: payload.requireApproval ?? true },
          ctx.config.maxWatches,
        );
        if (!result.ok) return result;
        return { ok: true, name: result.watch.name, position: ctx.state.watchesStore.list(session.platformId).length };
      },
      savedText: (formatter, position, name) =>
        `✅ ${formatter.formatBold(`Watch ${position}: ${name}`)} saved — it fires a session in the triggering thread when a matching message appears. ` +
        `${formatter.formatItalic(`Manage with ${'`!watches`'}. Each fire starts a full Claude session.`)}`,
    }));

  messageManager.events.on('context-prompt:complete', async ({ selection, queuedPrompt, queuedByUsername, queuedFiles: _queuedFiles, threadMessageCount: _threadMessageCount }) => {
    // Build message with or without context
    const userTurn = formatUserTurn(queuedPrompt, queuedByUsername, shouldAttributeSession(session, queuedByUsername));
    let messageToSend = userTurn;

    // Get any previous work summary (from directory change)
    const previousWorkSummary = session.previousWorkSummary;
    // Clear it after use - it's a one-time context transfer
    session.previousWorkSummary = undefined;

    if (typeof selection === 'number' && selection > 0) {
      // User selected to include context - fetch and format messages
      const messages = await getThreadMessagesForContext(session, selection);
      if (messages.length > 0 || previousWorkSummary) {
        const contextPrefix = formatContextForClaude(messages, previousWorkSummary);
        messageToSend = contextPrefix + userTurn;
      }
      sessionLog(session).debug(`🧵 Including ${selection} messages as context${previousWorkSummary ? ' + work summary' : ''}`);
    } else if (previousWorkSummary) {
      // No thread context selected, but we have a work summary from directory change
      const contextPrefix = formatContextForClaude([], previousWorkSummary);
      messageToSend = contextPrefix + userTurn;
      sessionLog(session).debug(`🧵 Including work summary (no thread context)`);
    } else {
      // No context (selection is 0 for skip, or 'timeout')
      const reason = selection === 'timeout' ? 'timed out' : 'skipped';
      sessionLog(session).debug(`🧵 Context ${reason}, continuing without`);
    }

    // Increment message counter
    session.messageCount++;

    // Inject metadata reminder periodically
    messageToSend = maybeInjectMetadataReminder(messageToSend, session, ctx, session);

    // Build content with the files that were queued behind the prompt. The
    // event only carries simplified refs (id, name) from MessageManager; the
    // original PlatformFile[] were parked in the context-prompt module when
    // the prompt was posted. Before this, attachments on a mid-thread start
    // survived only because the pre-built file header rode along in
    // queuedPrompt — startSession now queues the raw prompt, so the files
    // have to travel here explicitly.
    const queuedFiles = takeContextPromptFiles(session);
    const uploadDir = getSessionUploadDir(session.platformId, session.threadId);

    // This listener runs on a plain EventEmitter: a rejection here is nobody's
    // to await and would surface as an unhandled rejection after the prompt
    // state and the parked files are already consumed. Report it in the
    // thread instead — the failure stays visible, the daemon stays up.
    try {
      const { content, skipped, transcripts } = await ctx.ops.buildMessageContent(messageToSend, session.platform, uploadDir, queuedFiles);

      // Send the message to Claude
      if (session.claude.isRunning()) {
        session.claude.sendMessage(content);
        ctx.ops.startTyping(session);
      }
      await postSkippedFilesFeedback(session.platform, session.threadId, skipped, (post) => updateLastMessage(session, post));
      await postTranscriptFeedback(session.platform, session.threadId, transcripts, (post) => updateLastMessage(session, post));
    } catch (err) {
      await logAndNotify(err, { action: 'Send queued message after context prompt', session });
    }

    // Update activity and persist
    session.lastActivityAt = new Date();
    ctx.ops.persistSession(session);
  });

  messageManager.events.on('worktree-prompt:complete', async ({ decision, branch, worktreePath, username }) => {
    if (decision === 'join') {
      // Switch to the existing worktree
      await ctx.ops.switchToWorktree(session, worktreePath, username);
      sessionLog(session).info(`🌿 @${username} joined existing worktree ${branch}`);
    } else {
      sessionLog(session).info(`❌ @${username} skipped joining existing worktree ${branch}`);
    }
    ctx.ops.persistSession(session);
  });

  messageManager.events.on('update-prompt:complete', async ({ decision }) => {
    if (decision === 'update_now') {
      sessionLog(session).info('🔄 User triggered immediate update');
      await ctx.ops.forceUpdate();
    } else {
      sessionLog(session).info('⏸️ User deferred update for 1 hour');
      ctx.ops.deferUpdate(60);
    }
    ctx.ops.persistSession(session);
  });

  messageManager.events.on('bug-report:complete', async ({ decision, report, username }) => {
    await ctx.ops.handleBugReportApproval(session, report, decision === 'approve', username);
  });

  // Task updates - refresh sticky message to show updated progress and active task
  messageManager.events.on('task:update', async () => {
    await ctx.ops.updateStickyMessage();
  });

  // Status and lifecycle events (these are typically for session header updates)
  // Note: These are handled differently - they update session state directly
  // For now, these remain as part of the session management layer

  return messageManager;
}
