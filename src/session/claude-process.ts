/** Creates a session's Claude process and connects it to the bot. */

import { ClaudeCli } from '../claude/cli.js';
import type { PermissionMode } from '../config/permission-mode.js';
import type { ClaudeAccount } from '../config/types.js';
import { BridgeUnavailableError, DecisionBridgeServer } from '../mcp/decision-bridge.js';
import { handleAgentAction } from '../operations/agent-actions/handler.js';
import type { SessionContext } from '../operations/session-context/index.js';
import { keepAlive } from '../utils/keep-alive.js';
import { createLogger } from '../utils/logger.js';
import { bindClaudeEvents } from './claude-events.js';
import { buildClaudeOptions, type SessionIdentity } from './claude-options.js';
import { createMessageManager } from './message-wiring.js';
import { mutableSessions } from './teardown.js';
import type { Session } from './types.js';

const log = createLogger('lifecycle');


/**
 * Create the per-session decision bridge (plan approvals and question answers
 * flowing back through the MCP permission server — see
 * src/mcp/decision-bridge.ts). Returns null when the socket can't be created;
 * the MCP server then falls back to its legacy prompts, so a bridge failure
 * degrades rather than breaks.
 *
 * The handler dereferences the session through a ref box because the bridge
 * must exist BEFORE the ClaudeCli options are built (its path travels in the
 * MCP child's env) while the Session/MessageManager are created after.
 */
async function createSessionDecisionBridge(
  ref: { current?: Session },
  ctx: SessionContext
): Promise<DecisionBridgeServer | null> {
  try {
    return await DecisionBridgeServer.create(async (request, signal) => {
      const session = ref.current;
      // Agent-initiated feature actions (remember_fact, propose_routine, …)
      // execute bot-side where the stores and their gates live — they never
      // go through the MessageManager's decision plumbing.
      if (request.kind === 'agent_action') {
        if (!session) {
          return { ok: false, reason: 'session is not ready yet' };
        }
        return handleAgentAction(session, ctx, request, signal);
      }
      const messageManager = session?.messageManager;
      if (!messageManager) {
        // Drop the connection instead of denying: a deny would be final,
        // while a dropped connection makes the MCP server fall back to its
        // legacy prompts. (Unreachable in practice — the CLI only starts
        // after the MessageManager exists — but degrade safely regardless.)
        throw new BridgeUnavailableError('Session is not ready for decisions yet');
      }
      if (request.kind === 'prompt_opened' || request.kind === 'prompt_closed') {
        messageManager.handlePromptNotice(request);
        return { ok: true };
      }
      return messageManager.handleBridgeRequest(request, signal);
    });
  } catch (err) {
    log.warn(`Decision bridge unavailable — falling back to legacy MCP prompts: ${err}`);
    return null;
  }
}

export interface PreparedClaude {
  claude: ClaudeCli;
  accountId: string | undefined;
  /** Give the process its session. Call this before `registerSession`. */
  attach(session: Session): void;
}

/**
 * Create the Claude process for a session that is starting or resuming. It does
 * not run yet: `registerSession` makes the session reachable first.
 */
export async function prepareClaude(
  identity: SessionIdentity,
  ctx: SessionContext,
  options: { permissionMode: PermissionMode; resume: boolean; account: ClaudeAccount | null },
): Promise<PreparedClaude> {
  const account = options.account ?? undefined;
  const ref: { current?: Session } = {};
  const bridge = await createSessionDecisionBridge(ref, ctx);
  try {
    const claude = new ClaudeCli(await buildClaudeOptions(identity, ctx, {
      permissionMode: options.permissionMode,
      resume: options.resume,
      account,
      decisionBridgePath: bridge?.path,
    }));
    return {
      claude,
      accountId: account?.id,
      attach(session) {
        session.decisionBridge = bridge ?? undefined;
        session.messageManager = createMessageManager(session, ctx);
        ref.current = session;
      },
    };
  } catch (err) {
    // No session owns these yet, so nothing else gives them back.
    void bridge?.close();
    if (account) ctx.ops.releaseClaudeAccount(account.id);
    throw err;
  }
}

/** Make a prepared session reachable: from here on it counts as active. */
export function registerSession(session: Session, ctx: SessionContext): void {
  mutableSessions(ctx).set(session.sessionId, session);
  bindClaudeEvents(session, ctx);
  ctx.ops.emitSessionAdd(session);
  keepAlive.sessionStarted();
}
