/**
 * The opt-in cache of the Airtable login session for `direct-login` (SECURITY-CRITICAL).
 *
 * After a login the server may save the session (cookie header, csrf token, user id) so that a NEW
 * process reuses it until Airtable refuses it, instead of logging in again. Off by default: with
 * `AIRTABLE_SESSION_CACHE` unset nothing in this module reads, writes or starts anything.
 *
 * Where it lives: `<configDir>/session-cache.json` says whether a saved session exists and where.
 *   - backend `secret-store`: `{ v: 1, backend, savedAt }` and NO secret; the session is the item
 *     `slot: 'session'` of the operating system's secret store (secure-store.js).
 *   - backend `file`: `{ v: 1, backend, savedAt, session }`, mode 0o600, only when the machine has no
 *     secret store AND the switch is `file`.
 *
 * Rules this file lives by:
 *  1. No function here throws. A failure is a return value (`null`, `{ saved: false, reason }`).
 *  2. Nothing returned, logged or put in an error contains a cookie, a csrf token or an e-mail address.
 *     stderr lines carry an error CODE and a backend word only.
 *  3. Every I/O is injectable (`deps`) so a test never reaches a real store or the real home.
 *  4. The login guard and `login-guard.json` are not this module's business: restoring a session is
 *     not a login.
 *
 * ponytail: two processes saving at once can interleave (the last rename wins; the macOS piece write is
 * not locked across processes). A lock file around save is the upgrade.
 */
import {
  closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync,
  unlinkSync, writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  deleteSecureCredentials, readSecureCredentials, writeSecureCredentials,
} from './secure-store.js';

export const SESSION_CACHE_FILE = 'session-cache.json';
const POINTER_VERSION = 1;
const MAX_COOKIE_BYTES = 64 * 1024;
const MAX_FIELD_BYTES = 4096;
/** A pointer file is tiny (the file backend adds one session); anything larger is not ours. */
const MAX_POINTER_BYTES = 256 * 1024;
const BACKENDS = new Set(['secret-store', 'file']);
const STORE_CODES = new Set(['SECURE_STORE_UNAVAILABLE', 'SECURE_STORE_FAILED', 'SECURE_STORE_UNREADABLE']);

const OFF_WORDS = new Set(['', 'off', '0', 'false', 'no']);
const STORE_WORDS = new Set(['secret-store', 'on', '1', 'true', 'yes']);

const UNKNOWN_VALUE_LINE =
  '[airtable-mcp] AIRTABLE_SESSION_CACHE has an unknown value; the session cache stays off (known values: off, secret-store, file).';

// ---------------------------------------------------------------------------
// Dependencies and the test seam
// ---------------------------------------------------------------------------

function realDeps() {
  return {
    writeSecure: writeSecureCredentials,
    readSecure: readSecureCredentials,
    deleteSecure: deleteSecureCredentials,
    fs: {
      closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, unlinkSync, writeSync,
    },
    // O_NOFOLLOW, O_NONBLOCK and O_NOCTTY do not exist on Windows: a missing constant is simply left out.
    readFlags: (fsConstants.O_RDONLY | 0) | (fsConstants.O_NOFOLLOW | 0) | (fsConstants.O_NONBLOCK | 0) | (fsConstants.O_NOCTTY | 0),
    platform: process.platform,
    getuid: typeof process.getuid === 'function' ? () => process.getuid() : null,
    now: () => Date.now(),
    stderr: (line) => { process.stderr.write(`${line}\n`); },
  };
}

let defaultOverrides = null;
/** Lines already written this process (each is written once): keyed by a short word. */
const written = new Set();

/**
 * Test seam (like `resetStoredCredentialsForTest` in daemon/cred-store.js): replace the module's default
 * deps for the whole process. Called with no argument it restores the real ones. Also forgets which
 * once-per-process stderr lines were written.
 */
export function resetSessionCacheForTest(overrides) {
  defaultOverrides = overrides ?? null;
  written.clear();
}

function resolveDeps(deps) {
  const real = realDeps();
  const base = defaultOverrides ?? {};
  const own = deps ?? {};
  const out = { ...real, ...base, ...own };
  out.fs = { ...real.fs, ...(base.fs ?? {}), ...(own.fs ?? {}) };
  return out;
}

function say(d, line) {
  try { d.stderr(line); } catch { /* a closed stderr must never matter */ }
}

function sayOnce(d, key, line) {
  if (written.has(key)) return;
  written.add(key);
  say(d, line);
}

// ---------------------------------------------------------------------------
// The switch
// ---------------------------------------------------------------------------

/**
 * `AIRTABLE_SESSION_CACHE` -> 'off' | 'secret-store' | 'file'. An unknown value is `off`, with one stderr
 * line per process that does not print the value.
 */
export function sessionCacheMode(env = process.env, deps) {
  let raw;
  try { raw = env?.AIRTABLE_SESSION_CACHE; } catch { raw = undefined; }
  if (raw === undefined || raw === null) return 'off';
  const v = String(raw).trim().toLowerCase();
  if (OFF_WORDS.has(v)) return 'off';
  if (STORE_WORDS.has(v)) return 'secret-store';
  if (v === 'file') return 'file';
  sayOnce(resolveDeps(deps), 'unknown-mode', UNKNOWN_VALUE_LINE);
  return 'off';
}

// ---------------------------------------------------------------------------
// The session shape
// ---------------------------------------------------------------------------

export function normalizeEmail(value) {
  return String(value ?? '').trim().toLowerCase();
}

const HAS_CONTROL = /[\u0000-\u001f\u007f]/;

function textField(value, max) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > max || HAS_CONTROL.test(value)) return undefined;
  return value;
}

/** A clean `{ email, cookieHeader, csrfToken, userId }` or null when `value` is not a usable session. */
export function normalizeSession(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const email = normalizeEmail(typeof value.email === 'string' ? value.email : '');
  const cookie = value.cookieHeader;
  if (!email || email.length > MAX_FIELD_BYTES) return null;
  if (typeof cookie !== 'string' || cookie.length === 0 || HAS_CONTROL.test(cookie)) return null;
  if (Buffer.byteLength(cookie, 'utf8') > MAX_COOKIE_BYTES) return null;
  const csrfToken = textField(value.csrfToken, MAX_FIELD_BYTES);
  const userId = textField(value.userId, MAX_FIELD_BYTES);
  if (csrfToken === undefined || userId === undefined) return null;
  return { email, cookieHeader: cookie, csrfToken, userId };
}

// ---------------------------------------------------------------------------
// The pointer file
// ---------------------------------------------------------------------------

const pointerPath = (configDir) => path.join(configDir, SESSION_CACHE_FILE);

/** { state: 'absent' | 'present' | 'error', st } through lstat (a symlink is never followed). */
function statPointer(d, file) {
  try {
    return { state: 'present', st: d.fs.lstatSync(file) };
  } catch (e) {
    return e && e.code === 'ENOENT' ? { state: 'absent' } : { state: 'error' };
  }
}

/** Temp files of an interrupted save (they can hold a session): `session-cache.json.<pid>.<rand>.tmp`. */
const TEMP_PREFIX = `${SESSION_CACHE_FILE}.`;
const STALE_TEMP_MS = 60_000;

/**
 * Remove temp files of an interrupted save from the config dir, by name, with `unlink` (a link named like
 * one is removed itself, never followed). `olderThanMs` null removes all of them (a deliberate delete);
 * a number removes those older than that (a save sweeps before it writes). Best effort, never throws.
 * Resolves how many were removed.
 */
function sweepTemps(d, configDir, olderThanMs) {
  let removed = 0;
  try {
    for (const name of d.fs.readdirSync(configDir)) {
      if (!name.startsWith(TEMP_PREFIX) || !name.endsWith('.tmp') || name.length <= TEMP_PREFIX.length + 4) continue;
      const full = path.join(configDir, name);
      try {
        if (olderThanMs !== null) {
          const st = d.fs.lstatSync(full);
          if (!(d.now() - st.mtimeMs > olderThanMs)) continue;
        }
        d.fs.unlinkSync(full);
        removed += 1;
      } catch { /* best effort: a directory, a vanished file */ }
    }
  } catch { /* the directory may not exist yet */ }
  return removed;
}

/** Parse the pointer text into `{ backend, savedAt, session? }` or null when it is not ours. Never returns a thrown message. */
function parsePointer(text) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.v !== POINTER_VERSION || !BACKENDS.has(value.backend)) return null;
  if (typeof value.savedAt !== 'string' || value.savedAt.length > 64) return null;
  if (value.backend === 'file') {
    const session = normalizeSession(value.session);
    if (!session) return null;
    return { backend: 'file', savedAt: value.savedAt, session };
  }
  return { backend: 'secret-store', savedAt: value.savedAt };
}

/**
 * Read the pointer file THROUGH A DESCRIPTOR, so what is checked is what is read: the file is opened
 * without following a symlink and without blocking on a FIFO (`O_NOFOLLOW | O_NONBLOCK`, each left out
 * where the platform has none), `fstat` on that descriptor must say regular file, (POSIX) the user's own,
 * no group or other bits, and no more than MAX_POINTER_BYTES, all BEFORE anything is read.
 * { kind: 'ok', pointer } | { kind: 'malformed' } | { kind: 'unreadable' } | { kind: 'refused', word }
 * (`word` says why, for stderr).
 */
function readPointer(d, file) {
  let fd;
  try {
    fd = d.fs.openSync(file, d.readFlags);
  } catch (e) {
    // ELOOP (EMLINK on some BSDs): a symlink took the place of the file after it was looked at.
    if (e && (e.code === 'ELOOP' || e.code === 'EMLINK')) return { kind: 'refused', word: 'not a regular file' };
    return { kind: 'unreadable' };
  }
  try {
    let st;
    try { st = d.fs.fstatSync(fd); } catch { return { kind: 'unreadable' }; }
    if (!st.isFile()) return { kind: 'refused', word: 'not a regular file' };
    if (d.platform !== 'win32') {
      if (typeof d.getuid === 'function' && st.uid !== d.getuid()) return { kind: 'refused', word: 'owned by another user' };
      if ((st.mode & 0o077) !== 0) return { kind: 'refused', word: 'readable by others' };
    }
    if (!(st.size <= MAX_POINTER_BYTES)) return { kind: 'refused', word: 'too large' };

    // Bounded read: at most one byte more than allowed, so a file that grew after the fstat is caught.
    const buffer = Buffer.alloc(MAX_POINTER_BYTES + 1);
    let length = 0;
    try {
      for (;;) {
        const n = d.fs.readSync(fd, buffer, length, buffer.length - length, null);
        if (!n) break;
        length += n;
        if (length >= buffer.length) break;
      }
    } catch {
      return { kind: 'unreadable' };
    }
    if (length > MAX_POINTER_BYTES) return { kind: 'refused', word: 'too large' };
    const pointer = parsePointer(buffer.toString('utf8', 0, length));
    return pointer ? { kind: 'ok', pointer } : { kind: 'malformed' };
  } finally {
    try { d.fs.closeSync(fd); } catch { /* best effort */ }
  }
}

/** Atomic private write: unique temp name in the same directory, flag wx, mode 0o600, then rename. Throws on failure. */
function writePointerAtomic(d, configDir, object) {
  const file = pointerPath(configDir);
  d.fs.mkdirSync(configDir, { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  sweepTemps(d, configDir, STALE_TEMP_MS); // leftovers of an interrupted save hold a session in plaintext
  let fd = null;
  try {
    fd = d.fs.openSync(tmp, 'wx', 0o600);
    d.fs.writeSync(fd, JSON.stringify(object));
    d.fs.closeSync(fd);
    fd = null;
    d.fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== null) { try { d.fs.closeSync(fd); } catch { /* best effort */ } }
    try { d.fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw e;
  }
}

/**
 * Unlink the pointer path itself (never what a symlink points at). { removed, failed }: ENOENT (someone else
 * removed it first) is neither; any other failure that `rm` cannot clear either is `failed`.
 */
function removePointer(d, file) {
  try {
    d.fs.unlinkSync(file);
    return { removed: true, failed: false };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { removed: false, failed: false };
    try { d.fs.rmSync(file, { force: true }); return { removed: true, failed: false }; } catch (e2) {
      return e2 && e2.code === 'ENOENT' ? { removed: false, failed: false } : { removed: false, failed: true };
    }
  }
}

// ---------------------------------------------------------------------------
// Public: info (no OS tool, no session)
// ---------------------------------------------------------------------------

/** What `status` shows: is a saved session there, and where. Reads only the pointer file; never starts an OS tool. */
export function readSessionCacheInfo({ configDir, deps } = {}) {
  try {
    const d = resolveDeps(deps);
    const file = pointerPath(configDir);
    const found = statPointer(d, file);
    if (found.state === 'absent') return { present: false, backend: null, savedAt: null };
    if (found.state === 'error') return { present: true, backend: null, savedAt: null };
    const read = readPointer(d, file);
    if (read.kind !== 'ok') return { present: true, backend: null, savedAt: null };
    return { present: true, backend: read.pointer.backend, savedAt: read.pointer.savedAt };
  } catch {
    return { present: true, backend: null, savedAt: null };
  }
}

// ---------------------------------------------------------------------------
// Public: delete
// ---------------------------------------------------------------------------

/**
 * Remove the saved session: the pointer file (unlinked itself) and the secret-store item. The store is
 * touched only when the item can be there (the pointer said `secret-store`, or it was unreadable) or when
 * `force` says an explicit user action asked for it. With no pointer and no `force` NO OS tool is started.
 * Resolves `{ removed }`, plus `error: <code>` when part of the removal failed (a code, never a message).
 */
export async function deleteCachedSession({ configDir, force = false, deps } = {}) {
  try {
    const d = resolveDeps(deps);
    const file = pointerPath(configDir);
    const found = statPointer(d, file);
    let touchStore = force === true;
    let removed = false;
    let error;

    if (found.state === 'present') {
      // Anything that is not a readable pointer of ours may have an item behind it: touch the store then.
      const read = readPointer(d, file);
      if (read.kind !== 'ok' || read.pointer.backend === 'secret-store') touchStore = true;
      const gone = removePointer(d, file);
      removed = gone.removed;
      if (gone.failed) error = 'FILE_WRITE_FAILED';
    } else if (found.state === 'error') {
      touchStore = true;
    }
    // Temp files of an interrupted save can hold a session in plaintext: they go too.
    if (sweepTemps(d, configDir, null) > 0) removed = true;

    if (touchStore) {
      try {
        if (await d.deleteSecure({ configDir, slot: 'session' })) removed = true;
      } catch (e) {
        // The FIRST failure wins: a plaintext file that could not be removed must not be hidden behind the
        // UNAVAILABLE a machine with no secret store answers to every forced delete.
        error = error ?? (STORE_CODES.has(e?.code) ? e.code : 'SECURE_STORE_FAILED');
      }
    }
    return error ? { removed, error } : { removed };
  } catch {
    return { removed: false, error: 'FILE_WRITE_FAILED' };
  }
}

// ---------------------------------------------------------------------------
// Public: load
// ---------------------------------------------------------------------------

/** Remove a saved copy the load refused, tell stderr why (a code word only). */
async function dropAndSay(d, configDir, word) {
  say(d, `[session-cache] the saved session was refused (${word}) and removed.`);
  await deleteCachedSession({ configDir, force: false, deps: d });
}

/**
 * The saved session for this config dir, or null. See the module comment for the rules; in short: a
 * missing pointer starts nothing; a pointer that is not ours / unsafe / for another account / not allowed
 * by the current switch is removed; a locked or missing secret store keeps everything and answers null.
 */
export async function loadCachedSession({ configDir, mode, email, deps } = {}) {
  try {
    if (mode !== 'secret-store' && mode !== 'file') return null;
    // The account binding is mandatory: a caller that has no e-mail has nothing to compare a session with.
    if (!normalizeEmail(email)) return null;
    const d = resolveDeps(deps);
    const file = pointerPath(configDir);
    const found = statPointer(d, file);
    if (found.state !== 'present') return null; // absent or unreadable by lstat: no OS tool, nothing to judge

    // The lstat above only says that something is there. Whether it may be read (a regular file, never a
    // followed symlink, on POSIX the user's own and closed to everyone else) is decided on the descriptor
    // it is read from. A symlink or a FIFO at the path is refused here without being read.
    if (!found.st.isFile()) { await dropAndSay(d, configDir, 'not a regular file'); return null; }
    const read = readPointer(d, file);
    if (read.kind === 'refused') { await dropAndSay(d, configDir, read.word); return null; }
    if (read.kind === 'unreadable') return null; // cannot be judged now; nothing is changed
    if (read.kind === 'malformed') { await dropAndSay(d, configDir, 'malformed'); return null; }
    const pointer = read.pointer;

    if (pointer.backend === 'file' && mode === 'secret-store') {
      await dropAndSay(d, configDir, 'a file copy is not allowed by the current setting');
      return null;
    }

    let session;
    if (pointer.backend === 'file') {
      session = pointer.session;
    } else {
      let stored;
      try {
        stored = await d.readSecure({ configDir, slot: 'session' });
      } catch (e) {
        if (e?.code === 'SECURE_STORE_UNREADABLE') {
          await dropAndSay(d, configDir, 'SECURE_STORE_UNREADABLE');
        } else {
          say(d, `[session-cache] the secret store could not be read (${STORE_CODES.has(e?.code) ? e.code : 'SECURE_STORE_FAILED'}); the saved session was kept.`);
        }
        return null;
      }
      if (stored === null || stored === undefined) {
        removePointer(d, file); // the item is gone: the pointer no longer points at anything
        return null;
      }
      session = stored.kind === 'session' ? normalizeSession(stored) : null;
      if (!session) { await dropAndSay(d, configDir, 'malformed'); return null; }
    }

    if (normalizeEmail(email) !== session.email) {
      await dropAndSay(d, configDir, 'another account');
      return null;
    }
    return { session, backend: pointer.backend, savedAt: pointer.savedAt };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Public: save
// ---------------------------------------------------------------------------

/**
 * Save the session. The secret store first; the private file only when the store is UNAVAILABLE and the
 * switch is `file`. Resolves `{ saved: true, backend }` or `{ saved: false, reason }` (a code).
 */
export async function saveCachedSession({ configDir, mode, session, deps } = {}) {
  try {
    if (mode !== 'secret-store' && mode !== 'file') return { saved: false, reason: 'OFF' };
    const clean = normalizeSession(session);
    if (!clean) return { saved: false, reason: 'INVALID_SESSION' };
    const d = resolveDeps(deps);
    const savedAt = new Date(d.now()).toISOString();

    let storeCode = null;
    try {
      await d.writeSecure({ kind: 'session', ...clean }, { configDir, slot: 'session' });
    } catch (e) {
      storeCode = STORE_CODES.has(e?.code) ? e.code : 'SECURE_STORE_FAILED';
    }

    if (storeCode === null) {
      try {
        writePointerAtomic(d, configDir, { v: POINTER_VERSION, backend: 'secret-store', savedAt });
      } catch {
        // No pointer, so the item would never be read: do not leave it behind.
        try { await d.deleteSecure({ configDir, slot: 'session' }); } catch { /* best effort */ }
        return { saved: false, reason: 'FILE_WRITE_FAILED' };
      }
      return { saved: true, backend: 'secret-store' };
    }

    if (storeCode === 'SECURE_STORE_UNAVAILABLE' && mode === 'file') {
      try {
        writePointerAtomic(d, configDir, { v: POINTER_VERSION, backend: 'file', savedAt, session: clean });
      } catch {
        return { saved: false, reason: 'FILE_WRITE_FAILED' };
      }
      return { saved: true, backend: 'file' };
    }
    return { saved: false, reason: storeCode };
  } catch {
    return { saved: false, reason: 'FILE_WRITE_FAILED' };
  }
}

/**
 * One stderr line per process when a save did not happen: the reason CODE, and for an unavailable store
 * under `secret-store` the way to allow a private file. Never a value.
 */
export function noteSessionNotSaved({ reason, mode, deps } = {}) {
  const d = resolveDeps(deps);
  const hint = reason === 'SECURE_STORE_UNAVAILABLE' && mode === 'secret-store'
    ? ' This machine has no secret store; AIRTABLE_SESSION_CACHE=file allows a private file instead.'
    : '';
  sayOnce(d, 'not-saved', `[session-cache] the login session was not saved (${String(reason)}).${hint}`);
}
