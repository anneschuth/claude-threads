/**
 * What setup, doctor and the wizard ask the chat server. Every function
 * returns its failure as text; none of them prints or logs a token.
 */

const TIMEOUT_MS = 15_000;

/** Where Slack's Web API lives. Tests point it at a local fake. */
export function slackApiUrl(): string {
  return process.env.CLAUDE_THREADS_SLACK_API_URL || 'https://slack.com/api';
}

/** A failed call, with a message that is safe to show. */
export class ChatApiError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    const host = new URL(url).host;
    const cause = (err as { cause?: { code?: string } }).cause?.code ?? (err as Error).name;
    throw new ChatApiError(`Cannot reach ${host} (${cause})`, 'unreachable');
  }
}

// ----------------------------------------------------------------------------
// Credential validation, shared with the wizard
// ----------------------------------------------------------------------------

/**
 * Result of credential validation
 */
export interface ValidationResult {
  success: boolean;
  error?: string;
  botUsername?: string;
  channelName?: string;
  teamName?: string;
}

/**
 * Validate Mattermost credentials by making test API calls
 * @internal Exported for testing
 */
export async function validateMattermostCredentials(
  url: string,
  token: string,
  channelId: string
): Promise<ValidationResult> {
  try {
    // Test 1: Get bot user info (validates token and server URL)
    const userResponse = await fetch(`${url}/api/v4/users/me`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!userResponse.ok) {
      const errorText = await userResponse.text();
      if (userResponse.status === 401) {
        return { success: false, error: 'Invalid token or unauthorized' };
      }
      return { success: false, error: `Server error ${userResponse.status}: ${errorText}` };
    }

    const userData = await userResponse.json();
    const botUsername = userData.username;

    // Test 2: Get channel info (validates channel ID and bot access)
    const channelResponse = await fetch(`${url}/api/v4/channels/${channelId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (!channelResponse.ok) {
      if (channelResponse.status === 403) {
        return {
          success: false,
          error: 'Cannot access channel (bot may not be a member)',
        };
      }
      if (channelResponse.status === 404) {
        return {
          success: false,
          error: 'Channel not found (check channel ID)',
        };
      }
      return { success: false, error: `Channel access error: ${channelResponse.status}` };
    }

    const channelData = await channelResponse.json();
    const channelName = channelData.display_name || channelData.name;

    return {
      success: true,
      botUsername,
      channelName,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Network error or invalid URL',
    };
  }
}

/**
 * Validate Slack credentials by making test API calls
 * @internal Exported for testing
 */
export async function validateSlackCredentials(
  botToken: string,
  appToken: string,
  channelId: string,
  apiUrl: string = slackApiUrl(),
): Promise<ValidationResult> {
  try {
    // Test 1: Validate bot token and get bot info
    const authResponse = await fetch(`${apiUrl}/auth.test`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${botToken}`,
        'Content-Type': 'application/json',
      },
    });

    if (!authResponse.ok) {
      return { success: false, error: `HTTP error ${authResponse.status}` };
    }

    const authData = await authResponse.json();
    if (!authData.ok) {
      return { success: false, error: `Auth failed: ${authData.error}` };
    }

    const botUsername = authData.user;
    const teamName = authData.team;

    // Test 2: Validate the app token by asking for a Socket Mode URL. Nothing
    // connects to it; Slack only hands one out for a valid token with
    // connections:write on an app that has Socket Mode enabled.
    if (!appToken.startsWith('xapp-')) {
      return { success: false, error: 'App token must start with xapp-' };
    }
    const socketResponse = await fetch(`${apiUrl}/apps.connections.open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${appToken}` },
    });
    if (!socketResponse.ok) {
      return { success: false, error: `Cannot check app token: HTTP ${socketResponse.status}` };
    }
    const socketData = await socketResponse.json();
    if (!socketData.ok) {
      return { success: false, error: `App token rejected: ${socketData.error}` };
    }

    // Test 3: Check bot can access the channel
    const channelResponse = await fetch(
      `${apiUrl}/conversations.info?channel=${channelId}`,
      {
        headers: {
          Authorization: `Bearer ${botToken}`,
        },
      }
    );

    if (!channelResponse.ok) {
      return { success: false, error: `Cannot check channel: HTTP ${channelResponse.status}` };
    }

    const channelData = await channelResponse.json();
    if (!channelData.ok) {
      if (channelData.error === 'channel_not_found') {
        return { success: false, error: 'Channel not found (check channel ID or invite bot)' };
      }
      if (channelData.error === 'missing_scope') {
        return { success: false, error: 'Missing OAuth scope: channels:read (groups:read for a private channel)' };
      }
      return { success: false, error: `Channel error: ${channelData.error}` };
    }
    // Slack describes a public channel to any app, but only sends its
    // messages to members.
    if (channelData.channel?.is_member === false) {
      return { success: false, error: 'Bot is not in the channel (type /invite @your-bot-name there)' };
    }

    return {
      success: true,
      botUsername,
      teamName,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Network error',
    };
  }
}

// ----------------------------------------------------------------------------
// Mattermost
// ----------------------------------------------------------------------------

async function mattermost<T>(url: string, token: string, path: string): Promise<T> {
  const response = await request(`${url}/api/v4${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) {
    const code = response.status === 401 ? 'invalid_token' : `http_${response.status}`;
    throw new ChatApiError(
      response.status === 401 ? 'Mattermost does not accept this token' : `Mattermost answered HTTP ${response.status}`,
      code,
    );
  }
  return await response.json() as T;
}

/** Whether a Mattermost server answers at this address. */
export async function isMattermostServer(url: string): Promise<boolean> {
  const response = await request(`${url}/api/v4/config/client?format=old`, {});
  if (!response.ok) return false;
  const config = await response.json().catch(() => null) as { Version?: unknown } | null;
  return typeof config?.Version === 'string';
}

interface MattermostUser { id: string; username: string; is_bot?: boolean; delete_at?: number }

/** The bot account a token belongs to. A person's token is refused: the bot would post as them. */
export async function getMattermostBot(url: string, token: string): Promise<MattermostUser> {
  const user = await mattermost<MattermostUser>(url, token, '/users/me');
  if (!user.is_bot) {
    throw new ChatApiError(`This token belongs to @${user.username}, who is a person. Use the token of a bot account.`, 'not_a_bot');
  }
  return user;
}

export interface MattermostChannel {
  id: string;
  name: string;
  displayName: string;
  /** Username of whoever added the bot, when the channel still shows it. */
  addedBy?: string;
}

interface MattermostPost { type?: string; props?: Record<string, unknown> }

/** Team names the bot is in, and the public and private channels it is a member of. */
export async function listMattermostChannels(
  url: string,
  token: string,
  botUserId: string,
): Promise<{ teams: string[]; channels: MattermostChannel[] }> {
  const teams = await mattermost<Array<{ name: string }>>(url, token, '/users/me/teams');
  const all = await mattermost<Array<{ id: string; name: string; display_name: string; type: string }>>(
    url, token, '/users/me/channels');
  const channels = await Promise.all(all
    .filter((c) => c.type === 'O' || c.type === 'P')
    .map(async (c): Promise<MattermostChannel> => ({
      id: c.id,
      name: c.name,
      displayName: c.display_name,
      addedBy: await whoAddedBot(url, token, c.id, botUserId),
    })));
  return { teams: teams.map((t) => t.name), channels };
}

/** Reads the "added to the channel by" message Mattermost posts on an invite. */
async function whoAddedBot(url: string, token: string, channelId: string, botUserId: string): Promise<string | undefined> {
  const { order, posts } = await mattermost<{ order: string[]; posts: Record<string, MattermostPost> }>(
    url, token, `/channels/${channelId}/posts?per_page=200`);
  for (const id of order) { // newest first
    const post = posts[id];
    if (post?.type !== 'system_add_to_channel' || post.props?.addedUserId !== botUserId) continue;
    return typeof post.props.username === 'string' ? post.props.username : undefined;
  }
  return undefined;
}

/** The username of an active person, or undefined when there is none by that name. */
export async function findMattermostUser(url: string, token: string, username: string): Promise<string | undefined> {
  try {
    const user = await mattermost<MattermostUser>(url, token, `/users/username/${encodeURIComponent(username)}`);
    return user.is_bot || user.delete_at ? undefined : user.username;
  } catch (err) {
    if (err instanceof ChatApiError && /^http_4/.test(err.code)) return undefined;
    throw err;
  }
}

// ----------------------------------------------------------------------------
// Slack
// ----------------------------------------------------------------------------

interface SlackAnswer { ok: boolean; error?: string; response_metadata?: { next_cursor?: string } }

async function slack<T>(method: string, token: string, args: Record<string, string> = {}): Promise<T & SlackAnswer & { scopes?: string[] }> {
  const response = await request(`${slackApiUrl()}/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(args).toString(),
  });
  if (response.status === 429) throw new ChatApiError('Slack asks to slow down. Try again in a minute.', 'ratelimited');
  if (!response.ok) throw new ChatApiError(`Slack answered HTTP ${response.status}`, `http_${response.status}`);
  const answer = await response.json() as T & SlackAnswer;
  if (!answer.ok) throw new ChatApiError(`Slack refused ${method}: ${answer.error}`, answer.error ?? 'unknown');
  const scopes = response.headers.get('x-oauth-scopes');
  return { ...answer, scopes: scopes ? scopes.split(',').map((s) => s.trim()) : undefined };
}

export interface SlackBot {
  /** Username of the bot, as in config.yaml's `botName`. */
  username: string;
  team: string;
  /** What the token may do, when Slack says so. */
  scopes?: string[];
}

export async function getSlackBot(botToken: string): Promise<SlackBot> {
  const auth = await slack<{ user: string; team: string; bot_id?: string }>('auth.test', botToken);
  if (!botToken.startsWith('xoxb-')) {
    throw new ChatApiError('This is not a bot token. It starts with xoxb-.', 'not_a_bot');
  }
  return { username: auth.user, team: auth.team, scopes: auth.scopes };
}

/** Throws unless the app token opens a Socket Mode connection. */
export async function checkSlackAppToken(appToken: string): Promise<void> {
  if (!appToken.startsWith('xapp-')) throw new ChatApiError('This is not an app-level token. It starts with xapp-.', 'not_an_app_token');
  await slack('apps.connections.open', appToken);
}

export interface SlackChannel { id: string; name: string; is_member?: boolean; is_private?: boolean }

/** Walks a cursor-paged Slack list until `pick` finds something or it ends. */
async function slackPages<T>(method: string, token: string, args: Record<string, string>, visit: (page: T) => boolean): Promise<void> {
  let cursor = '';
  do {
    const page = await slack<T>(method, token, { ...args, limit: '200', ...(cursor ? { cursor } : {}) });
    if (visit(page)) return;
    cursor = page.response_metadata?.next_cursor ?? '';
  } while (cursor);
}

/** A channel by id or name. A private channel is only visible once the bot is in it. */
export async function findSlackChannel(botToken: string, nameOrId: string): Promise<SlackChannel | undefined> {
  if (/^[CG][A-Z0-9]{7,}$/.test(nameOrId)) {
    try {
      return (await slack<{ channel: SlackChannel }>('conversations.info', botToken, { channel: nameOrId })).channel;
    } catch (err) {
      if (err instanceof ChatApiError && err.code === 'channel_not_found') return undefined;
      throw err;
    }
  }
  let found: SlackChannel | undefined;
  await slackPages<{ channels: SlackChannel[] }>(
    'conversations.list', botToken, { types: 'public_channel,private_channel', exclude_archived: 'true' },
    (page) => {
      found = page.channels.find((c) => c.name === nameOrId.toLowerCase());
      return found !== undefined;
    });
  return found;
}

export async function joinSlackChannel(botToken: string, channelId: string): Promise<void> {
  await slack('conversations.join', botToken, { channel: channelId });
}

interface SlackMember {
  id: string; name: string; deleted?: boolean; is_bot?: boolean; real_name?: string;
  profile?: { real_name?: string; display_name?: string };
}

/** Username that goes with a member id. */
export async function getSlackUsername(botToken: string, memberId: string): Promise<string> {
  return (await slack<{ user: { name: string } }>('users.info', botToken, { user: memberId })).user.name;
}

/** Usernames of the people who go by this name, username or member id. */
export async function findSlackUsers(botToken: string, who: string): Promise<string[]> {
  const wanted = who.toLowerCase();
  const byUsername: string[] = [];
  const byName: string[] = [];
  await slackPages<{ members: SlackMember[] }>('users.list', botToken, {}, (page) => {
    for (const m of page.members) {
      if (m.deleted || m.is_bot || m.id === 'USLACKBOT') continue;
      if (m.name.toLowerCase() === wanted || m.id === who) byUsername.push(m.name);
      else if ([m.real_name, m.profile?.real_name, m.profile?.display_name].some((n) => n?.toLowerCase() === wanted)) byName.push(m.name);
    }
    return byUsername.length > 0;
  });
  // A username is unique; a display name is whatever its owner typed, so an
  // exact username always wins over someone who merely calls themselves that.
  return byUsername.length > 0 ? byUsername : byName;
}
