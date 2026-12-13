/**
 * Everything the stdio entry point needs to live next to the shared daemon:
 * find or start one (`reacquireDaemon`), pipe stdio to it and keep piping across
 * a daemon restart (`createDaemonProxy`), and hand a single tool call to it from
 * an in-process server that cannot serve that call itself (`forwardToolCall`).
 *
 * Kept free of process-level side effects so it can be tested with fakes. The
 * heavy daemon modules are imported lazily, and only when a dependency is not
 * injected: a process that only proxies must not load the in-process server.
 */
import { readStopSentinel as realReadStopSentinel, clearStopSentinel as realClearStopSentinel } from './stop-sentinel.js';
import { sessionCacheMode } from '../session-cache.js';

const oneLine = (value) => String(value ?? '').trim().replace(/\r?\n/g, ' | ');

/**
 * The ONE stderr line an attaching client writes when its own configuration is not the one that will be used:
 * attaching makes this process a pipe, so every call runs under the DAEMON's environment and the client's own
 * AIRTABLE_AUTH_MODE, AIRTABLE_HTTP_CLIENT and AIRTABLE_SESSION_CACHE are void. Only keys the daemon's health
 * actually returned are compared (an older daemon reports undefined: unknown is not a mismatch), and
 * `sessionCache` only when the daemon reported its `authMode` as `direct-login` (the other modes ignore the
 * switch). Returns the line (with its newline) or null.
 */
export function attachMismatchLine({ daemon, env = process.env }) {
  const mine = {
    authMode: (env.AIRTABLE_AUTH_MODE || 'browser').toLowerCase(),
    httpClient: env.AIRTABLE_HTTP_CLIENT || 'fetch',
  };
  const theirs = daemon?.health ?? {};
  if (theirs.authMode === 'direct-login' && theirs.sessionCache !== undefined) mine.sessionCache = sessionCacheMode(env);
  const differing = Object.keys(mine).filter((k) => theirs[k] !== undefined && theirs[k] !== mine[k]);
  if (!differing.length) return null;
  return (
    `[airtable-mcp] attached to the daemon already running at pid ${daemon.pid} (port ${daemon.port}); ` +
    `it was started with a different configuration, and ITS settings apply, not this client's: ` +
    differing.map((k) => `${k}=${theirs[k]} (you configured ${mine[k]})`).join(', ') +
    `. Daemon configDir=${theirs.configDir ?? 'unknown'}. ` +
    `To run under your own settings instead, set AIRTABLE_NO_DAEMON=1 for this client, ` +
    `or stop the daemon (\`npx airtable-user-mcp daemon stop\`) and let it restart from your env.\n`
  );
}

/** True for a `tools/call manage_daemon {action: start|restart}` request. */
function isDaemonStartRequest(msg) {
  if (!msg || msg.method !== 'tools/call') return false;
  const params = msg.params;
  return params?.name === 'manage_daemon' && ['start', 'restart'].includes(params?.arguments?.action);
}

/**
 * Does this request count as an EXPLICIT start (one that may lift a deliberate stop)?
 * Only a `manage_daemon` start/restart that the tool gate will actually let run: the
 * proxy acts on such a request BEFORE any gate sees it, so without this a model in a
 * profile without the "daemon" category (where the call is refused) could still undo
 * the user's Stop. `allowed` is the caller's answer to "would the gate let a control
 * action of manage_daemon run right now?" (absent: yes, which keeps every existing
 * caller's behaviour). A check that throws counts as "no": a start is a mutation.
 */
async function isExplicitStart(msg, allowed) {
  if (!isDaemonStartRequest(msg)) return false;
  if (typeof allowed !== 'function') return true;
  try {
    return (await allowed()) === true;
  } catch {
    return false;
  }
}

/** Who stopped the daemon, worded from the sentinel's `by`. */
export function describeStopper(by) {
  return by === 'extension' ? 'from the editor extension'
    : by === 'cli' ? 'with the CLI (daemon stop)'
    : by === 'manage_daemon' ? 'with manage_daemon action="stop"'
    : `by: ${by ?? 'unknown'}`;
}

/** The error for "a person stopped the daemon on purpose", worded from who wrote the sentinel and when. */
function stoppedError(record) {
  const at = typeof record?.stoppedAt === 'string' && record.stoppedAt ? `, at ${record.stoppedAt}` : '';
  const err = new Error(
    `the shared daemon was stopped on purpose (${describeStopper(record?.by)}${at}). Ask the user before starting it again. To start it: manage_daemon with action="start" (needs the "daemon" tool category), the Start button in the editor's Airtable dashboard, or \`npx airtable-user-mcp daemon start\`.`,
  );
  err.code = 'DAEMON_STOPPED';
  return err;
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One rule for "may I have a daemon?".
 *
 * A healthy daemon is always returned (it outranks a record of a past stop). With
 * none, a stop sentinel means a person stopped it on purpose, so nothing here may
 * quietly start another, unless this very call is the one asking for a start.
 * Otherwise one is started. ensureDaemon's errors (DAEMON_SPAWN_FAILED,
 * DAEMON_START_TIMEOUT, DAEMON_ENTRY_NOT_FOUND) carry the real cause and are not
 * rewrapped.
 *
 * `explicitStartAllowed` (optional, sync or async, returns a boolean): a `manage_daemon`
 * start/restart message counts as an explicit start only when this returns true; absent
 * means it does. When it returns false the message is handled like any other: with a stop
 * on record and no healthy daemon it is answered DAEMON_STOPPED, the sentinel stays and
 * nothing is spawned.
 *
 * `waitForOtherMs` (default 0): when a daemon VANISHES under an attached client the
 * likeliest cause is that someone is restarting it (the extension stops it, waits,
 * and spawns its own with the right settings and port). A spawn from here would use
 * this client's launch-time environment and could win the lock, so poll for that long
 * for someone else's daemon before starting one.
 * ponytail: a fixed five-second courtesy wait (the caller picks the number);
 * upgrade path is the extension announcing a restart in the lockfile.
 */
export async function reacquireDaemon({ configDir, msg = null, waitForOtherMs = 0, explicitStartAllowed, deps = {} }) {
  let { getDaemonStatus, ensureDaemon, spawnDaemon } = deps;
  if (!getDaemonStatus || !ensureDaemon || !spawnDaemon) {
    const launcher = await import('./launcher.js');
    getDaemonStatus ??= launcher.getDaemonStatus;
    ensureDaemon ??= launcher.ensureDaemon;
    spawnDaemon ??= launcher.spawnDetachedDaemon;
  }
  const readStopSentinel = deps.readStopSentinel ?? realReadStopSentinel;
  const clearStopSentinel = deps.clearStopSentinel ?? realClearStopSentinel;
  const sleep = deps.sleep ?? realSleep;
  const isHealthy = (status) => Boolean(status?.running && status?.healthy);

  const explicitStart = await isExplicitStart(msg, explicitStartAllowed);
  let status = await getDaemonStatus({ configDir });

  if (!isHealthy(status)) {
    // A deliberate stop is answered at once: waiting first would make every call after
    // a Stop take the whole courtesy wait to be refused, and an explicit start has
    // nothing to wait for.
    const record = readStopSentinel({ configDir });
    if (record) {
      if (!explicitStart) throw stoppedError(record);
      clearStopSentinel({ configDir });
    } else if (!explicitStart) {
      for (let polls = Math.ceil(waitForOtherMs / 250); polls > 0 && !isHealthy(status); polls--) {
        await sleep(250);
        status = await getDaemonStatus({ configDir });
        // Someone stopped it while we waited: that ends the wait.
        const stopped = isHealthy(status) ? null : readStopSentinel({ configDir });
        if (stopped) throw stoppedError(stopped);
      }
    }
  }

  return await ensureDaemon({
    configDir,
    startTimeoutMs: 15_000,
    // ensureDaemon may spawn a poll after the check above; a Stop that lands in that
    // gap must still win, so look again at the last moment.
    spawnDaemon: async (opts) => {
      if (!explicitStart) {
        const record = readStopSentinel({ configDir });
        if (record) throw stoppedError(record);
      }
      return await spawnDaemon(opts);
    },
  });
}

/** Cut text to one line and at most 200 characters (a daemon's HTTP body, an error quoting input). */
const brief = (value, max = 200) => {
  const line = oneLine(value);
  return line.length > max ? line.slice(0, max) + '...' : line;
};

/** A reply the proxy wants the client to read verbatim (already a complete sentence). */
class ProxyReply extends Error {}

/** Status of an answer the daemon actually gave, from the SDK's StreamableHTTPError (`.code` = HTTP status; -1 = bad content type). */
function answeredStatus(err) {
  const code = err?.code;
  if (typeof code !== 'number') return null;
  // An AbortError is a DOMException whose numeric code is 20: that is not a status.
  if (code >= 100 && code <= 599) return code;
  if (code === -1) return -1;
  return null;
}

function errorCodes(err) {
  const out = [];
  const seen = new Set();
  const walk = (e, depth) => {
    if (!e || typeof e !== 'object' || seen.has(e) || depth > 4) return;
    seen.add(e);
    if (typeof e.code === 'string') out.push(e.code);
    walk(e.cause, depth + 1);
    for (const inner of e.errors ?? []) walk(inner, depth + 1);
  };
  walk(err, 0);
  return out;
}

/**
 * What to do after `send()` to the daemon failed.
 *
 * Probed against the installed SDK + undici: a refused connection is
 * `TypeError('fetch failed')` with `cause.code === 'ECONNREFUSED'`; a drop mid-response
 * is `TypeError('terminated')` (cause `UND_ERR_SOCKET`) or `fetch failed` with cause
 * `ECONNRESET`; an aborted request is an `AbortError`; an HTTP error is a plain Error
 * whose numeric `.code` is the status (`StreamableHTTPError`).
 *
 *  - HTTP status (not 401): the daemon is alive and answered; reconnecting would abort
 *    every other request on a healthy transport. Answer this one request only.
 *  - 401: the token was rotated; rejected before running, so it is safe to resend.
 *  - 503: a daemon that is shutting down refuses `/mcp` requests WITHOUT executing them,
 *    so, like 401, the request never ran and is safe to resend to the next daemon
 *    (recovery's wait and sentinel logic then decide what happens).
 *  - No status: the connection is gone. A message that never reached the daemon
 *    (ECONNREFUSED) or that is safe to repeat is resent; a tools/call that may have been
 *    running is not, because it could run twice (duplicate records).
 *
 * ponytail: the proxy cannot know which tools are read-only, so every tools/call is
 * treated as non-repeatable. Upgrade path: cache `readOnlyHint` from tools/list and
 * resend those.
 */
export function classifySendFailure(err, msg) {
  const status = answeredStatus(err);
  if (status !== null) {
    return status === 401 || status === 503 ? { reconnect: true, resend: true } : { reconnect: false, resend: false };
  }
  const neverReceived = errorCodes(err).includes('ECONNREFUSED');
  const repeatable = msg?.method !== 'tools/call';
  return { reconnect: true, resend: repeatable || neverReceived };
}

/**
 * A pipe from an MCP client's stdio to the daemon that reconnects.
 *
 * The daemon restarts when the user or the extension restarts it (a settings
 * change, `manage_daemon restart`), or when it crashes.
 * Its /mcp route is stateless (no session id), so a client can be pointed at a
 * new daemon without a new `initialize`; the proxy only has to notice that a send
 * failed, find the new daemon, and (when that is safe, see classifySendFailure) resend.
 *
 * @param {object} p
 * @param {object} p.stdio      StdioServerTransport-shaped
 * @param {object} p.daemon     initial daemon connection
 * @param {(daemon: object) => object} p.connect  builds an (unstarted) HTTP transport
 * @param {(msg: object) => Promise<object>} p.reacquire  returns a daemon connection
 * @param {() => boolean | Promise<boolean>} [p.explicitStartAllowed]  the same test `reacquire` applies
 *   to a manage_daemon start/restart (see reacquireDaemon); absent = allowed
 * @param {(line: string) => void} [p.log]
 * @returns {{ start(): Promise<void>, drain(): Promise<void>, closed: Promise<void> }}
 */
export function createDaemonProxy({ stdio, daemon, connect, reacquire, explicitStartAllowed, log = () => {} }) {
  // Each daemon transport is an entry { t, inflight, retired }. A transport that a
  // recovery replaced is RETIRED, not closed: closing aborts every other fetch on it,
  // so one failed send (a rotated token, one slow call) would tell healthy in-flight
  // calls the daemon "went away". It is closed when its last send finishes.
  let transport = null; // the current entry
  const entries = new Set();
  let recovery = null;
  const tokens = new Set();
  if (daemon?.bearerToken) tokens.add(daemon.bearerToken);
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  // Messages (and their replies on stdout) still being handled; see drain().
  let busy = 0;
  let idleWaiters = [];
  const enter = () => { busy++; };
  const leave = () => {
    if (--busy === 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const wake of waiters) wake();
    }
  };

  // No bearer token the proxy has EVER held may reach a log line or a reply, whatever
  // an error message from fetch / the SDK happens to quote (a stale transport's late
  // error can quote the token from before a recovery). Anything that can carry a
  // daemon response body or quoted input is also cut short.
  const scrub = (text, max = 200) => {
    let out = brief(text, max);
    for (const token of tokens) out = out.split(token).join('[redacted]');
    return out;
  };
  const say = (line) => { try { log(scrub(line)); } catch { /* logging must never break the pipe */ } };

  const closeEntry = async (entry) => {
    entries.delete(entry);
    entry.t.onmessage = entry.t.onclose = entry.t.onerror = undefined; // quiet close
    try { await entry.t.close(); } catch { /* it is already broken */ }
  };

  async function open(conn) {
    if (conn?.bearerToken) tokens.add(conn.bearerToken);
    const t = connect(conn);
    const entry = { t, inflight: 0, retired: false };
    t.onmessage = (msg) => {
      // A retired transport still answers the calls it has in flight.
      if (entry !== transport && !(entry.retired && entry.inflight > 0)) return;
      enter();
      stdio.send(msg)
        .catch((err) => say(`[airtable-mcp] could not write to the client: ${err?.message ?? err}`))
        .finally(leave);
    };
    // The daemon going away is not the end of this process: recovery happens on
    // the next send, which is the first moment anyone needs the daemon again.
    t.onclose = () => { if (entry === transport) say('[airtable-mcp] connection to the shared daemon closed; will reconnect on the next request.'); };
    t.onerror = (err) => { if (entry === transport) say(`[airtable-mcp] shared daemon transport error: ${err?.message ?? err}`); };
    await t.start();
    entries.add(entry);
    transport = entry;
    return entry;
  }

  async function sendOn(entry, msg) {
    entry.inflight++;
    try {
      await entry.t.send(msg);
    } finally {
      entry.inflight--;
      if (entry.retired && entry.inflight === 0) await closeEntry(entry);
    }
  }

  // Single flight: a burst of failed sends shares ONE reacquire.
  function recover(msg) {
    if (!recovery) {
      recovery = (async () => {
        const old = transport;
        transport = null;
        if (old) {
          old.retired = true;
          if (old.inflight === 0) await closeEntry(old);
        }
        const conn = await reacquire(msg);
        await open(conn);
        say('[airtable-mcp] reconnected to the shared daemon.');
      })().finally(() => { recovery = null; });
    }
    return recovery;
  }

  // A manage_daemon start/restart that joined a recovery begun by ANOTHER message was
  // refused on that message's account (a deliberate stop); it is the one request
  // allowed to lift the stop, so it gets its own recovery.
  async function recoverFor(msg) {
    try {
      await recover(msg);
    } catch (err) {
      if (err?.code === 'DAEMON_STOPPED' && await isExplicitStart(msg, explicitStartAllowed)) await recover(msg);
      else throw err;
    }
  }

  async function deliver(msg) {
    const used = transport;
    let verdict = { reconnect: true, resend: true }; // no transport: nothing was sent
    if (used) {
      try {
        await sendOn(used, msg);
        return;
      } catch (err) {
        verdict = classifySendFailure(err, msg);
        if (!verdict.reconnect) throw answeredReply(err);
        say(`[airtable-mcp] send to the shared daemon failed (${err?.message ?? err}); reconnecting.`);
      }
    }
    // Another send may already have replaced the transport this one failed on;
    // then the right move is no second recovery.
    let recoveryError = null;
    if (transport === used || transport === null) {
      try {
        await recoverFor(msg);
      } catch (err) {
        if (verdict.resend) throw err;
        recoveryError = err;
      }
    }
    if (!verdict.resend) throw uncertainReply(msg, recoveryError);
    if (!transport) throw new Error('no connection to the shared daemon');
    try {
      await sendOn(transport, msg); // resend ONCE; a second failure is reported, not retried
    } catch (err) {
      // The resend reached the NEW daemon unless the failure proves otherwise, so a
      // tools/call may have run there: never answer "unavailable, start it" for that.
      const again = classifySendFailure(err, msg);
      if (!again.reconnect) throw answeredReply(err);
      if (msg?.method === 'tools/call' && !again.resend) throw uncertainReply(msg, err);
      throw err;
    }
  }

  // The call may have run. Whatever happened to the recovery, the client must never
  // read "unavailable, start it" here: the model would start the daemon and repeat
  // a write that already reached Airtable.
  function uncertainReply(msg, failure) {
    const tool = msg?.params?.name ?? 'the tool';
    const second = failure
      ? `The connection could not be restored (${(failure.code === 'DAEMON_STOPPED' ? scrub(failure.message, 400) : scrub(failure.message)).replace(/\.$/, '')}); check the result before calling it again.`
      : 'The connection is restored for the next call; check the result before calling it again.';
    return new ProxyReply(
      `airtable-user-mcp: the shared daemon went away while "${tool}" was running, so it may or may not have completed. ${second}`,
    );
  }

  function answeredReply(err) {
    say(`[airtable-mcp] the shared daemon rejected a request: ${err?.message ?? err}`);
    const status = answeredStatus(err);
    return new ProxyReply(
      `airtable-user-mcp: the shared daemon answered ${status > 0 ? `HTTP ${status}` : 'with an unexpected response'} (${scrub(err?.message ?? err).replace(/\.$/, '')}).`,
    );
  }

  async function handle(msg) {
    try {
      await deliver(msg);
    } catch (err) {
      const isReply = err instanceof ProxyReply;
      const cause = scrub(err?.message ?? err);
      if (!isReply) say(`[airtable-mcp] shared daemon unavailable: ${cause}`);
      if (msg && msg.id !== undefined && msg.id !== null && msg.method !== undefined) {
        await stdio.send({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32000,
            message: isReply
              ? err.message
              : err?.code === 'DAEMON_STOPPED'
                // The text already says what to do (ask the user); "restart this MCP
                // server" would repeat the advice and does not help (it serves in-process).
                ? `airtable-user-mcp: ${scrub(err.message, 1000)}`
                : `airtable-user-mcp: the shared daemon is unavailable (${cause.replace(/\.$/, '')}). ` +
                'Restart this MCP server, or call manage_daemon with action="start" (needs the "daemon" tool category).',
          },
        }).catch(() => {});
      }
      // A notification has no one to answer to: dropped.
    }
  }

  return {
    closed,
    /**
     * Resolves when every message handed to the proxy has been answered (and the
     * answer written). Call before closing stdio so a client that half-closes its
     * stdin right after its requests still gets every reply.
     * ponytail: capped at 5 minutes so a daemon that accepts a request and never
     * answers cannot keep this process alive forever; upgrade path is a per-request
     * deadline that answers the client with an error instead.
     */
    drain() {
      if (busy === 0) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(done, 5 * 60_000);
        idleWaiters.push(done);
      });
    },
    async start() {
      // The HTTP side first: if it cannot be built, stdin has not been touched and
      // the caller may still serve in-process.
      await open(daemon);
      stdio.onmessage = (msg) => { enter(); handle(msg).finally(leave); };
      // Name and code only: a JSON parse error quotes the offending input.
      stdio.onerror = (err) => say(`[airtable-mcp] stdio error: ${err?.name ?? 'Error'}${err?.code ? ` ${err.code}` : ''}`);
      stdio.onclose = async () => {
        transport = null;
        await Promise.all([...entries].map((entry) => closeEntry(entry)));
        resolveClosed();
      };
      await stdio.start();
    },
  };
}

/**
 * Run ONE tool call on the daemon from a process that is serving in-process.
 * Returns the JSON-RPC `result` unchanged; anything else throws, naming the
 * status but never the bearer token.
 */
export async function forwardToolCall({ daemon, name, args, fetchImpl = fetch }) {
  // Only a refused connection proves the daemon never saw the request. Anything else
  // after it was sent (reset, "terminated", header timeout, abort) may have happened
  // while the tool was running, and the caller must not read that as "nothing ran".
  const failed = (err) => {
    if (errorCodes(err).includes('ECONNREFUSED')) {
      const message = String(err?.message ?? err);
      return new Error(`could not reach the daemon at ${daemon.url} (${daemon.bearerToken ? message.split(daemon.bearerToken).join('[redacted]') : message})`);
    }
    return Object.assign(
      new Error(`the connection to the daemon dropped while ${name} was running, so it may or may not have completed`),
      { code: 'DAEMON_CALL_UNCERTAIN' },
    );
  };
  let response;
  let raw;
  try {
    response = await fetchImpl(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon.bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'x-airtable-client-id': `stdio-forward-${process.pid}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      // No signal: the call is bounded by fetch's own five-minute response-header
      // timeout (the daemon sends headers only when the call completes).
    });
    if (response.ok) raw = await response.text();
  } catch (err) {
    throw failed(err);
  }

  if (!response.ok) {
    throw new Error(`the daemon answered HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''} for ${name}`);
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error(`the daemon answered ${name} with a body that is not JSON`);
  }
  if (payload?.error) {
    throw new Error(`the daemon rejected ${name}: ${brief(payload.error.message ?? JSON.stringify(payload.error))}`);
  }
  if (!payload || typeof payload !== 'object' || !('result' in payload)) {
    throw new Error(`the daemon answered ${name} with no result`);
  }
  return payload.result;
}

/**
 * The text the in-process catch returns when handing the call to the daemon failed.
 * A call that was never delivered keeps the original error and says why the daemon was
 * not used. A call that MAY have run leads with that instead: appended after
 * "CREDENTIALS_MISSING" it would read as "nothing ran" and invite a repeat.
 * A daemon stopped on purpose leads with that, whole: the long missing-credentials advice
 * would send the model to start a daemon a person stopped, so it is dropped.
 */
export function forwardFailureText(name, originalMessage, forwardErr) {
  if (forwardErr?.code === 'DAEMON_STOPPED') {
    return `Error in ${name}: ${oneLine(forwardErr.message)} (This server found no credentials of its own either.)`;
  }
  const cause = oneLine(forwardErr?.message ?? forwardErr).replace(/\.$/, '');
  if (forwardErr?.code === 'DAEMON_CALL_UNCERTAIN') {
    return `Error in ${name}: ${cause}. Check the result before calling it again. (This process had first failed with: ${originalMessage})`;
  }
  return `Error in ${name}: ${originalMessage} (Tried the shared daemon instead: ${cause}.)`;
}
