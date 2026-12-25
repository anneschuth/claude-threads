/**
 * Plugin command handler
 *
 * Manages Claude Code plugins via subprocess execution.
 * Handles install, uninstall, and list operations.
 */

import { getClaudePath } from '../../claude/version-check.js';
import { crossSpawn } from '../../utils/spawn.js';
import { auditLog } from '../../persistence/audit-log.js';
import type { Session } from '../../session/types.js';
import type { SessionContext } from '../session-context/index.js';
import { post, postError } from '../post-helpers/index.js';
import { respawnClaude } from '../commands/index.js';
import { requireSessionOwner } from '../commands/guards.js';
import { createLogger } from '../../utils/logger.js';
import { createSessionLog } from '../../utils/session-log.js';

const log = createLogger('plugin');
const sessionLog = createSessionLog(log);

// ---------------------------------------------------------------------------
// Subprocess execution
// ---------------------------------------------------------------------------

interface PluginResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Run a `claude plugin` subcommand as a subprocess.
 */
async function runPluginCommand(
  args: string[],
  cwd: string,
  timeout = 60000
): Promise<PluginResult> {
  return new Promise((resolve) => {
    const claudePath = getClaudePath(); // same PATH-fallback resolution as cli.ts
    const proc = crossSpawn(claudePath, ['plugin', ...args], {
      cwd,
      timeout,
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    proc.on('close', (code) => {
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });

    proc.on('error', (err) => {
      resolve({ stdout, stderr, exitCode: 1 });
      log.error(`Plugin command error: ${err.message}`);
    });
  });
}

// ---------------------------------------------------------------------------
// Plugin operations
// ---------------------------------------------------------------------------

/**
 * List installed plugins.
 */
export async function handlePluginList(session: Session): Promise<void> {
  const formatter = session.platform.getFormatter();

  await post(session, 'info', `📦 Listing installed plugins...`);

  const result = await runPluginCommand(['list'], session.workingDir);

  if (result.exitCode !== 0) {
    await postError(session, `Failed to list plugins:\n${formatter.formatCodeBlock(result.stderr || result.stdout, 'text')}`);
    return;
  }

  const output = result.stdout.trim() || 'No plugins installed';
  await post(session, 'info', `${formatter.formatBold('Installed plugins:')}\n${formatter.formatCodeBlock(output, 'text')}`);

  sessionLog(session).info(`Listed plugins: ${output.substring(0, 100)}...`);
}

/**
 * A plugin can bring hooks and MCP servers, which run on the bot's machine, and
 * it is installed for the bot's user, so for every channel. That is not
 * something an invited guest may decide.
 */
async function mayManagePlugin(
  session: Session,
  pluginName: string,
  username: string,
  action: string,
): Promise<boolean> {
  if (!await requireSessionOwner(session, username, action)) return false;
  // The name becomes an argument of `claude plugin`, so it must not be read as an option.
  if (pluginName.startsWith('-')) {
    await postError(session, `Invalid plugin name: ${session.platform.getFormatter().formatCode(pluginName)}`);
    return false;
  }
  return true;
}

/**
 * Install a plugin and restart Claude to load it.
 */
export async function handlePluginInstall(
  session: Session,
  pluginName: string,
  username: string,
  ctx: SessionContext
): Promise<void> {
  if (!await mayManagePlugin(session, pluginName, username, 'install plugins')) return;
  const formatter = session.platform.getFormatter();

  await post(session, 'info', `📦 Installing plugin: ${formatter.formatCode(pluginName)}...`);
  sessionLog(session).info(`Installing plugin: ${pluginName} (requested by @${username})`);
  auditLog(session.platformId, {
    threadId: session.threadId,
    sessionId: session.sessionId,
    actor: username,
    kind: 'command',
    tool: 'plugin install',
    detail: pluginName,
  });
  session.threadLogger?.logCommand('plugin install', pluginName, username);

  const result = await runPluginCommand(['install', pluginName], session.workingDir);

  if (result.exitCode !== 0) {
    const errorMsg = result.stderr || result.stdout || 'Unknown error';
    await postError(session, `Failed to install plugin ${formatter.formatCode(pluginName)}:\n${formatter.formatCodeBlock(errorMsg, 'text')}`);
    sessionLog(session).error(`Failed to install plugin ${pluginName}: ${errorMsg}`);
    return;
  }

  await post(
    session,
    'success',
    `✅ Plugin installed: ${formatter.formatCode(pluginName)}\n🔄 Restarting Claude to load plugin...`
  );

  // Under --strict-mcp-config the CLI loads a plugin's skills and commands but
  // not the MCP servers it bundles, and reports nothing about it. Say so here
  // rather than let a plugin whose value is its server look installed and dead.
  if (session.platform.getMcpConfig().strictMcpConfig === true) {
    await post(
      session,
      'warning',
      `This platform runs with ${formatter.formatCode('strictMcpConfig: true')}: MCP servers bundled with the plugin will not load. ` +
      `Declare them under ${formatter.formatCode('mcpServers')} or set ${formatter.formatCode('strictMcpConfig: false')}.`
    );
  }

  // Restart Claude CLI to pick up the new plugin
  const success = await respawnClaude(session, ctx, { actionName: `Plugin installation: ${pluginName}` });

  if (success) {
    sessionLog(session).info(`Claude restarted after installing plugin: ${pluginName}`);
  } else {
    await postError(session, `Plugin installed but failed to restart Claude. Try ${formatter.formatCode('!cd .')} to manually restart.`);
  }
}

/**
 * Uninstall a plugin and restart Claude.
 */
export async function handlePluginUninstall(
  session: Session,
  pluginName: string,
  username: string,
  ctx: SessionContext
): Promise<void> {
  if (!await mayManagePlugin(session, pluginName, username, 'uninstall plugins')) return;
  const formatter = session.platform.getFormatter();

  await post(session, 'info', `🗑️ Uninstalling plugin: ${formatter.formatCode(pluginName)}...`);
  sessionLog(session).info(`Uninstalling plugin: ${pluginName} (requested by @${username})`);
  auditLog(session.platformId, {
    threadId: session.threadId,
    sessionId: session.sessionId,
    actor: username,
    kind: 'command',
    tool: 'plugin uninstall',
    detail: pluginName,
  });
  session.threadLogger?.logCommand('plugin uninstall', pluginName, username);

  const result = await runPluginCommand(['uninstall', pluginName], session.workingDir);

  if (result.exitCode !== 0) {
    const errorMsg = result.stderr || result.stdout || 'Unknown error';
    await postError(session, `Failed to uninstall plugin ${formatter.formatCode(pluginName)}:\n${formatter.formatCodeBlock(errorMsg, 'text')}`);
    sessionLog(session).error(`Failed to uninstall plugin ${pluginName}: ${errorMsg}`);
    return;
  }

  await post(
    session,
    'success',
    `✅ Plugin uninstalled: ${formatter.formatCode(pluginName)}\n🔄 Restarting Claude...`
  );

  // Restart Claude CLI to unload the plugin
  const success = await respawnClaude(session, ctx, { actionName: `Plugin uninstallation: ${pluginName}` });

  if (success) {
    sessionLog(session).info(`Claude restarted after uninstalling plugin: ${pluginName}`);
  } else {
    await postError(session, `Plugin uninstalled but failed to restart Claude. Try ${formatter.formatCode('!cd .')} to manually restart.`);
  }
}
