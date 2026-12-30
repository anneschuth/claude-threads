import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as childProcess from 'child_process';
import { checkClaude } from '../setup/doctor.js';
import { checkClaudeCli } from './checks.js';

describe('a Claude CLI with known vulnerabilities', () => {
  const spies: Array<{ mockRestore(): void }> = [];
  afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

  function install(version: string) {
    const printed = spyOn(console, 'error').mockImplementation(() => {});
    spies.push(printed, spyOn(childProcess, 'execSync').mockReturnValue(`${version}\n`));
    return () => printed.mock.calls.flat().join('\n');
  }

  test('starts, with a warning', () => {
    const output = install('2.1.250');
    expect(checkClaudeCli(false).compatible).toBe(true);
    expect(output()).toContain('known vulnerabilities');
  });

  test('is a warning in doctor, not a failure', () => {
    install('2.1.250');
    expect(checkClaude(null)[0]).toMatchObject({ id: 'claude_code', ok: true, warning: true });
  });

  test('says nothing about a safe version', () => {
    const output = install('2.1.251');
    checkClaudeCli(false);
    expect(output()).toBe('');
    expect(checkClaude(null)[0].warning).toBeUndefined();
  });
});
