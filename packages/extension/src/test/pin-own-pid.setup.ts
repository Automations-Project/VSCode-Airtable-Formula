// Vitest setup file (see `setupFiles` in vitest.config.ts): runs before every test file.
//
// Code under test skips its own pid (DaemonManager._sweepOrphans / _parseProcessList / _killTree),
// and the tests feed it made-up pids. On a fresh Linux CI runner real pids are small, so a test
// process could be handed a pid equal to a fixture's and the fixture row was silently dropped:
//   - 5008 in src/test/daemon-manager.test.ts
//   - 4242 in packages/mcp-server/test/test-profile-lock.test.js (the server suite has the same pin)
// Every test file therefore gets an own pid no fixture can equal. A describe that needs the real
// pid (a lock written with process.pid and then checked for liveness) calls `useRealPid()` from
// ./own-pid.ts.
export const PINNED_OWN_PID = 2_000_000_001;

const slot = Symbol.for('airtable-user-mcp.test.realPidDescriptor');
const g = globalThis as Record<symbol, PropertyDescriptor | undefined>;
if (!g[slot]) {
  const real = Object.getOwnPropertyDescriptor(process, 'pid')!;
  g[slot] = real;
  Object.defineProperty(process, 'pid', { ...real, value: PINNED_OWN_PID });
}
