// Own-pid helpers for the vitest suite. See ./pin-own-pid.setup.ts for why `process.pid` is pinned.
import { beforeAll, afterAll } from 'vitest';

export const PINNED_OWN_PID = 2_000_000_001;

/**
 * A pid no host can have: above Linux's pid_max (4194304) and macOS's (99998), and odd so never a
 * Windows pid (multiples of 4). Use it for every made-up pid that can reach a real OS call
 * (`process.kill`, `/proc/<pid>/...`): a real process can own any plausible pid, and a test must
 * never be able to signal or read one. n = 0, 1, 2, ... gives distinct pids; none equals
 * PINNED_OWN_PID.
 */
export function impossiblePid(n = 0): number {
  return 2_000_001_001 + 2 * n;
}

const slot = Symbol.for('airtable-user-mcp.test.realPidDescriptor');
const g = globalThis as Record<symbol, PropertyDescriptor | undefined>;

/**
 * Inside a describe: give its tests the real `process.pid` (a lock written with it and then
 * checked for liveness), then re-pin afterwards. vitest shares one process across a file's
 * describes, so this is describe-scoped, unlike the server suite's whole-file helper. A no-op
 * when the setup file did not pin (nothing to restore).
 */
export function useRealPid(): void {
  let pinned: PropertyDescriptor | undefined;
  beforeAll(() => {
    const real = g[slot];
    if (!real) return;
    pinned = Object.getOwnPropertyDescriptor(process, 'pid');
    Object.defineProperty(process, 'pid', real);
  });
  afterAll(() => {
    if (pinned) Object.defineProperty(process, 'pid', pinned);
  });
}

/**
 * Inside a describe: pin `process.pid` to PINNED_OWN_PID for its tests, then put back whatever
 * descriptor was in place before (pinned or real). Protects code that runs without the setup
 * file. Tests that need the real pid read `process.pid` at call time.
 */
export function pinOwnPid(): void {
  let saved: PropertyDescriptor | undefined;
  beforeAll(() => {
    saved = Object.getOwnPropertyDescriptor(process, 'pid');
    Object.defineProperty(process, 'pid', { ...saved, value: PINNED_OWN_PID });
  });
  afterAll(() => {
    if (saved) Object.defineProperty(process, 'pid', saved);
  });
}
