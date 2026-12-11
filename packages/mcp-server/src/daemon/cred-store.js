/**
 * In-memory injected credential store (SECURITY-CRITICAL).
 *
 * Holds live Airtable credentials — a session cookie (+CSRF) for `byo`, or
 * email/password/TOTP-secret for `direct-login` — delivered to the shared
 * daemon AT RUNTIME over the bearer-authenticated POST /daemon/auth-credentials
 * endpoint (src/daemon/server.js).
 *
 * These credentials live in THIS PROCESS'S MEMORY ONLY. They are:
 *   - NEVER written to disk (no file, no lockfile, no settings).
 *   - NEVER logged (not by the debug-tracer, not to stdout/stderr).
 *   - Gone when the process exits, or when clearInjectedCredentials() is called.
 *     The ONE exception is a `manage_daemon restart`: the daemon that was asked to
 *     restart hands them to its replacement over the same bearer-authenticated local
 *     route they arrived by (POST /daemon/auth-credentials, credential-handoff.js),
 *     because the replacement is a new process and would otherwise start with nothing.
 *     A stop, a crash or a reboot still loses them; whoever delivered them must deliver
 *     them again.
 *
 * The daemon deliberately does NOT receive credentials in its environment (env
 * is inheritable/inspectable), so this in-memory channel is how it gets them.
 * Loaders (byo-credentials, direct-login) read this store FIRST, then fall back
 * to env, then file — so with an empty store, behavior is unchanged.
 *
 * A SECOND slot (below) holds what was loaded from the operating system's secret
 * store (src/secure-store.js). It is a memory copy only, filled lazily by
 * primeStoredCredentials() or by the daemon route after it writes the store.
 * This module never WRITES the store and never logs a credential.
 *
 * Do NOT add persistence or logging of values here.
 *
 * @typedef {Object} InjectedCredentials
 * @property {'byo'|'direct-login'} [authMode]
 * @property {string} [cookie]
 * @property {string} [csrf]
 * @property {string} [email]
 * @property {string} [password]
 * @property {string} [totpSecret]
 */

import { readSecureCredentials } from '../secure-store.js';

/** @type {InjectedCredentials | null} */
let injected = null;

// Push grace window (see armPushGrace). Time + waiters only — never credentials.
let graceEndsAt = 0;
/** @type {Set<() => void>} */
const graceWaiters = new Set();

/**
 * Store the injected credentials, replacing any previous set. A shallow copy is
 * kept so a later mutation of the caller's object can't reach into the store
 * (all fields are primitive strings, so shallow is sufficient). Passing null /
 * undefined / a non-object clears the store.
 *
 * @param {InjectedCredentials | null | undefined} creds
 */
export function setInjectedCredentials(creds) {
  if (!creds || typeof creds !== 'object') {
    injected = null;
    return;
  }
  injected = { ...creds };
  // Release everyone who is waiting for exactly this push.
  for (const release of [...graceWaiters]) release();
}

/**
 * @returns {InjectedCredentials | null} a fresh shallow copy of the stored
 *   credentials (mutating the returned object never corrupts the store), or
 *   null when nothing is injected.
 */
export function getInjectedCredentials() {
  return injected ? { ...injected } : null;
}

const filled = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * True when `creds` could log in: `direct-login` needs a non-blank email and password, `byo` a
 * non-blank cookie. Without a `mode` either shape counts. The one test the daemon's health
 * (`credentialsInjected`), `manage_daemon` (doctor, status) and the restart hand-over all use.
 *
 * @param {InjectedCredentials | null | undefined} creds
 * @param {'byo'|'direct-login'} [mode]
 */
export function isUsableCredentialSet(creds, mode) {
  if (!creds || typeof creds !== 'object') return false;
  const direct = filled(creds.email) && filled(creds.password);
  const cookie = filled(creds.cookie);
  if (mode === 'direct-login') return direct;
  if (mode === 'byo') return cookie;
  return direct || cookie;
}

/** Drop the injected credentials from memory. */
export function clearInjectedCredentials() {
  injected = null;
  graceEndsAt = 0;
  for (const release of [...graceWaiters]) release();
}

/**
 * Open the push grace window: the editor extension delivers credentials only
 * after it notices the daemon's lockfile, ~1 s after start-up, so a tool call
 * that reaches a brand-new daemon before then would otherwise fail with
 * *_CREDENTIALS_MISSING although the credentials are on their way. Calling again
 * replaces the window.
 *
 * @param {number} ms window length from now
 */
export function armPushGrace(ms) {
  graceEndsAt = Date.now() + Math.max(0, Number(ms) || 0);
}

/**
 * Resolves at once when credentials are already injected, the window was never
 * armed, or it has ended. Otherwise resolves when credentials are next injected
 * or the window ends, whichever comes first.
 *
 * @returns {Promise<void>}
 */
export function waitForPushGrace() {
  const remaining = graceEndsAt - Date.now();
  if (injected || remaining <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    // unref: waiting for a push must never keep the process alive.
    const timer = setTimeout(() => release(), remaining);
    timer.unref?.();
    function release() {
      clearTimeout(timer);
      graceWaiters.delete(release);
      resolve();
    }
    graceWaiters.add(release);
  });
}

// ── Secure-store slot ─────────────────────────────────────────────────

/** @type {InjectedCredentials | null} */
let stored = null;
/** @type {{ state: string, backend: string | null, reason: string | null }} */
let storedStatus = { state: 'not-read', backend: null, reason: null };
/** The read in progress (shared by every caller); null when none is running. */
let primeInFlight = null;
/** True once a read settled (or a set replaced it). Only an unsettled slot or a retryable result reads again. */
let primed = false;
/** When the last read settled (clock below); gates the re-read of a negative result. */
let primedAt = 0;
/**
 * True while a `loaded` slot is known to have been tried and refused (a rejected login, an
 * expired byo cookie): it may be read again under the 30 second rule. The old value stays in
 * use until a re-read replaces it.
 */
let stale = false;
/** Bumped by every set/reset so a read that was in flight when it happened cannot overwrite it. */
let storedGeneration = 0;
/** Test seams: a reader used when primeStoredCredentials is not given one, and the clock. */
let readerOverride = null;
let clockOverride = null;

const clock = () => (clockOverride ?? Date.now)();

/**
 * A process that found nothing must be able to notice credentials saved later (the
 * user runs `credentials set` in another terminal) without a restart, but a read can
 * start an OS tool (PowerShell on Windows), so a negative result is re-read at most
 * this often. `loaded` is never re-read; `unreadable` (the store holds something
 * broken) is not retried either, only a new save changes that.
 */
export const STORED_REREAD_INTERVAL_MS = 30_000;
const RETRYABLE_STATES = new Set(['empty', 'unavailable', 'failed']);

const BACKEND_BY_PLATFORM = { win32: 'dpapi', darwin: 'keychain', linux: 'secret-service' };
const MAX_REASON_CHARS = 200;

function backendFor(deps) {
  return BACKEND_BY_PLATFORM[deps?.platform ?? process.platform] ?? null;
}

/** First line of an error message. secure-store.js guarantees it holds no secret. */
function reasonOf(err) {
  const text = String(err && err.message !== undefined ? err.message : err ?? '');
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  return line.slice(0, MAX_REASON_CHARS) || null;
}

function isCredentialObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
}

/** @returns {InjectedCredentials | null} a copy of what was loaded from the secure store. */
export function getStoredCredentials() {
  return stored ? { ...stored } : null;
}

/**
 * Put `creds` in the stored slot (null clears it). The daemon route calls this
 * after it wrote or deleted the secure store, so memory and store agree without a
 * second OS read; it also counts as a settled read.
 *
 * @param {InjectedCredentials | null | undefined} creds
 * @param {{ backend?: string | null }} [info]
 */
export function setStoredCredentials(creds, info = {}) {
  storedGeneration += 1;
  const backend = info.backend ?? storedStatus.backend ?? backendFor();
  if (isCredentialObject(creds)) {
    stored = { ...creds };
    storedStatus = { state: 'loaded', backend, reason: null };
  } else {
    stored = null;
    storedStatus = { state: 'empty', backend, reason: null };
  }
  primed = true;
  stale = false;
  primedAt = clock();
}

/**
 * Load the secure store into the stored slot. ONE shared read per process while
 * the result is `loaded` or `unreadable`; after `empty`, `unavailable` or `failed`
 * a later call reads again, but no more often than STORED_REREAD_INTERVAL_MS.
 * Concurrent callers share one read; a call that does not read returns the settled
 * status at once. Never throws.
 */
export function primeStoredCredentials({ configDir, deps, read, now } = {}) {
  if (primeInFlight) return primeInFlight;
  const at = now ?? clock;
  if (primed && ((!RETRYABLE_STATES.has(storedStatus.state) && !stale) || at() - primedAt < STORED_REREAD_INTERVAL_MS)) {
    return Promise.resolve(getStoredCredentialsStatus());
  }
  const generation = storedGeneration;
  const reader = read ?? readerOverride ?? readSecureCredentials;
  const running = (async () => {
    await null; // `running` must be assigned before this body can finish (a reader may throw synchronously)
    let next;
    try {
      const result = await reader({ configDir, deps });
      next = isCredentialObject(result)
        ? { creds: { ...result }, status: { state: 'loaded', backend: backendFor(deps), reason: null } }
        : { creds: null, status: { state: 'empty', backend: backendFor(deps), reason: null } };
    } catch (err) {
      const state = err?.code === 'SECURE_STORE_UNAVAILABLE' ? 'unavailable'
        : err?.code === 'SECURE_STORE_UNREADABLE' ? 'unreadable'
        : 'failed';
      next = { creds: null, status: { state, backend: backendFor(deps), reason: reasonOf(err) } };
    }
    if (generation === storedGeneration) {
      stored = next.creds;
      storedStatus = next.status;
      primed = true;
      stale = false;
      primedAt = at();
    }
    if (primeInFlight === running) primeInFlight = null;
    return getStoredCredentialsStatus();
  })();
  primeInFlight = running;
  return running;
}

/**
 * The credentials in the `loaded` slot were tried and refused: let them be read again under
 * the 30 second rule, so a person who saved new ones in another terminal is picked up
 * without restarting this process. The old value stays usable until a re-read replaces it.
 * Callers mark only when the stored copy is what was used (no in-memory push supplied it).
 * A slot that is not `loaded` already re-reads (or is deliberately not retried): no-op.
 */
export function markStoredCredentialsStale() {
  if (storedStatus.state === 'loaded') stale = true;
}

/** True between markStoredCredentialsStale() and the re-read that replaces the slot. */
export function isStoredCredentialsStale() {
  return stale;
}

/**
 * Re-read the slot if (and only if) it was marked stale; resolves at once otherwise, so the
 * normal path never starts an OS read. The 30 second spacing still applies.
 */
export function refreshStaleStoredCredentials(options) {
  return stale ? primeStoredCredentials(options) : Promise.resolve(getStoredCredentialsStatus());
}

/** What the secure-store slot knows. Never carries a credential value. */
export function getStoredCredentialsStatus() {
  return { ...storedStatus };
}

/**
 * Tests only: forget the stored slot and its read history. `read` replaces the real
 * secure-store reader for later primeStoredCredentials() calls that pass none (the
 * resolvers call it with no arguments), `now` replaces the clock that spaces
 * re-reads; the next reset removes both.
 */
export function resetStoredCredentialsForTest({ read, now } = {}) {
  storedGeneration += 1;
  stored = null;
  storedStatus = { state: 'not-read', backend: null, reason: null };
  primeInFlight = null;
  primed = false;
  primedAt = 0;
  stale = false;
  readerOverride = read ?? null;
  clockOverride = now ?? null;
}
