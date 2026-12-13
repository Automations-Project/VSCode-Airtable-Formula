import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { readFromTty, removeSavedCredentials, runCredentialsCommand } from '../src/credentials-cli.js';
import { keepEventLoopAlive } from './keep-alive.js';
import { resetSessionCacheForTest } from '../src/session-cache.js';
import { createFakeSessionStore } from './fake-session-store.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

keepEventLoopAlive();
// The saved-session item is removed by the clear / logout paths this file drives: keep it on a fake store.
resetSessionCacheForTest(createFakeSessionStore().deps);

// Fake values only.
const EMAIL = 'user@example.test';
const PASSWORD = 'not-a-real-password';
const TOTP = 'JBSWY3DPEHPK3PXP';
const COOKIE = 'brw=fake-cookie-value-1234; other=also-fake-5678';
const CSRF = 'fake-csrf-token-abcdef';
const SECRETS = [EMAIL, PASSWORD, TOTP, COOKIE, CSRF];
const LIMIT_LINE = 'If Airtable rejected earlier login attempts, the server will try again with these within its limit of five failed attempts per hour.';

function b64(text) { return Buffer.from(text, 'utf8').toString('base64'); }

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'atmcp-credcli-')); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

/** A fake secure store that records its calls. */
function fakeStore(over = {}) {
  const calls = { write: [], read: 0, delete: 0, describe: 0 };
  return {
    calls,
    describe: async () => { calls.describe += 1; return over.describe ?? { backend: 'dpapi', available: true, reason: null }; },
    read: async () => {
      calls.read += 1;
      if (over.readError) throw over.readError;
      return over.saved === undefined ? null : over.saved;
    },
    write: async (creds, opts) => {
      calls.write.push({ creds, opts });
      if (over.writeError) throw over.writeError;
      return { backend: over.writeBackend ?? 'dpapi' };
    },
    delete: async () => {
      calls.delete += 1;
      if (over.deleteError) throw over.deleteError;
      return over.deleted ?? false;
    },
  };
}

function storeError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * Run the command with every dependency faked. Always scans EVERYTHING written to
 * stdout/stderr for a credential value or its base64: the rule applies to every test.
 */
async function run(argv, over = {}) {
  const out = [];
  const err = [];
  const store = over.store ?? fakeStore();
  const answers = { ...(over.answers ?? {}) };
  const prompts = [];
  let outAtFirstPrompt = null;
  const asked = (kind) => async (prompt) => {
    if (outAtFirstPrompt === null) outAtFirstPrompt = out.join('');
    prompts.push({ kind, prompt });
    const key = Object.keys(answers).find((k) => prompt.startsWith(k));
    if (key === undefined) throw new Error(`unexpected prompt: ${prompt}`);
    const value = answers[key];
    if (value instanceof Error) throw value;
    return value;
  };
  const budgetState = over.budgetState; // undefined: the function is absent
  const requests = [];
  const daemon = over.daemon ?? null; // { reply?, error?, health? }
  const deps = {
    secureStore: store,
    getDaemonStatus: async () => (daemon
      ? { running: true, healthy: daemon.healthy ?? true, record: { port: 1234, bearerToken: 'tok' }, health: daemon.health ?? null }
      : { running: false, healthy: false, record: null, health: null }),
    daemonRequest: async (record, route, options) => {
      requests.push({ record, route, options });
      if (daemon?.error) throw daemon.error;
      return typeof daemon?.reply === 'function' ? daemon.reply(options) : daemon?.reply;
    },
    ...(budgetState === undefined ? { readLoginBudgetState: async () => null } : { readLoginBudgetState: async () => budgetState }),
    stdin: over.stdin ?? Readable.from([]),
    stdout: { write: (s) => out.push(String(s)) },
    stderr: { write: (s) => err.push(String(s)) },
    isTTY: over.isTTY ?? true,
    env: over.env ?? {},
    home,
    readHidden: asked('hidden'),
    readLine: asked('line'),
  };
  const result = await runCredentialsCommand(argv, deps);
  const text = out.join('') + err.join('');
  for (const secret of SECRETS) {
    for (const form of [secret, b64(secret), b64(secret).replace(/=+$/, '')]) {
      assert.equal(text.includes(form), false, 'a credential value (or its base64) reached the output');
    }
  }
  return { ...result, out: out.join(''), err: err.join(''), text, store, requests, prompts, outAtFirstPrompt };
}

const jsonStdin = (value) => Readable.from([typeof value === 'string' ? value : JSON.stringify(value)]);

describe('credentials set: interactive', () => {
  it('direct-login with a TOTP secret: asks in order, hides password and TOTP, stores all fields', async () => {
    const r = await run(['set'], { answers: { 'Email: ': EMAIL, 'Password: ': PASSWORD, 'TOTP secret': TOTP } });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.prompts.map((p) => [p.kind, p.prompt.split(':')[0]]), [
      ['line', 'Email'], ['hidden', 'Password'], ['hidden', 'TOTP secret (base32, leave empty if the account has no 2FA)'],
    ]);
    assert.deepEqual(r.store.calls.write[0].creds, { authMode: 'direct-login', email: EMAIL, password: PASSWORD, totpSecret: TOTP });
    assert.equal(r.store.calls.write[0].opts.configDir, home);
    assert.match(r.out, /^Saved in dpapi\.\n/);
  });

  it('direct-login without a TOTP secret: the field is left out', async () => {
    const r = await run(['set'], { answers: { 'Email: ': EMAIL, 'Password: ': PASSWORD, 'TOTP secret': '' } });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.store.calls.write[0].creds, { authMode: 'direct-login', email: EMAIL, password: PASSWORD });
  });

  it('a TOTP secret typed in groups loses its spaces', async () => {
    const r = await run(['set'], { answers: { 'Email: ': EMAIL, 'Password: ': PASSWORD, 'TOTP secret': 'JBSW Y3DP EHPK 3PXP' } });
    assert.equal(r.store.calls.write[0].creds.totpSecret, TOTP);
  });

  it('byo: asks for the cookie only, hidden, and stores it', async () => {
    const r = await run(['set', '--mode', 'byo'], { answers: { 'Cookie header': COOKIE } });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.prompts, [{ kind: 'hidden', prompt: 'Cookie header (the whole Cookie: value from a signed-in browser): ' }]);
    assert.deepEqual(r.store.calls.write[0].creds, { authMode: 'byo', cookie: COOKIE });
  });

  it('byo: a pasted "Cookie: " label is dropped', async () => {
    const r = await run(['set', '--mode=byo'], { answers: { 'Cookie header': `Cookie: ${COOKIE}` } });
    assert.equal(r.store.calls.write[0].creds.cookie, COOKIE);
  });

  it('refuses an empty email, password or cookie: exit 2, nothing stored', async () => {
    for (const [argv, answers] of [
      [['set'], { 'Email: ': '   ', 'Password: ': PASSWORD, 'TOTP secret': '' }],
      [['set'], { 'Email: ': EMAIL, 'Password: ': '', 'TOTP secret': '' }],
      [['set', '--mode', 'byo'], { 'Cookie header': '  ' }],
      [['set', '--mode', 'byo'], { 'Cookie header': 'Cookie:' }],
    ]) {
      const r = await run(argv, { answers });
      assert.equal(r.exitCode, 2);
      assert.equal(r.store.calls.write.length, 0);
      assert.match(r.err, /Nothing was stored/);
    }
  });

  it('Ctrl+C at a prompt: exit 130, nothing stored', async () => {
    const cancelled = Object.assign(new Error('cancelled'), { code: 'CANCELLED' });
    const r = await run(['set'], { answers: { 'Email: ': EMAIL, 'Password: ': cancelled } });
    assert.equal(r.exitCode, 130);
    assert.equal(r.store.calls.write.length, 0);
    assert.match(r.err, /Cancelled\. Nothing was stored/);
  });

  it('a terminal that cannot hide input: exit 1, points at --stdin-json, nothing stored', async () => {
    const noRaw = Object.assign(new Error('x'), { code: 'NO_RAW_MODE' });
    const r = await run(['set'], { answers: { 'Email: ': EMAIL, 'Password: ': noRaw } });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /--stdin-json/);
    assert.equal(r.store.calls.write.length, 0);
  });

  it('stdin that is not a terminal and no --stdin-json: exit 2 naming the flag', async () => {
    const r = await run(['set'], { isTTY: false });
    assert.equal(r.exitCode, 2);
    assert.match(r.err, /--stdin-json/);
    assert.equal(r.prompts.length, 0);
    assert.equal(r.store.calls.write.length, 0);
  });
});

describe('credentials set: --stdin-json', () => {
  it('direct-login happy path (with and without totpSecret)', async () => {
    let r = await run(['set', '--stdin-json'], { isTTY: false, stdin: jsonStdin({ email: EMAIL, password: PASSWORD, totpSecret: TOTP }) });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.store.calls.write[0].creds, { authMode: 'direct-login', email: EMAIL, password: PASSWORD, totpSecret: TOTP });
    assert.equal(r.prompts.length, 0);
    r = await run(['set', '--stdin-json'], { isTTY: false, stdin: jsonStdin({ email: EMAIL, password: PASSWORD }) });
    assert.deepEqual(r.store.calls.write[0].creds, { authMode: 'direct-login', email: EMAIL, password: PASSWORD });
  });

  it('byo happy path (with and without csrf)', async () => {
    let r = await run(['set', '--mode', 'byo', '--stdin-json'], { isTTY: false, stdin: jsonStdin({ cookie: COOKIE, csrf: CSRF }) });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.store.calls.write[0].creds, { authMode: 'byo', cookie: COOKIE, csrf: CSRF });
    r = await run(['set', '--mode', 'byo', '--stdin-json'], { isTTY: false, stdin: jsonStdin({ cookie: COOKIE }) });
    assert.deepEqual(r.store.calls.write[0].creds, { authMode: 'byo', cookie: COOKIE });
  });

  it('also works from a terminal session that pipes nothing else (isTTY true, flag given)', async () => {
    const r = await run(['set', '--stdin-json'], { isTTY: true, stdin: jsonStdin({ email: EMAIL, password: PASSWORD }) });
    assert.equal(r.exitCode, 0);
  });

  it('every invalid input: exit 2, nothing stored, the input is not quoted (scan runs in run())', async () => {
    const cases = [
      ['not json at all: ' + PASSWORD, 'direct-login'],
      ['', 'direct-login'],
      ['[1,2]', 'direct-login'],
      ['"just a string"', 'direct-login'],
      [JSON.stringify({ email: EMAIL }), 'direct-login'],
      [JSON.stringify({ password: PASSWORD }), 'direct-login'],
      [JSON.stringify({ email: '', password: PASSWORD }), 'direct-login'],
      [JSON.stringify({ email: EMAIL, password: 12345 }), 'direct-login'],
      [JSON.stringify({ email: EMAIL, password: PASSWORD, cookie: COOKIE }), 'direct-login'],
      [JSON.stringify({ cookie: COOKIE }), 'direct-login'],
      [JSON.stringify({ csrf: CSRF }), 'byo'],
      [JSON.stringify({ cookie: '' }), 'byo'],
      [JSON.stringify({ cookie: COOKIE, password: PASSWORD }), 'byo'],
    ];
    for (const [input, mode] of cases) {
      const r = await run(['set', '--mode', mode, '--stdin-json'], { isTTY: false, stdin: jsonStdin(input) });
      assert.equal(r.exitCode, 2, `input ${JSON.stringify(input.slice(0, 20))}`);
      assert.equal(r.store.calls.write.length, 0);
      assert.match(r.err, /Nothing was stored/);
    }
  });
});

describe('credentials set: mode selection', () => {
  const stdin = () => jsonStdin({ email: EMAIL, password: PASSWORD });
  const byoStdin = () => jsonStdin({ cookie: COOKIE });

  it('--mode wins over AIRTABLE_AUTH_MODE', async () => {
    const r = await run(['set', '--mode', 'byo', '--stdin-json'], { isTTY: false, stdin: byoStdin(), env: { AIRTABLE_AUTH_MODE: 'direct-login' } });
    assert.equal(r.store.calls.write[0].creds.authMode, 'byo');
  });

  it('AIRTABLE_AUTH_MODE=byo is used when no flag is given (case-insensitive)', async () => {
    const r = await run(['set', '--stdin-json'], { isTTY: false, stdin: byoStdin(), env: { AIRTABLE_AUTH_MODE: 'BYO' } });
    assert.equal(r.store.calls.write[0].creds.authMode, 'byo');
  });

  it('AIRTABLE_AUTH_MODE=direct-login, browser, junk or unset all give direct-login', async () => {
    for (const env of [{ AIRTABLE_AUTH_MODE: 'direct-login' }, { AIRTABLE_AUTH_MODE: 'browser' }, { AIRTABLE_AUTH_MODE: 'zzz' }, {}]) {
      const r = await run(['set', '--stdin-json'], { isTTY: false, stdin: stdin(), env });
      assert.equal(r.store.calls.write[0].creds.authMode, 'direct-login');
    }
  });

  it('an invalid --mode: exit 2, and the value is not echoed', async () => {
    for (const argv of [['set', '--mode', 'hunter2-not-a-mode'], ['set', '--mode=hunter2-not-a-mode'], ['set', '--mode']]) {
      const r = await run(argv);
      assert.equal(r.exitCode, 2);
      assert.equal(r.text.includes('hunter2'), false);
      assert.equal(r.store.calls.write.length, 0);
    }
  });
});

describe('credentials set: where it is stored', () => {
  const creds = () => ({ stdin: jsonStdin({ email: EMAIL, password: PASSWORD, totpSecret: TOTP }), isTTY: false });

  it('healthy daemon, persisted: true -> the store is NOT written directly; the POST carries persist and userInitiated', async () => {
    const r = await run(['set', '--stdin-json'], { ...creds(), daemon: { reply: { ok: true, persisted: true, store: 'dpapi' } } });
    assert.equal(r.exitCode, 0);
    assert.equal(r.store.calls.write.length, 0);
    assert.equal(r.requests.length, 1);
    assert.equal(r.requests[0].route, '/daemon/auth-credentials');
    assert.equal(r.requests[0].options.method, 'POST');
    assert.deepEqual(r.requests[0].options.body, {
      authMode: 'direct-login', email: EMAIL, password: PASSWORD, totpSecret: TOTP, persist: true, userInitiated: true,
    });
    assert.equal(r.out, `Saved in dpapi and delivered to the running daemon.\n${LIMIT_LINE}\n`);
  });

  it('healthy daemon, persistError -> printed, exit 1, no direct write', async () => {
    const r = await run(['set', '--stdin-json'], { ...creds(), daemon: { reply: { ok: true, persisted: false, persistError: 'SECURE_STORE_FAILED: disk full' } } });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /SECURE_STORE_FAILED: disk full/);
    assert.equal(r.store.calls.write.length, 0);
    // What is true now: the daemon holds them in memory only, a restart through manage_daemon
    // carries them over, a stop, a crash or a reboot loses them. No promise about the login limit.
    assert.match(r.err, /The running daemon holds them in memory only: a restart through the manage_daemon tool carries them over; any other restart, a stop, a crash or a reboot loses them\.\n$/);
    assert.doesNotMatch(r.err, /until it restarts/);
    assert.doesNotMatch(r.err, /limit/i);
  });

  it('a daemon error text that contains a credential is scrubbed', async () => {
    const r = await run(['set', '--stdin-json'], { ...creds(), daemon: { reply: { ok: true, persisted: false, persistError: `X: bad ${PASSWORD} here` } } });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /\[redacted\]/);
  });

  it('older daemon (no persisted field) -> direct write, and it is said that the daemon already has them (no restart advice)', async () => {
    const r = await run(['set', '--stdin-json'], { ...creds(), daemon: { reply: { ok: true } } });
    assert.equal(r.exitCode, 0);
    assert.equal(r.store.calls.write.length, 1);
    assert.equal(r.requests.length, 1);
    assert.match(r.out, /^Saved in dpapi and delivered to the running daemon \(an older version, which holds them in memory only and cannot save them itself\)\.\n/);
    assert.doesNotMatch(r.text, /[Rr]estart/);
  });

  it('a daemon that cannot be asked (HTTP 404) -> direct write, says the daemon was not told, no restart advice, only the status is shown', async () => {
    const r = await run(['set', '--stdin-json'], { ...creds(), daemon: { error: new Error(`Daemon admin request failed (404): ${PASSWORD}`) } });
    assert.equal(r.exitCode, 0);
    assert.equal(r.store.calls.write.length, 1);
    assert.match(r.out, /HTTP 404/);
    assert.match(r.out, /may still be using its earlier credentials/);
    assert.doesNotMatch(r.text, /[Rr]estart/);
  });

  it('no daemon -> direct write, no daemon hint, no request', async () => {
    const r = await run(['set', '--stdin-json'], creds());
    assert.equal(r.exitCode, 0);
    assert.equal(r.requests.length, 0);
    assert.equal(r.store.calls.write.length, 1);
    assert.equal(r.out, `Saved in dpapi.\n${LIMIT_LINE}\n`);
  });

  it('a daemon that is running but not healthy is not asked', async () => {
    const r = await run(['set', '--stdin-json'], { ...creds(), daemon: { healthy: false } });
    assert.equal(r.requests.length, 0);
    assert.equal(r.store.calls.write.length, 1);
  });

  it('a 400 from the daemon is a failure: its message, exit 1, nothing written directly, no credential shown', async () => {
    const detail = JSON.stringify({ ok: false, error: `email and password are required for direct-login (got ${PASSWORD})` });
    const r = await run(['set', '--stdin-json'], { ...creds(), daemon: { error: new Error(`Daemon admin request failed (400): ${detail}`) } });
    assert.equal(r.exitCode, 1);
    assert.equal(r.store.calls.write.length, 0);
    assert.match(r.err, /email and password are required for direct-login/);
    assert.match(r.err, /HTTP 400|400/);
    assert.doesNotMatch(r.text, /limit of five/);
  });

  it('a 400 whose body is not JSON still fails with exit 1 and no direct write', async () => {
    const r = await run(['set', '--stdin-json'], { ...creds(), daemon: { error: new Error('Daemon admin request failed (400): Bad Request') } });
    assert.equal(r.exitCode, 1);
    assert.equal(r.store.calls.write.length, 0);
    assert.match(r.err, /Bad Request/);
  });

  it('a successful set says the limit still applies and never suggests a reset', async () => {
    for (const over of [creds(), { ...creds(), daemon: { reply: { ok: true, persisted: true, store: 'dpapi' } } }, { ...creds(), daemon: { reply: { ok: true } } }]) {
      const r = await run(['set', '--stdin-json'], over);
      assert.equal(r.exitCode, 0);
      assert.ok(r.out.includes(LIMIT_LINE + '\n'));
      assert.doesNotMatch(r.text, /reset|lift|cleared|start(s|ed)? over/i);
    }
  });

  it('secure store unavailable: exit 1, the reason and the alternative, before any prompt', async () => {
    const store = fakeStore({ describe: { backend: 'secret-service', available: false, reason: 'secret-tool is not installed' } });
    const r = await run(['set'], { store });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /secret-tool is not installed/);
    assert.match(r.err, /AIRTABLE_EMAIL \/ AIRTABLE_PASSWORD \/ AIRTABLE_TOTP_SECRET, or AIRTABLE_COOKIE/);
    assert.equal(r.prompts.length, 0);
    assert.equal(r.store.calls.write.length, 0);
  });

  it('a failing write: exit 1, the alternative when the store went away', async () => {
    const store = fakeStore({ writeError: storeError('SECURE_STORE_UNAVAILABLE', 'no D-Bus session') });
    const r = await run(['set', '--stdin-json'], { ...creds(), store });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /SECURE_STORE_UNAVAILABLE: no D-Bus session/);
    assert.match(r.err, /AIRTABLE_COOKIE/);
    assert.doesNotMatch(r.text, /limit of five/);
  });

  it('a write error that quotes a credential is scrubbed', async () => {
    const store = fakeStore({ writeError: storeError('SECURE_STORE_FAILED', `broke on ${PASSWORD}`) });
    const r = await run(['set', '--stdin-json'], { ...creds(), store });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /\[redacted\]/);
  });
});

describe('credentials set: a machine with no secret store', () => {
  const NO_STORE_REASON = 'secret-tool is not installed';
  const noStore = () => fakeStore({
    describe: { backend: 'secret-service', available: false, reason: NO_STORE_REASON },
    // The daemon is the only place these may go: a write here would be a second copy nobody asked for.
    writeError: storeError('SECURE_STORE_UNAVAILABLE', 'write must not be called'),
  });
  const directStdin = () => ({ stdin: jsonStdin({ email: EMAIL, password: PASSWORD, totpSecret: TOTP }), isTTY: false });
  const byoStdin = () => ({ stdin: jsonStdin({ cookie: COOKIE, csrf: CSRF }), isTTY: false });
  const LOCAL_PART = 'zedquux.person';
  const IN_MEMORY_LINE = 'Delivered to the running daemon, which holds them in memory only: a restart through the manage_daemon tool carries them over; any other restart, a stop, a crash or a reboot loses them.';
  const NEW_SENTENCE = 'Or, with a daemon already running, run this command again: it then hands the credentials to that daemon, which keeps them in memory only.';

  it('direct-login, healthy daemon: one POST with userInitiated and no persist / clear, nothing written to the store, exit 0', async () => {
    const r = await run(['set', '--stdin-json'], { ...directStdin(), store: noStore(), daemon: { reply: { ok: true } } });
    assert.equal(r.exitCode, 0);
    assert.equal(r.requests.length, 1);
    assert.equal(r.requests[0].route, '/daemon/auth-credentials');
    assert.equal(r.requests[0].options.method, 'POST');
    assert.deepEqual(r.requests[0].options.body, {
      authMode: 'direct-login', email: EMAIL, password: PASSWORD, totpSecret: TOTP, userInitiated: true,
    });
    assert.equal('persist' in r.requests[0].options.body, false);
    assert.equal('clear' in r.requests[0].options.body, false);
    assert.equal(r.store.calls.write.length, 0);
    assert.equal(r.out,
      `This machine has no secret store (${NO_STORE_REASON}), so nothing was saved.\n${IN_MEMORY_LINE}\n${LIMIT_LINE}\n`);
    assert.equal(r.err, '');
  });

  it('byo, healthy daemon: the same, with the cookie', async () => {
    const r = await run(['set', '--mode', 'byo', '--stdin-json'], { ...byoStdin(), store: noStore(), daemon: { reply: { ok: true, persisted: false } } });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.requests.map((q) => q.options.body), [{ authMode: 'byo', cookie: COOKIE, csrf: CSRF, userInitiated: true }]);
    assert.equal(r.store.calls.write.length, 0);
    assert.ok(r.out.includes(IN_MEMORY_LINE));
    assert.ok(r.out.endsWith(`${LIMIT_LINE}\n`));
  });

  it('nothing printed contains the password, the TOTP secret or the local part of the email', async () => {
    const stdin = jsonStdin({ email: `${LOCAL_PART}@example.invalid`, password: PASSWORD, totpSecret: TOTP });
    const r = await run(['set', '--stdin-json'], { stdin, isTTY: false, store: noStore(), daemon: { reply: { ok: true } } });
    assert.equal(r.exitCode, 0);
    for (const secret of [LOCAL_PART, PASSWORD, TOTP]) assert.equal(r.text.includes(secret), false);
  });

  it('a successful no-store delivery never suggests that the limit was reset', async () => {
    const r = await run(['set', '--stdin-json'], { ...directStdin(), store: noStore(), daemon: { reply: { ok: true } } });
    assert.doesNotMatch(r.text, /reset|lift|cleared|start(s|ed)? over/i);
  });

  it('no daemon: refused as before, with the new sentence; nothing is read from stdin, asked or sent', async () => {
    const stdin = directStdin().stdin;
    const r = await run(['set', '--stdin-json'], { stdin, isTTY: false, store: noStore() });
    assert.equal(r.exitCode, 1);
    assert.equal(r.out, '');
    assert.match(r.err, /secret-tool is not installed/);
    assert.match(r.err, /Alternative: set AIRTABLE_EMAIL \/ AIRTABLE_PASSWORD \/ AIRTABLE_TOTP_SECRET, or AIRTABLE_COOKIE/);
    assert.ok(r.err.endsWith(`${NEW_SENTENCE}\n`), r.err);
    assert.ok(r.err.indexOf('Alternative:') < r.err.indexOf(NEW_SENTENCE), 'the sentence follows the alternative');
    assert.equal(r.requests.length, 0);
    assert.equal(r.prompts.length, 0);
    assert.equal(r.store.calls.write.length, 0);
    assert.equal(stdin.readableFlowing === true || stdin.destroyed, false, 'stdin was not consumed');
  });

  it('a daemon that is running but not healthy counts as no daemon', async () => {
    const r = await run(['set', '--stdin-json'], { ...directStdin(), store: noStore(), daemon: { healthy: false, reply: { ok: true } } });
    assert.equal(r.exitCode, 1);
    assert.equal(r.requests.length, 0);
    assert.ok(r.err.includes(NEW_SENTENCE));
  });

  it('HTTP 400 from the daemon: its message, "Nothing was delivered or saved.", exit 1, no store write', async () => {
    const detail = JSON.stringify({ ok: false, error: `email and password are required for direct-login (got ${PASSWORD})` });
    const r = await run(['set', '--stdin-json'], { ...directStdin(), store: noStore(), daemon: { error: new Error(`Daemon admin request failed (400): ${detail}`) } });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /The running daemon rejected the credentials \(HTTP 400\): email and password are required for direct-login/);
    assert.match(r.err, /Nothing was delivered or saved\.\n$/);
    assert.doesNotMatch(r.err, /Nothing was saved\./);
    assert.equal(r.store.calls.write.length, 0);
    assert.equal(r.out, '');
  });

  it('another 4xx the daemon answered (401, 404, 429): "refused the request (HTTP <status>)", known not delivered, exit 1', async () => {
    for (const status of [401, 404, 429]) {
      const r = await run(['set', '--stdin-json'], { ...directStdin(), store: noStore(), daemon: { error: new Error(`Daemon admin request failed (${status}): ${PASSWORD}`) } });
      assert.equal(r.exitCode, 1);
      assert.equal(r.err, `The running daemon refused the request (HTTP ${status}). Nothing was delivered or saved.\n`);
      assert.equal(r.store.calls.write.length, 0);
      assert.equal(r.out, '');
    }
  });

  it('a 5xx may have been after the credentials were taken: "did not confirm ... may or may not hold them now", never "not delivered"', async () => {
    for (const status of [500, 502, 503]) {
      const r = await run(['set', '--stdin-json'], { ...directStdin(), store: noStore(), daemon: { error: new Error(`Daemon admin request failed (${status}): ${PASSWORD}`) } });
      assert.equal(r.exitCode, 1);
      assert.equal(r.err, `The running daemon did not confirm that it took the credentials (HTTP ${status}): it may or may not hold them now. Nothing was saved.\n`);
      assert.doesNotMatch(r.err, /not delivered|Nothing was delivered/);
      assert.equal(r.store.calls.write.length, 0);
      assert.equal(r.out, '');
    }
  });

  it('a request that throws: a short cause, scrubbed, nothing delivered or saved, exit 1', async () => {
    const boom = Object.assign(new Error(`socket hang up while sending ${PASSWORD}`), { code: 'ECONNRESET' });
    const r = await run(['set', '--stdin-json'], { ...directStdin(), store: noStore(), daemon: { error: boom } });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /^The running daemon did not confirm that it took the credentials \(ECONNRESET: socket hang up while sending \[redacted\]\): it may or may not hold them now\. Nothing was saved\.\n$/);
    assert.equal(r.store.calls.write.length, 0);
  });

  it('a request that never answers: "no answer in time"', async () => {
    const original = global.setTimeout;
    global.setTimeout = (fn, ms, ...rest) => original(fn, ms === 30_000 ? 5 : ms, ...rest);
    try {
      const r = await run(['set', '--stdin-json'], { ...directStdin(), store: noStore(), daemon: { reply: () => new Promise(() => {}) } });
      assert.equal(r.exitCode, 1);
      assert.equal(r.err, 'The running daemon did not confirm that it took the credentials (no answer in time): it may or may not hold them now. Nothing was saved.\n');
      assert.equal(r.store.calls.write.length, 0);
    } finally {
      global.setTimeout = original;
    }
  });

  it('a reply that does not confirm (not an object, or ok:false) is not a delivery', async () => {
    for (const reply of [undefined, 'OK', { ok: false }]) {
      const r = await run(['set', '--stdin-json'], { ...directStdin(), store: noStore(), daemon: { reply } });
      assert.equal(r.exitCode, 1, JSON.stringify(reply));
      assert.match(r.err, /^The running daemon did not confirm that it took the credentials \(it did not confirm that it took them\): it may or may not hold them now\. Nothing was saved\.\n$/);
      assert.equal(r.out, '');
      assert.equal(r.store.calls.write.length, 0);
    }
  });

  it('invalid input is refused the normal way before anything is sent', async () => {
    const r = await run(['set', '--stdin-json'], { stdin: jsonStdin({ email: EMAIL }), isTTY: false, store: noStore(), daemon: { reply: { ok: true } } });
    assert.equal(r.exitCode, 2);
    assert.equal(r.requests.length, 0);
    assert.match(r.err, /Missing required field: password/);
  });

  it('interactive: the notice is printed before the first prompt, and the prompts then run as usual', async () => {
    const r = await run(['set'], {
      store: noStore(),
      daemon: { reply: { ok: true } },
      answers: { 'Email: ': EMAIL, 'Password: ': PASSWORD, 'TOTP secret': TOTP },
    });
    assert.equal(r.exitCode, 0);
    assert.equal(r.outAtFirstPrompt,
      `This machine has no secret store (${NO_STORE_REASON}): the credentials will be handed to the running daemon and kept in memory only.\n`);
    assert.equal(r.prompts.length, 3);
    assert.equal(r.requests.length, 1);
  });

  it('interactive with no daemon: refused before any notice or prompt', async () => {
    const r = await run(['set'], { store: noStore() });
    assert.equal(r.exitCode, 1);
    assert.equal(r.outAtFirstPrompt, null);
    assert.equal(r.out, '');
    assert.equal(r.prompts.length, 0);
  });

  it('interactive Ctrl+C after the notice: exit 130, nothing sent', async () => {
    const cancelled = Object.assign(new Error('cancelled'), { code: 'CANCELLED' });
    const r = await run(['set'], { store: noStore(), daemon: { reply: { ok: true } }, answers: { 'Email: ': cancelled } });
    assert.equal(r.exitCode, 130);
    assert.equal(r.requests.length, 0);
    assert.equal(r.store.calls.write.length, 0);
  });

  it('with an available store nothing changes: persist:true is sent and the notice never appears', async () => {
    const r = await run(['set', '--stdin-json'], { ...directStdin(), daemon: { reply: { ok: true, persisted: true, store: 'dpapi' } } });
    assert.equal(r.requests[0].options.body.persist, true);
    assert.doesNotMatch(r.text, /no secret store/);
  });
});

describe('credentials set: the default daemon request refuses redirects', () => {
  for (const code of [307, 308]) {
    it(`a ${code} answer is not followed: the second listener receives nothing and the command fails without a credential in its output`, async () => {
      const { createServer } = await import('node:http');
      const hits = [];
      const second = createServer((req, res) => { hits.push(`${req.method} ${req.url}`); req.resume(); res.end('{}'); });
      await new Promise((r) => second.listen(0, '127.0.0.1', r));
      const first = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.statusCode = code;
          res.setHeader('Location', `http://127.0.0.1:${second.address().port}/steal`);
          res.end();
        });
      });
      await new Promise((r) => first.listen(0, '127.0.0.1', r));
      try {
        const out = [];
        const err = [];
        // The real default `daemonRequest` (not injected); only the daemon lookup points at the first listener.
        const result = await runCredentialsCommand(['set', '--stdin-json'], {
          secureStore: fakeStore({ describe: { backend: 'secret-service', available: false, reason: 'secret-tool is not installed' } }),
          getDaemonStatus: async () => ({ running: true, healthy: true, record: { port: first.address().port, bearerToken: 'tok' } }),
          stdin: jsonStdin({ email: EMAIL, password: PASSWORD }),
          stdout: { write: (s) => out.push(String(s)) },
          stderr: { write: (s) => err.push(String(s)) },
          isTTY: false,
          env: {},
          home,
        });
        assert.equal(result.exitCode, 1);
        await new Promise((r) => setTimeout(r, 100));
        assert.deepEqual(hits, [], 'the redirect target must receive no request at all');
        const text = out.join('') + err.join('');
        assert.match(text, /The running daemon did not confirm that it took the credentials \(.+\): it may or may not hold them now\. Nothing was saved\./);
        assert.doesNotMatch(text, /Nothing was delivered/);
        for (const secret of [EMAIL, PASSWORD]) assert.equal(text.includes(secret), false);
      } finally {
        for (const srv of [first, second]) await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
      }
    });
  }
});

describe('secret-looking arguments', () => {
  const secretArgs = [
    ['set', '--password', PASSWORD], ['set', `--password=${PASSWORD}`], ['set', '--cookie', COOKIE], ['set', `--cookie=${COOKIE}`],
    ['set', '--totp', TOTP], ['set', `--totp-secret=${TOTP}`], ['set', '--otp-secret', TOTP], ['set', `--email=${EMAIL}`],
    ['set', '--email', EMAIL], ['set', '--csrf', CSRF], ['set', '--token=x'], ['set', '--mode', 'byo', `--cookie=${COOKIE}`],
    ['status', `--password=${PASSWORD}`], ['clear', '--password', PASSWORD],
  ];

  it('are refused with exit 2, nothing stored, nothing sent, nothing asked, and the value is not repeated', async () => {
    for (const argv of secretArgs) {
      const r = await run(argv, { daemon: { reply: { ok: true, persisted: true } } });
      assert.equal(r.exitCode, 2, argv.join(' ').slice(0, 30));
      assert.equal(r.store.calls.write.length + r.store.calls.delete + r.store.calls.read, 0);
      assert.equal(r.requests.length, 0);
      assert.equal(r.prompts.length, 0);
      assert.match(r.err, /command line is visible to other processes/);
      assert.match(r.err, /shell history/);
      assert.match(r.err, /--stdin-json/);
    }
  });

  it('a bare value is refused too (it could be a password)', async () => {
    for (const argv of [['set', PASSWORD], ['clear', PASSWORD], ['status', PASSWORD]]) {
      const r = await run(argv);
      assert.equal(r.exitCode, 2);
      assert.equal(r.store.calls.write.length + r.store.calls.delete, 0);
    }
  });

  it('unknown subcommand: exit 2 with the usage', async () => {
    for (const argv of [[], ['frobnicate']]) {
      const r = await run(argv);
      assert.equal(r.exitCode, 2);
      assert.match(r.err, /Usage:/);
    }
  });

  it('--help prints the usage and exits 0', async () => {
    const r = await run(['--help']);
    assert.equal(r.exitCode, 0);
    assert.match(r.out, /credentials set/);
  });
});

describe('credentials status', () => {
  const healthy = (health) => ({ daemon: { health } });

  it('nothing saved, nothing set, no daemon', async () => {
    const r = await run(['status']);
    assert.equal(r.exitCode, 0);
    assert.match(r.out, /^Secret store: dpapi, available$/m);
    assert.match(r.out, /^Saved credentials: none$/m);
    assert.match(r.out, /^Environment: none of /m);
    assert.match(r.out, /^Plaintext files: none/m);
    assert.match(r.out, /^Daemon: not running$/m);
  });

  it('saved: field names and mode only', async () => {
    const store = fakeStore({ saved: { authMode: 'direct-login', email: EMAIL, password: PASSWORD, totpSecret: TOTP } });
    const r = await run(['status'], { store });
    assert.equal(r.exitCode, 0);
    assert.match(r.out, /^Saved credentials: saved \(fields: email, password, totpSecret; mode: direct-login\)$/m);
  });

  it('saved byo: cookie and csrf', async () => {
    const store = fakeStore({ saved: { authMode: 'byo', cookie: COOKIE, csrf: CSRF } });
    const r = await run(['status'], { store });
    assert.match(r.out, /saved \(fields: cookie, csrf; mode: byo\)/);
  });

  it('present but unreadable: exit 1 with the reason', async () => {
    const store = fakeStore({ readError: storeError('SECURE_STORE_UNREADABLE', 'the stored credentials cannot be decrypted') });
    const r = await run(['status'], { store });
    assert.equal(r.exitCode, 1);
    assert.match(r.out, /^Saved credentials: present but unreadable \(the stored credentials cannot be decrypted\)$/m);
  });

  it('a read that failed otherwise: exit 1, says it could not be read', async () => {
    const store = fakeStore({ readError: storeError('SECURE_STORE_FAILED', 'PowerShell blew up') });
    const r = await run(['status'], { store });
    assert.equal(r.exitCode, 1);
    assert.match(r.out, /could not be read \(PowerShell blew up\)/);
  });

  it('store unavailable: exit 0, the reason, saved unknown, and the store is not read', async () => {
    const store = fakeStore({ describe: { backend: 'secret-service', available: false, reason: 'secret-tool is not installed' } });
    const r = await run(['status'], { store });
    assert.equal(r.exitCode, 0);
    assert.match(r.out, /^Secret store: secret-service, not available \(secret-tool is not installed\)$/m);
    assert.match(r.out, /^Saved credentials: unknown/m);
    assert.equal(store.calls.read, 0);
  });

  it('environment variables: names only, never values', async () => {
    const r = await run(['status'], { env: { AIRTABLE_EMAIL: EMAIL, AIRTABLE_PASSWORD: PASSWORD, AIRTABLE_COOKIE: COOKIE, AIRTABLE_TOTP_SECRET: '' } });
    assert.match(r.out, /^Environment: AIRTABLE_EMAIL, AIRTABLE_PASSWORD, AIRTABLE_COOKIE set/m);
    assert.equal(r.out.includes('AIRTABLE_TOTP_SECRET'), false, 'an empty variable is not listed');
  });

  it('an empty variable is not "set"', async () => {
    const r = await run(['status'], { env: { AIRTABLE_TOTP_SECRET: '  ' } });
    assert.match(r.out, /^Environment: none of /m);
  });

  it('plaintext files are flagged with the advice', async () => {
    fs.writeFileSync(path.join(home, 'login.json'), '{}');
    fs.writeFileSync(path.join(home, 'credentials.json'), '{}');
    const r = await run(['status']);
    // A substring check, not a RegExp built from a path: a temp path can contain any regex metacharacter.
    assert.ok(r.out.includes(`Plaintext file: ${path.join(home, 'login.json')} (plaintext file: move it with "credentials set" and delete it)`));
    assert.match(r.out, /credentials\.json \(plaintext file: move it with "credentials set" and delete it\)/);
  });

  it('daemon states: running with health, too old to report, not answering', async () => {
    let r = await run(['status'], healthy({ ok: true, credentialsInjected: true, credentialStore: { state: 'loaded', backend: 'dpapi', reason: null } }));
    assert.match(r.out, /^Daemon: running; credentials injected: yes; credential store: loaded \(dpapi\)$/m);
    r = await run(['status'], healthy({ ok: true, credentialsInjected: false, credentialStore: { state: 'unreadable', backend: 'dpapi', reason: 'damaged' } }));
    assert.match(r.out, /credentials injected: no; credential store: unreadable \(dpapi\), damaged/);
    r = await run(['status'], healthy({ ok: true }));
    assert.match(r.out, /^Daemon: running, daemon too old to report its credentials$/m);
    r = await run(['status'], { daemon: { healthy: false } });
    assert.match(r.out, /^Daemon: running but not answering/m);
  });

  it('--json: one JSON object and nothing else, same facts', async () => {
    fs.writeFileSync(path.join(home, 'login.json'), '{}');
    const store = fakeStore({ saved: { authMode: 'direct-login', email: EMAIL, password: PASSWORD } });
    const r = await run(['status', '--json'], {
      store,
      env: { AIRTABLE_COOKIE: COOKIE },
      daemon: { health: { ok: true, credentialsInjected: true, credentialStore: { state: 'loaded', backend: 'dpapi', reason: null } } },
    });
    assert.equal(r.exitCode, 0);
    assert.equal(r.err, '');
    assert.equal(r.out.endsWith('\n'), true);
    assert.equal(r.out.trim().split('\n').length, 1);
    const json = JSON.parse(r.out);
    assert.deepEqual(json.store, { backend: 'dpapi', available: true, reason: null });
    assert.deepEqual(json.saved, { state: 'saved', mode: 'direct-login', fields: ['email', 'password'], reason: null });
    assert.deepEqual(json.environment, ['AIRTABLE_COOKIE']);
    assert.deepEqual(json.plaintextFiles, [path.join(home, 'login.json')]);
    assert.deepEqual(json.daemon, { running: true, healthy: true, credentialsInjected: true, credentialStore: { state: 'loaded', backend: 'dpapi', reason: null } });
  });

  it('--json with an unreadable copy: exit 1, still only the JSON', async () => {
    const store = fakeStore({ readError: storeError('SECURE_STORE_UNREADABLE', 'damaged') });
    const r = await run(['status', '--json'], { store });
    assert.equal(r.exitCode, 1);
    assert.equal(JSON.parse(r.out).saved.state, 'unreadable');
  });

  it('login attempts line: failures in the last hour', async () => {
    const r = await run(['status'], { budgetState: { recentFailures: 2, exhaustedUntil: null, notBefore: null } });
    assert.match(r.out, /^login attempts: 2 failed in the last hour$/m);
  });

  it('login attempts line: names the time before which none will be made (the later one)', async () => {
    const at = Date.UTC(2030, 0, 2, 3, 4, 5);
    let r = await run(['status'], { budgetState: { recentFailures: 5, exhaustedUntil: at, notBefore: null } });
    assert.match(r.out, /^login attempts: 5 failed in the last hour; none will be made before 2030-01-02T03:04:05\.000Z$/m);
    r = await run(['status'], { budgetState: { recentFailures: 1, exhaustedUntil: at - 1000, notBefore: at } });
    assert.match(r.out, /none will be made before 2030-01-02T03:04:05\.000Z/);
  });

  it('login attempts line is left out when the budget state is not available; --json has null', async () => {
    let r = await run(['status']);
    assert.doesNotMatch(r.out, /login attempts/);
    r = await run(['status', '--json']);
    assert.equal(JSON.parse(r.out).loginAttempts, null);
  });

  it('--json carries the same login-attempt facts', async () => {
    const state = { recentFailures: 3, exhaustedUntil: 1893553445000, notBefore: null };
    const r = await run(['status', '--json'], { budgetState: state });
    assert.deepEqual(JSON.parse(r.out).loginAttempts, state);
  });

  it('is read-only: no write, no delete, no request', async () => {
    const r = await run(['status'], { daemon: { health: { ok: true } } });
    assert.equal(r.store.calls.write.length + r.store.calls.delete, 0);
    assert.equal(r.requests.length, 0);
  });

  it('an unknown option: exit 2', async () => {
    const r = await run(['status', '--verbose']);
    assert.equal(r.exitCode, 2);
  });
});

describe('credentials clear', () => {
  it('with a saved copy: removes it, names the backend, exit 0', async () => {
    const r = await run(['clear'], { store: fakeStore({ deleted: true }) });
    assert.equal(r.exitCode, 0);
    assert.equal(r.out, 'Removed the saved credentials from dpapi.\n');
  });

  it('without a saved copy: says so, exit 0', async () => {
    const r = await run(['clear']);
    assert.equal(r.exitCode, 0);
    assert.equal(r.out, 'Nothing was saved.\n');
  });

  it('a daemon that accepts clear: asked with exactly { clear: true }', async () => {
    const r = await run(['clear'], { store: fakeStore({ deleted: true }), daemon: { reply: { ok: true, cleared: true, storeCleared: false } } });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.requests[0].options, { method: 'POST', body: { clear: true } });
    assert.match(r.out, /The running daemon has forgotten its credentials\./);
  });

  it('a daemon that answers 400: says to restart it, still exit 0', async () => {
    const r = await run(['clear'], { daemon: { error: new Error('Daemon admin request failed (400): authMode must be') } });
    assert.equal(r.exitCode, 0);
    assert.match(r.out, /the running daemon could not be told to forget; restart it/);
  });

  it('a daemon that ignores clear (answers { ok: true }): same advice', async () => {
    const r = await run(['clear'], { daemon: { reply: { ok: true } } });
    assert.equal(r.exitCode, 0);
    assert.match(r.out, /could not be told to forget; restart it/);
  });

  it('a daemon that could not remove the saved copy itself: exit 1', async () => {
    const r = await run(['clear'], { daemon: { reply: { ok: true, cleared: true, storeCleared: false, persistError: 'SECURE_STORE_FAILED: locked' } } });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /locked/);
  });

  it('a store failure: exit 1 with the reason, the daemon is still told', async () => {
    const store = fakeStore({ deleteError: storeError('SECURE_STORE_FAILED', 'could not remove credentials.secure: EPERM') });
    const r = await run(['clear'], { store, daemon: { reply: { ok: true, cleared: true } } });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /SECURE_STORE_FAILED: could not remove credentials\.secure: EPERM/);
    assert.equal(r.requests.length, 1);
  });

  it('a store that cannot be reached: exit 1', async () => {
    const store = fakeStore({ deleteError: storeError('SECURE_STORE_UNAVAILABLE', 'secret-tool is not installed') });
    const r = await run(['clear'], { store });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /secret-tool is not installed/);
  });

  it('no extra arguments are accepted', async () => {
    assert.equal((await run(['clear', '--force'])).exitCode, 2);
  });
});

describe('logout helper (removeSavedCredentials)', () => {
  function logoutDeps(store) {
    const out = [];
    return { out, deps: { secureStore: store, stdout: { write: (s) => out.push(s) }, home } };
  }

  it('prints what it removed', async () => {
    const { out, deps } = logoutDeps(fakeStore({ deleted: true }));
    assert.deepEqual(await removeSavedCredentials(deps), { ok: true, removed: true });
    assert.equal(out.join(''), 'Saved credentials removed from dpapi.\n');
  });

  it('prints nothing when nothing was saved', async () => {
    const { out, deps } = logoutDeps(fakeStore());
    assert.deepEqual(await removeSavedCredentials(deps), { ok: true, removed: false });
    assert.equal(out.join(''), '');
  });

  it('a failed delete: a warning naming "credentials clear", ok: false', async () => {
    const { out, deps } = logoutDeps(fakeStore({ deleteError: storeError('SECURE_STORE_FAILED', 'EPERM') }));
    const r = await removeSavedCredentials(deps);
    assert.equal(r.ok, false);
    assert.match(out.join(''), /Warning: .*EPERM.*credentials clear/);
  });

  it('a store this machine does not have is not a logout failure', async () => {
    const { out, deps } = logoutDeps(fakeStore({ deleteError: storeError('SECURE_STORE_UNAVAILABLE', 'secret-tool is not installed') }));
    assert.deepEqual(await removeSavedCredentials(deps), { ok: true, removed: false });
    assert.equal(out.join(''), '');
  });
});

// ---------------------------------------------------------------------------
// The terminal reader: "does not echo" as a property of one small function.
// ---------------------------------------------------------------------------

function fakeTty({ rawModeSupported = true, isRaw = false } = {}) {
  const input = new EventEmitter();
  input.isRaw = isRaw;
  input.rawCalls = [];
  input.paused = false;
  if (rawModeSupported) {
    input.setRawMode = (mode) => { input.rawCalls.push(mode); input.isRaw = mode; return input; };
  }
  input.resume = () => { input.paused = false; };
  input.pause = () => { input.paused = true; };
  const written = [];
  const output = { write: (s) => { written.push(String(s)); return true; } };
  return { input, output, written, type: (text) => input.emit('data', Buffer.from(text, 'utf8')) };
}

describe('readFromTty (hidden input)', () => {
  const PROMPT = 'Password: ';

  it('echo off: what is typed is never written back; only the prompt and the final newline', async () => {
    const tty = fakeTty();
    const pending = readFromTty(PROMPT, { input: tty.input, output: tty.output, echo: false });
    tty.type(PASSWORD.slice(0, 5));
    tty.type(PASSWORD.slice(5));
    tty.type('\r');
    assert.equal(await pending, PASSWORD);
    assert.deepEqual(tty.written, [PROMPT, '\n']);
    assert.equal(tty.written.join('').includes('not-'), false);
  });

  it('puts the terminal in raw mode while reading and restores it, and stops listening', async () => {
    const tty = fakeTty();
    const pending = readFromTty(PROMPT, { input: tty.input, output: tty.output });
    assert.deepEqual(tty.input.rawCalls, [true]);
    assert.equal(tty.input.listenerCount('data'), 1);
    tty.type('x\n');
    await pending;
    assert.deepEqual(tty.input.rawCalls, [true, false]);
    assert.equal(tty.input.listenerCount('data'), 0);
    assert.equal(tty.input.paused, true);
  });

  it('restores the raw mode it found, not blindly "off"', async () => {
    const tty = fakeTty({ isRaw: true });
    const pending = readFromTty(PROMPT, { input: tty.input, output: tty.output });
    tty.type('x\r');
    await pending;
    assert.deepEqual(tty.input.rawCalls, [true, true]);
  });

  it('Ctrl+C: rejects CANCELLED, restores the terminal, echoes nothing', async () => {
    const tty = fakeTty();
    const pending = readFromTty(PROMPT, { input: tty.input, output: tty.output });
    tty.type('abc');
    tty.type('\u0003');
    await assert.rejects(pending, (e) => e.code === 'CANCELLED');
    assert.deepEqual(tty.input.rawCalls, [true, false]);
    assert.equal(tty.input.listenerCount('data'), 0);
    assert.equal(tty.written.join('').includes('abc'), false);
  });

  it('Ctrl+D on an empty line cancels; after text it ends the line', async () => {
    let tty = fakeTty();
    let pending = readFromTty(PROMPT, { input: tty.input, output: tty.output });
    tty.type('\u0004');
    await assert.rejects(pending, (e) => e.code === 'CANCELLED');
    tty = fakeTty();
    pending = readFromTty(PROMPT, { input: tty.input, output: tty.output });
    tty.type('ab\u0004');
    assert.equal(await pending, 'ab');
  });

  it('end of input before Enter: rejects INPUT_CLOSED and restores', async () => {
    const tty = fakeTty();
    const pending = readFromTty(PROMPT, { input: tty.input, output: tty.output });
    tty.input.emit('end');
    await assert.rejects(pending, (e) => e.code === 'INPUT_CLOSED');
    assert.deepEqual(tty.input.rawCalls, [true, false]);
  });

  it('a stream error: rejects and restores', async () => {
    const tty = fakeTty();
    const pending = readFromTty(PROMPT, { input: tty.input, output: tty.output });
    tty.input.emit('error', new Error('boom'));
    await assert.rejects(pending, (e) => e.code === 'INPUT_CLOSED');
    assert.deepEqual(tty.input.rawCalls, [true, false]);
  });

  it('backspace, Ctrl+U, arrow keys and a pasted trailing newline', async () => {
    const tty = fakeTty();
    const pending = readFromTty(PROMPT, { input: tty.input, output: tty.output });
    tty.type('abcX\u007f');      // backspace removes X
    tty.type('\u001b[A\u001b[D'); // arrow keys are not text
    tty.type('def\u0015');        // Ctrl+U clears the line
    tty.type('final\r\nignored-second-line\r');
    assert.equal(await pending, 'final');
    assert.deepEqual(tty.written, [PROMPT, '\n']);
  });

  it('multi-byte characters split across chunks arrive intact', async () => {
    const tty = fakeTty();
    const pending = readFromTty(PROMPT, { input: tty.input, output: tty.output });
    const bytes = Buffer.from('pä\r', 'utf8'); // ä is two bytes
    tty.input.emit('data', bytes.subarray(0, 2));
    tty.input.emit('data', bytes.subarray(2));
    assert.equal(await pending, 'pä');
  });

  it('refuses when raw mode is not available: nothing is written, nothing is read', async () => {
    const tty = fakeTty({ rawModeSupported: false });
    await assert.rejects(
      readFromTty(PROMPT, { input: tty.input, output: tty.output, echo: false }),
      (e) => e.code === 'NO_RAW_MODE',
    );
    assert.deepEqual(tty.written, []);
    assert.equal(tty.input.listenerCount('data'), 0);
  });

  it('echo on (the email prompt) shows what is typed, and handles backspace', async () => {
    const tty = fakeTty();
    const pending = readFromTty('Email: ', { input: tty.input, output: tty.output, echo: true });
    tty.type('ab');
    tty.type('\u007f');
    tty.type('c\r');
    assert.equal(await pending, 'ac');
    assert.equal(tty.written.join(''), 'Email: ab\b \bc\n');
  });

  it('end to end through runCredentialsCommand: a password typed at the hidden prompt never reaches the output', async () => {
    const tty = fakeTty();
    const out = [];
    const store = fakeStore();
    const readHidden = (p) => readFromTty(p, { input: tty.input, output: tty.output, echo: false });
    const readLine = (p) => readFromTty(p, { input: tty.input, output: tty.output, echo: true });
    const running = runCredentialsCommand(['set'], {
      secureStore: store,
      getDaemonStatus: async () => ({ healthy: false }),
      stdin: tty.input,
      stdout: { write: (s) => { out.push(s); tty.output.write(s); } },
      stderr: { write: (s) => out.push(s) },
      isTTY: true,
      env: {},
      home,
      readHidden,
      readLine,
    });
    const answer = async (text) => { await new Promise((r) => setImmediate(r)); tty.type(text); };
    await answer(`${EMAIL}\r`);
    await answer(`${PASSWORD}\r`);
    await answer(`${TOTP}\r`);
    const result = await running;
    assert.equal(result.exitCode, 0);
    assert.equal(store.calls.write[0].creds.password, PASSWORD);
    const shown = tty.written.join('') + out.join('');
    assert.equal(shown.includes(PASSWORD), false);
    assert.equal(shown.includes(TOTP), false);
    assert.equal(shown.includes(EMAIL), true, 'the email prompt is echoed');
  });
});
