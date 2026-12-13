// Unit tests for the hand-over of in-memory credentials to the replacement daemon of a
// `manage_daemon restart` (src/daemon/credential-handoff.js). Every side effect is a fake:
// no daemon, no network, no real clock, nothing on disk.
//
// Rules this file enforces for every case: the log line (there is exactly one per attempt
// that got as far as an outcome) never contains the password, the cookie, the TOTP secret,
// the e-mail or the bearer token, and a credential value goes only into the body of ONE POST
// to the replacement's loopback port.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handOverCredentials, takeHandOverSnapshot } from '../src/daemon/credential-handoff.js';
import { impossiblePid } from './own-pid.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

const PASSWORD = 'pw-SECRET-1f9c';
const EMAIL = 'someone@example.invalid';
const TOTP = 'TOTPSECRET-7d2e';
const COOKIE = 'brw=COOKIE-SECRET-33aa; __Host-airtable-session=zzz';
const CSRF = 'CSRF-SECRET-81bc';
const BEARER = 'BEARER-TOKEN-5e5e5e';
const SECRETS = [PASSWORD, EMAIL, TOTP, COOKIE, CSRF, BEARER];

const OWN_PID = impossiblePid(0);
const NEW_PID = impossiblePid(1);

const directSlot = { authMode: 'direct-login', email: EMAIL, password: PASSWORD, totpSecret: TOTP };
const byoSlot = { authMode: 'byo', cookie: COOKIE, csrf: CSRF };

const record = (over = {}) => ({
  pid: NEW_PID, uuid: 'new-uuid', port: 43211, bearerToken: BEARER, version: '9.9.9', ...over,
});
// getDaemonStatus returns the health body it probed as `health`; the hand-over reads
// credentialsInjected from it (no separate GET /daemon/health).
const healthyStatus = (over = {}, health = { ok: true, uuid: 'new-uuid', credentialsInjected: false }) => ({
  running: true, healthy: true, record: record(over), health,
});

/** A fake clock whose sleep() advances it, so a 20 s wait takes no real time. */
function fakeClock() {
  let t = 1_000_000;
  const sleeps = [];
  return {
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    sleeps,
    get elapsed() { return t - 1_000_000; },
  };
}

function harness({ status, health = { ok: true, uuid: 'new-uuid', credentialsInjected: false }, post = { status: 200 } } = {}) {
  const clock = fakeClock();
  const logs = [];
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const method = init.method ?? 'GET';
    const answer = post;
    if (typeof answer === 'function') return answer();
    if (answer instanceof Error) throw answer;
    return {
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      json: async () => answer.body ?? {},
      text: async () => JSON.stringify(answer.body ?? {}),
    };
  };
  const deps = { getStatus: status ?? (async () => healthyStatus({}, health)), fetch: fetchFn, sleep: clock.sleep, now: clock.now, log: (l) => logs.push(l) };
  return { deps, logs, calls, clock };
}

const posts = (h) => h.calls.filter((c) => (c.init.method ?? 'GET') === 'POST');
const noSecretIn = (text, where) => {
  for (const secret of SECRETS) assert.ok(!String(text).includes(secret), `${where} must not contain a credential or the bearer token (found ${secret.slice(0, 6)}...)`);
};

describe('takeHandOverSnapshot', () => {
  it('direct-login: needs a non-blank email and password; carries email, password and the TOTP secret', () => {
    const snap = takeHandOverSnapshot(directSlot, {});
    assert.deepEqual(snap.body, { authMode: 'direct-login', email: EMAIL, password: PASSWORD, totpSecret: TOTP });
  });

  it('byo: needs a non-blank cookie; carries cookie and csrf', () => {
    const snap = takeHandOverSnapshot(byoSlot, {});
    assert.deepEqual(snap.body, { authMode: 'byo', cookie: COOKIE, csrf: CSRF });
  });

  it('drops optional fields that are absent or blank and fields the mode does not use', () => {
    const snap = takeHandOverSnapshot({ authMode: 'direct-login', email: EMAIL, password: PASSWORD, totpSecret: '  ', cookie: COOKIE }, {});
    assert.deepEqual(Object.keys(snap.body).sort(), ['authMode', 'email', 'password']);
  });

  it('is null for a missing, empty or incomplete slot', () => {
    for (const slot of [null, undefined, {}, { authMode: 'direct-login', email: EMAIL },
      { authMode: 'direct-login', email: ' ', password: PASSWORD }, { authMode: 'byo', cookie: '  ' },
      { authMode: 'direct-login', cookie: COOKIE }, { authMode: 'byo', email: EMAIL, password: PASSWORD }]) {
      assert.equal(takeHandOverSnapshot(slot, { AIRTABLE_AUTH_MODE: 'direct-login' }), null, JSON.stringify(slot));
    }
  });

  it('takes the mode from the slot, else from the daemon environment, and sends only byo or direct-login', () => {
    const noMode = { email: EMAIL, password: PASSWORD };
    assert.equal(takeHandOverSnapshot(noMode, { AIRTABLE_AUTH_MODE: 'direct-login' }).body.authMode, 'direct-login');
    assert.equal(takeHandOverSnapshot({ cookie: COOKIE }, { AIRTABLE_AUTH_MODE: 'BYO' }).body.authMode, 'byo');
    assert.equal(takeHandOverSnapshot(noMode, { AIRTABLE_AUTH_MODE: 'browser' }), null);
    assert.equal(takeHandOverSnapshot(noMode, {}), null);
    assert.equal(takeHandOverSnapshot({ ...noMode, authMode: 'browser' }, { AIRTABLE_AUTH_MODE: 'direct-login' }).body.authMode, 'direct-login');
  });

  it('copies: changing the slot afterwards does not change the snapshot', () => {
    const slot = { ...directSlot };
    const snap = takeHandOverSnapshot(slot, {});
    slot.password = 'changed';
    assert.equal(snap.body.password, PASSWORD);
  });
});

describe('handOverCredentials: success', () => {
  it('POSTs the credentials once, to the replacement\'s loopback port with its bearer (its health came from the status poll: no GET)', async () => {
    const h = harness();
    const snap = takeHandOverSnapshot(directSlot, {});
    const result = await handOverCredentials({ snapshot: snap, configDir: '/c', ownPid: OWN_PID, ownUuid: 'old-uuid', deps: h.deps });
    assert.equal(result.outcome, 'handed-over');

    assert.equal(h.calls.length, 1, 'one request: the POST');
    assert.equal(h.calls[0].url, 'http://127.0.0.1:43211/daemon/auth-credentials');
    assert.equal(h.calls[0].init.method, 'POST');
    assert.equal(h.calls[0].init.headers.Authorization, `Bearer ${BEARER}`);
    assert.equal(h.calls[0].init.headers['Content-Type'], 'application/json');
    // A redirect would make fetch send the body (the password) to another origin: refuse it.
    assert.equal(h.calls[0].init.redirect, 'error');

    const body = JSON.parse(h.calls[0].init.body);
    assert.deepEqual(body, { authMode: 'direct-login', email: EMAIL, password: PASSWORD, totpSecret: TOTP });
    for (const forbidden of ['persist', 'userInitiated', 'clear']) {
      assert.ok(!(forbidden in body), `the body must not carry "${forbidden}"`);
    }
  });

  it('byo: the body carries authMode, cookie and csrf only', async () => {
    const h = harness();
    await handOverCredentials({ snapshot: takeHandOverSnapshot(byoSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
    assert.deepEqual(JSON.parse(posts(h)[0].init.body), { authMode: 'byo', cookie: COOKIE, csrf: CSRF });
  });

  it('logs ONE line prefixed [airtable-mcp] that names the replacement pid and holds no secret', async () => {
    const h = harness();
    await handOverCredentials({ snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0], /^\[airtable-mcp\] /);
    assert.ok(h.logs[0].includes(String(NEW_PID)), h.logs[0]);
    assert.match(h.logs[0], /hand/i);
    noSecretIn(h.logs[0], 'the log line');
  });

  it('waits for a replacement that is not there yet: another pid and another uuid, running and healthy', async () => {
    const h = harness();
    const sequence = [
      { running: false, healthy: false, record: null },                            // lock released, replacement not started
      { running: true, healthy: false, record: null },                             // lock being written
      { running: true, healthy: true, record: record({ pid: OWN_PID, uuid: 'old-uuid' }) }, // this daemon, still closing
      { running: true, healthy: true, record: record({ uuid: 'old-uuid' }) },      // same uuid: not a replacement
      { running: true, healthy: false, record: record() },                         // starting
      healthyStatus(),
    ];
    let i = 0;
    h.deps.getStatus = async () => sequence[Math.min(i++, sequence.length - 1)];
    const result = await handOverCredentials({ snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old-uuid', deps: h.deps });
    assert.equal(result.outcome, 'handed-over');
    assert.equal(i, sequence.length);
    assert.deepEqual(h.clock.sleeps, Array(sequence.length - 1).fill(250), 'polls every 250 ms');
    assert.equal(posts(h).length, 1);
  });

  it('a status reader that throws counts as "not ready yet", not as a failure', async () => {
    const h = harness();
    let n = 0;
    h.deps.getStatus = async () => { if (n++ < 2) throw new Error('lock unreadable'); return healthyStatus(); };
    const result = await handOverCredentials({ snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
    assert.equal(result.outcome, 'handed-over');
  });
});

describe('handOverCredentials: nothing to do or nothing to send to', () => {
  it('the replacement already holds credentials (the editor delivered): no POST, one line, theirs win', async () => {
    const h = harness({ health: { ok: true, uuid: 'new-uuid', credentialsInjected: true } });
    const result = await handOverCredentials({ snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
    assert.equal(result.outcome, 'already-had');
    assert.equal(h.calls.length, 0, 'no request at all');
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0], /^\[airtable-mcp\] /);
    assert.match(h.logs[0], /already/i);
    assert.ok(h.logs[0].includes(String(NEW_PID)));
    noSecretIn(h.logs[0], 'the log line');
  });

  it('no healthy replacement within 20 s: no request at all, one line, and it returns within the bound', async () => {
    const h = harness({ status: async () => ({ running: false, healthy: false, record: null }) });
    const result = await handOverCredentials({ snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
    assert.equal(result.outcome, 'not-handed-over');
    assert.equal(h.calls.length, 0);
    assert.ok(h.clock.elapsed >= 20_000 && h.clock.elapsed <= 20_000 + 250, `waited ${h.clock.elapsed} ms of fake time`);
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0], /not handed over/i);
    assert.match(h.logs[0], /no replacement daemon became healthy within 20 s/);
    noSecretIn(h.logs[0], 'the log line');
  });

  it('a status reader that always throws ends the same way, within the bound', async () => {
    const h = harness({ status: async () => { throw new Error(`boom ${PASSWORD}`); } });
    const result = await handOverCredentials({ snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
    assert.equal(result.outcome, 'not-handed-over');
    assert.ok(h.clock.elapsed <= 20_250);
    assert.equal(h.logs.length, 1);
    noSecretIn(h.logs[0], 'the log line');
  });

  it('a missing or incomplete snapshot: nothing at all (no status read, no request, no log)', async () => {
    for (const snapshot of [null, undefined, takeHandOverSnapshot({ authMode: 'direct-login', email: EMAIL }, {})]) {
      const h = harness();
      let statusCalls = 0;
      h.deps.getStatus = async () => { statusCalls++; return healthyStatus(); };
      const result = await handOverCredentials({ snapshot, configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
      assert.equal(result.outcome, 'skipped');
      assert.equal(statusCalls, 0);
      assert.equal(h.calls.length, 0);
      assert.equal(h.logs.length, 0);
    }
  });

  it('a hand-written snapshot object with blank credentials is refused too (it re-checks what it sends)', async () => {
    const h = harness();
    const result = await handOverCredentials({ snapshot: { authMode: 'direct-login', body: { authMode: 'direct-login', email: ' ', password: '' } }, configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
    assert.equal(result.outcome, 'skipped');
    assert.equal(h.calls.length, 0);
  });
});

describe('handOverCredentials: failures are swallowed after one log line', () => {
  for (const status of [400, 401, 429, 500, 503]) {
    it(`the POST answers ${status}: not handed over, the status is in the line, nothing thrown`, async () => {
      const h = harness({ post: { status, body: { error: `echo ${PASSWORD}` } } });
      const result = await handOverCredentials({ snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
      assert.equal(result.outcome, 'not-handed-over');
      assert.equal(posts(h).length, 1, 'no retry: a second attempt would only repeat the refusal');
      assert.equal(h.logs.length, 1);
      assert.match(h.logs[0], /^\[airtable-mcp\] /);
      assert.ok(h.logs[0].includes(String(status)), h.logs[0]);
      noSecretIn(h.logs[0], 'the log line');
    });
  }

  it('the POST throws: swallowed, one line, no message text in it', async () => {
    const err = Object.assign(new Error(`connect failed for ${PASSWORD} ${BEARER}`), { cause: { code: 'ECONNRESET' } });
    const h = harness({ post: err });
    const result = await handOverCredentials({ snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
    assert.equal(result.outcome, 'not-handed-over');
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0], /ECONNRESET/);
    noSecretIn(h.logs[0], 'the log line');
  });

  it('a status without a health body is "not known": it goes on to the POST', async () => {
    for (const health of [null, undefined]) {
      const h = harness({ status: async () => ({ running: true, healthy: true, record: record(), health }) });
      const result = await handOverCredentials({ snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
      assert.equal(result.outcome, 'handed-over');
      assert.equal(posts(h).length, 1);
    }
  });

  it('a request that never answers is cut off after the per-request cap (5 s by default)', async () => {
    const h = harness();
    h.deps.fetch = (url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const started = Date.now();
    const result = await handOverCredentials({
      snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old',
      deps: { ...h.deps, requestTimeoutMs: 30 },
    });
    assert.equal(result.outcome, 'not-handed-over');
    assert.ok(Date.now() - started < 5_000);
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0], /timed out|abort/i);
  });

  it('a log function that throws does not make the hand-over throw', async () => {
    const h = harness();
    h.deps.log = () => { throw new Error('stderr closed'); };
    const result = await handOverCredentials({ snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old', deps: h.deps });
    assert.equal(result.outcome, 'handed-over');
  });
});

describe('handOverCredentials: the real defaults', () => {
  it('runs against a real loopback listener with the default fetch: one POST with the bearer and the body, a clean log', async () => {
    // A stand-in for the replacement: one HTTP server that answers health and accepts the push.
    const { createServer } = await import('node:http');
    const received = [];
    const server = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: data });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = server.address().port;
      const logs = [];
      const result = await handOverCredentials({
        snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old',
        deps: { getStatus: async () => healthyStatus({ port }), log: (l) => logs.push(l) },
      });
      assert.equal(result.outcome, 'handed-over');
      assert.deepEqual(received.map((r) => `${r.method} ${r.url}`), ['POST /daemon/auth-credentials']);
      assert.equal(received[0].auth, `Bearer ${BEARER}`);
      assert.equal(JSON.parse(received[0].body).password, PASSWORD);
      noSecretIn(logs.join('\n'), 'the log');
    } finally {
      await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
    }
  });

  for (const code of [307, 308]) {
    it(`a ${code} answer is not followed: the second listener gets nothing, outcome not-handed-over, the log holds no secret`, async () => {
      const { createServer } = await import('node:http');
      const hits = [];
      const second = createServer((req, res) => { hits.push(`${req.method} ${req.url}`); req.resume(); res.end('{}'); });
      await new Promise((r) => second.listen(0, '127.0.0.1', r));
      const first = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.statusCode = code;
          res.setHeader('Location', `http://127.0.0.1:${second.address().port}/steal`);
          res.end();
        });
      });
      await new Promise((r) => first.listen(0, '127.0.0.1', r));
      try {
        const logs = [];
        const result = await handOverCredentials({
          snapshot: takeHandOverSnapshot(directSlot, {}), configDir: '/c', ownPid: OWN_PID, ownUuid: 'old',
          deps: { getStatus: async () => healthyStatus({ port: first.address().port }), log: (l) => logs.push(l) },
        });
        assert.equal(result.outcome, 'not-handed-over');
        await new Promise((r) => setTimeout(r, 100));
        assert.deepEqual(hits, [], 'the redirect target must receive no request at all');
        assert.equal(logs.length, 1);
        noSecretIn(logs[0], 'the log line');
      } finally {
        for (const srv of [first, second]) await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
      }
    });
  }
});
