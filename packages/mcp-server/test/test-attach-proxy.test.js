import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  reacquireDaemon,
  createDaemonProxy,
  forwardToolCall,
  classifySendFailure,
  forwardFailureText,
} from '../src/daemon/attach-proxy.js';

// Fakes only: no process, no socket, no real daemon.

// What a DAEMON_STOPPED text tells the reader to do: a way that works in every profile.
const TO_START = 'To start it: manage_daemon with action="start" (needs the "daemon" tool category), the Start button in the editor\'s Airtable dashboard, or `npx airtable-user-mcp daemon start`.';

const TOKEN = 'tok-SECRET-0123456789abcdef';

function connection(tag, token = TOKEN) {
  return { pid: 1, url: `http://127.0.0.1:${tag}`, bearerToken: token, tag };
}

function fakeDeps({ healthy = false, sentinel = false, ensure } = {}) {
  const calls = { ensureDaemon: [], clearStopSentinel: 0 };
  let hasSentinel = sentinel;
  return {
    calls,
    deps: {
      getDaemonStatus: async () => ({ running: healthy, healthy, record: healthy ? { pid: 1 } : null }),
      ensureDaemon: async (opts) => {
        calls.ensureDaemon.push(opts);
        if (ensure) return ensure(opts);
        return connection('ensured');
      },
      readStopSentinel: () => (hasSentinel ? { by: 'manage_daemon' } : null),
      clearStopSentinel: () => { calls.clearStopSentinel++; hasSentinel = false; return true; },
    },
    sentinelPresent: () => hasSentinel,
  };
}

const toolCall = (name, args) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });

describe('reacquireDaemon', () => {
  it('a healthy daemon wins over the stop sentinel, which is left untouched', async () => {
    const f = fakeDeps({ healthy: true, sentinel: true });
    const conn = await reacquireDaemon({ configDir: '/x', msg: null, deps: f.deps });
    assert.equal(conn.tag, 'ensured');
    assert.equal(f.sentinelPresent(), true);
    assert.equal(f.calls.clearStopSentinel, 0);
  });

  it('no daemon + sentinel + no message: DAEMON_STOPPED, nothing is started', async () => {
    const f = fakeDeps({ sentinel: true });
    await assert.rejects(
      () => reacquireDaemon({ configDir: '/x', msg: null, deps: f.deps }),
      (err) => {
        assert.equal(err.code, 'DAEMON_STOPPED');
        assert.equal(
          err.message,
          'the shared daemon was stopped on purpose (with manage_daemon action="stop"). Ask the user before starting it again. ' + TO_START,
        );
        return true;
      },
    );
    assert.equal(f.calls.ensureDaemon.length, 0);
  });

  for (const [by, who] of [
    ['extension', 'from the editor extension'],
    ['cli', 'with the CLI (daemon stop)'],
    ['manage_daemon', 'with manage_daemon action="stop"'],
    ['somebody', 'by: somebody'],
    [undefined, 'by: unknown'],
  ]) {
    it(`the DAEMON_STOPPED text names who stopped it (by=${by})`, async () => {
      const f = fakeDeps({ sentinel: true });
      f.deps.readStopSentinel = () => ({ by });
      await assert.rejects(
        () => reacquireDaemon({ configDir: '/x', msg: null, deps: f.deps }),
        (err) => err.code === 'DAEMON_STOPPED' && err.message ===
          `the shared daemon was stopped on purpose (${who}). Ask the user before starting it again. ${TO_START}`,
      );
    });
  }

  it('the DAEMON_STOPPED text says when, from the sentinel\'s stoppedAt', async () => {
    const f = fakeDeps({ sentinel: true });
    f.deps.readStopSentinel = () => ({ by: 'extension', stoppedAt: '2026-12-10T09:30:00.000Z' });
    await assert.rejects(
      () => reacquireDaemon({ configDir: '/x', msg: null, deps: f.deps }),
      (err) => err.code === 'DAEMON_STOPPED' && err.message ===
        'the shared daemon was stopped on purpose (from the editor extension, at 2026-12-10T09:30:00.000Z). Ask the user before starting it again. ' + TO_START,
    );
  });

  it('a Stop that lands between the sentinel check and the spawn wins: DAEMON_STOPPED, the real spawner is not called', async () => {
    let reads = 0;
    let spawned = 0;
    const f = fakeDeps({
      ensure: async (opts) => { await opts.spawnDaemon({ configDir: '/x' }); return connection('ensured'); },
    });
    f.deps.readStopSentinel = () => (++reads === 1 ? null : { by: 'extension' });
    f.deps.spawnDaemon = async () => { spawned++; return {}; };
    await assert.rejects(
      () => reacquireDaemon({ configDir: '/x', msg: null, deps: f.deps }),
      (err) => err.code === 'DAEMON_STOPPED' && /from the editor extension/.test(err.message),
    );
    assert.equal(spawned, 0);
  });

  it('the spawn wrapper hands the real spawner\'s result back unchanged when no stop is on file', async () => {
    const result = { pid: 5, logPath: '/x/log', exited: Promise.resolve({ code: 0 }) };
    let got;
    const f = fakeDeps({ ensure: async (opts) => { got = await opts.spawnDaemon({ configDir: '/x', port: 3 }); return connection('ensured'); } });
    f.deps.spawnDaemon = async (opts) => { assert.equal(opts.port, 3); return result; };
    await reacquireDaemon({ configDir: '/x', msg: null, deps: f.deps });
    assert.equal(got, result);
  });

  it('an explicit manage_daemon start spawns even though a sentinel was on file (it cleared it)', async () => {
    let spawned = 0;
    const f = fakeDeps({
      sentinel: true,
      ensure: async (opts) => { await opts.spawnDaemon({ configDir: '/x' }); return connection('ensured'); },
    });
    f.deps.spawnDaemon = async () => { spawned++; return {}; };
    await reacquireDaemon({ configDir: '/x', msg: toolCall('manage_daemon', { action: 'start' }), deps: f.deps });
    assert.equal(spawned, 1);
  });

  describe('waitForOtherMs', () => {
    const statusSeq = (healthyOn) => {
      let polls = 0;
      return {
        polls: () => polls,
        fn: async () => {
          polls++;
          const ok = polls >= healthyOn;
          return { running: ok, healthy: ok, record: ok ? { pid: 1 } : null };
        },
      };
    };

    it('returns the daemon that appears on the third poll without reaching the spawner', async () => {
      const f = fakeDeps();
      const seq = statusSeq(3); // first call is the initial look, so two waits
      f.deps.getDaemonStatus = seq.fn;
      f.deps.sleep = async () => {};
      f.deps.spawnDaemon = async () => assert.fail('must not spawn');
      const conn = await reacquireDaemon({ configDir: '/x', msg: null, waitForOtherMs: 5_000, deps: f.deps });
      assert.equal(conn.tag, 'ensured');
      assert.equal(seq.polls(), 3);
      assert.equal(f.calls.ensureDaemon.length, 1);
    });

    it('a stop on file is refused at once: no waiting before DAEMON_STOPPED', async () => {
      const f = fakeDeps({ sentinel: true });
      const seq = statusSeq(Infinity);
      f.deps.getDaemonStatus = seq.fn;
      let slept = 0;
      f.deps.sleep = async () => { slept++; };
      await assert.rejects(
        () => reacquireDaemon({ configDir: '/x', msg: null, waitForOtherMs: 5_000, deps: f.deps }),
        (err) => err.code === 'DAEMON_STOPPED',
      );
      assert.equal(slept, 0);
      assert.equal(seq.polls(), 1, 'one status read');
    });

    it('an explicit manage_daemon start does not wait: the sentinel is cleared and ensureDaemon runs straight away', async () => {
      for (const sentinel of [true, false]) {
        const f = fakeDeps({ sentinel });
        f.deps.getDaemonStatus = statusSeq(Infinity).fn;
        f.deps.sleep = async () => assert.fail('must not wait');
        await reacquireDaemon({ configDir: '/x', msg: toolCall('manage_daemon', { action: 'start' }), waitForOtherMs: 5_000, deps: f.deps });
        assert.equal(f.calls.ensureDaemon.length, 1);
        assert.equal(f.sentinelPresent(), false);
      }
    });

    it('a stop that appears DURING the wait ends it with DAEMON_STOPPED', async () => {
      const f = fakeDeps();
      f.deps.getDaemonStatus = statusSeq(Infinity).fn;
      let sleeps = 0;
      let present = false;
      f.deps.readStopSentinel = () => (present ? { by: 'extension' } : null);
      f.deps.sleep = async () => { if (++sleeps === 2) present = true; };
      await assert.rejects(
        () => reacquireDaemon({ configDir: '/x', msg: null, waitForOtherMs: 5_000, deps: f.deps }),
        (err) => err.code === 'DAEMON_STOPPED' && /from the editor extension/.test(err.message),
      );
      assert.equal(sleeps, 2, 'stopped waiting as soon as it appeared');
      assert.equal(f.calls.ensureDaemon.length, 0);
    });

    it('no sentinel and no daemon: the wait runs to its end, then the spawn path is reached', async () => {
      const g = fakeDeps();
      g.deps.getDaemonStatus = statusSeq(Infinity).fn;
      let slept = 0;
      g.deps.sleep = async (ms) => { assert.equal(ms, 250); slept++; };
      await reacquireDaemon({ configDir: '/x', msg: null, waitForOtherMs: 1_000, deps: g.deps });
      assert.equal(slept, 4);
      assert.equal(g.calls.ensureDaemon.length, 1, 'spawn path reached after the wait');
    });

    it('waitForOtherMs defaults to 0: no waiting', async () => {
      const f = fakeDeps();
      f.deps.sleep = async () => assert.fail('must not wait');
      await reacquireDaemon({ configDir: '/x', msg: null, deps: f.deps });
    });
  });

  for (const action of ['start', 'restart']) {
    it(`no daemon + sentinel + manage_daemon action=${action}: sentinel cleared, daemon started`, async () => {
      const f = fakeDeps({ sentinel: true });
      const conn = await reacquireDaemon({ configDir: '/x', msg: toolCall('manage_daemon', { action }), deps: f.deps });
      assert.equal(conn.tag, 'ensured');
      assert.equal(f.sentinelPresent(), false);
      assert.equal(f.calls.ensureDaemon.length, 1);
    });
  }

  it('no daemon + sentinel + manage_daemon action=status: still DAEMON_STOPPED', async () => {
    const f = fakeDeps({ sentinel: true });
    await assert.rejects(
      () => reacquireDaemon({ configDir: '/x', msg: toolCall('manage_daemon', { action: 'status' }), deps: f.deps }),
      (err) => err.code === 'DAEMON_STOPPED',
    );
    assert.equal(f.sentinelPresent(), true);
    assert.equal(f.calls.ensureDaemon.length, 0);
  });

  describe('explicitStartAllowed: a start the tool gate will refuse is not an explicit start', () => {
    for (const action of ['start', 'restart']) {
      it(`allowed=false + sentinel + no daemon + manage_daemon ${action}: DAEMON_STOPPED, sentinel kept, nothing spawned`, async () => {
        const f = fakeDeps({ sentinel: true });
        f.deps.spawnDaemon = async () => assert.fail('must not spawn');
        await assert.rejects(
          () => reacquireDaemon({
            configDir: '/x', msg: toolCall('manage_daemon', { action }), explicitStartAllowed: () => false, deps: f.deps,
          }),
          (err) => err.code === 'DAEMON_STOPPED' && err.message.endsWith(' Ask the user before starting it again. ' + TO_START),
        );
        assert.equal(f.sentinelPresent(), true, 'the user\'s Stop must survive');
        assert.equal(f.calls.clearStopSentinel, 0);
        assert.equal(f.calls.ensureDaemon.length, 0);
      });
    }

    it('allowed=false is also refused when the answer is a promise, and when the check throws', async () => {
      for (const check of [async () => false, () => { throw new Error('config unreadable'); }, async () => { throw new Error('x'); }]) {
        const f = fakeDeps({ sentinel: true });
        await assert.rejects(
          () => reacquireDaemon({ configDir: '/x', msg: toolCall('manage_daemon', { action: 'start' }), explicitStartAllowed: check, deps: f.deps }),
          (err) => err.code === 'DAEMON_STOPPED',
        );
        assert.equal(f.sentinelPresent(), true);
        assert.equal(f.calls.ensureDaemon.length, 0);
      }
    });

    it('allowed=false with no stop on record behaves like any other message (the courtesy wait applies)', async () => {
      const f = fakeDeps();
      let slept = 0;
      f.deps.sleep = async () => { slept++; };
      await reacquireDaemon({
        configDir: '/x', msg: toolCall('manage_daemon', { action: 'start' }), waitForOtherMs: 500, explicitStartAllowed: () => false, deps: f.deps,
      });
      assert.equal(slept, 2, 'waited for someone else\'s daemon, as for a non-start message');
    });

    for (const [label, allowed] of [['() => true', () => true], ['async () => true', async () => true], ['absent', undefined]]) {
      it(`allowed=${label}: today's behaviour (sentinel cleared, daemon started)`, async () => {
        const f = fakeDeps({ sentinel: true });
        const conn = await reacquireDaemon({
          configDir: '/x', msg: toolCall('manage_daemon', { action: 'start' }), explicitStartAllowed: allowed, deps: f.deps,
        });
        assert.equal(conn.tag, 'ensured');
        assert.equal(f.sentinelPresent(), false);
        assert.equal(f.calls.ensureDaemon.length, 1);
      });
    }

    it('the check is not asked for messages that are not a manage_daemon start', async () => {
      const f = fakeDeps({ sentinel: true });
      await assert.rejects(
        () => reacquireDaemon({
          configDir: '/x', msg: toolCall('manage_daemon', { action: 'status' }), explicitStartAllowed: () => assert.fail('not asked'), deps: f.deps,
        }),
        (err) => err.code === 'DAEMON_STOPPED',
      );
    });
  });

  it('a start request for another tool does not lift the sentinel', async () => {
    const f = fakeDeps({ sentinel: true });
    await assert.rejects(
      () => reacquireDaemon({ configDir: '/x', msg: toolCall('list_tables', { action: 'start' }), deps: f.deps }),
      (err) => err.code === 'DAEMON_STOPPED',
    );
  });

  it('no daemon, no sentinel: ensureDaemon starts one with the configDir and a 15 s budget', async () => {
    const f = fakeDeps();
    const conn = await reacquireDaemon({ configDir: '/cfg', msg: null, deps: f.deps });
    assert.equal(conn.tag, 'ensured');
    assert.equal(f.calls.ensureDaemon.length, 1);
    assert.equal(f.calls.ensureDaemon[0].configDir, '/cfg');
    assert.equal(f.calls.ensureDaemon[0].startTimeoutMs, 15_000);
  });

  it('ensureDaemon errors propagate unchanged', async () => {
    const boom = Object.assign(new Error('Daemon failed to start in /cfg (exit code 1).'), { code: 'DAEMON_SPAWN_FAILED' });
    const f = fakeDeps({ ensure: () => { throw boom; } });
    await assert.rejects(() => reacquireDaemon({ configDir: '/cfg', msg: null, deps: f.deps }), (err) => err === boom);
  });
});

// ─── proxy ────────────────────────────────────────────────────

function fakeTransport({ failSend = false } = {}) {
  const t = {
    sent: [],
    closed: false,
    started: false,
    failSend,
    async start() { t.started = true; },
    async send(msg) {
      if (t.behavior) await t.behavior(msg, t); // may delay or throw per message
      if (t.failSend) throw t.failSend === true ? new Error('fetch failed') : t.failSend;
      t.sent.push(msg);
      if (msg.id !== undefined) t.onmessage?.({ jsonrpc: '2.0', id: msg.id, result: { from: t.name } });
    },
    async close() { t.closed = true; for (const hook of t.closeHooks ?? []) hook(); },
  };
  return t;
}

function fakeStdio() {
  const s = {
    sent: [],
    started: false,
    async start() { s.started = true; },
    async send(msg) { s.sent.push(msg); },
    async close() { s.onclose?.(); },
  };
  return s;
}

const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 10; i++) await tick(); }

function harness({ transports, reacquire, explicitStartAllowed }) {
  const stdio = fakeStdio();
  const logs = [];
  const connects = [];
  const proxy = createDaemonProxy({
    stdio,
    daemon: connection('first'),
    connect: (daemon) => {
      connects.push(daemon.tag);
      const t = transports.shift();
      t.name = daemon.tag;
      return t;
    },
    reacquire,
    explicitStartAllowed,
    log: (line) => logs.push(line),
  });
  return { stdio, logs, connects, proxy };
}

describe('createDaemonProxy', () => {
  it('relays in both directions while the daemon is up', async () => {
    const t1 = fakeTransport();
    const h = harness({ transports: [t1], reacquire: async () => assert.fail('must not reacquire') });
    await h.proxy.start();
    h.stdio.onmessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await settle();
    assert.equal(t1.sent.length, 1);
    assert.deepEqual(h.stdio.sent, [{ jsonrpc: '2.0', id: 1, result: { from: 'first' } }]);
  });

  it('(1) a rejected send recovers on a new daemon and resends once', async () => {
    const t1 = fakeTransport({ failSend: true });
    const t2 = fakeTransport();
    const seen = [];
    const h = harness({
      transports: [t1, t2],
      reacquire: async (msg) => { seen.push(msg.id); return connection('second'); },
    });
    await h.proxy.start();
    h.stdio.onmessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
    await settle();
    assert.equal(t1.closed, true, 'old transport closed');
    assert.deepEqual(h.connects, ['first', 'second']);
    assert.equal(t2.started, true);
    assert.deepEqual(t2.sent.map((m) => m.id), [5]);
    assert.deepEqual(h.stdio.sent, [{ jsonrpc: '2.0', id: 5, result: { from: 'second' } }]);
    assert.deepEqual(seen, [5]);
  });

  it('(2) a failed recovery answers the request with -32000 and the next request tries again', async () => {
    const t1 = fakeTransport({ failSend: true });
    let calls = 0;
    const t2 = fakeTransport();
    const h = harness({
      transports: [t1, t2],
      reacquire: async () => {
        calls++;
        if (calls === 1) throw new Error('Daemon failed to start in /cfg (exit code 1).\nLast output: boom');
        return connection('second');
      },
    });
    await h.proxy.start();
    h.stdio.onmessage({ jsonrpc: '2.0', id: 11, method: 'tools/list' });
    await settle();
    assert.equal(h.stdio.sent.length, 1);
    const reply = h.stdio.sent[0];
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, 11);
    assert.equal(reply.error.code, -32000);
    assert.match(reply.error.message, /^airtable-user-mcp: the shared daemon is unavailable \(/);
    assert.match(reply.error.message, /\)\. Restart this MCP server, or call manage_daemon with action="start" \(needs the "daemon" tool category\)\.$/);
    assert.ok(!reply.error.message.includes('\n'), 'cause collapsed to one line');
    assert.match(reply.error.message, /\(exit code 1\)\. \| Last output: boom/);

    // The process stays up; the next request recovers.
    h.stdio.onmessage({ jsonrpc: '2.0', id: 12, method: 'tools/list' });
    await settle();
    assert.equal(calls, 2);
    assert.deepEqual(h.stdio.sent[1], { jsonrpc: '2.0', id: 12, result: { from: 'second' } });
  });

  it('(3) a failed recovery for a notification sends nothing on stdio', async () => {
    const t1 = fakeTransport({ failSend: true });
    const h = harness({ transports: [t1], reacquire: async () => { throw new Error('nope'); } });
    await h.proxy.start();
    h.stdio.onmessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await settle();
    assert.deepEqual(h.stdio.sent, []);
  });

  it('(4) three sends failing together reacquire once and are all resent', async () => {
    const t1 = fakeTransport({ failSend: true });
    const t2 = fakeTransport();
    let calls = 0;
    const h = harness({
      transports: [t1, t2],
      reacquire: async () => { calls++; await settle(); return connection('second'); },
    });
    await h.proxy.start();
    for (const id of [1, 2, 3]) h.stdio.onmessage({ jsonrpc: '2.0', id, method: 'tools/list' });
    await settle();
    await settle();
    assert.equal(calls, 1);
    assert.deepEqual(h.connects, ['first', 'second']);
    assert.deepEqual(t2.sent.map((m) => m.id).sort(), [1, 2, 3]);
    assert.deepEqual(h.stdio.sent.map((m) => m.id).sort(), [1, 2, 3]);
  });

  it('(5) stdio closing closes the daemon transport and resolves closed', async () => {
    const t1 = fakeTransport();
    const h = harness({ transports: [t1], reacquire: async () => assert.fail('must not reacquire') });
    await h.proxy.start();
    let resolved = false;
    h.proxy.closed.then(() => { resolved = true; });
    await h.stdio.close();
    await settle();
    assert.equal(t1.closed, true);
    assert.equal(resolved, true);
  });

  it('a daemon transport onclose/onerror is logged and does not end the proxy', async () => {
    const t1 = fakeTransport();
    const h = harness({ transports: [t1], reacquire: async () => assert.fail('recovery is left to the next send') });
    await h.proxy.start();
    let resolved = false;
    h.proxy.closed.then(() => { resolved = true; });
    t1.onerror?.(new Error('SSE stream disconnected'));
    t1.onclose?.();
    await settle();
    assert.equal(resolved, false);
    assert.equal(t1.closed, false);
    assert.ok(h.logs.length >= 1);
  });

  it('(6) nothing handed to log contains the bearer token or a message payload', async () => {
    const t1 = fakeTransport({ failSend: true });
    t1.send = async () => { throw new Error(`fetch failed (Authorization: Bearer ${TOKEN})`); };
    const h = harness({
      transports: [t1],
      reacquire: async () => { throw new Error(`could not start; token ${TOKEN}`); },
    });
    await h.proxy.start();
    h.stdio.onmessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_records', arguments: { secretCell: 'PAYLOAD-MARK' } } });
    await settle();
    t1.onerror?.(new Error(`boom ${TOKEN}`));
    assert.ok(h.logs.length > 0);
    for (const line of h.logs) {
      assert.ok(!line.includes(TOKEN), `log line leaked the token: ${line}`);
      assert.ok(!line.includes('PAYLOAD-MARK'), 'log line leaked a payload');
    }
    // and the error answered on stdio does not carry it either
    assert.ok(!JSON.stringify(h.stdio.sent).includes(TOKEN));
  });
});

// ─── forwardToolCall ──────────────────────────────────────────

function fakeFetch({ status = 200, body, text, capture }) {
  return async (url, init) => {
    capture?.push({ url, init });
    const raw = text ?? JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: 'x',
      text: async () => raw,
      json: async () => JSON.parse(raw),
    };
  };
}

describe('forwardToolCall', () => {
  it('POSTs a JSON-RPC tools/call to the daemon and returns the result unchanged', async () => {
    const capture = [];
    const result = { content: [{ type: 'text', text: 'ok' }], isError: false };
    const out = await forwardToolCall({
      daemon: connection('9'),
      name: 'list_tables',
      args: { baseId: 'app1' },
      fetchImpl: fakeFetch({ body: { jsonrpc: '2.0', id: 1, result }, capture }),
    });
    assert.deepEqual(out, result);
    const { url, init } = capture[0];
    assert.equal(url, 'http://127.0.0.1:9/mcp');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(init.headers['Content-Type'], 'application/json');
    assert.equal(init.headers.Accept, 'application/json, text/event-stream');
    assert.equal(init.headers['x-airtable-client-id'], `stdio-forward-${process.pid}`);
    assert.deepEqual(JSON.parse(init.body), {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_tables', arguments: { baseId: 'app1' } },
    });
  });

  it('throws on a JSON-RPC error without the token', async () => {
    await assert.rejects(
      () => forwardToolCall({
        daemon: connection('9'), name: 't', args: {},
        fetchImpl: fakeFetch({ body: { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'no such tool' } } }),
      }),
      (err) => {
        assert.match(err.message, /no such tool/);
        assert.ok(!err.message.includes(TOKEN));
        return true;
      },
    );
  });

  it('throws naming the status on a 401, without the token', async () => {
    await assert.rejects(
      () => forwardToolCall({ daemon: connection('9'), name: 't', args: {}, fetchImpl: fakeFetch({ status: 401, text: 'Unauthorized' }) }),
      (err) => {
        assert.match(err.message, /401/);
        assert.ok(!err.message.includes(TOKEN));
        return true;
      },
    );
  });

  it('throws on a non-JSON body, without the token', async () => {
    await assert.rejects(
      () => forwardToolCall({ daemon: connection('9'), name: 't', args: {}, fetchImpl: fakeFetch({ text: '<html>nope</html>' }) }),
      (err) => {
        assert.match(err.message, /JSON/i);
        assert.ok(!err.message.includes(TOKEN));
        return true;
      },
    );
  });

  it('a transport failure surfaces without the token', async () => {
    await assert.rejects(
      () => forwardToolCall({
        daemon: connection('9'), name: 't', args: {},
        fetchImpl: async () => { throw new Error(`fetch failed ${TOKEN}`); },
      }),
      (err) => !err.message.includes(TOKEN),
    );
  });
});

// ─── failure classification (review round 1, item A) ─────────────

// What the installed SDK + undici really throw (probed against the real transport):
//  refused:   TypeError('fetch failed') with cause Error{code:'ECONNREFUSED'}
//  reset:     TypeError('terminated') with cause SocketError{code:'UND_ERR_SOCKET'} (mid-body)
//             or TypeError('fetch failed') with cause {code:'ECONNRESET'} (before a response)
//  abort:     DOMException AbortError (name 'AbortError', numeric code 20!)
//  HTTP 401/500: StreamableHTTPError, a plain Error with numeric `.code` = the status
const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }) });
const reset = () => Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error('other side closed'), { name: 'SocketError', code: 'UND_ERR_SOCKET' }) });
const aborted = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError', code: 20 });
const httpError = (status, body = 'body') => Object.assign(new Error(`Streamable HTTP error: Error POSTing to endpoint: ${body}`), { code: status });

const CALL = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_records', arguments: {} } };
const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const NOTE = { jsonrpc: '2.0', method: 'notifications/initialized' };

describe('classifySendFailure', () => {
  it('an HTTP status other than 401 means the daemon is alive: no reconnect, no resend', () => {
    for (const status of [400, 403, 404, 500, 502]) {
      assert.deepEqual(classifySendFailure(httpError(status), CALL), { reconnect: false, resend: false });
    }
  });
  it('HTTP 401 (token rotated, rejected before running): reconnect and resend, even a tools/call', () => {
    assert.deepEqual(classifySendFailure(httpError(401), CALL), { reconnect: true, resend: true });
  });
  it('HTTP 503 (the daemon is shutting down and refused the request unexecuted) is treated like 401: reconnect and resend, even a tools/call', () => {
    assert.deepEqual(classifySendFailure(httpError(503), CALL), { reconnect: true, resend: true });
    assert.deepEqual(classifySendFailure(httpError(503), LIST), { reconnect: true, resend: true });
  });
  it('an unexpected content type (SDK code -1) is an answer too, not a lost connection', () => {
    assert.deepEqual(classifySendFailure(httpError(-1), LIST), { reconnect: false, resend: false });
  });
  it('an AbortError carries numeric code 20 and is still a connection-level failure', () => {
    assert.deepEqual(classifySendFailure(aborted(), LIST), { reconnect: true, resend: true });
    assert.deepEqual(classifySendFailure(aborted(), CALL), { reconnect: true, resend: false });
  });
  it('ECONNREFUSED proves the daemon never saw it (err.code, err.cause.code or an AggregateError cause)', () => {
    assert.deepEqual(classifySendFailure(refused(), CALL), { reconnect: true, resend: true });
    assert.deepEqual(classifySendFailure(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), CALL), { reconnect: true, resend: true });
    const agg = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError([Object.assign(new Error('a'), { code: 'ECONNREFUSED' })]), {}) });
    assert.deepEqual(classifySendFailure(agg, CALL), { reconnect: true, resend: true });
  });
  it('a dropped connection: resend anything that is safe to repeat, never a tools/call', () => {
    assert.deepEqual(classifySendFailure(reset(), LIST), { reconnect: true, resend: true });
    assert.deepEqual(classifySendFailure(reset(), NOTE), { reconnect: true, resend: true });
    assert.deepEqual(classifySendFailure(reset(), { jsonrpc: '2.0', id: 3, method: 'initialize' }), { reconnect: true, resend: true });
    assert.deepEqual(classifySendFailure(reset(), CALL), { reconnect: true, resend: false });
  });
});

const MAY_OR_MAY_NOT = (tool) =>
  `airtable-user-mcp: the shared daemon went away while "${tool}" was running, so it may or may not have completed. ` +
  'The connection is restored for the next call; check the result before calling it again.';

describe('createDaemonProxy: what is resent and what is not', () => {
  it('tools/call + ECONNREFUSED is resent on the new transport', async () => {
    const t1 = fakeTransport({ failSend: refused() });
    const t2 = fakeTransport();
    const h = harness({ transports: [t1, t2], reacquire: async () => connection('second') });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 4 });
    await settle();
    assert.deepEqual(t2.sent.map((m) => m.id), [4]);
    assert.deepEqual(h.stdio.sent, [{ jsonrpc: '2.0', id: 4, result: { from: 'second' } }]);
  });

  it('tools/call whose connection dropped is NOT resent; the client is told it may or may not have run; the next request needs no second reacquire', async () => {
    const t1 = fakeTransport({ failSend: reset() });
    const t2 = fakeTransport();
    let calls = 0;
    const h = harness({ transports: [t1, t2], reacquire: async () => { calls++; return connection('second'); } });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 9 });
    await settle();
    assert.equal(t2.sent.length, 0, 'the call must not be rerun');
    assert.equal(calls, 1, 'recovery still ran');
    assert.deepEqual(h.stdio.sent, [{ jsonrpc: '2.0', id: 9, error: { code: -32000, message: MAY_OR_MAY_NOT('create_records') } }]);

    h.stdio.onmessage({ jsonrpc: '2.0', id: 10, method: 'tools/list' });
    await settle();
    assert.equal(calls, 1, 'the following request goes straight to the restored transport');
    assert.deepEqual(t2.sent.map((m) => m.id), [10]);
  });

  it('tools/list + a dropped connection is resent', async () => {
    const t1 = fakeTransport({ failSend: reset() });
    const t2 = fakeTransport();
    const h = harness({ transports: [t1, t2], reacquire: async () => connection('second') });
    await h.proxy.start();
    h.stdio.onmessage({ ...LIST, id: 2 });
    await settle();
    assert.deepEqual(t2.sent.map((m) => m.id), [2]);
    assert.deepEqual(h.stdio.sent, [{ jsonrpc: '2.0', id: 2, result: { from: 'second' } }]);
  });

  it('a dropped tools/call whose recovery FAILS still says it may or may not have completed (never "unavailable, start it")', async () => {
    const t1 = fakeTransport({ failSend: reset() });
    const h = harness({ transports: [t1], reacquire: async () => { throw new Error('Timed out waiting for daemon startup.'); } });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 3 });
    await settle();
    assert.equal(
      h.stdio.sent[0].error.message,
      'airtable-user-mcp: the shared daemon went away while "create_records" was running, so it may or may not have completed. ' +
      'The connection could not be restored (Timed out waiting for daemon startup); check the result before calling it again.',
    );
    assert.ok(!/manage_daemon/.test(h.stdio.sent[0].error.message), 'no instruction to start the daemon and repeat the write');
  });

  it('HTTP 503 on a tools/call and on tools/list: recovered and resent', async () => {
    for (const msg of [CALL, LIST]) {
      const t1 = fakeTransport({ failSend: httpError(503) });
      const t2 = fakeTransport();
      const h = harness({ transports: [t1, t2], reacquire: async () => connection('second') });
      await h.proxy.start();
      h.stdio.onmessage({ ...msg, id: 8 });
      await settle();
      assert.deepEqual(t2.sent.map((m) => m.id), [8], msg.method);
    }
  });

  it('a tools/call resent after ECONNREFUSED whose SECOND send drops is "may or may not have completed", not "unavailable"', async () => {
    const t1 = fakeTransport({ failSend: refused() });
    const t2 = fakeTransport({ failSend: reset() });
    const h = harness({ transports: [t1, t2], reacquire: async () => connection('second') });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 5 });
    await settle();
    const text = h.stdio.sent[0].error.message;
    assert.match(text, /^airtable-user-mcp: the shared daemon went away while "create_records" was running, so it may or may not have completed\./);
    assert.ok(!/unavailable|manage_daemon/.test(text), text);
  });

  it('the same for a 401 resend that then drops', async () => {
    const t1 = fakeTransport({ failSend: httpError(401) });
    const t2 = fakeTransport({ failSend: reset() });
    const h = harness({ transports: [t1, t2], reacquire: async () => connection('second') });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 5 });
    await settle();
    assert.match(h.stdio.sent[0].error.message, /may or may not have completed/);
  });

  it('a resend that fails with ECONNREFUSED again proves non-delivery: the plain "unavailable" text is right', async () => {
    const t1 = fakeTransport({ failSend: refused() });
    const t2 = fakeTransport({ failSend: refused() });
    const h = harness({ transports: [t1, t2], reacquire: async () => connection('second') });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 5 });
    await settle();
    assert.match(h.stdio.sent[0].error.message, /is unavailable/);
  });

  it('a resent tools/call that the daemon answers with HTTP 500 gets the HTTP answer, not "went away"', async () => {
    const t1 = fakeTransport({ failSend: refused() });
    const t2 = fakeTransport({ failSend: httpError(500) });
    const h = harness({ transports: [t1, t2], reacquire: async () => connection('second') });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 5 });
    await settle();
    assert.match(h.stdio.sent[0].error.message, /answered HTTP 500/);
  });

  it('a Stop pressed while a write was running: still "may or may not have completed", with the stop as the cause', async () => {
    const t1 = fakeTransport({ failSend: reset() });
    const stopped = Object.assign(new Error('the shared daemon was stopped on purpose (from the editor extension). Ask the user before starting it again. ' + TO_START), { code: 'DAEMON_STOPPED' });
    const h = harness({ transports: [t1], reacquire: async () => { throw stopped; } });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 3 });
    await settle();
    const text = h.stdio.sent[0].error.message;
    assert.match(text, /^airtable-user-mcp: the shared daemon went away while "create_records" was running, so it may or may not have completed\. The connection could not be restored \(the shared daemon was stopped on purpose/);
    assert.match(text, /check the result before calling it again\.$/);
  });

  it('a DAEMON_STOPPED for a plain request is sent alone, without "or restart this MCP server"', async () => {
    const t1 = fakeTransport({ failSend: refused() });
    const msg = 'the shared daemon was stopped on purpose (with the CLI (daemon stop)). Ask the user before starting it again. ' + TO_START;
    const h = harness({ transports: [t1], reacquire: async () => { throw Object.assign(new Error(msg), { code: 'DAEMON_STOPPED' }); } });
    await h.proxy.start();
    h.stdio.onmessage({ ...LIST, id: 1 });
    await settle();
    assert.equal(h.stdio.sent[0].error.message, 'airtable-user-mcp: ' + msg);
  });

  it('any request + HTTP 500: -32000 with the status, no reacquire, transport kept, and another in-flight request on it completes', async () => {
    const t1 = fakeTransport();
    let release;
    const gate = new Promise((r) => { release = r; });
    t1.behavior = async (msg) => {
      if (msg.id === 1) throw httpError(500, 'x'.repeat(500));
      if (msg.id === 2) await gate;
    };
    const h = harness({ transports: [t1], reacquire: async () => assert.fail('a healthy daemon must not trigger recovery') });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 2 });
    h.stdio.onmessage({ ...CALL, id: 1 });
    await settle();
    const err = h.stdio.sent.find((m) => m.id === 1);
    assert.equal(err.error.code, -32000);
    assert.match(err.error.message, /HTTP 500/);
    assert.ok(err.error.message.length < 400, 'the daemon body is cut');
    assert.equal(t1.closed, false);
    release();
    await settle();
    assert.deepEqual(h.stdio.sent.find((m) => m.id === 2), { jsonrpc: '2.0', id: 2, result: { from: 'first' } });
  });

  it('HTTP 401 reconnects and resends, even a tools/call', async () => {
    const t1 = fakeTransport({ failSend: httpError(401) });
    const t2 = fakeTransport();
    const h = harness({ transports: [t1, t2], reacquire: async () => connection('second') });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 6 });
    await settle();
    assert.deepEqual(t2.sent.map((m) => m.id), [6]);
  });

  it('one failed send does not abort the others: the old transport is retired, answers its in-flight call, and is closed only afterwards', async () => {
    const t1 = fakeTransport();
    let release;
    const gate = new Promise((r) => { release = r; });
    t1.behavior = async (msg) => {
      if (msg.id === 1) throw reset();
      if (msg.id === 2) await gate;
    };
    const t2 = fakeTransport();
    let calls = 0;
    const h = harness({ transports: [t1, t2], reacquire: async () => { calls++; return connection('second'); } });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 2 }); // slow, in flight on t1
    h.stdio.onmessage({ ...LIST, id: 1 }); // fails, triggers recovery
    await settle();
    assert.equal(calls, 1);
    assert.deepEqual(t2.sent.map((m) => m.id), [1], 'the safe request moved to the new transport');
    assert.equal(t1.closed, false, 'still has a call in flight');
    release();
    await settle();
    assert.deepEqual(h.stdio.sent.find((m) => m.id === 2), { jsonrpc: '2.0', id: 2, result: { from: 'first' } }, 'reply arrived on the retired transport');
    assert.equal(t1.closed, true, 'closed once its last call finished');
    assert.ok(!h.stdio.sent.some((m) => m.error), 'nobody was told the daemon went away');
  });

  it('an old transport with nothing in flight is closed at once on recovery', async () => {
    const t1 = fakeTransport({ failSend: reset() });
    const t2 = fakeTransport();
    const h = harness({ transports: [t1, t2], reacquire: async () => connection('second') });
    await h.proxy.start();
    h.stdio.onmessage({ ...LIST, id: 1 });
    await settle();
    assert.equal(t1.closed, true);
  });

  it('stdio closing closes a retired transport that still has a call in flight', async () => {
    const t1 = fakeTransport();
    t1.behavior = async (msg) => {
      if (msg.id === 1) throw reset();
      if (msg.id === 2) await new Promise(() => {});
    };
    const t2 = fakeTransport();
    const h = harness({ transports: [t1, t2], reacquire: async () => connection('second') });
    await h.proxy.start();
    h.stdio.onmessage({ ...CALL, id: 2 });
    h.stdio.onmessage({ ...LIST, id: 1 });
    await settle();
    assert.equal(t1.closed, false);
    await h.stdio.close();
    await settle();
    assert.equal(t1.closed, true);
    assert.equal(t2.closed, true);
  });

  it('a send that fails on the first transport AFTER recovery finished is resent on the new one without a second reacquire', async () => {
    const t1 = fakeTransport();
    let release;
    const gate = new Promise((r) => { release = r; });
    t1.behavior = async (msg) => {
      if (msg.id === 1) throw reset();
      if (msg.id === 2) { await gate; throw reset(); }
    };
    const t2 = fakeTransport();
    let calls = 0;
    const h = harness({ transports: [t1, t2], reacquire: async () => { calls++; return connection('second'); } });
    await h.proxy.start();
    h.stdio.onmessage({ ...LIST, id: 1 });
    h.stdio.onmessage({ ...LIST, id: 2 });
    await settle();
    assert.equal(calls, 1);
    release();
    await settle();
    assert.equal(calls, 1, 'recovery already happened');
    assert.deepEqual(t2.sent.map((m) => m.id).sort(), [1, 2]);
  });

  it('a manage_daemon start that joins a recovery refused with DAEMON_STOPPED runs its own recovery', async () => {
    const t1 = fakeTransport({ failSend: refused() });
    const t2 = fakeTransport();
    const seen = [];
    const h = harness({
      transports: [t1, t2],
      reacquire: async (msg) => {
        seen.push(msg.id);
        await settle();
        if (msg.params?.name === 'manage_daemon') return connection('second');
        throw Object.assign(new Error('the shared daemon was stopped on purpose (with manage_daemon action="stop"). Ask the user before starting it again. ' + TO_START), { code: 'DAEMON_STOPPED' });
      },
    });
    await h.proxy.start();
    h.stdio.onmessage({ ...LIST, id: 1 });
    h.stdio.onmessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'manage_daemon', arguments: { action: 'start' } } });
    for (let i = 0; i < 6; i++) await settle();
    assert.deepEqual(seen, [1, 2]);
    assert.match(h.stdio.sent.find((m) => m.id === 1).error.message, /stopped on purpose/);
    assert.deepEqual(h.stdio.sent.find((m) => m.id === 2), { jsonrpc: '2.0', id: 2, result: { from: 'second' } });
  });
});

describe('createDaemonProxy: a manage_daemon start the gate refuses', () => {
  const stoppedErr = () => Object.assign(new Error('the shared daemon was stopped on purpose (with manage_daemon action="stop"). Ask the user before starting it again. ' + TO_START), { code: 'DAEMON_STOPPED' });
  const startMsg = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'manage_daemon', arguments: { action: 'start' } } };

  it('does not get its own second recovery when explicitStartAllowed says no', async () => {
    const t1 = fakeTransport({ failSend: refused() });
    const seen = [];
    const h = harness({
      transports: [t1],
      explicitStartAllowed: () => false,
      reacquire: async (msg) => { seen.push(msg.id); throw stoppedErr(); },
    });
    await h.proxy.start();
    h.stdio.onmessage(startMsg);
    for (let i = 0; i < 6; i++) await settle();
    assert.deepEqual(seen, [2], 'one recovery, refused, no retry as an explicit start');
    const reply = h.stdio.sent.find((m) => m.id === 2);
    assert.equal(reply.error.code, -32000);
    assert.equal(reply.error.message, 'airtable-user-mcp: ' + stoppedErr().message);
  });

  it('keeps today\'s second recovery when explicitStartAllowed says yes', async () => {
    const t1 = fakeTransport({ failSend: refused() });
    const t2 = fakeTransport();
    const seen = [];
    const h = harness({
      transports: [t1, t2],
      explicitStartAllowed: async () => true,
      reacquire: async (msg) => {
        seen.push(msg.id);
        if (seen.length === 1) throw stoppedErr();
        return connection('second');
      },
    });
    await h.proxy.start();
    h.stdio.onmessage(startMsg);
    for (let i = 0; i < 6; i++) await settle();
    assert.deepEqual(seen, [2, 2]);
    assert.deepEqual(h.stdio.sent.find((m) => m.id === 2), { jsonrpc: '2.0', id: 2, result: { from: 'second' } });
  });
});

describe('createDaemonProxy: drain, logging', () => {
  it('drain() resolves only once messages being handled have been answered', async () => {
    const t1 = fakeTransport();
    let release;
    t1.behavior = () => new Promise((r) => { release = r; });
    const h = harness({ transports: [t1], reacquire: async () => assert.fail('no recovery') });
    await h.proxy.start();
    await h.proxy.drain(); // nothing in flight: immediate
    h.stdio.onmessage({ ...LIST, id: 1 });
    let drained = false;
    const p = h.proxy.drain().then(() => { drained = true; });
    await settle();
    assert.equal(drained, false);
    release();
    await p;
    assert.deepEqual(h.stdio.sent, [{ jsonrpc: '2.0', id: 1, result: { from: 'first' } }]);
  });

  it('stdio.onerror logs only the error name and code, never its message (a JSON parse error quotes the input)', async () => {
    const t1 = fakeTransport();
    const h = harness({ transports: [t1], reacquire: async () => assert.fail('no recovery') });
    await h.proxy.start();
    h.stdio.onerror(Object.assign(new SyntaxError('Unexpected token PARSE-MARKER in JSON at position 3'), { code: 'E_PARSE' }));
    assert.ok(h.logs.length > 0);
    for (const line of h.logs) assert.ok(!line.includes('PARSE-MARKER'), line);
    assert.match(h.logs.join('\n'), /SyntaxError/);
  });

  it('a daemon error body that reaches a log line or a reply is cut to 200 characters', async () => {
    const t1 = fakeTransport({ failSend: httpError(500, 'B'.repeat(1000)) });
    const h = harness({ transports: [t1], reacquire: async () => assert.fail('no recovery') });
    await h.proxy.start();
    h.stdio.onmessage({ ...LIST, id: 1 });
    await settle();
    t1.onerror?.(httpError(502, 'C'.repeat(1000)));
    for (const line of h.logs) assert.ok(line.length < 400, `log line too long: ${line.length}`);
    assert.ok(!h.stdio.sent[0].error.message.includes('B'.repeat(250)));
  });

  it('scrub redacts every token the proxy has ever held, not only the current one', async () => {
    const TOKEN2 = 'tok-SECOND-ffffffffffffffff';
    const t1 = fakeTransport();
    let release;
    const gate = new Promise((r) => { release = r; });
    t1.behavior = async (msg) => {
      if (msg.id === 1) throw reset();
      if (msg.id === 2) { await gate; throw new Error(`socket hang up (Bearer ${TOKEN})`); }
    };
    const t2 = fakeTransport();
    let calls = 0;
    const h = harness({ transports: [t1, t2], reacquire: async () => { calls++; return connection('second', TOKEN2); } });
    await h.proxy.start();
    h.stdio.onmessage({ ...LIST, id: 1 });
    h.stdio.onmessage({ ...LIST, id: 2 });
    await settle();
    release();
    await settle();
    assert.equal(calls, 1);
    const all = h.logs.join('\n') + JSON.stringify(h.stdio.sent);
    assert.ok(!all.includes(TOKEN), 'first token leaked after the switch');
    assert.ok(!all.includes(TOKEN2));
    assert.ok(h.logs.some((l) => l.includes('socket hang up')), 'the failure was logged (redacted)');
  });

  it('a cause ending in "." does not produce ".)." in the -32000 text', async () => {
    const t1 = fakeTransport({ failSend: refused() });
    const h = harness({ transports: [t1], reacquire: async () => { throw new Error('Timed out waiting for daemon startup in /x.'); } });
    await h.proxy.start();
    h.stdio.onmessage({ ...LIST, id: 1 });
    await settle();
    assert.ok(!h.stdio.sent[0].error.message.includes('.).'), h.stdio.sent[0].error.message);
    assert.match(h.stdio.sent[0].error.message, /startup in \/x\)\. Restart this MCP server, or call manage_daemon/);
  });
});

describe('forwardToolCall: what may be said about a call that was sent', () => {
  it('only ECONNREFUSED (err.code or err.cause.code) may say "could not reach the daemon"', async () => {
    for (const failure of [refused(), Object.assign(new Error('x'), { code: 'ECONNREFUSED' })]) {
      await assert.rejects(
        () => forwardToolCall({ daemon: connection('9'), name: 'create_records', args: {}, fetchImpl: async () => { throw failure; } }),
        (err) => /could not reach the daemon/.test(err.message) && !err.message.includes(TOKEN),
      );
    }
  });

  it('a reset, "terminated", a header timeout or an abort says the call may or may not have completed', async () => {
    const failures = [
      reset(),
      Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('h'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) }),
      aborted(),
    ];
    for (const failure of failures) {
      await assert.rejects(
        () => forwardToolCall({ daemon: connection('9'), name: 'create_records', args: {}, fetchImpl: async () => { throw failure; } }),
        (err) => {
          assert.equal(err.message, 'the connection to the daemon dropped while create_records was running, so it may or may not have completed');
          assert.equal(err.code, 'DAEMON_CALL_UNCERTAIN');
          return true;
        },
      );
    }
  });

  it('a body that is cut off while being read is the same uncertain error', async () => {
    await assert.rejects(
      () => forwardToolCall({
        daemon: connection('9'), name: 't', args: {},
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => { throw reset(); } }),
      }),
      (err) => err.code === 'DAEMON_CALL_UNCERTAIN',
    );
  });

  it('no abort signal is passed: the call is bounded by fetch\'s own response-header timeout', async () => {
    let init;
    await forwardToolCall({
      daemon: connection('9'), name: 't', args: {},
      fetchImpl: async (_u, i) => { init = i; return fakeFetch({ body: { jsonrpc: '2.0', id: 1, result: {} } })(_u, i); },
    });
    assert.equal(init.signal, undefined);
  });
});

describe('forwardFailureText (what the in-process catch returns)', () => {
  const original = 'DIRECT_LOGIN_CREDENTIALS_MISSING: needs an email + password.';

  it('a call that was never delivered keeps the original error and appends why the daemon was not used', () => {
    const e = new Error('could not reach the daemon at http://127.0.0.1:9 (connect ECONNREFUSED)');
    assert.equal(
      forwardFailureText('list_tables', original, e),
      'Error in list_tables: DIRECT_LOGIN_CREDENTIALS_MISSING: needs an email + password. (Tried the shared daemon instead: could not reach the daemon at http://127.0.0.1:9 (connect ECONNREFUSED).)',
    );
  });

  it('a daemon stopped on purpose leads with the real reason, whole, and drops the missing-credentials advice', () => {
    const stopped = Object.assign(
      new Error('the shared daemon was stopped on purpose (with the CLI (daemon stop), at 2026-12-10T09:30:00.000Z). Ask the user before starting it again. ' + TO_START),
      { code: 'DAEMON_STOPPED' },
    );
    assert.equal(
      forwardFailureText('list_tables', original, stopped),
      'Error in list_tables: the shared daemon was stopped on purpose (with the CLI (daemon stop), at 2026-12-10T09:30:00.000Z). Ask the user before starting it again. ' + TO_START + ' (This server found no credentials of its own either.)',
    );
    assert.ok(!forwardFailureText('list_tables', original, stopped).includes('DIRECT_LOGIN_CREDENTIALS_MISSING'));
  });

  it('an uncertain call leads with that, so the text cannot be read as "nothing ran"', () => {
    const e = Object.assign(new Error('the connection to the daemon dropped while create_records was running, so it may or may not have completed'), { code: 'DAEMON_CALL_UNCERTAIN' });
    const text = forwardFailureText('create_records', original, e);
    assert.match(text, /^Error in create_records: the connection to the daemon dropped while create_records was running, so it may or may not have completed\. Check the result before calling it again\./);
    assert.ok(text.endsWith(`(This process had first failed with: ${original})`));
    assert.ok(!/Tried the shared daemon instead/.test(text));
  });
});
