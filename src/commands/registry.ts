/**
 * Unified Command Registry
 *
 * Single source of truth for all commands and reactions.
 * This ensures the help message and system prompt stay in sync.
 */

// =============================================================================
// Types
// =============================================================================

/** Command categories for organizing help output */
export type CommandCategory =
  | 'session'      // Session control (!stop, !escape, !approve)
  | 'worktree'     // Git worktree management
  | 'collaboration' // Multi-user (!invite, !kick)
  | 'settings'     // Session settings (!permissions, !cd)
  | 'system'       // System commands (!update, !kill, !bug)
  | 'passthrough'; // Claude Code passthrough (/context, /cost)

/** Who can use this command */
export type CommandAudience =
  | 'user'         // Users type this in chat
  | 'claude'       // Claude can execute this
  | 'both';        // Both users and Claude

/** Command definition */
export interface CommandDefinition {
  /** Command name without ! prefix */
  command: string;
  /** Short description for help message */
  description: string;
  /** Optional argument placeholder (e.g., "<path>", "@user") */
  args?: string;
  /** Category for grouping in help */
  category: CommandCategory;
  /** Who can use this command */
  audience: CommandAudience;
  /** Additional notes for Claude's system prompt */
  claudeNotes?: string;
  /** Subcommands (for commands like !worktree, !update) */
  subcommands?: SubcommandDefinition[];
  /**
   * Whether Claude can execute this command from its output.
   * When true, the bot will parse Claude's output for this command
   * and execute it automatically.
   */
  claudeCanExecute?: boolean;
  /**
   * Whether executing this command returns a result to Claude.
   * When true, the command output is sent back to Claude in a <command-result> tag.
   */
  returnsResultToClaude?: boolean;
  /**
   * Whether this command can be used in the first message when starting a session.
   * When true, the command will be parsed and applied before session creation.
   * Commands that require an existing session (like !stop, !invite) should have this false/undefined.
   */
  worksInFirstMessage?: boolean;
  /**
   * Whether this command is stackable in the first message.
   * Stackable commands extract their value and allow further commands to be processed.
   * Example: "@bot !cd /tmp !permissions interactive do work" stacks !cd and !permissions.
   */
  isStackable?: boolean;
  /**
   * Whether this command is immediate (handles without starting a session).
   * Immediate commands like !help, !release-notes return after execution.
   */
  isImmediate?: boolean;
}

/** Subcommand definition */
export interface SubcommandDefinition {
  /** Subcommand name */
  name: string;
  /** Description */
  description: string;
  /** Optional argument placeholder */
  args?: string;
  /** Whether Claude can execute this subcommand */
  claudeCanExecute?: boolean;
  /** Whether this subcommand returns results to Claude */
  returnsResultToClaude?: boolean;
  /**
   * Whether this subcommand can be used in the first message (root message).
   * When true, the subcommand can be executed without an existing session.
   */
  worksInFirstMessage?: boolean;
}

/** Reaction definition */
export interface ReactionDefinition {
  /** Emoji */
  emoji: string;
  /** What it does */
  description: string;
  /** Context where this reaction is used */
  context: 'approval' | 'session' | 'both';
}

// =============================================================================
// Command Registry
// =============================================================================

/**
 * All available commands, organized by purpose.
 * This is the single source of truth for help and system prompt generation.
 */
export const COMMAND_REGISTRY: CommandDefinition[] = [
  // ---------------------------------------------------------------------------
  // Info Commands (work without session)
  // ---------------------------------------------------------------------------
  {
    command: 'help',
    description: 'Show available commands',
    category: 'system',
    audience: 'user',
    worksInFirstMessage: true,
    isImmediate: true,  // Returns help without starting session
  },
  {
    command: 'release-notes',
    description: 'Show release notes for current version',
    category: 'system',
    audience: 'user',
    worksInFirstMessage: true,
    isImmediate: true,  // Returns release notes without starting session
  },

  // ---------------------------------------------------------------------------
  // Session Control
  // ---------------------------------------------------------------------------
  {
    command: 'stop',
    description: 'Stop this session',
    category: 'session',
    audience: 'user',
    claudeNotes: 'Would kill your own session - do not use',
  },
  {
    command: 'escape',
    description: 'Interrupt current task (session stays active)',
    category: 'session',
    audience: 'user',
    claudeNotes: 'Would interrupt your own session - do not use',
  },
  {
    command: 'approve',
    description: 'Approve pending plan (alternative to 👍 reaction)',
    category: 'session',
    audience: 'user',
  },

  // ---------------------------------------------------------------------------
  // Git Worktree Management
  // ---------------------------------------------------------------------------
  {
    command: 'worktree',
    description: 'Create and switch to a git worktree',
    args: '<branch>',
    category: 'worktree',
    audience: 'both',
    claudeNotes: 'Result is sent back to you in a <command-result> tag',
    worksInFirstMessage: true,  // Can specify branch when starting session
    isStackable: true,  // !worktree branch-name can be followed by prompt
    subcommands: [
      { name: 'list', description: 'List all worktrees for the repo', claudeCanExecute: true, returnsResultToClaude: true, worksInFirstMessage: true },
      { name: 'switch', description: 'Switch to an existing worktree', args: '<branch>', worksInFirstMessage: true },
      { name: 'remove', description: 'Remove a worktree', args: '<branch>', worksInFirstMessage: true },
      { name: 'cleanup', description: 'Delete current worktree and switch back to repo', worksInFirstMessage: true },
      { name: 'off', description: 'Disable worktree prompts for this session', worksInFirstMessage: true },
    ],
  },

  // ---------------------------------------------------------------------------
  // Collaboration
  // ---------------------------------------------------------------------------
  {
    command: 'invite',
    description: 'Invite a user to this session',
    args: '@user',
    category: 'collaboration',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
  },
  {
    command: 'kick',
    description: 'Remove an invited user',
    args: '@user',
    category: 'collaboration',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
  },
  {
    command: 'github-email',
    description: 'Register your GitHub noreply email so you can be added as a Co-Authored-By on commits (find yours at https://github.com/settings/emails)',
    args: '<email> | reset',
    category: 'collaboration',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
  },

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  {
    command: 'cd',
    description: 'Change working directory (restarts Claude)',
    args: '<path>',
    category: 'settings',
    audience: 'both',
    claudeNotes: 'WARNING: This spawns a NEW Claude instance - you won\'t remember this conversation! Outside this session\'s own directories a user has to type it.',
    claudeCanExecute: true,
    returnsResultToClaude: false,
    worksInFirstMessage: true,
    isStackable: true,  // !cd /path can be followed by more commands or prompt
  },
  {
    command: 'permissions',
    description: 'Set permission mode (default prompts; auto lets Claude classify; bypass skips all)',
    args: 'default / auto / bypass',
    category: 'settings',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
    worksInFirstMessage: true,
    isStackable: true,  // !permissions <mode> can be followed by more commands or prompt
  },
  {
    command: 'mentions',
    description: 'Toggle quiet mode: only respond when @mentioned by name',
    args: 'on / off',
    category: 'settings',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
  },
  {
    command: 'budget',
    description: 'Show or set how much this session may use before Claude stops and waits for a message',
    args: '[<dollars> | off]',
    category: 'settings',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
  },
  {
    command: 'remember',
    description: "Save a note to this channel's shared memory (visible to all future sessions here)",
    args: '<text>',
    category: 'settings',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
  },
  {
    command: 'memory',
    description: 'Show channel memory; forget removes entries',
    args: '[forget <n|text> | forget all]',
    category: 'settings',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
    subcommands: [
      { name: 'forget', description: 'Remove one entry (by number or matching text), or all', args: '<n|text> | all' },
    ],
  },
  {
    command: 'routine',
    description: 'Create a scheduled routine from a natural-language request (confirmed with 👍 before saving)',
    args: '<schedule, task>',
    category: 'settings',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
  },
  {
    command: 'routines',
    description: 'List scheduled routines; pause/resume/delete/run manage them',
    args: '[pause|resume|delete|run <n>]',
    category: 'settings',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
    subcommands: [
      { name: 'pause', description: 'Pause a routine', args: '<n>' },
      { name: 'resume', description: 'Resume a paused routine', args: '<n>' },
      { name: 'delete', description: 'Delete a routine', args: '<n>' },
      { name: 'run', description: 'Run a routine now, outside its schedule', args: '<n>' },
    ],
  },
  {
    command: 'watch',
    description: 'Create an event trigger from a natural-language request (confirmed with 👍 before saving)',
    args: '<when ..., task>',
    category: 'settings',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
  },
  {
    command: 'watches',
    description: 'List event triggers; pause/resume/delete manage them',
    args: '[pause|resume|delete <n>]',
    category: 'settings',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
    subcommands: [
      { name: 'pause', description: 'Pause a watch', args: '<n>' },
      { name: 'resume', description: 'Resume a paused watch', args: '<n>' },
      { name: 'delete', description: 'Delete a watch', args: '<n>' },
    ],
  },

  {
    command: 'pr',
    description: 'List the pull requests followed in this thread',
    args: '[follow <url>|unfollow <number>]',
    category: 'settings',
    audience: 'user',
    claudeNotes: 'User decisions, not yours',
    subcommands: [
      { name: 'follow', description: 'Report checks, reviews and the merge of a GitHub pull request here', args: '<url>' },
      { name: 'unfollow', description: 'Stop following a pull request', args: '<number>' },
    ],
  },

  // ---------------------------------------------------------------------------
  // System
  // ---------------------------------------------------------------------------
  {
    command: 'update',
    description: 'Show auto-update status',
    category: 'system',
    audience: 'user',
    worksInFirstMessage: true,
    isImmediate: true,  // Shows status without starting session
    subcommands: [
      { name: 'now', description: 'Apply pending update immediately' },
      { name: 'defer', description: 'Defer pending update for 1 hour' },
    ],
  },
  {
    command: 'kill',
    description: 'Emergency shutdown (kills ALL sessions, exits bot)',
    category: 'system',
    audience: 'user',
  },
  {
    command: 'bug',
    description: 'Report a bug (creates GitHub issue)',
    args: '<description>',
    category: 'system',
    audience: 'both',
    claudeCanExecute: true,
    returnsResultToClaude: false,
  },
  {
    command: 'plugin',
    description: 'Manage Claude Code plugins',
    args: '<subcommand> [name]',
    category: 'system',
    audience: 'user',  // User only - security concern
    claudeNotes: 'User manages plugins themselves',
    subcommands: [
      { name: 'list', description: 'List installed plugins' },
      { name: 'install', description: 'Install a plugin (restarts Claude)', args: '<name>' },
      { name: 'uninstall', description: 'Uninstall a plugin (restarts Claude)', args: '<name>' },
    ],
  },

  // ---------------------------------------------------------------------------
  // Claude Code Passthrough — hidden from the !help table (mentioned in its
  // slash-command footer hint instead); each has an unconditional forwarding
  // handler in executor.ts, so these work even before the CLI's init event
  // populated availableSlashCommands.
  // ---------------------------------------------------------------------------
  {
    command: 'usage',
    description: 'Subscription quota: the session and weekly windows for this profile',
    args: '[all]',
    category: 'system',
    audience: 'both',
    worksInFirstMessage: true,
    isImmediate: true,  // Answers from the account pool without starting a session
    claudeNotes: 'Quota windows, not this session\'s cost — see !cost for that',
    subcommands: [
      { name: 'all', description: 'Every account this bot is configured with', worksInFirstMessage: true },
    ],
  },
  {
    command: 'context',
    description: 'Show context usage',
    category: 'passthrough',
    audience: 'both',
  },
  {
    command: 'cost',
    description: 'Show session cost',
    category: 'passthrough',
    audience: 'both',
  },
  {
    command: 'compact',
    description: 'Compact conversation',
    category: 'passthrough',
    audience: 'both',
  },
  {
    command: 'model',
    description: 'Show or switch the model for this session (e.g. !model sonnet)',
    category: 'passthrough',
    audience: 'both',
  },
  {
    command: 'effort',
    description: 'Set reasoning effort: low|medium|high|xhigh|max|auto (e.g. !effort high)',
    category: 'passthrough',
    audience: 'both',
  },
];

// =============================================================================
// Reaction Registry
// =============================================================================

/**
 * All available reactions for controlling sessions.
 */
export const REACTION_REGISTRY: ReactionDefinition[] = [
  { emoji: '👍', description: 'Approve action', context: 'approval' },
  { emoji: '✅', description: 'Approve all', context: 'approval' },
  { emoji: '👎', description: 'Deny', context: 'approval' },
  { emoji: '⏸️', description: 'Interrupt current task (session stays active)', context: 'session' },
  { emoji: '❌', description: 'Stop session', context: 'session' },
  { emoji: '🛑', description: 'Stop session', context: 'session' },
];

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Get commands that should appear in user help (!help command).
 * Excludes passthrough commands which are internal.
 */
export function getUserHelpCommands(): CommandDefinition[] {
  return COMMAND_REGISTRY.filter(cmd =>
    cmd.category !== 'passthrough' &&
    (cmd.audience === 'user' || cmd.audience === 'both')
  );
}

/**
 * Get commands that Claude can execute.
 */
export function getClaudeExecutableCommands(): CommandDefinition[] {
  return COMMAND_REGISTRY.filter(cmd =>
    (cmd.audience === 'claude' || cmd.audience === 'both') &&
    !cmd.claudeNotes?.includes('do not use')
  );
}

/**
 * Get commands that Claude should NOT use (with reasons).
 */
export function getClaudeAvoidCommands(): Array<{ command: string; reason: string }> {
  return COMMAND_REGISTRY
    .filter(cmd => cmd.claudeNotes?.includes('do not use') || cmd.claudeNotes?.includes('User decisions'))
    .map(cmd => ({
      command: cmd.command,
      reason: cmd.claudeNotes ?? '',
    }));
}

/**
 * Build a Set of command strings that Claude is allowed to execute.
 * This is used by the parser to validate Claude's output commands.
 *
 * Returns commands in the format used by the parser:
 * - 'cd' for simple commands
 * - 'worktree list' for subcommands
 */
export function buildClaudeAllowedCommandsSet(): Set<string> {
  const allowed = new Set<string>();

  for (const cmd of COMMAND_REGISTRY) {
    // Check main command
    if (cmd.claudeCanExecute) {
      allowed.add(cmd.command);
    }

    // Check subcommands
    if (cmd.subcommands) {
      for (const sub of cmd.subcommands) {
        if (sub.claudeCanExecute) {
          allowed.add(`${cmd.command} ${sub.name}`);
        }
      }
    }
  }

  return allowed;
}

