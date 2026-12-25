/**
 * Context prompt module
 *
 * Handles offering users the option to include previous thread context
 * when a session restarts (via !cd, worktree creation, or mid-thread @mention).
 */

export {
  // Functions
  getThreadMessagesForContext,
  formatContextForClaude,
  // High-level handlers
  offerContextPrompt,
} from './handler.js';

export type {
  ContextPromptHandler,
} from './handler.js';
