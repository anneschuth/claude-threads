/**
 * `send_file`: upload a file from the session's directories into the thread.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpPlatformApi } from '../../platform/mcp-platform-api.js';
import { mcpLogger } from '../../utils/logger.js';
import { validateOutboundPath } from '../path-validator.js';
import {
  OUTBOUND_FILES_ENABLED,
  OUTBOUND_FILES_MAX_BYTES,
  PLATFORM_THREAD_ID,
  SESSION_ADDITIONAL_DIRS,
  SESSION_UPLOAD_DIR,
  SESSION_WORKING_DIR,
  getApi,
} from '../server-env.js';
import { registerJsonTool } from './register.js';

const sendFileInputSchema = {
  path: z
    .string()
    .describe(
      'Absolute path of a file inside the session working directory. The bot will upload it to chat.',
    ),
  caption: z
    .string()
    .optional()
    .describe('Optional message body / initial comment shown alongside the file.'),
};

export interface SendFileResult {
  ok: boolean;
  postId?: string;
  reason?: string;
}

export interface SendFileHandlerConfig {
  api: McpPlatformApi;
  threadId: string;
  enabled: boolean;
  allowedRoots: string[];
  maxBytes: number;
}

/**
 * Handle a `send_file` invocation: validate the path, then call into the
 * permission-API's uploadFile. Returns a JSON-friendly result the MCP child
 * can serialize back to Claude.
 */
export async function handleSendFileWith(
  args: { path: string; caption?: string },
  cfg: SendFileHandlerConfig,
): Promise<SendFileResult> {
  if (!cfg.enabled) {
    return { ok: false, reason: 'outbound file sending is disabled by the operator' };
  }
  if (!cfg.api.uploadFile) {
    return { ok: false, reason: 'this platform does not support outbound file uploads' };
  }
  if (!cfg.threadId) {
    return { ok: false, reason: 'no thread context — file uploads only work inside a session thread' };
  }
  if (cfg.allowedRoots.length === 0) {
    return { ok: false, reason: 'no allowed roots configured for outbound file uploads' };
  }

  const validated = await validateOutboundPath(args.path, {
    allowedRoots: cfg.allowedRoots,
    maxBytes: cfg.maxBytes,
  });
  if (!validated.ok) {
    return { ok: false, reason: validated.reason };
  }

  try {
    const result = await cfg.api.uploadFile(validated.resolvedPath, cfg.threadId, {
      caption: args.caption,
      filename: validated.basename,
    });
    return { ok: true, postId: result.postId };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    mcpLogger.warn(`send_file upload failed: ${reason}`);
    return { ok: false, reason };
  }
}

async function handleSendFile(args: { path: string; caption?: string }): Promise<SendFileResult> {
  return handleSendFileWith(args, {
    api: getApi(),
    threadId: PLATFORM_THREAD_ID,
    enabled: OUTBOUND_FILES_ENABLED,
    allowedRoots: [SESSION_WORKING_DIR, SESSION_UPLOAD_DIR, ...SESSION_ADDITIONAL_DIRS].filter(p => p.length > 0),
    maxBytes: OUTBOUND_FILES_MAX_BYTES,
  });
}

export function registerSendFile(server: McpServer): void {
  registerJsonTool(server, 'send_file',
    'Send a file from the session working directory directly into the chat thread. ' +
      'Use this when the user asked to receive a file inline, or when you produce an artifact ' +
      'they should see (screenshot, generated audio, plot, document). The path must be absolute ' +
      'and inside the session working directory. Returns { ok: true, postId } on success or ' +
      '{ ok: false, reason } on failure.',
    sendFileInputSchema,
    async ({ path, caption }) => handleSendFile({ path, caption }));
}
