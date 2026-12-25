/**
 * The shape of `config.yaml`. The values each setting accepts, and how they are
 * normalized, live next to it in this directory.
 */

import type { AutoUpdateConfig } from '../auto-update/types.js';
import type { TranscriptionConfig } from '../transcription/types.js';
import type { DirectChannelModeConfig, ApprovalsMode, ResumeByMode } from '../platform/utils.js';
import type { LimitsConfig } from './limits.js';
import type { McpServerConfig } from './mcp-servers.js';
import type { MemoryOption } from './memory.js';
import type { PermissionMode } from './permission-mode.js';
import type { LifecycleDelivery, OverheadVisibility, PresentationMode } from './presentation.js';
import type { ReconnectPolicy } from './reconnect-policy.js';
import type { ToolActivityMode, ToolDetailsMode } from './tool-activity.js';
import type { TurnMarkerMode } from './turn-marker.js';

// Re-export auto-update types for convenience
export type { AutoUpdateConfig };

export type WorktreeMode = 'off' | 'prompt' | 'require';

/**
 * Thread logging configuration
 */
export interface ThreadLogsConfig {
  enabled?: boolean;        // Default: true
  retentionDays?: number;   // Default: 30 - days to keep logs after session ends
}

/**
 * Sticky message customization
 */
export interface StickyMessageCustomization {
  /** Custom description shown below the title (e.g., what the bot does) */
  description?: string;
  /** Custom footer content shown before the default "Mention me to start a session" line */
  footer?: string;
}

/**
 * One Claude subscription/account the bot can spawn sessions under.
 *
 * Exactly one of `home` or `apiKey` should be set:
 * - `home`: path to an alternate $HOME that contains `.claude/.credentials.json`
 *   from a prior `HOME=<path> claude login`. Used for OAuth Pro/Max subscriptions.
 *   Claude's history (`~/.claude/projects/...`) also lives here, so a resumed
 *   session MUST pick the same account.
 * - `apiKey`: direct Anthropic API key. Billed against that key's account.
 *   History still persists under the bot's default HOME because Claude only
 *   uses `apiKey` for billing, not for state storage.
 *
 * Leaving `claudeAccounts` unset in config keeps the bot in single-account mode:
 * every session inherits `process.env` exactly as before.
 */
export interface ClaudeAccount {
  /** Stable identifier used in logs, UI, and persisted session state. */
  id: string;
  /** Alternate $HOME for OAuth-based accounts. Mutually exclusive with apiKey. */
  home?: string;
  /** Anthropic API key for API-billed accounts. Mutually exclusive with home. */
  apiKey?: string;
  /** Optional human-readable label shown in UI (defaults to `id`). */
  displayName?: string;
}

/** Options for the `!usage` command. */
export interface UsageConfig {
  /**
   * Print each seat's login email address in `!usage` output. Default `false`.
   *
   * ⚠️ Off by default deliberately. The quota bars say nothing about who owns
   * a seat; the address does, and `!usage` answers in a channel that several
   * people can read and that anyone in it can trigger. Operators running a
   * pool of their own seats generally want it on — it is the only thing that
   * says WHICH account a row is about when directory names do not — but that
   * is a decision to make, not to inherit.
   */
  showEmails?: boolean;
}

export interface Config {
  version: number;
  workingDir: string;
  chrome: boolean;
  worktreeMode: WorktreeMode;
  /**
   * Default for the per-session "respond only when @mentioned" toggle (#402).
   * When `true`, every NEW session starts in quiet mode (the bot only replies
   * to thread messages that @mention it); users can still flip it per-session
   * with `!mentions`. Omitted/`false` keeps the original behavior (the bot
   * responds to every approved-user reply). Does not affect already-running or
   * resumed sessions — each session persists its own value.
   */
  respondOnlyWhenMentioned?: boolean;
  /**
   * Prefix each user turn sent to Claude with the sender's `[@username]:` so
   * Claude can tell who is speaking in a shared thread. Default `true`.
   *
   * The prefix is only actually applied once a session has more than one
   * participant (after `!invite`, or another user reviving a paused session) —
   * in a solo thread there is only one person it could be, so attribution stays
   * silent. Set `false` to disable the feature outright.
   *
   * Applies to NEW sessions; resumed sessions keep the value they were started
   * with, and sessions persisted before this flag existed stay unattributed.
   */
  userAttribution?: boolean;
  keepAlive?: boolean; // Optional, defaults to true when undefined
  /**
   * Allow `!bug` to file a report. Default `true`. Set `false` to remove the
   * command entirely, or `{ repo: owner/name }` to file in your own repository
   * — see resolveBugReportsEnabled for what it sends and where. Fails closed
   * on a malformed value.
   */
  bugReports?: boolean | { repo: string };
  autoUpdate?: Partial<AutoUpdateConfig>; // Optional auto-update configuration
  threadLogs?: ThreadLogsConfig; // Optional thread logging configuration
  limits?: LimitsConfig; // Optional resource limits and timeouts
  stickyMessage?: StickyMessageCustomization; // Optional sticky message customization
  /** Optional Claude account pool. When omitted, bot runs in single-account mode. */
  claudeAccounts?: ClaudeAccount[];
  /**
   * Optional speech-to-text for inbound audio attachments (voice notes).
   * One provider per daemon, applied to every platform. Omitted = audio is
   * saved and listed like any other file. See docs/audio-transcription-spec.md.
   */
  transcription?: TranscriptionConfig;
  /**
   * MCP servers every platform instance passes to the Claude CLI, on top of
   * the bot's own permission server. A platform's `mcpServers` entry with
   * the same name wins. See `strictMcpConfig` on the platform for why these
   * are the only servers a session sees.
   */
  mcpServers?: Record<string, McpServerConfig>;
  /** `!usage` output options. */
  usage?: UsageConfig;
  platforms: PlatformInstanceConfig[];
}

export interface PlatformInstanceConfig {
  id: string;
  type: 'mattermost' | 'slack';
  displayName: string;
  /**
   * Offer the ✅ "allow all" reaction on tool-permission prompts (default true).
   * With `false` the prompt offers 👍 / 👎 only, so one reaction cannot approve
   * every later tool call in the session.
   */
  allowAllReaction?: boolean;
  /**
   * Working directory for new sessions in this channel. Overrides the
   * bot-wide working directory. `~` expands to $HOME. `!cd` still wins.
   */
  workingDir?: string;
  /**
   * Extra directories this channel's sessions may use as if they were the
   * working directory (passed as `--add-dir`; `send_file` accepts them too).
   * `~` expands to $HOME.
   */
  additionalDirectories?: string[];
  /**
   * Direct channel mode (DCM): treat the whole configured channel as one
   * session. The bot replies with top-level channel posts instead of thread
   * replies — the channel reads like a plain conversation. Only one session
   * runs per platform instance in this mode (the channel *is* the session).
   *
   * Shorthand `true` enables DCM with defaults; the long form configures it:
   *
   * ```yaml
   * directChannelMode:
   *   respondTo: all_messages   # or: mention
   * ```
   *
   * Who may approve tool use is the platform-level `approvals` option.
   *
   * Internally the session is keyed by a synthetic thread id
   * (`dcm:<platformId>`), so persistence, resume, reactions, and permission
   * prompts work exactly as they do for thread sessions.
   *
   * Default `false` (classic thread-per-session behavior).
   */
  directChannelMode?: DirectChannelModeConfig;
  /**
   * Who may answer tool-permission prompts and other reaction gates (plan
   * approvals, question answers, resume) for this platform's sessions:
   * `owner` (session participants — starter plus `!invite`d users) or
   * `all_users` (everyone on `allowedUsers`).
   *
   * Unset keeps the historical default per mode: `all_users` for thread
   * sessions (unchanged upstream behavior), `owner` for direct channel mode.
   * Setting it applies to both modes.
   */
  approvals?: ApprovalsMode;
  /**
   * Who may wake a paused session, by message or 🔄, when the effective
   * `approvals` mode is `owner`: `participants` (default) or `allowed_users`
   * (everyone on `allowedUsers`). Waking does not make someone a participant,
   * so approvals and owner-gated commands stay closed to them. Changes nothing
   * under `approvals: all_users`.
   */
  resumeBy?: ResumeByMode;
  /**
   * Acknowledge accepted messages with an instant reaction (a read receipt).
   * The bot reacts on every message it actually accepts for processing —
   * session start, follow-up, resume — before Claude produces any output.
   * Unlike the typing indicator this is persistent and survives reconnects,
   * so users in busy channels can see at a glance that their message landed.
   * `true` uses 👀 (`eyes`); a string names a custom emoji. Default off.
   */
  ackReaction?: boolean | string;
  /**
   * What to do when reconnection attempts are exhausted: `retry` (default,
   * cool down and start over — recovers with no supervisor) or `exit` (leave
   * through the graceful shutdown path and exit non-zero, for deployments
   * where `Restart=always` is the better recovery mechanism). Either way the
   * bot never stays live with a dead socket (#500).
   */
  reconnectPolicy?: ReconnectPolicy;
  /**
   * Append-only audit trail of what the bot executed for this platform:
   * tool calls, session lifecycle, security-relevant commands, plan
   * approvals. One JSONL stream per platform under
   * `~/.claude-threads/audit/` (override: `CLAUDE_THREADS_AUDIT_DIR`),
   * never deleted by the bot. Default off.
   */
  auditLog?: boolean;
  /**
   * Named presentation preset: the baseline for `sessionHeader`,
   * `stickyMessage` and `lifecycle`. `full` (default) is today's behaviour;
   * `assistant` hides all three, which is the replies-only shape asked for
   * three times independently (#505, #590). Any of the three fields set
   * explicitly overrides the preset, so `mode: assistant` with
   * `sessionHeader: full` is a valid combination. `turnMarker` is
   * machine-facing and deliberately not part of a preset.
   */
  mode?: PresentationMode;
  /**
   * Per-thread session header visibility. Overrides `mode`. Default `'full'`.
   * `'minimal'` keeps only the one-line status bar; `'hidden'` skips the
   * header post entirely so Claude's own response is the first message in
   * the thread.
   */
  sessionHeader?: OverheadVisibility;
  /**
   * Channel-level sticky message visibility for this platform. Default `'full'`.
   * `'minimal'` keeps only the one-line status bar (no active-sessions list);
   * `'hidden'` disables the sticky entirely (no post, no bumping). Distinct
   * from the top-level `Config.stickyMessage` block, which only customizes
   * the sticky's `description` / `footer` for platforms still rendering it.
   */
  stickyMessage?: OverheadVisibility;

  /**
   * Lifecycle notices — the idle warning, the timeout notice, the pause
   * notice. `full` (default) is today's behaviour; `minimal` drops the
   * predictive idle warning; `hidden` drops the status notices entirely.
   * An abnormal exit is always reported regardless.
   */
  lifecycle?: OverheadVisibility;
  /**
   * How a new lifecycle notice is delivered: `post` (default, a new post),
   * `dedup` (when the bot's trailing notice already shows the same notice,
   * refresh it in place instead of posting) or `reaction` (an emoji on the
   * bot's last post, no new post and no notification). An abnormal exit
   * always posts. Editing an existing status post in place is unaffected.
   */
  lifecycleDelivery?: LifecycleDelivery;
  /**
   * End-of-turn marker on the reply's last post, for integrations that read
   * the channel: `reaction` (an emoji, any platform), `metadata` (Slack
   * message metadata, invisible), `off` (default). See docs/turn-marker-spec.md.
   */
  turnMarker?: TurnMarkerMode;
  /** `turnMarker: reaction` only: the emoji name; default `checkered_flag`. */
  turnMarkerEmoji?: string;
  /**
   * How Claude's tool calls render in the reply. `full` (default) streams
   * every tool inline; `summary` shows one live line (`🔧 12 tools · 40 s`);
   * `hidden` shows nothing. See docs/quiet-tools-spec.md.
   */
  toolActivity?: ToolActivityMode;
  /**
   * Where the full tool stream goes when `toolActivity` is not `full`:
   * `thread` (replies under the turn's post; the default for `summary`) or
   * `none`. Not accepted with `full`.
   */
  toolDetails?: ToolDetailsMode;
  /**
   * Persistent memory for this platform instance (default: fully enabled).
   * See `MemoryOption` for the accepted shapes and layer semantics.
   */
  memory?: MemoryOption;
  /**
   * Scheduled routines for this platform instance (default: enabled).
   * `false` disables the scheduler and the !routine/!routines commands.
   */
  routines?: boolean;
  /**
   * Event triggers (watches) for this platform instance (default: enabled).
   * `false` disables message evaluation and the !watch/!watches commands.
   */
  watches?: boolean;
  /**
   * Follow the GitHub pull requests that sessions on this platform open, and
   * report checks, reviews and the merge in their thread (default: enabled).
   */
  pullRequests?: boolean;
  /**
   * Let sessions use the claude.ai connectors of the account the bot runs
   * under (Gmail, Google Drive, Calendar, ...). Default `false`: they are
   * disabled per session, because a bot run under a personal account used
   * to hand every session in the channel that person's mailbox (#560).
   * `true` only for a platform whose users may act as that account. Needs a
   * CLI that knows `disableClaudeAiConnectors`; older CLIs ignore the
   * setting, and the session log warns when connectors show up anyway.
   */
  claudeAiConnectors?: boolean;
  /**
   * Opt-in hardening (default `false`): pass `--strict-mcp-config`, so the
   * CLI uses only the servers in the bot's own blob (its permission server
   * plus `mcpServers`) and ignores every other MCP source: the account's
   * user-level servers, servers bundled with plugins, and the repo's
   * `.mcp.json`. Off by default because those sources are what "your
   * machine, your setup" promises; turn it on for a channel that should get
   * exactly the declared set and nothing else.
   */
  strictMcpConfig?: boolean;
  /**
   * Extra MCP servers for this platform's sessions, merged over the top-level
   * `mcpServers`. Keyed by server name; each entry is either a stdio server
   * (`command`, optional `args`/`env`) or a remote one (`type: http|sse`,
   * `url`, optional `headers`). The name `claude-threads-mcp` is reserved.
   */
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * Transcribe inbound audio attachments in this platform's channels
   * (default: enabled wherever the top-level `transcription:` block is
   * configured; a no-op without it).
   *
   * The provider and its key are a property of the DEPLOYMENT — one vendor
   * account per daemon — so they live at the top level. Whether a given
   * channel should have its voice notes sent to that vendor at all is a
   * property of the CHANNEL, which is what this opts out of: a channel whose
   * audio must not leave the box can say so without disabling transcription
   * for every other channel.
   */
  transcription?: boolean;
  // Platform-specific fields (TypeScript allows extra properties)
  [key: string]: unknown;
}

/**
 * Outbound file (`send_file`) settings. When omitted, defaults to
 * `{ enabled: true, maxBytes: 100 MB }`.
 */
export interface OutboundFilesConfig {
  /** When false, the `send_file` MCP tool returns an error to Claude. */
  enabled?: boolean;
  /** Per-file size cap. Defaults to 100 MB. */
  maxBytes?: number;
}

export interface MattermostPlatformConfig extends PlatformInstanceConfig {
  type: 'mattermost';
  url: string;
  token: string;
  channelId: string;
  /**
   * DM auto-discovery: when `true`, a direct message to the bot from a user
   * on `allowedUsers` spawns a derived platform instance for that DM channel
   * (direct channel mode, sticky hidden, scoped to the DM partner) — no
   * per-DM config entry needed. Mattermost only; see
   * `src/platform/dm-discovery.ts` for why Slack is excluded.
   */
  directMessages?: boolean;
  botName: string;
  allowedUsers: string[];
  /**
   * @deprecated Use `permissionMode` instead. Kept for backward compatibility
   * with existing config.yaml files. When both are set, `permissionMode` wins.
   */
  skipPermissions?: boolean;
  /** Preferred way to configure permissions. See `PermissionMode`. */
  permissionMode?: PermissionMode;
  /** Outbound `send_file` settings. */
  outboundFiles?: OutboundFilesConfig;
}

export interface SlackPlatformConfig extends PlatformInstanceConfig {
  type: 'slack';
  botToken: string;
  appToken: string;
  channelId: string;
  botName: string;
  allowedUsers: string[];
  /**
   * @deprecated Use `permissionMode` instead. Kept for backward compatibility
   * with existing config.yaml files. When both are set, `permissionMode` wins.
   */
  skipPermissions?: boolean;
  /** Preferred way to configure permissions. See `PermissionMode`. */
  permissionMode?: PermissionMode;
  /** Optional API URL override for testing (defaults to https://slack.com/api) */
  apiUrl?: string;
  /** Outbound `send_file` settings. */
  outboundFiles?: OutboundFilesConfig;
}
