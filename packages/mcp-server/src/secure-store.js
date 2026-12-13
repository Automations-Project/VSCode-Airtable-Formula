/**
 * OS-native credential store (SECURITY-CRITICAL, opt-in).
 *
 * Keeps the user's Airtable credentials in the operating system's own secret
 * store using only programs the OS ships: Windows DPAPI (via Windows
 * PowerShell 5.1, ciphertext in `<configDir>/credentials.secure`), the macOS
 * login Keychain (`/usr/bin/security`) and the Linux Secret Service
 * (`secret-tool`). No npm dependency, no native module.
 *
 * Rules this file lives by (see the task brief):
 *  1. A secret, or any encoding of it, reaches an OS tool ONLY on its stdin and
 *     comes back ONLY on its stdout. Never argv, never an environment variable,
 *     never a temp file, never interpolated into a script: the PowerShell
 *     scripts below are constants.
 *  2. Nothing thrown or returned contains a secret or an encoding of one.
 *     Tool stderr is redacted first, then cut to its first line / 200 chars.
 *  3. This module never writes to stdout or stderr.
 *  4. Every child: no shell, windowsHide, 15 s timeout then kill, piped stdio.
 *  5. Tools are run by absolute path (no PATH lookup).
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getHomeDir } from './paths.js';

const SERVICE = 'airtable-user-mcp';
const DEFAULT_TIMEOUT_MS = 15_000;
/** Extra wait on top of the child timeout before the module gives up on `run` itself. */
const TIMEOUT_GRACE_MS = 500;
const MAX_REASON_CHARS = 200;
const WINDOWS_FILE = 'credentials.secure';
const SESSION_WINDOWS_FILE = 'session.secure';
const SECURITY = '/usr/bin/security';
const SECRET_TOOL_PATHS = ['/usr/bin/secret-tool', '/bin/secret-tool', '/usr/local/bin/secret-tool'];
const PROBE_ACCOUNT = 'availability-probe';

/**
 * macOS keeps the base64 payload as CHUNKS: `security -i` reads its commands a line at a time and
 * the size of that line buffer is not something we can verify, so no line is ever longer than
 * about 600 characters. Piece i lives under account `<key>.<i>`; the head, under `<key>`, holds
 * `v3:<count>:<total length of the base64>` (short, not secret; the length only has to catch a
 * missing or truncated piece, so NO digest of the payload is ever stored). Two earlier forms are
 * still read so nothing already stored is lost: `v2:<count>:<sha256>` (count checked, hash field
 * ignored) and a head that is neither (the single-item form: its value IS the whole base64).
 */
const CHUNK_CHARS = 512;
const MAX_PIECES = 4096;
const HEAD_V3_RE = /^v3:(\d{1,6}):(\d{1,9})$/;
const HEAD_V2_RE = /^v2:(\d{1,6}):([0-9a-f]{64})$/;
/** No stored or returned base64 is longer than this (MAX_PIECES pieces); anything beyond is refused before any pattern runs. */
const MAX_B64_CHARS = 4 * 1024 * 1024;
/** Tool output and error text are cut to this before a pattern is applied to them. */
const MAX_PATTERN_TEXT = 8192;
/**
 * Memory bound for redaction: text longer than this is cut to it (after which a known secret that
 * crosses the cut is scrubbed as a prefix). Literal replacement is linear, so this is not a
 * regular-expression bound.
 */
const MAX_REDACT_INPUT = 2 * 1024 * 1024;
/** A crossing prefix shorter than this is not treated as a secret fragment. */
const MIN_CROSSING_PREFIX = 8;
/** Windows temp files older than this are leftovers of a crashed writer. */
const STALE_TEMP_MS = 60_000;

const UNAVAILABLE = 'SECURE_STORE_UNAVAILABLE';
const FAILED = 'SECURE_STORE_FAILED';
const UNREADABLE = 'SECURE_STORE_UNREADABLE';

/** Linux: stderr that means "there is no Secret Service here" rather than "this call failed". */
const NO_SERVICE_RE = /d-?bus|autolaunch|secret collection|org\.freedesktop|no such (?:secret|object|interface)|not provided by any|could not connect|connection refused|unable to (?:open|connect)/i;

// ---------------------------------------------------------------------------
// Windows PowerShell scripts. CONSTANTS: the secret is never part of this text,
// it arrives on stdin. No double quotes, so argv quoting cannot change them.
// ---------------------------------------------------------------------------
const PS_PRELUDE =
  "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; " +
  'Add-Type -AssemblyName System.Security; ' +
  '$enc = New-Object System.Text.UTF8Encoding($false); ' +
  '[Console]::InputEncoding = $enc; [Console]::OutputEncoding = $enc; ';

const PS_PROTECT_SCRIPT =
  PS_PRELUDE +
  '$text = [Console]::In.ReadToEnd(); ' +
  '$blob = [System.Security.Cryptography.ProtectedData]::Protect($enc.GetBytes($text), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
  '[Console]::Out.Write([Convert]::ToBase64String($blob))';

// Exit code 3 means exactly one thing: the base64 decode or Unprotect of the STORED blob
// failed (the blob is damaged, or belongs to another user or machine). Any other failure
// (Constrained Language Mode, a failed Add-Type, antivirus...) keeps PowerShell's own
// non-zero exit code and is NOT reported as corrupt credentials.
const PS_UNPROTECT_SCRIPT =
  PS_PRELUDE +
  '$text = [Console]::In.ReadToEnd().Trim(); ' +
  'try { $bytes = [System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($text), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser) } catch { exit 3 }; ' +
  '[Console]::Out.Write($enc.GetString($bytes))';

const PS_UNREADABLE_EXIT = 3;

/** The two constant scripts, exported so tests can prove the scripts never carry a secret. */
export const POWERSHELL_SCRIPTS = Object.freeze({ protect: PS_PROTECT_SCRIPT, unprotect: PS_UNPROTECT_SCRIPT });

function powershellArgs(script) {
  return ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-Command', script];
}

// ---------------------------------------------------------------------------
// Default runner: the real spawn.
// ---------------------------------------------------------------------------

/** After SIGTERM, how long a child gets before SIGKILL (POSIX). */
const KILL_GRACE_MS = 300;
/** After the program EXITS, how long to wait for its pipes to close before settling without `close`. */
const EXIT_GRACE_MS = 500;

/**
 * Run a program. Resolves { code, stdout, stderr } for ANY exit code; rejects
 * only when the program cannot be started or outlives `timeoutMs` (then the
 * child is killed, SIGKILLed after a short grace on POSIX, every pipe is
 * destroyed, and the promise settles AT the timeout whether or not `close`
 * ever arrives; the error carries `timedOut = true`). A `timeoutMs` that is
 * not a finite positive number means the default.
 */
export function runCommand({ file, args = [], input, timeoutMs } = {}) {
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let exitTimer;
    let killTimer;
    const out = [];
    const err = [];
    let child;

    const destroyStreams = () => {
      if (!child) return;
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        try { stream && stream.destroy(); } catch { /* already closed */ }
      }
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitTimer);
      destroyStreams();
      fn(value);
    };
    const result = (code) => ({
      code: typeof code === 'number' ? code : -1,
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
    });

    try {
      child = spawn(file, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      reject(e);
      return;
    }

    timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      if (process.platform !== 'win32') {
        // A child that ignores SIGTERM must not outlive us. (Windows termination is already forceful.)
        killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, KILL_GRACE_MS);
      }
      const e = new Error(`${path.basename(String(file))} timed out after ${limit} ms`);
      e.timedOut = true;
      finish(reject, e);
    }, limit);

    child.on('error', (e) => finish(reject, e));
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => {});
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('exit', (code) => {
      clearTimeout(killTimer);
      // `close` waits for every pipe; a grandchild that inherited one would hold us until the timeout.
      if (!settled) exitTimer = setTimeout(() => finish(resolve, result(code)), EXIT_GRACE_MS);
    });
    child.on('close', (code) => {
      clearTimeout(killTimer);
      finish(resolve, result(code));
    });

    // The child may exit without reading its stdin: that is not our error.
    if (input === undefined || input === null) child.stdin.end();
    else child.stdin.end(String(input), 'utf8');
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolveDeps(deps = {}) {
  return {
    platform: deps.platform ?? process.platform,
    run: deps.run ?? runCommand,
    exists: deps.exists ?? existsSync,
    env: deps.env ?? process.env,
    timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    rename: deps.rename ?? renameSync,
  };
}

/**
 * Write `data` next to `file` through a temp name unique to this process and call
 * (two writers must not share a staging file), then rename over the target.
 * The temp file is removed on any failure and the old file is left untouched.
 */
function writeFileAtomic(file, data, rename) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  inFlightTemps.add(tmp);
  try {
    writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
    rename(tmp, file);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  } finally {
    inFlightTemps.delete(tmp);
  }
}

/** Temp files THIS process is writing right now: the sweep below must never touch them. */
const inFlightTemps = new Set();

/**
 * A crash between the write and the rename leaves `<file>.<pid>.<rand>.tmp` (ciphertext; `<file>` is the
 * slot's own file name, so one slot never sweeps the other's) behind. Remove such files that are older than a minute. Best effort: never throws, never touches
 * anything else, never touches a file this process is writing.
 */
function sweepStaleTemps(dir, fileName = WINDOWS_FILE, now = Date.now()) {
  try {
    const prefix = `${fileName}.`;
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.tmp') || name.length <= prefix.length + 4) continue;
      const full = path.join(dir, name);
      if (inFlightTemps.has(full)) continue;
      try {
        const st = statSync(full);
        if (st.isFile() && now - st.mtimeMs > STALE_TEMP_MS) rmSync(full, { force: true });
      } catch { /* best effort */ }
    }
  } catch { /* the directory may not exist yet */ }
}

const b64encode = (text) => Buffer.from(text, 'utf8').toString('base64');
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/; // two disjoint classes: linear
/** Bounded then matched: nothing longer than any real value ever reaches the pattern. */
const isBase64 = (text) => typeof text === 'string' && text.length > 0 && text.length <= MAX_B64_CHARS && BASE64_RE.test(text);
/** Remove trailing '=' without a regular expression. */
function stripTrailingEquals(text) {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 61) end--;
  return text.slice(0, end);
}

function backendNameFor(platform) {
  if (platform === 'win32') return 'dpapi';
  if (platform === 'darwin') return 'keychain';
  if (platform === 'linux') return 'secret-service';
  return null;
}

/**
 * If the END of `text` is a prefix (MIN_CROSSING_PREFIX characters or more) of a known secret, the
 * secret was cut off there: replace that fragment. Linear in the secret and the tail (a KMP
 * automaton over the secret), so a hostile secret or text cannot make it slow.
 */
function scrubCrossingPrefix(text, orderedSecrets) {
  let s = text;
  for (const secret of orderedSecrets) {
    if (secret.length <= MIN_CROSSING_PREFIX) continue;
    const tail = s.length > secret.length ? s.slice(s.length - (secret.length - 1)) : s;
    const n = secret.length;
    const fail = new Int32Array(n);
    for (let i = 1, k = 0; i < n; i++) {
      while (k > 0 && secret[i] !== secret[k]) k = fail[k - 1];
      if (secret[i] === secret[k]) k++;
      fail[i] = k;
    }
    let state = 0;
    for (let i = 0; i < tail.length; i++) {
      if (state === n) state = fail[n - 1];
      while (state > 0 && tail[i] !== secret[state]) state = fail[state - 1];
      if (tail[i] === secret[state]) state++;
    }
    if (state === n) state = fail[n - 1];
    if (state >= MIN_CROSSING_PREFIX) s = s.slice(0, s.length - state) + '[redacted]';
  }
  return s;
}

/** Per-call secrecy context: knows every secret this call has seen and scrubs text against them. */
function makeContext() {
  const secrets = new Set();
  const ctx = {
    add(...values) {
      for (const v of values) {
        if (typeof v === 'string' && v.length > 0) secrets.add(v);
      }
    },
    /** Register a credentials object's string leaves (and their JSON-escaped forms). */
    addValues(value, depth = 0) {
      if (depth > 6 || value == null) return;
      if (typeof value === 'string') {
        if (value.length >= 4) {
          ctx.add(value);
          ctx.add(JSON.stringify(value).slice(1, -1));
        }
      } else if (Array.isArray(value)) {
        for (const v of value) ctx.addValues(v, depth + 1);
      } else if (typeof value === 'object') {
        for (const v of Object.values(value)) ctx.addValues(v, depth + 1);
      }
    },
    /**
     * The ONE redaction every error path uses. Order matters:
     *  1. every known secret is replaced literally on the WHOLE text (longest first). Literal
     *     split/join is linear. Only for memory is text cut at MAX_REDACT_INPUT, and then any
     *     prefix of a secret that ends exactly at that cut is replaced too;
     *  2. only then is the text cut to MAX_PATTERN_TEXT for the pattern rules, with the same
     *     crossing-prefix scrub (correct even if a later edit reorders step 1);
     *  3. then the generic long-base64-run rule.
     * Cutting first would let a secret that straddles the cut survive in part.
     */
    redact(text) {
      const ordered = [...secrets].sort((a, b) => b.length - a.length);
      let s = String(text ?? '');
      if (s.length > MAX_REDACT_INPUT) s = s.slice(0, MAX_REDACT_INPUT);
      for (const secret of ordered) s = s.split(secret).join('[redacted]');
      s = scrubCrossingPrefix(s, ordered);
      if (s.length > MAX_PATTERN_TEXT) {
        s = scrubCrossingPrefix(s.slice(0, MAX_PATTERN_TEXT), ordered);
      }
      // Defence in depth: a long unbroken base64-looking run is a blob, not a message.
      return s.replace(/[A-Za-z0-9+/=_-]{40,}/g, '[redacted]');
    },
    /** Redact the WHOLE text first (a cut could leave half a secret), then first line, then 200 chars. */
    reason(text) {
      const redacted = ctx.redact(text);
      const line = redacted.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? '';
      return line.slice(0, MAX_REASON_CHARS);
    },
    error(code, message) {
      const err = new Error(ctx.redact(message));
      err.code = code;
      return err;
    },
  };
  return ctx;
}

/** Invoke a tool through `deps.run`, enforcing the timeout here too (an injected run may never settle). */
async function invoke(ctx, d, file, args, input) {
  const name = path.basename(String(file).replace(/\\/g, '/'));
  let res;
  try {
    res = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const e = new Error('timed out');
        e.timedOut = true;
        reject(e);
      }, d.timeoutMs + TIMEOUT_GRACE_MS);
      Promise.resolve()
        .then(() => d.run({ file, args, input, timeoutMs: d.timeoutMs }))
        .then(
          (r) => { clearTimeout(timer); resolve(r); },
          (e) => { clearTimeout(timer); reject(e); },
        );
    });
  } catch (e) {
    if (e && e.timedOut) {
      throw ctx.error(FAILED, `${name} timed out after ${d.timeoutMs} ms`);
    }
    throw ctx.error(FAILED, `${name} could not be run: ${ctx.reason(e && e.message)}`);
  }
  return {
    code: typeof res?.code === 'number' ? res.code : -1,
    stdout: String(res?.stdout ?? ''),
    stderr: String(res?.stderr ?? ''),
  };
}

function validateCredentials(credentials) {
  if (credentials === null || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new TypeError('credentials must be a plain object');
  }
  if (Object.keys(credentials).length === 0) {
    throw new TypeError('credentials must have at least one key');
  }
}

/** Serialise the envelope; never let a JSON.stringify message (which can name keys) escape. */
function buildPayload(credentials, ctx) {
  let json;
  try {
    json = JSON.stringify({ v: 1, savedAt: new Date().toISOString(), credentials });
  } catch {
    throw new TypeError('credentials must be JSON-serialisable');
  }
  const encoded = b64encode(json);
  ctx.add(json, encoded, stripTrailingEquals(encoded));
  ctx.addValues(credentials);
  return { json, b64: encoded };
}

/** Parse a decrypted envelope. The error text is fixed: JSON.parse messages quote the input. */
function parseEnvelope(text, ctx) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw ctx.error(UNREADABLE, 'the stored credentials are not in the expected format');
  }
  if (
    value === null || typeof value !== 'object' || value.v !== 1 ||
    value.credentials === null || typeof value.credentials !== 'object' || Array.isArray(value.credentials)
  ) {
    throw ctx.error(UNREADABLE, 'the stored credentials are not in a supported format');
  }
  return value.credentials;
}

/** macOS / Linux: the stored text is base64 of the JSON envelope. */
function decodeStored(text, ctx) {
  const blob = text.trim();
  ctx.add(blob);
  if (!isBase64(blob)) {
    throw ctx.error(UNREADABLE, 'the stored value is not valid base64');
  }
  const json = Buffer.from(blob, 'base64').toString('utf8');
  ctx.add(json);
  return parseEnvelope(json, ctx);
}

// ---------------------------------------------------------------------------
// Public: key
// ---------------------------------------------------------------------------

/**
 * The account name used on macOS and Linux. 'default' for the default home
 * (~/.airtable-user-mcp), otherwise 'home-' + 16 hex chars of sha256(resolved
 * path), so a test home or a relocated home never collides with the real one.
 * The default is computed from os.homedir(), not by mutating process.env.
 */
export function secureStoreKey(configDir) {
  const dir = path.resolve(configDir ?? getHomeDir());
  const def = path.resolve(path.join(os.homedir(), '.airtable-user-mcp'));
  const same = process.platform === 'win32' ? dir.toLowerCase() === def.toLowerCase() : dir === def;
  if (same) return 'default';
  return 'home-' + createHash('sha256').update(dir).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// Backend location
// ---------------------------------------------------------------------------

const FALLBACK_SYSTEM_ROOT = 'C:\\Windows';

/** SystemRoot decides which powershell.exe receives the plaintext: only an absolute drive path without `..` is believed. */
function trustedSystemRoot(env) {
  const raw = env.SystemRoot || env.SYSTEMROOT || env.systemroot;
  if (typeof raw !== 'string' || raw.length > 260) return FALLBACK_SYSTEM_ROOT;
  if (!/^[A-Za-z]:\\/.test(raw)) return FALLBACK_SYSTEM_ROOT;
  if (/[\u0000-\u001f"<>|?*]/.test(raw)) return FALLBACK_SYSTEM_ROOT;
  if (raw.split(/[\\/]+/).includes('..')) return FALLBACK_SYSTEM_ROOT;
  return raw;
}

function powershellPath(env) {
  return path.win32.join(trustedSystemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function windowsFile(configDir, fileName = WINDOWS_FILE) {
  return path.join(configDir, fileName);
}

/**
 * The item a call works on. `slot` absent: the credentials, exactly as before. `slot: 'session'`: the
 * saved login session, a second item that never reads, changes or deletes the first. The slot is put
 * into an OS tool's command line on macOS, so it comes from this closed set and nothing else is accepted
 * (a TypeError, before anything runs).
 */
function resolveSlot(slot) {
  if (slot === undefined) return { fileName: WINDOWS_FILE, accountPrefix: '' };
  if (slot === 'session') return { fileName: SESSION_WINDOWS_FILE, accountPrefix: 'session-' };
  throw new TypeError("slot must be undefined or 'session'");
}

/** { backend, file, available, reason } without running anything (Linux is probed separately). */
function locate(d) {
  const backend = backendNameFor(d.platform);
  if (backend === 'dpapi') {
    const file = powershellPath(d.env);
    return d.exists(file)
      ? { backend, file, available: true, reason: null }
      : { backend, file, available: false, reason: `Windows PowerShell 5.1 was not found at ${file}` };
  }
  if (backend === 'keychain') {
    return d.exists(SECURITY)
      ? { backend, file: SECURITY, available: true, reason: null }
      : { backend, file: SECURITY, available: false, reason: `${SECURITY} is not available` };
  }
  if (backend === 'secret-service') {
    const file = SECRET_TOOL_PATHS.find((p) => d.exists(p));
    return file
      ? { backend, file, available: true, reason: null }
      : { backend, file: null, available: false, reason: 'secret-tool is not installed' };
  }
  return { backend: null, file: null, available: false, reason: `no supported secret store on ${d.platform}` };
}

function requireBackend(d, ctx) {
  const loc = locate(d);
  if (!loc.available) throw ctx.error(UNAVAILABLE, loc.reason);
  return loc;
}

// ---------------------------------------------------------------------------
// Public: describe
// ---------------------------------------------------------------------------

export async function describeSecureStore({ configDir, deps } = {}) {
  const d = resolveDeps(deps);
  const loc = locate(d);
  if (!loc.available || loc.backend !== 'secret-service') {
    return { backend: loc.backend, available: loc.available, reason: loc.reason };
  }
  // Linux: a binary is not a Secret Service. One harmless lookup of an account
  // that is not ours tells "not found" (fine) from "no D-Bus / no collection".
  const ctx = makeContext();
  try {
    const res = await invoke(ctx, d, loc.file, ['lookup', 'service', SERVICE, 'account', PROBE_ACCOUNT]);
    const stderr = realStderr(res.stderr);
    if (res.code === 0 || (res.code === 1 && stderr === '')) {
      return { backend: 'secret-service', available: true, reason: null };
    }
    return {
      backend: 'secret-service',
      available: false,
      reason: ctx.reason(stderr) || (res.code < 0 ? 'secret-tool terminated abnormally' : `secret-tool lookup failed (exit ${res.code})`),
    };
  } catch (e) {
    return { backend: 'secret-service', available: false, reason: ctx.reason(e.message) || 'secret-tool could not be run' };
  }
}

// ---------------------------------------------------------------------------
// Public: write
// ---------------------------------------------------------------------------

export async function writeSecureCredentials(credentials, { configDir, slot, deps } = {}) {
  const sl = resolveSlot(slot);
  validateCredentials(credentials);
  const dir = configDir ?? getHomeDir();
  const d = resolveDeps(deps);
  const ctx = makeContext();
  const loc = requireBackend(d, ctx);
  const payload = buildPayload(credentials, ctx);

  if (loc.backend === 'dpapi') {
    const res = await invoke(ctx, d, loc.file, powershellArgs(PS_PROTECT_SCRIPT), payload.json);
    if (res.code !== 0) {
      throw ctx.error(FAILED, `Windows DPAPI could not encrypt the credentials: ${ctx.reason(res.stderr) || `exit ${res.code}`}`);
    }
    const blob = res.stdout.trim();
    if (!isBase64(blob)) {
      throw ctx.error(FAILED, 'Windows DPAPI returned no usable ciphertext');
    }
    ctx.add(blob);
    try {
      mkdirSync(dir, { recursive: true });
      sweepStaleTemps(dir, sl.fileName);
      writeFileAtomic(windowsFile(dir, sl.fileName), blob, d.rename);
    } catch (e) {
      throw ctx.error(FAILED, `could not write ${sl.fileName}: ${e && e.code ? e.code : 'I/O error'}`);
    }
    return { backend: 'dpapi' };
  }

  const account = sl.accountPrefix + secureStoreKey(dir);

  if (loc.backend === 'keychain') {
    const kc = keychain(ctx, d, loc.file, account);
    // What is stored now, so a failed write can put it back (`-U` replaces items in place).
    const prior = await kc.snapshot();
    ctx.add(prior.head, ...prior.pieces);

    const chunks = chunkBase64(payload.b64);
    const head = `v3:${chunks.length}:${payload.b64.length}`;
    ctx.add(...chunks);
    // ONE `security -i` session, pieces first and the head last: nothing but base64, the fixed
    // account pattern and the hash goes into a line, and every line stays short.
    const input = [
      ...chunks.map((piece, i) => addLine(kc.pieceAccount(i), piece)),
      addLine(account, head),
    ].join('');
    const res = await invoke(ctx, d, loc.file, ['-i'], input);

    // The exit status of interactive mode is not trusted: read everything back.
    let current = null;
    try { current = await kc.snapshot(); } catch { /* state unknown: restore below */ }
    if (
      res.code === 0 && current && current.head === head &&
      current.pieces.length === chunks.length && current.pieces.every((v, i) => v === chunks[i])
    ) {
      // A shorter value written over a longer one: drop the pieces it no longer uses. Best effort.
      try { await kc.removePieces(chunks.length, prior.pieces.length); } catch { /* leftover pieces are harmless */ }
      return { backend: 'keychain' };
    }

    const why = ctx.reason(res.stderr);
    let note = '';
    if (!current || !sameKeychainState(current, prior)) {
      const restored = await kc.restore(prior, Math.max(chunks.length, current ? current.pieces.length : 0));
      note = prior.head === null
        ? (restored ? ' (the half-written item was removed)' : ' (the half-written item could NOT be removed)')
        : (restored ? ' (the previous value was restored)' : ' (the previous value could NOT be restored)');
    }
    throw ctx.error(FAILED, `the macOS Keychain could not store the value intact${note}${why ? `: ${why}` : ''}`);
  }

  // secret-service: no trailing newline, it would become part of the secret.
  const res = await invoke(ctx, d, loc.file, ['store', `--label=${SERVICE}`, 'service', SERVICE, 'account', account], payload.b64);
  if (res.code !== 0) throw linuxError(ctx, res, 'secret-tool could not store the item');
  return { backend: 'secret-service' };
}

/** GLib/Gtk noise some secret-tool builds print on every call; it says nothing about the outcome. */
const LINUX_WARNING_RE = /^(?:\(secret-tool:|(?:Gtk|GLib|Gdk)-)/;

/**
 * stderr without GLib/Gtk noise. Every line is tested on its first 32 characters only (the pattern
 * is anchored), so no pattern ever sees more than a few characters. The text is NOT cut here:
 * `reason()` redacts it whole before anything is cut, and an unbounded flood of noise can never
 * hide a real error behind "nothing stored".
 */
function realStderr(text) {
  const kept = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const head = line.trimStart();
    if (head === '' || LINUX_WARNING_RE.test(head.slice(0, 32))) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

function addLine(account, b64) {
  return `add-generic-password -a ${account} -s ${SERVICE} -U -w ${b64}\n`;
}

function chunkBase64(b64) {
  const chunks = [];
  for (let i = 0; i < b64.length; i += CHUNK_CHARS) chunks.push(b64.slice(i, i + CHUNK_CHARS));
  return chunks;
}

function sameKeychainState(a, b) {
  return a.head === b.head && a.pieces.length === b.pieces.length && a.pieces.every((v, i) => v === b.pieces[i]);
}

/** The piece count a v2 or v3 head promises; 0 for anything else. */
function headCount(value) {
  const m = HEAD_V3_RE.exec(value) || HEAD_V2_RE.exec(value);
  return m ? Number(m[1]) : 0;
}

/** The macOS Keychain operations for one account: the head item and its pieces. */
function keychain(ctx, d, file, account) {
  const pieceAccount = (i) => `${account}.${i}`;
  const find = (acct) => invoke(ctx, d, file, ['find-generic-password', '-a', acct, '-s', SERVICE, '-w']);
  const remove = (acct) => invoke(ctx, d, file, ['delete-generic-password', '-a', acct, '-s', SERVICE]);

  /** { found, value }; any failure other than "not found" (44) is SECURE_STORE_FAILED. */
  async function get(acct) {
    const res = await find(acct);
    if (res.code === 44) return { found: false, value: null };
    if (res.code !== 0) {
      throw ctx.error(FAILED, `the macOS Keychain could not be read: ${ctx.reason(res.stderr) || `exit ${res.code}`}`);
    }
    const value = res.stdout.trim();
    ctx.add(value);
    return { found: true, value };
  }

  return {
    account,
    pieceAccount,
    get,

    /** The raw state: the head string (or null) and the piece strings the head promises (null where missing). Nothing is validated. */
    async snapshot() {
      const head = await get(account);
      if (!head.found) return { head: null, pieces: [] };
      const count = headCount(head.value);
      const pieces = [];
      if (count >= 1 && count <= MAX_PIECES) {
        for (let i = 0; i < count; i++) {
          const piece = await get(pieceAccount(i));
          pieces.push(piece.found ? piece.value : null);
        }
      }
      return { head: head.value, pieces };
    },

    /**
     * Delete pieces from index `from` upwards: every index below `bound`, then on until one is not found.
     * Resolves true when something was removed; any failure but "not found" rejects.
     */
    async removePieces(from, bound) {
      let any = false;
      for (let i = from; i < MAX_PIECES; i++) {
        const res = await remove(pieceAccount(i));
        if (res.code === 0) any = true;
        else if (res.code === 44) { if (i >= bound) break; } else {
          throw ctx.error(FAILED, `the macOS Keychain item could not be deleted: ${ctx.reason(res.stderr) || `exit ${res.code}`}`);
        }
      }
      return any;
    },

    /** Put the `before` state back (or remove everything when there was none) and check it took. Never throws. */
    async restore(before, bound) {
      try {
        if (before.head === null) {
          await remove(account);
          await this.removePieces(0, bound);
        } else {
          // Values go into command lines: only pure base64 / the v2 head are safe to splice in.
          const okHead = HEAD_V3_RE.test(before.head) || HEAD_V2_RE.test(before.head) || isBase64(before.head);
          if (!okHead || !before.pieces.every((v) => v === null || isBase64(v))) return false;
          const lines = [];
          before.pieces.forEach((v, i) => { if (v !== null) lines.push(addLine(pieceAccount(i), v)); });
          lines.push(addLine(account, before.head));
          await invoke(ctx, d, file, ['-i'], lines.join(''));
          for (let i = 0; i < before.pieces.length; i++) {
            if (before.pieces[i] === null) await remove(pieceAccount(i));
          }
          await this.removePieces(before.pieces.length, bound);
        }
        const now = await this.snapshot();
        return sameKeychainState(now, before);
      } catch {
        return false;
      }
    },
  };
}

/** Read and verify the stored base64: head, then the pieces, then the count and total length. null when nothing is stored. */
async function loadKeychainBase64(ctx, kc) {
  const head = await kc.get(kc.account);
  if (!head.found) return null;
  const value = head.value;
  if (!value.startsWith('v2:') && !value.startsWith('v3:')) {
    // The earliest single-item format: the head's value is the whole base64.
    if (!value) throw ctx.error(UNREADABLE, 'the stored Keychain item is empty');
    return value;
  }
  const m = value.startsWith('v3:') ? HEAD_V3_RE.exec(value) : HEAD_V2_RE.exec(value);
  const count = m ? Number(m[1]) : 0;
  if (!m || count < 1 || count > MAX_PIECES) {
    throw ctx.error(UNREADABLE, 'the stored Keychain item has an unsupported header');
  }
  const parts = [];
  for (let i = 0; i < count; i++) {
    const piece = await kc.get(kc.pieceAccount(i));
    if (!piece.found) {
      throw ctx.error(UNREADABLE, `the stored credentials are incomplete (piece ${i + 1} of ${count} is missing)`);
    }
    parts.push(piece.value);
  }
  const joined = parts.join('');
  ctx.add(joined);
  // v3 carries the total length; v2's hash field is ignored (the count was checked above).
  if (value.startsWith('v3:') && joined.length !== Number(m[2])) {
    throw ctx.error(UNREADABLE, 'the stored credentials are incomplete or damaged (length mismatch)');
  }
  return joined;
}

function linuxError(ctx, res, prefix) {
  const stderr = realStderr(res.stderr);
  const reason = ctx.reason(stderr) || (res.code < 0 ? 'secret-tool terminated abnormally' : `exit ${res.code}`);
  const code = NO_SERVICE_RE.test(stderr.slice(0, MAX_PATTERN_TEXT)) ? UNAVAILABLE : FAILED;
  return ctx.error(code, `${prefix}: ${reason}`);
}

/**
 * Interpret a `secret-tool lookup`. "Nothing stored" is EXACTLY exit 1 with empty
 * stderr (warnings aside) and empty stdout; exit 0 must carry a value. A tool that
 * was killed, crashed, or exited any other way is a failure, never "not found".
 */
function interpretLookup(ctx, res, prefix) {
  const stdout = res.stdout.trim();
  if (res.code === 0) {
    if (!stdout) throw ctx.error(FAILED, `${prefix}: secret-tool succeeded but returned no value`);
    return { found: true, value: stdout };
  }
  if (res.code === 1 && realStderr(res.stderr) === '' && stdout === '') return { found: false };
  throw linuxError(ctx, res, prefix);
}

// ---------------------------------------------------------------------------
// Public: read
// ---------------------------------------------------------------------------

export async function readSecureCredentials({ configDir, slot, deps } = {}) {
  const sl = resolveSlot(slot);
  const dir = configDir ?? getHomeDir();
  const d = resolveDeps(deps);
  const ctx = makeContext();
  const backend = backendNameFor(d.platform);

  if (backend === 'dpapi') {
    let blob;
    try {
      blob = readFileSync(windowsFile(dir, sl.fileName), 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw ctx.error(FAILED, `could not read ${sl.fileName}: ${e && e.code ? e.code : 'I/O error'}`);
    }
    blob = blob.trim();
    ctx.add(blob);
    const loc = requireBackend(d, ctx);
    if (!blob) throw ctx.error(UNREADABLE, `${sl.fileName} is empty`);
    const res = await invoke(ctx, d, loc.file, powershellArgs(PS_UNPROTECT_SCRIPT), blob);
    if (res.code === PS_UNREADABLE_EXIT) {
      throw ctx.error(
        UNREADABLE,
        `the stored credentials cannot be decrypted (copied from another user or machine?): ${ctx.reason(res.stderr) || 'DPAPI refused the blob'}`,
      );
    }
    if (res.code !== 0) {
      throw ctx.error(FAILED, `Windows PowerShell could not run the decrypt step: ${ctx.reason(res.stderr) || `exit ${res.code}`}`);
    }
    ctx.add(res.stdout);
    return parseEnvelope(res.stdout, ctx);
  }

  const loc = requireBackend(d, ctx);
  const account = sl.accountPrefix + secureStoreKey(dir);

  if (backend === 'keychain') {
    const stored = await loadKeychainBase64(ctx, keychain(ctx, d, loc.file, account));
    return stored === null ? null : decodeStored(stored, ctx);
  }

  // secret-service
  const res = await invoke(ctx, d, loc.file, ['lookup', 'service', SERVICE, 'account', account]);
  const found = interpretLookup(ctx, res, 'secret-tool could not read the item');
  if (!found.found) return null;
  ctx.add(found.value);
  return decodeStored(found.value, ctx);
}

// ---------------------------------------------------------------------------
// Public: delete
// ---------------------------------------------------------------------------

export async function deleteSecureCredentials({ configDir, slot, deps } = {}) {
  const sl = resolveSlot(slot);
  const dir = configDir ?? getHomeDir();
  const d = resolveDeps(deps);
  const ctx = makeContext();
  const backend = backendNameFor(d.platform);

  if (backend === 'dpapi') {
    // Removing a file needs no PowerShell.
    const file = windowsFile(dir, sl.fileName);
    try {
      const existed = existsSync(file);
      rmSync(file, { force: true });
      sweepStaleTemps(dir, sl.fileName);
      return existed;
    } catch (e) {
      throw ctx.error(FAILED, `could not remove ${sl.fileName}: ${e && e.code ? e.code : 'I/O error'}`);
    }
  }

  const loc = requireBackend(d, ctx);
  const account = sl.accountPrefix + secureStoreKey(dir);

  if (backend === 'keychain') {
    const kc = keychain(ctx, d, loc.file, account);
    // How many pieces the head promises (best effort: a locked keychain fails the delete below, with its reason).
    let bound = 0;
    try {
      const head = await kc.get(account);
      if (head.found) bound = Math.min(headCount(head.value), MAX_PIECES);
    } catch { /* the delete reports the real problem */ }
    const res = await invoke(ctx, d, loc.file, ['delete-generic-password', '-a', account, '-s', SERVICE]);
    if (res.code !== 0 && res.code !== 44) {
      throw ctx.error(FAILED, `the macOS Keychain item could not be deleted: ${ctx.reason(res.stderr) || `exit ${res.code}`}`);
    }
    // Revocation removes every piece too: up to the count in the head, then until one is not found.
    const removedPieces = await kc.removePieces(0, bound);
    return res.code === 0 || removedPieces;
  }

  // secret-service: `clear` does not say whether anything matched, so look first.
  const looked = await invoke(ctx, d, loc.file, ['lookup', 'service', SERVICE, 'account', account]);
  const found = interpretLookup(ctx, looked, 'secret-tool could not look the item up');
  if (!found.found) return false;
  ctx.add(found.value);
  const res = await invoke(ctx, d, loc.file, ['clear', 'service', SERVICE, 'account', account]);
  if (res.code !== 0) throw linuxError(ctx, res, 'secret-tool could not delete the item');
  return true;
}

/** Internals exported for the tests only (the redaction order is a security property worth testing directly). */
export const _internals = Object.freeze({ makeContext, MAX_PATTERN_TEXT, MAX_REDACT_INPUT });
