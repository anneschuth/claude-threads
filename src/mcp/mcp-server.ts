#!/usr/bin/env node
/**
 * MCP Permission Server
 *
 * This server handles Claude Code's permission prompts by forwarding them to
 * the chat platform for user approval via emoji reactions.
 *
 * Platform-agnostic design: Uses McpPlatformApi interface with platform-specific
 * implementations selected based on PLATFORM_TYPE environment variable.
 *
 * It is spawned by Claude Code when using --permission-prompt-tool and
 * communicates via stdio (MCP protocol).
 *
 * Approval options:
 *   - 👍 (+1) Allow this tool use
 *   - ✅ (white_check_mark) Allow all future tool uses in this session
 *   - 👎 (-1) Deny this tool use
 *
 * Environment variables (passed by claude-threads):
 *   - PLATFORM_TYPE: Platform type ('mattermost' or 'slack')
 *   - PLATFORM_URL: Platform server URL
 *   - PLATFORM_TOKEN: Bot access token
 *   - PLATFORM_CHANNEL_ID: Channel to post permission requests
 *   - PLATFORM_THREAD_ID: Thread ID for the current session
 *   - ALLOWED_USERS: Comma-separated list of authorized usernames
 *   - USER_IDS: JSON object, username to account id
 *   - DEBUG: Set to '1' for debug logging
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { mcpLogger } from '../utils/logger.js';
import { registerPermissionPrompt } from './permission-prompt.js';
import { registerSendFile } from './tools/send-file.js';
import { registerReadPost } from './tools/read-post.js';
import { registerReactToPost } from './tools/react-to-post.js';
import { registerUpdateOwnPost } from './tools/update-own-post.js';
import { registerListThread } from './tools/list-thread.js';
import { registerReadChannelHistory } from './tools/read-channel-history.js';
import { registerSearchMessages } from './tools/search-messages.js';
import { registerSendDm } from './tools/send-dm.js';
import { registerAgentFeatureTools } from './tools/agent-features.js';
import { PLATFORM_TYPE } from './server-env.js';

async function main() {
  const server = new McpServer({
    name: 'claude-threads-mcp',
    version: '1.0.0',
  });

  registerPermissionPrompt(server);
  registerSendFile(server);
  registerReadPost(server);
  registerReactToPost(server);
  registerUpdateOwnPost(server);
  registerListThread(server);
  registerReadChannelHistory(server);
  registerSearchMessages(server);
  registerSendDm(server);
  registerAgentFeatureTools(server);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  mcpLogger.info(`Permission server ready (platform: ${PLATFORM_TYPE})`);
}

main().catch((err) => {
  mcpLogger.error(`Fatal: ${err}`);
  process.exit(1);
});
