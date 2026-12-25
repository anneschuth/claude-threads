/**
 * MCP servers a session gets on top of the bot's own (#560).
 */
import { resolveBooleanFeature } from './feature-toggles.js';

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
