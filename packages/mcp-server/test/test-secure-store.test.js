import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync, renameSync, utimesSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  secureStoreKey,
  describeSecureStore,
  readSecureCredentials,
  writeSecureCredentials,
  deleteSecureCredentials,
  runCommand,
  POWERSHELL_SCRIPTS,
  _internals,
} from '../src/secure-store.js';

/**
 * secure-store: credentials in the operating system's own secret store
 * (SECURITY-CRITICAL). The injected-`run` suites below cover every backend on
 * every host; the last suite drives the REAL backend of the machine the tests
 * run on, in a throwaway config dir and never under the account `default`.
 */

const CREDS = {
  email: 'user@example.test',
  password: 'not-a-real-password-\u00f1"\'\u65e5\u672c',
  totpSecret: 'JBSWY3DPEHPK3PXP',
  note: 'quote " backslash \\ tab \t newline \n end',
};

const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const WIN_ENV = { SystemRoot: 'C:\\Windows' };

let root;
before(() => { root = mkdtempSync(path.join(tmpdir(), 'secure-store-test-')); });
after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

let dirCounter = 0;
function freshDir() {
  return mkdtempSync(path.join(root, `h${dirCounter++}-`));
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64').toString('utf8');

/**
 * A fake operating system tool for one backend. `run` records every call
 * (a deep copy, so a later mutation cannot hide a leak) and behaves like the
 * real tool closely enough for the module under test.
 */
function makeFake(kind, configDir) {
  const f = {
    kind,
    configDir,
    calls: [],
    value: null,            // linux: what the secret store holds; mac: the HEAD item (accessor below)
    items: new Map(),       // mac: account -> value, head and pieces
    allPieces: [],          // mac: every value ever sent on a command line
    lineLengths: [],
    maxLineChars: 0,        // mac: when set, a longer input line is cut at this length (a small reader buffer)
    accounts: new Set(),
    payloadJson: null,      // what the fake saw in the clear, to scan for later
    payloadB64: null,
    failWith: null,         // (spec) => result, for the next matching call
    ignoreAdd: false,       // mac: exit 0 but store nothing
    corruptNextAdd: false,  // mac: the next add stores a truncated value (exit 0)
    sentB64s: [],
    dbusDown: false,        // linux: no Secret Service
    linuxBinaries: ['/usr/bin/secret-tool'],
    missing: false,
    file: path.join(configDir, 'credentials.secure'),
  };
  if (kind === 'mac') {
    const head = () => secureStoreKey(configDir);
    Object.defineProperty(f, 'value', {
      configurable: true,
      enumerable: true,
      get: () => (f.items.has(head()) ? f.items.get(head()) : null),
      set: (v) => { if (v == null) f.items.delete(head()); else f.items.set(head(), v); },
    });
  }
  f.platform = { windows: 'win32', mac: 'darwin', linux: 'linux' }[kind];
  f.expectedFile = {
    windows: PS_EXE,
    mac: '/usr/bin/security',
    linux: '/usr/bin/secret-tool',
  }[kind];

  f.exists = (p) => {
    if (f.missing) return false;
    if (kind === 'windows') return p === PS_EXE;
    if (kind === 'mac') return p === '/usr/bin/security';
    return f.linuxBinaries.includes(p);
  };

  f.run = async (spec) => {
    f.calls.push({
      keys: Object.keys(spec).sort(),
      ...JSON.parse(JSON.stringify({
        file: spec.file, args: spec.args, input: spec.input ?? null, timeoutMs: spec.timeoutMs,
      })),
    });
    if (f.failWith) {
      const r = f.failWith(spec);
      if (r) return r;
    }
    if (kind === 'windows') {
      const script = spec.args[spec.args.length - 1];
      if (/Unprotect/.test(script)) {
        const raw = unb64(String(spec.input).trim());
        if (!raw.startsWith('FAKEDPAPI:')) {
          return { code: 3, stdout: '', stderr: 'Exception calling "Unprotect" with "3" argument(s): "The parameter is incorrect.\r\n"\r\nAt line:1 char:224' };
        }
        return { code: 0, stdout: unb64(raw.slice('FAKEDPAPI:'.length)), stderr: '' };
      }
      f.payloadJson = spec.input;
      f.payloadB64 = b64(spec.input);
      return { code: 0, stdout: b64('FAKEDPAPI:' + b64(spec.input)), stderr: '' };
    }
    if (kind === 'mac') {
      const NOT_FOUND = { code: 44, stdout: '', stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' };
      const headAccount = secureStoreKey(configDir);
      if (spec.args[0] === '-i') {
        const rawLines = spec.input.split('\n').filter(Boolean);
        const parsed = [];
        for (const raw of rawLines) {
          f.lineLengths.push(raw.length);
          const line = f.maxLineChars && raw.length > f.maxLineChars ? raw.slice(0, f.maxLineChars) : raw;
          const m = /^add-generic-password -a (\S+) -s airtable-user-mcp -U -w (\S+)$/.exec(line);
          if (!m) return { code: 1, stdout: '', stderr: 'security: bad command line' };
          parsed.push([m[1], m[2]]);
        }
        // The logical value this session meant to store (pieces joined, or a single legacy item).
        const sentHead = parsed.find(([a]) => a === headAccount);
        const sentPieces = parsed.filter(([a]) => a !== headAccount).map(([, v]) => v);
        const logical = sentHead && /^v[23]:/.test(sentHead[1]) ? sentPieces.join('') : (sentHead ? sentHead[1] : sentPieces.join(''));
        f.sentB64s.push(logical);
        f.payloadB64 = logical;
        f.payloadJson = unb64(logical);
        parsed.forEach(([a, v]) => { f.accounts.add(a); f.allPieces.push(v); });
        const corrupt = f.corruptNextAdd;
        f.corruptNextAdd = false;
        parsed.forEach(([a, v], idx) => {
          if (f.ignoreAdd) return;
          f.items.set(a, corrupt && idx === 0 ? v.slice(0, Math.floor(v.length / 2)) : v); // a truncated line
        });
        return { code: 0, stdout: '', stderr: '' };
      }
      const account = spec.args[spec.args.indexOf('-a') + 1];
      f.accounts.add(account);
      if (spec.args[0] === 'find-generic-password') {
        if (!f.items.has(account)) return NOT_FOUND;
        return { code: 0, stdout: f.items.get(account) + '\n', stderr: '' };
      }
      if (spec.args[0] === 'delete-generic-password') {
        if (!f.items.has(account)) return NOT_FOUND;
        f.items.delete(account);
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    }
    // linux
    const sub = spec.args[0];
    const account = spec.args[spec.args.indexOf('account') + 1];
    f.accounts.add(account);
    if (f.dbusDown) {
      return { code: 1, stdout: '', stderr: 'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY' };
    }
    if (sub === 'store') {
      f.payloadB64 = spec.input;
      f.payloadJson = unb64(spec.input);
      f.value = spec.input;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (sub === 'lookup') {
      if (account !== secureStoreKey(configDir) || f.value == null) return { code: 1, stdout: '', stderr: '' };
      return { code: 0, stdout: f.value, stderr: '' };
    }
    if (sub === 'clear') {
      f.value = null;
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 2, stdout: '', stderr: 'unexpected' };
  };

  f.deps = (extra = {}) => ({
    platform: f.platform, run: f.run, exists: f.exists, env: WIN_ENV, ...extra,
  });

  /** Replace the raw stored form with something else. */
  f.setRaw = (text) => {
    if (kind === 'windows') writeFileSync(f.file, text);
    else f.value = text;
  };
  f.raw = () => (kind === 'windows' ? readFileSync(f.file, 'utf8') : f.value);
  return f;
}

function callText(call) {
  return [call.file, ...call.args].join('\u0000');
}

/** Every form of the secret that exists in a flow (item 6): text, base64 with and without padding, each value, the blob. */
function secretForms(f, blob) {
  const forms = new Set();
  const add = (v) => { if (typeof v === 'string' && v.length >= 8) forms.add(v); };
  for (const v of Object.values(CREDS)) {
    add(v);
    add(JSON.stringify(v).slice(1, -1));
    add(b64(v));
    add(b64(v).replace(/=+$/, ''));
  }
  for (const text of [f.payloadJson, f.payloadB64, ...f.sentB64s]) {
    if (!text) continue;
    add(text);
    add(b64(text));
    add(text.replace(/=+$/, ''));
  }
  for (const piece of f.allPieces) add(piece);
  add(blob);
  add((blob ?? '').trim());
  add(blob ? blob.replace(/=+$/, '') : null);
  return [...forms];
}

const BACKENDS = [
  { kind: 'windows', backend: 'dpapi' },
  { kind: 'mac', backend: 'keychain' },
  { kind: 'linux', backend: 'secret-service' },
];

describe('secure-store: secureStoreKey', () => {
  it("is 'default' for the default home and for an unset AIRTABLE_USER_MCP_HOME", () => {
    const saved = process.env.AIRTABLE_USER_MCP_HOME;
    try {
      delete process.env.AIRTABLE_USER_MCP_HOME;
      assert.equal(secureStoreKey(), 'default');
      assert.equal(secureStoreKey(path.join(homedir(), '.airtable-user-mcp')), 'default');
      assert.equal(secureStoreKey(path.join(homedir(), '.airtable-user-mcp') + path.sep), 'default');
    } finally {
      if (saved === undefined) delete process.env.AIRTABLE_USER_MCP_HOME;
      else process.env.AIRTABLE_USER_MCP_HOME = saved;
    }
  });

  it('is home-<first 16 hex of sha256(resolved path)> for any other directory, and stable', () => {
    const dir = path.join(root, 'some', '..', 'elsewhere');
    const expected = 'home-' + createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 16);
    assert.equal(secureStoreKey(dir), expected);
    assert.equal(secureStoreKey(dir), expected);
    assert.match(expected, /^home-[0-9a-f]{16}$/);
    assert.equal(secureStoreKey(path.join(root, 'elsewhere')), expected, 'resolved path, not the spelling');
    assert.notEqual(secureStoreKey(path.join(root, 'other')), expected);
  });

  it('follows AIRTABLE_USER_MCP_HOME when no dir is passed', () => {
    const saved = process.env.AIRTABLE_USER_MCP_HOME;
    try {
      process.env.AIRTABLE_USER_MCP_HOME = path.join(root, 'relocated');
      assert.equal(secureStoreKey(), secureStoreKey(path.join(root, 'relocated')));
      assert.notEqual(secureStoreKey(), 'default');
    } finally {
      if (saved === undefined) delete process.env.AIRTABLE_USER_MCP_HOME;
      else process.env.AIRTABLE_USER_MCP_HOME = saved;
    }
  });
});

describe('secure-store: arguments and unsupported platforms', () => {
  it('write rejects non-objects and empty objects with TypeError before any process runs', async () => {
    const calls = [];
    const deps = { platform: 'darwin', run: async (s) => { calls.push(s); return { code: 0, stdout: '', stderr: '' }; }, exists: () => true, env: {} };
    for (const bad of [{}, null, undefined, 'a string', 42, ['x'], true]) {
      await assert.rejects(
        () => writeSecureCredentials(bad, { configDir: freshDir(), deps }),
        (err) => err instanceof TypeError,
        `rejects ${JSON.stringify(bad)}`,
      );
    }
    assert.equal(calls.length, 0);
  });

  it('reports an unsupported platform and refuses to use it', async () => {
    const deps = { platform: 'freebsd', run: async () => { throw new Error('must not run'); }, exists: () => true, env: {} };
    const configDir = freshDir();
    assert.deepEqual(await describeSecureStore({ configDir, deps }), {
      backend: null, available: false, reason: 'no supported secret store on freebsd',
    });
    await assert.rejects(() => writeSecureCredentials({ a: 1 }, { configDir, deps }), { code: 'SECURE_STORE_UNAVAILABLE' });
    await assert.rejects(() => readSecureCredentials({ configDir, deps }), { code: 'SECURE_STORE_UNAVAILABLE' });
    await assert.rejects(() => deleteSecureCredentials({ configDir, deps }), { code: 'SECURE_STORE_UNAVAILABLE' });
  });
});

for (const { kind, backend } of BACKENDS) {
  describe(`secure-store: ${kind} backend (${backend}) with an injected run`, () => {
    it('describes itself as available', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      const d = await describeSecureStore({ configDir, deps: f.deps() });
      assert.equal(d.backend, backend);
      assert.equal(d.available, true);
      assert.ok(!f.calls.some((c) => /^(store|clear|-i|add-|delete-)/.test(c.args[0])), 'describe never writes');
    });

    it('write then read round-trips non-ASCII text, quotes and newlines', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      const written = await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
      assert.deepEqual(written, { backend });
      assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), CREDS);
    });

    it('stores the documented envelope { v: 1, savedAt, credentials }', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
      const env = JSON.parse(f.payloadJson);
      assert.equal(env.v, 1);
      assert.equal(new Date(env.savedAt).toISOString(), env.savedAt);
      assert.deepEqual(env.credentials, CREDS);
      assert.deepEqual(Object.keys(env).sort(), ['credentials', 'savedAt', 'v']);
    });

    it('a second write replaces the first', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      await writeSecureCredentials({ cookie: 'first' }, { configDir, deps: f.deps() });
      await writeSecureCredentials({ cookie: 'second' }, { configDir, deps: f.deps() });
      assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), { cookie: 'second' });
    });

    it('runs the OS tool by its absolute path, with an argument array and a timeout', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
      await readSecureCredentials({ configDir, deps: f.deps() });
      await deleteSecureCredentials({ configDir, deps: f.deps() });
      assert.ok(f.calls.length >= (kind === 'windows' ? 2 : 3)); // Windows delete is a file removal, no process
      for (const c of f.calls) {
        assert.equal(c.file, f.expectedFile);
        assert.ok(Array.isArray(c.args));
        assert.ok(c.timeoutMs > 0 && c.timeoutMs <= 15000, `timeout ${c.timeoutMs}`);
      }
    });

    it('never puts any form of the secret in file/argv, and the spec has exactly the allowed keys', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
      const blob = f.raw(); // Windows: the DPAPI blob in the file; mac/linux: the stored base64
      await readSecureCredentials({ configDir, deps: f.deps() });
      await deleteSecureCredentials({ configDir, deps: f.deps() });

      assert.ok(f.payloadJson && f.payloadB64, 'the fake saw the payload');
      const forbidden = secretForms(f, blob);
      assert.ok(forbidden.length >= 14, `scanning ${forbidden.length} forms`);
      assert.ok(forbidden.includes(b64(CREDS.totpSecret)), 'includes the totp value base64');
      for (const c of f.calls) {
        // A future env/cwd/shell key that could carry a secret fails here.
        assert.deepEqual(c.keys, ['args', 'file', 'input', 'timeoutMs'], 'the whole spec is file/args/input/timeoutMs');
        const text = callText(c);
        for (const secret of forbidden) {
          assert.ok(!text.includes(secret), `argv/file of ${c.args[0]} must not contain a secret form`);
        }
      }
      const writeInputs = f.calls.map((c) => c.input).filter(Boolean);
      const needle = kind === 'windows' ? f.payloadJson : f.payloadB64;
      assert.ok(writeInputs.some((i) => i.includes(needle)), 'the payload travels on stdin');
    });

    it('read resolves null and delete resolves false when nothing is stored', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      assert.equal(await readSecureCredentials({ configDir, deps: f.deps() }), null);
      assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps() }), false);
    });

    it('delete resolves true after a write and the value is gone', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
      assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps() }), true);
      assert.equal(await readSecureCredentials({ configDir, deps: f.deps() }), null);
    });

    it('uses an account derived from the config dir, never "default" for a temp dir', async () => {
      if (kind === 'windows') return;
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
      await readSecureCredentials({ configDir, deps: f.deps() });
      assert.ok(f.accounts.has(secureStoreKey(configDir)));
      assert.ok(!f.accounts.has('default'));
    });

    it('a stored value that cannot be decrypted makes read throw SECURE_STORE_UNREADABLE, leaking nothing', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
      const blob = f.raw();
      // Corrupt it: valid base64, but not something this store produced.
      const garbage = b64('not ours, copied from another user ' + CREDS.password);
      f.setRaw(garbage);
      let caught;
      try { await readSecureCredentials({ configDir, deps: f.deps() }); } catch (e) { caught = e; }
      assert.ok(caught, 'read rejects');
      assert.equal(caught.code, 'SECURE_STORE_UNREADABLE');
      for (const secret of [blob, garbage, unb64(garbage), f.payloadJson, f.payloadB64, CREDS.password, CREDS.email]) {
        assert.ok(!String(caught.message).includes(secret), 'message leaks nothing');
      }
      assert.ok(String(caught.message).length > 0);
    });

    it('a stored value that decrypts to something that is not our JSON is UNREADABLE, without echoing it', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
      const bad = '{"v":1,"credentials":"SECRET-FRAGMENT-123", oops';
      const raw = kind === 'windows' ? b64('FAKEDPAPI:' + b64(bad)) : b64(bad);
      f.setRaw(raw);
      await assert.rejects(
        () => readSecureCredentials({ configDir, deps: f.deps() }),
        (err) => {
          assert.equal(err.code, 'SECURE_STORE_UNREADABLE');
          assert.ok(!err.message.includes('SECRET-FRAGMENT-123'), 'JSON.parse text must not leak');
          assert.ok(!err.message.includes(raw));
          return true;
        },
      );
      // Valid JSON of the wrong shape is unreadable too.
      const wrongShape = JSON.stringify({ v: 2, savedAt: 'x', credentials: { a: 1 } });
      f.setRaw(kind === 'windows' ? b64('FAKEDPAPI:' + b64(wrongShape)) : b64(wrongShape));
      await assert.rejects(() => readSecureCredentials({ configDir, deps: f.deps() }), { code: 'SECURE_STORE_UNREADABLE' });
    });

    it('a tool error whose stderr quotes the payload is reported with [redacted]', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      // Only the call that carries the payload fails (macOS first reads the previous value).
      f.failWith = (spec) => (spec.input ? {
        code: 1,
        stdout: '',
        stderr: `cannot store ${spec.input} for ${CREDS.password}\nsecond line`,
      } : null);
      let caught;
      try { await writeSecureCredentials(CREDS, { configDir, deps: f.deps() }); } catch (e) { caught = e; }
      assert.ok(caught, 'write rejects');
      assert.equal(caught.code, 'SECURE_STORE_FAILED');
      assert.match(caught.message, /\[redacted\]/);
      assert.ok(!caught.message.includes('second line'), 'first line only');
      const input = f.calls.find((c) => c.input).input;
      for (const secret of [input, input.trim(), CREDS.password, CREDS.email]) {
        assert.ok(!caught.message.includes(secret.trim()), 'no payload text in the message');
      }
      for (const m of input.match(/[A-Za-z0-9+/=]{40,}/g) ?? []) {
        assert.ok(!caught.message.includes(m), 'no long base64 run in the message');
      }
    });

    it('cuts a tool error to its first line and 200 characters', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      f.failWith = () => ({ code: 1, stdout: '', stderr: `${'x'.repeat(500)}\nSECOND-LINE` });
      const err = await writeSecureCredentials(CREDS, { configDir, deps: f.deps() }).catch((e) => e);
      assert.equal(err.code, 'SECURE_STORE_FAILED');
      assert.ok(!err.message.includes('SECOND-LINE'));
      assert.ok(!err.message.includes('x'.repeat(201)));
      assert.ok(err.message.length < 400, `message length ${err.message.length}`);
    });

    it('redacts a blob quoted by a failing read', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
      // macOS: the head is only a count and a length (not secret); the secret part is the stored piece.
      const blob = kind === 'mac' ? f.items.get(`${secureStoreKey(configDir)}.0`) : f.raw().trim();
      f.failWith = () => ({ code: 7, stdout: '', stderr: `weird failure near ${blob}` });
      const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
      assert.ok(['SECURE_STORE_FAILED', 'SECURE_STORE_UNREADABLE'].includes(err.code), err.code);
      assert.ok(!err.message.includes(blob));
    });

    it('a missing backend is unavailable with a reason, and write rejects SECURE_STORE_UNAVAILABLE', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      f.missing = true;
      const d = await describeSecureStore({ configDir, deps: f.deps() });
      assert.equal(d.backend, backend);
      assert.equal(d.available, false);
      assert.equal(typeof d.reason, 'string');
      assert.ok(d.reason.length > 0);
      await assert.rejects(() => writeSecureCredentials(CREDS, { configDir, deps: f.deps() }), { code: 'SECURE_STORE_UNAVAILABLE' });
      assert.equal(f.calls.length, 0, 'nothing was run');
    });

    it('a run that never settles fails the call after the timeout', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      const started = Date.now();
      const err = await writeSecureCredentials(CREDS, {
        configDir,
        deps: f.deps({ run: () => new Promise(() => {}), timeoutMs: 60 }),
      }).catch((e) => e);
      assert.equal(err.code, 'SECURE_STORE_FAILED');
      assert.match(err.message, /timed out/i);
      assert.ok(Date.now() - started < 12_000, 'did not wait for the default 15 s');
    });

    it('a run that rejects (program cannot start) is SECURE_STORE_FAILED', async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      const err = await writeSecureCredentials(CREDS, {
        configDir,
        deps: f.deps({ run: async () => { throw new Error(`spawn ENOENT ${CREDS.password}`); } }),
      }).catch((e) => e);
      assert.equal(err.code, 'SECURE_STORE_FAILED');
      assert.ok(!err.message.includes(CREDS.password));
    });
  });
}

describe('secure-store: Windows specifics', () => {
  it('runs Windows PowerShell with constant scripts and the documented flags', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    await readSecureCredentials({ configDir, deps: f.deps() });
    for (const c of f.calls) {
      assert.deepEqual(c.args.slice(0, 7), ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-Command', c.args[6]]);
      assert.equal(c.args.length, 7);
      assert.match(c.args[6], /Add-Type -AssemblyName System\.Security/);
      assert.match(c.args[6], /InputEncoding/);
      assert.match(c.args[6], /OutputEncoding/);
    }
    // The script text is a constant: identical across two writes with different secrets.
    await writeSecureCredentials({ cookie: 'another-secret-value' }, { configDir, deps: f.deps() });
    const protects = f.calls.filter((c) => !/Unprotect/.test(c.args[6]));
    assert.equal(protects.length, 2);
    assert.equal(protects[0].args[6], protects[1].args[6]);
  });

  it('falls back to C:\\Windows when SystemRoot is not set, and honours a different SystemRoot', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    await writeSecureCredentials({ a: 'b' }, { configDir, deps: f.deps({ env: {} }) });
    assert.equal(f.calls[0].file, PS_EXE);
    const g = makeFake('windows', freshDir());
    const other = 'D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    g.exists = (p) => p === other;
    await writeSecureCredentials({ a: 'b' }, { configDir: g.configDir, deps: g.deps({ env: { SystemRoot: 'D:\\WinNT' } }) });
    assert.equal(g.calls[0].file, other);
  });

  it('keeps only ciphertext on disk, trims PowerShell newlines, and creates the config dir', async () => {
    const configDir = path.join(freshDir(), 'not', 'there', 'yet');
    const f = makeFake('windows', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    const file = path.join(configDir, 'credentials.secure');
    assert.ok(existsSync(file));
    const onDisk = readFileSync(file, 'utf8');
    for (const secret of [CREDS.password, CREDS.email, CREDS.totpSecret, f.payloadJson, f.payloadB64]) {
      assert.ok(!onDisk.includes(secret), 'no plaintext or base64 of the payload on disk');
    }
    writeFileSync(file, onDisk + '\r\n');
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), CREDS);
    // PowerShell output with a trailing newline is tolerated as well.
    const trailing = makeFake('windows', configDir);
    const inner = trailing.run;
    trailing.run = async (spec) => { const r = await inner(spec); return { ...r, stdout: r.stdout + '\r\n' }; };
    await writeSecureCredentials(CREDS, { configDir, deps: trailing.deps() });
    assert.deepEqual(await readSecureCredentials({ configDir, deps: trailing.deps() }), CREDS);
  });

  it('delete removes the file, and does not need PowerShell to do so', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    const before = f.calls.length;
    assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps({ exists: () => false }) }), true);
    assert.equal(f.calls.length, before);
    assert.ok(!existsSync(path.join(configDir, 'credentials.secure')));
  });

  it('read with no file is null even when PowerShell is missing; with a file it is UNAVAILABLE', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    assert.equal(await readSecureCredentials({ configDir, deps: f.deps({ exists: () => false }) }), null);
    writeFileSync(path.join(configDir, 'credentials.secure'), 'AAAA');
    await assert.rejects(() => readSecureCredentials({ configDir, deps: f.deps({ exists: () => false }) }), { code: 'SECURE_STORE_UNAVAILABLE' });
  });

  it('write refuses a PowerShell reply that is not base64 and stores nothing', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    f.failWith = () => ({ code: 0, stdout: 'Some warning text, not base64!', stderr: '' });
    await assert.rejects(() => writeSecureCredentials(CREDS, { configDir, deps: f.deps() }), { code: 'SECURE_STORE_FAILED' });
    assert.ok(!existsSync(path.join(configDir, 'credentials.secure')));
  });
});

describe('secure-store: macOS specifics', () => {
  it('sends the add-generic-password command lines on stdin to ONE security -i session', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    const add = f.calls.find((c) => c.args[0] === '-i');
    assert.deepEqual(add.args, ['-i']);
    const account = secureStoreKey(configDir);
    // A small value is one piece, then the head: two lines, pieces first, head last.
    assert.equal(
      add.input,
      `add-generic-password -a ${account}.0 -s airtable-user-mcp -U -w ${f.payloadB64}\n`
      + `add-generic-password -a ${account} -s airtable-user-mcp -U -w v3:1:${f.payloadB64.length}\n`,
    );
  });

  it('reads and deletes with the documented command lines', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    f.calls.length = 0;
    await readSecureCredentials({ configDir, deps: f.deps() });
    await deleteSecureCredentials({ configDir, deps: f.deps() });
    const account = secureStoreKey(configDir);
    assert.deepEqual(f.calls[0].args, ['find-generic-password', '-a', account, '-s', 'airtable-user-mcp', '-w']);
    assert.deepEqual(f.calls[1].args, ['find-generic-password', '-a', `${account}.0`, '-s', 'airtable-user-mcp', '-w']);
    const del = f.calls.filter((c) => c.args[0] === 'delete-generic-password').map((c) => c.args[2]);
    assert.deepEqual(del, [account, `${account}.0`, `${account}.1`], 'head, then pieces until one is not found');
  });

  it('does not trust security -i exit status: a write that stored nothing fails', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    f.ignoreAdd = true;
    await assert.rejects(() => writeSecureCredentials(CREDS, { configDir, deps: f.deps() }), { code: 'SECURE_STORE_FAILED' });
  });

  it('a locked keychain on write surfaces the first stderr line as SECURE_STORE_FAILED', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    f.failWith = (spec) => (spec.args[0] === '-i'
      ? { code: 36, stdout: '', stderr: 'security: SecKeychainItemCreateFromContent (<default>): User interaction is not allowed.\nmore' }
      : null);
    const err = await writeSecureCredentials(CREDS, { configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assert.match(err.message, /User interaction is not allowed/);
  });

  it('a locked keychain on read is SECURE_STORE_FAILED, not "nothing stored"', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    f.failWith = () => ({ code: 36, stdout: '', stderr: 'security: SecKeychainSearchCopyNext: User interaction is not allowed.' });
    const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assert.match(err.message, /User interaction is not allowed/);
  });
});

describe('secure-store: Linux specifics', () => {
  it('uses the documented secret-tool command lines, the payload on stdin with no trailing newline', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    const account = secureStoreKey(configDir);
    const store = f.calls.find((c) => c.args[0] === 'store');
    assert.deepEqual(store.args, ['store', '--label=airtable-user-mcp', 'service', 'airtable-user-mcp', 'account', account]);
    assert.equal(store.input, f.payloadB64);
    assert.ok(!store.input.endsWith('\n'));
    f.calls.length = 0;
    await readSecureCredentials({ configDir, deps: f.deps() });
    assert.deepEqual(f.calls[0].args, ['lookup', 'service', 'airtable-user-mcp', 'account', account]);
    f.calls.length = 0;
    await deleteSecureCredentials({ configDir, deps: f.deps() });
    assert.ok(f.calls.some((c) => c.args[0] === 'clear'
      && JSON.stringify(c.args) === JSON.stringify(['clear', 'service', 'airtable-user-mcp', 'account', account])));
  });

  it('tolerates a newline after the secret on read', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    f.value += '\n';
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), CREDS);
  });

  it('takes the first existing binary of /usr/bin, /bin, /usr/local/bin and never searches PATH', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    f.linuxBinaries = ['/usr/local/bin/secret-tool', '/bin/secret-tool'];
    f.expectedFile = '/bin/secret-tool';
    await writeSecureCredentials({ a: 'b' }, { configDir, deps: f.deps() });
    assert.ok(f.calls.length > 0);
    for (const c of f.calls) assert.equal(c.file, '/bin/secret-tool');
    const g = makeFake('linux', freshDir());
    g.linuxBinaries = ['/usr/local/bin/secret-tool'];
    await writeSecureCredentials({ a: 'b' }, { configDir: g.configDir, deps: g.deps() });
    for (const c of g.calls) assert.equal(c.file, '/usr/local/bin/secret-tool');
  });

  it('a clean "not found" (exit 1, empty stderr) means available; the probe is not our secret', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    f.calls.length = 0;
    const d = await describeSecureStore({ configDir, deps: f.deps() });
    assert.deepEqual(d, { backend: 'secret-service', available: true, reason: null });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].args[0], 'lookup');
    assert.ok(!f.calls[0].args.includes(secureStoreKey(configDir)), 'describe never reads the real secret');
    assert.ok(!(f.calls[0].input ?? '').length);
  });

  it('a D-Bus failure means unavailable with that reason, and write rejects UNAVAILABLE', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    f.dbusDown = true;
    const d = await describeSecureStore({ configDir, deps: f.deps() });
    assert.equal(d.backend, 'secret-service');
    assert.equal(d.available, false);
    assert.match(d.reason, /autolaunch/i);
    await assert.rejects(() => writeSecureCredentials(CREDS, { configDir, deps: f.deps() }), { code: 'SECURE_STORE_UNAVAILABLE' });
    await assert.rejects(() => readSecureCredentials({ configDir, deps: f.deps() }), { code: 'SECURE_STORE_UNAVAILABLE' });
  });

  it('a missing binary says so', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    f.linuxBinaries = [];
    const d = await describeSecureStore({ configDir, deps: f.deps() });
    assert.equal(d.available, false);
    assert.match(d.reason, /secret-tool is not installed/);
  });

  it('delete does not call clear when nothing is stored', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps() }), false);
    assert.ok(!f.calls.some((c) => c.args[0] === 'clear'));
  });
});

describe('secure-store: Windows error classification', () => {
  const isUnprotect = (spec) => /Unprotect/.test(spec.args[spec.args.length - 1]);

  async function withStored() {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    return { configDir, f };
  }

  it('exit code 3 from the decrypt step is SECURE_STORE_UNREADABLE', async () => {
    const { configDir, f } = await withStored();
    f.failWith = (spec) => (isUnprotect(spec)
      ? { code: 3, stdout: '', stderr: 'Exception calling "Unprotect" with "3" argument(s)' } : null);
    await assert.rejects(() => readSecureCredentials({ configDir, deps: f.deps() }), { code: 'SECURE_STORE_UNREADABLE' });
  });

  for (const [code, stderr] of [
    [1, 'Add-Type : Cannot add type. Compilation errors occurred.'],
    [1, 'Cannot invoke method. Method invocation is supported only on core types in this language mode.'],
    [2, ''],
    [5, 'Access is denied'],
    [-1, ''],
  ]) {
    it(`any other PowerShell failure (exit ${code}) is SECURE_STORE_FAILED and does not call the credentials corrupt`, async () => {
      const { configDir, f } = await withStored();
      f.failWith = (spec) => (isUnprotect(spec) ? { code, stdout: '', stderr } : null);
      const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
      assert.equal(err.code, 'SECURE_STORE_FAILED');
      assert.ok(!/cannot be decrypted|corrupt|another user|damaged/i.test(err.message), err.message);
      assert.equal(readFileSync(path.join(configDir, 'credentials.secure'), 'utf8').length > 0, true, 'the file is left alone');
    });
  }

  it('the decrypt script maps only the base64 decode and Unprotect to exit 3', () => {
    const script = POWERSHELL_SCRIPTS.unprotect;
    const m = /try \{([^}]*)\} catch \{ exit 3 \}/.exec(script);
    assert.ok(m, 'a try/catch that exits 3');
    assert.match(m[1], /FromBase64String/);
    assert.match(m[1], /Unprotect\(/);
    assert.ok(!/ReadToEnd|Add-Type|Write\(/.test(m[1]), 'stdin read, Add-Type and output are outside the try');
    assert.ok(script.indexOf('ReadToEnd') < script.indexOf('try {'));
    assert.ok(!/exit 3/.test(POWERSHELL_SCRIPTS.protect), 'encrypt never reports "unreadable"');
  });

  it('a failing encrypt step is always SECURE_STORE_FAILED', async () => {
    for (const code of [1, 3, -1]) {
      const configDir = freshDir();
      const f = makeFake('windows', configDir);
      f.failWith = () => ({ code, stdout: '', stderr: 'nope' });
      await assert.rejects(() => writeSecureCredentials(CREDS, { configDir, deps: f.deps() }), { code: 'SECURE_STORE_FAILED' });
    }
  });

  it('the read script is the module constant, byte for byte, whatever the blob is', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    await readSecureCredentials({ configDir, deps: f.deps() });
    await writeSecureCredentials({ cookie: 'a-different-secret-value' }, { configDir, deps: f.deps() });
    await readSecureCredentials({ configDir, deps: f.deps() });
    const reads = f.calls.filter((c) => /Unprotect/.test(c.args[6]));
    const writes = f.calls.filter((c) => !/Unprotect/.test(c.args[6]));
    assert.equal(reads.length, 2);
    assert.equal(writes.length, 2);
    for (const c of reads) {
      assert.equal(c.args[6], POWERSHELL_SCRIPTS.unprotect);
      assert.deepEqual(c.args.slice(0, 6), ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-Command']);
    }
    for (const c of writes) assert.equal(c.args[6], POWERSHELL_SCRIPTS.protect);
  });
});

describe('secure-store: SystemRoot is trusted only when it is an absolute drive path', () => {
  for (const bad of [
    '\\\\evil\\share\\Windows',
    '//evil/share/Windows',
    'd:/WinNT',
    'Windows',
    '.\\Windows',
    'C:Windows',
    'C:\\Windows\\..\\Temp',
    'C:\\..\\Windows',
    '/etc',
    '',
    'C:\\Win\u0000dows',
  ]) {
    it(`falls back to C:\\Windows for ${JSON.stringify(bad)}`, async () => {
      const configDir = freshDir();
      const f = makeFake('windows', configDir);
      await writeSecureCredentials({ a: 'bbbbbbbb' }, { configDir, deps: f.deps({ env: { SystemRoot: bad } }) });
      assert.equal(f.calls[0].file, PS_EXE);
      const d = await describeSecureStore({ configDir, deps: f.deps({ env: { SYSTEMROOT: bad } }) });
      assert.equal(d.available, true);
    });
  }

  it('uses a normal absolute drive path, from any spelling of the variable', async () => {
    for (const [env, expected] of [
      [{ SystemRoot: 'E:\\Windows' }, 'E:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'],
      [{ SYSTEMROOT: 'd:\\WinNT' }, 'd:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'],
    ]) {
      const configDir = freshDir();
      const f = makeFake('windows', configDir);
      f.exists = (p) => p === expected;
      await writeSecureCredentials({ a: 'bbbbbbbb' }, { configDir, deps: f.deps({ env }) });
      assert.equal(f.calls[0].file, expected);
    }
  });
});

describe('secure-store: Windows file write', () => {
  it('stages through a temp name unique to the process and the call, then renames', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    const renames = [];
    const rename = (from, to) => { renames.push([from, to]); renameSync(from, to); };
    await writeSecureCredentials({ a: 'first-value' }, { configDir, deps: f.deps({ rename }) });
    await writeSecureCredentials({ a: 'second-value' }, { configDir, deps: f.deps({ rename }) });
    assert.equal(renames.length, 2);
    const target = path.join(configDir, 'credentials.secure');
    for (const [from, to] of renames) {
      assert.equal(to, target);
      assert.notEqual(from, `${target}.tmp`, 'not the fixed name the shared helper uses');
      assert.ok(from.includes(String(process.pid)), 'process-specific');
      assert.ok(from.endsWith('.tmp') && path.dirname(from) === configDir);
    }
    assert.notEqual(renames[0][0], renames[1][0], 'call-specific');
    assert.deepEqual(readdirSync(configDir), ['credentials.secure'], 'no temp file left');
  });

  it('a failed rename leaves no temp file and leaves the old file intact', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    await writeSecureCredentials({ cookie: 'old-secret-value' }, { configDir, deps: f.deps() });
    const before = readFileSync(path.join(configDir, 'credentials.secure'), 'utf8');
    const rename = () => { const e = new Error('EPERM: locked'); e.code = 'EPERM'; throw e; };
    await assert.rejects(
      () => writeSecureCredentials({ cookie: 'new-secret-value' }, { configDir, deps: f.deps({ rename }) }),
      { code: 'SECURE_STORE_FAILED' },
    );
    assert.deepEqual(readdirSync(configDir), ['credentials.secure']);
    assert.equal(readFileSync(path.join(configDir, 'credentials.secure'), 'utf8'), before);
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), { cookie: 'old-secret-value' });
  });
});

describe('secure-store: macOS never loses the previous value', () => {
  const OLD = { cookie: 'old-cookie-value-123456' };
  const NEW = { cookie: 'new-cookie-value-654321' };

  it('restores the previous value when the read-back does not match', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(OLD, { configDir, deps: f.deps() });
    const previous = f.value;
    f.calls.length = 0;
    f.sentB64s.length = 0;
    f.corruptNextAdd = true;
    const err = await writeSecureCredentials(NEW, { configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assert.match(err.message, /intact/);
    assert.equal(f.value, previous, 'the previous value is back, byte for byte');
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), OLD);
    assert.equal(f.sentB64s.length, 2, 'new value, then the restore');
    for (const c of f.calls) {
      for (const secret of [...f.sentB64s, previous, 'old-cookie-value-123456', 'new-cookie-value-654321']) {
        assert.ok(!callText(c).includes(secret), 'no secret in argv');
      }
    }
    assert.ok(!err.message.includes(f.sentB64s[0]) && !err.message.includes(previous));
  });

  it('deletes the item when there was no previous value', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    f.corruptNextAdd = true;
    const err = await writeSecureCredentials(NEW, { configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assert.match(err.message, /intact/);
    assert.equal(f.value, null, 'the half-written item is gone');
    assert.ok(f.calls.some((c) => c.args[0] === 'delete-generic-password'));
    assert.equal(await readSecureCredentials({ configDir, deps: f.deps() }), null);
    for (const c of f.calls) {
      for (const secret of [...f.sentB64s, 'new-cookie-value-654321']) assert.ok(!callText(c).includes(secret));
    }
  });

  it('refuses before changing anything when the existing value cannot be read', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(OLD, { configDir, deps: f.deps() });
    f.calls.length = 0;
    f.failWith = (spec) => (spec.args[0] === 'find-generic-password'
      ? { code: 36, stdout: '', stderr: 'security: User interaction is not allowed.' } : null);
    const err = await writeSecureCredentials(NEW, { configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assert.match(err.message, /User interaction is not allowed/);
    assert.ok(!f.calls.some((c) => c.args[0] === '-i'), 'the add was never sent');
  });

  it('a successful overwrite sends one add and keeps the new value', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(OLD, { configDir, deps: f.deps() });
    f.calls.length = 0;
    await writeSecureCredentials(NEW, { configDir, deps: f.deps() });
    assert.equal(f.calls.filter((c) => c.args[0] === '-i').length, 1);
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), NEW);
  });
});

describe('secure-store: Linux tells "nothing stored" from "the tool died"', () => {
  const NOISE = '(secret-tool:4242): GLib-GIO-WARNING **: 10:00:00.000: Failed to load\nGtk-Message: 10:00:00: Failed to load module\n(secret-tool:4242): Gtk-WARNING **: cannot open display\n';
  const lookupOnly = (result) => (spec) => (spec.args[0] === 'lookup' ? result : null);

  const DIED = [
    ['killed by a signal (exit -1)', { code: -1, stdout: '', stderr: '' }],
    ['exit 2 with no stderr', { code: 2, stdout: '', stderr: '' }],
    ['exit 137 with no stderr', { code: 137, stdout: '', stderr: '' }],
    ['exit 0 with empty stdout', { code: 0, stdout: '', stderr: '' }],
    ['exit 0 with a blank line', { code: 0, stdout: '\n', stderr: '' }],
    ['exit 1 with stdout', { code: 1, stdout: 'junk', stderr: '' }],
    ['exit 1 with a real error after warnings', { code: 1, stdout: '', stderr: `${NOISE}secret-tool: boom\n` }],
  ];

  for (const [name, result] of DIED) {
    it(`read: ${name} is SECURE_STORE_FAILED, never null`, async () => {
      const configDir = freshDir();
      const f = makeFake('linux', configDir);
      f.failWith = lookupOnly(result);
      const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
      assert.ok(err instanceof Error, 'rejects');
      assert.equal(err.code, 'SECURE_STORE_FAILED');
    });

    it(`delete: ${name} is SECURE_STORE_FAILED, never false, and clear is not run`, async () => {
      const configDir = freshDir();
      const f = makeFake('linux', configDir);
      f.failWith = lookupOnly(result);
      const err = await deleteSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
      assert.ok(err instanceof Error, 'rejects');
      assert.equal(err.code, 'SECURE_STORE_FAILED');
      assert.ok(!f.calls.some((c) => c.args[0] === 'clear'));
    });
  }

  it('exit 1 with empty stderr and empty stdout is the one "not found"', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    f.failWith = lookupOnly({ code: 1, stdout: '', stderr: '' });
    assert.equal(await readSecureCredentials({ configDir, deps: f.deps() }), null);
    assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps() }), false);
  });

  it('GLib/Gtk warning lines do not turn a normal not-found into a failure (read, delete, probe)', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    f.failWith = lookupOnly({ code: 1, stdout: '', stderr: NOISE });
    assert.equal(await readSecureCredentials({ configDir, deps: f.deps() }), null);
    assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps() }), false);
    assert.deepEqual(await describeSecureStore({ configDir, deps: f.deps() }), { backend: 'secret-service', available: true, reason: null });
  });

  it('delete still revokes when every secret-tool call is noisy', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    const inner = f.run;
    f.run = async (spec) => { const r = await inner(spec); return { ...r, stderr: NOISE + r.stderr }; };
    assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps() }), true);
    assert.ok(f.calls.some((c) => c.args[0] === 'clear'));
    assert.equal(f.value, null);
  });

  it('reads a stored value through warning noise', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    const inner = f.run;
    f.run = async (spec) => { const r = await inner(spec); return { ...r, stderr: NOISE }; };
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), CREDS);
  });

  it('a probe that dies is unavailable, not available', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    f.failWith = lookupOnly({ code: -1, stdout: '', stderr: '' });
    const d = await describeSecureStore({ configDir, deps: f.deps() });
    assert.equal(d.available, false);
    assert.ok(d.reason && d.reason.length > 0);
  });

  it('warning lines are ignored in a real failure too: the reason is the first real line', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    f.failWith = (spec) => (spec.args[0] === 'store'
      ? { code: 1, stdout: '', stderr: `${NOISE}secret-tool: Cannot create an item in a locked collection\n` } : null);
    const err = await writeSecureCredentials(CREDS, { configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assert.match(err.message, /locked collection/);
  });
});

describe('secure-store: from a detached process with no console (how the daemon runs)', () => {
  const CHILD = [
    "import { writeFileSync, renameSync } from 'node:fs';",
    'const [, , moduleUrl, resultFile, home] = process.argv;',
    'const result = {};',
    'try {',
    '  const m = await import(moduleUrl);',
    "  const cookie = 'fake-cookie-' + String.fromCharCode(241) + '-' + 'x'.repeat(3000);",
    '  result.backend = (await m.writeSecureCredentials({ cookie }, { configDir: home })).backend;',
    '  const back = await m.readSecureCredentials({ configDir: home });',
    '  result.roundTrip = !!back && back.cookie === cookie;',
    '  result.deleted = await m.deleteSecureCredentials({ configDir: home });',
    '  result.afterDelete = await m.readSecureCredentials({ configDir: home });',
    '  result.ok = result.roundTrip === true && result.deleted === true && result.afterDelete === null;',
    '} catch (e) {',
    '  result.ok = false; result.code = e.code; result.message = String(e.message).slice(0, 300);',
    '}',
    "writeFileSync(resultFile + '.tmp', JSON.stringify(result));",
    "renameSync(resultFile + '.tmp', resultFile);",
  ].join('\n');

  it('write -> read (3 KB) -> delete works through the real backend with no console attached', async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), 'secure-store-detached-'));
    const home = path.join(workDir, 'home');
    const resultFile = path.join(workDir, 'result.json');
    const childFile = path.join(workDir, 'child.mjs');
    let child;
    try {
      assert.notEqual(secureStoreKey(home), 'default');
      const d = await describeSecureStore({ configDir: home });
      if (!d.available) {
        assert.notEqual(process.platform, 'win32', 'DPAPI must be available on Windows');
        t.diagnostic(`detached run SKIPPED: no usable backend here (${d.reason})`);
        return;
      }
      writeFileSync(childFile, CHILD);
      const moduleUrl = new URL('../src/secure-store.js', import.meta.url).href;
      child = spawn(process.execPath, [childFile, moduleUrl, resultFile, home], {
        detached: true, windowsHide: true, stdio: 'ignore',
      });
      const started = Date.now();
      while (!existsSync(resultFile) && Date.now() - started < 90_000) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(existsSync(resultFile), 'the detached child wrote a result');
      const result = JSON.parse(readFileSync(resultFile, 'utf8'));
      t.diagnostic(`detached, no console, stdio ignored (${d.backend}): ${JSON.stringify(result)} in ${Date.now() - started} ms`);
      if (process.platform === 'win32') {
        assert.equal(result.ok, true, `detached DPAPI round trip must succeed: ${JSON.stringify(result)}`);
      } else if (!result.ok) {
        assert.ok(['SECURE_STORE_FAILED', 'SECURE_STORE_UNAVAILABLE'].includes(result.code), JSON.stringify(result));
        assert.ok(result.message && result.message.length > 0);
      } else {
        assert.equal(result.ok, true);
      }
    } finally {
      if (child && child.pid) { try { process.kill(child.pid); } catch { /* already gone */ } }
      let leftover;
      try { await deleteSecureCredentials({ configDir: home }); } catch (e) { leftover = e; }
      rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (leftover) t.diagnostic(`CLEANUP FAILED, an item may remain for account ${secureStoreKey(home)}: ${leftover.code}`);
    }
  });
});

describe('secure-store: macOS stores a long value as chunked items', () => {
  const key = (dir) => secureStoreKey(dir);
  const longCookie = (n) => Array.from({ length: n }, (_, i) => 'abcdefghijklmnopqrstuvwxyz0123456789%=;-_.'[(i * 11) % 42]).join('');
  const BIG = { cookie: longCookie(6000) };
  const LINE_BOUND = 700; // 512 chars of base64 plus the fixed command and account

  it('writes a 6 KB value as several short lines in ONE security -i session, pieces first, head last', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(BIG, { configDir, deps: f.deps() });
    const sessions = f.calls.filter((c) => c.args[0] === '-i');
    assert.equal(sessions.length, 1, 'one session for the whole write');
    const lines = sessions[0].input.split('\n');
    assert.equal(lines.pop(), '', 'terminated by a newline');
    assert.ok(lines.length >= 12, `${lines.length} lines`);
    for (const line of lines) {
      assert.ok(line.length <= LINE_BOUND, `line of ${line.length} chars`);
      assert.match(line, /^add-generic-password -a \S+ -s airtable-user-mcp -U -w [A-Za-z0-9+/=:]+[0-9a-f]*$/);
    }
    const account = key(configDir);
    lines.slice(0, -1).forEach((line, i) => assert.ok(line.startsWith(`add-generic-password -a ${account}.${i} `), line.slice(0, 80)));
    const head = lines[lines.length - 1];
    assert.ok(head.startsWith(`add-generic-password -a ${account} `));
    const m = /-w v3:(\d+):(\d+)$/.exec(head);
    assert.ok(m, 'head is v3:<count>:<total length>');
    assert.equal(Number(m[1]), lines.length - 1);
    assert.equal(Number(m[2]), f.payloadB64.length, 'the head carries the total length of the base64');
    // No hash of the payload is stored anywhere: nothing in the keychain, nothing on a command line.
    const HEX64 = /[0-9a-f]{64}/;
    for (const v of [...f.items.values(), ...f.allPieces]) assert.ok(!HEX64.test(v) || v.length > 100, 'no 64-hex digest stored');
    assert.ok(!f.items.get(account) || !HEX64.test(f.items.get(account)));
    assert.ok(!HEX64.test(head));
    for (const v of f.allPieces.slice(0, -1)) assert.ok(v.length <= 512);
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), BIG);
  });

  it('scans every call: no form of the long secret appears in file/argv', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(BIG, { configDir, deps: f.deps() });
    await readSecureCredentials({ configDir, deps: f.deps() });
    await deleteSecureCredentials({ configDir, deps: f.deps() });
    const forbidden = [BIG.cookie, f.payloadJson, f.payloadB64, f.payloadB64.replace(/=+$/, ''), b64(BIG.cookie), ...f.allPieces.filter((p) => p.length > 12)];
    assert.ok(forbidden.length > 20);
    for (const c of f.calls) {
      assert.deepEqual(c.keys, ['args', 'file', 'input', 'timeoutMs']);
      for (const secret of forbidden) assert.ok(!callText(c).includes(secret), `argv of ${c.args[0]}`);
    }
  });

  it('does not depend on a line limit: a tool that cuts every line at 1000 chars still round-trips 6 KB', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    f.maxLineChars = 1000;
    await writeSecureCredentials(BIG, { configDir, deps: f.deps() });
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), BIG);
    // The old single-line form would have been cut: prove the fake really truncates.
    const single = makeFake('mac', freshDir());
    single.maxLineChars = 1000;
    await single.run({ file: single.expectedFile, args: ['-i'], input: `add-generic-password -a x -s airtable-user-mcp -U -w ${'A'.repeat(4000)}\n`, timeoutMs: 1 });
    assert.ok([...single.items.values()][0].length < 1000);
  });

  it('a missing piece is SECURE_STORE_UNREADABLE and the message leaks nothing', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(BIG, { configDir, deps: f.deps() });
    f.items.delete(`${key(configDir)}.3`);
    const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_UNREADABLE');
    for (const p of f.allPieces) assert.ok(!err.message.includes(p));
    assert.ok(!err.message.includes(BIG.cookie.slice(0, 40)));
  });

  it('a total-length mismatch is SECURE_STORE_UNREADABLE', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(BIG, { configDir, deps: f.deps() });
    const acct = `${key(configDir)}.2`;
    const piece = f.items.get(acct);
    f.items.set(acct, piece.slice(0, piece.length - 4)); // a truncated piece: the joined length no longer matches
    const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_UNREADABLE');
    assert.ok(!err.message.includes(piece));
    // A piece that is too long is caught the same way.
    f.items.set(acct, piece + 'AAAA');
    const err2 = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err2.code, 'SECURE_STORE_UNREADABLE');
  });

  it('a damaged piece of the right length that no longer decodes to our JSON is SECURE_STORE_UNREADABLE', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials({ cookie: 'short-value-1234' }, { configDir, deps: f.deps() });
    f.items.set(`${key(configDir)}.0`, '!'.repeat(f.items.get(`${key(configDir)}.0`).length));
    const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_UNREADABLE');
  });

  const v2Items = (f, configDir, creds, hashField) => {
    const whole = b64(JSON.stringify({ v: 1, savedAt: new Date().toISOString(), credentials: creds }));
    const pieces = whole.match(/.{1,512}/g);
    pieces.forEach((v, i) => f.items.set(`${key(configDir)}.${i}`, v));
    f.value = `v2:${pieces.length}:${hashField}`;
    return pieces;
  };

  it('still reads a v2 head (count and sha256) written by the earlier build; the hash field is ignored', async () => {
    for (const hashField of [createHash('sha256').update('whatever').digest('hex'), '0'.repeat(64)]) {
      const configDir = freshDir();
      const f = makeFake('mac', configDir);
      const pieces = v2Items(f, configDir, BIG, hashField);
      assert.ok(pieces.length > 10);
      assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), BIG);
    }
  });

  it('a v2 head with a missing piece is SECURE_STORE_UNREADABLE', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    v2Items(f, configDir, BIG, '0'.repeat(64));
    f.items.delete(`${key(configDir)}.4`);
    await assert.rejects(() => readSecureCredentials({ configDir, deps: f.deps() }), { code: 'SECURE_STORE_UNREADABLE' });
  });

  it('a new write over a v2 value replaces it with v3 and leaves no stale piece', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    v2Items(f, configDir, BIG, '0'.repeat(64));
    await writeSecureCredentials({ cookie: 'small' }, { configDir, deps: f.deps() });
    assert.match(f.value, /^v3:1:\d+$/);
    assert.deepEqual([...f.items.keys()].sort(), [key(configDir), `${key(configDir)}.0`].sort());
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), { cookie: 'small' });
  });

  it('a failed write restores a previous v2 value byte for byte, and delete removes it', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    v2Items(f, configDir, { cookie: longCookie(3000) }, createHash('sha256').update('x').digest('hex'));
    const snapshot = new Map(f.items);
    f.corruptNextAdd = true;
    const err = await writeSecureCredentials(BIG, { configDir, deps: f.deps() }).catch((e) => e);
    assert.match(err.message, /previous value was restored/);
    assert.deepEqual(new Map([...f.items].sort()), new Map([...snapshot].sort()));
    assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps() }), true);
    assert.equal(f.items.size, 0);
  });

  it('a malformed or oversized head is SECURE_STORE_UNREADABLE', async () => {
    for (const head of [
      'v3:abc:5', 'v3:0:5', 'v3:999999:5', 'v3:1:abc', 'v3:1:', 'v3:1:5:extra', 'v3:1:1234567890123',
      'v2:abc:' + 'a'.repeat(64), 'v2:0:' + 'a'.repeat(64), 'v2:999999:' + 'a'.repeat(64), 'v2:1:short',
      'v4:1:5',
    ]) {
      const configDir = freshDir();
      const f = makeFake('mac', configDir);
      f.value = head;
      const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
      assert.equal(err.code, 'SECURE_STORE_UNREADABLE', head);
    }
  });

  it('reads a legacy single-item value written by the earlier format', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    f.value = b64(JSON.stringify({ v: 1, savedAt: new Date().toISOString(), credentials: CREDS }));
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), CREDS);
    // And a new write over it leaves only the new format behind.
    await writeSecureCredentials({ cookie: 'replacement-value' }, { configDir, deps: f.deps() });
    assert.match(f.value, /^v3:1:\d+$/);
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), { cookie: 'replacement-value' });
  });

  it('overwriting a long value with a short one leaves no stale piece', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(BIG, { configDir, deps: f.deps() });
    const before = f.items.size;
    assert.ok(before > 10);
    await writeSecureCredentials({ cookie: 'short' }, { configDir, deps: f.deps() });
    assert.deepEqual([...f.items.keys()].sort(), [key(configDir), `${key(configDir)}.0`].sort());
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), { cookie: 'short' });
  });

  it('delete removes the head and every piece, including an orphan next to the last one', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(BIG, { configDir, deps: f.deps() });
    const count = f.items.size - 1;
    f.items.set(`${key(configDir)}.${count}`, 'QUJD'); // an orphan the head does not know about
    assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps() }), true);
    assert.equal(f.items.size, 0);
    assert.equal(await readSecureCredentials({ configDir, deps: f.deps() }), null);
    assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps() }), false);
  });

  it('delete still removes the pieces when the head is already gone', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials(BIG, { configDir, deps: f.deps() });
    f.items.delete(key(configDir));
    assert.equal(await deleteSecureCredentials({ configDir, deps: f.deps() }), true);
    assert.equal(f.items.size, 0);
  });

  it('a failed read-back restores the previous head and pieces, byte for byte', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    const OLD = { cookie: longCookie(5000) };
    await writeSecureCredentials(OLD, { configDir, deps: f.deps() });
    const snapshot = new Map(f.items);
    f.calls.length = 0;
    f.corruptNextAdd = true;
    const err = await writeSecureCredentials({ cookie: longCookie(9000) }, { configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assert.match(err.message, /intact/);
    assert.match(err.message, /previous value was restored/);
    assert.deepEqual(new Map([...f.items].sort()), new Map([...snapshot].sort()), 'items identical to before');
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), OLD);
    for (const c of f.calls) for (const p of f.allPieces.filter((v) => v.length > 12)) assert.ok(!callText(c).includes(p));
    for (const p of f.allPieces.filter((v) => v.length > 12)) assert.ok(!err.message.includes(p));
  });

  it('a failed read-back with nothing before removes the head and every new piece', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    f.corruptNextAdd = true;
    const err = await writeSecureCredentials(BIG, { configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assert.match(err.message, /removed/);
    assert.equal(f.items.size, 0);
  });

  it('a restore that cannot be done says so', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials({ cookie: longCookie(2000) }, { configDir, deps: f.deps() });
    f.corruptNextAdd = true;
    const inner = f.run;
    let sessions = 0;
    f.run = async (spec) => (spec.args[0] === '-i' && ++sessions === 2 ? { code: 1, stdout: '', stderr: 'security: refused' } : inner(spec));
    const err = await writeSecureCredentials({ cookie: longCookie(2500) }, { configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assert.match(err.message, /could NOT be restored/);
  });

  it('a short value is stored as one piece plus the head', async () => {
    const configDir = freshDir();
    const f = makeFake('mac', configDir);
    await writeSecureCredentials({ a: 'bbbbbbbb' }, { configDir, deps: f.deps() });
    assert.deepEqual([...f.items.keys()].sort(), [key(configDir), `${key(configDir)}.0`].sort());
    assert.match(f.value, /^v3:1:\d+$/);
  });
});

describe('secure-store: Windows temp files from a crashed writer are swept', () => {
  const NAME = 'credentials.secure';
  const old = (file, ageMs) => { const t = new Date(Date.now() - ageMs); utimesSync(file, t, t); };

  async function seeded() {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    const stale = path.join(configDir, `${NAME}.4242.deadbeef0001.tmp`);
    const stale2 = path.join(configDir, `${NAME}.99.abcdef000002.tmp`);
    const fresh = path.join(configDir, `${NAME}.4242.deadbeef0003.tmp`);
    const other = path.join(configDir, 'unrelated.tmp');
    const lookalike = path.join(configDir, `${NAME}.bak`);
    for (const p of [stale, stale2, fresh, other, lookalike]) writeFileSync(p, 'CIPHERTEXT');
    old(stale, 120_000);
    old(stale2, 3_600_000);
    old(other, 3_600_000);
    old(lookalike, 3_600_000);
    return { configDir, f, stale, stale2, fresh, other, lookalike };
  }

  it('a write removes temp files older than 60 s and leaves everything else alone', async () => {
    const s = await seeded();
    await writeSecureCredentials({ a: 'bbbbbbbb' }, { configDir: s.configDir, deps: s.f.deps() });
    assert.ok(!existsSync(s.stale) && !existsSync(s.stale2), 'stale temp files removed');
    assert.ok(existsSync(s.fresh), 'a recent temp file may belong to a live writer');
    assert.ok(existsSync(s.other) && existsSync(s.lookalike), 'only credentials.secure.*.tmp is touched');
    assert.ok(existsSync(path.join(s.configDir, NAME)));
  });

  it('a delete removes them too, and the dead fixed name is not special any more', async () => {
    const s = await seeded();
    const fixed = path.join(s.configDir, `${NAME}.tmp`);
    writeFileSync(fixed, 'CIPHERTEXT');
    old(fixed, 5_000); // young: the old code deleted this name unconditionally, the new code does not know it
    await deleteSecureCredentials({ configDir: s.configDir, deps: s.f.deps() });
    assert.ok(!existsSync(s.stale) && !existsSync(s.stale2));
    assert.ok(existsSync(s.fresh) && existsSync(s.other));
    assert.ok(existsSync(fixed), 'credentials.secure.tmp has no special handling');
  });

  it('never removes the temp file this process is writing, however old its mtime looks', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    let inFlight;
    let survived;
    const rename = (from, to) => {
      inFlight = from;
      old(from, 3_600_000);
      void deleteSecureCredentials({ configDir, deps: f.deps() }); // sweeps synchronously, in this very call
      survived = existsSync(from);
      renameSync(from, to);
    };
    await writeSecureCredentials({ a: 'bbbbbbbb' }, { configDir, deps: f.deps({ rename }) });
    assert.ok(inFlight);
    assert.equal(survived, true, 'the in-flight temp file survived a concurrent sweep');
  });

  it('sweeping is best effort: an unreadable directory never fails the write', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    // A directory that looks like a stale temp file cannot be unlinked as a file: still no failure.
    const dirLike = path.join(configDir, `${NAME}.7.0000000000aa.tmp`);
    mkdirSync(dirLike);
    old(dirLike, 3_600_000);
    await writeSecureCredentials({ a: 'bbbbbbbb' }, { configDir, deps: f.deps() });
    assert.deepEqual(await readSecureCredentials({ configDir, deps: f.deps() }), { a: 'bbbbbbbb' });
  });
});

describe('secure-store: no pattern backtracks on adversarial text (code scanning)', () => {
  const N = 200_000;
  const LIMIT_MS = 1000;
  async function within(label, fn) {
    const t0 = process.hrtime.bigint();
    const result = await fn();
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < LIMIT_MS, `${label} took ${ms.toFixed(0)} ms`);
    return result;
  }

  const ADVERSARIAL = {
    equalsThenX: '='.repeat(N) + 'x',
    xThenEquals: 'x' + '='.repeat(N),
    base64Class: 'A'.repeat(N - 1) + ' ',
    almostBase64: ('A'.repeat(39) + ' ').repeat(N / 40),
    spaces: ' '.repeat(N) + 'x',
    dbus: 'd-'.repeat(N / 2),
    noSuch: 'no such '.repeat(N / 8),
    warnings: '(secret-tool:'.repeat(N / 13),
    longWarningLine: `(secret-tool:1): GLib-WARNING **: ${'w'.repeat(N)}`,
    digits: '1'.repeat(N),
  };

  it('a caller value that is a long run of "=" is stored, serialised and redacted in linear time', async () => {
    for (const kind of ['windows', 'mac', 'linux']) {
      for (const value of [ADVERSARIAL.equalsThenX, ADVERSARIAL.xThenEquals, ADVERSARIAL.base64Class]) {
        const configDir = freshDir();
        const f = makeFake(kind, configDir);
        await within(`write ${kind}`, () => writeSecureCredentials({ cookie: value }, { configDir, deps: f.deps() }));
        const back = await within(`read ${kind}`, () => readSecureCredentials({ configDir, deps: f.deps() }));
        assert.equal(back.cookie, value);
        await within(`delete ${kind}`, () => deleteSecureCredentials({ configDir, deps: f.deps() }));
      }
    }
  });

  for (const kind of ['windows', 'mac', 'linux']) {
    it(`${kind}: huge tool stderr is cut before any pattern runs and redacts in linear time`, async () => {
      for (const [name, stderr] of Object.entries(ADVERSARIAL)) {
        const configDir = freshDir();
        const f = makeFake(kind, configDir);
        f.failWith = (spec) => (spec.input || kind === 'linux' ? { code: 1, stdout: '', stderr: `${stderr}\nsecond line` } : null);
        const err = await within(`${kind} write with stderr ${name}`, () =>
          writeSecureCredentials({ cookie: 'a-fake-cookie-value' }, { configDir, deps: f.deps() }).catch((e) => e));
        assert.ok(err instanceof Error, name);
        assert.ok(['SECURE_STORE_FAILED', 'SECURE_STORE_UNAVAILABLE'].includes(err.code), `${name}: ${err.code}`);
        assert.ok(err.message.length < 500, `${name}: message ${err.message.length} chars`);
      }
    });
  }

  it('linux: warning and "no secret service" patterns on huge stderr, for read, delete and the probe', async () => {
    for (const [name, stderr] of Object.entries(ADVERSARIAL)) {
      const configDir = freshDir();
      const f = makeFake('linux', configDir);
      f.failWith = (spec) => (spec.args[0] === 'lookup' ? { code: 1, stdout: '', stderr } : null);
      await within(`read ${name}`, () => readSecureCredentials({ configDir, deps: f.deps() }).catch(() => null));
      await within(`delete ${name}`, () => deleteSecureCredentials({ configDir, deps: f.deps() }).catch(() => null));
      const d = await within(`describe ${name}`, () => describeSecureStore({ configDir, deps: f.deps() }));
      assert.equal(typeof d.available, 'boolean');
      assert.ok(d.reason === null || d.reason.length <= 200, `${name}: reason length`);
    }
  });

  it('warning noise past any size cap never turns a real error into "not found"', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    const noise = '(secret-tool:1): GLib-WARNING **: noise\n'.repeat(50_000);
    f.failWith = (spec) => (spec.args[0] === 'lookup' ? { code: 1, stdout: '', stderr: `${noise}secret-tool: a real error\n` } : null);
    const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assert.match(err.message, /a real error/);
  });

  it('stored values: base64, v2/v3 head and legacy patterns on adversarial or oversized stored text', async () => {
    for (const [name, value] of Object.entries(ADVERSARIAL)) {
      for (const kind of ['mac', 'linux']) {
        const configDir = freshDir();
        const f = makeFake(kind, configDir);
        f.value = value;
        const err = await within(`${kind} read of ${name}`, () => readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e));
        assert.ok(err === null || err instanceof Error || typeof err === 'object', name);
        if (err instanceof Error) assert.ok(['SECURE_STORE_UNREADABLE', 'SECURE_STORE_FAILED'].includes(err.code), `${name}: ${err.code}`);
      }
    }
    for (const head of ['v3:' + '1'.repeat(N) + ':5', 'v2:1:' + 'a'.repeat(N), 'v3:1:' + '9'.repeat(N), 'v2:' + ':'.repeat(N)]) {
      const configDir = freshDir();
      const f = makeFake('mac', configDir);
      f.value = head;
      const err = await within('mac head', () => readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e));
      assert.equal(err.code, 'SECURE_STORE_UNREADABLE');
      await within('mac delete', () => deleteSecureCredentials({ configDir, deps: f.deps() }));
    }
  });

  it('a stored value beyond any real size is refused as unreadable, not scanned', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    f.value = 'A'.repeat(5 * 1024 * 1024);
    const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_UNREADABLE');
  });

  it('windows: ciphertext and SystemRoot patterns on adversarial text', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    for (const root of [`C:\\${'.'.repeat(N)}`, `C:\\${'a\\'.repeat(N / 2)}..`, `C:\\${'\u0001'.repeat(N)}`]) {
      const g = makeFake('windows', configDir);
      await within('SystemRoot', () => writeSecureCredentials({ a: 'bbbbbbbb' }, { configDir, deps: g.deps({ env: { SystemRoot: root } }) }));
      assert.equal(g.calls[0].file, PS_EXE, 'an absurd SystemRoot falls back');
    }
    writeFileSync(path.join(configDir, 'credentials.secure'), ADVERSARIAL.equalsThenX);
    const err = await within('blob', () => readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e));
    assert.ok(err instanceof Error);
    f.failWith = () => ({ code: 0, stdout: ADVERSARIAL.equalsThenX, stderr: '' });
    const err2 = await within('ciphertext', () => writeSecureCredentials({ a: 'bbbbbbbb' }, { configDir, deps: f.deps() }).catch((e) => e));
    assert.equal(err2.code, 'SECURE_STORE_FAILED');
  });
});

describe('secure-store: redaction cannot be defeated by a cut (a secret straddling a boundary)', () => {
  const { makeContext, MAX_PATTERN_TEXT, MAX_REDACT_INPUT } = _internals;
  const FILL = 'filler text, nothing secret in here. ';
  const filler = (n) => FILL.repeat(Math.ceil(n / FILL.length)).slice(0, n);

  const JSON_FORM = JSON.stringify({ v: 1, savedAt: '2026-12-10T10:00:00.000Z', credentials: CREDS });
  const B64_FORM = b64(JSON_FORM);
  const BLOB_FORM = b64('FAKEDPAPI:' + B64_FORM); // what a DPAPI blob looks like to the module: opaque base64
  const SECRETS = { 'payload JSON': JSON_FORM, 'payload base64': B64_FORM, 'DPAPI blob': BLOB_FORM, 'a credential value': CREDS.note, 'the password': CREDS.password };

  function contextFor() {
    const ctx = makeContext();
    ctx.add(JSON_FORM, B64_FORM, B64_FORM.replace(/=+$/, ''), BLOB_FORM);
    ctx.addValues(CREDS);
    return ctx;
  }

  /** No 8-character substring of the secret may survive. (The failure message never prints the secret.) */
  function assertNoFragment(out, secret, label) {
    for (let i = 0; i + 8 <= secret.length; i++) {
      if (out.includes(secret.slice(i, i + 8))) assert.fail(`${label}: an 8-character fragment of the secret (offset ${i}) survived`);
    }
  }

  for (const [cutName, cut] of [['8 KB pattern cut', MAX_PATTERN_TEXT], ['2 MiB memory bound', MAX_REDACT_INPUT]]) {
    for (const [name, secret] of Object.entries(SECRETS)) {
      it(`${cutName}: ${name} that starts just before the cut leaves no 8-character fragment`, () => {
        const offsets = new Set([1, 10, 100, secret.length - 1].filter((o) => o >= 1 && o <= secret.length - 1));
        assert.ok(offsets.size >= 2);
        for (const offset of offsets) {
          const text = filler(cut - offset) + secret + filler(300);
          assert.ok(text.length > cut);
          const out = contextFor().redact(text);
          assertNoFragment(out, secret, `${name} at ${offset} chars before the cut`);
          assert.ok(out.length <= MAX_PATTERN_TEXT, 'the result is cut for the pattern rules');
        }
      });
    }
  }

  it('a secret that ends exactly at the 2 MiB bound, and one that lies entirely after it, are gone', () => {
    for (const secret of [JSON_FORM, B64_FORM, BLOB_FORM]) {
      const atBound = contextFor().redact(filler(MAX_REDACT_INPUT - secret.length) + secret + filler(50));
      assertNoFragment(atBound, secret, 'ends at the bound');
      const after = contextFor().redact(filler(MAX_REDACT_INPUT + 1000) + secret);
      assertNoFragment(after, secret, 'entirely after the bound');
      const afterPatternCut = contextFor().redact(filler(MAX_PATTERN_TEXT + 500) + secret);
      assertNoFragment(afterPatternCut, secret, 'entirely after the 8 KB cut');
      assert.ok(afterPatternCut.length <= MAX_PATTERN_TEXT);
    }
  });

  it('a secret that is whole and early is still replaced, longest first, and short fragments are not touched', () => {
    const ctx = makeContext();
    ctx.add('abcdefghijklmnop', 'ZYXWVUTS');
    assert.equal(ctx.redact('x abcdefghijklmnop y'), 'x [redacted] y');
    assert.equal(ctx.redact('x abcdefg'), 'x abcdefg', 'a 7-character prefix is not a secret fragment');
    assert.equal(ctx.redact('x ZYXWVUTS'), 'x [redacted]');
    assert.equal(ctx.redact('ends with a prefix abcdefghijk'), 'ends with a prefix [redacted]');
  });

  for (const kind of ['windows', 'mac', 'linux']) {
    it(`${kind}: through the real functions, a tool error that quotes the payload across the cut leaks nothing`, async () => {
      const configDir = freshDir();
      const f = makeFake(kind, configDir);
      f.failWith = (spec) => {
        if (!spec.input && kind !== 'linux') return null;
        // The quoted input starts just before the 8 KB cut; the error's first line is the long one.
        return { code: 1, stdout: '', stderr: `${filler(MAX_PATTERN_TEXT - 40)}${spec.input ?? ''}\nsecond line` };
      };
      const err = await writeSecureCredentials(CREDS, { configDir, deps: f.deps() }).catch((e) => e);
      assert.equal(err.code.startsWith('SECURE_STORE_'), true);
      assert.ok(err.message.length < 500);
      for (const secret of [f.payloadJson, f.payloadB64, CREDS.password, CREDS.note].filter(Boolean)) {
        assertNoFragment(err.message, secret, `${kind} write error`);
      }
    });
  }

  it('windows: a blob quoted across the cut by a failing read leaks nothing', async () => {
    const configDir = freshDir();
    const f = makeFake('windows', configDir);
    await writeSecureCredentials(CREDS, { configDir, deps: f.deps() });
    const blob = readFileSync(path.join(configDir, 'credentials.secure'), 'utf8').trim();
    f.failWith = (spec) => (/Unprotect/.test(spec.args[spec.args.length - 1])
      ? { code: 5, stdout: '', stderr: `${filler(MAX_PATTERN_TEXT - 30)}${blob}` } : null);
    const err = await readSecureCredentials({ configDir, deps: f.deps() }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_FAILED');
    assertNoFragment(err.message, blob, 'blob in a failing read');
  });

  it('linux: a multi-line secret value cut across lines by a flood of stderr leaves no fragment', async () => {
    const configDir = freshDir();
    const f = makeFake('linux', configDir);
    f.failWith = (spec) => (spec.args[0] === 'store'
      ? { code: 1, stdout: '', stderr: `${filler(MAX_PATTERN_TEXT - 20)}\n${CREDS.note}\n${filler(200)}` } : null);
    const err = await writeSecureCredentials(CREDS, { configDir, deps: f.deps() }).catch((e) => e);
    assertNoFragment(err.message, CREDS.note, 'multi-line value');
  });

  it('stays linear: a 200,000-character secret in a 3 MiB text of the same character', () => {
    const ctx = makeContext();
    const secret = 'a'.repeat(200_000);
    ctx.add(secret, 'ab'.repeat(50_000));
    const t0 = process.hrtime.bigint();
    const out = ctx.redact('a'.repeat(3 * 1024 * 1024));
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms`);
    assert.ok(out.length <= MAX_PATTERN_TEXT);
  });
});

describe('secure-store: the default runner (real child processes)', () => {
  const node = process.execPath;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  async function waitDead(pid, ms = 20_000) {
    const t0 = Date.now();
    while (alive(pid) && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50));
    return !alive(pid);
  }
  async function readPid(file) {
    const t0 = Date.now();
    while (!existsSync(file) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 25));
    return Number(readFileSync(file, 'utf8'));
  }

  it('passes arguments literally - no shell, no word splitting, no expansion', async () => {
    const weird = ['a b', '&echo pwned', '$HOME', '%PATH%', '"q"', 'x|y', '; rm -rf', '`id`'];
    const r = await runCommand({
      file: node,
      args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...weird],
      input: undefined,
      timeoutMs: 15000,
    });
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout), weird);
  });

  it('feeds input on stdin as UTF-8 and returns stdout, stderr and the exit code', async () => {
    const r = await runCommand({
      file: node,
      args: ['-e', 'let d="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>d+=c).on("end",()=>{process.stdout.write(d);process.stderr.write("err-line");process.exitCode=3;});'],
      input: 'héllo 日本 😀 "quoted"',
      timeoutMs: 15000,
    });
    assert.equal(r.stdout, 'héllo 日本 😀 "quoted"');
    assert.equal(r.stderr, 'err-line');
    assert.equal(r.code, 3);
  });

  it('does not reject for a non-zero exit', async () => {
    const r = await runCommand({ file: node, args: ['-e', 'process.exit(44)'], timeoutMs: 15000 });
    assert.equal(r.code, 44);
  });

  it('does not hang or crash when the child exits without reading stdin', async () => {
    const r = await runCommand({
      file: node, args: ['-e', 'process.exit(0)'], input: 'x'.repeat(5_000_000), timeoutMs: 15000,
    });
    assert.equal(r.code, 0);
  });

  it('rejects when the program cannot be started', async () => {
    const err = await runCommand({ file: path.join(root, 'no-such-program'), args: [], timeoutMs: 5000 }).catch((e) => e);
    assert.ok(err instanceof Error);
  });

  it('a timeoutMs that is not a finite positive number means the default, not "time out now"', async () => {
    for (const bad of [0, -5, NaN, Infinity, 'abc', null, undefined, {}]) {
      const r = await runCommand({ file: node, args: ['-e', 'process.stdout.write("ok")'], timeoutMs: bad });
      assert.equal(r.stdout, 'ok', `timeoutMs=${String(bad)}`);
    }
  });

  it('rejects with timedOut when the child outlives the timeout (this proves the rejection and its speed, not the kill)', async () => {
    const started = Date.now();
    const err = await runCommand({
      file: node, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 400,
    }).catch((e) => e);
    assert.ok(err instanceof Error);
    assert.equal(err.timedOut, true);
    assert.ok(Date.now() - started < 20_000, 'rejected long before the 60 s a hung child would take');
  });

  it('actually kills the child that outlives the timeout', async () => {
    const pidFile = path.join(freshDir(), 'pid');
    const err = await runCommand({
      file: node,
      args: ['-e', 'require("fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000)', pidFile],
      timeoutMs: 700,
    }).catch((e) => e);
    assert.equal(err.timedOut, true);
    const pid = await readPid(pidFile);
    assert.ok(pid > 0);
    assert.equal(await waitDead(pid), true, 'the child process is gone');
  });

  it('kills a child that ignores SIGTERM (SIGKILL after a short grace)', { skip: process.platform === 'win32' && 'Windows termination is already forceful' }, async () => {
    const pidFile = path.join(freshDir(), 'pid');
    const started = Date.now();
    const err = await runCommand({
      file: node,
      args: ['-e', 'process.on("SIGTERM",()=>{}); require("fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000)', pidFile],
      timeoutMs: 700,
    }).catch((e) => e);
    assert.equal(err.timedOut, true);
    assert.ok(Date.now() - started < 12_000, 'settled at the timeout, not when the child decided to die');
    const pid = await readPid(pidFile);
    assert.equal(await waitDead(pid), true, 'SIGKILL reached it');
  });

  // A grandchild that inherits the pipes and sleeps HOLD_MS keeps `close` from ever firing before then.
  // Settling more than 5 s early proves we did not wait for it, with a wide margin for a slow runner.
  const HOLD_MS = 20_000;
  const HOLDER = `require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},${HOLD_MS})"],{stdio:["ignore","inherit","inherit"],detached:true}).unref();`;

  it('settles at the timeout even when a grandchild keeps the pipes open and close never arrives', async () => {
    const started = Date.now();
    const err = await runCommand({
      file: node,
      args: ['-e', `${HOLDER} setInterval(()=>{},1000)`],
      timeoutMs: 1500,
    }).catch((e) => e);
    assert.equal(err.timedOut, true);
    assert.ok(Date.now() - started < HOLD_MS - 5000, `settled after ${Date.now() - started} ms, not after the grandchild's ${HOLD_MS} ms`);
  });

  it('resolves shortly after the program exits even when a grandchild keeps the pipes open', async () => {
    const started = Date.now();
    const r = await runCommand({
      file: node,
      args: ['-e', `${HOLDER} process.stdout.write("hi")`],
      timeoutMs: HOLD_MS * 2,
    });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, 'hi');
    assert.ok(Date.now() - started < HOLD_MS - 5000, `resolved after ${Date.now() - started} ms, not after the grandchild's ${HOLD_MS} ms`);
  });

  it('leaves nothing that keeps a process alive: a script that used runCommand exits on its own', async () => {
    // Counting timers in this process is flaky (the test runner has its own); what matters is that a
    // process which ran a normal exit, a non-zero exit and a timeout can leave without being killed.
    const dir = freshDir();
    const script = path.join(dir, 'exits.mjs');
    const moduleUrl = new URL('../src/secure-store.js', import.meta.url).href;
    writeFileSync(script, [
      `import { runCommand } from ${JSON.stringify(moduleUrl)};`,
      'const node = process.execPath;',
      "await runCommand({ file: node, args: ['-e', 'process.stdout.write(\"x\")'], input: 'abc', timeoutMs: 30000 });",
      "await runCommand({ file: node, args: ['-e', 'process.exit(3)'], timeoutMs: 30000 });",
      "await runCommand({ file: node, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 400 }).catch(() => {});",
      "console.log('done');",
    ].join('\n'));
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    const code = await new Promise((resolve) => {
      const killer = setTimeout(() => { child.kill(); resolve('still running after 30 s'); }, 30_000);
      child.on('exit', (c) => { clearTimeout(killer); resolve(c); });
    });
    assert.equal(code, 0, 'the process exited by itself');
    assert.match(out, /done/);
  });
});

describe('secure-store: the real backend of this machine', () => {
  const key = () => secureStoreKey(configDir);
  let configDir;
  before(() => { configDir = mkdtempSync(path.join(tmpdir(), 'secure-store-real-')); });
  after(async () => {
    // A failed delete must never be swallowed: it would leave a real item on a CI machine.
    let failure;
    try { await deleteSecureCredentials({ configDir }); } catch (e) { failure = e; }
    // An unavailable store (e.g. no secret-tool on Linux CI) cannot hold an item, so there is nothing to clean up.
    if (failure?.code === 'SECURE_STORE_UNAVAILABLE') failure = undefined;
    rmSync(configDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (failure) {
      throw new Error(`real-store cleanup FAILED: an item may be left behind for account ${key()} (${failure.code}: ${failure.message})`);
    }
  });

  const firstLine = (text) => String(text).split(/\r?\n/).find((l) => l.trim()) ?? '';
  const secretTool = () => ['/usr/bin/secret-tool', '/bin/secret-tool', '/usr/local/bin/secret-tool'].find(existsSync);
  /** Raw tool calls against the TEMP account only, to answer the open questions about the real tools. */
  const rawSpec = (verb) => {
    if (process.platform === 'darwin') {
      const base = ['-a', key(), '-s', 'airtable-user-mcp'];
      return { file: '/usr/bin/security', args: verb === 'find' ? ['find-generic-password', ...base, '-w'] : ['delete-generic-password', ...base] };
    }
    const tail = ['service', 'airtable-user-mcp', 'account', key()];
    return { file: secretTool(), args: verb === 'find' ? ['lookup', ...tail] : ['clear', ...tail] };
  };
  async function rawFact(t, label, verb) {
    const spec = rawSpec(verb);
    if (!spec.file) return undefined;
    try {
      const r = await runCommand({ ...spec, timeoutMs: 15000 });
      t.diagnostic(`[verify] ${label}: exit=${r.code} stdoutBytes=${r.stdout.length} stderr1=${JSON.stringify(firstLine(r.stderr).slice(0, 120))}`);
      return r;
    } catch (e) {
      t.diagnostic(`[verify] ${label}: could not run (${String(e.message).slice(0, 120)})`);
      return undefined;
    }
  }

  it('never targets the real home or the account "default"', () => {
    assert.notEqual(key(), 'default');
    assert.match(key(), /^home-[0-9a-f]{16}$/);
    assert.ok(path.resolve(configDir).startsWith(path.resolve(tmpdir())));
  });

  it('describeSecureStore answers for this platform', async (t) => {
    const d = await describeSecureStore({ configDir });
    t.diagnostic(`platform=${process.platform} backend=${d.backend} available=${d.available} reason=${d.reason}`);
    assert.equal(typeof d.available, 'boolean');
    if (process.platform === 'win32') {
      assert.deepEqual(d, { backend: 'dpapi', available: true, reason: null });
    } else {
      assert.ok(!d.available || d.reason === null);
      if (!d.available) {
        assert.ok(d.reason && d.reason.length > 0);
        if (process.platform === 'linux') await rawFact(t, 'secret-tool lookup on a store that is unavailable', 'find');
      }
    }
  });

  it('write -> read -> overwrite -> read -> delete -> read(null), a 3 KB value included, no plaintext at rest', async (t) => {
    assert.notEqual(key(), 'default');
    const d = await describeSecureStore({ configDir });
    if (!d.available) {
      assert.notEqual(process.platform, 'win32', 'DPAPI must always be available on Windows');
      await assert.rejects(
        () => writeSecureCredentials(CREDS, { configDir }),
        (err) => err.code === 'SECURE_STORE_UNAVAILABLE' && err.message.length > 0,
      );
      t.diagnostic(`path: real store NOT exercised: unavailable (${d.reason})`);
      return;
    }

    if (process.platform !== 'win32') {
      await rawFact(t, 'lookup/find of an item that does not exist', 'find');
      await rawFact(t, 'clear/delete of an item that does not exist', 'delete');
    }

    const t0 = Date.now();
    let first;
    try {
      first = await writeSecureCredentials(CREDS, { configDir });
    } catch (err) {
      assert.notEqual(process.platform, 'win32', `DPAPI round trip must work on Windows: ${err.message}`);
      assert.ok(['SECURE_STORE_FAILED', 'SECURE_STORE_UNAVAILABLE'].includes(err.code), `clean error code, got ${err.code}`);
      assert.ok(typeof err.message === 'string' && err.message.length > 0);
      assert.ok(!err.message.includes(CREDS.password));
      t.diagnostic(`path: real store present but REFUSED access: ${err.code}: ${err.message}`);
      return;
    }
    const writeMs = Date.now() - t0;
    assert.equal(first.backend, d.backend);

    // Raw stored form holds no plaintext.
    if (process.platform === 'win32') {
      const raw = readFileSync(path.join(configDir, 'credentials.secure'), 'utf8');
      assert.ok(raw.length > 0);
      for (const secret of [CREDS.password, CREDS.email, CREDS.totpSecret, 'savedAt', b64(CREDS.password)]) {
        assert.ok(!raw.includes(secret), 'ciphertext only');
      }
    } else {
      const raw = await rawFact(t, 'raw stored value after our write', 'find');
      assert.ok(raw && raw.code === 0, 'the raw lookup finds what we stored');
      assert.ok(!raw.stdout.includes(CREDS.password), 'the stored text is encoded, not plain');
      assert.ok(!raw.stdout.includes(CREDS.email));
      t.diagnostic(`[verify] stored value is base64 text: ${/^[A-Za-z0-9+/]+={0,2}\r?\n?$/.test(raw.stdout)}; trailing newline in tool output: ${/\n$/.test(raw.stdout)}`);
    }

    const t1 = Date.now();
    assert.deepEqual(await readSecureCredentials({ configDir }), CREDS);
    const readMs = Date.now() - t1;

    // A byo session cookie is about 3 KB; on macOS it goes through ONE `security -i` input line.
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789%=;-_.';
    const cookie = Array.from({ length: 3072 }, (_, i) => alphabet[(i * 7) % alphabet.length]).join('');
    await writeSecureCredentials({ cookie }, { configDir });
    assert.deepEqual(await readSecureCredentials({ configDir }), { cookie }, 'a 3 KB value survives the real store');
    t.diagnostic('[verify] a 3 KB cookie survives write/read on the real store: yes (about 4.1 KB of base64; on macOS stored as 512-char pieces, one security -i session)');

    // How far does it go? Information only.
    for (const kb of [8, 32]) {
      const big = 'q'.repeat(kb * 1024);
      try {
        await writeSecureCredentials({ cookie: big }, { configDir });
        const back = await readSecureCredentials({ configDir });
        t.diagnostic(`[verify] ${kb} KB value: ${back && back.cookie === big ? 'survives' : 'READ BACK DIFFERENT'}`);
      } catch (err) {
        t.diagnostic(`[verify] ${kb} KB value: refused (${err.code}: ${String(err.message).slice(0, 120)})`);
        break;
      }
    }

    await writeSecureCredentials({ cookie: 'second-fake-cookie-é' }, { configDir });
    assert.deepEqual(await readSecureCredentials({ configDir }), { cookie: 'second-fake-cookie-é' });

    assert.equal(await deleteSecureCredentials({ configDir }), true);
    assert.equal(await readSecureCredentials({ configDir }), null);
    assert.equal(await deleteSecureCredentials({ configDir }), false);
    if (process.platform !== 'win32') {
      await rawFact(t, 'lookup/find after our delete', 'find');
      await rawFact(t, 'clear/delete after our delete', 'delete');
    }
    t.diagnostic(`path: real store EXERCISED (${d.backend}): first write ${writeMs} ms, read ${readMs} ms, whole test ${Date.now() - t0} ms`);
  });

  it('a damaged stored value is SECURE_STORE_UNREADABLE on the real backend', async (t) => {
    if (process.platform !== 'win32') {
      t.diagnostic('skipped: the damaged-file case is only reachable through the file on Windows');
      return;
    }
    writeFileSync(path.join(configDir, 'credentials.secure'), b64('this was never produced by DPAPI'));
    const err = await readSecureCredentials({ configDir }).catch((e) => e);
    assert.equal(err.code, 'SECURE_STORE_UNREADABLE');
    assert.ok(err.message.length > 0);
    // Not even valid base64: the decode inside the try fails, still "unreadable".
    writeFileSync(path.join(configDir, 'credentials.secure'), '%%% not base64 %%%');
    const err2 = await readSecureCredentials({ configDir }).catch((e) => e);
    assert.equal(err2.code, 'SECURE_STORE_UNREADABLE');
    assert.equal(await deleteSecureCredentials({ configDir }), true);
  });
});
