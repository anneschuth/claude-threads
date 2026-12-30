/** Creates the platform clients, connects them and routes their events. */

import { findChannelDirProblems } from '../claude/cli.js';
import {
  resolveAuditLogEnabled,
  type MattermostPlatformConfig,
  type PlatformInstanceConfig,
  type SlackPlatformConfig,
} from '../config/index.js';
import { resolveDmSettings, resolvePlatformSettings } from '../config/platform-settings.js';
import { handleMessage } from '../message-handler.js';
import { configureAuditLog } from '../persistence/audit-log.js';
import { createDmDiscoveryRuntime } from '../platform/dm-discovery-runtime.js';
import { DM_PLATFORM_SEP } from '../platform/dm-discovery.js';
import { UserIdentities } from '../platform/user-identity.js';
import { UserIdsStore } from '../persistence/user-ids-store.js';
import { MattermostClient, SlackClient, type PlatformClient, type PlatformPost, type PlatformUser } from '../platform/index.js';
import {
  buildPlatformClients,
  connectSecondariesFirst,
  findSharedChannelConflicts,
} from '../platform/slack/event-source-plan.js';
import type { DirectChannelModeConfig } from '../platform/utils.js';
import { isDirectory } from '../utils/is-directory.js';
import { createLogger } from '../utils/logger.js';
import { isPlatformEnabled, type Bot } from './bot.js';

const log = createLogger('startup');

/**
 * Create a platform client based on the config type.
 */
function createPlatformClient(config: PlatformInstanceConfig, sharedEventSource?: SlackClient): PlatformClient {
  switch (config.type) {
    case 'mattermost':
      return new MattermostClient(config as MattermostPlatformConfig);
    case 'slack':
      return new SlackClient(config as SlackPlatformConfig, sharedEventSource);
    default:
      throw new Error(`Unsupported platform type: ${(config as PlatformInstanceConfig).type}`);
  }
}

/** Route a client's events to the session manager and the UI. */
function wirePlatformEvents(
  bot: Bot,
  platformId: string,
  client: PlatformClient,
  directChannelMode?: DirectChannelModeConfig
): void {
  const { session, ui } = bot;

  // Handle incoming messages
  client.on('message', async (post: PlatformPost, user: PlatformUser | null) => {
    // Dedupe for the DM-discovery handover window: a post the parent already
    // routed must not be processed again when the derived instance's own
    // socket delivers it moments later.
    if (bot.dmRuntime?.isRoutedPost(post.id)) return;
    await handleMessage(client, session, post, user, {
      platformId,
      directChannelMode,
      logger: {
        error: (msg) => ui.addLog({ level: 'error', component: '❌', message: msg }),
      },
      onKill: (username) => {
        ui.addLog({ level: 'error', component: '🔴', message: `EMERGENCY SHUTDOWN initiated by @${username}` });
        // Exit with code 0 so daemon doesn't restart us
        process.exit(0);
      },
    });
  });

  // Wire up connection status events to UI
  client.on('connected', () => {
    ui.setPlatformStatus(platformId, { connected: true, reconnecting: false, reconnectAttempts: 0 });
  });
  client.on('disconnected', () => {
    ui.setPlatformStatus(platformId, { connected: false, reconnecting: true });
  });
  client.on('reconnecting', (attempt: number) => {
    ui.setPlatformStatus(platformId, { reconnecting: true, reconnectAttempts: attempt });
  });
  client.on('error', (e) => {
    const message = e instanceof Error ? e.message : String(e);
    ui.addLog({ level: 'error', component: platformId, message });
  });

  // `reconnectPolicy: exit` — this platform has given up on its socket and
  // wants the supervisor to restart us.
  client.on('reconnect-exhausted', (id: string) => {
    if (!bot.onReconnectExhausted) {
      // Before startup finished there is nothing to shut down
      // gracefully — but returning here would leave exactly the alive-and-deaf
      // process the policy exists to prevent, so honour it the blunt way
      // (Gemini review).
      const msg = `Platform "${id}" exhausted reconnection during startup. Exiting.`;
      ui.addLog({ level: 'error', component: '🔌', message: msg });
      console.error(`\n${msg}\n`);
      process.exit(1);
    }
    bot.onReconnectExhausted(id);
  });
}

/** Create a client for every configured platform, and register it. */
export function createPlatforms(bot: Bot): void {
  bot.ui.addLog({ level: 'debug', component: 'init', message: `Initializing ${bot.config.platforms.length} platform(s)` });

  for (const [id, earlierId, channelId] of findSharedChannelConflicts(
    bot.config.platforms as ReadonlyArray<{ id: string; type: string; appToken?: string; channelId?: string }>,
  )) {
    bot.ui.addLog({ level: 'error', component: 'init', message: `${id} and ${earlierId} are the same Slack app and the same channel (${channelId}). Only one of them can receive its messages; give each entry its own channelId.` });
  }
  const platformClients = buildPlatformClients(
    bot.config.platforms,
    bot.eventSourcePlan,
    (platformConfig, parent?: PlatformClient) => createPlatformClient(platformConfig, parent as SlackClient | undefined),
  );

  const userIdsStore = new UserIdsStore();
  for (const platformConfig of bot.config.platforms) {
    const typedConfig = platformConfig as MattermostPlatformConfig | SlackPlatformConfig;
    const isEnabled = isPlatformEnabled(bot, platformConfig.id); // Default to enabled
    bot.ui.addLog({ level: 'info', component: 'init', message: `Creating ${platformConfig.type} platform: ${platformConfig.id}${isEnabled ? '' : ' (disabled)'}` });

    // Register platform with UI (with persisted enabled state)
    bot.ui.setPlatformStatus(platformConfig.id, {
      displayName: platformConfig.displayName || platformConfig.id,
      botName: typedConfig.botName,
      url: typedConfig.type === 'mattermost' ? (typedConfig as MattermostPlatformConfig).url : 'slack.com',
      platformType: typedConfig.type as 'mattermost' | 'slack',
      enabled: isEnabled,
    });

    // Create platform client using factory
    const parentId = bot.eventSourcePlan.get(platformConfig.id);
    if (parentId) {
      bot.ui.addLog({ level: 'info', component: 'init', message: `${platformConfig.id} shares ${parentId}'s Socket Mode connection` });
    }
    const client = platformClients.get(platformConfig.id);
    if (!client) throw new Error(`No client was built for platform ${platformConfig.id}`);
    bot.platforms.set(platformConfig.id, client);
    const identities = new UserIdentities(
      userIdsStore,
      platformConfig.id,
      typedConfig.allowedUsers,
      bot.session.usernamesWithRights(platformConfig.id),
    );
    bot.identities.set(platformConfig.id, identities);
    client.useIdentities?.(identities);
    configureAuditLog(platformConfig.id, resolveAuditLogEnabled(platformConfig.auditLog, `platforms[${platformConfig.id}].auditLog`));
    for (const problem of findChannelDirProblems(platformConfig, isDirectory)) {
      bot.ui.addLog({ level: 'error', component: 'init', message: problem });
    }

    bot.session.addPlatform(platformConfig.id, client, resolvePlatformSettings(platformConfig, `platforms[${platformConfig.id}]`));

    // Wire up platform events
    wirePlatformEvents(bot, platformConfig.id, client, platformConfig.directChannelMode);
  }
}

/**
 * DM auto-discovery (Mattermost only): derived platform instances for DM
 * channels — spawned live on first contact, reconstructed at boot from
 * persisted sessions so DM sessions survive restarts. The lifecycle logic
 * lives in the injectable runtime (src/platform/dm-discovery-runtime.ts).
 */
export function setUpDmDiscovery(bot: Bot): void {
  const dmRuntime = createDmDiscoveryRuntime({
    platforms: bot.platforms,
    session: bot.session,
    log: (level, message) => bot.ui.addLog({ level, component: 'dm', message }),
    registerPlatform: (dmConfig) => {
      const dmClient = createPlatformClient(dmConfig);
      bot.platforms.set(dmConfig.id, dmClient);
      // Same server, same accounts, so the same names as the parent entry.
      const parentId = dmConfig.id.slice(0, dmConfig.id.lastIndexOf(DM_PLATFORM_SEP));
      const identities = bot.identities.get(parentId);
      if (!identities) throw new Error(`No parent platform for ${dmConfig.id}`);
      dmClient.useIdentities?.(identities);
      bot.ui.setPlatformStatus(dmConfig.id, {
        displayName: dmConfig.displayName,
        botName: dmConfig.botName,
        url: dmConfig.url,
        platformType: 'mattermost',
        enabled: true,
      });
      configureAuditLog(dmConfig.id, resolveAuditLogEnabled(dmConfig.auditLog, `dm[${dmConfig.id}].auditLog`));
      bot.session.addPlatform(dmConfig.id, dmClient, resolveDmSettings(dmConfig, `dm[${dmConfig.id}]`));
      wirePlatformEvents(bot, dmConfig.id, dmClient, dmConfig.directChannelMode);
      return dmClient;
    },
    deliverMessage: (client, post, user, dmPlatformIdArg) =>
      handleMessage(client, bot.session, post, user, {
        platformId: dmPlatformIdArg,
        directChannelMode: true,
        logger: { error: (msg) => bot.ui.addLog({ level: 'error', component: '❌', message: msg }) },
      }),
    loadPersistedSessions: () => bot.sessionStore.load(),
    isEnabled: (id) => isPlatformEnabled(bot, id),
    removeUiRow: (id) => bot.ui.removePlatformStatus(id),
  });
  bot.dmRuntime = dmRuntime;

  for (const platformConfig of bot.config.platforms) {
    if (platformConfig.type !== 'mattermost') continue;
    const mmConfig = platformConfig as MattermostPlatformConfig;
    if (!mmConfig.directMessages) continue;
    const parentClient = bot.platforms.get(platformConfig.id);
    if (!parentClient) continue;
    dmRuntime.wireParent(mmConfig, parentClient);
  }

  // Boot reconstruction: rebuild derived instances for persisted DM sessions
  // before connecting, so session.initialize() can resume them. Disabled
  // instances get a UI row anyway — the toggle can only address platforms it
  // can see, and enabling one means re-discovery on the next DM.
  const skippedDisabledDm = dmRuntime.reconstructPersisted(bot.config.platforms, (id) => isPlatformEnabled(bot, id));
  // Every disabled derived DM id needs a UI row to stay re-enablable. Two
  // sources: instances skipped during reconstruction (had a resumable
  // session), and the enabled-state store itself — a disabled DM that never
  // produced a Claude session (e.g. only ever received `!help`) has no
  // persisted session to iterate, but its disable was persisted here.
  const disabledDmIds = new Set<string>(skippedDisabledDm.map((d) => d.platformId));
  for (const [pid, enabled] of bot.platformEnabled) {
    if (!enabled && pid.includes(DM_PLATFORM_SEP) && !bot.platforms.has(pid)) {
      disabledDmIds.add(pid);
    }
  }
  for (const dmPid of disabledDmIds) {
    bot.ui.setPlatformStatus(dmPid, {
      displayName: `${dmPid} (disabled DM)`,
      botName: '',
      url: '',
      platformType: 'mattermost',
      enabled: false,
    });
  }
}

/**
 * Look up the usernames with rights that the bot has not seen an account for,
 * so that they are tied to one before anyone writes. Looking a user up is
 * enough: the client reports every account it reads to its `UserIdentities`.
 */
export async function lookUpUsers(bot: Pick<Bot, 'config' | 'platforms' | 'identities'>, connected: string[]): Promise<void> {
  for (const { id, allowedUsers } of bot.config.platforms as Array<MattermostPlatformConfig | SlackPlatformConfig>) {
    const client = bot.platforms.get(id);
    const identities = bot.identities.get(id);
    if (!client || !identities || !connected.includes(id)) continue;
    for (const username of identities.pending()) await client.getUserByUsername(username);
    const missing = identities.pending().filter((name) => allowedUsers.includes(name));
    if (missing.length > 0) {
      log.warn(`No account found on ${id} for ${missing.map((name) => `@${name}`).join(', ')}. The first account with that name gets its rights; remove it from allowedUsers if it is a mistake.`);
    }
  }
}

/**
 * Connect the platforms that are switched on. `allFailed` when there were any
 * and not one of them came up.
 */
export async function connectPlatforms(bot: Bot): Promise<{ connected: string[]; allFailed: boolean }> {
  // Connect only enabled platforms
  const enabledPlatforms = Array.from(bot.platforms.entries()).filter(
    ([id]) => isPlatformEnabled(bot, id)
  );
  const disabledCount = bot.platforms.size - enabledPlatforms.length;
  bot.ui.addLog({ level: 'info', component: 'init', message: `Connecting ${enabledPlatforms.length} platform(s)...${disabledCount > 0 ? ` (${disabledCount} disabled)` : ''}` });
  // Secondaries register with their parent before the parent's socket goes
  // live, so no event for their channel hits the unregistered-channel drop.
  const connectOne = async ([id, client]: [string, PlatformClient]) => {
    bot.ui.addLog({ level: 'debug', component: 'init', message: `Connecting to ${id}...` });
    try {
      await client.connect();
      const sharedWith = bot.eventSourcePlan.get(id);
      bot.ui.addLog({
        level: 'info',
        component: 'init',
        message: sharedWith ? `✓ ${id} registered on ${sharedWith}'s connection` : `✓ Connected to ${id}`,
      });
      return { id, success: true, client };
    } catch (err) {
      bot.ui.addLog({ level: 'error', component: 'init', message: `✗ Failed to connect to ${id}: ${err}` });
      // Mark the platform as disabled so we don't try to use it
      bot.platformEnabled.set(id, false);
      return { id, success: false, error: err, client };
    }
  };
  const connectionResults = await connectSecondariesFirst(enabledPlatforms, bot.eventSourcePlan, connectOne);

  // A secondary that registered fine still has no event feed when the entry
  // that owns the connection did not come up. Do not count it as connected.
  const connectedIds = new Set(
    connectionResults.flatMap((r) => (r.status === 'fulfilled' && r.value.success ? [r.value.id] : [])),
  );
  for (const result of connectionResults) {
    if (result.status !== 'fulfilled' || !result.value.success) continue;
    const sharedWith = bot.eventSourcePlan.get(result.value.id);
    if (sharedWith === undefined || connectedIds.has(sharedWith)) continue;
    result.value.success = false;
    bot.ui.addLog({ level: 'warn', component: 'init', message: `${result.value.id} receives nothing: it shares ${sharedWith}'s connection, and ${sharedWith} is not connected.` });
  }

  // Settle reconstructed DM instances: a connected one leaves the forwarding
  // window; a failed one must not keep owning its channel (that would block
  // rediscovery forever) — tear it down so the next DM starts fresh.
  for (const result of connectionResults) {
    if (result.status !== 'fulfilled') continue;
    bot.dmRuntime?.settleBootResult(result.value.id, result.value.success, result.value.client);
  }

  const connected = connectionResults.flatMap((r) => (r.status === 'fulfilled' && r.value.success ? [r.value.id] : []));
  if (connected.length === 0) {
    bot.ui.addLog({ level: 'error', component: 'init', message: '⚠️ No platforms connected. Check your configuration and credentials.' });
  }
  // Platforms that are all switched off were switched off on purpose.
  return { connected, allFailed: connected.length === 0 && enabledPlatforms.length > 0 };
}
