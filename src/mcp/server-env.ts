/**
 * What the bot passed to this MCP server at spawn (environment variables), and
 * the platform API built from it. Written by `buildPermissionArgs` in
 * `src/claude/cli.ts`.
 */
import type { McpPlatformApi, MattermostMcpApiConfig, SlackMcpApiConfig } from '../platform/mcp-platform-api.js';
import { createMcpPlatformApi } from '../platform/mcp-platform-api-factory.js';
import { sendPromptNotice, type PromptNotice } from './decision-bridge.js';
import { OUTBOUND_ENV } from './outbound-env.js';

export const PLATFORM_TYPE = process.env.PLATFORM_TYPE || '';
export const PLATFORM_URL = process.env.PLATFORM_URL || '';
export const PLATFORM_TOKEN = process.env.PLATFORM_TOKEN || '';
export const PLATFORM_CHANNEL_ID = process.env.PLATFORM_CHANNEL_ID || '';
export const PLATFORM_THREAD_ID = process.env.PLATFORM_THREAD_ID || '';
export const ALLOWED_USERS = (process.env.ALLOWED_USERS || '')
  .split(',')
  .map(u => u.trim())
  .filter(u => u.length > 0);
// Which account each username with rights belongs to (src/platform/user-identity.ts).
const USER_IDS: Record<string, string> = JSON.parse(process.env.USER_IDS || '{}');

export const PERMISSION_TIMEOUT_MS = parseInt(process.env.PERMISSION_TIMEOUT_MS || '120000', 10);
// '0' turns off the ✅ allow-all reaction (platform option `allowAllReaction: false`).
export const PERMISSION_ALLOW_ALL = process.env.PERMISSION_ALLOW_ALL !== '0';
// Decision bridge back to the bot process (plan approvals / question answers).
// Its timeout is deliberately much longer than the generic permission timeout:
// chat users answer plans and questions on their own schedule.
export const DECISION_BRIDGE_PATH = process.env.DECISION_BRIDGE_PATH || '';
export const DECISION_BRIDGE_TIMEOUT_MS = parseInt(process.env.DECISION_BRIDGE_TIMEOUT_MS || '3600000', 10);
export const NOTIFY_PROMPT = DECISION_BRIDGE_PATH
  ? (notice: PromptNotice) => sendPromptNotice(DECISION_BRIDGE_PATH, notice)
  : undefined;

// Session owner — surfaced in the send_dm attribution prefix so
// recipients can trace a bot DM back to "the person who started this
// session." Empty when the bot wasn't passed a starter (only happens
// in --bypass mode without a session). Wired in via cli.ts → buildPermissionArgs.
export const SESSION_OWNER_USERNAME = process.env.SESSION_OWNER_USERNAME || '';

// Outbound-file (`send_file`) configuration. Populated by the bot at spawn
// time via buildPermissionArgs. Empty roots → outbound disabled regardless
// of OUTBOUND_FILES_ENABLED, since we'd have nothing to validate against.
// Env-var names come from a shared module so a rename can't desync the two
// sides — see src/mcp/outbound-env.ts.
export const SESSION_WORKING_DIR = process.env[OUTBOUND_ENV.SESSION_WORKING_DIR] || '';
// Per-channel extra directories (newline-separated), accepted as send_file roots.
export const SESSION_ADDITIONAL_DIRS = (process.env[OUTBOUND_ENV.SESSION_ADDITIONAL_DIRS] || '').split('\n').filter(Boolean);
export const SESSION_UPLOAD_DIR = process.env[OUTBOUND_ENV.SESSION_UPLOAD_DIR] || '';
export const OUTBOUND_FILES_ENABLED = (process.env[OUTBOUND_ENV.OUTBOUND_FILES_ENABLED] ?? '1') !== '0';
export const OUTBOUND_FILES_MAX_BYTES = parseInt(
  process.env[OUTBOUND_ENV.OUTBOUND_FILES_MAX_BYTES] || String(100 * 1024 * 1024),
  10,
);

const apiConfig: MattermostMcpApiConfig | SlackMcpApiConfig =
  PLATFORM_TYPE === 'slack'
    ? {
        platformType: 'slack',
        botToken: PLATFORM_TOKEN,
        appToken: '',
        apiUrl: process.env.PLATFORM_API_URL || undefined,
        channelId: PLATFORM_CHANNEL_ID,
        threadTs: PLATFORM_THREAD_ID || undefined,
        allowedUsers: ALLOWED_USERS,
        userIds: USER_IDS,
        debug: process.env.DEBUG === '1',
      }
    : {
        platformType: 'mattermost',
        url: PLATFORM_URL,
        token: PLATFORM_TOKEN,
        channelId: PLATFORM_CHANNEL_ID,
        threadId: PLATFORM_THREAD_ID || undefined,
        allowedUsers: ALLOWED_USERS,
        userIds: USER_IDS,
        debug: process.env.DEBUG === '1',
      };

let mcpApi: McpPlatformApi | null = null;

export function getApi(): McpPlatformApi {
  if (!mcpApi) {
    mcpApi = createMcpPlatformApi(PLATFORM_TYPE, apiConfig);
  }
  return mcpApi;
}
