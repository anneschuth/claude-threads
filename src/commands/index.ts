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

// Registry exports (single source of truth for commands)
export {
  COMMAND_REGISTRY,
} from './registry.js';

// System prompt generator exports
export {
  generateChatPlatformPrompt,
  buildAppendSystemPrompt,
} from './system-prompt-generator.js';
