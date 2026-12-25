/**
 * Commands module exports
 */

// Parser exports
export {
  parseCommand,
  parseClaudeCommand,
  parseCommandWithRemainder,
  isClaudeAllowedCommand,
  removeCommandFromText,
} from './parser.js';

// Executor exports
export {
  executeCommand,
  isDynamicSlashCommand,
  handleDynamicSlashCommand,
} from './executor.js';

// Types exports
export type {
  CommandExecutorContext,
} from './types.js';

// Registry exports (single source of truth for commands)
export {
  COMMAND_REGISTRY,
} from './registry.js';

// System prompt generator exports
export {
  generateChatPlatformPrompt,
  buildAppendSystemPrompt,
} from './system-prompt-generator.js';
