import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getHomeDir } from '../paths.js';
import { startDaemonServer } from './server.js';
import { acquire, getLockfilePath, isStale, read, release, replace } from './lockfile.js';
import { ensureToken, getTokenPath, readToken } from './token.js';
import { readTunnelSettings, writeTunnelSettings, getTunnelProvider } from './tunnel-providers/index.js';
import { clearStopSentinel, writeStopSentinel } from './stop-sentinel.js';
import { resolveServerVersion } from '../server-version.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The file `daemon start` is run from.
 *
 * Bundled (the shipped extension): esbuild inlines every module into ONE file,
 * so `import.meta.url` is `dist/mcp/index.mjs` for this module too and the
 * entry is that file itself. Source / npm: this module is `src/daemon/launcher.js`
 * and the entry is `src/index.js`. It used to return `../index.js` unchecked, which
 * in the bundle is a file that does not exist: the child died with
 * MODULE_NOT_FOUND and the parent waited out its whole start timeout.
 */
export function resolveCliEntry(selfUrl = import.meta.url, exists = existsSync) {
  const candidates = [
    fileURLToPath(new URL('./index.mjs', selfUrl)),
    fileURLToPath(new URL('../index.js', selfUrl)),
  ];
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  const err = new Error(`Cannot find the daemon entry point. Tried: ${candidates.join(', ')}`);
  err.code = 'DAEMON_ENTRY_NOT_FOUND';
  throw err;
}

async function probeHealth(record, options = {}) {
  if (!record.port || record.port <= 0) {
    return null;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 2_000);

  try {
    const response = await fetch(`http://127.0.0.1:${record.port}/daemon/health`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${record.bearerToken}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Authenticated loopback call to a daemon's own /daemon/* route, using the
 * bearer from its lockfile. Exported so `manage_daemon` can drive tunnel and
 * token administration through the SERVER's routes instead of reimplementing
 * them — `activeTunnel` and `currentToken` are closure state inside
 * startDaemonServer, and anything that mutates them from outside leaves the
 * running server holding a stale handle.
 */
export async function adminRequest(record, path, options) {
  const response = await fetch(`http://127.0.0.1:${record.port}${path}`, {
    method: options.method,
    headers: {
      Authorization: `Bearer ${record.bearerToken}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    // No daemon route redirects. Node's fetch would re-send the body of a 307/308 (a credential push
    // carries the password) to the `Location`, so a redirect is an error, never followed.
    redirect: 'error',
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Daemon admin request failed (${response.status}): ${detail || response.statusText}`);
  }

  if (response.status === 204) return null;
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) return await response.json();
  return await response.text().catch(() => null);
}

function toConnectionInfo(record, health) {
  return {
    pid: record.pid,
    uuid: record.uuid,
    port: record.port,
    url: `http://127.0.0.1:${record.port}`,
    bearerToken: record.bearerToken,
    version: record.version,
    startedAt: record.startedAt,
    tunnelUrl: record.tunnelUrl ?? null,
    // The /daemon/health payload we already fetched to decide "healthy". Passed
    // through rather than dropped so callers can read the daemon's EFFECTIVE
    // runtime config (authMode / httpClient / configDir) without a second
    // round-trip — the attach-proxy in index.js uses it to warn when the daemon
    // it is joining was configured differently than this client was.
    health: health ?? null,
  };
}

function isAddressInUseError(error) {
  if (!error || typeof error !== 'object') return false;
  return error.code === 'EADDRINUSE';
}

// A lockfile younger than this that does not parse is still being written.
const LOCK_WRITE_GRACE_MS = 5_000;

function classifyUnreadableLock(lockPath) {
  try {
    return Date.now() - statSync(lockPath).mtimeMs < LOCK_WRITE_GRACE_MS ? 'writing' : 'leftover';
  } catch {
    return 'gone';
  }
}

export async function getDaemonStatus(options = {}) {
  const configDir = options.configDir ?? getHomeDir();
  const lockPath = getLockfilePath(configDir);
  const tokenPath = getTokenPath(configDir);
  let record;
  try {
    record = read({ lockPath });
  } catch {
    // The file exists but is not a lock record. acquire() creates it exclusively
    // and writes it afterwards, so a poller can land between the two and read
    // zero bytes. That used to throw out of here and strand the caller in
    // process for life; a lock that young is "being written", not broken.
    const state = classifyUnreadableLock(lockPath);
    if (state === 'writing') {
      return {
        running: true, healthy: false, stale: false, healed: false,
        configDir, lockPath, tokenPath, record: null, health: null,
      };
    }
    if (state === 'leftover') {
      // A writer that crashed mid-write: nobody will ever finish this file.
      if (options.reclaimStale) {
        try { rmSync(lockPath, { force: true }); } catch { /* best-effort */ }
      }
      return {
        running: false, healthy: false, stale: true, healed: false,
        configDir, lockPath, tokenPath, record: null, health: null,
      };
    }
    record = null; // 'gone': removed between the exists check and our read
  }

  if (!record) {
    return {
      running: false,
      healthy: false,
      stale: false,
      healed: false,
      configDir,
      lockPath,
      tokenPath,
      record: null,
      health: null,
    };
  }

  if (options.treatSelfAsZombie && record.pid === process.pid) {
    if (options.reclaimStale) {
      release({ lockPath, expectedUuid: record.uuid });
    }
    return {
      running: false,
      healthy: false,
      stale: true,
      healed: false,
      configDir,
      lockPath,
      tokenPath,
      record,
      health: null,
    };
  }

  let healed = false;
  let health = await probeHealth(record, { timeoutMs: options.healthTimeoutMs });

  if (!health) {
    try {
      const tokenRecord = readToken({ tokenPath });
      if (tokenRecord && tokenRecord.bearerToken !== record.bearerToken) {
        health = await probeHealth(
          { ...record, bearerToken: tokenRecord.bearerToken },
          { timeoutMs: options.healthTimeoutMs },
        );
        if (health && options.reclaimStale) {
          try {
            const healedRecord = { ...record, bearerToken: tokenRecord.bearerToken };
            replace(healedRecord, { lockPath, expectedUuid: record.uuid });
            healed = true;
          } catch {
            // best-effort
          }
        }
      }
    } catch {
      // readToken may throw if file is malformed; treat as unhealthy
    }
  }

  // A closing daemon still holds the lock and answers (and identity proofs keep
  // working from `record`/`health`), but it refuses new work: running, not healthy.
  const healthy = Boolean(health?.ok && health.uuid === record.uuid && health.closing !== true);
  const stale = !healthy && isStale(record, { echoedUuid: health?.uuid ?? null });

  if (stale && options.reclaimStale) {
    release({ lockPath, expectedUuid: record.uuid });
    return {
      running: false,
      healthy: false,
      stale: true,
      healed,
      configDir,
      lockPath,
      tokenPath,
      record,
      health,
    };
  }

  return {
    running: !stale,
    healthy,
    stale,
    healed,
    configDir,
    lockPath,
    tokenPath,
    record,
    health,
  };
}

/**
 * Tail of the spawn log, for error messages. The log is append-only and shared
 * by every spawn, so with a `marker` (the header line this spawn wrote) only the
 * text AFTER its last occurrence is considered: that is what THIS child wrote.
 * Returns null when the log cannot be read (no clause at all), '' when this
 * spawn wrote nothing, and without a marker (an injected spawner) the tail of
 * the whole file as before. If the marker is gone (another spawner truncated the
 * file) the whole file is the best attribution left. Bounded because the log is
 * the daemon's whole stderr, not just its startup.
 */
function readLogTail(logPath, marker) {
  if (!logPath) return null;
  try {
    let text = readFileSync(logPath, 'utf8');
    if (marker) {
      const at = text.lastIndexOf(marker);
      if (at >= 0) text = text.slice(at + marker.length);
    }
    const lines = text.trim().split(/\r?\n/).slice(-20).join('\n');
    return lines.length > 2000 ? lines.slice(-2000) : lines;
  } catch {
    return null;
  }
}

export async function ensureDaemon(options = {}) {
  const configDir = options.configDir ?? getHomeDir();
  const deadline = Date.now() + (options.startTimeoutMs ?? 15_000);
  let launched = false;
  // Optional: injected spawners (tests, manage.js) return nothing.
  let spawned = null;
  let childExit = null;

  while (Date.now() < deadline) {
    const status = await getDaemonStatus({
      configDir,
      reclaimStale: true,
      healthTimeoutMs: options.healthTimeoutMs,
      treatSelfAsZombie: options.treatSelfAsZombie,
    });
    if (status.running && status.healthy && status.record && status.health) {
      return toConnectionInfo(status.record, status.health);
    }

    let justLaunched = false;
    if (!status.running && !launched) {
      justLaunched = true;
      spawned = await (options.spawnDaemon ?? spawnDetachedDaemon)({ configDir, host: options.host, port: options.port });
      launched = true;
      if (spawned?.exited) {
        spawned.exited.then((result) => { childExit = result; }, () => { childExit = { code: null, signal: null }; });
      }
    }

    // Fail fast: the child is gone and nothing holds the lock, so waiting out the
    // deadline can only end in a timeout that hides the cause. A child that exits
    // while a daemon IS running bowed out to it (it found one) and is not a failure.
    // `status` predates the spawn on the launching pass, so it cannot judge that.
    if (childExit && !justLaunched && !status.running) {
      const tail = readLogTail(spawned?.logPath, spawned?.logMarker);
      const exit = childExit.code != null ? `exit code ${childExit.code}` : `no exit code${childExit.error ? ` (${childExit.error})` : ''}`;
      const err = new Error(
        `Daemon failed to start in ${configDir} (${exit}${childExit.signal ? `, signal ${childExit.signal}` : ''}).` +
        (tail ? ` Last output: ${tail}` : (tail === '' && spawned?.logMarker ? ' Last output: (none)' : '')),
      );
      err.code = 'DAEMON_SPAWN_FAILED';
      throw err;
    }

    await delay(options.pollIntervalMs ?? 200);
  }

  const tail = readLogTail(spawned?.logPath, spawned?.logMarker);
  const err = new Error(
    `Timed out waiting for daemon startup in ${configDir}.` + (tail ? ` Last daemon output: ${tail}` : ''),
  );
  err.code = 'DAEMON_START_TIMEOUT';
  throw err;
}

export async function startDaemon(options = {}) {
  const configDir = options.configDir ?? getHomeDir();
  const lockPath = getLockfilePath(configDir);
  const tokenPath = getTokenPath(configDir);
  const retries = options.retries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 200;
  const version = options.version ?? resolveServerVersion();

  for (let attempt = 0; attempt < retries; attempt++) {
    const status = await getDaemonStatus({
      configDir,
      reclaimStale: true,
      healthTimeoutMs: options.healthTimeoutMs,
    });

    if (status.running && status.healthy && status.record && status.health) {
      return {
        attached: true,
        ...toConnectionInfo(status.record, status.health),
        close: async () => undefined,
        closed: Promise.resolve(),
      };
    }

    if (status.running) {
      await delay(retryDelayMs);
      continue;
    }

    const uuid = randomUUID();
    const startedAt = new Date().toISOString();
    const token = ensureToken({ tokenPath });
    const provisional = {
      pid: process.pid,
      uuid,
      port: typeof options.port === 'number' ? options.port : 0,
      port_lsp: null,
      bearerToken: token.bearerToken,
      version,
      startedAt,
      tunnelUrl: null,
    };

    if (!acquire(provisional, { lockPath })) {
      await delay(retryDelayMs);
      continue;
    }

    // A daemon is starting on purpose, so any "the user stopped this deliberately"
    // marker is now spent. Clearing it HERE — on the one path every intentional
    // start goes through — is what stops a stale sentinel from wedging startup
    // forever; see stop-sentinel.js.
    clearStopSentinel({ configDir });

    let server;
    let lspChild = null;
    let activeTunnel = null;
    let finalizePromise = null;
    let finalizeResolve;
    const closed = new Promise((resolve) => { finalizeResolve = resolve; });

    const buildRecord = (bearerToken = server?.bearerToken ?? token.bearerToken) => {
      let currentPortLsp = null;
      try {
        const existing = JSON.parse(readFileSync(lockPath, 'utf8'));
        currentPortLsp = existing.port_lsp ?? null;
      } catch { /* lockfile may not exist yet */ }
      return {
        pid: process.pid,
        uuid,
        port: server?.port ?? provisional.port,
        port_lsp: currentPortLsp,
        bearerToken,
        version,
        startedAt,
        tunnelUrl: activeTunnel?.getState?.()?.url ?? null,
      };
    };

    const syncLockfile = (bearerToken = server?.bearerToken ?? token.bearerToken) => {
      replace(buildRecord(bearerToken), { lockPath, expectedUuid: uuid });
    };

    const finalize = async () => {
      if (!finalizePromise) {
        finalizePromise = (async () => {
          if (options.signal && abortHandler) {
            options.signal.removeEventListener('abort', abortHandler);
          }
          process.off('SIGINT', signalHandler);
          process.off('SIGTERM', signalHandler);
          activeTunnel?.stop().catch(() => undefined);  // Stop tunnel before releasing lockfile (D-04)
          // Send SIGTERM to LSP subprocess before releasing lockfile (D-02)
          lspChild?.kill('SIGTERM');
          release({ lockPath, expectedUuid: uuid });
          finalizeResolve?.();
        })();
      }
      await finalizePromise;
    };

    const signalHandler = () => { void close(); };
    const abortHandler = () => { void close(); };

    const close = async () => {
      if (server) {
        await server.stop().catch(() => undefined);
      }
      await finalize();
    };

    try {
      server = await startDaemonServer({
        host: options.host,
        port: options.port,
        uuid,
        version,
        configDir,
        bearerToken: token.bearerToken,
        // Shared host auth so pageBusy / park / tools use one scheduler.
        auth: options.auth,
        client: options.client,
        getTools: options.getTools,
        callTool: options.callTool,
        onShutdown: finalize,
        onTokenRotated: async (nextToken) => {
          syncLockfile(nextToken.bearerToken);
        },
        onTunnelAutoDisable: async ({ failures, windowMs, ip }) => {
          // 401-burst auto-disable callback (D-06): update settings + clear lockfile tunnelUrl.
          // The SERVER now stops the tunnel before invoking this — it owns the
          // single handle, so it reaches dashboard-enabled tunnels too, which
          // this callback never could. The stop below is a defensive no-op
          // (tunnel.js stop() returns early once `stopping` is set); it stays so
          // the mirror is cleared and an un-adopted handle is still torn down.
          if (activeTunnel) {
            await activeTunnel.stop().catch(() => undefined);
            activeTunnel = null;
          }
          // Write autoDisabled sentinel + reason so _computeTunnelState() can distinguish
          // auto-disable (status: 'auto-disabled') from user-disable (status: 'disabled')
          writeTunnelSettings(configDir, { enabled: false, autoDisabled: true, autoDisabledReason: { failures, ip: ip ?? null } });
          replace({ ...buildRecord(), tunnelUrl: null }, { lockPath, expectedUuid: uuid });
        },
        onTunnelUrlChange: (url) => {
          // Called by enable-tunnel and disable-tunnel endpoints + auto-start state changes
          replace({ ...buildRecord(), tunnelUrl: url }, { lockPath, expectedUuid: uuid });
        },
      });

      syncLockfile(server.bearerToken);

      // Spawn airtable-user-lsp --tcp as a tracked child (D-02)
      // LSP subprocess writes port_lsp to daemon.lock itself via lockfile-writer
      // Hold reference for SIGTERM on daemon shutdown
      try {
        // Resolve lsp-server binary: check installed alongside mcp-server (bundled in extension dist),
        // then check workspace/node_modules relative path (standalone users)
        let lspBin = null;
        const lspCandidates = [
          // Extension bundles lsp-server dist next to mcp-server dist
          join(__dirname, '..', '..', 'lsp', 'index.mjs'),
          // Workspace install path (e.g. packages/lsp-server/dist/index.mjs)
          fileURLToPath(new URL('../../lsp-server/dist/index.mjs', import.meta.url)),
        ];
        for (const candidate of lspCandidates) {
          if (existsSync(candidate)) { lspBin = candidate; break; }
        }

        if (lspBin) {
          lspChild = spawn(process.execPath, [lspBin, '--tcp'], {
            stdio: 'ignore',
            env: { ...process.env, AIRTABLE_USER_MCP_HOME: configDir },
            // NOT detached — daemon holds reference for SIGTERM (D-02)
          });
          lspChild.on('error', (err) => {
            console.error(`[airtable-mcp] LSP subprocess error: ${err.message}`);
            lspChild = null;
          });
          lspChild.on('exit', (code, signal) => {
            if (signal !== 'SIGTERM') {
              // Unexpected exit — log but do not crash the daemon
              console.error(`[airtable-mcp] LSP subprocess exited unexpectedly: code=${code} signal=${signal}`);
            }
            lspChild = null;
          });
        } else {
          // LSP binary not found in expected locations — daemon continues without LSP
          // port_lsp remains null in lockfile
          console.error('[airtable-mcp] airtable-user-lsp binary not found; LSP features unavailable');
        }
      } catch (err) {
        // Non-fatal: daemon works without LSP subprocess
        console.error(`[airtable-mcp] Failed to spawn LSP subprocess: ${err instanceof Error ? err.message : String(err)}`);
      }

      // Tunnel auto-start after daemon fully initialized (D-04)
      const startTunnelIfConfigured = async () => {
        const settings = readTunnelSettings(configDir);
        if (!settings.enabled) return;
        // ngrok cannot auto-start: authtoken lives in VS Code SecretStorage, inaccessible to daemon process (D-02, Pitfall 7)
        if (settings.provider === 'ngrok') return;
        try {
          const provider = getTunnelProvider(settings.provider);
          const check = await provider.isSetupComplete(configDir);
          if (!check.ready) {
            // Binary missing — clear the stale enabled:true setting so the UI
            // doesn't show "Starting…" forever on the next daemon start.
            writeTunnelSettings(configDir, { enabled: false });
            return;
          }
          activeTunnel = await provider.start({
            port: server.port,
            configDir,
            onStateChange: (state) => {
              if (state.url) {
                replace({ ...buildRecord(), tunnelUrl: state.url }, { lockPath, expectedUuid: uuid });
              } else if (state.status === 'crashed' || state.status === 'disabled') {
                replace({ ...buildRecord(), tunnelUrl: null }, { lockPath, expectedUuid: uuid });
                writeTunnelSettings(configDir, { enabled: false });
              }
            },
          });

          // Hand ownership to the server. Until this existed, a boot-started
          // tunnel lived ONLY in this closure, so /daemon/disable-tunnel saw
          // null, skipped stop(), and still returned ok + nulled the lockfile —
          // the public URL kept serving while every UI surface said "off".
          server.adoptTunnel?.(activeTunnel);

          // waitUntilReady is created eagerly in tunnel.js and rejected when
          // cloudflared exits before publishing a URL (offline boot, blocked
          // egress, trycloudflare 429). Nothing consumed it, and there is no
          // process-level unhandledRejection handler, so Node's default throw
          // killed the daemon ~1s after it began serving.
          activeTunnel?.waitUntilReady?.catch?.((err) => {
            console.error(
              `[airtable-mcp] tunnel never became ready: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        } catch (err) {
          // Non-fatal: daemon continues without tunnel (D-04: no auto-restart)
          console.error(`[airtable-mcp] Tunnel auto-start failed: ${err instanceof Error ? err.message : String(err)}`);
          writeTunnelSettings(configDir, { enabled: false });
        }
      };

      await startTunnelIfConfigured();

      process.on('SIGINT', signalHandler);
      process.on('SIGTERM', signalHandler);
      options.signal?.addEventListener('abort', abortHandler);

      return {
        attached: false,
        pid: process.pid,
        uuid,
        port: server.port,
        url: server.url,
        bearerToken: server.bearerToken,
        version,
        startedAt,
        tunnelUrl: activeTunnel?.getState?.()?.url ?? null,
        close,
        closed,
      };
    } catch (error) {
      await server?.stop?.().catch(() => undefined);
      release({ lockPath, expectedUuid: uuid });

      if (isAddressInUseError(error)) {
        if (typeof options.port === 'number' && options.port > 0) {
          throw new Error(`Port ${options.port} is in use; daemon cannot start.`);
        }
        await delay(retryDelayMs);
        continue;
      }

      throw error;
    }
  }

  throw new Error(`Unable to start daemon after ${retries} attempts.`);
}

export async function stopDaemon(options = {}) {
  const configDir = options.configDir ?? getHomeDir();
  const status = await getDaemonStatus({
    configDir,
    reclaimStale: true,
    healthTimeoutMs: options.healthTimeoutMs,
  });

  if (!status.running || !status.record) {
    if (options.force && status.record) {
      try {
        release({ lockPath: getLockfilePath(configDir), expectedUuid: status.record.uuid });
      } catch { /* best-effort */ }
    }
    return { stopped: false, forced: false, pid: status.record?.pid ?? null };
  }

  const recordForShutdown = status.record;

  if (status.healthy) {
    try {
      await adminRequest(recordForShutdown, '/daemon/shutdown', { method: 'POST' });
    } catch (err) {
      if (!options.force) throw err;
    }
  }

  const deadline = Date.now() + (options.waitTimeoutMs ?? 10_000);
  while (Date.now() < deadline) {
    const nextStatus = await getDaemonStatus({ configDir, reclaimStale: true, healthTimeoutMs: options.healthTimeoutMs });
    if (!nextStatus.running) {
      return { stopped: true, forced: false, pid: recordForShutdown.pid };
    }
    await delay(options.pollIntervalMs ?? 200);
  }

  if (!options.force) {
    throw new Error('Timed out waiting for daemon shutdown.');
  }

  const pid = recordForShutdown.pid;

  // NEVER signal a pid we have not PROVEN is our daemon.
  //
  // isStale()'s liveness probe is a bare `process.kill(pid, 0)` — it cannot tell our
  // daemon from an unrelated process that recycled the pid after an unclean death.
  // In that state the lock persists with a live-but-foreign pid, so status is
  // running/unhealthy, the 10s wait never clears, and this branch used to SIGTERM
  // then SIGKILL a stranger's process. On Windows `process.kill(pid,'SIGTERM')` maps
  // to TerminateProcess, so even the "graceful" step is an unsavable hard kill.
  // The extension already gates its equivalent on _verifyDaemonIdentity; this
  // mirrors it — probe /daemon/health and require the uuid to echo the lockfile's.
  let provenOurDaemon = false;
  try {
    const health = await adminRequest(recordForShutdown, '/daemon/health', { method: 'GET' });
    provenOurDaemon = !!recordForShutdown.uuid && health?.uuid === recordForShutdown.uuid;
  } catch { /* unreachable → unproven, fall through */ }

  if (!provenOurDaemon) {
    // Release the lock so a fresh daemon can start, but leave the process alone.
    try {
      release({ lockPath: getLockfilePath(configDir), expectedUuid: recordForShutdown.uuid });
    } catch { /* best-effort */ }
    return {
      stopped: false,
      forced: false,
      pid,
      reason: `Refusing to force-kill pid ${pid}: it did not answer /daemon/health with this lockfile's uuid, so it cannot be shown to be our daemon — the pid may have been recycled by an unrelated process. The stale lock was released, so a new daemon can start normally. If you are certain pid ${pid} is a hung airtable-user-mcp daemon, end it yourself.`,
    };
  }

  let signalled = false;
  try {
    process.kill(pid, 'SIGTERM');
    signalled = true;
    await delay(1000);
    try {
      process.kill(pid, 0);
      process.kill(pid, 'SIGKILL');
      await delay(500);
    } catch { /* process already gone */ }
  } catch { /* process may already be dead */ }

  try {
    release({ lockPath: getLockfilePath(configDir), expectedUuid: recordForShutdown.uuid });
  } catch { /* best-effort */ }

  return { stopped: signalled, forced: true, pid };
}

/**
 * A Stop the user asked for: sentinel first, then the stop.
 *
 * The daemon releases its lock and closes its listener on the way out. A
 * sentinel written AFTER that leaves a window with no lock and no sentinel, in
 * which an attached client whose request was just refused starts a replacement
 * daemon, and that daemon's startDaemon() then deletes the sentinel arriving a
 * moment later: "Daemon stopped" while a new one runs. Readers ignore the
 * sentinel while a healthy daemon exists, so writing it early costs nothing.
 * If the stop fails (throws, or is refused because a live process could not be
 * shown to be our daemon) the sentinel is removed again: nothing was stopped,
 * so nothing may be held stopped.
 */
export async function stopDaemonDeliberately(options = {}, deps = {}) {
  const { by = 'cli', reason = null, ...stopOptions } = options;
  const configDir = stopOptions.configDir ?? getHomeDir();
  const stop = deps.stopDaemon ?? stopDaemon;
  writeStopSentinel({ configDir, by, reason });
  try {
    const result = await stop({ ...stopOptions, configDir });
    if (result?.reason) clearStopSentinel({ configDir });
    return result;
  } catch (error) {
    clearStopSentinel({ configDir });
    throw error;
  }
}

export async function restartDaemon(options = {}) {
  let stopped = false;
  try {
    const result = await stopDaemon({
      configDir: options.configDir,
      waitTimeoutMs: options.waitTimeoutMs,
      pollIntervalMs: options.pollIntervalMs,
      healthTimeoutMs: options.healthTimeoutMs,
    });
    stopped = result.stopped;
  } catch {
    // Ignore — may already be down
  }

  const connection = await ensureDaemon({
    configDir: options.configDir,
    healthTimeoutMs: options.healthTimeoutMs,
    startTimeoutMs: options.startTimeoutMs,
    pollIntervalMs: options.pollIntervalMs,
    spawnDaemon: options.spawnDaemon,
    treatSelfAsZombie: options.treatSelfAsZombie,
  });

  return { stopped, reSpawned: true, connection };
}

/**
 * Environment for the detached `daemon start` child.
 *
 * Only AIRTABLE_NO_DAEMON is stripped, and only because it is addressed to the
 * PARENT: it means "don't delegate to a daemon, serve stdio yourself". Inherited
 * by the child it is self-contradictory — index.js would skip the attach/serve
 * path in the very process whose job is to BE the daemon.
 *
 * AIRTABLE_HEADLESS_ONLY is not an instruction to the parent, it is the host's
 * display policy: the extension sets it to '1' on every daemon it owns
 * (registration.ts, daemon-manager.ts, auto-config/index.ts) precisely so no
 * browser window is ever put on the user's screen. Dropping it made a respawn
 * quietly louder than the daemon it replaced. It is inherited.
 */
export function buildDetachedDaemonEnv(configDir, baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.AIRTABLE_NO_DAEMON;
  env.AIRTABLE_USER_MCP_HOME = configDir;
  return env;
}

const SPAWN_LOG_MAX_BYTES = 256 * 1024;

export async function spawnDetachedDaemon(options) {
  const configDir = options.configDir ?? getHomeDir();
  const cliEntry = options.cliEntry ?? resolveCliEntry();
  const args = [cliEntry, 'daemon', 'start'];
  if (typeof options.port === 'number') {
    args.push('--port', String(options.port));
  }

  // With stdio 'ignore' a child that dies at startup (missing module, bad
  // import, port error) leaves no trace and the parent can only report a
  // timeout. Its stderr goes to a file the parent can quote.
  // ponytail: appended across spawns and truncated only once it passes 256 KiB,
  // so it still grows with one daemon's stderr for that daemon's whole
  // lifetime; upgrade path is the daemon rotating its own log. Append, not
  // truncate: concurrent spawners (several clients starting at once) used to each
  // truncate it while their children wrote through separate non-append handles,
  // so the loser's "Unable to start daemon" overwrote the winner's lines and a
  // later failure quoted the wrong process. The header says whose lines follow.
  const logPath = join(configDir, 'daemon-spawn.log');
  let logFd = null;
  let logMarker = null;
  try {
    mkdirSync(configDir, { recursive: true });
    try {
      // Truncate by writing, then ALWAYS open for append. Opening an oversized log
      // with 'w' hands THIS child a non-append handle: a later spawner's appended
      // bytes would be overwritten by the child's own file offset.
      if (statSync(logPath).size > SPAWN_LOG_MAX_BYTES) writeFileSync(logPath, '');
    } catch { /* no log yet */ }
    // 0o600: the log can hold the Airtable `usr…` account id (default mode is world-readable on POSIX).
    logFd = openSync(logPath, 'a', 0o600);
    logMarker = `--- daemon spawn requested by pid ${process.pid} at ${new Date().toISOString()} ---`;
    writeSync(logFd, `${logMarker}\n`);
  } catch {
    // Logging must never block a start.
    if (logFd !== null) { try { closeSync(logFd); } catch { /* best-effort */ } }
    logFd = null;
    logMarker = null;
  }

  let child;
  try {
    child = spawn(process.execPath, args, {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', logFd ?? 'ignore'],
      env: buildDetachedDaemonEnv(configDir),
    });
  } finally {
    // The child holds its own copy; keeping ours open would leak the handle.
    if (logFd !== null) {
      try { closeSync(logFd); } catch { /* best-effort */ }
    }
  }

  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', (err) => resolve({ code: null, signal: null, error: err.message }));
  });
  child.unref();
  return { pid: child.pid, logPath: logFd !== null ? logPath : null, logMarker, exited };
}
