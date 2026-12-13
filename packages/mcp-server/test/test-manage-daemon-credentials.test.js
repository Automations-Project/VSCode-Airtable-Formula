// manage_daemon and "where do the credentials come from, and what survives":
//   - status: session.credentials (source, memoryOnly, note), computed from facts that cost no
//     OS tool, never carrying a value, a path or an account id;
//   - doctor: the memory label and, when memory is the only source, the sentence that says so;
//   - stop (holder): a warning only when this daemon holds the only copy;
//   - restart: the holder's note says the credentials are handed over; another process's
//     restart warns when the previous daemon held credentials in memory and the new one has none.
//
// Everything is injected through `deps`: no daemon, no secret store, no network.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { manageDaemon } from '../src/daemon/manage.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

const CONFIG_DIR = process.platform === 'win32' ? 'C:\\Users\\someone\\.airtable-user-mcp' : '/home/someone/.airtable-user-mcp';
const BEARER = 'BEARER-TOKEN-MUST-NEVER-APPEAR';
const SECRETS = ['leak-me@example.test', 'LEAK-PASSWORD-123', 'LEAK-TOTP-SECRET', 'LEAK-COOKIE-VALUE', 'LEAK-CSRF', BEARER];

const DIRECT = { email: 'leak-me@example.test', password: 'LEAK-PASSWORD-123', totpSecret: 'LEAK-TOTP-SECRET' };
const BYO = { cookie: 'LEAK-COOKIE-VALUE', csrf: 'LEAK-CSRF' };

const enoent = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
const plainFile = (name, content) => (p) => (String(p).endsWith(name) ? JSON.stringify(content) : enoent());
const store = (state, extra = {}) => ({ state, backend: 'secret-service', reason: null, ...extra });

const noDaemon = () => ({ running: false, healthy: false, stale: false, healed: false, record: null, health: null });
const daemon = (pid, health = {}) => ({
  running: true, healthy: true, stale: false, healed: false,
  record: { pid, uuid: 'u-daemon', port: 8723, version: '2.7.1', bearerToken: BEARER, startedAt: new Date(Date.now() - 90_000).toISOString(), tunnelUrl: null },
  health: { ok: true, uuid: 'u-daemon', authMode: 'direct-login', httpClient: 'fetch', ...health },
});
const asHolder = (health) => daemon(process.pid, health);

/** Deps for status/stop/restart/doctor. Defaults: direct-login, no source holds anything, store never read. */
function makeDeps(over = {}) {
  const calls = { prime: 0, status: 0, readFile: 0 };
  const deps = {
    configDir: CONFIG_DIR,
    version: '2.7.1',
    env: { AIRTABLE_AUTH_MODE: 'direct-login' },
    auth: { isSessionDead: () => false, getLastTrip: () => null, getBusyState: () => ({ busy: false }), getBreakerRetryAt: () => null, getLoginGuardState: () => null },
    getDaemonStatus: async () => asHolder(),
    runtime: { uuid: 'u-daemon' },
    resolveEntry: () => '/ext/index.mjs',
    readStopSentinel: () => null,
    getInjectedCredentials: () => null,
    getStoredCredentials: () => null,
    getStoredCredentialsStatus: () => store('not-read'),
    primeStoredCredentials: async () => { calls.prime++; return store('not-read'); },
    readFile: (p) => { calls.readFile++; return enoent(p); },
    readLoginBudgetState: async () => ({ recentFailures: 0, exhaustedUntil: null, notBefore: null }),
    fileExists: () => true,
    stageExit: () => ({ staged: true }),
    ...over,
  };
  return { deps, calls };
}

const status = async (over = {}, params = {}) => {
  const { deps, calls } = makeDeps(over);
  const out = await manageDaemon({ action: 'status', ...params }, deps);
  return { out, calls, creds: out.session.credentials };
};

describe('status: session.credentials', () => {
  it('is null in browser mode', async () => {
    const { creds } = await status({ env: {} });
    assert.equal(creds, null);
    assert.equal((await status({ env: { AIRTABLE_AUTH_MODE: 'browser' } })).creds, null);
  });

  it('memory only: the slot holds them, nothing else does, and the store is known to be empty', async () => {
    const { creds } = await status({ getInjectedCredentials: () => DIRECT, getStoredCredentialsStatus: () => store('unavailable', { reason: 'secret-tool is not installed' }) });
    assert.equal(creds.source, 'memory');
    assert.equal(creds.memoryOnly, true);
    // The slot was read (and found nothing usable): no parenthetical about an unread store.
    assert.equal(creds.note, "Held in this daemon's memory; no other source is known to hold them. A restart through manage_daemon carries them over; a stop, a crash or a reboot loses them unless they are also saved.");
  });

  it('memory with the secret-store slot never read: the note says so, and memoryOnly still means "no other source is KNOWN"', async () => {
    const { creds } = await status({ getInjectedCredentials: () => DIRECT, getStoredCredentialsStatus: () => store('not-read') });
    assert.equal(creds.source, 'memory');
    assert.equal(creds.memoryOnly, true);
    assert.equal(creds.note, "Held in this daemon's memory; no other source is known to hold them (the secret store was not read). A restart through manage_daemon carries them over; a stop, a crash or a reboot loses them unless they are also saved.");
  });

  it('memory is first, and not "only" when another source also holds them', async () => {
    for (const over of [
      { env: { AIRTABLE_AUTH_MODE: 'direct-login', AIRTABLE_EMAIL: DIRECT.email, AIRTABLE_PASSWORD: DIRECT.password } },
      { getStoredCredentialsStatus: () => store('loaded'), getStoredCredentials: () => DIRECT },
      { readFile: plainFile('login.json', DIRECT) },
    ]) {
      const { creds } = await status({ getInjectedCredentials: () => DIRECT, ...over });
      assert.equal(creds.source, 'memory');
      assert.equal(creds.memoryOnly, false);
      assert.equal(creds.note, null);
    }
  });

  it('environment, then secret-store, then plaintext-file, in the order the loaders use', async () => {
    const env = { AIRTABLE_AUTH_MODE: 'direct-login', AIRTABLE_EMAIL: DIRECT.email, AIRTABLE_PASSWORD: DIRECT.password };
    const loaded = { getStoredCredentialsStatus: () => store('loaded'), getStoredCredentials: () => DIRECT };
    const plain = { readFile: plainFile('login.json', DIRECT) };
    assert.equal((await status({ env, ...loaded, ...plain })).creds.source, 'environment');
    assert.equal((await status({ ...loaded, ...plain })).creds.source, 'secret-store');
    assert.equal((await status({ ...plain, getStoredCredentialsStatus: () => store('empty') })).creds.source, 'plaintext-file');
    for (const src of ['environment', 'secret-store', 'plaintext-file']) {
      const over = src === 'environment' ? { env } : src === 'secret-store' ? loaded : { ...plain, getStoredCredentialsStatus: () => store('empty') };
      const { creds } = await status(over);
      assert.equal(creds.memoryOnly, false);
      assert.equal(creds.note, null);
    }
  });

  it('byo: needs a cookie; a direct-login slot does not count', async () => {
    const env = { AIRTABLE_AUTH_MODE: 'byo' };
    assert.equal((await status({ env, getInjectedCredentials: () => BYO })).creds.source, 'memory');
    const wrong = await status({ env, getInjectedCredentials: () => DIRECT, getStoredCredentialsStatus: () => store('empty') });
    assert.equal(wrong.creds.source, 'none');
    assert.match(wrong.creds.note, /BYO_CREDENTIALS_MISSING/);
    assert.equal((await status({ env: { ...env, AIRTABLE_COOKIE: BYO.cookie } })).creds.source, 'environment');
    assert.equal((await status({ env, readFile: plainFile('credentials.json', BYO), getStoredCredentialsStatus: () => store('empty') })).creds.source, 'plaintext-file');
  });

  it("'unknown' when nothing cheaper holds them and the store was never read", async () => {
    const { creds } = await status({ getStoredCredentialsStatus: () => store('not-read') });
    assert.equal(creds.source, 'unknown');
    assert.equal(creds.memoryOnly, false);
    assert.equal(creds.note, 'Not known until the first login or action="doctor".');
  });

  it("'none' when nothing holds them and the store slot is in any other non-loaded state", async () => {
    for (const state of ['empty', 'unavailable', 'unreadable', 'failed']) {
      const { creds } = await status({ getStoredCredentialsStatus: () => store(state) });
      assert.equal(creds.source, 'none', state);
      assert.equal(creds.memoryOnly, false);
      assert.match(creds.note, /^No credentials are available to this process: the next tool call will fail with DIRECT_LOGIN_CREDENTIALS_MISSING\. Call manage_daemon with action="doctor"\.$/);
    }
    // loaded, but not what the mode needs: also none
    const { creds } = await status({ getStoredCredentialsStatus: () => store('loaded'), getStoredCredentials: () => BYO });
    assert.equal(creds.source, 'none');
  });

  it('calls no secret-store priming, and reads at most the plaintext file', async () => {
    const { calls } = await status({ getInjectedCredentials: () => DIRECT });
    assert.equal(calls.prime, 0, 'status must never start an OS tool');
    const again = await status({});
    assert.equal(again.calls.prime, 0);
  });

  it('carries no value, no path, no account id and no bearer token', async () => {
    const { out } = await status({
      getInjectedCredentials: () => ({ ...DIRECT, ...BYO }),
      env: { AIRTABLE_AUTH_MODE: 'direct-login', AIRTABLE_EMAIL: DIRECT.email, AIRTABLE_PASSWORD: DIRECT.password, AIRTABLE_TOTP_SECRET: DIRECT.totpSecret },
      getStoredCredentials: () => DIRECT,
      getStoredCredentialsStatus: () => store('loaded'),
      readFile: plainFile('login.json', DIRECT),
    });
    const text = JSON.stringify(out.session.credentials);
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}`);
    assert.ok(!text.includes(CONFIG_DIR) && !/login\.json|credentials\.json/.test(text), 'no path');
    assert.deepEqual(Object.keys(out.session.credentials).sort(), ['memoryOnly', 'note', 'source']);
  });

  it('a tunnel caller still gets it, redacted like the rest, with nothing host-identifying in it', async () => {
    const { out } = await status({ origin: 'tunnel', getInjectedCredentials: () => DIRECT, getStoredCredentialsStatus: () => store('empty') });
    assert.equal(out.session.credentials.source, 'memory');
    assert.equal(out.session.credentials.memoryOnly, true);
    assert.ok(!JSON.stringify(out.session.credentials).includes(CONFIG_DIR));
    assert.equal(out.configDir, null);
  });

  it('a process that is NOT the daemon, next to a healthy one, does not claim "none": the daemon\'s sources are not visible from here', async () => {
    const { creds } = await status({ getDaemonStatus: async () => daemon(4242), runtime: null, getStoredCredentialsStatus: () => store('empty') });
    assert.equal(creds.source, 'unknown');
    assert.equal(creds.memoryOnly, false);
    assert.match(creds.note, /another process/);
  });
});

describe('doctor: the memory source', () => {
  const doctor = async (over = {}) => {
    const { deps } = makeDeps(over);
    const out = await manageDaemon({ action: 'doctor' }, deps);
    return out.checks.find((c) => c.id === 'credentials');
  };
  const LABEL = 'this daemon\'s memory (delivered by the editor or by "credentials set")';
  const MEMORY_ONLY = 'They are held in memory only: a restart through manage_daemon carries them over; a stop, a crash or a reboot loses them, and whoever delivered them must deliver them again.';

  it('names the daemon\'s memory instead of "the editor (in memory)"', async () => {
    const check = await doctor({ getInjectedCredentials: () => DIRECT, getStoredCredentialsStatus: () => store('loaded'), getStoredCredentials: () => DIRECT });
    assert.ok(check.detail.includes(`will come from ${LABEL}`), check.detail);
    assert.ok(!check.detail.includes('the editor (in memory)'));
  });

  it('memory is the only source: the sentence is appended, the status stays pass, and there is no fix', async () => {
    const check = await doctor({ getInjectedCredentials: () => DIRECT, primeStoredCredentials: async () => store('unavailable'), getStoredCredentialsStatus: () => store('unavailable', { reason: 'no secret-tool' }) });
    assert.equal(check.status, 'pass');
    assert.ok(check.detail.endsWith(MEMORY_ONLY), check.detail);
    assert.equal(check.fix, undefined);
  });

  it('memory plus another usable source: no sentence', async () => {
    const check = await doctor({
      getInjectedCredentials: () => DIRECT,
      env: { AIRTABLE_AUTH_MODE: 'direct-login', AIRTABLE_EMAIL: DIRECT.email, AIRTABLE_PASSWORD: DIRECT.password },
    });
    assert.ok(!check.detail.includes('held in memory only'));
  });

  it('another winner: no sentence', async () => {
    const check = await doctor({ getStoredCredentialsStatus: () => store('loaded'), getStoredCredentials: () => DIRECT });
    assert.ok(!check.detail.includes('held in memory only'));
  });

  it('the Checked line names the daemon\'s memory too', async () => {
    const check = await doctor({ getInjectedCredentials: () => DIRECT });
    assert.ok(check.detail.includes("this daemon's memory"), check.detail);
    assert.ok(/delivered/.test(check.detail));
  });
});

describe('stop (this process is the daemon): the memory-only warning', () => {
  const stop = async (over) => {
    const { deps } = makeDeps(over);
    return manageDaemon({ action: 'stop' }, deps);
  };

  it('memory only: a warning says this daemon holds the only copy and the next one will have none', async () => {
    const out = await stop({ getInjectedCredentials: () => DIRECT, getStoredCredentialsStatus: () => store('unavailable') });
    assert.equal(out.stopping, true);
    assert.equal(typeof out.warning, 'string');
    assert.doesNotMatch(out.warning, /only copy/, 'it must not claim more than is known');
    assert.match(out.warning, /holds the credentials in memory and no other source is known to hold them\./, 'the store slot was read: no parenthetical');
    assert.match(out.warning, /next daemon has none/);
    assert.match(out.warning, /delivered again/);
    for (const secret of SECRETS) assert.ok(!out.warning.includes(secret));
  });

  it('the secret-store slot was never read: the warning says so', async () => {
    const out = await stop({ getInjectedCredentials: () => DIRECT, getStoredCredentialsStatus: () => store('not-read') });
    assert.match(out.warning, /no other source is known to hold them \(the secret store was not read\)\./);
  });

  it('no warning when another source holds them, when nothing is held, or in browser mode', async () => {
    for (const over of [
      { getInjectedCredentials: () => DIRECT, getStoredCredentialsStatus: () => store('loaded'), getStoredCredentials: () => DIRECT },
      { getInjectedCredentials: () => DIRECT, env: { AIRTABLE_AUTH_MODE: 'direct-login', AIRTABLE_EMAIL: DIRECT.email, AIRTABLE_PASSWORD: DIRECT.password } },
      {},
      { env: {}, getInjectedCredentials: () => DIRECT },
    ]) {
      const out = await stop(over);
      assert.equal(out.stopping, true);
      assert.ok(!('warning' in out), JSON.stringify(out));
    }
  });
});

describe('restart', () => {
  it('this process is the daemon and its slot is usable: the note says the credentials are handed to the replacement', async () => {
    const { deps } = makeDeps({ getInjectedCredentials: () => DIRECT });
    const out = await manageDaemon({ action: 'restart' }, deps);
    assert.equal(out.restarting, true);
    assert.match(out.note, /Poll manage_daemon status/, 'the existing sentence stays');
    assert.match(out.note, /Credentials held in this daemon's memory are handed to the replacement\./);
  });

  it('no sentence when the slot is empty or incomplete, or in browser mode', async () => {
    for (const over of [{}, { getInjectedCredentials: () => ({ email: DIRECT.email }) }, { env: {}, getInjectedCredentials: () => DIRECT }]) {
      const { deps } = makeDeps(over);
      const out = await manageDaemon({ action: 'restart' }, deps);
      assert.ok(!/handed to the replacement/.test(out.note), out.note);
    }
  });

  describe('another process holds the daemon (nothing can be handed over, so it warns)', () => {
    const run = async ({ before, after }) => {
      const { deps } = makeDeps({
        getDaemonStatus: async () => daemon(4242, before),
        runtime: null,
        spawnDaemon: async () => {},
        restartDaemon: async () => ({ stopped: true, connection: { pid: 5151, port: 9000, url: 'http://127.0.0.1:9000', version: '2.7.1', health: after } }),
      });
      return manageDaemon({ action: 'restart' }, deps);
    };

    it('credentialsInjected went from true to false: a warning that says what to do', async () => {
      const out = await run({ before: { credentialsInjected: true, credentialStore: store('not-read') }, after: { ok: true, credentialsInjected: false } });
      assert.equal(out.restarted, true);
      assert.equal(typeof out.warning, 'string');
      assert.match(out.warning, /previous daemon held credentials in memory/);
      assert.match(out.warning, /new daemon has none/);
      assert.match(out.warning, /credentials set/);
      assert.match(out.warning, /editor/);
    });

    it('no warning when it stayed true, was never true, the previous daemon had a stored copy, or the new health is unknown', async () => {
      for (const c of [
        { before: { credentialsInjected: true }, after: { credentialsInjected: true } },
        { before: { credentialsInjected: false }, after: { credentialsInjected: false } },
        { before: { credentialsInjected: true, credentialStore: store('loaded') }, after: { credentialsInjected: false } },
        { before: { credentialsInjected: true }, after: undefined },
      ]) {
        const out = await run(c);
        assert.ok(!('warning' in out), JSON.stringify(c));
      }
    });
  });
});
