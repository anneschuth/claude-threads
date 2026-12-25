/**
 * Tool Formatter Registry
 *
 * This module provides a plugin-based system for formatting tool calls
 * in chat platforms. Each tool (or group of tools) can register a
 * formatter that knows how to display it.
 *
 * Usage:
 * ```typescript
 * import { toolFormatterRegistry } from './operations/tool-formatters';
 *
 * const result = toolFormatterRegistry.format('Read', { file_path: '/foo/bar.ts' }, {
 *   formatter: platformFormatter,
 *   detailed: true,
 * });
 *
 * console.log(result.display); // "📄 **Read** `~/bar.ts`"
 * ```
 */

// Export types
export type {
  ToolFormatOptions,
  ToolFormatResult,
  ToolInput,
  ToolFormatter,
  ToolFormatterRegistryInterface,
  WorktreeContext,
} from './types.js';

// Export utilities
export {
  shortenPath,
  parseMcpToolName,
  escapeRegExp,
  escapeCodeBlockContent,
} from './utils.js';

export type { McpToolParts } from './utils.js';

// Export registry class and instance
export { ToolFormatterRegistry, toolFormatterRegistry } from './registry.js';

// Export individual formatters (for testing and customization)
export { fileToolsFormatter } from './file-tools.js';
export { bashToolFormatter } from './bash-tools.js';
export { taskToolsFormatter } from './task-tools.js';
export { chromeToolsFormatter } from './chrome-tools.js';
export { webToolsFormatter } from './web-tools.js';
export { skillToolsFormatter } from './skill-tools.js';
export { shellToolsFormatter } from './shell-tools.js';
export { notebookToolsFormatter } from './notebook-tools.js';
export { playwrightToolsFormatter } from './playwright-tools.js';
export { figmaToolsFormatter } from './figma-tools.js';
export { context7ToolsFormatter } from './context7-tools.js';

// ---------------------------------------------------------------------------
// Register all built-in formatters
// ---------------------------------------------------------------------------

import { toolFormatterRegistry } from './registry.js';
import { fileToolsFormatter } from './file-tools.js';
import { bashToolFormatter } from './bash-tools.js';
import { taskToolsFormatter } from './task-tools.js';
import { chromeToolsFormatter } from './chrome-tools.js';
import { webToolsFormatter } from './web-tools.js';
import { skillToolsFormatter } from './skill-tools.js';
import { shellToolsFormatter } from './shell-tools.js';
import { notebookToolsFormatter } from './notebook-tools.js';
import { playwrightToolsFormatter } from './playwright-tools.js';
import { figmaToolsFormatter } from './figma-tools.js';
import { context7ToolsFormatter } from './context7-tools.js';

// Register all formatters with the default registry
toolFormatterRegistry.register(fileToolsFormatter);
toolFormatterRegistry.register(bashToolFormatter);
toolFormatterRegistry.register(taskToolsFormatter);
toolFormatterRegistry.register(chromeToolsFormatter);
toolFormatterRegistry.register(webToolsFormatter);
toolFormatterRegistry.register(skillToolsFormatter);
toolFormatterRegistry.register(shellToolsFormatter);
toolFormatterRegistry.register(notebookToolsFormatter);
toolFormatterRegistry.register(playwrightToolsFormatter);
toolFormatterRegistry.register(figmaToolsFormatter);
toolFormatterRegistry.register(context7ToolsFormatter);

// ---------------------------------------------------------------------------
// Convenience Functions
// ---------------------------------------------------------------------------

import type { PlatformFormatter } from '../../platform/formatter.js';
import { escapeCodeBlockContent } from './utils.js';
import type { ToolInput } from './types.js';

export interface FormatOptions {
  /** Include detailed previews (diffs, file content). Default: false */
  detailed?: boolean;
  /** Max command length for Bash. Default: 50 */
  maxCommandLength?: number;
  /** Max path display length. Default: 60 */
  maxPathLength?: number;
  /** Max lines to show in previews. Default: 20 for diff, 6 for content */
  maxPreviewLines?: number;
  /** Worktree info for shortening paths (if session is in a worktree) */
  worktreeInfo?: { path: string; branch: string };
}

/**
 * Format a tool use for display in chat platforms.
 *
 * Note: This is an internal helper. Use toolFormatterRegistry.format() directly for new code.
 *
 * @param toolName - The name of the tool being called
 * @param input - The tool input parameters
 * @param formatter - Platform-specific markdown formatter
 * @param options - Formatting options
 * @returns Formatted string or null if the tool should not be displayed
 */
function formatToolUse(
  toolName: string,
  input: ToolInput,
  formatter: PlatformFormatter,
  options: FormatOptions = {}
): string | null {
  const result = toolFormatterRegistry.format(toolName, input, {
    formatter,
    detailed: options.detailed ?? false,
    maxCommandLength: options.maxCommandLength,
    maxPreviewLines: options.maxPreviewLines,
    worktreeInfo: options.worktreeInfo,
  });

  // Return null for hidden tools (Task, TodoWrite, etc.)
  if (!result.display) return null;

  return result.display;
}

// Export for testing only (not re-exported from operations/index.ts)
export { formatToolUse as _formatToolUse };

/** Same reasoning and size as the Bash command in a permission prompt. */
const PERMISSION_DETAILS_MAX = 1500;

/**
 * Tools whose permission text already names what they act on (a command, a
 * path), or that the prompt never handles as a tool. For every other tool, MCP
 * tools above all, the input is shown: a name alone says nothing about what the
 * call will do, or which data a URL carries out.
 */
const SELF_EXPLANATORY_TOOLS = new Set([
  'Bash', 'Read', 'Edit', 'MultiEdit', 'Write', 'Glob', 'ExitPlanMode', 'AskUserQuestion', 'TodoWrite',
]);

/** Text somebody has to judge before approving, in a code block it cannot break out of. */
export function formatPermissionDetails(text: string, formatter: PlatformFormatter): string {
  const points = Array.from(text);
  const hidden = points.length - PERMISSION_DETAILS_MAX;
  const shown = hidden > 0 ? points.slice(0, PERMISSION_DETAILS_MAX).join('') : text;
  return formatter.formatCodeBlock(
    escapeCodeBlockContent(shown) + (hidden > 0 ? `\n[... ${hidden} more characters not shown]` : ''),
  );
}

/**
 * Format tool info for permission prompts (simpler format).
 *
 * @param toolName - The name of the tool
 * @param input - The tool input parameters
 * @param formatter - Platform-specific markdown formatter
 * @param options - Formatting options (including worktreeInfo for path shortening)
 * @returns Formatted string for permission prompts
 */
export function formatToolForPermission(
  toolName: string,
  input: ToolInput,
  formatter: PlatformFormatter,
  options: FormatOptions = {}
): string {
  const result = toolFormatterRegistry.format(toolName, input, {
    formatter,
    detailed: false, // Permission prompts are never detailed
    worktreeInfo: options.worktreeInfo,
  });

  // Fall back to the display text: most formatters used to echo their
  // display into permissionText verbatim — the fallback makes that echo
  // unnecessary, so formatters only set permissionText when it DIFFERS.
  const summary = result.permissionText ?? result.display ?? toolName;
  if (SELF_EXPLANATORY_TOOLS.has(toolName) || !input || Object.keys(input).length === 0) return summary;
  return `${summary}\n${formatPermissionDetails(JSON.stringify(input, null, 2), formatter)}`;
}
