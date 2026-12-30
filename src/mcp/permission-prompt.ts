/**
 * The `permission_prompt` tool: Claude asks before it uses a tool, a person
 * answers with a reaction. Plan approvals and questions go to the bot over the
 * decision bridge instead.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BOT_MCP_SERVER_NAME } from '../config/mcp-servers.js';
import { formatToolForPermission } from '../operations/tool-formatters/index.js';
import { mcpLogger } from '../utils/logger.js';
import type { McpPlatformApi } from '../platform/mcp-platform-api.js';
import { requestBridgeDecision } from './decision-bridge.js';
import { awaitReactionDecision, permissionOptions, promptOutcome, reportPrompt, type NotifyPrompt } from './reaction-prompt.js';
import {
  DECISION_BRIDGE_PATH,
  DECISION_BRIDGE_TIMEOUT_MS,
  NOTIFY_PROMPT,
  PERMISSION_ALLOW_ALL,
  PERMISSION_TIMEOUT_MS,
  PLATFORM_CHANNEL_ID,
  PLATFORM_THREAD_ID,
  PLATFORM_TOKEN,
  PLATFORM_URL,
  getApi,
} from './server-env.js';
import { registerJsonTool } from './tools/register.js';

// Tools that bypass the standard permission_prompt flow because they
// enforce their own gate inside the handler. The "gate" varies:
//   - send_file: path validation
//   - read_post / list_thread / react_to_post / read_channel_history /
//     search_messages: scope predicate (bot's channel ∪ public channels)
//   - update_own_post: author check, own thread only, never a prompt
//   - send_dm: recipient-scoped permission prompt (handler asks the user
//     directly and remembers the decision per recipient — the standard
//     per-call prompt would lose the recipient-keyed memory)
//   - remember_fact / list_memory / list_routines / list_watches: executed
//     bot-side over the decision bridge, where config gates, per-session
//     caps and audit logging apply; every memory write posts a visible
//     message in the thread
//   - propose_routine / propose_watch: the gate IS the confirmation card —
//     nothing persists without a human 👍 on it (bot-side flow); a generic
//     per-call prompt here would double-prompt
const SKIP_STANDARD_PERMISSION_PROMPT = new Set<string>(
  [
    'send_file',
    'read_post',
    'react_to_post',
    'update_own_post',
    'list_thread',
    'read_channel_history',
    'search_messages',
    'send_dm',
    'remember_fact',
    'list_memory',
    'propose_routine',
    'propose_watch',
    'list_routines',
    'list_watches',
  ].map((tool) => `mcp__${BOT_MCP_SERVER_NAME}__${tool}`),
);

/** Set by a ✅: every later prompt in this session is allowed. */
let allowAllSession = false;

export interface PermissionResult {
  behavior: 'allow' | 'deny';
  updatedInput?: Record<string, unknown>;
  message?: string;
}

/**
 * Runtime configuration for the permission handler. Passed explicitly so the
 * handler can be tested without module-level env state.
 */
export interface PermissionHandlerConfig {
  api: McpPlatformApi;
  threadId?: string;
  timeoutMs: number;
  platformConfigured: boolean;
  getAllowAll: () => boolean;
  setAllowAll: (value: boolean) => void;
  /**
   * Offer the ✅ allow-all reaction (default true). When false the prompt
   * offers only 👍 / 👎, and a ✅ that arrives anyway approves this call only.
   */
  allowAllReaction?: boolean;
  now?: () => number;
  /**
   * Decision bridge back to the bot process (see src/mcp/decision-bridge.ts).
   * When set, ExitPlanMode and AskUserQuestion permission requests are
   * forwarded to the bot and decided by its reaction UI. `request` is
   * injectable for tests; it defaults to the real socket client.
   */
  decisionBridge?: {
    path: string;
    timeoutMs: number;
    request?: typeof requestBridgeDecision;
  };
  /** Tells the bot that a permission prompt opened or closed. Unset: no bridge. */
  notifyPrompt?: NotifyPrompt;
  /** Aborts when the CLI cancels the call, because the turn was interrupted. */
  signal?: AbortSignal;
}

/**
 * Pure(-ish) permission handler — exported for testing. Side effects flow
 * through the injected `api` and `get/setAllowAll` callbacks.
 */
export async function handlePermissionWith(
  toolName: string,
  toolInput: Record<string, unknown>,
  cfg: PermissionHandlerConfig
): Promise<PermissionResult> {
  mcpLogger.debug(`handlePermission called for ${toolName}`);

  // Skip the standard permission_prompt flow for our own MCP tools: each
  // enforces its own gate inside the handler. Most are silent (path/scope
  // checks); send_dm is the exception — it asks the user explicitly, but
  // the prompt is recipient-scoped so it lives inside the handler rather
  // than the generic per-call prompt.
  //
  // The per-tool gates:
  //   - send_file: path validation against allowedRoots (path-validator.ts)
  //   - read_post / list_thread / react_to_post / read_channel_history /
  //     search_messages: scope predicate (bot's channel ∪ public channels
  //     on the same instance)
  //   - update_own_post: author check (post.userId === botUserId), own thread, never a prompt
  //   - send_dm: recipient must be a channel member, plus a per-recipient
  //     interactive permission prompt with allow-once / allow-all / deny
  //
  // Why no isUserAllowed check here: these tools are invoked by Claude,
  // which only runs against authorized session prompts. The session
  // allowlist gate sits upstream in handleMessage — by the time we reach
  // this code path, the originating user has already been admitted. If a
  // future flow ever invokes a tool outside a session, this breaks;
  // revisit then.
  if (SKIP_STANDARD_PERMISSION_PROMPT.has(toolName)) {
    mcpLogger.debug(`Skipping standard prompt for ${toolName} (handler enforces its own gate)`);
    return { behavior: 'allow', updatedInput: toolInput };
  }

  // ExitPlanMode and AskUserQuestion are DECISIONS, not tool permissions:
  // on modern CLIs (verified 2.1.223) both block on this permission prompt,
  // making it the authoritative approval gate — while the rich UI (plan post
  // with 👍/👎, question posts with option reactions) lives in the main bot.
  // When the session has a decision bridge, forward the request there and
  // wait: the user's reaction on the bot's UI resolves it. Plans come back
  // as allow/deny; question answers ride in updatedInput.answers (the CLI
  // then tells Claude "Your questions have been answered", verified
  // empirically). On any bridge failure, fall through to the legacy paths
  // below so the bridge is never a hard dependency.
  // multiSelect questions are excluded for now: the bot's question UI is
  // single-select, and the updatedInput.answers format for multi-select has
  // not been verified against the real CLI — the legacy auto-allow below
  // degrades those safely.
  const hasMultiSelect =
    toolName === 'AskUserQuestion' &&
    Array.isArray((toolInput as { questions?: unknown }).questions) &&
    ((toolInput as { questions: Array<{ multiSelect?: boolean }> }).questions).some(
      q => q?.multiSelect === true
    );
  if (
    (toolName === 'ExitPlanMode' || toolName === 'AskUserQuestion') &&
    cfg.decisionBridge &&
    !hasMultiSelect
  ) {
    const kind = toolName === 'ExitPlanMode' ? ('plan_approval' as const) : ('question' as const);
    try {
      const decision = await (cfg.decisionBridge.request ?? requestBridgeDecision)(
        cfg.decisionBridge.path,
        { kind, toolName, input: toolInput },
        cfg.decisionBridge.timeoutMs
      );
      mcpLogger.info(`${toolName} decided via bridge: ${decision.behavior}`);
      return {
        behavior: decision.behavior,
        updatedInput: decision.updatedInput ?? toolInput,
        message: decision.message,
      };
    } catch (err) {
      mcpLogger.warn(`Decision bridge unavailable for ${toolName} (${err}) — legacy fallback`);
    }
  }

  // AskUserQuestion routes through the permission prompt on modern CLIs
  // (verified on 2.1.223), but the main bot already renders the full question
  // UI with answer reactions from the AskUserQuestion tool_use block in the
  // assistant event — a generic "Permission
  // requested: AskUserQuestion 👍✅👎" post here would just duplicate it.
  // Auto-allow: the tool then resolves as unanswered, Claude notes it's
  // waiting, and the user's reaction-answer arrives as a regular message.
  // (This path is only the FALLBACK now — no bridge configured, a
  // multiSelect question, or a bridge failure. The proper fix lives in the
  // decision-bridge block above: it blocks here and returns the answers via
  // updatedInput, resolved by the bot's question UI.)
  if (toolName === 'AskUserQuestion') {
    mcpLogger.debug('Auto-allowing AskUserQuestion (question UI is handled by the main bot)');
    return { behavior: 'allow', updatedInput: toolInput };
  }

  // Auto-approve if "allow all" was selected earlier
  if (cfg.getAllowAll()) {
    mcpLogger.debug(`Auto-allowing ${toolName} (allow all active)`);
    return { behavior: 'allow', updatedInput: toolInput };
  }

  if (!cfg.platformConfigured) {
    mcpLogger.error('Missing platform config');
    return { behavior: 'deny', message: 'Permission service not configured' };
  }

  const now = cfg.now ?? Date.now;

  try {
    const api = cfg.api;
    const formatter = api.getFormatter();

    // Post permission request with reaction options
    const toolInfo = formatToolForPermission(toolName, toolInput, formatter);
    // Once allowed, the change itself shows up in the thread.
    const allowedInfo = formatToolForPermission(toolName, toolInput, formatter, { omitFileContent: true });
    const allowAllReaction = cfg.allowAllReaction ?? true;
    const message = `⚠️ ${formatter.formatBold('Permission requested')}\n\n${toolInfo}\n\n` +
      (allowAllReaction ? `👍 Allow | ✅ Allow all | 👎 Deny` : `👍 Allow | 👎 Deny`);

    const options = permissionOptions(allowAllReaction);
    const botUserId = await api.getBotUserId();
    const post = await api.createInteractivePost(message, options.map((o) => o.reaction), cfg.threadId);
    const closePrompt = reportPrompt(cfg.notifyPrompt, {
      postId: post.id, text: message, options, expiresAt: now() + cfg.timeoutMs,
    });

    // Wait for authorized user's reaction (keep waiting if unauthorized users react)
    const decision = await awaitReactionDecision(api, post.id, botUserId, cfg.timeoutMs, now, cfg.signal).catch((err) => {
      closePrompt(message, 'cancelled');
      throw err;
    });
    const showOutcome = async (text: string): Promise<void> => {
      closePrompt(text, promptOutcome(decision));
      await api.updatePost(post.id, text);
    };

    if (decision.kind === 'timeout') {
      await showOutcome(`⏱️ ${formatter.formatBold('Timed out')} - permission denied\n\n${toolInfo}`);
      mcpLogger.info(`Timeout: ${toolName}`);
      return { behavior: 'deny', message: 'Permission request timed out' };
    }

    if (decision.kind === 'cancelled') {
      await showOutcome(`⏸️ ${formatter.formatBold('Interrupted')} - no longer needed\n\n${toolInfo}`);
      mcpLogger.info(`Cancelled: ${toolName}`);
      return { behavior: 'deny', message: 'The turn was interrupted' };
    }

    const { username } = decision;
    // With allowAllReaction off, a ✅ that arrives anyway approves this call only.
    if (decision.kind === 'approve' || (decision.kind === 'allow-all' && !allowAllReaction)) {
      await showOutcome(`✅ ${formatter.formatBold('Allowed')} by ${formatter.formatUserMention(username)}\n\n${allowedInfo}`);
      mcpLogger.info(`Allowed: ${toolName}`);
      return { behavior: 'allow', updatedInput: toolInput };
    } else if (decision.kind === 'allow-all' && allowAllReaction) {
      cfg.setAllowAll(true);
      await showOutcome(`✅ ${formatter.formatBold('Allowed all')} by ${formatter.formatUserMention(username)}\n\n${allowedInfo}`);
      mcpLogger.info(`Allowed all: ${toolName}`);
      return { behavior: 'allow', updatedInput: toolInput };
    } else {
      await showOutcome(`❌ ${formatter.formatBold('Denied')} by ${formatter.formatUserMention(username)}\n\n${toolInfo}`);
      mcpLogger.info(`Denied: ${toolName}`);
      return { behavior: 'deny', message: 'User denied permission' };
    }
  } catch (error) {
    mcpLogger.error(`Permission error: ${error}`);
    return { behavior: 'deny', message: String(error) };
  }
}

async function handlePermission(
  toolName: string,
  toolInput: Record<string, unknown>,
  signal?: AbortSignal
): Promise<PermissionResult> {
  return handlePermissionWith(toolName, toolInput, {
    api: getApi(),
    threadId: PLATFORM_THREAD_ID || undefined,
    timeoutMs: PERMISSION_TIMEOUT_MS,
    platformConfigured: Boolean(PLATFORM_URL && PLATFORM_TOKEN && PLATFORM_CHANNEL_ID),
    getAllowAll: () => allowAllSession,
    setAllowAll: (v) => { allowAllSession = v; },
    allowAllReaction: PERMISSION_ALLOW_ALL,
    decisionBridge: DECISION_BRIDGE_PATH
      ? { path: DECISION_BRIDGE_PATH, timeoutMs: DECISION_BRIDGE_TIMEOUT_MS }
      : undefined,
    notifyPrompt: NOTIFY_PROMPT,
    signal,
  });
}

// Define the input schema outside the function call to avoid TypeScript recursion issues
const permissionInputSchema = {
  tool_name: z.string().describe('Name of the tool requesting permission'),
  input: z.record(z.string(), z.unknown()).describe('Tool input parameters'),
};

export function registerPermissionPrompt(server: McpServer): void {
  registerJsonTool(server, 'permission_prompt',
    'Handle permission requests via chat platform reactions',
    permissionInputSchema,
    async ({ tool_name, input }, signal) => handlePermission(tool_name, input, signal));
}
