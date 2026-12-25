/**
 * Command Parser Module
 *
 * Shared command parsing logic for both user messages and Claude output.
 * Centralizes the definition of available commands and their parsing.
 */

import { buildClaudeAllowedCommandsSet } from './registry.js';

// =============================================================================
// Command Definitions
// =============================================================================

/**
 * Parsed command result
 */
export interface ParsedCommand {
  /** The command name (without !) */
  command: string;
  /** Arguments for the command */
  args?: string;
  /** The full match string (for removal from text) */
  match: string;
}

/**
 * Extended parsed command with remainder text for stacking.
 */
export interface ParsedCommandWithRemainder extends ParsedCommand {
  /** Text after the command (for first-message stacking) */
  remainder?: string;
}

/**
 * Commands that Claude is allowed to execute from its output.
 * Only safe commands that don't modify access control or security settings.
 *
 * This is derived from the unified command registry where commands have
 * `claudeCanExecute: true` set.
 *
 * Commands marked with `returnsResultToClaude: true` will have their output
 * sent back to Claude in a <command-result> tag.
 */
export const CLAUDE_ALLOWED_COMMANDS = buildClaudeAllowedCommandsSet();

/**
 * All available commands and their patterns.
 * Each entry is [command, pattern] where pattern captures optional args.
 */
const COMMAND_PATTERNS: Array<[string, RegExp]> = [
  // Session control
  ['stop', /^!(?:stop|cancel)\s*$/i],
  ['escape', /^!(?:escape|interrupt)\s*$/i],
  ['approve', /^!(?:approve|yes)\s*$/i],
  ['help', /^!help\s*$/i],
  ['release-notes', /^!(?:release-notes|changelog)\s*$/i],

  // Directory/worktree
  ['cd', /^!cd\s+(.+)$/i],
  ['worktree', /^!worktree\s+(\S+(?:\s+.*)?)$/i],

  // User management
  ['invite', /^!invite\s+@?([\w.-]+)\s*$/i],
  ['kick', /^!kick\s+@?([\w.-]+)\s*$/i],

  // Permissions — accepts the canonical modes (default|auto|bypass) plus the
  // legacy `interactive` (→ default) and `skip` (→ bypass) aliases.
  ['permissions', /^!permissions?\s+(default|auto|bypass|interactive|skip)\s*$/i],

  // Quiet mode — only respond when @mentioned. Bare !mentions toggles;
  // optional on/off makes it idempotent.
  ['mentions', /^!mentions(?:\s+(on|off))?\s*$/i],

  // Spend limit for this session: bare shows it.
  ['budget', /^!budget(?:\s+(off|\$?\d+(?:\.\d+)?))?\s*$/i],

  // Channel memory — !remember <text> saves a note; !memory shows/forgets.
  ['remember', /^!remember\s+([\s\S]+)$/i],
  ['memory', /^!memory(?:\s+([\s\S]+))?$/i],

  // Scheduled routines — !routine creates (natural language), !routines manages.
  ['routines', /^!routines(?:\s+([\s\S]+))?$/i],
  ['routine', /^!routine\s+([\s\S]+)$/i],
  // Event triggers — !watch creates (natural language), !watches manages.
  ['watches', /^!watches(?:\s+([\s\S]+))?$/i],
  ['watch', /^!watch\s+([\s\S]+)$/i],

  // Pull requests followed in this thread
  ['pr', /^!pr(?:\s+([\s\S]+))?$/i],

  // Updates
  ['update', /^!update(?:\s+(now|defer))?\s*$/i],

  // Claude Code passthrough commands
  ['context', /^!context\s*$/i],
  ['cost', /^!cost\s*$/i],
  ['compact', /^!compact\s*$/i],
  ['model', /^!model(?:\s+(\S+))?\s*$/i],
  ['effort', /^!effort(?:\s+(\S+))?\s*$/i],

  // Plugin management
  ['plugin', /^!plugin(?:\s+(.+))?$/i],

  // Emergency
  ['kill', /^!kill\s*$/i],

  // Bug reporting
  ['bug', /^!bug(?:\s+(.+))?$/i],

  // Catch-all for dynamic slash commands (checked last)
  // Matches any !word or !word args pattern that wasn't caught above
  // The handler will verify if it's a valid slash command from init event
  ['_dynamic', /^!([a-z][-a-z0-9]*)(?:\s+(.+))?$/i],
];

// =============================================================================
// Parser Functions
// =============================================================================

/**
 * Parse a command from text content.
 *
 * @param text - The text to parse (should be trimmed)
 * @returns Parsed command or null if no command found
 */
export function parseCommand(text: string): ParsedCommand | null {
  for (const [command, pattern] of COMMAND_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      // Special handling for _dynamic pattern - extract actual command name
      if (command === '_dynamic') {
        return {
          command: match[1].toLowerCase(),  // The actual command name (e.g., 'review')
          args: match[2]?.trim(),            // The actual args (e.g., '--detailed')
          match: match[0],
        };
      }
      return {
        command,
        args: match[1]?.trim(),
        match: match[0],
      };
    }
  }
  return null;
}

/**
 * Parse a command from Claude's assistant output.
 * Uses multiline matching since the command may be in the middle of text.
 *
 * Only returns commands that Claude is allowed to execute.
 *
 * @param text - The full assistant text output
 * @returns Parsed command or null if no allowed command found
 */
export function parseClaudeCommand(text: string): ParsedCommand | null {
  // For Claude output, we only allow specific commands
  // and they must be on their own line

  // Check for !cd command
  const cdMatch = text.match(/^!cd\s+([\w~./-]+)\s*$/m);
  if (cdMatch && CLAUDE_ALLOWED_COMMANDS.has('cd')) {
    return {
      command: 'cd',
      args: cdMatch[1],
      match: cdMatch[0].trimEnd(),  // Remove trailing whitespace/newline
    };
  }

  // Check for !worktree list command
  const worktreeListMatch = text.match(/^!worktree\s+list\s*$/m);
  if (worktreeListMatch && CLAUDE_ALLOWED_COMMANDS.has('worktree list')) {
    return {
      command: 'worktree list',
      args: undefined,
      match: worktreeListMatch[0].trimEnd(),
    };
  }

  // Check for !bug command
  const bugMatch = text.match(/^!bug\s+(.+)$/m);
  if (bugMatch && CLAUDE_ALLOWED_COMMANDS.has('bug')) {
    return {
      command: 'bug',
      args: bugMatch[1].trim(),
      match: bugMatch[0].trimEnd(),
    };
  }

  return null;
}

/**
 * Check if a command is allowed to be executed by Claude.
 */
export function isClaudeAllowedCommand(command: string): boolean {
  return CLAUDE_ALLOWED_COMMANDS.has(command);
}

/**
 * Remove a command from text (for cleaning up display).
 *
 * @param text - Original text
 * @param command - The parsed command to remove
 * @returns Text with command removed and trimmed
 */
export function removeCommandFromText(text: string, command: ParsedCommand): string {
  return text.replace(command.match, '').trim();
}

// =============================================================================
// First-Message Command Parsing (with stacking support)
// =============================================================================

/**
 * Patterns for stackable first-message commands.
 * These extract the command argument AND the remaining text for stacking.
 *
 * Pattern format: [command, regex, argGroup, remainderGroup]
 * - argGroup: which capture group contains the command argument
 * - remainderGroup: which capture group contains the remaining text
 */
const STACKABLE_PATTERNS: Array<[string, RegExp, number, number]> = [
  // !cd <path> [remainder]
  ['cd', /^!cd\s+(\S+)(?:\s+(.*))?$/i, 1, 2],
  // !permissions <mode> [remainder]. Accepts all canonical and legacy modes.
  ['permissions', /^!permissions?\s+(default|auto|bypass|interactive|skip)(?:\s+(.*))?$/i, 1, 2],
  // !worktree - capture everything after !worktree as args
  // The executor will parse subcommand vs branch from the args
  ['worktree', /^!worktree\s+(.+)$/i, 1, -1],  // -1 means no remainder group
];

/**
 * Patterns for immediate first-message commands (no stacking, return immediately).
 *
 * The optional third element is the capture group holding the command's
 * argument. Without it a command that takes one degrades silently on this
 * path — `!usage all` would parse as bare `!usage` and quietly answer a
 * different question, which is worse than not running at all.
 */
const IMMEDIATE_PATTERNS: Array<[string, RegExp, number?]> = [
  ['help', /^!help\s*$/i],
  ['release-notes', /^!(?:release-notes|changelog)\s*$/i],
  ['update', /^!update\s*$/i],
  ['usage', /^!usage(?:\s+(all))?\s*$/i, 1],
];

/**
 * Parse a command from first-message text, supporting stacking.
 *
 * For stackable commands like !cd and !permissions, extracts the command
 * argument and returns the remaining text for further processing.
 *
 * For immediate commands like !help, returns no remainder (command handles everything).
 *
 * @param text - The text to parse (should be trimmed)
 * @returns Parsed command with remainder, or null if no command found
 */
export function parseCommandWithRemainder(text: string): ParsedCommandWithRemainder | null {
  // Try immediate patterns first
  for (const [command, pattern, argGroup] of IMMEDIATE_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return {
        command,
        args: argGroup !== undefined ? match[argGroup] : undefined,
        match: match[0],
        remainder: undefined,
      };
    }
  }

  // Try stackable patterns
  for (const [command, pattern, argGroup, remainderGroup] of STACKABLE_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return {
        command,
        args: match[argGroup]?.trim(),
        match: match[0],
        // -1 means no remainder group
        remainder: remainderGroup >= 0 ? (match[remainderGroup]?.trim() || undefined) : undefined,
      };
    }
  }

  return null;
}
