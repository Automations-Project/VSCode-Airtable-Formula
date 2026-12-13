// Preload for the whole server suite: `node --import ./test/pin-own-pid.mjs --test ...`
// (see `scripts.test` in package.json; `node --test` hands --import on to every per-file process).
//
// Code under test skips its own pid (process-tree.js, daemon/launcher.js, daemon/manage.js, ...),
// and the tests feed it made-up pids. On a fresh Linux CI runner real pids are small, so a test
// process could be handed a pid equal to a fixture's and the fixture row was silently dropped:
//   - 5008 in packages/extension/src/test/daemon-manager.test.ts
//   - 4242 in packages/mcp-server/test/test-profile-lock.test.js
// Every test process therefore gets an own pid no fixture can equal. A test that needs the real
// pid (a lock or job file written with process.pid and then checked for liveness) calls
// `useRealPid()` from ./own-pid.js.
export const PINNED_OWN_PID = 2_000_000_001;

const slot = Symbol.for('airtable-user-mcp.test.realPidDescriptor');
if (!globalThis[slot]) {
  const real = Object.getOwnPropertyDescriptor(process, 'pid');
  globalThis[slot] = real;
  Object.defineProperty(process, 'pid', { ...real, value: PINNED_OWN_PID });
}

// The saved-session cache is opt-in through AIRTABLE_SESSION_CACHE. A developer who has it set in their
// shell must not have the suite read or write their real saved session or secret store: every test runs
// with it off, and a test that wants it on sets it itself, over a fake store (test/fake-session-store.js).
delete process.env.AIRTABLE_SESSION_CACHE;
