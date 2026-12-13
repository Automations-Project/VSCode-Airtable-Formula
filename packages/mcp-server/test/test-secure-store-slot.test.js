import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import {
  secureStoreKey,
  readSecureCredentials,
  writeSecureCredentials,
  deleteSecureCredentials,
} from '../src/secure-store.js';

/**
 * secure-store `slot`: a second, independent item (the saved login session) next to the
 * credentials. Every backend is faked: no OS tool runs, the real secret store is never touched.
 */

const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const WIN_ENV = { SystemRoot: 'C:\\Windows' };
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64').toString('utf8');

let root;
before(() => { root = mkdtempSync(path.join(tmpdir(), 'secure-store-slot-')); });
after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
let n = 0;
const freshDir = () => mkdtempSync(path.join(root, `h${n++}-`));

const CREDS = { email: 'creds-user@example.test', password: 'fake-password-1' };
const SESSION = { kind: 'session', email: 'sess-user@example.test', cookieHeader: 'brwConn=fake-cookie-value-xyz; other=1', csrfToken: 'fake-csrf-token-123', userId: 'usrFAKE' };

/** An account-aware fake of the three OS tools. */
function makeFake(kind) {
  const f = { kind, calls: [], items: new Map(), platform: { windows: 'win32', mac: 'darwin', linux: 'linux' }[kind] };
  f.exists = (p) => (kind === 'windows' ? p === PS_EXE : kind === 'mac' ? p === '/usr/bin/security' : p === '/usr/bin/secret-tool');
  f.run = async (spec) => {
    f.calls.push({ file: spec.file, args: [...spec.args], input: spec.input ?? null });
    if (kind === 'windows') {
      const script = spec.args[spec.args.length - 1];
      if (/Unprotect/.test(script)) return { code: 0, stdout: unb64(unb64(String(spec.input).trim())), stderr: '' };
      return { code: 0, stdout: b64(b64(spec.input)), stderr: '' };
    }
    if (kind === 'mac') {
      const NOT_FOUND = { code: 44, stdout: '', stderr: 'could not be found' };
      if (spec.args[0] === '-i') {
        for (const line of spec.input.split('\n').filter(Boolean)) {
          const m = /^add-generic-password -a (\S+) -s airtable-user-mcp -U -w (\S+)$/.exec(line);
          if (!m) return { code: 1, stdout: '', stderr: 'bad line' };
          f.items.set(m[1], m[2]);
        }
        return { code: 0, stdout: '', stderr: '' };
      }
      const account = spec.args[spec.args.indexOf('-a') + 1];
      if (spec.args[0] === 'find-generic-password') return f.items.has(account) ? { code: 0, stdout: f.items.get(account) + '\n', stderr: '' } : NOT_FOUND;
      if (spec.args[0] === 'delete-generic-password') {
        if (!f.items.has(account)) return NOT_FOUND;
        f.items.delete(account);
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    }
    const sub = spec.args[0];
    const account = spec.args[spec.args.indexOf('account') + 1];
    if (sub === 'store') { f.items.set(account, spec.input); return { code: 0, stdout: '', stderr: '' }; }
    if (sub === 'lookup') return f.items.has(account) ? { code: 0, stdout: f.items.get(account), stderr: '' } : { code: 1, stdout: '', stderr: '' };
    if (sub === 'clear') { f.items.delete(account); return { code: 0, stdout: '', stderr: '' }; }
    return { code: 2, stdout: '', stderr: 'unexpected' };
  };
  f.deps = () => ({ platform: f.platform, run: f.run, exists: f.exists, env: WIN_ENV });
  return f;
}

const KINDS = ['windows', 'mac', 'linux'];

describe('secure-store slot: the closed set', () => {
  for (const bad of ['other', '', 'Session', 'session ', null, 0, {}, 'credentials', '../x']) {
    it(`write, read and delete reject slot ${JSON.stringify(bad)} with a TypeError before anything runs`, async () => {
      const dir = freshDir();
      const f = makeFake('mac');
      await assert.rejects(writeSecureCredentials(SESSION, { configDir: dir, slot: bad, deps: f.deps() }), TypeError);
      await assert.rejects(readSecureCredentials({ configDir: dir, slot: bad, deps: f.deps() }), TypeError);
      await assert.rejects(deleteSecureCredentials({ configDir: dir, slot: bad, deps: f.deps() }), TypeError);
      assert.equal(f.calls.length, 0);
      assert.deepEqual(readdirSync(dir), []);
    });
  }

  it('an explicit slot: undefined is the same as no slot', async () => {
    const dir = freshDir();
    const f = makeFake('linux');
    await writeSecureCredentials(CREDS, { configDir: dir, slot: undefined, deps: f.deps() });
    assert.deepEqual([...f.items.keys()], [secureStoreKey(dir)]);
  });
});

describe('secure-store slot: where the session item lives', () => {
  it('windows: session.secure, never credentials.secure', async () => {
    const dir = freshDir();
    const f = makeFake('windows');
    await writeSecureCredentials(SESSION, { configDir: dir, slot: 'session', deps: f.deps() });
    assert.ok(existsSync(path.join(dir, 'session.secure')));
    assert.ok(!existsSync(path.join(dir, 'credentials.secure')));
    assert.deepEqual(await readSecureCredentials({ configDir: dir, slot: 'session', deps: f.deps() }), SESSION);
  });

  it('linux: account session-<key>', async () => {
    const dir = freshDir();
    const f = makeFake('linux');
    await writeSecureCredentials(SESSION, { configDir: dir, slot: 'session', deps: f.deps() });
    assert.deepEqual([...f.items.keys()], [`session-${secureStoreKey(dir)}`]);
    assert.match([...f.items.keys()][0], /^session-home-[0-9a-f]{16}$/);
    assert.deepEqual(await readSecureCredentials({ configDir: dir, slot: 'session', deps: f.deps() }), SESSION);
  });

  it('macOS: head session-<key> and pieces session-<key>.<i>', async () => {
    const dir = freshDir();
    const f = makeFake('mac');
    const big = { ...SESSION, cookieHeader: 'c=' + 'A'.repeat(3000) };
    await writeSecureCredentials(big, { configDir: dir, slot: 'session', deps: f.deps() });
    const key = `session-${secureStoreKey(dir)}`;
    const accounts = [...f.items.keys()];
    assert.ok(accounts.includes(key));
    assert.ok(accounts.includes(`${key}.0`) && accounts.includes(`${key}.1`));
    assert.ok(accounts.every((a) => a === key || a.startsWith(`${key}.`)), `only session accounts: ${accounts}`);
    assert.deepEqual(await readSecureCredentials({ configDir: dir, slot: 'session', deps: f.deps() }), big);
  });

  for (const kind of ['linux', 'mac']) {
    it(`${kind}: for the default home the session account is exactly session-default and the credentials account is default`, async () => {
      // The default home path is only NAMED here; with the fake tools nothing touches the real home or the real store.
      const defaultHome = path.join(homedir(), '.airtable-user-mcp');
      assert.equal(secureStoreKey(defaultHome), 'default');
      const f = makeFake(kind);
      await writeSecureCredentials(SESSION, { configDir: defaultHome, slot: 'session', deps: f.deps() });
      const heads = () => [...new Set([...f.items.keys()].map((a) => a.replace(/\.\d+$/, '')))].sort(); // macOS adds pieces <account>.<i>
      assert.deepEqual(heads(), ['session-default']);
      await writeSecureCredentials(CREDS, { configDir: defaultHome, deps: f.deps() });
      assert.deepEqual(heads(), ['default', 'session-default']);
      assert.deepEqual(await readSecureCredentials({ configDir: defaultHome, slot: 'session', deps: f.deps() }), SESSION);
    });
  }
});

describe('secure-store slot: the two items are independent', () => {
  for (const kind of KINDS) {
    it(`${kind}: write, read and delete of one never touches the other`, async () => {
      const dir = freshDir();
      const f = makeFake(kind);
      const d = f.deps();
      const big = { ...SESSION, cookieHeader: 'c=' + 'B'.repeat(1500) };
      await writeSecureCredentials(CREDS, { configDir: dir, deps: d });
      await writeSecureCredentials(big, { configDir: dir, slot: 'session', deps: d });
      assert.deepEqual(await readSecureCredentials({ configDir: dir, deps: d }), CREDS);
      assert.deepEqual(await readSecureCredentials({ configDir: dir, slot: 'session', deps: d }), big);

      // overwrite the credentials: the session stays
      const creds2 = { ...CREDS, password: 'fake-password-2' };
      await writeSecureCredentials(creds2, { configDir: dir, deps: d });
      assert.deepEqual(await readSecureCredentials({ configDir: dir, slot: 'session', deps: d }), big);

      // delete the session: the credentials stay
      assert.equal(await deleteSecureCredentials({ configDir: dir, slot: 'session', deps: d }), true);
      assert.equal(await readSecureCredentials({ configDir: dir, slot: 'session', deps: d }), null);
      assert.deepEqual(await readSecureCredentials({ configDir: dir, deps: d }), creds2);
      assert.equal(await deleteSecureCredentials({ configDir: dir, slot: 'session', deps: d }), false);

      // session again, then delete the credentials: the session stays
      await writeSecureCredentials(SESSION, { configDir: dir, slot: 'session', deps: d });
      assert.equal(await deleteSecureCredentials({ configDir: dir, deps: d }), true);
      assert.equal(await readSecureCredentials({ configDir: dir, deps: d }), null);
      assert.deepEqual(await readSecureCredentials({ configDir: dir, slot: 'session', deps: d }), SESSION);
    });
  }

  it('macOS: deleting the default item removes none of the session pieces and vice versa', async () => {
    const dir = freshDir();
    const f = makeFake('mac');
    const d = f.deps();
    const big = { ...SESSION, cookieHeader: 'c=' + 'C'.repeat(3000) };
    await writeSecureCredentials({ ...CREDS, password: 'P'.repeat(1500) }, { configDir: dir, deps: d });
    await writeSecureCredentials(big, { configDir: dir, slot: 'session', deps: d });
    const key = secureStoreKey(dir);
    await deleteSecureCredentials({ configDir: dir, deps: d });
    const left = [...f.items.keys()];
    assert.ok(left.length > 0 && left.every((a) => a.startsWith(`session-${key}`)), `left: ${left}`);
    await writeSecureCredentials(CREDS, { configDir: dir, deps: d });
    await deleteSecureCredentials({ configDir: dir, slot: 'session', deps: d });
    assert.ok([...f.items.keys()].every((a) => !a.startsWith('session-')));
    assert.deepEqual(await readSecureCredentials({ configDir: dir, deps: d }), CREDS);
  });
});

describe('secure-store slot: the stale-temp sweep stays inside its slot (windows)', () => {
  it('a session write sweeps only session.secure.*.tmp, a default write only credentials.secure.*.tmp', async () => {
    const dir = freshDir();
    const f = makeFake('windows');
    const old = new Date(Date.now() - 10 * 60_000);
    const mk = (name) => { const p = path.join(dir, name); writeFileSync(p, 'x'); utimesSync(p, old, old); return p; };
    const sessTmp = mk('session.secure.123.aabbcc.tmp');
    const credTmp = mk('credentials.secure.123.aabbcc.tmp');

    await writeSecureCredentials(SESSION, { configDir: dir, slot: 'session', deps: f.deps() });
    assert.ok(!existsSync(sessTmp), 'own stale temp swept');
    assert.ok(existsSync(credTmp), 'the other slot is left alone');

    const sessTmp2 = mk('session.secure.456.ddeeff.tmp');
    await writeSecureCredentials(CREDS, { configDir: dir, deps: f.deps() });
    assert.ok(!existsSync(credTmp));
    assert.ok(existsSync(sessTmp2));

    // delete sweeps the same way
    await deleteSecureCredentials({ configDir: dir, slot: 'session', deps: f.deps() });
    assert.ok(!existsSync(sessTmp2));
  });
});

describe('secure-store slot: secrets stay out of the argv and the errors', () => {
  for (const kind of KINDS) {
    it(`${kind}: no tool argument carries any part of the session`, async () => {
      const dir = freshDir();
      const f = makeFake(kind);
      await writeSecureCredentials(SESSION, { configDir: dir, slot: 'session', deps: f.deps() });
      await readSecureCredentials({ configDir: dir, slot: 'session', deps: f.deps() });
      for (const call of f.calls) {
        const argv = [call.file, ...call.args].join('\u0000');
        for (const secret of [SESSION.cookieHeader, SESSION.csrfToken, SESSION.email, b64(SESSION.cookieHeader)]) {
          assert.ok(!argv.includes(secret));
        }
      }
    });
  }

  it('an unreadable stored session names no secret', async () => {
    const dir = freshDir();
    const f = makeFake('linux');
    f.items.set(`session-${secureStoreKey(dir)}`, b64('not json at all'));
    await assert.rejects(readSecureCredentials({ configDir: dir, slot: 'session', deps: f.deps() }), (e) => e.code === 'SECURE_STORE_UNREADABLE');
  });
});
