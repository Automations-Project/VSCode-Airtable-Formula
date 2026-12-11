// Own-pid helpers for the node:test suite. See ./pin-own-pid.mjs for why `process.pid` is pinned.
import { before, after } from 'node:test';

export const PINNED_OWN_PID = 2_000_000_001;

const slot = Symbol.for('airtable-user-mcp.test.realPidDescriptor');

/**
 * Restore the real `process.pid` for the rest of this test file's process (each file is its own
 * process). A no-op when the preload is not active. Use it in a file that is about real-pid
 * liveness; make sure no made-up pid flows through code that compares against `process.pid`.
 */
export function useRealPid() {
  const real = globalThis[slot];
  if (real) Object.defineProperty(process, 'pid', real);
}

/**
 * Inside a describe: pin `process.pid` to PINNED_OWN_PID for its tests, then put back whatever
 * descriptor was in place before (pinned or real). Protects a direct `node --test <file>` run,
 * where the preload is not loaded. Tests that need the real pid read `process.pid` at call time.
 */
export function pinOwnPid() {
  let saved;
  before(() => {
    saved = Object.getOwnPropertyDescriptor(process, 'pid');
    Object.defineProperty(process, 'pid', { ...saved, value: PINNED_OWN_PID });
  });
  after(() => {
    if (saved) Object.defineProperty(process, 'pid', saved);
  });
}
