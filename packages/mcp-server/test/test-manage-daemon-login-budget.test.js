// manage_daemon action="status": session.loginBudget, the persisted login state that every process
// on the config dir shares and that survives a restart (a challenge's wait lives here). Everything
// is injected through `deps`: no daemon, no secret store, no network, no real config dir.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { manageDaemon } from '../src/daemon/manage.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

const CONFIG_DIR = process.platform === 'win32' ? 'C:\\Users\\someone\\.airtable-user-mcp' : '/home/someone/.airtable-user-mcp';

const noDaemon = () => ({ running: false, healthy: false, stale: false, healed: false, record: null, health: null });

const CHALLENGED = {
  recentFailures: 0,
  exhaustedUntil: null,
  notBefore: '2026-12-13T10:15:00.000Z',
  notBeforeKind: 'challenged',
};

function statusDeps(over = {}) {
  const calls = { budget: [], prime: 0 };
  const deps = {
    configDir: CONFIG_DIR,
    version: '2.7.4',
    env: { AIRTABLE_AUTH_MODE: 'direct-login' },
    auth: { isSessionDead: () => false, getLastTrip: () => null, getBusyState: () => ({ busy: false }), getBreakerRetryAt: () => null, getLoginGuardState: () => null },
    getDaemonStatus: async () => noDaemon(),
    readStopSentinel: () => null,
    getInjectedCredentials: () => null,
    getStoredCredentials: () => null,
    getStoredCredentialsStatus: () => ({ state: 'not-read', backend: 'secret-service', reason: null }),
    primeStoredCredentials: async () => { calls.prime++; return { state: 'not-read' }; },
    readFile: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    readLoginBudgetState: async (o) => { calls.budget.push(o); return CHALLENGED; },
    ...over,
  };
  return { deps, calls };
}

const status = async (over = {}) => {
  const { deps, calls } = statusDeps(over);
  const out = await manageDaemon({ action: 'status' }, deps);
  return { out, calls };
};

describe('status: session.loginBudget', () => {
  it('direct-login: the persisted state as read for this config dir, even though session.login (this process) is empty', async () => {
    const { out, calls } = await status();
    assert.deepEqual(out.session.loginBudget, CHALLENGED);
    assert.equal(calls.budget.length, 1);
    assert.equal(calls.budget[0].configDir, CONFIG_DIR);
    assert.equal(typeof calls.budget[0].now, 'number');
    assert.equal(out.session.login, null, 'session.login stays this process\'s memory (here: no auth state)');
  });

  it('is null in browser and byo mode, and the reader is not called', async () => {
    for (const env of [{}, { AIRTABLE_AUTH_MODE: 'browser' }, { AIRTABLE_AUTH_MODE: 'byo' }]) {
      const { out, calls } = await status({ env });
      assert.equal(out.session.loginBudget, null, JSON.stringify(env));
      assert.equal(calls.budget.length, 0);
    }
  });

  it('is null (and status still answers) when the reader is missing or throws', async () => {
    const missing = await status({ readLoginBudgetState: undefined });
    assert.equal(missing.out.session.loginBudget, null);
    assert.equal(missing.out.ok, true);
    const broken = await status({ readLoginBudgetState: async () => { throw new Error('not available in this build'); } });
    assert.equal(broken.out.session.loginBudget, null);
    assert.equal(broken.out.ok, true);
  });

  it('starts no OS tool: the secret-store slot is never primed by status', async () => {
    const { calls } = await status();
    assert.equal(calls.prime, 0);
  });

  it('holds only times and one word: it survives the tunnel redaction and carries no path, id or secret', async () => {
    const { out } = await status({ origin: 'tunnel' });
    assert.deepEqual(out.session.loginBudget, CHALLENGED);
    assert.deepEqual(Object.keys(out.session.loginBudget).sort(), ['exhaustedUntil', 'notBefore', 'notBeforeKind', 'recentFailures']);
    assert.equal(out.configDir, null, 'the tunnel redaction still blanks the config dir');
  });
});
