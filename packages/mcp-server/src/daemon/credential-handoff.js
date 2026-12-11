/**
 * Hand the credentials a daemon holds in MEMORY to the replacement a `manage_daemon restart`
 * spawns (SECURITY-CRITICAL, read src/daemon/cred-store.js first).
 *
 * Why this exists. Credentials delivered at runtime (the editor's push, or `credentials set`
 * with a daemon running) live only in the daemon's memory. A restart is a NEW process: the
 * environment is inherited and the OS secret store is read again, but the memory is not, so on
 * a machine with no secret store (headless Linux) the only copy died with the old process and
 * the next tool call failed with *_CREDENTIALS_MISSING while `status` looked healthy.
 *
 * How. `runExitIntent` (server.js) takes a snapshot of the injected slot BEFORE stop() tears
 * anything down, spawns the replacement, and calls handOverCredentials(): wait for a healthy
 * daemon that is not this one, read from the SAME poll's health body (`getDaemonStatus` returns
 * the /daemon/health it probed as `status.health`) whether it already holds credentials (then
 * do nothing: someone else, usually the editor, delivered, and theirs win), otherwise POST
 * them to the route that already exists, POST /daemon/auth-credentials, with the
 * replacement's own bearer token from its lockfile record.
 *
 * Rules (the point of the review; break none):
 *   - A credential value goes ONLY into the body of that one POST to 127.0.0.1 on the port the
 *     replacement's lockfile record names. Never argv, never an environment variable, never a
 *     file, never a log line, never an error message, never a tool reply. The request is made
 *     with `redirect: 'error'`: Node's fetch re-sends the body of a 307/308 to the `Location`
 *     (only Authorization is dropped), which would hand the password to another origin.
 *   - The bearer token is never logged.
 *   - The body carries `authMode` and the credential fields and NOTHING else: no `persist`
 *     (absent = no secret store is touched, a copy saved by `credentials set` is never
 *     overwritten or deleted), no `userInitiated` (it would clear the login latches, which an
 *     automatic push must never do), no `clear`.
 *   - The snapshot lives in a local variable of the caller and is dropped after the attempt.
 *   - Everything is bounded. The worst case is the wait for the replacement (up to
 *     HANDOFF_WAIT_MS, and the last status probe may start just before that deadline and take
 *     up to its 1.5 s health timeout) plus ONE request of at most REQUEST_TIMEOUT_MS (the
 *     POST): about 26.5 s with the defaults. It uses ref'd timers so the old process stays alive until the attempt is over (a pending promise
 *     alone does not keep Node running), leaves no handle behind so the process then exits by
 *     itself, and never calls process.exit.
 *   - It never throws: a restart must not fail because the hand-over failed. Exactly one
 *     stderr line says what happened, with a short reason and no value.
 *
 * Every side effect is injectable (`deps`), so it is tested with no daemon and no clock.
 */
import { isUsableCredentialSet } from './cred-store.js';

/** How long to wait for the replacement to come up healthy. */
export const HANDOFF_WAIT_MS = 20_000;
/** How often to look. */
export const HANDOFF_POLL_MS = 250;
/** Cap for the one HTTP request (the POST). */
export const HANDOFF_REQUEST_TIMEOUT_MS = 5_000;

const PREFIX = '[airtable-mcp] credential hand-over:';
const FIELDS_BY_MODE = Object.freeze({
  'direct-login': ['email', 'password', 'totpSecret'],
  byo: ['cookie', 'csrf'],
});
const filled = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * Turn the daemon's injected slot into what would be sent, or null when nothing should be.
 * `authMode` is the slot's, else this daemon's AIRTABLE_AUTH_MODE; only `byo` or
 * `direct-login` is ever sent. The slot must be usable for THAT mode. Returns copies.
 *
 * @param {Record<string, unknown> | null | undefined} slot  getInjectedCredentials()
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ authMode: 'byo'|'direct-login', body: Record<string, string> } | null}
 */
export function takeHandOverSnapshot(slot, env = process.env) {
  if (!slot || typeof slot !== 'object') return null;
  const fromEnv = String(env?.AIRTABLE_AUTH_MODE ?? '').toLowerCase();
  const authMode = slot.authMode === 'byo' || slot.authMode === 'direct-login'
    ? slot.authMode
    : (fromEnv === 'byo' || fromEnv === 'direct-login' ? fromEnv : null);
  if (!authMode || !isUsableCredentialSet(slot, authMode)) return null;
  const body = { authMode };
  for (const key of FIELDS_BY_MODE[authMode]) {
    if (filled(slot[key])) body[key] = slot[key];
  }
  return { authMode, body };
}

/** What a failure may say about itself: a code or a name, never the message (it could echo anything). */
function shortCause(error) {
  const code = error?.cause?.code ?? error?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code)) return code;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return 'timed out';
  return typeof error?.name === 'string' && /^[A-Za-z]{2,40}$/.test(error.name) ? error.name : 'error';
}

/**
 * @param {{
 *   snapshot: { authMode: string, body: Record<string, string> } | null | undefined,
 *   configDir: string,
 *   ownPid?: number,
 *   ownUuid?: string | null,
 *   deps?: {
 *     getStatus?: (opts: { configDir: string, healthTimeoutMs?: number }) => Promise<any>,
 *     fetch?: typeof fetch,
 *     sleep?: (ms: number) => Promise<void>,
 *     now?: () => number,
 *     log?: (line: string) => void,
 *     waitMs?: number, pollMs?: number, requestTimeoutMs?: number,
 *   },
 * }} args
 * @returns {Promise<{ outcome: 'handed-over'|'already-had'|'not-handed-over'|'skipped', pid?: number, reason?: string }>}
 */
export async function handOverCredentials({ snapshot, configDir, ownPid = process.pid, ownUuid = null, deps = {} }) {
  const body = snapshot?.body;
  const mode = body?.authMode;
  // Nothing to hand over: say nothing. Re-checked here, so a hand-written snapshot cannot
  // send what the daemon's own route would refuse anyway.
  if ((mode !== 'byo' && mode !== 'direct-login') || !isUsableCredentialSet(body, mode)) {
    return { outcome: 'skipped' };
  }

  const fetchFn = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))); // ref'd on purpose
  const now = deps.now ?? Date.now;
  const waitMs = deps.waitMs ?? HANDOFF_WAIT_MS;
  const pollMs = deps.pollMs ?? HANDOFF_POLL_MS;
  const requestTimeoutMs = deps.requestTimeoutMs ?? HANDOFF_REQUEST_TIMEOUT_MS;
  const say = (text) => {
    try { (deps.log ?? ((line) => console.error(line)))(`${PREFIX} ${text}`); } catch { /* logging must never fail a restart */ }
  };
  const getStatus = deps.getStatus ?? (async (opts) => (await import('./launcher.js')).getDaemonStatus(opts));

  // The old process must stay alive until this is over: a pending promise alone does not.
  const keepAlive = setInterval(() => {}, 1_000);

  /** The one loopback request, cut off after requestTimeoutMs. Resolves { ok, status } or throws. */
  const request = async (record, path, init) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs); // ref'd: it IS what bounds the request
    try {
      const response = await fetchFn(`http://127.0.0.1:${record.port}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${record.bearerToken}`, ...(init.headers ?? {}) },
        redirect: 'error', // never re-send the body to a Location (I-1)
        signal: controller.signal,
      });
      return { ok: response.ok, status: response.status };
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    // 1. Wait for a healthy daemon that is neither this process nor this daemon.
    const deadline = now() + waitMs;
    let record = null;
    let replacementHealth = null;
    for (;;) {
      try {
        const status = await getStatus({ configDir, healthTimeoutMs: 1_500 });
        const r = status?.record;
        if (status?.running && status?.healthy && r && typeof r.port === 'number' && typeof r.bearerToken === 'string'
          && r.pid !== ownPid && !(ownUuid && r.uuid === ownUuid)) {
          record = r;
          // The health body of THIS poll: when healthy it is the parsed /daemon/health. A fake
          // or an older reader may give none: "not known", and we go on to the POST.
          replacementHealth = status.health ?? null;
          break;
        }
      } catch { /* not readable yet: look again */ }
      if (now() >= deadline) break;
      await sleep(pollMs);
    }
    if (!record) {
      say(`not handed over: no replacement daemon became healthy within ${Math.round(waitMs / 1000)} s.`);
      return { outcome: 'not-handed-over', reason: 'no replacement' };
    }

    // 2. If it already holds credentials, they win.
    if (replacementHealth?.credentialsInjected === true) {
      say(`the replacement daemon (pid ${record.pid}) already has credentials; kept its own.`);
      return { outcome: 'already-had', pid: record.pid };
    }

    // 3. The one request that carries a credential.
    // ponytail: a push that lands between the health read of the poll above and this POST is
    // overwritten by ours (both normally carry the same credentials: the old daemon got them
    // from the same editor); a compare-and-set on the route is the upgrade.
    let push;
    try {
      push = await request(record, '/daemon/auth-credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (error) {
      say(`not handed over: the push to the replacement daemon (pid ${record.pid}) failed (${shortCause(error)}).`);
      return { outcome: 'not-handed-over', pid: record.pid, reason: shortCause(error) };
    }
    if (!push.ok) {
      say(`not handed over: the replacement daemon (pid ${record.pid}) refused the credentials (HTTP ${push.status}).`);
      return { outcome: 'not-handed-over', pid: record.pid, reason: `HTTP ${push.status}` };
    }
    say(`handed the credentials held in memory to the replacement daemon (pid ${record.pid}).`);
    return { outcome: 'handed-over', pid: record.pid };
  } catch (error) {
    // Unreachable by construction; a restart must still never fail because of this.
    say(`not handed over: ${shortCause(error)}.`);
    return { outcome: 'not-handed-over', reason: shortCause(error) };
  } finally {
    clearInterval(keepAlive);
  }
}
