/**
 * `manage_daemon` — the model-facing daemon control surface.
 *
 * Pure-ish orchestration so it is testable with node --test and no live daemon:
 * every side-effecting collaborator arrives through `deps`. The tool handler in
 * index.js supplies the real ones.
 *
 * THREE THINGS THAT ARE NOT NEGOTIABLE HERE
 * -----------------------------------------
 * 1. Nothing in this file exits the process. `stop`/`restart` only STAGE an
 *    intent (see exit-intent.js); express fires it after the response flushes.
 * 2. No read ever mutates. In particular `status` never passes
 *    `reclaimStale:true` (it deletes/rewrites lockfiles) and never touches
 *    /daemon/session-health (it can launch Chromium via ensureLoggedIn()).
 * 3. `bearerToken` is never returned to anyone, in any mode — matching the CLI
 *    (`daemon status` redacts it) and the dashboard (DashboardProvider excludes it).
 *
 * `doctor` is `status` interpreted (a verdict and a fix per check). It follows the same
 * three rules, and adds one read `status` does not make: it loads the operating
 * system's secret store (see the doctor section below).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getHomeDir, getProfileDir } from '../paths.js';
import { getLockfilePath } from './lockfile.js';
import { getDaemonStatus, adminRequest, ensureDaemon, restartDaemon, spawnDetachedDaemon, resolveCliEntry } from './launcher.js';
import {
  getInjectedCredentials, getStoredCredentials, getStoredCredentialsStatus, primeStoredCredentials,
  isUsableCredentialSet,
} from './cred-store.js';
import { takeHandOverSnapshot } from './credential-handoff.js';
import { describeStopper } from './attach-proxy.js';
import { challengeAdvice } from '../challenge-advice.js';
import { readTunnelSettings } from './tunnel-providers/index.js';
import { requestDaemonExit } from './exit-intent.js';
import { clearStopSentinel, readStopSentinel, writeStopSentinel } from './stop-sentinel.js';

export const MANAGE_DAEMON_ACTIONS = Object.freeze([
  'status', 'start', 'restart', 'stop', 'tunnel_enable', 'tunnel_disable', 'token_rotate', 'doctor',
]);

/**
 * Actions refused for a caller that reached us through the tunnel.
 *
 * `/mcp` is the ONLY route a tunnel caller can reach — every other /daemon/*
 * route 404s for them (server.js tunnel allowlist, T-07-12: a remote caller must
 * not even discover that /daemon/shutdown exists). Answering daemon
 * administration on the /mcp plane would hand back exactly what that allowlist
 * takes away, so the whole mutating surface is local-only and `status` comes
 * back redacted. The spec names token_rotate and tunnel_* explicitly; start/
 * stop/restart are included on the same argument — a remote stop is a denial of
 * service against the machine's owner, and /daemon/shutdown is precisely what
 * the allowlist already hides.
 */
const LOCAL_ONLY_ACTIONS = Object.freeze(new Set([
  'start', 'restart', 'stop', 'tunnel_enable', 'tunnel_disable', 'token_rotate',
]));

const CLI = 'npx airtable-user-mcp';

// A fix that tells a model to call a CONTROL action must also name a way that works when
// the "daemon" tool category is off (the default safe-write profile refuses these actions;
// only status and doctor are always available). There is no CLI restart: stop, then start.
const START_VIA = `manage_daemon with action="start" (needs the "daemon" tool category; otherwise \`${CLI} daemon start\`)`;
const RESTART_VIA = `manage_daemon with action="restart" (needs the "daemon" tool category; otherwise \`${CLI} daemon stop\` then \`${CLI} daemon start\`)`;

/** What to run instead, per action, when a tunnel caller is refused. */
const LOCAL_ONLY_HINT = Object.freeze({
  start:          `\`${CLI} daemon start\``,
  stop:           `\`${CLI} daemon stop\``,
  restart:        `\`${CLI} daemon stop\` then \`${CLI} daemon start\``,
  tunnel_enable:  'the VS Code dashboard Setup tab → Remote Access',
  tunnel_disable: 'the VS Code dashboard Setup tab → Remote Access',
  token_rotate:   'the VS Code dashboard Setup tab → Rotate token',
});

/** Fields stripped from `status` for a tunnel-origin caller. */
const REDACTED_FOR_TUNNEL = Object.freeze(['pid', 'port', 'port_lsp', 'uuid', 'lockPath', 'configDir']);

function refusal(action, why, instead) {
  // Honest non-error refusal, per the perplexity_login precedent: say no, say
  // why, and say what to run — never a failed attempt dressed as an error.
  return {
    action,
    ok: false,
    refused: true,
    reason: why,
    runInstead: instead,
  };
}

/**
 * Another in-flight request already staged this process's exit and its response
 * owns the slot. exit-intent.js refuses overwrites — an overwriter that aborts
 * before its response flushes would orphan the slot while the first caller
 * already holds a flushed confirmation — so answer honestly instead of
 * pretending to have staged anything.
 */
function exitAlreadyStaged(action, pending) {
  const pendingAction = pending?.action ?? 'stop or restart';
  return refusal(
    action,
    `A daemon ${pendingAction} is already staged by another in-flight request; this process exits as soon as that response flushes.`,
    `Wait a moment, then check manage_daemon action="status" — retry "${action}" only if the daemon is still running.`,
  );
}

/**
 * @param {{action:string, provider?:string, domain?:string, reason?:string, probe?:boolean}} params
 * @param {{
 *   configDir?: string,
 *   auth?: any,
 *   runtime?: { uuid?: string|null, port?: number|null, startedAt?: string|null },
 *   origin?: 'local'|'tunnel',
 *   version?: string,
 *   provenance?: object|null,
 *   request?: typeof adminRequest,
 *   spawnDaemon?: typeof spawnDetachedDaemon,
 *   stageExit?: typeof requestDaemonExit,
 * }} deps
 */
export async function manageDaemon(params = {}, deps = {}) {
  const action = params.action;
  if (!MANAGE_DAEMON_ACTIONS.includes(action)) {
    throw new Error(
      `Unknown action "${action}". Use: ${MANAGE_DAEMON_ACTIONS.join(', ')}.`,
    );
  }

  const configDir = deps.configDir ?? getHomeDir();
  const origin = deps.origin === 'tunnel' ? 'tunnel' : 'local';

  if (origin === 'tunnel' && LOCAL_ONLY_ACTIONS.has(action)) {
    return refusal(
      action,
      `"${action}" is local-only and this request arrived through the tunnel. A tunnel caller can reach /mcp and nothing else; daemon administration stays on the loopback plane.`,
      `${LOCAL_ONLY_HINT[action]} — on the machine hosting the daemon. From there, manage_daemon action="${action}" also works when the "daemon" tool category is on.`,
    );
  }

  // doctor reads the daemon state itself: a state that cannot be read is one skipped
  // check, not a failed call.
  if (action === 'doctor') return await doDoctor(params, origin, deps);

  const status = await readDaemonState(configDir, deps);

  switch (action) {
    case 'status':   return await buildStatus(status, origin, deps);
    case 'start':    return await doStart(status, deps);
    case 'stop':     return await doStop(status, params, deps);
    case 'restart':  return await doRestart(status, deps);
    case 'tunnel_enable':  return await doTunnel(status, 'enable', params, deps);
    case 'tunnel_disable': return await doTunnel(status, 'disable', params, deps);
    case 'token_rotate':   return await doTokenRotate(status, deps);
    default:         throw new Error(`Unhandled action "${action}".`);
  }
}

// ─── State ────────────────────────────────────────────────────

/**
 * Read-only view of the daemon. `reclaimStale` is deliberately NOT passed:
 * getDaemonStatus deletes the lockfile (launcher.js release/replace) when it is,
 * and no status read in this tool is allowed to mutate anything.
 */
async function readDaemonState(configDir, deps) {
  const state = await (deps.getDaemonStatus ?? getDaemonStatus)({ configDir, healthTimeoutMs: 2_000 });
  const record = state.record;
  const runtimeUuid = deps.runtime?.uuid ?? null;
  // Am-I-the-holder needs BOTH halves. `runtime.uuid` is set only by the process
  // that actually acquired the lock, and the lockfile must still name that uuid —
  // so a stdio process cannot claim the role (no uuid) and neither can one whose
  // pid was recycled onto a lockfile written by a dead daemon (uuid mismatch).
  const isHolder = Boolean(
    record && runtimeUuid && record.pid === process.pid && record.uuid === runtimeUuid,
  );
  return { ...state, configDir, record, isHolder };
}

function uptimeMsFrom(startedAt) {
  const t = Date.parse(startedAt ?? '');
  return Number.isFinite(t) ? Math.max(0, Date.now() - t) : null;
}

// ─── status ───────────────────────────────────────────────────

async function buildStatus(state, origin, deps) {
  const { record, isHolder, configDir } = state;
  const env = deps.env ?? process.env;
  const auth = deps.auth ?? null;
  const tunnelSettings = safe(() => readTunnelSettings(configDir), {});
  // The persisted login state (direct-login only): one small file read, shared by every process
  // on this config dir and kept across restarts, so it still shows a wait that this process's own
  // memory (`session.login`) lost. Times and one word; no OS tool, nothing sent to Airtable.
  const loginBudget = await readLoginBudgetForStatus(configDir, env, deps);
  // The opt-in saved login session (direct-login only): this process's memory plus one small file read.
  const sessionCache = await readSessionCacheForStatus(configDir, env, auth, deps);

  const out = {
    action: 'status',
    ok: true,
    caller: { origin },
    process: {
      // The single fact the model could not previously see: whether the tools it
      // is calling run inside the daemon or inside a private stdio server.
      transport: isHolder ? 'daemon-http' : (record ? 'stdio (a daemon is running in another process)' : 'stdio (no daemon)'),
      isDaemonHolder: isHolder,
      pid: process.pid,
      version: deps.version ?? null,
      provenance: deps.provenance ?? null,
    },
    daemon: record
      ? {
          running: state.running,
          healthy: state.healthy,
          stale: state.stale,
          pid: record.pid,
          uuid: record.uuid,
          port: record.port,
          port_lsp: record.port_lsp ?? null,
          version: record.version,
          startedAt: record.startedAt,
          uptimeMs: uptimeMsFrom(record.startedAt),
          tunnelUrl: record.tunnelUrl ?? null,
          lockPath: getLockfilePath(configDir),
        }
      : null,
    stopSentinel: safe(() => readStopSentinel({ configDir }), null),
    tunnel: {
      enabled: tunnelSettings.enabled ?? false,
      provider: tunnelSettings.provider ?? null,
      autoDisabled: tunnelSettings.autoDisabled ?? false,
      url: record?.tunnelUrl ?? null,
    },
    // The reason this tool exists. All three were previously reachable only from
    // the extension over HTTP, so a model watching a sync job die could not tell
    // "daemon gone" from "session dead" from "browser busy".
    session: {
      authMode: (env.AIRTABLE_AUTH_MODE || 'browser').toLowerCase(),
      httpClient: env.AIRTABLE_HTTP_CLIENT || 'fetch',
      sessionDead: safe(() => auth?.isSessionDead?.() ?? null, null),
      // getLastTrip().body carries Airtable's actual 4xx response text — the real
      // reason a bare 403 hides (permission vs CSRF vs rate vs forbidden action).
      lastTrip: safe(() => auth?.getLastTrip?.() ?? null, null),
      busy: safe(() => auth?.getBusyState?.() ?? null, null),
      // Login guard (direct-login only): how the last logins went and when the next may
      // be tried. Carries no key and no secret. null in the other modes.
      login: safe(() => auth?.getLoginGuardState?.() ?? null, null),
      // The same, as persisted: { recentFailures, exhaustedUntil, notBefore, notBeforeKind }. Shared by
      // every process on this config dir and kept across restarts. null in the other modes.
      loginBudget,
      // The opt-in saved session (AIRTABLE_SESSION_CACHE, direct-login only; null in the other modes):
      // { mode, state, reason, backend, savedAt, note }. mode/state/reason are this process's memory,
      // backend/savedAt come from one small file read. No value, path, e-mail or account id.
      sessionCache,
      // When a latched breaker will let one probe call through (ISO), else null.
      breakerRetryAt: safe(() => auth?.getBreakerRetryAt?.() ?? null, null),
      // Where this process's credentials come from, from facts that cost no OS tool (see
      // credentialsOverview). null in browser mode. Never a value, a path or an account id.
      credentials: safe(() => {
        const found = credentialsOverview(state, deps);
        if (!found) return null;
        const { storeNotRead, ...shown } = found; // storeNotRead is for stop's warning only
        return shown;
      }, null),
    },
    configDir,
  };

  if (origin === 'tunnel') return redactForTunnel(out);
  return out;
}

/**
 * Blank out host-identifying fields for a tunnel caller. pid/port are the ones
 * the spec names; uuid and the on-disk paths ride along because they are the
 * same class of information (they name the machine and let a remote caller aim
 * at a specific local process). bearerToken is never in this object at all.
 */
function redactForTunnel(status) {
  const scrub = (obj) => {
    if (!obj || typeof obj !== 'object') return obj;
    for (const key of Object.keys(obj)) {
      if (REDACTED_FOR_TUNNEL.includes(key)) obj[key] = null;
      else if (typeof obj[key] === 'object') scrub(obj[key]);
    }
    return obj;
  };
  scrub(status);
  status.redacted = [...REDACTED_FOR_TUNNEL];
  status.redactionNote =
    'Host-identifying fields are withheld from tunnel callers. Run manage_daemon on the machine hosting the daemon for the full picture.';
  return status;
}

/** `session.loginBudget`: what readLoginBudgetState returns for this config dir, or null (not direct-login, no reader, or it failed). */
async function readLoginBudgetForStatus(configDir, env, deps) {
  if (String(env.AIRTABLE_AUTH_MODE || 'browser').toLowerCase() !== 'direct-login') return null;
  if (typeof deps.readLoginBudgetState !== 'function') return null;
  try {
    const now = (deps.now ?? Date.now)(); // epoch ms, as doctor passes it
    const state = await deps.readLoginBudgetState({ configDir, now });
    return state && typeof state === 'object' ? state : null;
  } catch {
    return null;
  }
}

const SESSION_CACHE_FILE_HINT = ' This machine has no secret store; AIRTABLE_SESSION_CACHE=file allows a private file instead.';

/** A reason code is upper-case words; anything else is not echoed. */
function reasonCode(reason) {
  return typeof reason === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(reason) ? reason : 'UNKNOWN';
}

/** The sentence `status` gives for each state of the cache; also the base of what `doctor` says. Plain words, no value. */
function sessionCacheNote({ mode, state, reason, leftover = false }) {
  switch (state) {
    case 'off':
      return leftover
        ? 'The session cache is off, but a session saved earlier is still on this machine: the next daemon start removes it, and so do "credentials clear" and "logout".'
        : 'The session cache is off: each new server process logs in again.';
    case 'none':
      return 'The session cache is on; this process has not restored or saved a session yet.';
    case 'restored':
      return 'This process runs on a saved session and made no login for it.';
    case 'saved':
      return 'This process logged in and saved the session for the next process.';
    case 'not-saved': {
      const code = reasonCode(reason);
      return `This process logged in, but the session was not saved (${code}).${code === 'SECURE_STORE_UNAVAILABLE' && mode === 'secret-store' ? SESSION_CACHE_FILE_HINT : ''}`;
    }
    default:
      return 'The state of the session cache is not known.';
  }
}

/**
 * `session.sessionCache`: null unless the auth mode is direct-login. mode/state/reason come from the auth
 * object's memory (getSessionCacheState), backend/savedAt from ONE injected read of the pointer file
 * (readSessionCacheInfo: no OS tool, never the session). A missing or failing reader leaves backend and
 * savedAt null; a missing or failing auth state makes the whole field null.
 */
async function readSessionCacheForStatus(configDir, env, auth, deps) {
  if (String(env.AIRTABLE_AUTH_MODE || 'browser').toLowerCase() !== 'direct-login') return null;
  const cache = safe(() => auth?.getSessionCacheState?.() ?? null, null);
  if (!cache || typeof cache !== 'object') return null;
  let info = null;
  if (typeof deps.readSessionCacheInfo === 'function') {
    try {
      info = await deps.readSessionCacheInfo({ configDir });
    } catch {
      info = null;
    }
  }
  const state = String(cache.state ?? 'none');
  const reason = cache.reason == null ? null : reasonCode(cache.reason);
  const mode = String(cache.mode ?? 'off');
  return {
    mode,
    state,
    reason,
    backend: info?.backend === 'secret-store' || info?.backend === 'file' ? info.backend : null,
    // Only what parses as a date: the field is read by people and, for a tunnel caller, by models.
    savedAt: typeof info?.savedAt === 'string' && Number.isFinite(Date.parse(info.savedAt)) ? info.savedAt : null,
    // A file the reader found (even one it could not read) while the cache is off: a leftover of earlier use.
    note: sessionCacheNote({ mode, state, reason, leftover: info?.present === true }),
  };
}

function safe(fn, fallback) {
  try {
    const value = fn();
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

// ─── start ────────────────────────────────────────────────────

/**
 * A second server on the same persistent Chrome profile is the project's known
 * worst failure mode: two Chromiums on one profile makes Chrome exit 21, which
 * this codebase historically surfaced as "session dead / network error". If this
 * process already has the profile open, spawning a daemon that will open it too
 * is exactly that bug, so refuse instead.
 */
function profileContentionRisk(deps) {
  const auth = deps.auth ?? null;
  const mode = (process.env.AIRTABLE_AUTH_MODE || 'browser').toLowerCase();
  if (mode === 'byo' || mode === 'direct-login') return false; // browser-free — no profile to contend for
  return Boolean(auth?.context);
}

async function doStart(state, deps) {
  const { configDir, isHolder, record } = state;

  if (isHolder) {
    clearStopSentinel({ configDir });
    return {
      action: 'start', ok: true, started: false, noop: true,
      note: `This process IS the daemon (pid ${process.pid}, port ${record.port}). Nothing to start.`,
    };
  }

  if (state.running && state.healthy && record) {
    clearStopSentinel({ configDir });
    return {
      action: 'start', ok: true, started: false, noop: true,
      daemon: { pid: record.pid, port: record.port, version: record.version, startedAt: record.startedAt },
      note: 'A healthy daemon is already running. This MCP server process is serving in-process and is not a proxy to it; tool calls that need credentials held by the daemon are forwarded to it automatically. Restart this MCP server to attach to the daemon fully.',
    };
  }

  if (profileContentionRisk(deps)) {
    return refusal(
      'start',
      'This server already has Chromium open on the shared persistent profile. Starting a daemon now would put a second Chromium on the same profile — Chrome exits with code 21 and the failure surfaces as a bogus "session dead".',
      `Close this MCP server first, then \`${CLI} daemon start\`; or set AIRTABLE_AUTH_MODE=byo / direct-login, which never opens a browser.`,
    );
  }

  clearStopSentinel({ configDir });
  const spawnDaemon = deps.spawnDaemon ?? spawnDetachedDaemon;
  const connection = await ensureDaemon({ configDir, spawnDaemon });
  return {
    action: 'start', ok: true, started: true,
    daemon: { pid: connection.pid, port: connection.port, url: connection.url, version: connection.version, startedAt: connection.startedAt },
  };
}

// ─── stop ─────────────────────────────────────────────────────

async function doStop(state, params, deps) {
  const { configDir, isHolder, record } = state;
  const stageExit = deps.stageExit ?? requestDaemonExit;

  if (isHolder) {
    // The handler MUST return normally. server.js fires the exit from the
    // response's 'finish' event — see exit-intent.js for the deadlock this
    // avoids.
    const staged = stageExit({ action: 'stop', by: 'manage_daemon', reason: params.reason ?? null });
    if (staged?.staged === false) return exitAlreadyStaged('stop', staged.pending);
    // Only when this daemon holds the only copy: a stop, unlike a restart, hands nothing over.
    const creds = safe(() => credentialsOverview(state, deps), null);
    return {
      action: 'stop', ok: true, stopping: true,
      pid: process.pid,
      sentinel: 'daemon.stopped will be written as this process exits, so the extension will not silently respawn it.',
      note: 'The daemon exits immediately after this response is flushed. Any next tool call re-enters through whatever transport your client has configured.',
      ...(creds?.memoryOnly
        ? { warning: `This daemon holds the credentials in memory and no other source is known to hold them${creds.storeNotRead ? ' (the secret store was not read)' : ''}. A stop does not carry them over: unless they are also saved, the next daemon has none until they are delivered again (the editor, or \`npx airtable-user-mcp credentials set\`).` }
        : {}),
    };
  }

  if (state.running && state.healthy && record) {
    // Another process holds the daemon: use its own shutdown route, which is the
    // same respond-then-exit shape (server.js POST /daemon/shutdown).
    const request = deps.request ?? adminRequest;
    // Sentinel FIRST. The daemon releases its lock and closes its listener while
    // shutting down; written afterwards, the sentinel lands in a window where an
    // attached client's refused request sees no lock and no sentinel, starts a
    // replacement, and that replacement's startDaemon() deletes the sentinel.
    writeStopSentinel({ configDir, pid: record.pid, uuid: record.uuid, by: 'manage_daemon', reason: params.reason ?? null });
    try {
      await request(record, '/daemon/shutdown', { method: 'POST' });
    } catch (error) {
      // The daemon was not asked to stop (or refused), so nothing is stopped.
      clearStopSentinel({ configDir });
      throw error;
    }
    return { action: 'stop', ok: true, stopped: true, via: '/daemon/shutdown', pid: record.pid };
  }

  return {
    action: 'stop', ok: true, stopped: false, noop: true,
    note: record
      ? 'A lockfile exists but the daemon is not answering; nothing to stop. It will be reclaimed by the next start.'
      : 'No daemon is running.',
  };
}

// ─── restart ──────────────────────────────────────────────────

async function doRestart(state, deps) {
  const { configDir, isHolder, record } = state;
  const stageExit = deps.stageExit ?? requestDaemonExit;
  const spawnDaemon = deps.spawnDaemon ?? spawnDetachedDaemon;

  if (isHolder) {
    // No sentinel: a restart is not a stop. server.js clears any stale one.
    const staged = stageExit({ action: 'restart', by: 'manage_daemon' });
    if (staged?.staged === false) return exitAlreadyStaged('restart', staged.pending);
    // The same test server.js applies when it takes the snapshot, so this sentence is only
    // said when the hand-over will be attempted.
    const hands = safe(() => takeHandOverSnapshot((deps.getInjectedCredentials ?? getInjectedCredentials)(), deps.env ?? process.env), null);
    return {
      action: 'restart', ok: true, restarting: true,
      pid: process.pid,
      note: 'This process exits after the response is flushed and a detached replacement is spawned. Poll manage_daemon status (or ~/.airtable-user-mcp/daemon.lock) for the new pid — expect a couple of seconds.' +
        (hands ? " Credentials held in this daemon's memory are handed to the replacement." : ''),
    };
  }

  if (profileContentionRisk(deps)) {
    return refusal(
      'restart',
      'This server already has Chromium open on the shared persistent profile; the replacement daemon would open a second one on the same profile (Chrome exit 21, reported as "session dead").',
      `Close this MCP server first, then \`${CLI} daemon start\`.`,
    );
  }

  clearStopSentinel({ configDir });

  if (!record) {
    const connection = await ensureDaemon({ configDir, spawnDaemon });
    return {
      action: 'restart', ok: true, restarted: false, started: true,
      note: 'No daemon was running; started one instead.',
      daemon: { pid: connection.pid, port: connection.port, url: connection.url, version: connection.version },
    };
  }

  const result = await (deps.restartDaemon ?? restartDaemon)({ configDir, spawnDaemon });
  // This process cannot hand anything over (no route returns credentials, and none may), so
  // say it when the restart cost the daemon credentials it held only in memory. Both health
  // reads were made by the launcher: the old one before the stop, the new one when it came up.
  const before = state.health;
  const after = result.connection?.health;
  const lost = before?.credentialsInjected === true && before?.credentialStore?.state !== 'loaded'
    && after && after.credentialsInjected !== true;
  return {
    action: 'restart', ok: true, restarted: true, stoppedPrevious: result.stopped,
    daemon: {
      pid: result.connection.pid, port: result.connection.port,
      url: result.connection.url, version: result.connection.version,
    },
    ...(lost
      ? { warning: 'The previous daemon held credentials in memory (delivered to it at runtime, with no saved copy loaded) and the new daemon has none: memory is not carried across a restart done from another process. If the editor is running it delivers them again; otherwise deliver them again with `npx airtable-user-mcp credentials set`. Until then a tool call can fail with *_CREDENTIALS_MISSING.' }
      : {}),
  };
}

// ─── tunnel ───────────────────────────────────────────────────

const TUNNEL_PROVIDERS = Object.freeze(['cf-quick', 'ngrok', 'cf-named']);

/**
 * Both tunnel actions go through the daemon's OWN express routes over loopback.
 * That is deliberate: `activeTunnel` is a closure variable inside
 * startDaemonServer, so anything that starts or stops a tunnel from outside that
 * closure leaves the server holding a stale handle. Interactive setup
 * (runCloudflaredLogin / createNamedTunnel — a readline prompt, up to a
 * 10-minute block, and a NEW Cloudflare tunnel per call) stays off this tool.
 */
async function doTunnel(state, verb, params, deps) {
  const { record } = state;
  const action = verb === 'enable' ? 'tunnel_enable' : 'tunnel_disable';

  if (!state.running || !state.healthy || !record) {
    return refusal(
      action,
      'Tunnels are owned by the daemon and no healthy daemon is running.',
      `\`${CLI} daemon start\` (or manage_daemon action="start"), then retry.`,
    );
  }

  const request = deps.request ?? adminRequest;

  if (verb === 'disable') {
    await request(record, '/daemon/disable-tunnel', { method: 'POST' });
    return { action, ok: true, enabled: false, note: 'Tunnel stopped and tunnel-settings.json set to enabled:false (no-op if none was running).' };
  }

  const provider = params.provider ?? readTunnelSettings(state.configDir).provider ?? 'cf-quick';
  if (!TUNNEL_PROVIDERS.includes(provider)) {
    return refusal(action, `Unknown tunnel provider "${provider}".`, `Use one of: ${TUNNEL_PROVIDERS.join(', ')}.`);
  }
  if (provider === 'ngrok') {
    return refusal(
      action,
      'The ngrok authtoken lives in VS Code SecretStorage and is never handed to the daemon process, so this tool cannot start an ngrok tunnel.',
      'Enable the ngrok tunnel from the VS Code dashboard Setup tab, or use provider="cf-quick".',
    );
  }

  try {
    const result = await request(record, '/daemon/enable-tunnel', {
      method: 'POST',
      body: { provider, domain: params.domain ?? null },
    });
    return { action, ok: true, enabled: true, provider, url: result?.url ?? null };
  } catch (error) {
    // 428 = binary/credentials not set up. That is a setup task with an
    // interactive step, not something to retry here.
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('(428)')) {
      return refusal(
        action,
        `The daemon cannot start a "${provider}" tunnel yet: ${message}`,
        provider === 'cf-named'
          ? `\`${CLI} daemon install-tunnel\` then \`${CLI} daemon setup-tunnel named --hostname <host>\` (both have interactive steps).`
          : `\`${CLI} daemon install-tunnel\` to download the cloudflared binary, then retry.`,
      );
    }
    throw error;
  }
}

// ─── token_rotate ─────────────────────────────────────────────

async function doTokenRotate(state, deps) {
  const { record } = state;

  if (!state.running || !state.healthy || !record) {
    return refusal(
      'token_rotate',
      'The bearer token is owned by the running daemon and no healthy daemon is answering. Rotating the file alone would strand whichever process is still holding the old token.',
      `\`${CLI} daemon start\` (or manage_daemon action="start"), then retry.`,
    );
  }

  // Through the route, never the module function: the route also syncs the
  // lockfile (onTokenRotated → syncLockfile) and publishes daemon:token-rotated,
  // so the extension and the CLI both see the new token immediately.
  const request = deps.request ?? adminRequest;
  const result = await request(record, '/daemon/rotate-token', { method: 'POST' });
  return {
    action: 'token_rotate', ok: true, rotated: true,
    rotatedAt: result?.rotatedAt ?? null,
    version: result?.version ?? null,
    // The token itself is deliberately absent, in every mode.
    note: 'The new token is on disk at <configDir>/daemon.token and in the lockfile. Clients still holding the previous bearer will now get 401 and must re-read it; the VS Code extension picks it up from its lockfile watcher.',
  };
}

// ─── doctor ───────────────────────────────────────────────────

/**
 * `doctor` is `status` interpreted: eight checks, each with a verdict and, when it is
 * not a pass, the one concrete thing to do. It sends nothing to Airtable unless the
 * caller passes `probe: true`, and it never mutates (no reclaimStale, no sentinel
 * clearing). The one read `status` avoids and this allows is priming the operating
 * system's secret store, which may start an OS tool for under a second.
 *
 * Nothing in an answer is a credential: the checks name sources and variable NAMES,
 * never values. A tunnel caller gets the same verdicts with every path, pid, port and
 * config dir left out (the same class of fields doStatus blanks).
 */

/** The fix when no source holds credentials (the exact text other docs and tests quote). */
const CREDENTIALS_FIX =
  'Save them once with "npx airtable-user-mcp credentials set", or turn on "Keep credentials for the daemon" in the Airtable Formula extension\'s settings, or open the editor so it can deliver them to the daemon.';

const DOCTOR_SKIP_NOT_TESTED =
  'Not tested. Call manage_daemon with action="doctor" and probe=true to test the login now.';

const brief = (value, max = 300) => {
  const line = String(value ?? '').trim().replace(/\s*\r?\n\s*/g, ' | ');
  return line.length > max ? `${line.slice(0, max)}...` : line;
};

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** -1 | 0 | 1 comparing two x.y.z versions numerically, or null when either is not one (pre-release tags are ignored). */
function compareVersions(a, b) {
  const parse = (v) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''))?.slice(1).map(Number) ?? null;
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

const NETWORK_FIX =
  'This is a network problem (proxy, TLS inspection, DNS), not a login problem: check HTTPS_PROXY / NODE_EXTRA_CA_CERTS and the connection; the credentials do not need to be re-entered.';
// The challenge fix is built per HTTP client from the text the login error and the guard share
// (challenge-advice.js). It names the credentials command without spelling a command line: no fix
// here is a command that saves credentials.
const challengeFix = (httpClient) =>
  `Airtable is challenging automated logins from this machine. ${challengeAdvice(httpClient, { command: false })}`;

/**
 * What went wrong, from the error code in a message and/or the breaker's status and
 * reason. The code wins: the status and reason only decide when no code is present.
 * @returns {'network'|'throttle'|'challenge'|'rejected'|'budget'|'backoff'|'sso'|'unknown'}
 */
function classifyCause({ status, reason, text } = {}) {
  const t = String(text ?? '');
  if (/LOGIN_CHALLENGED|DIRECT_LOGIN_NO_CSRF/.test(t)) return 'challenge';
  if (/LOGIN_BUDGET_EXHAUSTED/.test(t)) return 'budget';
  if (/LOGIN_BACKOFF/.test(t)) return 'backoff';
  if (/DIRECT_LOGIN_SSO_UNSUPPORTED/.test(t)) return 'sso';
  if (/CREDENTIALS_REJECTED|LOGIN_BLOCKED|DIRECT_LOGIN_BAD_CREDENTIALS|DIRECT_LOGIN_2FA_(REQUIRED|REJECTED)|DIRECT_LOGIN_TOTP_SECRET_INVALID/.test(t)) return 'rejected';
  if (/DIRECT_LOGIN_NETWORK/.test(t)) return 'network';
  if (/DIRECT_LOGIN_RATE_LIMITED|DIRECT_LOGIN_UPSTREAM_ERROR/.test(t)) return 'throttle';
  if (status === 429 || status === 503 || reason === 'throttle') return 'throttle';
  if (status === 0 || /network/i.test(String(reason ?? ''))) return 'network';
  if (status === 401 || status === 403 || /^auth/.test(String(reason ?? ''))) return 'rejected';
  return 'unknown';
}

/**
 * What to do about it. No fix here is a command line that saves credentials, and none
 * restarts anything: a login problem is never cured by a restart, and re-saving the
 * credentials is something the USER decides (it also resets the login guard).
 */
function fixForCause(kind, authMode, until, httpClient) {
  const when = until ? ` (until ${until})` : '';
  switch (kind) {
    case 'network': return NETWORK_FIX;
    case 'challenge': return challengeFix(httpClient);
    case 'throttle':
      return `Airtable is throttling or unavailable: wait for the limit to reset${when}. The next call after that retries by itself; nothing needs to be re-entered.`;
    case 'rejected':
      if (authMode === 'browser') return 'Airtable rejected the session. Ask the user to sign in to Airtable again.';
      if (authMode === 'byo') return 'Airtable rejected the session cookie. Ask the user to copy a fresh cookie from a signed-in browser and save it again.';
      return 'Airtable rejected the credentials. Ask the user to check them and save them again; the login guard refuses repeated attempts with unchanged ones.';
    case 'budget':
      return `Too many login attempts failed${until ? `; no further attempts before ${until}` : ''}; nothing lifts this earlier. Tell the user and wait.`;
    case 'backoff':
      return `The login guard is waiting between attempts; the next one is allowed after ${until ?? 'its wait ends'}. Do not repeat the call before then.`;
    case 'sso':
      return 'This account signs in through single sign-on, which direct-login cannot use: tell the user; AIRTABLE_AUTH_MODE=browser works.';
    default:
      return 'The cause could not be classified from the reason above: tell the user the reason, and do not repeat the call in a loop.';
  }
}

const CHECK_LABELS = Object.freeze({
  lockfile: 'Daemon lockfile',
  daemon: 'Shared daemon',
  'spawn-entry': 'Daemon start entry',
  version: 'Server version',
  'stop-sentinel': 'Deliberate stop marker',
  config: 'Daemon configuration',
  credentials: 'Credentials',
  session: 'Airtable session',
});

async function doDoctor(params, origin, deps) {
  const configDir = deps.configDir ?? getHomeDir();
  const env = deps.env ?? process.env;
  const authModeRaw = String(env.AIRTABLE_AUTH_MODE || 'browser').toLowerCase();
  const authMode = authModeRaw === 'byo' || authModeRaw === 'direct-login' ? authModeRaw : 'browser';

  let state = null;
  let stateError = null;
  try {
    state = await readDaemonState(configDir, deps);
  } catch (error) {
    stateError = error;
  }

  const ctx = {
    configDir, env, deps, state, stateError, authMode,
    redact: origin === 'tunnel',
    probe: params.probe === true,
  };
  // A client that chose to run without the shared daemon must never be told to start or
  // restart one (in browser mode a second server means a second Chromium on the profile).
  // A process that IS the daemon is reported normally whatever its environment says.
  ctx.noDaemon = Boolean(env.AIRTABLE_NO_DAEMON) && !state?.isHolder;
  ctx.sentinel = () => (deps.readStopSentinel ?? readStopSentinel)({ configDir });

  const checks = [];
  for (const [id, run] of [
    ['lockfile', checkLockfile],
    ['daemon', checkDaemon],
    ['spawn-entry', checkSpawnEntry],
    ['version', checkVersion],
    ['stop-sentinel', checkStopSentinel],
    ['config', checkConfig],
    ['credentials', checkCredentials],
    ['session', checkSession],
  ]) {
    checks.push(await runCheck(id, run, ctx));
  }

  const failed = checks.filter((c) => c.status === 'fail');
  const warned = checks.filter((c) => c.status === 'warn');
  const skipped = checks.filter((c) => c.status === 'skip');
  // "All checks passed." is only true when every check passed: a skipped check was not tested.
  const summary =
    (failed.length ? `${failed.length} problem(s): ${failed.map((c) => c.label).join(', ')}.`
      : warned.length || skipped.length ? 'No problems found.' : 'All checks passed.') +
    (warned.length ? ` ${warned.length} warning(s): ${warned.map((c) => c.label).join(', ')}.` : '') +
    (skipped.length ? ` Not tested: ${skipped.map((c) => c.label).join(', ')}.` : '');
  return { action: 'doctor', ok: failed.length === 0, summary, checks };
}

/** One check: its result, or a skip that says why it could not run. Never throws. */
async function runCheck(id, run, ctx) {
  const label = CHECK_LABELS[id];
  try {
    const { status, detail, fix } = await run(ctx);
    return { id, label, status, detail, ...(fix && status !== 'pass' ? { fix } : {}) };
  } catch (error) {
    const why = ctx.redact ? '' : `: ${brief(error instanceof Error ? error.message : error, 200)}`;
    return { id, label, status: 'skip', detail: `This check could not run${why}.` };
  }
}

const NO_DAEMON_BY_CONFIG = 'This client runs without the shared daemon by configuration (AIRTABLE_NO_DAEMON).';
const skipNoDaemon = (ctx) => (ctx.noDaemon ? { status: 'skip', detail: NO_DAEMON_BY_CONFIG } : null);

const needState = (ctx) => {
  if (ctx.state) return null;
  const why = ctx.redact ? '' : ` (${brief(ctx.stateError instanceof Error ? ctx.stateError.message : ctx.stateError, 200)})`;
  return { status: 'skip', detail: `The daemon state could not be read${why}.` };
};

function checkLockfile(ctx) {
  const missing = needState(ctx);
  if (missing) return missing;
  const { record, running, stale } = ctx.state;
  if (record) {
    return stale
      ? {
          status: 'warn',
          detail: 'The lockfile is stale: the daemon it names is gone or no longer answers as itself.',
          fix: `Call ${START_VIA}; it reclaims a stale lockfile.`,
        }
      : { status: 'pass', detail: 'A valid lockfile is present.' };
  }
  if (running) {
    return {
      status: 'warn',
      detail: 'A lockfile exists but cannot be read yet; a daemon may be writing it right now.',
      fix: `Run doctor again in a few seconds. If it persists, call ${START_VIA}, which reclaims it.`,
    };
  }
  if (stale) {
    return {
      status: 'warn',
      detail: 'A lockfile exists but cannot be parsed (a writer that crashed left it behind).',
      fix: `Call ${START_VIA}; it reclaims an unparsable lockfile.`,
    };
  }
  return { status: 'pass', detail: 'No lockfile: no daemon is registered.' };
}

function checkDaemon(ctx) {
  const byConfig = skipNoDaemon(ctx);
  if (byConfig) return byConfig;
  const missing = needState(ctx);
  if (missing) return missing;
  const { state, redact } = ctx;
  const { record, running, healthy, isHolder } = state;

  if (running && healthy && record) {
    const where = redact ? '' : ` (pid ${record.pid}, port ${record.port})`;
    const up = formatDuration(uptimeMsFrom(record.startedAt));
    const who = isHolder ? 'This process is the daemon.' : 'This process is an in-process server next to it.';
    return { status: 'pass', detail: `A daemon is running and healthy${where}${up ? `, up ${up}` : ''}. ${who}` };
  }
  if (running && !record) {
    return {
      status: 'warn',
      detail: 'A daemon is starting: its lockfile cannot be read yet.',
      fix: 'Run doctor again in a few seconds.',
    };
  }
  if (running) {
    const where = redact ? '' : ` (pid ${record.pid})`;
    if (state.health?.closing === true) {
      return {
        status: 'warn',
        detail: `A daemon is running${where} but is shutting down; it refuses new work.`,
        fix: `Wait a few seconds for it to finish, then call ${START_VIA}.`,
      };
    }
    return {
      status: 'warn',
      detail: `A daemon is running${where} but is not healthy: it does not answer its health check as the process the lockfile names.`,
      fix: `Call ${RESTART_VIA}.`,
    };
  }
  const stoppedOnPurpose = safe(() => ctx.sentinel(), null);
  return {
    status: 'warn',
    detail: 'No daemon is running. This process is an in-process server and serves calls itself.',
    fix: stoppedOnPurpose
      ? `The daemon was stopped on purpose (see the stop-sentinel check): ask the user before calling ${START_VIA}.`
      : `Call ${START_VIA} to start the shared daemon.`,
  };
}

function checkSpawnEntry(ctx) {
  const resolveEntry = ctx.deps.resolveEntry ?? resolveCliEntry;
  try {
    const entry = resolveEntry();
    return {
      status: 'pass',
      detail: ctx.redact ? 'The file a daemon would be started from exists.' : `A daemon would be started from ${entry}.`,
    };
  } catch (error) {
    if (error?.code !== 'DAEMON_ENTRY_NOT_FOUND') throw error;
    return {
      status: 'fail',
      detail: ctx.redact
        ? 'The file a daemon would be started from does not exist.'
        : `${brief(error.message, 600)}`,
      fix: 'Reinstall or update the extension (or the airtable-user-mcp package): this install is missing the file a daemon starts from, so every start would die silently.',
    };
  }
}

function checkVersion(ctx) {
  const byConfig = skipNoDaemon(ctx);
  if (byConfig) return byConfig;
  const missing = needState(ctx);
  if (missing) return missing;
  const { record, running } = ctx.state;
  const mine = ctx.deps.version;
  if (!record || !running) return { status: 'skip', detail: 'No daemon is running, so there is no daemon version to compare.' };
  const theirs = record.version;
  const order = compareVersions(mine, theirs);
  if (order === null) {
    return { status: 'skip', detail: `The versions cannot be compared (this server: ${mine ?? 'unknown'}, daemon: ${theirs ?? 'unknown'}).` };
  }
  if (order === 0) return { status: 'pass', detail: `This server and the daemon are both ${mine}.` };
  if (order > 0) {
    return {
      status: 'warn',
      detail: `The daemon (${theirs}) is older than this server (${mine}).`,
      // Restarting a daemon that belongs to another application would respawn it under THIS
      // client's environment and settings; only the process that is the daemon may be told to.
      fix: ctx.state.isHolder
        ? `Call ${RESTART_VIA} so the daemon runs the newer version.`
        : 'The daemon is older than this client. Restart it from the application that owns it (the Airtable Formula extension restarts an outdated daemon by itself).',
    };
  }
  return {
    status: 'warn',
    detail: `This server (${mine}) is older than the daemon (${theirs}).`,
    fix: 'Update this client (the extension or the airtable-user-mcp package) to the daemon\'s version or newer.',
  };
}

function checkStopSentinel(ctx) {
  const byConfig = skipNoDaemon(ctx);
  if (byConfig) return byConfig;
  const sentinel = ctx.sentinel();
  if (!sentinel) return { status: 'pass', detail: 'No stop marker: the daemon was not stopped on purpose.' };
  const live = Boolean(ctx.state?.running && ctx.state?.healthy);
  if (live) {
    return {
      status: 'pass',
      detail: 'A stop marker from an earlier deliberate stop exists, but a daemon is running, and a running daemon outranks it.',
    };
  }
  const at = typeof sentinel.stoppedAt === 'string' && sentinel.stoppedAt ? `, at ${sentinel.stoppedAt}` : '';
  // The reason is free text a person or a model typed: it can name anything on the host.
  const reason = !ctx.redact && typeof sentinel.reason === 'string' && sentinel.reason.trim() ? ` Reason given: ${brief(sentinel.reason, 200)}.` : '';
  return {
    status: 'warn',
    detail: `The daemon was stopped on purpose (${describeStopper(sentinel.by)}${at}).${reason}`,
    fix: `Ask the user before starting it again. To start it: ${START_VIA}, or the Start button in the editor's Airtable dashboard.`,
  };
}

function checkConfig(ctx) {
  const byConfig = skipNoDaemon(ctx);
  if (byConfig) return byConfig;
  const missing = needState(ctx);
  if (missing) return missing;
  const { state, env, authMode } = ctx;
  if (!state.record || !state.running || !state.healthy) return { status: 'skip', detail: 'No healthy daemon to compare with.' };
  if (state.isHolder) return { status: 'skip', detail: 'This process is the daemon, so its settings are the ones in force.' };
  const mine = { authMode, httpClient: env.AIRTABLE_HTTP_CLIENT || 'fetch' };
  const theirs = state.health ?? {};
  const reported = Object.keys(mine).filter((key) => theirs[key] !== undefined);
  if (reported.length === 0) return { status: 'skip', detail: 'The daemon does not report its configuration.' };
  const differing = reported.filter((key) => theirs[key] !== mine[key]);
  if (differing.length === 0) {
    return { status: 'pass', detail: `The daemon in another process runs with the same settings (${reported.map((k) => `${k}=${mine[k]}`).join(', ')}).` };
  }
  return {
    status: 'warn',
    detail: `The daemon in another process runs with different settings, and ITS settings apply to attached clients: ${differing.map((k) => `${k}=${theirs[k]} (this process: ${mine[k]})`).join(', ')}.`,
    fix: 'Restart the daemon from the app whose settings should apply (stop it, then start it from that app).',
  };
}

async function checkCredentials(ctx) {
  const { deps, env, configDir, redact, authMode, probe } = ctx;
  const fileExists = deps.fileExists ?? existsSync;

  if (authMode === 'browser') {
    const dir = (deps.getProfileDir ?? getProfileDir)();
    if (!fileExists(dir)) {
      return {
        status: 'fail',
        detail: `The browser profile does not exist${redact ? '' : ` (${dir})`}: no login has been completed on this machine.`,
        fix: `Run "${CLI} login".`,
      };
    }
    // The directory exists after ANY browser launch, signed in or not, so its existence proves nothing about the login.
    if (probe) {
      return { status: 'pass', detail: 'The browser profile exists; the session check below tests whether a login was completed in it.' };
    }
    return {
      status: 'warn',
      detail: 'The browser profile exists; whether a login was completed in it is not known without probe=true.',
      fix: 'Call manage_daemon with action="doctor" and probe=true to test the login now (in browser mode this can open a browser).',
    };
  }

  // Reading the store can start an OS tool for under a second: allowed here, not in `status`.
  await (deps.primeStoredCredentials ?? primeStoredCredentials)({ configDir });
  const found = classifyCredentialSources({ deps, env, configDir, authMode, redact });
  const { plain, store, fileName, sources } = found;

  const checked = `Checked, in order: ${sources.map((s) => s.line).join('; ')}.`;
  const winner = sources.find((s) => s.used);
  if (!winner) {
    return { status: 'fail', detail: `No source holds credentials for ${authMode}. ${checked}`, fix: CREDENTIALS_FIX };
  }

  const fixes = [];
  if (plain.state === 'usable') {
    fixes.push(`Move them to the operating system's secret store with "npx airtable-user-mcp credentials set" and delete ${fileName}.`);
  } else if (plain.state === 'unusable') {
    fixes.push(`${fileName} is present but unusable (${plain.why}): delete it, or repair it if the credentials in it are still needed.`);
  }
  if (store.state === 'unreadable') {
    fixes.push('The secret store holds saved credentials that could not be decrypted; save them again with "npx airtable-user-mcp credentials set".');
  }
  // Memory is the normal, chosen state for an editor user who keeps nothing in the secret
  // store, so this is a sentence in the detail and NOT a warning: the editor delivers again
  // after every restart. It matters to the person whose headless daemon holds the only copy.
  return {
    status: fixes.length ? 'warn' : 'pass',
    detail: `Credentials for ${authMode} will come from ${winner.label}. ${checked}${found.memoryOnly ? ` ${MEMORY_ONLY_DETAIL}` : ''}`,
    fix: fixes.join(' '),
  };
}

const MEMORY_LABEL = 'this daemon\'s memory (delivered by the editor or by "credentials set")';
const MEMORY_ONLY_DETAIL =
  'They are held in memory only: a restart through manage_daemon carries them over; a stop, a crash or a reboot loses them, and whoever delivered them must deliver them again.';

/**
 * Where credentials for `authMode` (byo | direct-login) would come from, in the order the
 * loaders consult them: this daemon's memory, the environment, the OS secret store, the
 * plaintext file. SYNCHRONOUS and read-only: it never starts an OS tool. The secret-store slot
 * is read as it stands (`getStoredCredentialsStatus`); `doctor` primes it first, `status` does
 * not, which is the whole difference between them. Returns no value: names and states only.
 */
function classifyCredentialSources({ deps, env, configDir, authMode, redact = false }) {
  const needs = authMode === 'byo' ? ['cookie'] : ['email', 'password'];
  const complete = (creds) => isUsableCredentialSet(creds, authMode);
  const envNames = authMode === 'byo' ? ['AIRTABLE_COOKIE', 'AIRTABLE_CSRF'] : ['AIRTABLE_EMAIL', 'AIRTABLE_PASSWORD', 'AIRTABLE_TOTP_SECRET'];
  const envNeeded = authMode === 'byo' ? ['AIRTABLE_COOKIE'] : ['AIRTABLE_EMAIL', 'AIRTABLE_PASSWORD'];
  const isSet = (name) => typeof env[name] === 'string' && env[name].trim() !== '';
  const fileName = authMode === 'byo' ? 'credentials.json' : 'login.json';

  const fromMemory = complete((deps.getInjectedCredentials ?? getInjectedCredentials)());
  const setNames = envNames.filter(isSet);
  const fromEnv = envNeeded.every(isSet);

  const store = (deps.getStoredCredentialsStatus ?? getStoredCredentialsStatus)();
  const fromStore = store.state === 'loaded' && complete((deps.getStoredCredentials ?? getStoredCredentials)());
  const storeWhat = `the operating system's secret store (${store.backend ?? 'no backend'})`;
  const storeText = store.state === 'loaded' && !fromStore
    ? `${storeWhat}: loaded, but it does not hold what ${authMode} needs`
    : `${storeWhat}: ${store.state}${store.reason && !redact ? ` (${brief(store.reason, 200)})` : ''}`;

  const plain = readPlaintextCredentials(deps, join(configDir, fileName), needs);

  const sources = [
    { key: 'memory', used: fromMemory, label: MEMORY_LABEL, line: `${MEMORY_LABEL}: ${fromMemory ? 'delivered' : 'nothing delivered'}` },
    { key: 'environment', used: fromEnv, label: `the environment (${setNames.join(', ')})`, line: `the environment: ${setNames.length ? `${setNames.join(', ')} set` : 'none set'}` },
    { key: 'secret-store', used: fromStore, label: storeWhat, line: storeText },
    {
      key: 'plaintext-file',
      used: plain.state === 'usable',
      label: `the plaintext file ${fileName}`,
      line: `the plaintext file ${fileName}: ${plain.state === 'absent' ? 'absent' : plain.state === 'usable' ? 'present' : `present but unusable (${plain.why})`}`,
    },
  ];
  const winner = sources.find((s) => s.used) ?? null;
  const usable = sources.filter((s) => s.used).length;
  return {
    sources, plain, store, fileName, winner,
    // 'unknown' only while the store slot has never been read: a copy may be sitting in it.
    source: winner ? winner.key : (store.state === 'not-read' ? 'unknown' : 'none'),
    memoryOnly: winner?.key === 'memory' && usable === 1,
  };
}

/**
 * `session.credentials` for `status` (and the memory-only test of `stop`): null in browser mode,
 * else { source, memoryOnly, note }. A process that is not the daemon but sits next to a healthy
 * one cannot see the daemon's memory or its store, so a "nothing found" from here would be a
 * false claim about a daemon that is fine: it reports 'unknown' instead.
 */
function credentialsOverview(state, deps) {
  const env = deps.env ?? process.env;
  const raw = String(env.AIRTABLE_AUTH_MODE || 'browser').toLowerCase();
  if (raw !== 'byo' && raw !== 'direct-login') return null;
  const found = classifyCredentialSources({ deps, env, configDir: state.configDir, authMode: raw, redact: true });
  let { source, memoryOnly } = found;
  const elsewhere = !state.isHolder && state.running && state.healthy && state.record;
  if (elsewhere && (source === 'none' || source === 'unknown')) {
    return {
      source: 'unknown',
      memoryOnly: false,
      note: 'The shared daemon in another process serves attached clients and holds their credentials; this process cannot see where they come from. Call manage_daemon with action="doctor".',
    };
  }
  const code = raw === 'byo' ? 'BYO_CREDENTIALS_MISSING' : 'DIRECT_LOGIN_CREDENTIALS_MISSING';
  // "memoryOnly" means memory supplies them and no other source is KNOWN to hold them: nothing
  // reads the secret store while memory supplies the credentials, so say so when it is unread.
  const storeNotRead = found.store.state === 'not-read';
  const note = memoryOnly
    ? `Held in this daemon's memory; no other source is known to hold them${storeNotRead ? ' (the secret store was not read)' : ''}. A restart through manage_daemon carries them over; a stop, a crash or a reboot loses them unless they are also saved.`
    : source === 'none'
      ? `No credentials are available to this process: the next tool call will fail with ${code}. Call manage_daemon with action="doctor".`
      : source === 'unknown'
        ? 'Not known until the first login or action="doctor".'
        : null;
  return { source, memoryOnly, note, storeNotRead };
}

/**
 * Open the plaintext credentials file and say whether it can supply credentials.
 * Never returns a value from it: only a state, and (for a file that cannot be used) why,
 * naming fields and never their contents.
 */
function readPlaintextCredentials(deps, path, needs) {
  const readFile = deps.readFile ?? ((p) => readFileSync(p, 'utf8'));
  let raw;
  try {
    raw = readFile(path);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { state: 'absent' };
    return { state: 'unusable', why: 'cannot be read' };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return { state: 'unusable', why: 'not valid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { state: 'unusable', why: 'not a JSON object' };
  const missing = needs.filter((k) => typeof parsed[k] !== 'string' || !parsed[k].trim());
  if (missing.length) return { state: 'unusable', why: `${missing.join(' and ')} missing or empty` };
  return { state: 'usable' };
}

async function checkSession(ctx) {
  const { deps, authMode, redact, probe, state, configDir } = ctx;
  const elsewhere = state?.record && state.running && state.healthy && !state.isHolder
    ? ` This process serves in-process; the daemon in ${redact ? 'another process' : `pid ${state.record.pid}`} holds the session that attached clients use.`
    : '';
  const auth = deps.auth ?? null;
  if (!auth) return { status: 'skip', detail: `This process has no session to inspect.${elsewhere}` };
  // The client the advice must fit: the daemon's own when it reports one (it holds the session),
  // else this process's environment.
  const httpClient = state?.health?.httpClient || ctx.env?.AIRTABLE_HTTP_CLIENT || 'fetch';

  const parts = []; // { status, detail, fix? }

  // What is already known: no request is sent for any of it.
  if (auth.isSessionDead?.() === true) {
    const trip = auth.getLastTrip?.() ?? null;
    const retryAt = auth.getBreakerRetryAt?.() ?? null;
    parts.push({
      status: 'fail',
      detail:
        `The session breaker is latched${trip ? ` (HTTP ${trip.status ?? 'unknown'}, reason ${trip.reason ?? 'unknown'})` : ''}.` +
        (trip?.body ? ` Airtable's response: ${brief(trip.body, 300)}.` : '') +
        (retryAt ? ` The server tries again by itself after ${retryAt}.` : ''),
      fix: fixForCause(classifyCause({ status: trip?.status, reason: trip?.reason, text: trip?.body }), authMode, retryAt, httpClient),
    });
  }
  const guard = authMode === 'direct-login' ? auth.getLoginGuardState?.() ?? null : null;
  if (guard && ['rejected', 'blocked', 'backing-off', 'challenged'].includes(guard.state)) {
    const hard = guard.state === 'rejected' || guard.state === 'blocked';
    const byCode = classifyCause({ text: guard.lastCode });
    const kind = byCode !== 'unknown' ? byCode
      : hard ? 'rejected' : guard.state === 'challenged' ? 'challenge' : 'backoff';
    parts.push(hard
      ? {
          status: 'fail',
          detail:
            `The login guard reports "${guard.state}" after ${guard.failures ?? 0} failed login(s); last code ${guard.lastCode ?? 'unknown'}${guard.lastAt ? ` at ${guard.lastAt}` : ''}.` +
            (guard.retryAt ? ` The next attempt is allowed after ${guard.retryAt}.` : ''),
          fix: fixForCause(kind, authMode, guard.retryAt, httpClient),
        }
      : {
          status: 'warn',
          detail:
            `The login guard is ${guard.state}${guard.lastCode ? ` (last code ${guard.lastCode})` : ''}.` +
            (guard.retryAt ? ` The next login attempt is allowed after ${guard.retryAt}.` : ''),
          fix: fixForCause(kind, authMode, guard.retryAt, httpClient),
        });
  }

  // The persisted attempt budget is shared by every process on this config dir, so it
  // still stands right after a restart, when the in-memory guard above is empty.
  let budgetNote = '';
  if (authMode === 'direct-login' && deps.readLoginBudgetState) {
    try {
      const now = (deps.now ?? Date.now)(); // epoch ms, as the CLI passes it
      const budget = await deps.readLoginBudgetState({ configDir, now });
      if (budget?.exhaustedUntil) {
        parts.push({
          status: 'fail',
          detail: `${budget.recentFailures ?? 'Several'} Airtable login attempts from this machine failed in the last hour; no further attempts before ${budget.exhaustedUntil}.`,
          fix: fixForCause('budget', authMode, budget.exhaustedUntil),
        });
      } else if (budget?.notBefore && Date.parse(budget.notBefore) > now) {
        const challenged = budget.notBeforeKind === 'challenged';
        parts.push({
          status: 'warn',
          detail: challenged
            ? `Airtable's bot protection challenged a login attempt from this machine; the next login attempt is not allowed before ${budget.notBefore}.`
            : `The next login attempt is not allowed before ${budget.notBefore}.`,
          fix: fixForCause(challenged ? 'challenge' : 'backoff', authMode, budget.notBefore, httpClient),
        });
      }
    } catch (error) {
      budgetNote = ` The persisted login budget could not be read${redact ? '' : `: ${brief(error instanceof Error ? error.message : error, 200)}`}.`;
    }
  }

  // The saved-session cache (direct-login only): one sentence when this process runs on a saved session
  // or a login's session was not saved. Memory only; it changes no status and adds no fix.
  let cacheNote = '';
  if (authMode === 'direct-login') {
    const cache = safe(() => auth.getSessionCacheState?.() ?? null, null);
    if (cache?.state === 'restored') {
      cacheNote = ' This process runs on a saved session and made no login.';
    } else if (cache?.state === 'not-saved') {
      const code = reasonCode(cache.reason);
      cacheNote = ` The login session was not saved (${code}).${code === 'SECURE_STORE_UNAVAILABLE' && cache.mode === 'secret-store' ? SESSION_CACHE_FILE_HINT : ''}`;
    }
  }

  // Only because the caller asked: this sends a request to Airtable (and in browser mode can open a browser).
  if (probe) {
    const result = await auth.checkSessionHealth();
    const reason = result?.error ?? (result?.status ? `HTTP ${result.status}` : 'no reason given');
    parts.push(result?.valid
      ? { status: 'pass', detail: 'The session was tested just now and Airtable accepted it.' }
      : {
          status: 'fail',
          detail: `The session was tested just now and Airtable did not accept it: ${brief(reason, 300)}`,
          fix: fixForCause(classifyCause({ status: result?.status, text: result?.error }), authMode, null, httpClient),
        });
  }

  if (parts.length === 0) return { status: 'skip', detail: `${DOCTOR_SKIP_NOT_TESTED}${elsewhere}${budgetNote}${cacheNote}` };
  const rank = { fail: 3, warn: 2, pass: 1 };
  const status = parts.reduce((worst, p) => (rank[p.status] > rank[worst] ? p.status : worst), 'pass');
  return {
    status,
    detail: `${parts.map((p) => p.detail).join(' ')}${elsewhere}${budgetNote}${cacheNote}`,
    fix: parts.filter((p) => p.fix).map((p) => p.fix).join(' '),
  };
}
