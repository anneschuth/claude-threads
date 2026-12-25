/**
 * Command Executor
 *
 * Unified command execution for both root messages and in-session messages.
 * This is the single place where all commands are handled.
 */

import { COMMAND_REGISTRY } from './registry.js';
import type { PermissionMode } from '../config/index.js';
import type {
  CommandExecutorContext,
  CommandHandler,
  CommandHandlerMap,
  CommandResult,
  InSessionCommandContext,
} from './types.js';
import { generateHelpMessage } from './help-generator.js';
import { getReleaseNotes, formatReleaseNotes } from '../changelog.js';
import { formatSponsorFooter } from '../sponsor.js';
import { VERSION } from '../version.js';
import { neutralizeFileMentions } from '../utils/untrusted-text.js';
import * as commands from '../operations/commands/index.js';
import * as plugin from '../operations/plugin/index.js';
import * as worktrees from '../operations/worktree/index.js';

// =============================================================================
// Command Handler Registry
// =============================================================================

const handlers: CommandHandlerMap = new Map();

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Get command definition from registry.
 */
function getCommandDef(command: string) {
  return COMMAND_REGISTRY.find((c) => c.command === command);
}

/**
 * Get subcommand definition from a command.
 */
function getSubcommandDef(command: string, subcommand: string) {
  const cmdDef = getCommandDef(command);
  return cmdDef?.subcommands?.find((s) => s.name === subcommand);
}

type InSessionHandler = (ctx: InSessionCommandContext, args?: string) => Promise<unknown>;

/** A command that needs a running session. In a first message it is not a command at all. */
function inSessionForAnyone(run: InSessionHandler): CommandHandler {
  return async (ctx, args) => {
    const { session } = ctx;
    if (!session) return { handled: false };
    await run({ ...ctx, session }, args);
    return { handled: true };
  };
}

/** Same, but ignored (and still consumed) when the sender has no access to the session. */
function inSession(run: InSessionHandler): CommandHandler {
  return inSessionForAnyone(async (ctx, args) => {
    if (ctx.isAllowed) await run(ctx, args);
  });
}

async function postUsage(ctx: CommandExecutorContext, ...examples: string[]): Promise<void> {
  await ctx.client.createPost(
    `⚠️ Usage: ${examples.map((e) => ctx.formatter.formatCode(e)).join(' or ')}`,
    ctx.threadId
  );
}

// =============================================================================
// Command Handlers
// =============================================================================

/**
 * Handle !help command.
 */
const handleHelp: CommandHandler = async (ctx) => {
  const helpMessage = generateHelpMessage(ctx.formatter, {
    bugReportsEnabled: ctx.sessionManager.getBugReportsEnabled(),
  });
  await ctx.client.createPost(helpMessage, ctx.threadId);
  return { handled: true };
};

/**
 * Handle !release-notes command.
 */
const handleReleaseNotes: CommandHandler = async (ctx) => {
  const notes = getReleaseNotes(VERSION);
  if (notes) {
    await ctx.client.createPost(
      `${formatReleaseNotes(notes, ctx.formatter)}\n\n${formatSponsorFooter(ctx.formatter)}`,
      ctx.threadId
    );
  } else {
    await ctx.client.createPost(
      `📋 ${ctx.formatter.formatBold(`claude-threads v${VERSION}`)}\n\nRelease notes not available. See ${ctx.formatter.formatLink('GitHub releases', 'https://github.com/anneschuth/claude-threads/releases')}.`,
      ctx.threadId
    );
  }
  return { handled: true };
};

/**
 * Handle !update command.
 */
const handleUpdate: CommandHandler = async (ctx, args) => {
  if (!ctx.session) {
    // First message: just show status without starting session
    await ctx.sessionManager.showUpdateStatusWithoutSession(
      ctx.client.platformId,
      ctx.threadId
    );
    return { handled: true };
  }

  const updates = ctx.sessionManager.getAutoUpdateManager();
  switch (args?.toLowerCase()) {
    case 'now':
      await commands.forceUpdateNow(ctx.session, ctx.username, updates);
      break;
    case 'defer':
      await commands.deferUpdate(ctx.session, ctx.username, updates);
      break;
    default:
      if (ctx.isAllowed) await commands.showUpdateStatus(ctx.session, updates, ctx.sessionManager.getContext());
  }
  return { handled: true };
};

/**
 * Handle !usage / !usage all.
 *
 * Posts directly rather than going through the session manager: quota is a
 * property of the seat, not of a session, and the question is most often asked
 * before starting one.
 */
const handleUsage: CommandHandler = async (ctx, args) => {
  // Self-gating, unlike most handlers: the first-message and paused paths
  // authorize before dispatch, but the in-session path does not — so without
  // this any channel member replying `!usage all` inside someone's thread
  // spawns one `claude` per pooled seat (10s each) and gets the pool's
  // account ids, plan badges and emails back.
  //
  // `isAllowed` here is isUserAllowedInSession(): the platform allowlist OR a
  // session invitee. An invitee is a collaborator the owner chose, so this
  // reads as "authorized in this thread" rather than "on the allowlist" —
  // documented that way in CONFIGURATION.md (Codex review caught the two
  // diverging). Tightening it to `ctx.client.isUserAllowed` is one line if
  // the pool should be narrower than the session.
  if (!ctx.isAllowed) {
    return { handled: true };
  }

  const all = args?.trim().toLowerCase() === 'all';
  const { collectUsage, renderProfiles } = await import('../usage/index.js');

  // Report the seats the router is actually deciding between. Without the
  // pool, `!usage all` would list ~/.claude-* directories the bot has stopped
  // using and none of the accounts burning tokens.
  const rendered = renderProfiles(
    await collectUsage({
      all,
      accounts: ctx.sessionManager.getClaudeAccounts(),
      // Scoped to the platform: platformId is the session store's privacy
      // boundary, and an unscoped thread-id lookup could bind this row to
      // another platform's session — reporting a seat this thread does not
      // run on, which is a plausible answer to a different question.
      sessionAccountId: ctx.sessionManager.getPersistedSession(
        ctx.threadId,
        ctx.client.platformId
      )?.claudeAccountId,
    }),
    { showEmails: ctx.sessionManager.getUsageShowEmails() }
  );
  await ctx.client.createPost(`\`\`\`\n${rendered}\n\`\`\``, ctx.threadId);
  return { handled: true };
};

const handleStop = inSession((ctx) =>
  commands.cancelSession(ctx.session, ctx.username, ctx.sessionManager.getContext()));

const handleEscape = inSession((ctx) => commands.interruptSession(ctx.session, ctx.username));

const handleApprove = inSession((ctx) =>
  commands.approvePendingPlan(ctx.session, ctx.username, ctx.sessionManager.getContext()));

/** `!invite @user`. The command itself checks who may invite, and answers. */
const handleInvite = inSessionForAnyone(async (ctx, args) => {
  if (args) await commands.inviteUser(ctx.session, args, ctx.username, ctx.sessionManager.getContext());
});

/** `!kick @user`. The command itself checks who may kick, and answers. */
const handleKick = inSessionForAnyone(async (ctx, args) => {
  if (args) await commands.kickUser(ctx.session, args, ctx.username, ctx.sessionManager.getContext());
});

/**
 * Handle !github-email command — self-only, no isAllowed gate. Anyone in the
 * thread (including unauthorized senders) can register their address; this is
 * what makes the !invite onboarding flow practical. The handler itself only
 * mutates the caller's own entry so there's no privilege-escalation surface.
 */
const handleGitHubEmail = inSessionForAnyone((ctx, args) =>
  commands.setGitHubEmail(ctx.session, ctx.username, args, ctx.sessionManager.getContext()));

/** `!remember <text>`: save a note to the channel's shared memory. */
const handleRemember = inSession(async (ctx, args) => {
  if (!args?.trim()) {
    await postUsage(ctx, '!remember <text>');
    return;
  }
  await commands.rememberEntry(ctx.session, args, ctx.username, ctx.sessionManager.getContext());
});

/** `!memory`: show channel memory, or `forget <n|text>|all`. */
const handleMemory = inSession(async (ctx, args) => {
  const trimmed = args?.trim();
  if (!trimmed) {
    await commands.showMemory(ctx.session, ctx.username, ctx.sessionManager.getContext());
    return;
  }
  const forgetMatch = trimmed.match(/^forget\s+([\s\S]+)$/i);
  if (forgetMatch) {
    await commands.forgetMemory(ctx.session, forgetMatch[1].trim(), ctx.username, ctx.sessionManager.getContext());
    return;
  }
  await postUsage(ctx, '!memory', '!memory forget <n|text>', '!memory forget all');
});

/** `!routine <natural language>`: propose a scheduled routine. */
const handleRoutine = inSession(async (ctx, args) => {
  if (!args?.trim()) {
    await postUsage(ctx, '!routine every weekday at 9:00, <task>');
    return;
  }
  await commands.createRoutine(ctx.session, args, ctx.username, ctx.sessionManager.getContext());
});

/** `!routines`: list/pause/resume/delete/run routines. */
const handleRoutines = inSession((ctx, args) =>
  commands.manageRoutines(ctx.session, args, ctx.username, ctx.sessionManager.getContext()));

/** `!watch <natural language>`: propose an event trigger. */
const handleWatch = inSession(async (ctx, args) => {
  if (!args?.trim()) {
    await postUsage(ctx, '!watch when <something happens>, <task>');
    return;
  }
  await commands.createWatch(ctx.session, args, ctx.username, ctx.sessionManager.getContext());
});

/** `!watches`: list/pause/resume/delete watches. */
const handleWatches = inSession((ctx, args) =>
  commands.manageWatches(ctx.session, args, ctx.username, ctx.sessionManager.getContext()));

/**
 * `!pr`: the pull requests followed in this thread. In a paused thread
 * message-handler.ts runs the command itself.
 */
const handlePullRequests = inSession((ctx, args) =>
  commands.managePullRequests(ctx.client.platformId, ctx.threadId, args, ctx.username, ctx.sessionManager.getContext()));

/**
 * Handle !cd command.
 */
const handleCd: CommandHandler = async (ctx, args) => {
  if (!args) {
    return { handled: false };
  }

  if (!ctx.session) {
    // First message: store in session options for later
    return {
      sessionOptions: { workingDir: args },
      continueProcessing: true,
    };
  }

  // In-session: change directory immediately
  await commands.changeDirectory(ctx.session, args, ctx.username, ctx.sessionManager.getContext());
  return { handled: true };
};

/**
 * Normalize a `!permissions` argument to one of the three canonical modes.
 * Accepts `default`, `auto`, `bypass` directly plus legacy aliases
 * `interactive` (→ default) and `skip` (→ bypass).
 * Returns null for unknown values.
 */
function parsePermissionMode(
  arg: string | undefined,
): PermissionMode | null {
  switch (arg?.toLowerCase()) {
    case 'default':
    case 'interactive':
      return 'default';
    case 'auto':
      return 'auto';
    case 'bypass':
    case 'skip':
      return 'bypass';
    default:
      return null;
  }
}

/**
 * Handle !permissions command.
 *
 * Accepts `default` | `auto` | `bypass` (canonical) and `interactive` | `skip`
 * (legacy aliases). In first-message context, sets the session's initial mode.
 * In-session, respawns Claude with the new mode.
 */
const handlePermissions: CommandHandler = async (ctx, args) => {
  const mode = parsePermissionMode(args);

  if (!ctx.session) {
    if (mode) {
      return {
        sessionOptions: {
          permissionMode: mode,
          // Legacy field kept in sync so older consumers still see the downgrade.
          forceInteractivePermissions: mode === 'default',
        },
        continueProcessing: true,
      };
    }
    return { handled: false };
  }

  // In-session: change mode and respawn.
  if (!mode) {
    await ctx.client.createPost(
      `⚠️ Unknown permission mode. Usage: \`!permissions default|auto|bypass\` (aliases: \`interactive\`, \`skip\`).`,
      ctx.threadId,
    );
    return { handled: true };
  }

  await commands.setSessionPermissionMode(ctx.session, ctx.username, mode, ctx.sessionManager.getContext());
  return { handled: true };
};

/** `!mentions`: toggle quiet mode (respond only when @mentioned, #402). */
const handleMentions = inSession((ctx, args) =>
  commands.setRespondOnlyWhenMentioned(ctx.session, ctx.username, args, ctx.sessionManager.getContext()));

/** `!budget`: show or set this session's spend limit. */
const handleBudget = inSession((ctx, args) =>
  commands.showOrSetBudget(ctx.session, ctx.username, args, ctx.sessionManager.getContext()));

/**
 * Handle !worktree command (unified handling for subcommands and branch creation).
 */
const handleWorktree: CommandHandler = async (ctx, args) => {
  const { session } = ctx;
  const parts = args?.split(/\s+/) || [];
  const subcommandOrBranch = parts[0]?.toLowerCase();
  const subArgs = parts.slice(1).join(' ');
  const originalFirstArg = parts[0]; // Keep original case for branch names

  // Check if this is a known subcommand
  const subDef = getSubcommandDef('worktree', subcommandOrBranch);

  if (subDef) {
    // Check if subcommand works in current context
    if (!session && !subDef.worksInFirstMessage) {
      return { handled: false };
    }

    // Handle known subcommands
    switch (subcommandOrBranch) {
      case 'list':
        // In first-message context, use session-less version
        if (!session) {
          await ctx.sessionManager.listWorktreesWithoutSession(ctx.client.platformId, ctx.threadId);
        } else {
          // Branches and paths on the bot's machine: not for everyone in the channel.
          if (ctx.isAllowed) await worktrees.listWorktreesCommand(session);
        }
        return { handled: true };

      case 'switch': {
        if (!subArgs) {
          await ctx.client.createPost(
            `❌ Usage: ${ctx.formatter.formatCode('!worktree switch <branch>')}`,
            ctx.threadId
          );
          return { handled: true };
        }

        // Parse branch name (first word) and remaining text as prompt
        const switchParts = subArgs.split(/\s+/);
        const branchName = switchParts[0];
        const remainingPrompt = switchParts.slice(1).join(' ').trim();

        if (!session) {
          // First message: if there's a prompt, start session in that worktree
          if (remainingPrompt) {
            return {
              worktreeBranch: branchName,
              continueProcessing: false,
              remainingText: remainingPrompt,
              sessionOptions: { switchToExisting: true },
            };
          }
          // No prompt - just switch without starting session
          await ctx.sessionManager.switchToWorktreeWithoutSession(
            ctx.client.platformId,
            ctx.threadId,
            branchName
          );
          return { handled: true };
        }

        // In-session: switch to worktree
        await ctx.sessionManager.switchToWorktree(session, branchName, ctx.username);
        return { handled: true };
      }

      case 'remove':
        if (!subArgs) {
          await ctx.client.createPost(
            `❌ Usage: ${ctx.formatter.formatCode('!worktree remove <branch>')}`,
            ctx.threadId
          );
          return { handled: true };
        }
        if (session) await worktrees.removeWorktreeCommand(session, subArgs, ctx.username);
        return { handled: true };

      case 'cleanup':
        if (session) await ctx.sessionManager.cleanupWorktree(session, ctx.username);
        return { handled: true };

      case 'off':
        if (session) {
          await worktrees.disableWorktreePrompt(session, ctx.username, ctx.sessionManager.getContext().ops.persistSession);
        }
        return { handled: true };
    }
  }

  // Not a subcommand - treat as branch name
  if (originalFirstArg) {
    if (!session) {
      // First message: return branch name for session creation
      return {
        worktreeBranch: originalFirstArg,
        continueProcessing: true,
        remainingText: subArgs || undefined,
      };
    }

    // In-session: create worktree immediately
    await ctx.sessionManager.createAndSwitchToWorktree(session, originalFirstArg, ctx.username);
    return { handled: true };
  }

  return { handled: false };
};

const handleBug = inSession((ctx, args) =>
  commands.reportBug(ctx.session, args, ctx.username, ctx.sessionManager.getContext(), undefined, ctx.files));

/**
 * Handle !plugin command.
 */
const handlePlugin = inSession(async (ctx, args) => {
  const parts = args?.split(/\s+/) || [];
  const subcommand = parts[0]?.toLowerCase() || 'list';
  const pluginName = parts.slice(1).join(' ');

  switch (subcommand) {
    case 'list':
      await plugin.handlePluginList(ctx.session);
      break;
    case 'install':
      if (!pluginName) {
        await ctx.client.createPost(
          `❌ Usage: ${ctx.formatter.formatCode('!plugin install <plugin-name>')}`,
          ctx.threadId
        );
      } else {
        await plugin.handlePluginInstall(ctx.session, pluginName, ctx.username, ctx.sessionManager.getContext());
      }
      break;
    case 'uninstall':
      if (!pluginName) {
        await ctx.client.createPost(
          `❌ Usage: ${ctx.formatter.formatCode('!plugin uninstall <plugin-name>')}`,
          ctx.threadId
        );
      } else {
        await plugin.handlePluginUninstall(ctx.session, pluginName, ctx.username, ctx.sessionManager.getContext());
      }
      break;
    default:
      await ctx.client.createPost(
        `❌ Unknown subcommand: ${ctx.formatter.formatCode(subcommand)}. Use ${ctx.formatter.formatCode('list')}, ${ctx.formatter.formatCode('install')}, or ${ctx.formatter.formatCode('uninstall')}.`,
        ctx.threadId
      );
  }
});

/** The arguments of an invited guest get the same treatment as their messages (see `sendFollowUp`). */
function slashCommandText(command: string, args: string | undefined, ctx: CommandExecutorContext): string {
  if (!args) return `/${command}`;
  return `/${command} ${ctx.client.isUserAllowed(ctx.username) ? args : neutralizeFileMentions(args)}`;
}

/**
 * Create a passthrough handler for Claude Code slash commands. Args (if any)
 * are appended: `!model sonnet` → `/model sonnet`.
 */
function createPassthroughHandler(slashCommand: string): CommandHandler {
  // Authorization was already verified (inSession). Mark this as a system
  // follow-up so the sink's identity gate (#388) does not reject it for
  // lacking a username.
  return inSession((ctx, args) => ctx.sessionManager.sendFollowUp(
    ctx.session, slashCommandText(slashCommand, args, ctx), undefined, undefined, undefined, { system: true }));
}

// =============================================================================
// Register Handlers
// =============================================================================

handlers.set('help', handleHelp);
handlers.set('release-notes', handleReleaseNotes);
handlers.set('update', handleUpdate);
handlers.set('usage', handleUsage);
handlers.set('stop', handleStop);
handlers.set('escape', handleEscape);
handlers.set('approve', handleApprove);
handlers.set('invite', handleInvite);
handlers.set('kick', handleKick);
handlers.set('github-email', handleGitHubEmail);
handlers.set('remember', handleRemember);
handlers.set('memory', handleMemory);
handlers.set('routine', handleRoutine);
handlers.set('routines', handleRoutines);
handlers.set('watch', handleWatch);
handlers.set('watches', handleWatches);
handlers.set('pr', handlePullRequests);
handlers.set('cd', handleCd);
handlers.set('permissions', handlePermissions);
handlers.set('mentions', handleMentions);
handlers.set('budget', handleBudget);
handlers.set('worktree', handleWorktree);
handlers.set('bug', handleBug);
handlers.set('plugin', handlePlugin);

// Passthrough commands — unconditional handlers, so these work even before
// the CLI's init event populated availableSlashCommands (unlike the dynamic
// !<slash-command> passthrough, which is gated on that list).
handlers.set('context', createPassthroughHandler('context'));
handlers.set('cost', createPassthroughHandler('cost'));
handlers.set('compact', createPassthroughHandler('compact'));
handlers.set('model', createPassthroughHandler('model'));
handlers.set('effort', createPassthroughHandler('effort'));

// =============================================================================
// Main Execution Function
// =============================================================================

/**
 * Execute a command in the given context.
 *
 * @param command - The command name (without !)
 * @param args - Command arguments
 * @param ctx - Execution context
 * @returns CommandResult indicating what happened
 */
export async function executeCommand(
  command: string,
  args: string | undefined,
  ctx: CommandExecutorContext
): Promise<CommandResult> {
  const cmdDef = getCommandDef(command);

  // Check if command exists
  if (!cmdDef) {
    return { handled: false };
  }

  // Check if command works in current context
  if (!ctx.session && !cmdDef.worksInFirstMessage) {
    return { handled: false };
  }

  // Get the handler
  const handler = handlers.get(command);
  if (!handler) {
    return { handled: false };
  }

  // Execute the handler
  return handler(ctx, args);
}

/**
 * Check if a command is a dynamic slash command (passthrough to Claude Code).
 * These are commands like !review that come from Claude Code's init event.
 */
export function isDynamicSlashCommand(
  command: string,
  availableSlashCommands?: Set<string>
): boolean {
  // Check if it's a known command first
  if (handlers.has(command)) {
    return false;
  }
  // Check if it's in the available slash commands from Claude Code
  return availableSlashCommands?.has(command) ?? false;
}

/**
 * Handle a dynamic slash command by passing it through to Claude Code.
 */
export async function handleDynamicSlashCommand(
  command: string,
  args: string | undefined,
  ctx: CommandExecutorContext
): Promise<CommandResult> {
  return createPassthroughHandler(command)(ctx, args);
}
