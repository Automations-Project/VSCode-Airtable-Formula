import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { startDaemonServer } from '../src/daemon/server.js';
import { clearInjectedCredentials, waitForPushGrace } from '../src/daemon/cred-store.js';

/**
 * A daemon arms the credential-push grace window when it starts, so a tool call
 * that beats the editor's push (~1 s) waits for it instead of failing.
 */
describe('startDaemonServer arms the credential push grace window', () => {
  let server;
  let dir;
  afterEach(async () => {
    if (server) await server.stop().catch(() => {});
    server = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    clearInjectedCredentials();
  });

  it('options.credPushGraceMs sets the window length', async (t) => {
    dir = mkdtempSync(join(tmpdir(), 'daemon-cred-grace-'));
    const windowMs = 2000;
    const t0 = Date.now();
    server = await startDaemonServer({ port: 0, configDir: dir, credPushGraceMs: windowMs });
    // The window opens somewhere inside startDaemonServer, i.e. between t0 and
    // `started`. Timing the wait from `started` is what proves it happened: the
    // window cannot have ended before t0 + windowMs, so at least
    // windowMs - startupMs of it is still to run when the call returns. Timed from
    // t0 (as this test once was) it passes without waiting at all whenever
    // startup alone takes longer than the window.
    const started = Date.now();
    const startupMs = started - t0;
    if (startupMs > windowMs / 2) {
      t.skip(`startDaemonServer took ${startupMs} ms: too slow to tell a wait from none`);
      return;
    }
    await waitForPushGrace();
    const waitedMs = Date.now() - started;
    assert.ok(waitedMs >= windowMs - startupMs - 100, `waited only ${waitedMs} ms of a ${windowMs} ms window (startup ${startupMs} ms)`);
    assert.ok(waitedMs <= windowMs + 300, `waited ${waitedMs} ms: longer than the configured window, the default must have been used`);
  });

  it('default window is armed (a waiter is still pending after 50 ms)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'daemon-cred-grace-'));
    server = await startDaemonServer({ port: 0, configDir: dir });
    const outcome = await Promise.race([
      waitForPushGrace().then(() => 'resolved'),
      new Promise((r) => setTimeout(() => r('pending'), 50)),
    ]);
    assert.equal(outcome, 'pending');
  });
});
