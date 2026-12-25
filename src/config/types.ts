/**
 * Configuration type definitions for claude-threads
 */

import type { AutoUpdateConfig, AutoRestartMode, ScheduledWindow } from '../auto-update/types.js';
import type { TranscriptionConfig } from '../transcription/types.js';
import type { DirectChannelModeConfig, ApprovalsMode, ResumeByMode } from '../platform/utils.js';

// Re-export auto-update types for convenience
export type { AutoUpdateConfig, AutoRestartMode, ScheduledWindow };

// =============================================================================
// Types
// =============================================================================

export type WorktreeMode = 'off' | 'prompt' | 'require';

/**
 * Visibility for the bot's "overhead" posts (per-thread session header and
 * channel sticky). Per-platform — see `PlatformInstanceConfig.sessionHeader`
 * and `PlatformInstanceConfig.stickyMessage`.
 *
 * - `full` (default): full table / sessions list, today's behavior.
 * - `minimal`: one-line status bar only.
 * - `hidden`: don't post at all.
 */
export type OverheadVisibility = 'full' | 'minimal' | 'hidden';

export const OVERHEAD_VISIBILITY_VALUES: readonly OverheadVisibility[] = ['full', 'minimal', 'hidden'] as const;

export const DEFAULT_OVERHEAD_VISIBILITY: OverheadVisibility = 'full';

export function isOverheadVisibility(value: unknown): value is OverheadVisibility {
  return typeof value === 'string' && (OVERHEAD_VISIBILITY_VALUES as readonly string[]).includes(value);
}

/**
 * What a platform does when reconnection attempts are exhausted.
 *
 * - `retry` (default) — log at error, wait out a cool-down, reset the counter
 *   and keep trying. Recovers with no supervisor, which is what an
 *   interactively run bot needs: dying silently overnight because the wifi
 *   dropped is a worse first impression than a noisy retry loop.
 * - `exit` — leave through the graceful shutdown path and exit non-zero, for
 *   deployments where `Restart=always` is the better recovery mechanism.
 *
 * Either way the "active but deaf" state — a live process whose socket is
 * dead — is the one outcome that must not persist silently (#500).
 */
export type ReconnectPolicy = 'retry' | 'exit';

export const RECONNECT_POLICY_VALUES: readonly ReconnectPolicy[] = ['retry', 'exit'] as const;

export const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = 'retry';

export function resolveReconnectPolicy(value: unknown, fieldPath: string): ReconnectPolicy {
  if (value === undefined || value === null) return DEFAULT_RECONNECT_POLICY;
  if (typeof value === 'string' && (RECONNECT_POLICY_VALUES as readonly string[]).includes(value)) {
    return value as ReconnectPolicy;
  }
  throw new Error(
    `Invalid ${fieldPath}.reconnectPolicy: expected one of ${RECONNECT_POLICY_VALUES.join(', ')}, got ${JSON.stringify(value)}`,
  );
}

/**
 * Normalize a per-platform overhead-visibility field. Undefined → default.
 * Throws on any other invalid value so config errors surface at startup
 * instead of silently falling back.
 */
export function resolveOverheadVisibility(
  value: unknown,
  fieldPath: string,
): OverheadVisibility {
  if (value === undefined || value === null) return DEFAULT_OVERHEAD_VISIBILITY;
  if (isOverheadVisibility(value)) return value;
  throw new Error(
    `Invalid ${fieldPath}: expected one of ${OVERHEAD_VISIBILITY_VALUES.join(', ')}, got ${JSON.stringify(value)}`,
  );
}

/**
 * How a NEW lifecycle notice reaches the thread (#606). `lifecycle` decides
 * whether a notice is wanted at all; this decides its shape. `post` (default)
 * is today's behaviour; `dedup` refreshes the bot's trailing notice in place
 * when it already shows the same notice, instead of posting it again;
 * `reaction` puts an emoji on the bot's last post instead, which notifies
 * nobody. See `src/session/lifecycle-delivery.ts`.
 */
export type LifecycleDelivery = 'post' | 'dedup' | 'reaction';

export const LIFECYCLE_DELIVERY_VALUES: readonly LifecycleDelivery[] = ['post', 'dedup', 'reaction'] as const;

export const DEFAULT_LIFECYCLE_DELIVERY: LifecycleDelivery = 'post';

/** Normalize a per-platform `lifecycleDelivery` field. Undefined → `post`. */
export function resolveLifecycleDelivery(value: unknown, fieldPath: string): LifecycleDelivery {
  if (value === undefined || value === null) return DEFAULT_LIFECYCLE_DELIVERY;
  if (typeof value === 'string' && (LIFECYCLE_DELIVERY_VALUES as readonly string[]).includes(value)) {
    return value as LifecycleDelivery;
  }
  throw new Error(
    `Invalid ${fieldPath}: expected one of ${LIFECYCLE_DELIVERY_VALUES.join(', ')}, got ${JSON.stringify(value)}`,
  );
}

/**
 * Named presentation preset. `full` is today's behaviour; `assistant` is the
 * replies-only shape two deployments described independently (#505, #590): no
 * session header, no channel sticky, no lifecycle notices.
 */
export type PresentationMode = 'full' | 'assistant';

export const PRESENTATION_MODE_VALUES: readonly PresentationMode[] = ['full', 'assistant'] as const;

export function isPresentationMode(value: unknown): value is PresentationMode {
  return typeof value === 'string' && (PRESENTATION_MODE_VALUES as readonly string[]).includes(value);
}

/**
 * What each preset expands to. A preset only ever sets the human-facing
 * overhead fields: `turnMarker` is machine-facing (an end-of-turn signal for
 * integrations reading the channel), so it is not something you turn off
 * because you want a quieter channel, and it stays outside the preset.
 */
const PRESENTATION_MODE_EXPANSIONS: Record<
  PresentationMode,
  Readonly<{ sessionHeader: OverheadVisibility; stickyMessage: OverheadVisibility; lifecycle: OverheadVisibility }>
> = {
  // `full` is spelled through the shared default rather than three literals,
  // so it cannot drift away from what an unset field resolves to.
  full: {
    sessionHeader: DEFAULT_OVERHEAD_VISIBILITY,
    stickyMessage: DEFAULT_OVERHEAD_VISIBILITY,
    lifecycle: DEFAULT_OVERHEAD_VISIBILITY,
  },
  assistant: { sessionHeader: 'hidden', stickyMessage: 'hidden', lifecycle: 'hidden' },
};

/**
 * Normalize a per-platform `mode` field. Undefined → `full`, which expands to
 * exactly the current defaults, so an existing config is unaffected.
 */
export function resolvePresentationMode(value: unknown, fieldPath: string): PresentationMode {
  if (value === undefined || value === null) return 'full';
  if (isPresentationMode(value)) return value;
  throw new Error(
    `Invalid ${fieldPath}: expected one of ${PRESENTATION_MODE_VALUES.join(', ')}, got ${JSON.stringify(value)}`,
  );
}

/**
 * Resolve the three human-facing overhead fields for one platform entry.
 *
 * `mode` supplies the baseline and an explicitly set field always wins, so
 * `mode: assistant` plus `sessionHeader: full` means "replies only, but keep
 * the header". Expansion happens here, at load time, rather than staying a
 * layer above the fields: everything downstream keeps reading the three
 * concrete values and no consumer has to learn about presets (#590).
 *
 * Taking all three together is deliberate. Resolving them one by one at the
 * call site is what let an omitted `lifecycle` silently reset DM channels to
 * `full` — the exact assistant-style channels #505 is about.
 */
export function resolvePresentationOverhead(
  entry: {
    mode?: unknown;
    sessionHeader?: unknown;
    stickyMessage?: unknown;
    lifecycle?: unknown;
  },
  fieldPath: string,
): { sessionHeader: OverheadVisibility; stickyMessage: OverheadVisibility; lifecycle: OverheadVisibility } {
  const preset = PRESENTATION_MODE_EXPANSIONS[resolvePresentationMode(entry.mode, `${fieldPath}.mode`)];
  const override = (value: unknown, field: string, fallback: OverheadVisibility): OverheadVisibility =>
    value === undefined || value === null
      ? fallback
      : resolveOverheadVisibility(value, `${fieldPath}.${field}`);
  return {
    sessionHeader: override(entry.sessionHeader, 'sessionHeader', preset.sessionHeader),
    stickyMessage: override(entry.stickyMessage, 'stickyMessage', preset.stickyMessage),
    lifecycle: override(entry.lifecycle, 'lifecycle', preset.lifecycle),
  };
}

/**
 * Fields where an explicit value countermands the preset the entry also sets.
 *
 * Precedence is right (an explicit field must win, or the preset becomes a
 * trap), but silence is not: the onboarding wizard writes `sessionHeader` and
 * `stickyMessage` whenever the answer differs from the default, so someone who
 * ran the wizard and later adds `mode: assistant` gets a preset that moves
 * `lifecycle` and nothing else. Nothing in the config says so. Startup names
 * the fields instead, as a warning rather than an error, because the resolved
 * behaviour is exactly what the file asks for.
 *
 * Returns the empty array when the preset is `full` (nothing to countermand)
 * or when no field disagrees with it.
 */
export function presentationOverridesAgainstPreset(entry: {
  mode?: unknown;
  sessionHeader?: unknown;
  stickyMessage?: unknown;
  lifecycle?: unknown;
}): string[] {
  if (!isPresentationMode(entry.mode) || entry.mode === 'full') return [];
  const preset = PRESENTATION_MODE_EXPANSIONS[entry.mode];
  const fields: Array<keyof typeof preset> = ['sessionHeader', 'stickyMessage', 'lifecycle'];
  return fields.filter((field) => {
    const value = entry[field];
    return value !== undefined && value !== null && value !== preset[field];
  });
}

/**
 * Per-platform overhead visibility, captured at platform-registration time.
 * Both fields are required after normalization (defaults applied during
 * `addPlatform`). Used as the value-type for SessionManager's per-platform
 * map and the return type of `SessionOperations.getPlatformOverhead`.
 */
export interface PlatformOverhead {
  sessionHeader: OverheadVisibility;
  stickyMessage: OverheadVisibility;
  /**
   * Lifecycle notices (idle warning, timeout, pause). Defaults to `full`, so
   * an existing config behaves exactly as before. See
   * `src/session/lifecycle-visibility.ts` for what each level drops.
   */
  lifecycle: OverheadVisibility;
  /** How a new lifecycle notice is delivered. Defaults to `post`. */
  lifecycleDelivery: LifecycleDelivery;
  /** End-of-turn marker (docs/turn-marker-spec.md). Defaults to `off`. */
  turnMarker: TurnMarkerSettings;
  /** Tool rendering (docs/quiet-tools-spec.md). Defaults to `full` / `none`. */
  tools: ToolActivitySettings;
}

// =============================================================================
// Turn marker (per-platform, default off)
// =============================================================================

export const TURN_MARKER_VALUES = ['reaction', 'metadata', 'off'] as const;
export type TurnMarkerMode = (typeof TURN_MARKER_VALUES)[number];

export interface TurnMarkerSettings {
  mode: TurnMarkerMode;
  /** `reaction` only. */
  emoji?: string;
}

export const DEFAULT_TURN_MARKER: TurnMarkerSettings = { mode: 'off' };
export const DEFAULT_TURN_MARKER_EMOJI = 'checkered_flag';
/** Slack message metadata `event_type` the daemon stamps on a turn's last reply post. */
export const TURN_COMPLETE_EVENT_TYPE = 'claude_threads_turn_complete';
/** Stamped on a prompt post while the turn is blocked on its answer. */
export const TURN_WAITING_EVENT_TYPE = 'claude_threads_turn_waiting';
/** Replaces `turn_waiting` on that post once it no longer waits, whatever the outcome. */
export const TURN_RESUMED_EVENT_TYPE = 'claude_threads_turn_resumed';
/**
 * Payload version, carried as `v` in every marker's `event_payload`.
 *
 * The marker is a published integration contract, not an internal detail: the
 * payload leaves the process and is parsed by code we do not control. Within a
 * 1.x line `event_payload` only ever GAINS fields, so a reader may ignore what
 * it does not recognize; this number is the escape hatch if that ever has to
 * break. Bump it only for a change a v1 reader could misinterpret.
 */
export const TURN_COMPLETE_PAYLOAD_VERSION = 1;

/**
 * Normalize the per-platform `turnMarker` / `turnMarkerEmoji` pair. Undefined
 * → `off`. `metadata` exists only on Slack; an emoji only with `reaction`.
 * Throws with the field path, so a wrong block fails the boot.
 */
export function resolveTurnMarker(
  mode: unknown,
  emoji: unknown,
  platformType: string,
  fieldPath: string,
): TurnMarkerSettings {
  const m = mode === undefined || mode === null ? 'off' : mode;
  if (!(TURN_MARKER_VALUES as readonly unknown[]).includes(m)) {
    throw new Error(`Invalid ${fieldPath}.turnMarker: expected one of ${TURN_MARKER_VALUES.join(', ')}, got ${JSON.stringify(mode)}`);
  }
  if (m === 'metadata' && platformType !== 'slack') {
    throw new Error(`Invalid ${fieldPath}.turnMarker: metadata is a Slack feature; use reaction on ${platformType}`);
  }
  // An emoji with another mode is ignored (YAML anchors, a commented-out
  // mode); a malformed one is still an error, whatever the mode.
  if (emoji !== undefined && emoji !== null) {
    if (typeof emoji !== 'string' || !/^[a-z0-9_+-]+$/.test(emoji)) {
      throw new Error(`Invalid ${fieldPath}.turnMarkerEmoji: expected an emoji name like checkered_flag, got ${JSON.stringify(emoji)}`);
    }
  }
  if (m === 'reaction') return { mode: 'reaction', emoji: (emoji as string | undefined) ?? DEFAULT_TURN_MARKER_EMOJI };
  return { mode: m as TurnMarkerMode };
}

// =============================================================================
// Tool activity (per-platform, default full)
// =============================================================================

export const TOOL_ACTIVITY_VALUES = ['full', 'summary', 'hidden'] as const;
/** `full`: every tool inline (today). `summary`: one live line per turn. `hidden`: nothing. */
export type ToolActivityMode = (typeof TOOL_ACTIVITY_VALUES)[number];

export const TOOL_DETAILS_VALUES = ['thread', 'none'] as const;
/** Where the full tool stream goes when `toolActivity` is not `full`. */
export type ToolDetailsMode = (typeof TOOL_DETAILS_VALUES)[number];

export interface ToolActivitySettings {
  activity: ToolActivityMode;
  details: ToolDetailsMode;
}

export const DEFAULT_TOOL_ACTIVITY: ToolActivitySettings = { activity: 'full', details: 'none' };

/**
 * Normalize the per-platform `toolActivity` / `toolDetails` pair. Undefined
 * activity → `full`; `summary` without details → `thread`; `hidden` without
 * details → `none`. Throws with the field path on anything else that does
 * not make sense, so config errors surface at startup.
 */
export function resolveToolActivity(
  activity: unknown,
  details: unknown,
  fieldPath: string,
): ToolActivitySettings {
  const act = activity === undefined || activity === null ? 'full' : activity;
  if (!(TOOL_ACTIVITY_VALUES as readonly unknown[]).includes(act)) {
    throw new Error(`Invalid ${fieldPath}.toolActivity: expected one of ${TOOL_ACTIVITY_VALUES.join(', ')}, got ${JSON.stringify(activity)}`);
  }
  const mode = act as ToolActivityMode;
  if (details !== undefined && details !== null && !(TOOL_DETAILS_VALUES as readonly unknown[]).includes(details)) {
    throw new Error(`Invalid ${fieldPath}.toolDetails: expected one of ${TOOL_DETAILS_VALUES.join(', ')}, got ${JSON.stringify(details)}`);
  }
  const det = details as ToolDetailsMode | undefined | null;
  if (mode === 'full') {
    if (det !== undefined && det !== null) {
      throw new Error(`Invalid ${fieldPath}.toolDetails: only meaningful with toolActivity summary or hidden`);
    }
    return { activity: 'full', details: 'none' };
  }
  if (mode === 'hidden' && det === 'thread') {
    throw new Error(`Invalid ${fieldPath}.toolDetails: hidden has no post of its own to thread under; use summary, or none`);
  }
  return { activity: mode, details: det ?? (mode === 'summary' ? 'thread' : 'none') };
}

// =============================================================================
// Memory (per-platform, default on)
// =============================================================================

/**
 * Per-platform `memory` option as written in config.yaml.
 *
 * - omitted / `true` → fully enabled (the default)
 * - `false` → fully disabled
 * - object → per-layer toggles, all gated by `enabled`:
 *   - `repoLayer`: Claude Code native auto-memory, redirected into a
 *     bot-managed per-(platform, repo) directory
 *   - `channelLayer`: shared per-channel notes injected into every session's
 *     system prompt (Claude Tag style)
 *   - `distillation`: end-of-session haiku pass that distills the thread into
 *     channel-memory entries (only meaningful when `channelLayer` is on)
 */
export type MemoryOption =
  | boolean
  | {
      enabled?: boolean;
      repoLayer?: boolean;
      channelLayer?: boolean;
      distillation?: boolean;
    };

/** Fully-resolved memory settings for one platform instance. */
export interface ResolvedMemoryConfig {
  enabled: boolean;
  repoLayer: boolean;
  channelLayer: boolean;
  distillation: boolean;
}

export const DEFAULT_MEMORY_CONFIG: ResolvedMemoryConfig = {
  enabled: true,
  repoLayer: true,
  channelLayer: true,
  distillation: true,
};

export const MEMORY_DISABLED: ResolvedMemoryConfig = {
  enabled: false,
  repoLayer: false,
  channelLayer: false,
  distillation: false,
};

/**
 * Normalize a per-platform `memory` field. Undefined/`true` → all on (the
 * chosen default), `false` → all off, object → per-field `??` defaults gated
 * by `enabled`. Malformed values warn and fall back to the default rather
 * than failing startup — memory is an enhancement, not a prerequisite.
 */
export function resolveMemoryConfig(value: unknown, fieldPath?: string): ResolvedMemoryConfig {
  if (value === undefined || value === null || value === true) return DEFAULT_MEMORY_CONFIG;
  if (value === false) return MEMORY_DISABLED;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as { enabled?: unknown; repoLayer?: unknown; channelLayer?: unknown; distillation?: unknown };
    const bool = (v: unknown, name: string, dflt: boolean): boolean =>
      resolveBooleanFeature(v, `${fieldPath ?? 'memory'}.${name}`, { default: dflt, verb: `using default (${dflt})` });
    const enabled = bool(obj.enabled, 'enabled', true);
    if (!enabled) return MEMORY_DISABLED;
    return {
      enabled: true,
      repoLayer: bool(obj.repoLayer, 'repoLayer', true),
      channelLayer: bool(obj.channelLayer, 'channelLayer', true),
      distillation: bool(obj.distillation, 'distillation', true),
    };
  }
  console.warn(
    `Invalid ${fieldPath ?? 'memory'} config: expected boolean or {enabled, repoLayer, channelLayer, distillation}, got ${JSON.stringify(value)} — using defaults`,
  );
  return DEFAULT_MEMORY_CONFIG;
}

// =============================================================================
// Routines (per-platform, default on)
// =============================================================================

/**
 * Normalize the per-platform `routines` field: scheduled recurring work
 * (Claude Tag-style). Undefined/`true` → enabled (the default; there is no
 * idle cost until someone creates a routine), `false` → the scheduler skips
 * the platform and the !routine/!routines commands explain themselves.
 * Malformed values warn and fall back to enabled.
 */
export function resolveRoutinesEnabled(value: unknown, fieldPath?: string): boolean {
  return resolveBooleanFeature(value, fieldPath ?? 'routines', { default: true, verb: 'routines stay enabled' });
}

/**
 * Normalize the per-platform `transcription` field. Undefined → enabled, so a
 * configured provider applies everywhere by default; `false` opts one platform
 * out. Inert when no top-level `transcription:` block exists.
 *
 * ⚠️ Unlike the other feature flags, an UNREADABLE value fails closed. The
 * others govern whether the bot does something for you; this one governs
 * whether a channel's audio is uploaded to a third party. `transcription:
 * "false"` — a quoted boolean, the most likely way to get this wrong in YAML —
 * must not be read as consent. Undefined still means enabled: that is the
 * documented default and an operator who configured a provider chose it.
 */
export function resolveTranscriptionEnabled(value: unknown, fieldPath?: string): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'boolean') return value;
  console.warn(
    `Invalid ${fieldPath ?? 'transcription'}: ${JSON.stringify(value)} — expected true or false. ` +
      `Transcription is DISABLED for this platform: a value we cannot read is not consent to upload its audio.`,
  );
  return false;
}

/**
 * Shared normalization for boolean feature flags: undefined/null and the
 * default pass through; the other boolean flips; anything else warns and
 * falls back to the default — features that are safe when idle default on,
 * an audit trail that half-works defaults off.
 */
function resolveBooleanFeature(
  value: unknown,
  fieldPath: string,
  opts: { default: boolean; verb: string },
): boolean {
  if (value === true || value === false) return value;
  if (value === undefined || value === null) return opts.default;
  console.warn(
    `Invalid ${fieldPath} config: expected boolean, got ${JSON.stringify(value)} — ${opts.verb}`,
  );
  return opts.default;
}

/**
 * Normalize the per-platform `watches` field: event triggers (Claude
 * Tag-style proactiveness). Undefined/`true` → enabled (no idle cost until
 * someone creates a watch), `false` → the evaluator skips the platform and
 * the !watch/!watches commands explain themselves. Malformed values warn and
 * fall back to enabled.
 */
export function resolveWatchesEnabled(value: unknown, fieldPath?: string): boolean {
  return resolveBooleanFeature(value, fieldPath ?? 'watches', { default: true, verb: 'watches stay enabled' });
}

/**
 * Normalize the per-platform `pullRequests` field: report in the thread what
 * happens to the pull requests its session opens. Undefined/`true` → enabled
 * (no cost until a session opens one), `false` → nothing is followed and `!pr`
 * explains itself. Malformed values warn and fall back to enabled.
 */
export function resolvePullRequestsEnabled(value: unknown, fieldPath?: string): boolean {
  return resolveBooleanFeature(value, fieldPath ?? 'pullRequests', { default: true, verb: 'pull requests are still followed' });
}

/**
 * Normalize the per-platform `auditLog` field. Only `true` enables it;
 * malformed values warn and stay off — an audit trail that half-works is
 * worse than none, the operator should notice at startup.
 */
export function resolveAuditLogEnabled(value: unknown, fieldPath?: string): boolean {
  return resolveBooleanFeature(value, fieldPath ?? 'auditLog', { default: false, verb: 'audit log stays off' });
}

/**
 * Normalize the per-platform `allowAllReaction` field. Unset or `true` keeps
 * the ✅ allow-all reaction. `false` removes it. Anything else warns and
 * removes it too: the field exists to take a permission away, so a value the
 * bot cannot read must not leave that permission in place.
 */
export function resolveAllowAllReaction(value: unknown, fieldPath?: string): boolean {
  if (value === undefined || value === null || value === true) return true;
  if (value !== false) {
    console.warn(
      `Invalid ${fieldPath ?? 'allowAllReaction'} config: expected boolean, got ${JSON.stringify(value)} — the allow-all reaction stays off`,
    );
  }
  return false;
}

/** Where `!bug` files a report unless `bugReports: { repo }` says otherwise. */
export const DEFAULT_BUG_REPORT_REPO = 'anneschuth/claude-threads';

const GITHUB_REPO_PATTERN = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;

function isBugReportRepoConfig(value: unknown): value is { repo: string } {
  const repo = (value as { repo?: unknown } | null)?.repo;
  return typeof repo === 'string' && GITHUB_REPO_PATTERN.test(repo);
}

/**
 * Normalize the top-level `bugReports` field.
 *
 * `!bug` is the one command that sends session data OFF the operator's
 * infrastructure: a report body — session context plus recent daemon log
 * lines — and any attached screenshots go to a GitHub issue, by default on the
 * maintainer's public repository. Redaction is best-effort by construction,
 * and `claudeCanExecute` means the agent can trigger it without a human typing
 * anything.
 *
 * Unlike its siblings this **fails closed**: absent, `true` or
 * `{ repo: owner/name }` keep the feature on, but any malformed value disables
 * it rather than falling back to enabled. A `bugReports: "flase"` in a config an
 * operator wrote in order to RESTRICT the bot must not silently leave the egress
 * path open, and neither may a mistyped `repo` quietly report to the public
 * default — the other flags fall back to something harmless, this one would not.
 */
export function resolveBugReportsEnabled(value: unknown, fieldPath?: string): boolean {
  // Only a genuinely ABSENT key means "keep today's behaviour". `null` is what
  // a bare `bugReports:` parses to — someone wrote the key, so they meant to
  // set something, and a fail-closed flag must not read that as "on"
  // (CodeRabbit review).
  if (value === undefined) return true;
  if (value === true) return true;
  if (value === false) return false;
  if (isBugReportRepoConfig(value)) return true;
  console.warn(
    `Invalid ${fieldPath ?? 'bugReports'} config: expected boolean or { repo: owner/name }, got ${JSON.stringify(value)} — ` +
    `bug reports are DISABLED (this flag fails closed: it controls data leaving your infrastructure)`,
  );
  return false;
}

/** The repository `!bug` files on; only meaningful when bug reports are enabled. */
export function resolveBugReportRepo(value: unknown): string {
  return isBugReportRepoConfig(value) ? value.repo : DEFAULT_BUG_REPORT_REPO;
}

/**
 * Thread logging configuration
 */
// =============================================================================
// MCP servers (#560)
// =============================================================================

/** Name of the bot's own MCP server in every `--mcp-config` blob. Reserved. */
export const BOT_MCP_SERVER_NAME = 'claude-threads-mcp';

/** A local MCP server: a process the Claude CLI spawns over stdio. */
export interface McpStdioServerConfig {
  type?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** A remote MCP server reached over streamable HTTP or SSE. */
export interface McpRemoteServerConfig {
  type: 'http' | 'sse';
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = McpStdioServerConfig | McpRemoteServerConfig;

/** Discriminate on the normalized `type`, not on which keys happen to exist. */
export function isRemoteMcpServer(server: McpServerConfig): server is McpRemoteServerConfig {
  return server.type === 'http' || server.type === 'sse';
}

const STDIO_KEYS = new Set(['type', 'command', 'args', 'env']);
const REMOTE_KEYS = new Set(['type', 'url', 'headers']);

/**
 * Normalize the per-platform `strictMcpConfig` field. Default `false`: the
 * CLI loads the operator's own MCP sources as it always did (user-level
 * servers, plugin servers, the repo's `.mcp.json`) on top of the bot's blob.
 * `true` is the opt-in hardening: only the blob (the permission server plus
 * `mcpServers`). Claude.ai connectors are governed separately, see
 * `resolveClaudeAiConnectors`.
 */
export function resolveStrictMcpConfig(value: unknown, fieldPath?: string): boolean {
  return resolveBooleanFeature(value, fieldPath ?? 'strictMcpConfig', {
    default: false,
    verb: 'the operator\'s MCP sources stay available',
  });
}

/**
 * Normalize the per-platform `claudeAiConnectors` field. Default `false`:
 * the account's claude.ai connectors (Gmail, Google Drive, Calendar, ...)
 * are disabled for the session via `disableClaudeAiConnectors` in the
 * inline settings, so a bot run under a personal account does not hand the
 * channel that person's mailbox (#560). `true` lets them through, for a
 * platform whose users may act as that account.
 */
export function resolveClaudeAiConnectors(value: unknown, fieldPath?: string): boolean {
  return resolveBooleanFeature(value, fieldPath ?? 'claudeAiConnectors', {
    default: false,
    verb: 'claude.ai connectors stay disabled',
  });
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every((v) => typeof v === 'string')
  );
}

/**
 * Validate one `mcpServers` map. Throws on the first malformed entry: a
 * server the operator declared and the bot silently dropped would be worse
 * than a startup error, because the session would just lack the tools.
 */
export function validateMcpServers(value: unknown, fieldPath: string): Record<string, McpServerConfig> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      `Invalid ${fieldPath}: expected a map of server name → {command, args?, env?} or {type: http|sse, url, headers?}`,
    );
  }
  const out: Record<string, McpServerConfig> = {};
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    const path = `${fieldPath}.${name}`;
    if (name === BOT_MCP_SERVER_NAME) {
      throw new Error(`Invalid ${path}: "${BOT_MCP_SERVER_NAME}" is the bot's own server and cannot be redefined`);
    }
    // The CLI folds other characters into "_" when it builds mcp__<server>__<tool>
    // names, so two declared servers could collide; keep to what survives as-is.
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) {
      throw new Error(`Invalid ${path}: server names may contain letters, digits, "_" and "-" only`);
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error(`Invalid ${path}: expected an object`);
    }
    // YAML leaves `args:` / `env:` with nothing after the colon as null;
    // treat that like an absent key instead of a type error.
    const s = Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([, v]) => v !== null && v !== undefined));
    if (typeof s.command === 'string' && typeof s.url === 'string') {
      throw new Error(`Invalid ${path}: has both command (stdio) and url (http/sse); keep one`);
    }
    const type = s.type ?? (typeof s.url === 'string' ? 'http' : 'stdio');
    if (type === 'http' || type === 'sse') {
      const unknown = Object.keys(s).filter((k) => !REMOTE_KEYS.has(k));
      if (unknown.length > 0) {
        throw new Error(`Invalid ${path}: unknown key(s) ${unknown.join(', ')}; a ${type} server takes type, url, headers`);
      }
      if (typeof s.url !== 'string' || s.url.length === 0) {
        throw new Error(`Invalid ${path}: a ${type} server needs a url`);
      }
      if (s.headers !== undefined && !isStringRecord(s.headers)) {
        throw new Error(`Invalid ${path}.headers: expected a map of strings`);
      }
      out[name] = { type, url: s.url, ...(s.headers ? { headers: s.headers } : {}) };
    } else if (type === 'stdio') {
      const unknown = Object.keys(s).filter((k) => !STDIO_KEYS.has(k));
      if (unknown.length > 0) {
        throw new Error(`Invalid ${path}: unknown key(s) ${unknown.join(', ')}; a stdio server takes type, command, args, env`);
      }
      if (typeof s.command !== 'string' || s.command.length === 0) {
        throw new Error(`Invalid ${path}: a stdio server needs a command (or set type: http|sse with a url)`);
      }
      if (s.args !== undefined && !(Array.isArray(s.args) && s.args.every((a) => typeof a === 'string'))) {
        throw new Error(`Invalid ${path}.args: expected a list of strings`);
      }
      if (s.env !== undefined && !isStringRecord(s.env)) {
        throw new Error(`Invalid ${path}.env: expected a map of strings`);
      }
      out[name] = { type: 'stdio', command: s.command, args: (s.args as string[] | undefined) ?? [], env: (s.env as Record<string, string> | undefined) ?? {} };
    } else {
      throw new Error(`Invalid ${path}.type: expected stdio, http or sse, got ${JSON.stringify(s.type)}`);
    }
  }
  return out;
}

/**
 * The servers one platform instance passes to the CLI: the top-level
 * `mcpServers` merged with the platform's own, the platform winning on a
 * name clash. Both maps are validated; an empty result is fine.
 */
export function resolveMcpServers(
  global: unknown,
  platform: unknown,
  fieldPath: string,
): Record<string, McpServerConfig> {
  return { ...validateMcpServers(global, 'mcpServers'), ...validateMcpServers(platform, fieldPath) };
}

export interface ThreadLogsConfig {
  enabled?: boolean;        // Default: true
  retentionDays?: number;   // Default: 30 - days to keep logs after session ends
}

/**
 * Resource limits and timeouts configuration
 * All fields are optional with sensible defaults. Additions here must stay
 * backward-compatible (optional + defaulted) — `config.yaml` files in the
 * wild predate most of these fields.
 */
export interface LimitsConfig {
  /** Maximum concurrent sessions (default: 5) */
  maxSessions?: number;
  /** Idle timeout before auto-terminate session, in minutes (default: 30) */
  sessionTimeoutMinutes?: number;
  /** Warn user N minutes before session timeout (default: 5) */
  sessionWarningMinutes?: number;
  /** Background cleanup run frequency, in minutes (default: 60) */
  cleanupIntervalMinutes?: number;
  /** Cleanup orphaned worktrees older than N hours (default: 24) */
  maxWorktreeAgeHours?: number;
  /** Enable automatic cleanup of orphaned worktrees (default: true) */
  cleanupWorktrees?: boolean;
  /** Timeout for permission approval reactions, in seconds (default: 120) */
  permissionTimeoutSeconds?: number;
  /**
   * Delay between the first streaming chunk and flushing the batched output
   * to the platform, in ms (default: 500). Lower = snappier updates +
   * more API calls. Higher = fewer posts + coarser visible streaming.
   */
  flushDelayMs?: number;
  /** Maximum routines per platform instance (default: 10). */
  maxRoutines?: number;
  /** Maximum watches (event triggers) per platform instance (default: 10). */
  maxWatches?: number;
  /** Minimum minutes between fires of one watch (default: 5). */
  watchCooldownMinutes?: number;
  /** Maximum fires per watch per day (default: 20). */
  watchDailyCap?: number;
  /**
   * Post a notice when an open turn has produced nothing for this many minutes
   * while no tool is running (default: 10, 0 disables).
   */
  stallNoticeMinutes?: number;
  /**
   * On shutdown or an update restart, wait up to this many seconds for open
   * turns to finish (default: 0, stop right away).
   */
  shutdownDrainSeconds?: number;
  /**
   * Stop Claude once a session has used this much, in USD at API prices, until
   * someone writes in the thread (default: 0, no limit). See session/budget.ts.
   */
  sessionBudgetUsd?: number;
  /** The same for each routine run or watch fire (default: `sessionBudgetUsd`). */
  unattendedBudgetUsd?: number;
  /**
   * Skip routine runs and watch fires while the Claude account has used at
   * least this percentage of a subscription limit (default: 0, never skip).
   */
  unattendedMaxUsagePercent?: number;
}

/** The limits on what sessions may spend; 0 turns one off. */
export type SpendLimits = Pick<ResolvedLimits, 'sessionBudgetUsd' | 'unattendedBudgetUsd' | 'unattendedMaxUsagePercent'>;

/**
 * Resolved limits. Every field is non-optional so downstream code doesn't
 * defend itself.
 */
export interface ResolvedLimits {
  maxSessions: number;
  sessionTimeoutMinutes: number;
  sessionWarningMinutes: number;
  cleanupIntervalMinutes: number;
  maxWorktreeAgeHours: number;
  cleanupWorktrees: boolean;
  permissionTimeoutSeconds: number;
  flushDelayMs: number;
  maxRoutines: number;
  maxWatches: number;
  watchCooldownMinutes: number;
  watchDailyCap: number;
  stallNoticeMinutes: number;
  shutdownDrainSeconds: number;
  sessionBudgetUsd: number;
  unattendedBudgetUsd: number;
  unattendedMaxUsagePercent: number;
}

/**
 * Default values for LimitsConfig
 */
export const LIMITS_DEFAULTS: ResolvedLimits = {
  maxSessions: 5,
  sessionTimeoutMinutes: 30,
  sessionWarningMinutes: 5,
  cleanupIntervalMinutes: 60,
  maxWorktreeAgeHours: 24,
  cleanupWorktrees: true,
  permissionTimeoutSeconds: 120,
  flushDelayMs: 500,
  maxRoutines: 10,
  maxWatches: 10,
  watchCooldownMinutes: 5,
  watchDailyCap: 20,
  stallNoticeMinutes: 10,
  shutdownDrainSeconds: 0,
  sessionBudgetUsd: 0,
  unattendedBudgetUsd: 0,
  unattendedMaxUsagePercent: 0,
};

/**
 * Read a spend limit. A typo here is an error, not a fallback: the fallback is
 * "no limit", and nobody would notice until the money or the quota was gone.
 */
function spendLimit(limits: LimitsConfig | undefined, key: keyof SpendLimits, fallback: number): number {
  const value: unknown = limits?.[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid limits.${key}: expected a number of 0 or more, got ${JSON.stringify(value)}`);
  }
  if (key === 'unattendedMaxUsagePercent' && value > 100) {
    throw new Error(`Invalid limits.${key}: expected a percentage from 0 to 100, got ${value}`);
  }
  return value;
}

/**
 * Resolve limits config with defaults, supporting env var fallback for backward compatibility
 */
export function resolveLimits(limits?: LimitsConfig): ResolvedLimits {
  // Support legacy env vars as fallback
  const envMaxSessions = process.env.MAX_SESSIONS ? parseInt(process.env.MAX_SESSIONS, 10) : undefined;
  const envSessionTimeout = process.env.SESSION_TIMEOUT_MS
    ? Math.round(parseInt(process.env.SESSION_TIMEOUT_MS, 10) / 60000) // Convert ms to minutes
    : undefined;

  const sessionBudgetUsd = spendLimit(limits, 'sessionBudgetUsd', LIMITS_DEFAULTS.sessionBudgetUsd);

  return {
    maxSessions: limits?.maxSessions ?? envMaxSessions ?? LIMITS_DEFAULTS.maxSessions,
    sessionTimeoutMinutes: limits?.sessionTimeoutMinutes ?? envSessionTimeout ?? LIMITS_DEFAULTS.sessionTimeoutMinutes,
    sessionWarningMinutes: limits?.sessionWarningMinutes ?? LIMITS_DEFAULTS.sessionWarningMinutes,
    cleanupIntervalMinutes: limits?.cleanupIntervalMinutes ?? LIMITS_DEFAULTS.cleanupIntervalMinutes,
    maxWorktreeAgeHours: limits?.maxWorktreeAgeHours ?? LIMITS_DEFAULTS.maxWorktreeAgeHours,
    cleanupWorktrees: limits?.cleanupWorktrees ?? LIMITS_DEFAULTS.cleanupWorktrees,
    permissionTimeoutSeconds: limits?.permissionTimeoutSeconds ?? LIMITS_DEFAULTS.permissionTimeoutSeconds,
    flushDelayMs: limits?.flushDelayMs ?? LIMITS_DEFAULTS.flushDelayMs,
    maxRoutines: limits?.maxRoutines ?? LIMITS_DEFAULTS.maxRoutines,
    maxWatches: limits?.maxWatches ?? LIMITS_DEFAULTS.maxWatches,
    watchCooldownMinutes: limits?.watchCooldownMinutes ?? LIMITS_DEFAULTS.watchCooldownMinutes,
    watchDailyCap: limits?.watchDailyCap ?? LIMITS_DEFAULTS.watchDailyCap,
    stallNoticeMinutes: limits?.stallNoticeMinutes ?? LIMITS_DEFAULTS.stallNoticeMinutes,
    shutdownDrainSeconds: limits?.shutdownDrainSeconds ?? LIMITS_DEFAULTS.shutdownDrainSeconds,
    sessionBudgetUsd,
    unattendedBudgetUsd: spendLimit(limits, 'unattendedBudgetUsd', sessionBudgetUsd),
    unattendedMaxUsagePercent: spendLimit(limits, 'unattendedMaxUsagePercent', LIMITS_DEFAULTS.unattendedMaxUsagePercent),
  };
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

// =============================================================================
// Permission modes
// =============================================================================

/**
 * How tool-use permissions are enforced for Claude sessions.
 *
 * - `default`: Claude always asks before using a tool; the bot posts a permission
 *   prompt in the thread and the user reacts 👍 / ✅ / 👎 to allow/allow-all/deny.
 *   This is the safest option and the historical behavior when
 *   `skipPermissions: false`.
 *
 * - `auto`: Claude's built-in classifier decides per-tool-use. Low-risk tools
 *   (Read, Grep, Write within the working dir) are auto-approved; high-risk
 *   tools (shell with external effects, writes outside the working dir) still
 *   prompt via the MCP permission server. Introduced in Claude CLI 2.1.x.
 *   New in this config; no backward-compat shim needed.
 *
 * - `bypass`: No prompts, no classifier — every tool-use is allowed. Equivalent
 *   to passing `--dangerously-skip-permissions` to the Claude CLI. This is what
 *   the legacy `skipPermissions: true` maps to.
 */
export type PermissionMode = 'default' | 'auto' | 'bypass';

/**
 * Resolve the effective permission mode from new + legacy fields. New config
 * wins; legacy `skipPermissions` is honored when `permissionMode` is unset.
 *
 * Returns `'default'` when both are unset — the safe choice for ambiguous
 * configs (asks the user to decide rather than silently bypassing).
 */
export function resolvePermissionMode(opts: {
  permissionMode?: PermissionMode;
  /** @deprecated Use `permissionMode` instead. Kept for backward compat. */
  skipPermissions?: boolean;
}): PermissionMode {
  if (opts.permissionMode) return opts.permissionMode;
  if (opts.skipPermissions === true) return 'bypass';
  if (opts.skipPermissions === false) return 'default';
  return 'default';
}

/**
 * Single source of truth for user-facing metadata per permission mode.
 * Every consumer (sticky message, session header, `!permissions` post) reads
 * from this record — add a new field here and it's available everywhere.
 */
const MODE_INFO: Record<PermissionMode, {
  icon: string;
  label: string;
  description: string;
}> = {
  default: {
    icon: '🔐',
    label: 'Default',
    description: 'Every tool-use prompts for approval.',
  },
  auto: {
    icon: '⚡',
    label: 'Auto',
    description: 'Claude classifier auto-approves low-risk tools; high-risk still prompts.',
  },
  bypass: {
    icon: '⚠️',
    label: 'Bypass',
    description: 'No prompts — every tool-use is allowed.',
  },
};

/**
 * Display metadata for a permission mode. One source of truth for the
 * `{icon} {label}` chips used in the sticky message, session header, and the
 * `!permissions` confirmation post.
 */
export function permissionModeDisplay(
  mode: PermissionMode,
): { icon: string; label: string; /** "🔐 Default" */ chip: string } {
  const info = MODE_INFO[mode];
  return { icon: info.icon, label: info.label, chip: `${info.icon} ${info.label}` };
}

/**
 * Human-readable description of what a permission mode actually does.
 * Used in `!permissions` confirmation posts so users know what they opted into.
 */
export function permissionModeDescription(mode: PermissionMode): string {
  return MODE_INFO[mode].description;
}

/**
 * Compute a session's effective permission mode.
 *
 * Precedence (highest wins):
 *   1. `override` — explicit in-process override set by `!permissions <mode>`
 *      on this session. Not persisted.
 *   2. `sessionHasInteractiveOverride` — sticky `default` opt-in flag
 *      (persists across bot restart via `PersistedSession.forceInteractivePermissions`).
 *   3. `botWideMode` — the bot's current default mode.
 *
 * Used both for user-facing display (session header, `isSessionInteractive`)
 * and for choosing the mode when respawning Claude after `!cd` / plugin
 * install/uninstall / worktree switch. In both cases the semantic is the
 * same: "what mode should THIS session run under right now?"
 */
export function effectivePermissionMode(input: {
  override?: PermissionMode;
  sessionHasInteractiveOverride: boolean;
  botWideMode: PermissionMode;
}): PermissionMode {
  if (input.override) return input.override;
  if (input.sessionHasInteractiveOverride) return 'default';
  return input.botWideMode;
}

// =============================================================================
// Platform configs
// =============================================================================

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
