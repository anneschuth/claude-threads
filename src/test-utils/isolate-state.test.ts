import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { hasStateHomeOverride } from '../utils/state-home.js';

describe('a test run', () => {
  it('does not store anything in the home directory of the person who runs it', () => {
    expect(hasStateHomeOverride()).toBe(true);
  });

  it('has no Claude CLI to call by accident', () => {
    expect(process.env.CLAUDE_PATH).toBeDefined();
    expect(existsSync(process.env.CLAUDE_PATH as string)).toBe(false);
  });
});
