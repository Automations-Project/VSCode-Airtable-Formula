import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  sessionCacheMode,
  readSessionCacheInfo,
  loadCachedSession,
  saveCachedSession,
  deleteCachedSession,
  noteSessionNotSaved,
  resetSessionCacheForTest,
  SESSION_CACHE_FILE,
} from '../src/session-cache.js';

/**
 * session-cache: the opt-in saved login session. Every secure-store function is a fake and every
 * file lives in a throwaway directory: no OS tool runs, the real home is never touched.
 */

const EMAIL = 'Person.One@Example.TEST';
const COOKIE = 'brwConn=FAKE-COOKIE-VALUE-1234567890; AWSALB=FAKE-ALB-9876543210';
const CSRF = 'FAKE-CSRF-TOKEN-abcdef0123';
const USER = 'usrFAKEID0000001';
const SESSION = { email: EMAIL, cookieHeader: COOKIE, csrfToken: CSRF, userId: USER };
const SECRETS = [EMAIL, EMAIL.toLowerCase(), COOKIE, CSRF, 'FAKE-COOKIE-VALUE', 'FAKE-ALB'];

let dir;
let lines;
let store; // the fake secure store: slot 'session' item per configDir
let calls;
let failWrite;
let failRead;
let failDelete;
const errors = [];

function makeDeps(extra = {}) {
  return {
    writeSecure: async (value, opts) => {
      calls.push(['write', opts.slot]);
      if (failWrite) throw failWrite;
      store.set(opts.configDir, JSON.parse(JSON.stringify(value)));
      return { backend: 'fake' };
    },
    readSecure: async (opts) => {
      calls.push(['read', opts.slot]);
      if (failRead) throw failRead;
      return store.has(opts.configDir) ? JSON.parse(JSON.stringify(store.get(opts.configDir))) : null;
    },
    deleteSecure: async (opts) => {
      calls.push(['delete', opts.slot]);
      if (failDelete) throw failDelete;
      return store.delete(opts.configDir);
    },
    stderr: (l) => lines.push(l),
    now: () => Date.parse('2026-12-13T10:00:00.000Z'),
    ...extra,
  };
}
const code = (c) => Object.assign(new Error('fake store failure (no secret here)'), { code: c });
const pointer = () => path.join(dir, SESSION_CACHE_FILE);
const readJson = () => JSON.parse(fs.readFileSync(pointer(), 'utf8'));
const exists = () => fs.existsSync(pointer());
const noStoreCalls = () => assert.deepEqual(calls, []);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-cache-test-'));
  lines = []; calls = []; store = new Map(); failWrite = failRead = failDelete = null;
  resetSessionCacheForTest({ ...makeDeps() });
});
afterEach(() => {
  resetSessionCacheForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Everything a run produced must be free of the fake secrets. */
function assertNoSecrets(label, ...values) {
  const text = values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join('\n');
  for (const s of SECRETS) assert.ok(!text.includes(s), `${label}: leaked ${s.slice(0, 12)}...`);
}

describe('sessionCacheMode', () => {
  const table = [
    [undefined, 'off'], ['', 'off'], ['  ', 'off'], ['off', 'off'], ['OFF', 'off'], ['0', 'off'], ['false', 'off'], ['No', 'off'],
    ['secret-store', 'secret-store'], ['on', 'secret-store'], ['1', 'secret-store'], ['TRUE', 'secret-store'], [' yes ', 'secret-store'],
    ['file', 'file'], ['FILE', 'file'], [' File ', 'file'],
  ];
  for (const [value, mode] of table) {
    it(`${JSON.stringify(value)} -> ${mode}`, () => {
      const env = value === undefined ? {} : { AIRTABLE_SESSION_CACHE: value };
      assert.equal(sessionCacheMode(env), mode);
      assert.deepEqual(lines, []);
    });
  }

  it('an unknown value is off, with ONE stderr line per process that does not print the value', () => {
    assert.equal(sessionCacheMode({ AIRTABLE_SESSION_CACHE: 'sekret-maybe-42' }), 'off');
    assert.equal(sessionCacheMode({ AIRTABLE_SESSION_CACHE: 'other-thing' }), 'off');
    assert.equal(lines.length, 1);
    assert.equal(lines[0], '[airtable-mcp] AIRTABLE_SESSION_CACHE has an unknown value; the session cache stays off (known values: off, secret-store, file).');
    assert.ok(!lines[0].includes('sekret'));
  });

  it('reads process.env by default', () => {
    const saved = process.env.AIRTABLE_SESSION_CACHE;
    try {
      process.env.AIRTABLE_SESSION_CACHE = 'file';
      assert.equal(sessionCacheMode(), 'file');
    } finally {
      if (saved === undefined) delete process.env.AIRTABLE_SESSION_CACHE; else process.env.AIRTABLE_SESSION_CACHE = saved;
    }
  });
});

describe('readSessionCacheInfo', () => {
  it('no file: not present, no store call', () => {
    assert.deepEqual(readSessionCacheInfo({ configDir: dir }), { present: false, backend: null, savedAt: null });
    noStoreCalls();
  });

  it('a secret-store pointer', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    calls = [];
    assert.deepEqual(readSessionCacheInfo({ configDir: dir }), { present: true, backend: 'secret-store', savedAt: '2026-12-13T10:00:00.000Z' });
    noStoreCalls();
  });

  it('a file pointer: reports the backend and never the session', async () => {
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
    const info = readSessionCacheInfo({ configDir: dir });
    assert.deepEqual(info, { present: true, backend: 'file', savedAt: '2026-12-13T10:00:00.000Z' });
    assertNoSecrets('info', info);
  });

  it('malformed or unreadable: present with no backend', () => {
    fs.writeFileSync(pointer(), '{not json');
    assert.deepEqual(readSessionCacheInfo({ configDir: dir }), { present: true, backend: null, savedAt: null });
    fs.writeFileSync(pointer(), JSON.stringify({ v: 2, backend: 'file' }));
    assert.deepEqual(readSessionCacheInfo({ configDir: dir }), { present: true, backend: null, savedAt: null });
  });

  it('never throws, even with a failing fs', () => {
    const fsBad = { lstatSync: () => { throw Object.assign(new Error('boom'), { code: 'EIO' }); } };
    assert.deepEqual(readSessionCacheInfo({ configDir: dir, deps: { fs: fsBad } }), { present: true, backend: null, savedAt: null });
  });
});

describe('saveCachedSession', () => {
  it('mode off: nothing touched', async () => {
    assert.deepEqual(await saveCachedSession({ configDir: dir, mode: 'off', session: SESSION }), { saved: false, reason: 'OFF' });
    noStoreCalls();
    assert.ok(!exists());
  });

  it('secret-store backend: the item goes to slot session, the pointer carries no secret', async () => {
    const r = await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    assert.deepEqual(r, { saved: true, backend: 'secret-store' });
    assert.deepEqual(calls, [['write', 'session']]);
    const stored = store.get(dir);
    assert.equal(stored.kind, 'session');
    assert.equal(stored.email, EMAIL.toLowerCase());
    assert.equal(stored.cookieHeader, COOKIE);
    assert.deepEqual(readJson(), { v: 1, backend: 'secret-store', savedAt: '2026-12-13T10:00:00.000Z' });
    assertNoSecrets('pointer', fs.readFileSync(pointer(), 'utf8'));
  });

  it('UNAVAILABLE + mode file: the private file backend, mode 0600 where modes exist', async (t) => {
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    const r = await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
    assert.deepEqual(r, { saved: true, backend: 'file' });
    assert.deepEqual(readJson(), { v: 1, backend: 'file', savedAt: '2026-12-13T10:00:00.000Z', session: { email: EMAIL.toLowerCase(), cookieHeader: COOKIE, csrfToken: CSRF, userId: USER } });
    if (process.platform === 'win32') {
      t.diagnostic('POSIX mode bits are not tested on Windows (no mode bits there); CI on Linux and macOS runs this');
    } else {
      assert.equal(fs.statSync(pointer()).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(dir), [SESSION_CACHE_FILE], 'no temp file left behind');
  });

  it('UNAVAILABLE + mode secret-store: not saved, no file', async () => {
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    assert.deepEqual(await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION }), { saved: false, reason: 'SECURE_STORE_UNAVAILABLE' });
    assert.ok(!exists());
  });

  for (const c of ['SECURE_STORE_FAILED', 'SECURE_STORE_UNREADABLE']) {
    it(`${c}: never a file, even in mode file`, async () => {
      failWrite = code(c);
      assert.deepEqual(await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION }), { saved: false, reason: c });
      assert.ok(!exists());
    });
  }

  it('an unknown store error counts as SECURE_STORE_FAILED', async () => {
    failWrite = new Error('weird');
    assert.deepEqual(await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION }), { saved: false, reason: 'SECURE_STORE_FAILED' });
    assert.ok(!exists());
  });

  it('a secret-store save replaces a file-backend copy, so no plaintext session stays behind', async () => {
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
    assert.ok(fs.readFileSync(pointer(), 'utf8').includes(COOKIE));
    failWrite = null;
    await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
    assert.equal(readJson().backend, 'secret-store');
    assert.ok(!fs.readFileSync(pointer(), 'utf8').includes(COOKIE));
  });

  it('an invalid session is refused before anything runs', async () => {
    for (const bad of [null, {}, { ...SESSION, cookieHeader: '' }, { ...SESSION, cookieHeader: 'a=1\r\nX: y' }, { ...SESSION, email: '' },
      { ...SESSION, cookieHeader: 'a='.padEnd(70_000, 'x') }, { ...SESSION, csrfToken: 5 }]) {
      assert.deepEqual(await saveCachedSession({ configDir: dir, mode: 'file', session: bad }), { saved: false, reason: 'INVALID_SESSION' });
    }
    noStoreCalls();
  });

  it('a null csrf token and user id are fine', async () => {
    const r = await saveCachedSession({ configDir: dir, mode: 'secret-store', session: { ...SESSION, csrfToken: null, userId: null } });
    assert.equal(r.saved, true);
    assert.equal(store.get(dir).csrfToken, null);
  });

  it('a pointer that cannot be written: not saved, and the store item is not left behind', async () => {
    const fsBad = { openSync: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); } };
    const r = await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION, deps: { fs: fsBad } });
    assert.deepEqual(r, { saved: false, reason: 'FILE_WRITE_FAILED' });
    assert.ok(!store.has(dir));
  });

  it('a failed rename removes its temp file', async () => {
    const fsBad = { renameSync: () => { throw Object.assign(new Error('no'), { code: 'EPERM' }); } };
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    const r = await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION, deps: { fs: fsBad } });
    assert.deepEqual(r, { saved: false, reason: 'FILE_WRITE_FAILED' });
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('the temp file is created with flag wx and mode 0600', async () => {
    const opened = [];
    const realOpen = fs.openSync;
    const deps = { fs: { openSync: (p, flag, mode) => { opened.push([path.dirname(p) === dir, flag, mode, path.basename(p) !== SESSION_CACHE_FILE]); return realOpen(p, flag, mode); } } };
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION, deps });
    assert.deepEqual(opened, [[true, 'wx', 0o600, true]]);
  });
});

describe('loadCachedSession', () => {
  const load = (extra = {}) => loadCachedSession({ configDir: dir, mode: 'secret-store', email: EMAIL, ...extra });

  it('no pointer: null and NO OS tool', async () => {
    assert.equal(await load(), null);
    assert.equal(await load({ mode: 'file' }), null);
    noStoreCalls();
  });

  it('mode off: null, nothing read', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    calls = [];
    assert.equal(await loadCachedSession({ configDir: dir, mode: 'off', email: EMAIL }), null);
    noStoreCalls();
    assert.ok(exists());
  });

  it('secret-store round trip; the e-mail match ignores case and spaces', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    const got = await load({ email: '  person.one@example.test ' });
    assert.equal(got.backend, 'secret-store');
    assert.equal(got.savedAt, '2026-12-13T10:00:00.000Z');
    assert.deepEqual(got.session, { email: EMAIL.toLowerCase(), cookieHeader: COOKIE, csrfToken: CSRF, userId: USER });
    assert.deepEqual(calls.filter((c) => c[0] === 'read'), [['read', 'session']]);
  });

  it('file round trip in mode file', async () => {
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
    calls = [];
    const got = await load({ mode: 'file' });
    assert.equal(got.backend, 'file');
    assert.equal(got.session.cookieHeader, COOKIE);
    noStoreCalls(); // a file copy needs no store
  });

  it('a file backend while the switch is secret-store: deleted, not used', async () => {
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
    assert.equal(await load({ mode: 'secret-store' }), null);
    assert.ok(!exists());
    assert.equal(lines.length, 1);
  });

  it('another account: the saved copy is deleted (pointer and store item)', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    assert.equal(await load({ email: 'someone.else@example.test' }), null);
    assert.ok(!exists());
    assert.ok(!store.has(dir));
    assertNoSecrets('stderr', lines);
    assert.ok(!lines.join('').includes('someone.else'));
  });

  it('malformed pointers are deleted', async () => {
    for (const text of ['{not json', '[]', '"x"', JSON.stringify({ v: 2, backend: 'file' }), JSON.stringify({ v: 1, backend: 'cloud', savedAt: 'x' }),
      JSON.stringify({ v: 1, backend: 'file', savedAt: 'x', session: { email: EMAIL } }), JSON.stringify({ v: 1, backend: 'secret-store' })]) {
      fs.writeFileSync(pointer(), text, { mode: 0o600 });
      assert.equal(await load({ mode: 'file' }), null, text);
      assert.ok(!exists(), `deleted: ${text}`);
    }
  });

  it('an oversized pointer is malformed', async () => {
    fs.writeFileSync(pointer(), ' '.repeat(300_000), { mode: 0o600 });
    assert.equal(await load(), null);
    assert.ok(!exists());
  });

  it('a stored session that fails the shape rules deletes the saved copy', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    store.set(dir, { kind: 'session', email: EMAIL, cookieHeader: '' });
    assert.equal(await load(), null);
    assert.ok(!exists());
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    store.set(dir, { email: EMAIL.toLowerCase(), cookieHeader: COOKIE, csrfToken: null, userId: null }); // no kind
    assert.equal(await load(), null);
    assert.ok(!exists());
  });

  it('the store answering null removes the pointer', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    store.delete(dir);
    assert.equal(await load(), null);
    assert.ok(!exists());
  });

  it('SECURE_STORE_UNREADABLE deletes the saved copy', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    failRead = code('SECURE_STORE_UNREADABLE');
    assert.equal(await load(), null);
    assert.ok(!exists());
    assert.ok(!store.has(dir));
  });

  for (const c of ['SECURE_STORE_UNAVAILABLE', 'SECURE_STORE_FAILED']) {
    it(`${c} on read: null and EVERYTHING is kept`, async () => {
      await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
      failRead = code(c);
      assert.equal(await load(), null);
      assert.ok(exists());
      assert.ok(store.has(dir));
      assert.ok(calls.every((x) => x[0] !== 'delete'));
    });
  }

  it('without an e-mail the binding is not checked', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    assert.ok(await loadCachedSession({ configDir: dir, mode: 'secret-store' }));
  });

  describe('the POSIX checks (an injected lstat and platform, so they run everywhere)', () => {
    const statOf = (over) => ({ isFile: () => true, uid: 1000, mode: 0o100600, ...over });
    const fsWith = (over) => ({ lstatSync: () => statOf(over) });
    const posix = (over) => ({ platform: 'linux', getuid: () => 1000, fs: fsWith(over) });

    async function put() {
      failWrite = code('SECURE_STORE_UNAVAILABLE');
      await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
      failWrite = null;
      calls = []; lines = [];
    }

    it('a clean file passes', async () => {
      await put();
      assert.ok(await load({ mode: 'file', deps: posix({}) }));
    });

    it('not a regular file (a symlink): refused and removed', async () => {
      await put();
      assert.equal(await load({ mode: 'file', deps: posix({ isFile: () => false }) }), null);
      assert.ok(!exists());
      assert.equal(lines.length, 1);
    });

    it('another owner: refused and removed', async () => {
      await put();
      assert.equal(await load({ mode: 'file', deps: posix({ uid: 0 }) }), null);
      assert.ok(!exists());
    });

    for (const bits of [0o040, 0o004, 0o020, 0o001, 0o070]) {
      it(`mode bits ${bits.toString(8)} for group or others: refused and removed`, async () => {
        await put();
        assert.equal(await load({ mode: 'file', deps: posix({ mode: 0o100600 | bits }) }), null);
        assert.ok(!exists());
      });
    }

    it('on win32 the owner and mode checks are not applied', async () => {
      await put();
      assert.ok(await load({ mode: 'file', deps: { platform: 'win32', getuid: () => 1000, fs: fsWith({ uid: 0, mode: 0o100666 }) } }));
    });
  });

  describe('the POSIX checks against the real file system', () => {
    const posixOnly = process.platform === 'win32' ? 'skipped on Windows: it has no POSIX owner or mode bits and symlinks need privileges; CI runs this on Linux and macOS' : false;

    it('a symlink at the path is refused, removed, and its target is untouched', { skip: posixOnly }, async () => {
      const target = path.join(dir, 'elsewhere.json');
      fs.writeFileSync(target, JSON.stringify({ v: 1, backend: 'secret-store', savedAt: 'x' }), { mode: 0o600 });
      fs.symlinkSync(target, pointer());
      assert.equal(await load(), null);
      assert.ok(!fs.existsSync(pointer()) && !fs.lstatSync(dir).isSymbolicLink());
      assert.ok(fs.existsSync(target), 'the target of the link was not deleted');
    });

    it('a file readable by group or others is refused and removed', { skip: posixOnly }, async () => {
      fs.writeFileSync(pointer(), JSON.stringify({ v: 1, backend: 'secret-store', savedAt: 'x' }));
      fs.chmodSync(pointer(), 0o644);
      assert.equal(await load(), null);
      assert.ok(!exists());
    });

    it('a file this module saved passes its own check', { skip: posixOnly }, async () => {
      failWrite = code('SECURE_STORE_UNAVAILABLE');
      await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
      assert.ok(await load({ mode: 'file' }));
    });
  });
});

describe('deleteCachedSession', () => {
  it('no pointer and no force: NO OS tool, nothing removed', async () => {
    assert.deepEqual(await deleteCachedSession({ configDir: dir }), { removed: false });
    noStoreCalls();
  });

  it('force: the store delete is called even with no pointer', async () => {
    store.set(dir, { kind: 'session' });
    assert.deepEqual(await deleteCachedSession({ configDir: dir, force: true }), { removed: true });
    assert.deepEqual(calls, [['delete', 'session']]);
    assert.ok(!store.has(dir));
  });

  it('a secret-store pointer: both go', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    assert.deepEqual(await deleteCachedSession({ configDir: dir }), { removed: true });
    assert.ok(!exists() && !store.has(dir));
  });

  it('a file pointer without force: the store is not touched', async () => {
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
    failWrite = null; calls = [];
    assert.deepEqual(await deleteCachedSession({ configDir: dir }), { removed: true });
    assert.ok(!exists());
    noStoreCalls();
  });

  it('an unreadable pointer: the store is touched too', async () => {
    fs.writeFileSync(pointer(), '{garbage');
    store.set(dir, { kind: 'session' });
    assert.deepEqual(await deleteCachedSession({ configDir: dir }), { removed: true });
    assert.ok(!exists() && !store.has(dir));
  });

  it('a store failure is a code, not a throw, and the pointer is still removed', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    failDelete = code('SECURE_STORE_FAILED');
    assert.deepEqual(await deleteCachedSession({ configDir: dir }), { removed: true, error: 'SECURE_STORE_FAILED' });
    assert.ok(!exists());
  });

  it('a symlink at the path is unlinked itself, never followed', { skip: process.platform === 'win32' ? 'symlinks need privileges on Windows; CI runs this on Linux and macOS' : false }, async () => {
    const target = path.join(dir, 'target.txt');
    fs.writeFileSync(target, 'keep me');
    fs.symlinkSync(target, pointer());
    await deleteCachedSession({ configDir: dir });
    assert.ok(!fs.existsSync(pointer()));
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep me');
  });
});

describe('nothing throws and nothing leaks', () => {
  const boom = () => { throw Object.assign(new Error(`failure naming ${COOKIE} and ${EMAIL}`), { code: 'EIO' }); };
  const failingFs = { lstatSync: boom, readFileSync: boom, openSync: boom, writeSync: boom, closeSync: boom, renameSync: boom, rmSync: boom, unlinkSync: boom, mkdirSync: boom };
  const failingStore = {
    writeSecure: async () => { throw Object.assign(new Error(`store failed with ${CSRF}`), { code: 'SECURE_STORE_FAILED' }); },
    readSecure: async () => { throw Object.assign(new Error(`store failed with ${CSRF}`), { code: 'SECURE_STORE_FAILED' }); },
    deleteSecure: async () => { throw Object.assign(new Error(`store failed with ${CSRF}`), { code: 'SECURE_STORE_FAILED' }); },
    stderr: () => { throw new Error('stderr is closed'); },
  };

  it('every function survives a failing fs and a failing store', async () => {
    for (const deps of [{ fs: failingFs }, failingStore, { ...failingStore, fs: failingFs }]) {
      for (const mode of ['secret-store', 'file']) {
        const results = [];
        results.push(await saveCachedSession({ configDir: dir, mode, session: SESSION, deps }));
        results.push(await loadCachedSession({ configDir: dir, mode, email: EMAIL, deps }));
        results.push(await deleteCachedSession({ configDir: dir, force: true, deps }));
        results.push(readSessionCacheInfo({ configDir: dir, deps }));
        noteSessionNotSaved({ reason: 'SECURE_STORE_FAILED', mode, deps });
        assertNoSecrets('results', results);
      }
    }
  });

  it('a whole run (save, load, mismatch, delete, failures): no returned object, stderr line or error carries a secret', async () => {
    const seen = [];
    const keep = async (fn) => { try { seen.push(await fn()); } catch (e) { seen.push(String(e?.message), String(e?.stack)); } };
    await keep(() => saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION }));
    await keep(() => loadCachedSession({ configDir: dir, mode: 'secret-store', email: EMAIL }));
    await keep(() => loadCachedSession({ configDir: dir, mode: 'secret-store', email: 'other@example.test' }));
    await keep(() => saveCachedSession({ configDir: dir, mode: 'file', session: SESSION }));
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    await keep(() => saveCachedSession({ configDir: dir, mode: 'file', session: SESSION }));
    await keep(() => loadCachedSession({ configDir: dir, mode: 'secret-store', email: EMAIL }));
    await keep(() => saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION }));
    failWrite = null;
    failRead = Object.assign(new Error(`read failed ${COOKIE}`), { code: 'SECURE_STORE_FAILED' });
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    await keep(() => loadCachedSession({ configDir: dir, mode: 'secret-store', email: EMAIL }));
    failRead = null;
    await keep(() => deleteCachedSession({ configDir: dir, force: true }));
    await keep(() => readSessionCacheInfo({ configDir: dir }));
    noteSessionNotSaved({ reason: 'SECURE_STORE_UNAVAILABLE', mode: 'secret-store' });
    assert.ok(lines.length > 0, 'the run did write stderr lines');
    // A successful load returns the session itself: that is its job. Every other result must be free of it.
    assert.ok(seen.some((r) => r && r.session), 'the run included a successful load');
    assertNoSecrets('run', seen.filter((r) => !(r && r.session)), lines);
  });
});

describe('noteSessionNotSaved', () => {
  it('one line per process, the reason code, and the file hint only for an unavailable store under secret-store', () => {
    noteSessionNotSaved({ reason: 'SECURE_STORE_UNAVAILABLE', mode: 'secret-store' });
    noteSessionNotSaved({ reason: 'SECURE_STORE_FAILED', mode: 'secret-store' });
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('SECURE_STORE_UNAVAILABLE'));
    assert.ok(lines[0].includes('AIRTABLE_SESSION_CACHE=file'));
  });

  it('no hint when the switch already is file', () => {
    noteSessionNotSaved({ reason: 'SECURE_STORE_FAILED', mode: 'file' });
    assert.ok(!lines[0].includes('AIRTABLE_SESSION_CACHE=file'));
  });
});
