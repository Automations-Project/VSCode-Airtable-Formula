import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scrubbedEnv } from './scrub-env.js';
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

  it('without an e-mail the account binding cannot be checked: null, and nothing is read or removed', async () => {
    await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION });
    calls = [];
    for (const missing of [undefined, null, '', '   ']) {
      assert.equal(await loadCachedSession({ configDir: dir, mode: 'secret-store', email: missing }), null);
    }
    noStoreCalls();
    assert.ok(exists(), 'the saved copy is untouched');
  });

  describe('the private file is read through a descriptor (injected fs and platform: runs everywhere)', () => {
    const fstatOf = (over) => () => ({ isFile: () => true, uid: 1000, mode: 0o100600, size: 100, ...over });
    /** deps with an injected fstat; `reads` records every read of file content. */
    function posix(over, extra = {}) {
      const reads = [];
      const deps = {
        platform: 'linux',
        getuid: () => 1000,
        fs: { fstatSync: fstatOf(over), readSync: (...a) => { reads.push(a); return fs.readSync(...a); }, ...extra },
      };
      return { reads, deps };
    }

    async function put() {
      failWrite = code('SECURE_STORE_UNAVAILABLE');
      await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
      failWrite = null;
      calls = []; lines = [];
    }

    it('a clean file passes', async () => {
      await put();
      const { deps, reads } = posix({});
      assert.ok(await load({ mode: 'file', deps }));
      assert.ok(reads.length > 0);
    });

    it('open is called with O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY, each left out where the platform has none', async () => {
      await put();
      const C = fs.constants;
      const opened = [];
      const deps = { fs: { openSync: (p, flags, mode) => { opened.push(flags); return fs.openSync(p, flags, mode); } } };
      assert.ok(await load({ mode: 'file', deps }));
      assert.equal(opened.length, 1);
      assert.equal(opened[0], (C.O_RDONLY | 0) | (C.O_NOFOLLOW | 0) | (C.O_NONBLOCK | 0) | (C.O_NOCTTY | 0));
      if (C.O_NOCTTY) assert.ok(opened[0] & C.O_NOCTTY);
      if (C.O_NOFOLLOW) assert.ok(opened[0] & C.O_NOFOLLOW);
      if (C.O_NONBLOCK) assert.ok(opened[0] & C.O_NONBLOCK);
    });

    it('a flag set with the constants missing still opens the file (the Windows case)', async () => {
      await put();
      assert.ok(await load({ mode: 'file', deps: { readFlags: 0 } }));
    });

    it('an open that fails with ELOOP (a symlink appeared after the lstat) is refused, and nothing is read', async () => {
      await put();
      const { deps, reads } = posix({}, { openSync: () => { throw Object.assign(new Error('too many links'), { code: 'ELOOP' }); } });
      assert.equal(await load({ mode: 'file', deps }), null);
      assert.equal(reads.length, 0);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /not a regular file/);
    });

    it('an open that fails for another reason: null, nothing changed', async () => {
      await put();
      const { deps } = posix({}, { openSync: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } });
      assert.equal(await load({ mode: 'file', deps }), null);
      assert.ok(exists());
    });

    const refusals = [
      ['not a regular file', { isFile: () => false }, /not a regular file/],
      ['another owner', { uid: 0 }, /another user/],
      ['group read', { mode: 0o100640 }, /readable by others/],
      ['group write', { mode: 0o100620 }, /readable by others/],
      ['other read', { mode: 0o100604 }, /readable by others/],
      ['other execute', { mode: 0o100601 }, /readable by others/],
      ['a size over the bound', { size: 256 * 1024 + 1 }, /too large/],
    ];
    for (const [label, over, word] of refusals) {
      it(`fstat says ${label}: refused BEFORE any read, and the copy is removed`, async () => {
        await put();
        const { deps, reads } = posix(over);
        assert.equal(await load({ mode: 'file', deps }), null);
        assert.equal(reads.length, 0, 'the content was never read');
        assert.ok(!exists());
        assert.equal(lines.length, 1);
        assert.match(lines[0], word);
      });
    }

    it('a file that grew past the bound after the fstat is caught while reading', async () => {
      await put();
      const big = Buffer.alloc(300 * 1024, 0x20);
      const { deps } = posix({}, { readSync: (fd, buf, off, len) => { big.copy(buf, off, 0, len); return len; } });
      assert.equal(await load({ mode: 'file', deps }), null);
      assert.ok(!exists());
    });

    it('on win32 the owner and mode checks are not applied', async () => {
      await put();
      const deps = { platform: 'win32', getuid: () => 1000, fs: { fstatSync: fstatOf({ uid: 0, mode: 0o100666 }) } };
      assert.ok(await load({ mode: 'file', deps }));
    });

    it('readSessionCacheInfo and deleteCachedSession use the same checks (info: present with no backend; delete: touches the store)', async () => {
      await put();
      const { deps, reads } = posix({ mode: 0o100644 });
      assert.deepEqual(readSessionCacheInfo({ configDir: dir, deps }), { present: true, backend: null, savedAt: null });
      assert.equal(reads.length, 0);
      const r = await deleteCachedSession({ configDir: dir, deps });
      assert.equal(r.removed, true);
      assert.ok(!exists());
      assert.equal(reads.length, 0);
      assert.deepEqual(calls.filter((c) => c[0] === 'delete'), [['delete', 'session']], 'a refused file may have an item behind it');
    });
  });

  describe('the POSIX checks against the real file system', () => {
    const posixOnly = process.platform === 'win32' ? 'skipped on Windows: it has no POSIX owner or mode bits and symlinks and FIFOs need privileges or do not exist; CI runs this on Linux and macOS' : false;
    const hasMkfifo = process.platform !== 'win32' && spawnSync('sh', ['-c', 'command -v mkfifo'], { stdio: 'ignore' }).status === 0;
    const noFifo = posixOnly || (hasMkfifo ? false : 'mkfifo is not available on this machine');
    const FILE_POINTER = (over = {}) => JSON.stringify({
      v: 1, backend: 'file', savedAt: '2026-12-13T10:00:00.000Z',
      session: { email: EMAIL.toLowerCase(), cookieHeader: COOKIE, csrfToken: CSRF, userId: USER, ...over },
    });

    it('a symlink to a valid 0600 session file is refused; only the link is removed, the target stays', { skip: posixOnly }, async () => {
      const target = path.join(dir, 'elsewhere.json');
      fs.writeFileSync(target, FILE_POINTER(), { mode: 0o600 });
      fs.symlinkSync(target, pointer());
      assert.equal(await load({ mode: 'file' }), null);
      assert.throws(() => fs.lstatSync(pointer()), { code: 'ENOENT' });
      assert.equal(fs.readFileSync(target, 'utf8'), FILE_POINTER(), 'the target of the link is untouched');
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

    it('a FIFO at the path is refused without blocking, and removed (run in a child with a hard timeout)', { skip: noFifo }, () => {
      execFileSync('mkfifo', [pointer()]);
      const modulePath = pathToFileURL(path.resolve(import.meta.dirname, '../src/session-cache.js')).href;
      // A child, because a regression here BLOCKS the thread forever: a timer in this process could not fire.
      const script = `
        import { loadCachedSession, readSessionCacheInfo, resetSessionCacheForTest } from ${JSON.stringify(modulePath)};
        resetSessionCacheForTest({ readSecure: async () => null, writeSecure: async () => ({}), deleteSecure: async () => false, stderr: () => {} });
        const dir = process.argv[1];
        const t0 = Date.now();
        const info = readSessionCacheInfo({ configDir: dir });
        const got = await loadCachedSession({ configDir: dir, mode: 'file', email: 'someone@example.test' });
        console.log(JSON.stringify({ info, got, ms: Date.now() - t0 }));
      `;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], {
        env: scrubbedEnv(), encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL',
      });
      assert.equal(r.error, undefined, `the child must finish (a hang is a regression): ${r.error?.message}`);
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout.trim().split('\n').pop());
      assert.deepEqual(out.info, { present: true, backend: null, savedAt: null });
      assert.equal(out.got, null);
      assert.ok(out.ms < 1000, `took ${out.ms} ms`);
      assert.throws(() => fs.lstatSync(pointer()), { code: 'ENOENT' }, 'the FIFO was removed');
    });
  });

  describe('temp files of an interrupted save (they can hold a session)', () => {
    const symlinkOk = process.platform === 'win32' ? 'symlinks need privileges on Windows; CI runs this on Linux and macOS' : false;
    const tmpName = (n) => path.join(dir, `${SESSION_CACHE_FILE}.${n}.abc123.tmp`);
    const age = (file, ms) => { const t = new Date(Date.now() - ms); fs.utimesSync(file, t, t); };
    const clock = { now: () => Date.now() };

    it('a save first removes those older than a minute, and leaves fresh ones and other files alone', async () => {
      fs.writeFileSync(tmpName(1), 'stale session');
      age(tmpName(1), 5 * 60_000);
      fs.writeFileSync(tmpName(2), 'fresh session');
      fs.writeFileSync(path.join(dir, 'other.tmp'), 'x');
      fs.writeFileSync(path.join(dir, `${SESSION_CACHE_FILE}.bak`), 'x');
      const r = await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION, deps: clock });
      assert.equal(r.saved, true);
      assert.ok(!fs.existsSync(tmpName(1)), 'the stale temp file is gone');
      assert.ok(fs.existsSync(tmpName(2)), 'a fresh one may belong to a save in progress');
      assert.ok(fs.existsSync(path.join(dir, 'other.tmp')));
      assert.ok(fs.existsSync(path.join(dir, `${SESSION_CACHE_FILE}.bak`)));
    });

    it('a delete removes ALL of them, fresh or stale, even with no pointer and no force (no store call)', async () => {
      fs.writeFileSync(tmpName(1), 'stale');
      age(tmpName(1), 5 * 60_000);
      fs.writeFileSync(tmpName(2), 'fresh');
      fs.writeFileSync(path.join(dir, 'other.tmp'), 'x');
      assert.deepEqual(await deleteCachedSession({ configDir: dir }), { removed: true });
      assert.ok(!fs.existsSync(tmpName(1)) && !fs.existsSync(tmpName(2)));
      assert.ok(fs.existsSync(path.join(dir, 'other.tmp')));
      noStoreCalls();
    });

    it('a link named like a temp file is unlinked itself and its target stays', { skip: symlinkOk }, async () => {
      const target = path.join(dir, 'precious.txt');
      fs.writeFileSync(target, 'keep me');
      fs.symlinkSync(target, tmpName(3));
      await deleteCachedSession({ configDir: dir });
      assert.throws(() => fs.lstatSync(tmpName(3)), { code: 'ENOENT' });
      assert.equal(fs.readFileSync(target, 'utf8'), 'keep me');

      fs.symlinkSync(target, tmpName(4));
      const old = new Date(Date.now() - 5 * 60_000);
      fs.lutimesSync(tmpName(4), old, old);
      await saveCachedSession({ configDir: dir, mode: 'secret-store', session: SESSION, deps: clock });
      assert.throws(() => fs.lstatSync(tmpName(4)), { code: 'ENOENT' });
      assert.equal(fs.readFileSync(target, 'utf8'), 'keep me');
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

describe('deleteCachedSession: the first failure wins', () => {
  const eacces = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
  async function putFile() {
    failWrite = code('SECURE_STORE_UNAVAILABLE');
    await saveCachedSession({ configDir: dir, mode: 'file', session: SESSION });
    failWrite = null;
  }

  it('a plaintext file that cannot be removed is FILE_WRITE_FAILED even when the store answers UNAVAILABLE (a machine with no secret store)', async () => {
    await putFile();
    failDelete = code('SECURE_STORE_UNAVAILABLE');
    const r = await deleteCachedSession({ configDir: dir, force: true, deps: { fs: { unlinkSync: eacces, rmSync: eacces } } });
    assert.equal(r.error, 'FILE_WRITE_FAILED');
    assert.ok(exists(), 'the file really is still there');
  });

  it('a store error comes second: with the file removed, the store code is the error', async () => {
    await putFile();
    failDelete = code('SECURE_STORE_FAILED');
    assert.deepEqual(await deleteCachedSession({ configDir: dir, force: true }), { removed: true, error: 'SECURE_STORE_FAILED' });
    assert.ok(!exists());
  });

  it('ENOENT while unlinking (another process removed it first) is not a failure', async () => {
    await putFile();
    const gone = () => { throw Object.assign(new Error('no such file'), { code: 'ENOENT' }); };
    const r = await deleteCachedSession({ configDir: dir, deps: { fs: { unlinkSync: gone, rmSync: gone } } });
    assert.equal(r.error, undefined);
  });
});

describe('nothing throws and nothing leaks', () => {
  const boom = () => { throw Object.assign(new Error(`failure naming ${COOKIE} and ${EMAIL}`), { code: 'EIO' }); };
  const failingFs = { lstatSync: boom, fstatSync: boom, readSync: boom, readdirSync: boom, openSync: boom, writeSync: boom, closeSync: boom, renameSync: boom, rmSync: boom, unlinkSync: boom, mkdirSync: boom };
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
