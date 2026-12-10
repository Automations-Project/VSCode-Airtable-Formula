import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { scrubbedEnv } from './scrub-env.js';
import { describeSecureStore, readSecureCredentials, writeSecureCredentials, deleteSecureCredentials } from '../src/secure-store.js';

/**
 * `airtable-user-mcp logout` used to delete the Chrome profile directory and
 * nothing else. Two consequences, both of which tell the user the opposite of
 * the truth:
 *
 *   1. A running daemon was never touched. It holds the session in memory
 *      (browser mode: a live Chromium; byo/direct-login: the cred-store), so
 *      every MCP tool call kept working after "Browser session cleared."
 *   2. `fs.rm(..., { force: true })` does NOT throw on a missing directory, so
 *      the catch branch only ran on a REAL failure — typically EBUSY on Windows
 *      because the daemon's Chromium still held the profile open. It printed
 *      "No session to clear.", i.e. exactly wrong: the session was still there.
 *
 * Driven as a child process (the real `node src/index.js logout` entry point) so
 * stdout capture never fights the test runner's own reporter.
 */

const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atmcp-logout-'));
const PROFILE = path.join(HOME, '.chrome-profile');
const LOCK = path.join(HOME, 'daemon.lock');

function logout() {
  return execFileSync(process.execPath, [ENTRY, 'logout'], {
    encoding: 'utf8',
    timeout: 30_000,
    // No AIRTABLE_* from the developer's shell: AIRTABLE_PROFILE_DIR is the
    // directory logout deletes.
    env: scrubbedEnv({
      AIRTABLE_USER_MCP_HOME: HOME,
      AIRTABLE_PROFILE_DIR: PROFILE,
    }),
  });
}

/**
 * A pid that is guaranteed NOT to be a live process: run a child to completion and
 * reuse its pid. spawnSync returns only after the child has exited, so the pid is
 * dead by the time we use it — unlike a hardcoded sentinel, which the OS may have
 * legitimately allocated.
 */
function deadPid() {
  const child = spawnSync(process.execPath, ['-e', ''], { timeout: 30_000 });
  assert.ok(child.pid > 0, 'could not spawn a probe process');
  return child.pid;
}

before(() => {
  // Sanity: the entry point must exist, otherwise every assertion below is vacuous.
  assert.equal(fs.existsSync(ENTRY), true);
});

after(async () => {
  // Anything a test stored in the real secret store under this temp home.
  try { await deleteSecureCredentials({ configDir: HOME }); } catch { /* store unavailable */ }
  fs.rmSync(HOME, { recursive: true, force: true });
});

beforeEach(() => {
  fs.mkdirSync(PROFILE, { recursive: true });
  fs.writeFileSync(path.join(PROFILE, 'Cookies'), 'session-cookie-bytes');
  fs.rmSync(LOCK, { force: true });
});

describe('cli logout', () => {
  it('clears the profile and says so', () => {
    const out = logout();
    assert.equal(fs.existsSync(PROFILE), false, 'the browser profile must be gone');
    assert.match(out, /Browser session cleared/);
  });

  it('engages the daemon: a stale lock is reclaimed instead of left serving', () => {
    // A lockfile whose pid is dead is exactly what a crashed/leaked daemon leaves
    // behind. The OLD logout ignored the daemon entirely, so this file survived;
    // the fixed one routes through stopDaemon({force:true}), which reclaims it.
    // Port 1 refuses instantly, so the health probe returns without waiting.
    //
    // The pid must be PROVEN dead, not merely large: on Linux a hardcoded 999999
    // is within an allocatable range under a raised pid_max, and if it happened to
    // be live the test would fall through to stopDaemon's force path and SIGTERM
    // an unrelated process. Spawning a child and reusing its pid after it exits
    // guarantees a dead pid on every platform.
    fs.writeFileSync(LOCK, JSON.stringify({
      pid: deadPid(),
      uuid: 'test-uuid-0000',
      port: 1,
      port_lsp: null,
      bearerToken: 'tok',
      version: '0.0.0-test',
      startedAt: new Date().toISOString(),
      tunnelUrl: null,
    }));

    logout();
    assert.equal(fs.existsSync(LOCK), false, 'logout must go through the daemon, not around it');
  });

  it('an already-clean profile is not reported as a failure', () => {
    fs.rmSync(PROFILE, { recursive: true, force: true });
    const out = logout();          // execFileSync throws on a non-zero exit
    assert.match(out, /Browser session cleared/);
  });

  it('does NOT claim "no session to clear" when the removal actually failed', () => {
    // force:true already swallows ENOENT, so the catch branch means a genuine
    // failure — the session is still on disk and the message must say that.
    // Asserted on the source because forcing a portable EBUSY (Windows) /
    // EACCES (POSIX) removal failure is not reproducible across platforms.
    const src = fs.readFileSync(new URL('../src/cli.js', import.meta.url), 'utf8');
    const block = src.slice(src.indexOf("cmd === 'logout'"), src.indexOf("cmd === 'install-browser'"));
    // Matches what is PRINTED, not prose: the explanatory comment quotes the old
    // wording on purpose.
    assert.doesNotMatch(block, /write\(\s*'No session to clear/);
    assert.match(block, /Could not clear the browser session/);
    assert.match(block, /stopDaemon/);
  });

  it('removes the credentials saved in the operating system secret store', async () => {
    const store = await describeSecureStore({ configDir: HOME });
    if (!store.available) {
      // Nothing can have been saved here, so logout must behave exactly as before.
      console.log(`# secure store unavailable (${store.backend ?? 'none'}: ${store.reason}): checking only that logout still succeeds`);
      const out = logout();
      assert.match(out, /Browser session cleared/);
      assert.doesNotMatch(out, /Saved credentials removed/);
      return;
    }
    console.log(`# secure store available (${store.backend}): exercising the REAL store under a temp home`);
    await writeSecureCredentials({ authMode: 'byo', cookie: 'fake-cookie=not-a-real-session' }, { configDir: HOME });
    assert.equal((await readSecureCredentials({ configDir: HOME })).authMode, 'byo', 'the copy must exist before logout');

    const out = logout();

    assert.match(out, new RegExp(`Saved credentials removed from ${store.backend}\\.`));
    assert.equal(await readSecureCredentials({ configDir: HOME }), null, 'the saved copy must be gone after logout');
  });

  it('prints no "credentials removed" line when nothing was saved', () => {
    assert.doesNotMatch(logout(), /Saved credentials removed/);
  });
});
