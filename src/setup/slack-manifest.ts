import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import yaml from 'js-yaml';

/** The manifest ships in `docs/`, next to `dist/` in the package and to `src/` in the repository. */
export function readSlackManifest(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  try {
    return readFileSync(join(here, '..', 'docs', 'slack-app-manifest.yaml'), 'utf8');
  } catch {
    return readFileSync(join(here, '..', '..', 'docs', 'slack-app-manifest.yaml'), 'utf8');
  }
}

/** Slack's "create app" page with our manifest already filled in. */
export function slackCreateAppUrl(manifest: string = readSlackManifest()): string {
  return `https://api.slack.com/apps?new_app=1&manifest_yaml=${encodeURIComponent(manifest)}`;
}

/** Only setup needs these. Without them it asks the person to invite the bot. */
const SETUP_ONLY_SCOPES = ['channels:join'];

/** Bot scopes the bot needs that a token does not have. */
export function missingSlackScopes(granted: string[], manifest: string = readSlackManifest()): string[] {
  const parsed = yaml.load(manifest) as { oauth_config: { scopes: { bot: string[] } } };
  return parsed.oauth_config.scopes.bot.filter((scope) => !granted.includes(scope) && !SETUP_ONLY_SCOPES.includes(scope));
}
