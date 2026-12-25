/**
 * Lightweight one-shot queries to Claude CLI.
 *
 * Use cases:
 * - Branch name suggestions
 * - Commit message generation
 * - Quick classification tasks
 * - Any fast, non-interactive Claude query
 *
 * Uses -p (print) mode for single-response queries.
 * Defaults to haiku for speed/cost efficiency.
 */

import { crossSpawn } from '../utils/spawn.js';
import { buildClaudeChildEnv } from './cli.js';
import { getClaudePath } from './version-check.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('query');

export interface QuickQueryOptions {
  /** The prompt to send to Claude */
  prompt: string;

  /** Model to use: 'haiku' (fast/cheap), 'sonnet' (balanced), 'opus' (powerful) */
  model?: 'haiku' | 'sonnet' | 'opus';

  /** Timeout in milliseconds (default: 5000) */
  timeout?: number;

  /** Working directory for context (optional) */
  workingDir?: string;

  /** System prompt override (optional) */
  systemPrompt?: string;
}

export interface QuickQueryResult {
  success: boolean;
  response?: string;
  error?: string;
  durationMs: number;
}

/**
 * Quick one-shot query to Claude CLI.
 *
 * Spawns `claude -p --model <model>` without tools and waits for response.
 * Fails silently on errors (returns { success: false }).
 *
 * @example
 * const result = await quickQuery({
 *   prompt: 'Suggest 3 branch names for: "add dark mode"',
 *   model: 'haiku',
 *   timeout: 5000,
 * });
 * if (result.success) {
 *   console.log(result.response);
 * }
 */
export async function quickQuery(options: QuickQueryOptions): Promise<QuickQueryResult> {
  const {
    prompt,
    model = 'haiku',
    timeout = 5000,
    workingDir,
    systemPrompt,
  } = options;

  const startTime = Date.now();

  // getClaudePath, not a bare 'claude': it falls back to the common install
  // locations, so hosts where the CLI isn't on PATH (but sessions work via
  // the same resolution in cli.ts) don't have every haiku one-shot — routine
  // and watch parses, watch confirms, memory distillation — silently fail.
  const claudePath = getClaudePath();
  // These prompts carry text that anyone in the channel may have written, and
  // the answer is always plain text. So: no built-in tools, no MCP servers, and
  // no `@path` expansion (see utils/untrusted-text.ts). Without this the
  // operator's own allow rules would decide what a stranger's message can run.
  // Both flags exist on 2.0.74, the CLI floor.
  const args = ['-p', '--model', model, '--tools', '', '--strict-mcp-config'];

  if (systemPrompt) {
    args.push('--system-prompt', systemPrompt);
  }

  // The prompt travels over STDIN, not as an argv argument (`claude -p`
  // reads the prompt from stdin when no positional prompt is given —
  // verified against CLI 2.1.235). Long prompts (distillation feeds ~40KB:
  // existing memory + thread tail) would exceed Windows command-line limits
  // as argv (cmd.exe caps at 8,191 chars via the npm shim), silently killing
  // the spawn; stdin has no such cap.

  log.debug(`Quick query: model=${model}, timeout=${timeout}ms, prompt="${prompt.substring(0, 50)}..."`);

  return new Promise<QuickQueryResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let resolved = false;

    const proc = crossSpawn(claudePath, args, {
      cwd: workingDir || process.cwd(),
      // Same child env as a session: keeps the account's claude.ai connectors
      // out of every one-shot (#560). A watch confirm runs on channel text
      // an outsider wrote; it must not carry 74 Gmail/Drive tool schemas.
      env: { ...buildClaudeChildEnv(process.env), CLAUDE_CODE_DISABLE_ATTACHMENTS: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Set up timeout
    const timeoutId = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        proc.kill('SIGTERM');
        log.debug(`Quick query timed out after ${timeout}ms`);
        resolve({
          success: false,
          error: 'timeout',
          durationMs: Date.now() - startTime,
        });
      }
    }, timeout);

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeoutId);
        log.debug(`Quick query error: ${err.message}`);
        resolve({
          success: false,
          error: err.message,
          durationMs: Date.now() - startTime,
        });
      }
    });

    proc.on('exit', (code) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeoutId);
        const durationMs = Date.now() - startTime;

        if (code === 0 && stdout.trim()) {
          log.debug(`Quick query success: ${durationMs}ms, ${stdout.length} chars`);
          resolve({
            success: true,
            response: stdout.trim(),
            durationMs,
          });
        } else {
          log.debug(`Quick query failed: code=${code}, stderr=${stderr.substring(0, 100)}`);
          resolve({
            success: false,
            error: stderr || `exit code ${code}`,
            durationMs,
          });
        }
      }
    });

    // Write the prompt over stdin and close it so the CLI knows input ended.
    // The 'error' listener is load-bearing: a child that closes its stdin
    // while still alive makes this write raise EPIPE as a stream 'error'
    // event, and with no listener that is an uncaught exception that kills
    // the whole bot from paths documented as fire-and-forget (watch
    // confirms, distillation). Verified empirically: `spawn('bash', ['-c',
    // 'exec 0<&-; sleep 2'])` + a 1MB end() crashes node without this.
    // The call itself still fails safely (timeout/empty-output path).
    proc.stdin?.on('error', (err) => {
      log.debug(`quickQuery: stdin write failed (${(err as NodeJS.ErrnoException).code ?? err.message})`);
    });
    proc.stdin?.end(prompt);
  });
}
