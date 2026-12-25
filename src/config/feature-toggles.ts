/**
 * The per-platform settings that are simply on or off.
 */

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
export function resolveBooleanFeature(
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
