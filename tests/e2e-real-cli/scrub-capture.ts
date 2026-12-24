/**
 * Removes what a recording says about the recorder rather than about the CLI.
 * Captures are committed to a public repo. Keys stay in place so the recorded
 * shape is still the CLI's own; only the account-bound values change.
 *
 * The capture harness runs this on every line. To scrub existing files:
 *   bun tests/e2e-real-cli/scrub-capture.ts <file.jsonl> ...
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export function scrubLine(line: string): string {
  // The CLI reports absolute paths (memory dir, plan files) under the home dir.
  const scrubbed = line.replaceAll(homedir(), '/home/user');
  // Leave every other line byte for byte as the CLI wrote it.
  if (!/"credential_expires_at"|"usageScopes"/.test(scrubbed)) return scrubbed;

  let ev: Json;
  try {
    ev = JSON.parse(scrubbed) as Json;
  } catch {
    return scrubbed;
  }

  // When the recorder's login expires.
  if (typeof ev.credential_expires_at === 'number') ev.credential_expires_at = 0;
  if (typeof ev.credential_expires_at === 'string') ev.credential_expires_at = '1970-01-01T00:00:00.000Z';

  // `others` is keyed by opaque ids whose meaning is undocumented.
  const info = ev.rate_limit_info;
  if (isObject(info) && isObject(info.usageScopes) && isObject(info.usageScopes.others)) {
    info.usageScopes.others = Object.fromEntries(
      Object.values(info.usageScopes.others).map((value, i) => [`scope-${i + 1}`, value]),
    );
  }
  return JSON.stringify(ev);
}

if (import.meta.main) {
  for (const file of process.argv.slice(2)) {
    writeFileSync(file, readFileSync(file, 'utf8').split('\n').map(scrubLine).join('\n'));
  }
}
