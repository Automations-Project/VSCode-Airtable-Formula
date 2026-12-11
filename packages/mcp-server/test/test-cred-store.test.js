import { describe, it, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  setInjectedCredentials,
  getInjectedCredentials,
  clearInjectedCredentials,
  armPushGrace,
  waitForPushGrace,
  getStoredCredentials,
  setStoredCredentials,
  primeStoredCredentials,
  getStoredCredentialsStatus,
  resetStoredCredentialsForTest,
  STORED_REREAD_INTERVAL_MS,
  markStoredCredentialsStale,
  isStoredCredentialsStale,
  refreshStaleStoredCredentials,
  isUsableCredentialSet,
} from '../src/daemon/cred-store.js';
import { keepEventLoopAlive } from './keep-alive.js';

keepEventLoopAlive();

/**
 * In-memory injected credential store (SECURITY-CRITICAL): the daemon's runtime
 * credential channel. These tests assert the set/get/clear contract and that
 * the store returns COPIES (mutating a get() result never corrupts the store).
 */

describe('cred-store', () => {
  afterEach(() => clearInjectedCredentials());

  it('starts empty (getInjectedCredentials returns null)', () => {
    clearInjectedCredentials();
    assert.equal(getInjectedCredentials(), null);
  });

  it('set → get round-trips every field', () => {
    const creds = {
      authMode: 'byo',
      cookie: 'brw=1; __Host-airtable-session=abc',
      csrf: 'CSRF-1',
      email: 'user@example.com',
      password: 'hunter2',
      totpSecret: 'JBSWY3DPEHPK3PXP',
    };
    setInjectedCredentials(creds);
    assert.deepEqual(getInjectedCredentials(), creds);
  });

  it('clear nulls the store', () => {
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    assert.ok(getInjectedCredentials());
    clearInjectedCredentials();
    assert.equal(getInjectedCredentials(), null);
  });

  it('a later set replaces the previous credentials wholesale', () => {
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=first' });
    setInjectedCredentials({ authMode: 'direct-login', email: 'e@x.com', password: 'p' });
    const out = getInjectedCredentials();
    assert.equal(out.authMode, 'direct-login');
    assert.equal(out.email, 'e@x.com');
    assert.equal(out.cookie, undefined); // not carried over from the first set
  });

  it('set stores a copy — mutating the caller object does not reach the store', () => {
    const input = { authMode: 'byo', cookie: 'brw=orig' };
    setInjectedCredentials(input);
    input.cookie = 'brw=TAMPERED';
    assert.equal(getInjectedCredentials().cookie, 'brw=orig');
  });

  it('get returns a copy — mutating the result does not corrupt the store', () => {
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=orig' });
    const first = getInjectedCredentials();
    first.cookie = 'brw=TAMPERED';
    assert.equal(getInjectedCredentials().cookie, 'brw=orig');
  });

  it('null / undefined / non-object clears the store', () => {
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    setInjectedCredentials(null);
    assert.equal(getInjectedCredentials(), null);

    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    setInjectedCredentials(undefined);
    assert.equal(getInjectedCredentials(), null);

    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    setInjectedCredentials('not-an-object');
    assert.equal(getInjectedCredentials(), null);
  });
});

/**
 * Push grace window: a freshly started daemon has no credentials for the ~1 s
 * until the editor extension notices its lockfile and pushes them. A tool call
 * landing in that gap waits for the push instead of failing.
 */
describe('cred-store push grace', () => {
  afterEach(() => clearInjectedCredentials());

  /** Resolves with elapsed ms once the promise settles. */
  async function timed(promise) {
    const t0 = Date.now();
    await promise;
    return Date.now() - t0;
  }

  it('never armed -> resolves immediately', async () => {
    assert.ok(await timed(waitForPushGrace()) < 250);
  });

  it('armed 5 s, credentials injected after 50 ms -> resolves at the push, not at 5 s', async () => {
    armPushGrace(5000);
    setTimeout(() => setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' }), 50);
    const ms = await timed(waitForPushGrace());
    assert.ok(ms >= 30 && ms < 1000, `resolved after ${ms} ms`);
  });

  it('armed 150 ms, nothing injected -> resolves when the window ends', async () => {
    armPushGrace(150);
    const ms = await timed(waitForPushGrace());
    assert.ok(ms >= 120 && ms < 1000, `resolved after ${ms} ms`);
  });

  it('armed, credentials already injected -> immediate', async () => {
    armPushGrace(5000);
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    assert.ok(await timed(waitForPushGrace()) < 250);
  });

  it('window already ended -> immediate', async () => {
    armPushGrace(20);
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(await timed(waitForPushGrace()) < 250);
  });

  it('several concurrent waiters all resolve on one push', async () => {
    armPushGrace(5000);
    setTimeout(() => setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' }), 50);
    const ms = await timed(Promise.all([waitForPushGrace(), waitForPushGrace(), waitForPushGrace()]));
    assert.ok(ms < 1000, `resolved after ${ms} ms`);
  });

  it('a set that clears the store (null) does not release waiters early', async () => {
    armPushGrace(150);
    setTimeout(() => setInjectedCredentials(null), 30);
    const ms = await timed(waitForPushGrace());
    assert.ok(ms >= 120, `resolved after ${ms} ms`);
  });

  it('clearInjectedCredentials also clears the grace state', async () => {
    armPushGrace(5000);
    clearInjectedCredentials();
    assert.ok(await timed(waitForPushGrace()) < 250);
  });

  it('arming again replaces the window', async () => {
    armPushGrace(5000);
    armPushGrace(100);
    const ms = await timed(waitForPushGrace());
    assert.ok(ms < 1000, `resolved after ${ms} ms`);
  });
});

/**
 * Second in-memory slot: what came out of the operating system's secret store.
 * Every test injects a fake reader (the `read` option); nothing here starts an OS
 * tool. Values are fake.
 */
describe('cred-store: the secure-store slot', () => {
  const FAKE = { authMode: 'direct-login', email: 'user@example.test', password: 'not-a-real-password', totpSecret: 'FAKETOTPSECRET234' };
  const coded = (code, message) => Object.assign(new Error(message), { code });
  const counting = (impl) => {
    const calls = [];
    const read = async (arg) => { calls.push(arg); return impl(arg); };
    read.calls = calls;
    return read;
  };

  afterEach(() => { resetStoredCredentialsForTest(); clearInjectedCredentials(); });

  it('starts as not-read with an empty slot', () => {
    resetStoredCredentialsForTest();
    assert.equal(getStoredCredentials(), null);
    assert.deepEqual(getStoredCredentialsStatus(), { state: 'not-read', backend: null, reason: null });
  });

  it('priming reads once for many concurrent callers, and later callers cause no further read', async () => {
    const read = counting(async () => FAKE);
    await Promise.all([primeStoredCredentials({ read }), primeStoredCredentials({ read }), primeStoredCredentials({ read })]);
    await primeStoredCredentials({ read });
    assert.equal(read.calls.length, 1);
    assert.deepEqual(getStoredCredentials(), FAKE);
  });

  describe('markStoredCredentialsStale: a loaded slot that was refused may be read again (30 s rule)', () => {
    const OLD = { authMode: 'direct-login', email: 'user@example.test', password: 'old-fake-password' };
    const NEW = { authMode: 'direct-login', email: 'user@example.test', password: 'new-fake-password' };

    it('without the mark a loaded slot is never re-read', async () => {
      let t = 1000;
      const read = counting(async () => OLD);
      await primeStoredCredentials({ read, now: () => t });
      t += 10 * STORED_REREAD_INTERVAL_MS;
      await primeStoredCredentials({ read, now: () => t });
      assert.equal(read.calls.length, 1);
      assert.equal(isStoredCredentialsStale(), false);
    });

    it('marked: the old value stays usable until 30 s have passed, then a re-read replaces it', async () => {
      let t = 1000;
      let answer = OLD;
      const read = counting(async () => answer);
      await primeStoredCredentials({ read, now: () => t });
      markStoredCredentialsStale();
      assert.equal(isStoredCredentialsStale(), true);
      answer = NEW;

      t += STORED_REREAD_INTERVAL_MS - 1;
      await refreshStaleStoredCredentials({ read, now: () => t });
      assert.equal(read.calls.length, 1, 'too early: no OS read');
      assert.equal(getStoredCredentials().password, 'old-fake-password', 'the old value is still what is served');
      assert.equal(isStoredCredentialsStale(), true);

      t += 1;
      await refreshStaleStoredCredentials({ read, now: () => t });
      assert.equal(read.calls.length, 2);
      assert.equal(getStoredCredentials().password, 'new-fake-password');
      assert.equal(isStoredCredentialsStale(), false);

      t += 10 * STORED_REREAD_INTERVAL_MS;                 // and the new value is loaded for good again
      await refreshStaleStoredCredentials({ read, now: () => t });
      assert.equal(read.calls.length, 2);
    });

    it('refreshStaleStoredCredentials never reads a slot that is not stale', async () => {
      const read = counting(async () => OLD);
      await refreshStaleStoredCredentials({ read });
      assert.equal(read.calls.length, 0);
      await primeStoredCredentials({ read });
      await refreshStaleStoredCredentials({ read });
      assert.equal(read.calls.length, 1);
    });

    it('marking an empty or not-read slot does nothing; a set or a reset clears the mark', async () => {
      markStoredCredentialsStale();
      assert.equal(isStoredCredentialsStale(), false);
      await primeStoredCredentials({ read: async () => null });
      markStoredCredentialsStale();
      assert.equal(isStoredCredentialsStale(), false);
      await primeStoredCredentials({ read: async () => OLD, now: () => Date.now() + 10 * STORED_REREAD_INTERVAL_MS });
      markStoredCredentialsStale();
      assert.equal(isStoredCredentialsStale(), true);
      setStoredCredentials(NEW);
      assert.equal(isStoredCredentialsStale(), false);
      markStoredCredentialsStale();
      resetStoredCredentialsForTest();
      assert.equal(isStoredCredentialsStale(), false);
    });
  });

  it('hands configDir and deps to the reader', async () => {
    const read = counting(async () => null);
    const deps = { platform: 'darwin' };
    await primeStoredCredentials({ configDir: '/some/dir', deps, read });
    assert.deepEqual(read.calls[0], { configDir: '/some/dir', deps });
  });

  it('an object -> state loaded, and the slot holds a copy', async () => {
    await primeStoredCredentials({ read: async () => FAKE });
    assert.equal(getStoredCredentialsStatus().state, 'loaded');
    const out = getStoredCredentials();
    out.password = 'tampered';
    assert.equal(getStoredCredentials().password, 'not-a-real-password');
  });

  it('null -> state empty', async () => {
    await primeStoredCredentials({ read: async () => null });
    assert.equal(getStoredCredentials(), null);
    assert.equal(getStoredCredentialsStatus().state, 'empty');
  });

  it('SECURE_STORE_UNAVAILABLE -> unavailable, with the reason', async () => {
    await primeStoredCredentials({ read: async () => { throw coded('SECURE_STORE_UNAVAILABLE', 'secret-tool is not installed\nsecond line'); } });
    assert.deepEqual(getStoredCredentialsStatus(), { state: 'unavailable', backend: getStoredCredentialsStatus().backend, reason: 'secret-tool is not installed' });
    assert.equal(getStoredCredentials(), null);
  });

  it('SECURE_STORE_UNREADABLE -> unreadable', async () => {
    await primeStoredCredentials({ read: async () => { throw coded('SECURE_STORE_UNREADABLE', 'the stored credentials cannot be decrypted'); } });
    const status = getStoredCredentialsStatus();
    assert.equal(status.state, 'unreadable');
    assert.equal(status.reason, 'the stored credentials cannot be decrypted');
  });

  it('SECURE_STORE_FAILED and any other error -> failed', async () => {
    await primeStoredCredentials({ read: async () => { throw coded('SECURE_STORE_FAILED', 'powershell exited 1'); } });
    assert.equal(getStoredCredentialsStatus().state, 'failed');
    resetStoredCredentialsForTest();
    await primeStoredCredentials({ read: async () => { throw new TypeError('boom'); } });
    assert.equal(getStoredCredentialsStatus().state, 'failed');
    resetStoredCredentialsForTest();
    await primeStoredCredentials({ read: async () => { throw 'a string, not an Error'; } });
    assert.equal(getStoredCredentialsStatus().state, 'failed');
  });

  it('never throws, and a failed read is not retried by the next caller', async () => {
    const read = counting(async () => { throw coded('SECURE_STORE_FAILED', 'nope'); });
    await primeStoredCredentials({ read });
    await primeStoredCredentials({ read });
    assert.equal(read.calls.length, 1);
  });

  it('uses the real reader through injected deps: nothing stored -> empty, backend from the platform', async () => {
    const runs = [];
    const deps = {
      platform: 'darwin',
      exists: () => true,
      run: async (a) => { runs.push(a); return { code: 44, stdout: '', stderr: '' }; },
    };
    await primeStoredCredentials({ configDir: '/tmp/never-used', deps });
    assert.equal(runs.length, 1);
    assert.deepEqual(getStoredCredentialsStatus(), { state: 'empty', backend: 'keychain', reason: null });
  });

  it('getStoredCredentialsStatus never contains a credential value, in any state', async () => {
    const needles = Object.values(FAKE).filter((v) => v !== 'direct-login');
    const states = [
      () => primeStoredCredentials({ read: async () => FAKE }),
      () => primeStoredCredentials({ read: async () => null }),
      () => primeStoredCredentials({ read: async () => { throw coded('SECURE_STORE_UNAVAILABLE', 'no store here'); } }),
      () => primeStoredCredentials({ read: async () => { throw coded('SECURE_STORE_UNREADABLE', 'cannot decrypt'); } }),
      () => primeStoredCredentials({ read: async () => { throw coded('SECURE_STORE_FAILED', 'failed'); } }),
    ];
    for (const prime of states) {
      resetStoredCredentialsForTest();
      await prime();
      const text = JSON.stringify(getStoredCredentialsStatus());
      for (const needle of needles) assert.ok(!text.includes(needle), `status leaked a value in state ${getStoredCredentialsStatus().state}`);
      assert.deepEqual(Object.keys(getStoredCredentialsStatus()).sort(), ['backend', 'reason', 'state']);
    }
  });

  it('setStoredCredentials(creds) loads the slot without any read, and later priming does not read', async () => {
    const read = counting(async () => null);
    setStoredCredentials(FAKE, { backend: 'dpapi' });
    assert.deepEqual(getStoredCredentials(), FAKE);
    assert.deepEqual(getStoredCredentialsStatus(), { state: 'loaded', backend: 'dpapi', reason: null });
    await primeStoredCredentials({ read });
    assert.equal(read.calls.length, 0);
    assert.deepEqual(getStoredCredentials(), FAKE);
  });

  it('setStoredCredentials(null) clears the slot and moves the state to empty', async () => {
    await primeStoredCredentials({ read: async () => FAKE });
    setStoredCredentials(null);
    assert.equal(getStoredCredentials(), null);
    assert.equal(getStoredCredentialsStatus().state, 'empty');
  });

  it('a set while a read is in flight wins over the read result', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const pending = primeStoredCredentials({ read: async () => { await gate; return FAKE; } });
    setStoredCredentials(null);
    release();
    await pending;
    assert.equal(getStoredCredentials(), null);
    assert.equal(getStoredCredentialsStatus().state, 'empty');
  });

  it('clearInjectedCredentials leaves the stored slot alone, and the two slots are independent', async () => {
    await primeStoredCredentials({ read: async () => FAKE });
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    clearInjectedCredentials();
    assert.equal(getInjectedCredentials(), null);
    assert.deepEqual(getStoredCredentials(), FAKE);
    assert.equal(getStoredCredentialsStatus().state, 'loaded');
  });
});

/**
 * A process that found nothing must be able to notice credentials saved later
 * (for example `credentials set` in another terminal) without a restart, but at
 * most once every STORED_REREAD_INTERVAL_MS. The clock is injected.
 */
describe('cred-store: re-reading the secure store', () => {
  const FAKE = { authMode: 'direct-login', email: 'user@example.test', password: 'not-a-real-password' };
  const coded = (code, message) => Object.assign(new Error(message), { code });
  let t;
  const now = () => t;
  let reads;
  let answer;
  const read = async () => { reads += 1; const a = answer; if (a instanceof Error) throw a; return a; };

  beforeEach(() => {
    t = 1_000_000;
    reads = 0;
    answer = null;
    resetStoredCredentialsForTest({ read, now });
  });
  afterEach(() => { resetStoredCredentialsForTest(); clearInjectedCredentials(); });

  it('the interval is a named constant of 30 seconds', () => {
    assert.equal(STORED_REREAD_INTERVAL_MS, 30_000);
  });

  it('empty: a second call inside 30 s does not read; after 30 s it reads once and picks up newly stored credentials', async () => {
    await primeStoredCredentials();
    assert.equal(reads, 1);
    assert.equal(getStoredCredentialsStatus().state, 'empty');

    answer = FAKE; // saved meanwhile from another terminal
    t += STORED_REREAD_INTERVAL_MS - 1;
    await primeStoredCredentials();
    assert.equal(reads, 1, 'read again inside the interval');
    assert.equal(getStoredCredentials(), null);

    t += 1;
    await primeStoredCredentials();
    assert.equal(reads, 2);
    assert.deepEqual(getStoredCredentials(), FAKE);
    assert.equal(getStoredCredentialsStatus().state, 'loaded');
  });

  it('after a re-read that found nothing again, the next read waits another full interval', async () => {
    await primeStoredCredentials();
    t += STORED_REREAD_INTERVAL_MS;
    await primeStoredCredentials();
    assert.equal(reads, 2);
    t += STORED_REREAD_INTERVAL_MS - 1;
    await primeStoredCredentials();
    assert.equal(reads, 2);
    t += 1;
    await primeStoredCredentials();
    assert.equal(reads, 3);
  });

  it('unavailable and failed are retried after the interval, not before', async () => {
    for (const code of ['SECURE_STORE_UNAVAILABLE', 'SECURE_STORE_FAILED']) {
      resetStoredCredentialsForTest({ read, now });
      reads = 0;
      answer = coded(code, 'no luck');
      await primeStoredCredentials();
      t += STORED_REREAD_INTERVAL_MS - 1;
      await primeStoredCredentials();
      assert.equal(reads, 1, code);
      answer = FAKE;
      t += 1;
      await primeStoredCredentials();
      assert.equal(reads, 2, code);
      assert.equal(getStoredCredentialsStatus().state, 'loaded');
    }
  });

  it('unreadable is never retried automatically', async () => {
    answer = coded('SECURE_STORE_UNREADABLE', 'cannot decrypt');
    await primeStoredCredentials();
    t += 10 * STORED_REREAD_INTERVAL_MS;
    answer = FAKE;
    await primeStoredCredentials();
    assert.equal(reads, 1);
    assert.equal(getStoredCredentialsStatus().state, 'unreadable');
  });

  it('loaded is never re-read', async () => {
    answer = FAKE;
    await primeStoredCredentials();
    t += 10 * STORED_REREAD_INTERVAL_MS;
    answer = null;
    await primeStoredCredentials();
    assert.equal(reads, 1);
    assert.deepEqual(getStoredCredentials(), FAKE);
  });

  it('concurrent callers still share ONE read, also across the interval boundary', async () => {
    await primeStoredCredentials();
    t += STORED_REREAD_INTERVAL_MS;
    answer = FAKE;
    await Promise.all([primeStoredCredentials(), primeStoredCredentials(), primeStoredCredentials()]);
    assert.equal(reads, 2);
    assert.equal(getStoredCredentialsStatus().state, 'loaded');
  });

  it('a re-read keeps the old state while it runs (no flicker to not-read)', async () => {
    await primeStoredCredentials();
    t += STORED_REREAD_INTERVAL_MS;
    let release;
    const gate = new Promise((r) => { release = r; });
    const pending = primeStoredCredentials({ read: async () => { await gate; return FAKE; } });
    assert.equal(getStoredCredentialsStatus().state, 'empty');
    release();
    await pending;
    assert.equal(getStoredCredentialsStatus().state, 'loaded');
  });

  it('setStoredCredentials(null) counts as a settled read: no re-read inside the interval', async () => {
    setStoredCredentials(null);
    await primeStoredCredentials();
    assert.equal(reads, 0);
  });
});

describe('isUsableCredentialSet', () => {
  const direct = { email: 'user@example.invalid', password: 'fake-password' };
  const byo = { cookie: 'brw=fake' };

  it('direct-login needs a non-blank email AND password; byo needs a non-blank cookie', () => {
    assert.equal(isUsableCredentialSet(direct, 'direct-login'), true);
    assert.equal(isUsableCredentialSet(byo, 'byo'), true);
    assert.equal(isUsableCredentialSet(byo, 'direct-login'), false);
    assert.equal(isUsableCredentialSet(direct, 'byo'), false);
    assert.equal(isUsableCredentialSet({ ...direct, password: '  ' }, 'direct-login'), false);
    assert.equal(isUsableCredentialSet({ email: direct.email }, 'direct-login'), false);
    assert.equal(isUsableCredentialSet({ cookie: '' }, 'byo'), false);
  });

  it('without a mode either shape counts (what the health endpoint reports as credentialsInjected)', () => {
    assert.equal(isUsableCredentialSet(direct), true);
    assert.equal(isUsableCredentialSet(byo), true);
    assert.equal(isUsableCredentialSet({ csrf: 'only-a-csrf' }), false);
  });

  it('is false for anything that is not an object', () => {
    for (const v of [null, undefined, '', 'cookie', 5, []]) assert.equal(isUsableCredentialSet(v), false);
  });
});
