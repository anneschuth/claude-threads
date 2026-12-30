/** What has to be in order on this machine before the bot starts. */

import { CLAUDE_CLI_LATEST_VERIFIED, validateClaudeCli, type ClaudeValidationResult } from '../claude/version-check.js';
import type { Config, MattermostPlatformConfig, SlackPlatformConfig } from '../config/index.js';
import { dim, red, yellow } from '../utils/colors.js';
import { acquireInstanceLock, LOCKED_EXIT_CODE } from '../utils/instance-lock.js';

/** Check the Claude CLI version. Exits when it is incompatible. */
export function checkClaudeCli(skipVersionCheck: boolean): ClaudeValidationResult {
  const claudeValidation = validateClaudeCli();

  // Fail on incompatible version unless --skip-version-check is set.
  // Incompatible = below the hard floor or a new major; an untested newer
  // minor of the supported major runs with a warning instead (see the
  // version policy in src/claude/version-check.ts).
  if (!claudeValidation.compatible && !skipVersionCheck) {
    console.error(red(`  ❌ ${claudeValidation.message}`));
    console.error('');
    console.error(dim(`  Use --skip-version-check to bypass this check (not recommended)`));
    console.error('');
    process.exit(1);
  }
  if (claudeValidation.status === 'untested') {
    console.error(yellow(`  ⚠️  ${claudeValidation.message}`));
    console.error('');
  }
  if (claudeValidation.securityWarning) {
    console.error(yellow(`  ⚠️  ${claudeValidation.securityWarning}. Update with: npm install -g @anthropic-ai/claude-code@${CLAUDE_CLI_LATEST_VERIFIED}`));
    console.error('');
  }
  // The bypassed hard exit must not be silent — an unsupported CLI is more
  // dangerous than an untested one, so it gets at least the same visibility.
  if (!claudeValidation.compatible && skipVersionCheck) {
    const prefix = claudeValidation.installed
      ? 'running with an unsupported Claude CLI. '
      : '';
    console.error(yellow(`  ⚠️  --skip-version-check: ${prefix}${claudeValidation.message}`));
    console.error('');
  }

  return claudeValidation;
}

/** One process per state directory (see src/utils/instance-lock.ts). */
export function lockInstance(): void {
  let releaseInstanceLock: () => void;
  try {
    releaseInstanceLock = acquireInstanceLock();
  } catch (err) {
    console.error(red(`  ❌ ${err instanceof Error ? err.message : String(err)}`));
    console.error('');
    process.exit(LOCKED_EXIT_CODE); // terminal for the daemon wrapper: restarting would only collide again
  }
  process.on('exit', () => releaseInstanceLock());
}

/**
 * Warn on an incompatible env + config combo: CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1
 * forces Claude CLI into permissionMode: default and rejects
 * --dangerously-skip-permissions (verified on CLI 2.1.116). If any platform is
 * configured with skipPermissions: true, the user will see repeated warnings
 * from Claude and their sessions won't behave as configured.
 */
export function warnAboutEnvScrub(config: Config): void {
  if (process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB !== '1') return;
  const hasSkipPermissionPlatform = config.platforms.some(
    (p) => (p as MattermostPlatformConfig | SlackPlatformConfig).skipPermissions === true
  );
  if (hasSkipPermissionPlatform) {
    console.error(
      red('  ⚠️  CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 is set but a platform has skipPermissions: true.')
    );
    console.error(
      dim('     Claude CLI will force permissionMode: default and reject --dangerously-skip-permissions.')
    );
    console.error(
      dim('     Either unset the env var or set skipPermissions: false on all platforms.')
    );
    console.error('');
  }
}
