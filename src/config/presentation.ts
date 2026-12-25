/**
 * How much of the bot shows in the channel: the session header, the sticky, the
 * lifecycle notices, and the preset that sets all three.
 */
import type { ToolActivitySettings } from './tool-activity.js';
import type { TurnMarkerSettings } from './turn-marker.js';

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
