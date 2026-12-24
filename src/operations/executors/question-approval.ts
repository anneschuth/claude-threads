/**
 * Question & Approval Executor - Handles QuestionOp and ApprovalOp
 *
 * Responsible for:
 * - Posting questions with reaction options
 * - Posting approval prompts
 * - Managing pending question/approval state
 * - Processing user responses via reactions
 */

import { NUMBER_EMOJIS, APPROVAL_EMOJIS, DENIAL_EMOJIS, isApprovalEmoji, isDenialEmoji, getNumberEmojiIndex } from '../../utils/emoji.js';
import { auditLog } from '../../persistence/audit-log.js';
import { formatShortId } from '../../utils/format.js';
import { completePendingPrompt } from './pending-prompt.js';
import type { QuestionOp, ApprovalOp } from '../types.js';
import type { ExecutorContext, QuestionApprovalState } from './types.js';
import type { PromptOption } from '../../mcp/decision-bridge.js';
import type { OpenedPrompt } from '../turn-waiting.js';
import type { PlatformFormatter } from '../../platform/index.js';
import { BaseExecutor, type ExecutorOptions } from './base.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Pending question state with answers.
 */
interface PendingQuestion {
  header: string;
  question: string;
  options: Array<{ label: string; description: string }>;
  answer: string | null;
}

const PLAN_OPTIONS: PromptOption[] = [
  { reaction: APPROVAL_EMOJIS[0], answer: 'allow', label: 'Approve' },
  { reaction: DENIAL_EMOJIS[0], answer: 'deny', label: 'Request changes' },
];

function renderPlanApproval(formatter: PlatformFormatter): string {
  return `✅ ${formatter.formatBold('Plan ready for approval')}\n\n` +
    `👍 Approve and start building\n` +
    `👎 Request changes\n\n` +
    formatter.formatItalic('React to respond');
}

function renderQuestion(q: PendingQuestion, index: number, total: number, formatter: PlatformFormatter): string {
  let message = `❓ ${formatter.formatBold('Question')} ${formatter.formatItalic(`(${index + 1}/${total})`)}\n`;
  message += `${formatter.formatBold(`${q.header}:`)} ${q.question}\n\n`;

  for (let i = 0; i < q.options.length && i < 4; i++) {
    const emoji = ['1️⃣', '2️⃣', '3️⃣', '4️⃣'][i];
    message += `${emoji} ${formatter.formatBold(q.options[i].label)}`;
    if (q.options[i].description) {
      message += ` - ${q.options[i].description}`;
    }
    message += '\n';
  }
  return message;
}

// ---------------------------------------------------------------------------
// Question & Approval Executor
// ---------------------------------------------------------------------------

/**
 * Executor for question and approval operations.
 */
export class QuestionApprovalExecutor extends BaseExecutor<QuestionApprovalState> {
  constructor(options: ExecutorOptions) {
    super(options, QuestionApprovalExecutor.createInitialState());
  }

  private static createInitialState(): QuestionApprovalState {
    return {
      pendingQuestionSet: null,
      pendingApproval: null,
    };
  }

  protected getInitialState(): QuestionApprovalState {
    return QuestionApprovalExecutor.createInitialState();
  }

  /**
   * Get the current state (for inspection/testing).
   * Override to provide deep copy of nested objects.
   */
  override getState(): Readonly<QuestionApprovalState> {
    return {
      pendingQuestionSet: this.state.pendingQuestionSet
        ? { ...this.state.pendingQuestionSet }
        : null,
      pendingApproval: this.state.pendingApproval
        ? { ...this.state.pendingApproval }
        : null,
    };
  }

  /**
   * Hydrate state from persisted session data.
   * Used when resuming a session after bot restart.
   */
  hydrateState(persisted: {
    pendingQuestionSet?: QuestionApprovalState['pendingQuestionSet'];
    pendingApproval?: QuestionApprovalState['pendingApproval'];
  }): void {
    this.state = {
      pendingQuestionSet: persisted.pendingQuestionSet ?? null,
      pendingApproval: persisted.pendingApproval ?? null,
    };
  }

  /**
   * Check if there are pending questions.
   */
  hasPendingQuestions(): boolean {
    return this.state.pendingQuestionSet !== null;
  }

  /**
   * Check if there's a pending approval.
   */
  hasPendingApproval(): boolean {
    return this.state.pendingApproval !== null;
  }

  /**
   * Get pending approval info.
   */
  getPendingApproval(): QuestionApprovalState['pendingApproval'] {
    return this.state.pendingApproval;
  }

  /**
   * Get pending question set info.
   */
  getPendingQuestionSet(): QuestionApprovalState['pendingQuestionSet'] {
    return this.state.pendingQuestionSet;
  }

  /**
   * Execute a question or approval operation.
   * Unified entry point for all operations handled by this executor.
   */
  async execute(op: QuestionOp | ApprovalOp, ctx: ExecutorContext): Promise<void> {
    if (op.type === 'question') {
      return this.handleQuestion(op, ctx);
    } else if (op.type === 'approval') {
      return this.handleApproval(op, ctx);
    }
  }

  /**
   * Handle a question operation.
   */
  private async handleQuestion(op: QuestionOp, ctx: ExecutorContext): Promise<void> {
    // If already have pending questions, don't start another set
    if (this.state.pendingQuestionSet) {
      ctx.logger.debug('AskUserQuestion: Already pending, skipping new question set');
      return;
    }

    ctx.logger.debug(
      `AskUserQuestion: Received ${op.questions.length} question(s), starting at index ${op.currentIndex}`
    );

    // Initialize question set state
    this.state.pendingQuestionSet = {
      toolUseId: op.toolUseId,
      currentIndex: op.currentIndex,
      currentPostId: null,
      questions: op.questions.map((q) => ({
        header: q.header,
        question: q.question,
        options: q.options,
        answer: null,
      })),
    };

    // Post the first question
    await this.postCurrentQuestion(ctx);
  }

  /**
   * Handle an approval operation.
   */
  private async handleApproval(op: ApprovalOp, ctx: ExecutorContext): Promise<void> {
    // If already have pending approval, don't post another
    if (this.state.pendingApproval) {
      ctx.logger.debug(`ExitPlanMode: ${op.approvalType} approval already pending, skipping`);
      return;
    }

    ctx.logger.debug(`ExitPlanMode: Requesting ${op.approvalType} approval`);

    // Build approval message based on type
    let message: string;
    if (op.approvalType === 'plan') {
      message = renderPlanApproval(ctx.formatter);
    } else {
      message =
        `⚠️ ${ctx.formatter.formatBold('Action requires approval')}\n\n`;
      if (op.content) {
        message += `${op.content}\n\n`;
      }
      message +=
        `👍 Approve\n` +
        `👎 Deny\n\n` +
        ctx.formatter.formatItalic('React to respond');
    }

    const waiting: OpenedPrompt = { kind: 'plan', options: PLAN_OPTIONS, text: message };
    let claimed = false;
    // Create interactive post with approval reactions.
    //
    // Same reasoning as postCurrentQuestion: claim pendingApproval in the
    // pre-reaction callback so a 👍 that lands while we are still adding the
    // 👍/👎 options is matched instead of discarded — otherwise the bridged
    // ExitPlanMode call blocks until MCP_TOOL_TIMEOUT on an approval the user
    // already gave.
    const post = await ctx.createInteractivePost(
      message,
      [APPROVAL_EMOJIS[0], DENIAL_EMOJIS[0]],
      {
        type: 'plan_approval',
        interactionType: 'plan_approval',
        toolUseId: op.toolUseId,
      },
      (created) => {
        claimed = true;
        this.state.pendingApproval = {
          postId: created.id,
          type: op.approvalType,
          toolUseId: op.toolUseId,
        };
        void ctx.turnWaiting?.opened(created.id, waiting);
      }
    );

    // Defensive: only when the callback never ran (a platform override that
    // ignores it). Never re-arm after it did — the reaction it was waiting
    // for may already have arrived and cleared the pending state, and
    // resurrecting it here would swallow the next decision.
    if (!claimed) {
      this.state.pendingApproval = {
        postId: post.id,
        type: op.approvalType,
        toolUseId: op.toolUseId,
      };
      void ctx.turnWaiting?.opened(post.id, waiting);
    }

    ctx.logger.debug(`Created ${op.approvalType} approval post ${formatShortId(post.id)}`);
  }

  /**
   * Post the current question in the question set.
   */
  async postCurrentQuestion(ctx: ExecutorContext): Promise<void> {
    if (!this.state.pendingQuestionSet) return;

    const { currentIndex, questions } = this.state.pendingQuestionSet;
    if (currentIndex >= questions.length) return;

    const q = questions[currentIndex];
    const total = questions.length;

    ctx.logger.debug(
      `AskUserQuestion: Posting question ${currentIndex + 1}/${total} - "${q.header}" (${q.options.length} options)`
    );

    // Format the question message
    const message = renderQuestion(q, currentIndex, total, ctx.formatter);

    // Post the question with reaction options.
    //
    // currentPostId is claimed in the pre-reaction callback, NOT after the
    // await: handleReaction only accepts a reaction whose postId equals
    // currentPostId, and the question post is already visible while we spend
    // an API round trip per option emoji adding 1️⃣/2️⃣. A user who answers
    // before our own options finish landing would otherwise hit
    // `currentPostId === null`, have the answer discarded, and leave the
    // bridged AskUserQuestion call blocked until MCP_TOOL_TIMEOUT.
    let claimed = false;
    const reactionOptions = NUMBER_EMOJIS.slice(0, q.options.length);
    const waiting: OpenedPrompt = {
      kind: 'question',
      options: reactionOptions.map((reaction, i) => ({ reaction, answer: 'option', label: q.options[i].label })),
      text: message,
    };
    const post = await ctx.createInteractivePost(
      message,
      reactionOptions,
      {
        type: 'question',
        interactionType: 'question',
        toolUseId: this.state.pendingQuestionSet.toolUseId,
      },
      (created) => {
        claimed = true;
        if (this.state.pendingQuestionSet) {
          this.state.pendingQuestionSet.currentPostId = created.id;
        }
        void ctx.turnWaiting?.opened(created.id, waiting);
      }
    );

    // Defensive: only when the callback never ran (a platform override that
    // ignores it). Never overwrite after it did — by then the answer may
    // already have advanced or cleared the set, and re-pointing it at this
    // post would re-open a question the user has answered.
    if (!claimed && this.state.pendingQuestionSet) {
      this.state.pendingQuestionSet.currentPostId = post.id;
      void ctx.turnWaiting?.opened(post.id, waiting);
    }
  }

  /**
   * Handle a question answer reaction.
   * Returns true if the reaction was handled, false otherwise.
   */
  async handleQuestionAnswer(
    postId: string,
    optionIndex: number,
    ctx: ExecutorContext
  ): Promise<boolean> {
    if (!this.state.pendingQuestionSet) return false;
    if (this.state.pendingQuestionSet.currentPostId !== postId) return false;

    const { currentIndex, questions, toolUseId } = this.state.pendingQuestionSet;
    const question = questions[currentIndex];
    if (!question) return false;

    if (optionIndex < 0 || optionIndex >= question.options.length) return false;

        const selectedOption = question.options[optionIndex];
    question.answer = selectedOption.label;

    ctx.logger.debug(`Question "${question.header}" answered: ${selectedOption.label}`);

    // Update the post to show answer
    const answeredText = `✅ ${ctx.formatter.formatBold(question.header)}: ${selectedOption.label}`;
    try {
      await ctx.platform.updatePost(postId, answeredText);
    } catch (err) {
      ctx.logger.debug(`Failed to update question post: ${err}`);
    }
    void ctx.turnWaiting?.resolved(postId, 'question', answeredText, 'answered');

    // Move to next question or finish
    this.state.pendingQuestionSet.currentIndex++;
    // The answered post is not the next question's post. Until that one exists
    // nothing is answerable, and nothing may be written to the old post for it.
    this.state.pendingQuestionSet.currentPostId = null;

    if (this.state.pendingQuestionSet.currentIndex < questions.length) {
      // Post next question
      await this.postCurrentQuestion(ctx);
    } else {
      // All questions answered
      ctx.logger.debug('All questions answered');

      // Collect answers
      const answers = questions
        .filter((q): q is PendingQuestion & { answer: string } => q.answer !== null)
        .map((q) => ({ header: q.header, answer: q.answer }));

      // Clear pending state
      this.state.pendingQuestionSet = null;

      // Emit question complete event
      if (this.events) {
        this.events.emit('question:complete', { toolUseId, answers });
      }
    }

    return true;
  }

  /**
   * Handle an approval reaction.
   * Returns true if the reaction was handled, false otherwise.
   */
  handleApprovalResponse(
    postId: string,
    approved: boolean,
    ctx: ExecutorContext
  ): Promise<boolean> {
    let outcomeText = '';
    return completePendingPrompt({
      pending: this.state.pendingApproval,
      postId,
      ctx,
      label: 'approval',
      statusMessage: ({ type }) => {
        ctx.logger.info(`${type} ${approved ? 'approved' : 'rejected'}`);
        outcomeText = approved
          ? `✅ ${ctx.formatter.formatBold(type === 'plan' ? 'Plan approved' : 'Action approved')} - proceeding...`
          : `❌ ${ctx.formatter.formatBold(type === 'plan' ? 'Changes requested' : 'Action denied')}`;
        return outcomeText;
      },
      clear: () => {
        this.state.pendingApproval = null;
        void ctx.turnWaiting?.resolved(postId, 'plan', outcomeText, approved ? 'allowed' : 'denied');
      },
      emit: ({ toolUseId }) => this.events?.emit('approval:complete', { toolUseId, approved }),
    });
  }

  /**
   * Lift the waiting marker from a question that will not be answered. The
   * text is rendered again from state, so this also covers a question that was
   * posted before a bot restart.
   */
  cancelQuestionMarker(ctx: ExecutorContext): void {
    const set = this.state.pendingQuestionSet;
    const question = set?.questions[set.currentIndex];
    if (!set?.currentPostId || !question) return;
    const text = renderQuestion(question, set.currentIndex, set.questions.length, ctx.formatter);
    void ctx.turnWaiting?.resolved(set.currentPostId, 'question', text, 'cancelled');
  }

  /** Same as `cancelQuestionMarker`, for a plan that will not be decided. */
  cancelPlanMarker(ctx: ExecutorContext): void {
    const pending = this.state.pendingApproval;
    if (pending?.type !== 'plan') return;
    void ctx.turnWaiting?.resolved(pending.postId, 'plan', renderPlanApproval(ctx.formatter), 'cancelled');
  }

  /**
   * Clear pending approval (e.g., when plan is already approved).
   */
  clearPendingApproval(): void {
    this.state.pendingApproval = null;
  }

  /**
   * Clear pending question set (e.g., when session ends).
   */
  clearPendingQuestionSet(): void {
    this.state.pendingQuestionSet = null;
  }

  /**
   * Advance to the next question in the pending question set.
   */
  advanceQuestionIndex(): void {
    if (this.state.pendingQuestionSet) {
      this.state.pendingQuestionSet.currentIndex++;
    }
  }

  // ---------------------------------------------------------------------------
  // Unified reaction handler
  // ---------------------------------------------------------------------------

  /**
   * Handle a reaction on any post managed by this executor.
   * Returns true if the reaction was handled, false otherwise.
   *
   * @param postId - The post ID the reaction was on
   * @param emoji - The emoji name that was used
   * @param user - Username of the user who reacted
   * @param action - Whether the reaction was 'added' or 'removed'
   * @param ctx - Executor context
   */
  async handleReaction(
    postId: string,
    emoji: string,
    user: string,
    action: 'added' | 'removed',
    ctx: ExecutorContext
  ): Promise<boolean> {
    ctx.logger.debug(`QuestionApprovalExecutor.handleReaction: postId=${formatShortId(postId)}, emoji=${emoji}, user=${user}, action=${action}`);

    // Only handle 'added' reactions
    if (action !== 'added') {
      ctx.logger.debug(`QuestionApprovalExecutor: ignoring ${action} reaction (only handling 'added')`);
      return false;
    }

    // Check pending question set
    if (this.state.pendingQuestionSet?.currentPostId === postId) {
      const index = getNumberEmojiIndex(emoji);
      if (index >= 0) {
        ctx.logger.debug(`Question answer reaction from @${user}: option ${index + 1}`);
        const handled = await this.handleQuestionAnswer(postId, index, ctx);
        ctx.logger.debug(`QuestionApprovalExecutor: question answer ${handled ? 'accepted' : 'rejected'}`);
        return handled;
      }
      ctx.logger.debug(`QuestionApprovalExecutor: emoji ${emoji} is not a number emoji, ignoring`);
      return false;
    }

    // Check pending approval
    if (this.state.pendingApproval?.postId === postId) {
      const approvalType = this.state.pendingApproval.type;
      const auditDecision = (approved: boolean) => {
        if (approvalType !== 'plan') return;
        auditLog(ctx.platform.platformId, {
          threadId: ctx.threadId,
          sessionId: ctx.sessionId,
          actor: user,
          kind: 'plan_approval',
          approved,
          detail: 'via reaction',
        });
      };
      if (isApprovalEmoji(emoji)) {
        ctx.logger.debug(`Approval reaction from @${user}: approved`);
        auditDecision(true);
        const handled = await this.handleApprovalResponse(postId, true, ctx);
        ctx.logger.debug(`QuestionApprovalExecutor: approval outcome=approved, handled=${handled}`);
        return handled;
      }
      if (isDenialEmoji(emoji)) {
        ctx.logger.debug(`Approval reaction from @${user}: denied`);
        auditDecision(false);
        const handled = await this.handleApprovalResponse(postId, false, ctx);
        ctx.logger.debug(`QuestionApprovalExecutor: approval outcome=denied, handled=${handled}`);
        return handled;
      }
      ctx.logger.debug(`QuestionApprovalExecutor: emoji ${emoji} is not an approval/denial emoji, ignoring`);
      return false;
    }

    // No pending state matched
    ctx.logger.debug(`QuestionApprovalExecutor: no pending state matches postId=${formatShortId(postId)}`);
    return false;
  }
}
