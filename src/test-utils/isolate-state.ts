/**
 * Preloaded before every test run (bunfig.toml), to keep a run away from the
 * computer it runs on:
 *
 * - Stores without an explicit path write below CLAUDE_THREADS_HOME. Otherwise
 *   they write in your home directory, and `new SessionStore().clear()` empties
 *   the sessions.json of the bot that runs there.
 * - Code under test that asks Claude something gets a CLI that does not exist.
 *   Otherwise a session started in a test calls the real one for a title.
 */

import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'claude-threads-test-home-'));
process.env.CLAUDE_THREADS_HOME = home;
if (!process.env.INTEGRATION_TEST) process.env.CLAUDE_PATH = join(home, 'no-claude-cli');

afterAll(() => rmSync(home, { recursive: true, force: true }));
