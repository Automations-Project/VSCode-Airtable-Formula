/**
 * `airtable-user-mcp credentials set | status | clear` (and the part of `logout`
 * that removes the saved copy).
 *
 * The operating system's secret store (secure-store.js) is where saved Airtable
 * credentials live. This is the way to put them there without the editor
 * extension, and it replaces the old advice to keep a password in a plaintext
 * login.json.
 *
 * Rules this file lives by:
 *  1. A credential is NEVER taken from the command line (it is visible to other
 *     processes and saved in shell history). Values come from a prompt that does
 *     not echo, or from one JSON object on stdin.
 *  2. A credential value is never printed: not masked, not shortened, not inside
 *     an error. Text that comes from the daemon or the store is scrubbed against
 *     the values this run holds before it is shown; fixed messages never quote
 *     the input.
 *  3. Every dependency is injectable, so the command runs in a test without a
 *     terminal, a daemon or a real secret store.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { getHomeDir } from './paths.js';
import { deleteCachedSession } from './session-cache.js';
import {
  deleteSecureCredentials,
  describeSecureStore,
  readSecureCredentials,
  writeSecureCredentials,
} from './secure-store.js';

const MODES = ['direct-login', 'byo'];
const FIELD_NAMES = ['email', 'password', 'totpSecret', 'cookie', 'csrf'];
const ENV_SOURCES = ['AIRTABLE_EMAIL', 'AIRTABLE_PASSWORD', 'AIRTABLE_TOTP_SECRET', 'AIRTABLE_COOKIE'];
const PLAINTEXT_FILES = ['login.json', 'credentials.json'];
const STDIN_LIMIT = 1_000_000;
const LINE_LIMIT = 65_536;
const DAEMON_TIMEOUT_MS = 30_000;
const EXIT_CANCELLED = 130;

const LIMIT_NOTE =
  'If Airtable rejected earlier login attempts, the server will try again with these within its limit of five failed attempts per hour.';

const ALTERNATIVE =
  'Alternative: set AIRTABLE_EMAIL / AIRTABLE_PASSWORD / AIRTABLE_TOTP_SECRET, or AIRTABLE_COOKIE, in the environment of the process that runs the server.';

// Said only when there is no secret store AND no healthy daemon to hand the credentials to.
const NO_STORE_DAEMON_HINT =
  'Or, with a daemon already running, run this command again: it then hands the credentials to that daemon, which keeps them in memory only.';

// What a daemon holds when nothing was saved: the same facts the persistError path states.
const MEMORY_ONLY_NOTE =
  'Delivered to the running daemon, which holds them in memory only: a restart through the manage_daemon tool carries them over; any other restart, a stop, a crash or a reboot loses them.';

export const CREDENTIALS_USAGE = `Usage:
  npx airtable-user-mcp credentials set [--mode direct-login|byo] [--stdin-json]
  npx airtable-user-mcp credentials status [--json]
  npx airtable-user-mcp credentials clear

Credentials are never taken from the command line (other processes can read it and your shell saves it).
"set" asks for them at a prompt that does not echo, or reads one JSON object from stdin with --stdin-json:
  { "email": "...", "password": "...", "totpSecret": "..." }     (direct-login)
  { "cookie": "...", "csrf": "..." }                              (byo)
`;

// ---------------------------------------------------------------------------
// Terminal input
// ---------------------------------------------------------------------------

function inputError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Read one line from a terminal, character by character, in raw mode.
 *
 * `echo: false` is the whole point of this function: the characters the person
 * types are kept in memory and NEVER written to `output` (only the prompt, and
 * the newline that ends the line). In raw mode the terminal itself does not echo
 * either, so nothing appears on screen. The terminal state is restored on every
 * path out: Enter, Ctrl+D, Ctrl+C (raw mode delivers it as a character, there is
 * no SIGINT), end of input, a stream error, and process exit.
 *
 * Refuses (rejects, writes nothing) when the stream cannot go into raw mode:
 * falling back to a line that echoes would show a password.
 *
 * Rejects with `code` NO_RAW_MODE | CANCELLED | INPUT_CLOSED.
 */
export function readFromTty(prompt, { input, output, echo = false } = {}) {
  return new Promise((resolve, reject) => {
    if (!input || typeof input.setRawMode !== 'function') {
      reject(inputError('NO_RAW_MODE', 'this terminal cannot hide what you type'));
      return;
    }
    const wasRaw = input.isRaw === true;
    const decoder = new StringDecoder('utf8');
    let buffer = [];
    let finished = false;

    const putRaw = (mode) => { try { input.setRawMode(mode); } catch { /* the stream is gone */ } };
    const onExit = () => putRaw(wasRaw);

    const restore = () => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      process.removeListener('exit', onExit);
      putRaw(wasRaw);
      try { input.pause?.(); } catch { /* ignore */ }
    };
    const settle = (fn, value) => {
      if (finished) return;
      finished = true;
      restore();
      try { output.write('\n'); } catch { /* ignore */ }
      fn(value);
    };
    const done = () => settle(resolve, buffer.join(''));
    const cancel = (code, message) => settle(reject, inputError(code, message));
    const onEnd = () => cancel('INPUT_CLOSED', 'input closed before a value was entered');
    const onError = () => cancel('INPUT_CLOSED', 'input failed before a value was entered');

    function onData(chunk) {
      try {
        const text = decoder.write(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
          // Arrow keys and the like arrive as escape sequences: they are not text.
          .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[NO][@-~]|\u001b./g, '');
        for (const ch of text) {
          if (finished) return;
          if (ch === '\r' || ch === '\n') { done(); return; }
          if (ch === '\u0003') { cancel('CANCELLED', 'cancelled'); return; }
          if (ch === '\u0004') {
            if (buffer.length === 0) cancel('CANCELLED', 'cancelled');
            else done();
            return;
          }
          if (ch === '\u007f' || ch === '\b') {
            if (buffer.length > 0) {
              buffer.pop();
              if (echo) output.write('\b \b');
            }
            continue;
          }
          if (ch === '\u0015') {
            if (echo) output.write('\b \b'.repeat(buffer.length));
            buffer = [];
            continue;
          }
          if (ch < ' ' || buffer.length >= LINE_LIMIT) continue; // other control characters, runaway paste
          buffer.push(ch);
          if (echo) output.write(ch);
        }
      } catch (e) {
        settle(reject, e);
      }
    }

    try {
      output.write(prompt);
      input.setRawMode(true);
      input.on('data', onData);
      input.on('end', onEnd);
      input.on('error', onError);
      process.once('exit', onExit);
      input.resume?.();
    } catch (e) {
      settle(reject, e);
    }
  });
}

async function readAll(stream, limit) {
  let text = '';
  stream.setEncoding?.('utf8');
  for await (const chunk of stream) {
    text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (text.length > limit) throw inputError('TOO_LARGE', 'input too large');
  }
  return text;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const SECRET_FLAG_PREFIXES = ['email', 'pass', 'cookie', 'csrf', 'totp', 'otp', 'secret', 'token', 'key'];

function looksLikeSecretFlag(arg) {
  if (!arg.startsWith('-')) return false;
  const name = arg.replace(/^-+/, '').split('=')[0].toLowerCase().replace(/[-_]/g, '');
  return SECRET_FLAG_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function refuseSecretArgument(arg) {
  const name = arg.split('=')[0];
  return `${name} is not accepted: a command line is visible to other processes and is saved in your shell history.\n` +
    'Run "npx airtable-user-mcp credentials set" and type the value at the prompt (it is not shown),\n' +
    'or pipe a JSON object into "npx airtable-user-mcp credentials set --stdin-json".\n';
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

function resolveDeps(deps = {}) {
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  return {
    secureStore: deps.secureStore ?? {
      describe: describeSecureStore,
      read: readSecureCredentials,
      write: writeSecureCredentials,
      delete: deleteSecureCredentials,
    },
    // The saved login session (AIRTABLE_SESSION_CACHE) is a second item next to the credentials; removing
    // the credentials removes it too, whatever the switch says (`force`: this is an explicit user action).
    sessionCache: deps.sessionCache ?? { delete: deleteCachedSession },
    getDaemonStatus: deps.getDaemonStatus
      ?? (async (options) => (await import('./daemon/launcher.js')).getDaemonStatus(options)),
    daemonRequest: deps.daemonRequest
      ?? (async (record, route, options) => (await import('./daemon/launcher.js')).adminRequest(record, route, options)),
    // Lazy, and absent-tolerant: status prints nothing for the line when the function is not there.
    readLoginBudgetState: deps.readLoginBudgetState ?? (async (options) => {
      const mod = await import('./login-budget.js');
      return typeof mod.readLoginBudgetState === 'function' ? mod.readLoginBudgetState(options) : null;
    }),
    now: deps.now ?? Date.now,
    stdin,
    stdout,
    stderr,
    isTTY: deps.isTTY ?? Boolean(stdin?.isTTY),
    env: deps.env ?? process.env,
    home: deps.home ?? getHomeDir(),
    exists: deps.exists ?? existsSync,
    readHidden: deps.readHidden ?? ((prompt) => readFromTty(prompt, { input: stdin, output: stdout, echo: false })),
    readLine: deps.readLine ?? ((prompt) => readFromTty(prompt, { input: stdin, output: stdout, echo: true })),
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Scrub text that did not come from us (daemon, store) against the values this run holds. */
function makeScrubber(values) {
  const secrets = new Set();
  for (const value of values) {
    if (typeof value !== 'string' || value.length < 4) continue;
    secrets.add(value);
    secrets.add(Buffer.from(value, 'utf8').toString('base64'));
    secrets.add(Buffer.from(value, 'utf8').toString('base64').replace(/=+$/, ''));
    secrets.add(JSON.stringify(value).slice(1, -1));
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  return (text) => {
    let s = String(text ?? '');
    for (const secret of ordered) s = s.split(secret).join('[redacted]');
    return s;
  };
}

function firstLine(text, max = 200) {
  return String(text ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, max) ?? '';
}

function describeError(error, scrub = (s) => s) {
  const code = error?.code ? `${error.code}: ` : '';
  return scrub(`${code}${firstLine(error?.message)}`);
}

/**
 * Remove the saved login session. Resolves { removed, failure } where `failure` is a code, never a
 * message. A store this machine does not have cannot hold one, so it is not a failure.
 */
async function removeSavedSession(d) {
  try {
    const result = await d.sessionCache.delete({ configDir: d.home, force: true });
    const code = result?.error;
    return {
      removed: Boolean(result?.removed),
      failure: code && code !== 'SECURE_STORE_UNAVAILABLE' ? String(code) : null,
    };
  } catch (error) {
    return { removed: false, failure: error?.code === 'SECURE_STORE_UNAVAILABLE' ? null : (error?.code ? String(error.code) : 'FAILED') };
  }
}

/** The daemon's own "error" text out of an adminRequest failure ("... (400): {"ok":false,"error":"..."}"). */
function daemonErrorMessage(error) {
  const detail = String(error?.message ?? '').replace(/^[^:]*\(\d{3}\):\s*/, '');
  try {
    const parsed = JSON.parse(detail);
    if (parsed && typeof parsed.error === 'string') return firstLine(parsed.error);
  } catch { /* not JSON */ }
  return firstLine(detail);
}

function httpStatusOf(error) {
  const match = /\((\d{3})\)/.exec(String(error?.message ?? ''));
  return match ? match[1] : null;
}

/** Awaits `promise`, rejecting after `ms`. The timer is always cleared. */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(inputError('TIMEOUT', 'the daemon did not answer in time')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function healthyDaemon(d) {
  try {
    const status = await d.getDaemonStatus({ configDir: d.home });
    if (status?.healthy && status.record?.port && status.record?.bearerToken) return status;
    return null;
  } catch {
    return null;
  }
}

async function describeStore(d) {
  try {
    return await d.secureStore.describe({ configDir: d.home });
  } catch (error) {
    return { backend: null, available: false, reason: describeError(error) };
  }
}

function writeOut(d, text) { d.stdout.write(text); }
function writeErr(d, text) { d.stderr.write(text); }

// ---------------------------------------------------------------------------
// set
// ---------------------------------------------------------------------------

function parseSetArgs(args, env) {
  let mode = null;
  let stdinJson = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--stdin-json') { stdinJson = true; continue; }
    if (arg === '--mode' || arg.startsWith('--mode=')) {
      const value = arg === '--mode' ? args[++i] : arg.slice('--mode='.length);
      if (!MODES.includes(value)) return { error: '--mode must be "direct-login" or "byo".\n' };
      mode = value;
      continue;
    }
    return { error: arg.startsWith('-') ? `Unknown option ${arg.split('=')[0]} for "credentials set".\n` : 'Unexpected argument: "credentials set" takes no values.\n' };
  }
  if (!mode) {
    const fromEnv = String(env.AIRTABLE_AUTH_MODE ?? '').trim().toLowerCase();
    mode = MODES.includes(fromEnv) ? fromEnv : 'direct-login';
  }
  return { mode, stdinJson };
}

/** The validated field set for `mode`, or { error } with a message that never quotes the input. */
function validateFields(mode, raw) {
  const isText = (v) => typeof v === 'string';
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'The input must be one JSON object.' };
  }
  const allowed = mode === 'byo' ? ['cookie', 'csrf'] : ['email', 'password', 'totpSecret'];
  if (Object.keys(raw).some((key) => !allowed.includes(key))) {
    return { error: `The JSON object has fields that do not belong to mode ${mode} (allowed: ${allowed.join(', ')}). Use --mode to pick the other mode.` };
  }
  if (Object.values(raw).some((v) => v !== undefined && v !== null && !isText(v))) {
    return { error: 'Every field must be a string.' };
  }
  const text = (key) => (isText(raw[key]) ? raw[key] : '');
  if (mode === 'byo') {
    const cookie = text('cookie').trim().replace(/^cookie\s*:\s*/i, '').trim();
    if (!cookie) return { error: 'Missing required field: cookie.' };
    const csrf = text('csrf').trim();
    return { fields: { cookie, ...(csrf ? { csrf } : {}) } };
  }
  const email = text('email').trim();
  const password = text('password');
  const missing = [!email && 'email', !password && 'password'].filter(Boolean);
  if (missing.length) return { error: `Missing required field${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.` };
  const totpSecret = text('totpSecret').replace(/\s+/g, '');
  return { fields: { email, password, ...(totpSecret ? { totpSecret } : {}) } };
}

async function collectInteractively(d, mode) {
  if (mode === 'byo') {
    return validateFields(mode, {
      cookie: await d.readHidden('Cookie header (the whole Cookie: value from a signed-in browser): '),
    });
  }
  const email = await d.readLine('Email: ');
  const password = await d.readHidden('Password: ');
  const totpSecret = await d.readHidden('TOTP secret (base32, leave empty if the account has no 2FA): ');
  return validateFields(mode, { email, password, totpSecret });
}

async function collectFromStdin(d, mode) {
  let text;
  try {
    text = await readAll(d.stdin, STDIN_LIMIT);
  } catch {
    return { error: 'Could not read the JSON object from stdin.' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON.parse's own message quotes part of its input: never pass it on.
    return { error: 'The input is not valid JSON.' };
  }
  return validateFields(mode, parsed);
}

function storeUnavailableMessage(reason) {
  return `The operating system's secret store is not available here: ${reason || 'no reason was given'}.\n${ALTERNATIVE}\n${NO_STORE_DAEMON_HINT}\n`;
}

async function runSet(args, d) {
  const parsed = parseSetArgs(args, d.env);
  if (parsed.error) { writeErr(d, parsed.error + CREDENTIALS_USAGE); return { exitCode: 2 }; }
  const { mode, stdinJson } = parsed;

  if (!stdinJson && !d.isTTY) {
    writeErr(d, 'Standard input is not a terminal, so the credentials cannot be typed. Pass --stdin-json and pipe one JSON object into this command.\n' + CREDENTIALS_USAGE);
    return { exitCode: 2 };
  }

  // Before asking anybody to type a password: is there anywhere to keep it? With no secret store the
  // only place is a running daemon's memory (the channel the editor uses); with none, refuse.
  const store = await describeStore(d);
  let memoryOnlyDaemon = null;
  if (!store.available) {
    memoryOnlyDaemon = await healthyDaemon(d);
    if (!memoryOnlyDaemon) {
      writeErr(d, storeUnavailableMessage(store.reason));
      return { exitCode: 1 };
    }
    if (!stdinJson) {
      writeOut(d, `This machine has no secret store (${firstLine(store.reason) || 'no reason was given'}): the credentials will be handed to the running daemon and kept in memory only.\n`);
    }
  }

  let collected;
  try {
    collected = stdinJson ? await collectFromStdin(d, mode) : await collectInteractively(d, mode);
  } catch (error) {
    if (error?.code === 'CANCELLED') {
      writeErr(d, 'Cancelled. Nothing was stored.\n');
      return { exitCode: EXIT_CANCELLED };
    }
    if (error?.code === 'NO_RAW_MODE') {
      writeErr(d, 'This terminal cannot hide what you type, so nothing was asked. Pass --stdin-json and pipe one JSON object into this command instead.\n');
      return { exitCode: 1 };
    }
    writeErr(d, 'Input ended before the credentials were complete. Nothing was stored.\n');
    return { exitCode: 2 };
  }
  if (collected.error) {
    writeErr(d, `${collected.error} Nothing was stored.\n`);
    return { exitCode: 2 };
  }

  const { fields } = collected;
  const scrub = makeScrubber(Object.values(fields));
  const payload = { authMode: mode, ...fields };

  if (memoryOnlyDaemon) {
    // No `persist` key (absent: no store is touched; `persist: true` would only make the daemon fail the
    // way describeStore did) and no `clear`. The store is never written on this path.
    let reply = null;
    let cause = null;
    try {
      reply = await withTimeout(
        d.daemonRequest(memoryOnlyDaemon.record, '/daemon/auth-credentials', {
          method: 'POST',
          body: { ...payload, userInitiated: true },
        }),
        DAEMON_TIMEOUT_MS,
      );
    } catch (error) {
      const status = httpStatusOf(error);
      if (status === '400') {
        writeErr(d, `The running daemon rejected the credentials (HTTP 400): ${scrub(daemonErrorMessage(error) || 'no reason given')}\nNothing was delivered or saved.\n`);
        return { exitCode: 1 };
      }
      if (status && !status.startsWith('5')) {
        // The daemon answered and said no: only here is "not delivered" known to be true.
        writeErr(d, `The running daemon refused the request (HTTP ${status}). Nothing was delivered or saved.\n`);
        return { exitCode: 1 };
      }
      cause = status ? `HTTP ${status}`
        : error?.code === 'TIMEOUT' ? 'no answer in time'
        : describeError(error, scrub) || 'no reason given';
    }
    if (cause === null && !(reply && typeof reply === 'object' && reply.ok !== false)) cause = 'it did not confirm that it took them';
    if (cause !== null) {
      // A 5xx, a timeout, a failure after the request was sent or a reply that does not confirm: the daemon
      // may have taken the credentials. Something that may have happened is never reported as not having happened.
      writeErr(d, `The running daemon did not confirm that it took the credentials (${cause}): it may or may not hold them now. Nothing was saved.\n`);
      return { exitCode: 1 };
    }
    writeOut(d, `This machine has no secret store (${scrub(firstLine(store.reason)) || 'no reason was given'}), so nothing was saved.\n${MEMORY_ONLY_NOTE}\n${LIMIT_NOTE}\n`);
    return { exitCode: 0 };
  }

  // A running daemon: change its memory and the store together, in one call.
  let daemonNote = '';
  let olderDaemon = false;
  const daemon = await healthyDaemon(d);
  if (daemon) {
    let reply = null;
    try {
      reply = await withTimeout(
        d.daemonRequest(daemon.record, '/daemon/auth-credentials', {
          method: 'POST',
          body: { ...payload, persist: true, userInitiated: true },
        }),
        DAEMON_TIMEOUT_MS,
      );
    } catch (error) {
      const status = httpStatusOf(error);
      if (status === '400') {
        // The daemon refused what we sent (it checks that the mode has what it needs).
        // Nothing was changed there, so writing the store ourselves would split the two.
        writeErr(d, `The running daemon rejected the credentials (HTTP 400): ${scrub(daemonErrorMessage(error) || 'no reason given')}\nNothing was saved.\n`);
        return { exitCode: 1 };
      }
      daemonNote = `The running daemon could not be told${status ? ` (HTTP ${status})` : ''}, so it may still be using its earlier credentials.\n`;
    }
    if (reply && typeof reply === 'object') {
      if (reply.persisted === true) {
        writeOut(d, `Saved in ${scrub(reply.store ?? store.backend ?? 'the secret store')} and delivered to the running daemon.\n${LIMIT_NOTE}\n`);
        return { exitCode: 0 };
      }
      if (reply.persisted === false) {
        writeErr(d, `The credentials were not saved: ${scrub(firstLine(reply.persistError) || 'the secret store refused them')}\n` +
          'The running daemon holds them in memory only: a restart through the manage_daemon tool carries them over; any other restart, a stop, a crash or a reboot loses them.\n');
        return { exitCode: 1 };
      }
      // No `persisted` field: a daemon that predates the feature. It took the credentials into
      // memory (and will lose them on a restart: it never reads the store), but cannot save them.
      olderDaemon = true;
    } else if (!daemonNote) {
      daemonNote = 'The running daemon did not confirm that it took the credentials, so it may still be using its earlier ones.\n';
    }
  }

  let written;
  try {
    written = await d.secureStore.write(payload, { configDir: d.home });
  } catch (error) {
    writeErr(d, `The credentials were not saved: ${describeError(error, scrub)}\n`);
    if (error?.code === 'SECURE_STORE_UNAVAILABLE') writeErr(d, `${ALTERNATIVE}\n`);
    return { exitCode: 1 };
  }
  const backend = scrub(written?.backend ?? store.backend ?? 'the secret store');
  if (olderDaemon) {
    writeOut(d, `Saved in ${backend} and delivered to the running daemon (an older version, which holds them in memory only and cannot save them itself).\n`);
  } else {
    writeOut(d, `Saved in ${backend}.\n`);
    if (daemonNote) writeOut(d, daemonNote);
  }
  writeOut(d, `${LIMIT_NOTE}\n`);
  return { exitCode: 0 };
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

async function collectStatus(d) {
  const store = await describeStore(d);
  const report = {
    store: { backend: store.backend ?? null, available: Boolean(store.available), reason: store.reason ?? null },
    saved: { state: 'unknown', mode: null, fields: [], reason: null },
    environment: ENV_SOURCES.filter((name) => String(d.env[name] ?? '').trim() !== ''),
    plaintextFiles: PLAINTEXT_FILES.map((name) => path.join(d.home, name)).filter((file) => d.exists(file)),
    daemon: { running: false, healthy: false, credentialsInjected: null, credentialStore: null },
    loginAttempts: null,
  };
  let exitCode = 0;

  try {
    const state = await d.readLoginBudgetState({ configDir: d.home, now: d.now() });
    if (state && typeof state === 'object') {
      report.loginAttempts = {
        recentFailures: Number.isFinite(state.recentFailures) ? state.recentFailures : 0,
        exhaustedUntil: state.exhaustedUntil ?? null,
        notBefore: state.notBefore ?? null,
      };
    }
  } catch { /* the line is left out */ }

  if (!store.available) {
    report.saved = { state: 'unavailable', mode: null, fields: [], reason: store.reason ?? null };
  } else {
    try {
      const saved = await d.secureStore.read({ configDir: d.home });
      if (saved === null || saved === undefined) {
        report.saved = { state: 'none', mode: null, fields: [], reason: null };
      } else {
        const fields = FIELD_NAMES.filter((name) => typeof saved[name] === 'string' && saved[name] !== '');
        report.saved = {
          state: 'saved',
          mode: typeof saved.authMode === 'string' ? saved.authMode : null,
          fields,
          reason: null,
        };
      }
    } catch (error) {
      exitCode = 1;
      report.saved = {
        state: error?.code === 'SECURE_STORE_UNREADABLE' ? 'unreadable' : 'error',
        mode: null,
        fields: [],
        reason: firstLine(error?.message) || null,
      };
    }
  }

  try {
    const status = await d.getDaemonStatus({ configDir: d.home });
    report.daemon.running = Boolean(status?.running);
    report.daemon.healthy = Boolean(status?.healthy);
    if (status?.healthy && status.health) {
      report.daemon.credentialsInjected = typeof status.health.credentialsInjected === 'boolean' ? status.health.credentialsInjected : null;
      const cs = status.health.credentialStore;
      report.daemon.credentialStore = cs && typeof cs === 'object'
        ? { state: cs.state ?? null, backend: cs.backend ?? null, reason: cs.reason ?? null }
        : null;
    }
  } catch { /* reported as not running */ }

  return { report, exitCode };
}

function renderStatus(report) {
  const lines = [];
  const { store, saved, environment, plaintextFiles, daemon, loginAttempts } = report;
  lines.push(`Secret store: ${store.backend ?? 'none'}, ${store.available ? 'available' : `not available (${store.reason ?? 'no reason given'})`}`);
  if (saved.state === 'none') lines.push('Saved credentials: none');
  else if (saved.state === 'saved') {
    lines.push(`Saved credentials: saved (fields: ${saved.fields.join(', ') || 'none'}${saved.mode ? `; mode: ${saved.mode}` : ''})`);
  } else if (saved.state === 'unreadable') lines.push(`Saved credentials: present but unreadable (${saved.reason ?? 'no reason given'})`);
  else if (saved.state === 'error') lines.push(`Saved credentials: could not be read (${saved.reason ?? 'no reason given'})`);
  else lines.push('Saved credentials: unknown (the secret store is not available)');
  lines.push(`Environment: ${environment.length ? `${environment.join(', ')} set (this process would use them)` : 'none of AIRTABLE_EMAIL, AIRTABLE_PASSWORD, AIRTABLE_TOTP_SECRET, AIRTABLE_COOKIE is set'}`);
  if (plaintextFiles.length) {
    for (const file of plaintextFiles) lines.push(`Plaintext file: ${file} (plaintext file: move it with "credentials set" and delete it)`);
  } else {
    lines.push('Plaintext files: none (login.json, credentials.json)');
  }
  if (loginAttempts) {
    const times = [loginAttempts.exhaustedUntil, loginAttempts.notBefore]
      .map((t) => (t === null || t === undefined ? NaN : new Date(t).getTime()))
      .filter(Number.isFinite);
    lines.push(`login attempts: ${loginAttempts.recentFailures} failed in the last hour${times.length ? `; none will be made before ${new Date(Math.max(...times)).toISOString()}` : ''}`);
  }
  if (!daemon.running) lines.push('Daemon: not running');
  else if (!daemon.healthy) lines.push('Daemon: running but not answering its health check');
  else if (daemon.credentialsInjected === null && daemon.credentialStore === null) lines.push('Daemon: running, daemon too old to report its credentials');
  else {
    const cs = daemon.credentialStore;
    lines.push(`Daemon: running; credentials injected: ${daemon.credentialsInjected === null ? 'unknown' : daemon.credentialsInjected ? 'yes' : 'no'}; credential store: ${cs ? `${cs.state ?? 'unknown'}${cs.backend ? ` (${cs.backend})` : ''}${cs.reason ? `, ${cs.reason}` : ''}` : 'unknown'}`);
  }
  return `${lines.join('\n')}\n`;
}

async function runStatus(args, d) {
  let json = false;
  for (const arg of args) {
    if (arg === '--json') json = true;
    else {
      writeErr(d, (arg.startsWith('-') ? `Unknown option ${arg.split('=')[0]} for "credentials status".\n` : 'Unexpected argument: "credentials status" takes no values.\n') + CREDENTIALS_USAGE);
      return { exitCode: 2 };
    }
  }
  const { report, exitCode } = await collectStatus(d);
  writeOut(d, json ? `${JSON.stringify(report)}\n` : renderStatus(report));
  return { exitCode };
}

// ---------------------------------------------------------------------------
// clear
// ---------------------------------------------------------------------------

async function runClear(args, d) {
  if (args.length) {
    writeErr(d, (args[0].startsWith('-') ? `Unknown option ${args[0].split('=')[0]} for "credentials clear".\n` : 'Unexpected argument: "credentials clear" takes no values.\n') + CREDENTIALS_USAGE);
    return { exitCode: 2 };
  }
  let exitCode = 0;
  try {
    const removed = await d.secureStore.delete({ configDir: d.home });
    if (removed) {
      const store = await describeStore(d);
      writeOut(d, `Removed the saved credentials from ${store.backend ?? 'the secret store'}.\n`);
    } else {
      writeOut(d, 'Nothing was saved.\n');
    }
  } catch (error) {
    writeErr(d, `Could not remove the saved credentials: ${describeError(error)}\n`);
    exitCode = 1;
  }

  const session = await removeSavedSession(d);
  if (session.removed) writeOut(d, 'Removed the saved login session.\n');
  if (session.failure) {
    writeErr(d, `Could not remove the saved login session: ${session.failure}\n`);
    exitCode = 1;
  }

  const daemon = await healthyDaemon(d);
  if (daemon) {
    let reply = null;
    try {
      reply = await withTimeout(
        d.daemonRequest(daemon.record, '/daemon/auth-credentials', { method: 'POST', body: { clear: true } }),
        DAEMON_TIMEOUT_MS,
      );
    } catch { reply = null; }
    if (reply && typeof reply === 'object' && reply.cleared === true) {
      writeOut(d, 'The running daemon has forgotten its credentials.\n');
      if (reply.persistError) {
        writeErr(d, `The running daemon could not remove the saved copy: ${firstLine(reply.persistError)}\n`);
        exitCode = 1;
      }
    } else {
      writeOut(d, 'Note: the running daemon could not be told to forget; restart it.\n');
    }
  }
  return { exitCode };
}

// ---------------------------------------------------------------------------
// logout
// ---------------------------------------------------------------------------

/**
 * The part of `logout` that removes the saved copy. Prints what it did; returns
 * { ok: false } when the copy may still be there. A store that cannot be reached
 * on macOS / Linux means this tool never saved anything there, so it is not a
 * failure of logout.
 */
export async function removeSavedCredentials(deps = {}) {
  const d = resolveDeps(deps);
  let result;
  try {
    const removed = await d.secureStore.delete({ configDir: d.home });
    if (removed) {
      const store = await describeStore(d);
      writeOut(d, `Saved credentials removed from ${store.backend ?? 'the secret store'}.\n`);
    }
    result = { ok: true, removed: Boolean(removed) };
  } catch (error) {
    if (error?.code === 'SECURE_STORE_UNAVAILABLE') {
      result = { ok: true, removed: false };
    } else {
      writeOut(d, `Warning: the saved credentials could not be removed (${describeError(error)}). Run "npx airtable-user-mcp credentials clear" to retry.\n`);
      result = { ok: false, removed: false };
    }
  }
  // The saved login session is a second item: removed whatever happened above.
  const session = await removeSessionForLogout(d);
  return session.ok === false ? { ...result, ok: false } : result;
}

/** The saved login session, for `logout`: prints what it did; { ok: false } only when a copy may still be there. */
async function removeSessionForLogout(d) {
  const session = await removeSavedSession(d);
  if (session.removed) writeOut(d, 'Saved login session removed.\n');
  if (session.failure) {
    writeOut(d, `Warning: the saved login session could not be removed (${session.failure}). Run "npx airtable-user-mcp credentials clear" to retry.\n`);
    return { ok: false };
  }
  return {};
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

/**
 * @param {string[]} argv  the arguments AFTER the word "credentials"
 * @returns {Promise<{ exitCode: number }>}
 */
export async function runCredentialsCommand(argv, deps = {}) {
  const d = resolveDeps(deps);
  const args = Array.isArray(argv) ? argv.map(String) : [];

  // First, before anything else happens: nothing secret travels on a command line.
  const offending = args.find(looksLikeSecretFlag);
  if (offending) {
    writeErr(d, refuseSecretArgument(offending));
    return { exitCode: 2 };
  }

  const [sub, ...rest] = args;
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    writeOut(d, CREDENTIALS_USAGE);
    return { exitCode: 0 };
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    writeOut(d, CREDENTIALS_USAGE);
    return { exitCode: 0 };
  }
  if (sub === 'set') return runSet(rest, d);
  if (sub === 'status') return runStatus(rest, d);
  if (sub === 'clear') return runClear(rest, d);
  writeErr(d, `${sub ? 'Unknown credentials subcommand.' : 'Missing credentials subcommand.'}\n${CREDENTIALS_USAGE}`);
  return { exitCode: 2 };
}
