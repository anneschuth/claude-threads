import type { AutoUpdateManager } from '../auto-update/index.js';
import type { Config } from '../config/index.js';
import type { SessionStore } from '../persistence/session-store.js';
import type { DmDiscoveryRuntime } from '../platform/dm-discovery-runtime.js';
import type { PlatformClient } from '../platform/index.js';
import type { UserIdentities } from '../platform/user-identity.js';
import type { SessionManager } from '../session/index.js';
import type { UIProvider } from '../ui/index.js';

/** The running bot: what the startup steps build and hand to each other. */
export interface Bot {
  config: Config;
  isHeadless: boolean;
  ui: UIProvider;
  session: SessionManager;
  sessionStore: SessionStore;
  /** Every client, derived DM instances included. */
  platforms: Map<string, PlatformClient>;
  /** Which platforms are switched on. Absent means on. */
  platformEnabled: Map<string, boolean>;
  /** Which accounts the usernames with rights belong to, per configured platform. */
  identities: Map<string, UserIdentities>;
  /** Slack entries that get their events through another entry: id → parent id. */
  eventSourcePlan: Map<string, string>;
  dmRuntime?: DmDiscoveryRuntime;
  autoUpdate?: AutoUpdateManager;
  /** Set once the bot can shut down gracefully. */
  onReconnectExhausted?: (platformId: string) => void;
}

/** The bot before its UI and session manager exist. */
export type StartingBot = Omit<Bot, 'ui' | 'session'> & Partial<Pick<Bot, 'ui' | 'session'>>;

export function isPlatformEnabled(bot: Pick<Bot, 'platformEnabled'>, platformId: string): boolean {
  return bot.platformEnabled.get(platformId) ?? true;
}
