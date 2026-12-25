import { afterEach, beforeEach } from 'bun:test';

/**
 * Set an environment variable around every test in the current `describe`, and
 * put back what was there. All test files share one process, so a value that
 * stays behind reaches the next file.
 */
export function useEnv(name: string, value: string): void {
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env[name];
    process.env[name] = value;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}
