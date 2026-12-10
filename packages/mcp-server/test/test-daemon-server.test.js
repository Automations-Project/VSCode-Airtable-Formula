import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, rmSync } from 'node:fs';
import { startDaemonServer } from '../src/daemon/server.js';
import { rotateToken } from '../src/daemon/token.js';
import { getInjectedCredentials, clearInjectedCredentials } from '../src/daemon/cred-store.js';

let tmpDir;
let server;

before(async () => {
  tmpDir = join(tmpdir(), 'test-airtable-daemon-server-' + process.pid);
  mkdirSync(tmpDir, { recursive: true });
  server = await startDaemonServer({ port: 0, configDir: tmpDir });
});

after(async () => {
  if (server) {
    await server.stop().catch(() => {});
    server = null;
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('startDaemonServer', () => {
  it('startDaemonServer is a function', () => {
    assert.strictEqual(typeof startDaemonServer, 'function');
  });

  it('binds on a port and returns object with .bearerToken getter and .stop()', () => {
    assert.ok(server, 'server should be defined');
    assert.ok(typeof server.port === 'number' && server.port > 0, `expected port > 0, got ${server.port}`);
    assert.ok(typeof server.bearerToken === 'string' && server.bearerToken.length > 0, 'bearerToken should be non-empty string');
    assert.strictEqual(typeof server.stop, 'function');
  });
});

describe('GET /daemon/health', () => {
  it('returns 200 with uptime JSON when correct bearer token provided', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/health`, {
      headers: { 'Authorization': `Bearer ${server.bearerToken}` },
    });
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.pid, process.pid);
    assert.ok(typeof body.uptimeMs === 'number', 'uptimeMs should be a number');
    // Phase 3: pageBusy snapshot is always present (idle when no auth yet).
    assert.ok(body.pageBusy && typeof body.pageBusy === 'object');
    assert.equal(typeof body.pageBusy.busy, 'boolean');
    assert.equal(typeof body.pageBusy.queued, 'number');
  });

  it('pageBusy reflects shared auth scheduler when options.auth is provided', async () => {
    const { AirtableAuth } = await import('../src/auth.js');
    const { PageScheduler } = await import('../src/page-scheduler.js');
    const tmpShared = join(tmpdir(), 'test-airtable-shared-auth-' + process.pid + '-' + Date.now());
    mkdirSync(tmpShared, { recursive: true });
    const scheduler = new PageScheduler({ maxQueue: 8 });
    const sharedAuth = new AirtableAuth({
      profileDir: join(tmpShared, 'profile'),
      idleParkMs: 0,
      scheduler,
      killBrowserTree: async () => ({ killed: false, pids: [] }),
    });
    const s = await startDaemonServer({
      port: 0,
      configDir: tmpShared,
      auth: sharedAuth,
    });
    try {
      // Hold exclusive work so health can observe active tool label.
      let release;
      const gate = new Promise((r) => { release = r; });
      const work = sharedAuth._enqueue(async () => {
        await gate;
        return 'ok';
      }, 'held');
      // Ambient tool context would set real names; fallback label is fine for this test.
      await new Promise((r) => setTimeout(r, 20));
      const response = await fetch(`http://127.0.0.1:${s.port}/daemon/health`, {
        headers: { Authorization: `Bearer ${s.bearerToken}` },
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.pageBusy.busy, true);
      assert.ok(body.pageBusy.active, 'expected active exclusive op on shared auth');
      assert.equal(body.pageBusy.active.tool, 'held');
      release();
      await work;
    } finally {
      await s.stop().catch(() => {});
      rmSync(tmpShared, { recursive: true, force: true });
    }
  });

  it('returns 401 when Authorization header is missing', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/health`);
    assert.strictEqual(response.status, 401);
    const body = await response.json();
    assert.strictEqual(body.error, 'Unauthorized');
  });

  it('accepts the token as ?token= query param (claude.ai secret-URL path)', async () => {
    const response = await fetch(
      `http://127.0.0.1:${server.port}/daemon/health?token=${encodeURIComponent(server.bearerToken)}`
    );
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.ok, true);
    // Secret rode the URL — response must be uncacheable and never leak via Referer.
    assert.strictEqual(response.headers.get('referrer-policy'), 'no-referrer');
    assert.strictEqual(response.headers.get('cache-control'), 'no-store');
  });

  it('returns 401 when ?token= is wrong', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/health?token=wrong-token`);
    assert.strictEqual(response.status, 401);
  });
});

describe('GET /daemon/session-health', () => {
  let s2;
  let tmp2;

  before(async () => {
    tmp2 = join(tmpdir(), 'test-airtable-session-health-' + process.pid);
    mkdirSync(tmp2, { recursive: true });
    // Inject the session check so the endpoint never launches a real browser.
    s2 = await startDaemonServer({
      port: 0,
      configDir: tmp2,
      getSessionHealth: async () => ({ valid: true, userId: 'usr123' }),
    });
  });

  after(async () => {
    if (s2) await s2.stop().catch(() => {});
    rmSync(tmp2, { recursive: true, force: true });
  });

  it('returns 401 when Authorization header is missing', async () => {
    const response = await fetch(`http://127.0.0.1:${s2.port}/daemon/session-health`);
    assert.strictEqual(response.status, 401);
  });

  it('reuses the shared browser and returns the injected session health', async () => {
    const response = await fetch(`http://127.0.0.1:${s2.port}/daemon/session-health`, {
      headers: { 'Authorization': `Bearer ${s2.bearerToken}` },
    });
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.valid, true);
    assert.strictEqual(body.userId, 'usr123');
  });
});

describe('POST /daemon/release-browser', () => {
  it('returns 401 when Authorization header is missing', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/release-browser`, { method: 'POST' });
    assert.strictEqual(response.status, 401);
  });

  it('returns ok:true with a valid bearer token (idempotent when no browser is open)', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/release-browser`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${server.bearerToken}` },
    });
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.ok, true);
  });
});

describe('POST /daemon/auth-credentials', () => {
  const url = () => `http://127.0.0.1:${server.port}/daemon/auth-credentials`;
  const authed = (body) => ({
    method: 'POST',
    headers: { 'Authorization': `Bearer ${server.bearerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  after(() => clearInjectedCredentials());

  it('returns 401 when Authorization header is missing (and does not touch the store)', async () => {
    clearInjectedCredentials();
    const response = await fetch(url(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authMode: 'byo', cookie: 'brw=should-not-store' }),
    });
    assert.strictEqual(response.status, 401);
    assert.equal(getInjectedCredentials(), null); // unauthorized request never stored creds
  });

  it('stores byo creds in memory and returns ok:true with a valid token', async () => {
    clearInjectedCredentials();
    const response = await fetch(url(), authed({ authMode: 'byo', cookie: 'brw=1; sess=abc', csrf: 'CSRF-99' }));
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.ok, true);
    // setInjectedCredentials was called with the pushed creds.
    const stored = getInjectedCredentials();
    assert.equal(stored.authMode, 'byo');
    assert.equal(stored.cookie, 'brw=1; sess=abc');
    assert.equal(stored.csrf, 'CSRF-99');
  });

  it('stores direct-login creds (email/password/totpSecret) in memory', async () => {
    clearInjectedCredentials();
    const response = await fetch(url(), authed({
      authMode: 'direct-login', email: 'u@x.com', password: 'p', totpSecret: 'JBSWY3DPEHPK3PXP',
    }));
    assert.strictEqual(response.status, 200);
    const stored = getInjectedCredentials();
    assert.equal(stored.authMode, 'direct-login');
    assert.equal(stored.email, 'u@x.com');
    assert.equal(stored.password, 'p');
    assert.equal(stored.totpSecret, 'JBSWY3DPEHPK3PXP');
  });

  it('rejects an invalid authMode with 400 (store unchanged)', async () => {
    clearInjectedCredentials();
    const response = await fetch(url(), authed({ authMode: 'browser', cookie: 'brw=x' }));
    assert.strictEqual(response.status, 400);
    const body = await response.json();
    assert.strictEqual(body.ok, false);
    assert.equal(getInjectedCredentials(), null); // invalid request never stored creds
  });

  it('rejects a non-string secret field with 400', async () => {
    clearInjectedCredentials();
    const response = await fetch(url(), authed({ authMode: 'byo', cookie: 12345 }));
    assert.strictEqual(response.status, 400);
    assert.equal(getInjectedCredentials(), null);
  });
});

describe('module-level rotateToken against a live server', () => {
  let s3;
  let tmp3;

  before(async () => {
    tmp3 = join(tmpdir(), 'test-airtable-token-adopt-' + process.pid);
    mkdirSync(tmp3, { recursive: true });
    s3 = await startDaemonServer({ port: 0, configDir: tmp3 });
  });

  after(async () => {
    if (s3) await s3.stop().catch(() => {});
    rmSync(tmp3, { recursive: true, force: true });
  });

  it('adopts a rotation performed through the module function, not the route', async () => {
    const before = s3.bearerToken;
    const rotated = rotateToken({ tokenPath: s3.tokenPath });
    assert.notStrictEqual(rotated.bearerToken, before, 'rotation should mint a new bearer');

    // Before the fix the server kept authenticating against `before`, so the caller
    // that just rotated could never talk to the daemon again — and getDaemonStatus,
    // whose heal path only retries with the on-disk token it already matched, was
    // stuck reporting {running:true, healthy:false} for the life of the process.
    assert.strictEqual(s3.bearerToken, rotated.bearerToken);
    const response = await fetch(`http://127.0.0.1:${s3.port}/daemon/health`, {
      headers: { Authorization: `Bearer ${rotated.bearerToken}` },
    });
    assert.strictEqual(response.status, 200);
  });

  it('stops honouring the pre-rotation bearer', async () => {
    const stale = s3.bearerToken;
    const rotated = rotateToken({ tokenPath: s3.tokenPath });
    assert.notStrictEqual(rotated.bearerToken, stale);
    const response = await fetch(`http://127.0.0.1:${s3.port}/daemon/health`, {
      headers: { Authorization: `Bearer ${stale}` },
    });
    assert.strictEqual(response.status, 401);
  });

  it('ignores a rotation of some other config dir\'s token file', async () => {
    const mine = s3.bearerToken;
    rotateToken({ tokenPath: join(tmp3, 'someone-elses.token') });
    assert.strictEqual(s3.bearerToken, mine);
  });

  it('unsubscribes on stop — a stopped server never adopts', async () => {
    const tmp4 = join(tmpdir(), 'test-airtable-token-unsub-' + process.pid);
    mkdirSync(tmp4, { recursive: true });
    const s4 = await startDaemonServer({ port: 0, configDir: tmp4 });
    const atStop = s4.bearerToken;
    await s4.stop();
    rotateToken({ tokenPath: s4.tokenPath });
    assert.strictEqual(s4.bearerToken, atStop);
    rmSync(tmp4, { recursive: true, force: true });
  });
});

describe('GET /daemon/events', () => {
  it('returns 401 when bearer token is wrong', async () => {
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/events`, {
      headers: { 'Authorization': 'Bearer wrong-token' },
      signal: controller.signal,
    }).catch((err) => {
      if (err.name === 'AbortError') return null;
      throw err;
    });
    if (response) {
      assert.strictEqual(response.status, 401);
    }
  });
});

// In JSON-response mode the SDK never settles a pending response once its
// server is closed, so stop() used to leave an in-flight /mcp call hanging until
// the CLIENT's own header timeout (~300 s), and httpServer.close() waited on that
// socket as well. stop() now gives in-flight requests a short grace and drops
// the remaining sockets.
describe('stop() with a tool call in flight', () => {
  it('drops the in-flight connection after the grace period instead of hanging', async () => {
    const dir = join(tmpdir(), 'test-airtable-daemon-inflight-' + process.pid + '-' + Date.now());
    mkdirSync(dir, { recursive: true });
    let started;
    const toolStarted = new Promise((r) => { started = r; });
    let slowTimer;
    const s = await startDaemonServer({
      port: 0,
      configDir: dir,
      getTools: async () => [],
      stopGraceMs: 100,
      callTool: () => new Promise((resolve) => {
        started();
        slowTimer = setTimeout(() => resolve({ content: [{ type: 'text', text: 'late' }] }), 10_000);
      }),
    });
    try {
      const inflight = fetch(`http://127.0.0.1:${s.port}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${s.bearerToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow', arguments: {} } }),
      }).then((res) => `answered ${res.status}`, (err) => `rejected: ${err.cause?.code ?? err.message}`);

      await toolStarted;
      const t0 = Date.now();
      await s.stop();
      const outcome = await inflight;
      const ms = Date.now() - t0;
      assert.match(outcome, /^rejected/, `the client must see its connection dropped, got: ${outcome}`);
      assert.ok(ms < 3_000, `stop() and the client's failure took ${ms} ms; the call had 10 s to run and the client's own timeout is ~300 s`);
    } finally {
      clearTimeout(slowTimer);
      await s.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The grace period keeps the listener open while stop() runs, with auth/client
// already torn down. A NEW call arriving then would make getClient build a fresh
// AirtableAuth, which in browser mode can launch Chromium inside the exiting
// process on the shared profile the replacement daemon needs (Chrome exit 21).
describe('stop() refuses new calls while it winds down', () => {
  it('answers a second tools/call with 503 daemon_shutting_down and never runs the tool', async () => {
    const dir = join(tmpdir(), 'test-airtable-daemon-refuse-' + process.pid + '-' + Date.now());
    mkdirSync(dir, { recursive: true });
    let toolCalls = 0;
    let started;
    const toolStarted = new Promise((r) => { started = r; });
    let slowTimer;
    const s = await startDaemonServer({
      port: 0,
      configDir: dir,
      getTools: async () => [],
      stopGraceMs: 1500,
      callTool: () => new Promise((resolve) => {
        toolCalls += 1;
        started();
        slowTimer = setTimeout(() => resolve({ content: [{ type: 'text', text: 'late' }] }), 10_000);
      }),
    });
    const post = (id) => fetch(`http://127.0.0.1:${s.port}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s.bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'slow', arguments: {} } }),
    });
    let stopping;
    try {
      const first = post(1).then(() => 'answered', () => 'dropped');
      await toolStarted;
      stopping = s.stop();
      await new Promise((r) => setTimeout(r, 100)); // stop() has begun: closed is set, grace is running

      const t0 = Date.now();
      const second = await post(2);
      const ms = Date.now() - t0;
      assert.equal(second.status, 503);
      assert.deepEqual(await second.json(), {
        error: 'daemon_shutting_down',
        message: 'The daemon is shutting down; retry against the new daemon.',
      });
      assert.ok(ms < 500, `the refusal took ${ms} ms; it must not wait for the grace`);
      assert.equal(toolCalls, 1, 'the tool must not run a second time in the dying daemon');

      await stopping;
      assert.equal(await first, 'dropped', 'the call that was already running keeps the old behaviour');
    } finally {
      clearTimeout(slowTimer);
      await (stopping ?? s.stop()).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A daemon that is winding down refuses new /mcp calls (503), so it must not look
// healthy to a client deciding where to send them. /daemon/health stays HTTP 200
// with its full payload (identity proofs for force-kill read uuid from it) and
// says so with `closing`.
describe('/daemon/health reports closing', () => {
  it('is false before stop() and true, still 200 with the same uuid, during the grace', async () => {
    const dir = join(tmpdir(), 'test-airtable-daemon-closing-' + process.pid + '-' + Date.now());
    mkdirSync(dir, { recursive: true });
    let started;
    const toolStarted = new Promise((r) => { started = r; });
    let slowTimer;
    const s = await startDaemonServer({
      port: 0,
      configDir: dir,
      uuid: 'closing-test-uuid',
      getTools: async () => [],
      stopGraceMs: 1500,
      callTool: () => new Promise((resolve) => {
        started();
        slowTimer = setTimeout(() => resolve({ content: [{ type: 'text', text: 'late' }] }), 10_000);
      }),
    });
    const health = () => fetch(`http://127.0.0.1:${s.port}/daemon/health`, {
      headers: { Authorization: `Bearer ${s.bearerToken}` },
    });
    let stopping;
    try {
      const before = await health();
      assert.equal(before.status, 200);
      const beforeBody = await before.json();
      assert.equal(beforeBody.ok, true);
      assert.equal(beforeBody.closing, false);

      const inflight = fetch(`http://127.0.0.1:${s.port}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${s.bearerToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow', arguments: {} } }),
      }).then(() => 'answered', () => 'dropped');
      await toolStarted;
      stopping = s.stop();
      await new Promise((r) => setTimeout(r, 100));

      const during = await health();
      assert.equal(during.status, 200, 'the identity proof for a force-kill needs a 200 here');
      const duringBody = await during.json();
      assert.equal(duringBody.closing, true);
      assert.equal(duringBody.uuid, 'closing-test-uuid');
      assert.equal(duringBody.ok, true);

      await stopping;
      await inflight;
    } finally {
      clearTimeout(slowTimer);
      await (stopping ?? s.stop()).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
