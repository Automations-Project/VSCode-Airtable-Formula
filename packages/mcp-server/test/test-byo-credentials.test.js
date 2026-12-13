import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadByoCredentials, scrapeCsrf, getCredentialsPath, resetPlaintextNoticeForTest } from '../src/byo-credentials.js';
import {
  setInjectedCredentials,
  clearInjectedCredentials,
  armPushGrace,
  setStoredCredentials,
  resetStoredCredentialsForTest,
} from '../src/daemon/cred-store.js';
import { keepEventLoopAlive } from './keep-alive.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

keepEventLoopAlive();

/**
 * BYO (bring-your-own) cookie credentials for AIRTABLE_AUTH_MODE=byo.
 * Pure/injectable: the csrf-scrape GET goes through an injected fetchImpl so
 * these tests never touch the network.
 */

// Save/restore the env keys these tests mutate.
const ENV_KEYS = ['AIRTABLE_COOKIE', 'AIRTABLE_CSRF', 'AIRTABLE_USER_MCP_HOME'];
function snapshotEnv() {
  const s = {};
  for (const k of ENV_KEYS) s[k] = process.env[k];
  return s;
}
function restoreEnv(s) {
  for (const k of ENV_KEYS) {
    if (s[k] === undefined) delete process.env[k];
    else process.env[k] = s[k];
  }
}

const HTML_WITH_CSRF = '<html><head><script>window.__INIT__={"csrfToken":"SCRAPED-CSRF-42","x":1}</script></head></html>';

describe('scrapeCsrf', () => {
  it('finds a csrfToken in a script/window JSON blob', () => {
    assert.equal(scrapeCsrf(HTML_WITH_CSRF), 'SCRAPED-CSRF-42');
  });
  it('finds a csrfToken in a meta tag (name-first)', () => {
    assert.equal(scrapeCsrf('<meta name="csrf-token" content="META-CSRF">'), 'META-CSRF');
  });
  it('finds a csrfToken in a meta tag (content-first)', () => {
    assert.equal(scrapeCsrf('<meta content="META-CSRF2" name="csrf-token">'), 'META-CSRF2');
  });
  it('returns null when nothing matches or input is empty', () => {
    assert.equal(scrapeCsrf('<html>nope</html>'), null);
    assert.equal(scrapeCsrf(''), null);
    assert.equal(scrapeCsrf(null), null);
  });
});

describe('loadByoCredentials', () => {
  let env, tmpHome;
  beforeEach(() => {
    env = snapshotEnv();
    for (const k of ENV_KEYS) delete process.env[k];
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'byo-'));
    process.env.AIRTABLE_USER_MCP_HOME = tmpHome;
    resetStoredCredentialsForTest({ read: async () => null }); // never the real secret store
  });
  afterEach(() => {
    resetStoredCredentialsForTest();
    restoreEnv(env);
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('env source: AIRTABLE_COOKIE + AIRTABLE_CSRF (no fetch, no scrape)', async () => {
    process.env.AIRTABLE_COOKIE = 'brw=1; __Host-airtable-session=abc';
    process.env.AIRTABLE_CSRF = 'ENV-CSRF';
    let fetched = false;
    const creds = await loadByoCredentials({ fetchImpl: async () => { fetched = true; return { text: async () => '' }; } });
    assert.equal(creds.cookieHeader, 'brw=1; __Host-airtable-session=abc');
    assert.equal(creds.csrfToken, 'ENV-CSRF');
    assert.equal(fetched, false);
  });

  it('env source without csrf: scrapes csrf from a GET of airtable.com carrying the cookie', async () => {
    process.env.AIRTABLE_COOKIE = 'brw=9';
    let seenReq;
    const creds = await loadByoCredentials({
      fetchImpl: async (url, opts) => { seenReq = { url, opts }; return { text: async () => HTML_WITH_CSRF }; },
    });
    assert.equal(creds.cookieHeader, 'brw=9');
    assert.equal(creds.csrfToken, 'SCRAPED-CSRF-42');
    assert.equal(seenReq.url, 'https://airtable.com/');
    assert.equal(seenReq.opts.headers.Cookie, 'brw=9');
    // PerimeterX 403s Node fetch's default User-Agent on HTML routes — browser headers are mandatory.
    assert.match(seenReq.opts.headers['User-Agent'], /^Mozilla\//);
    // No sessionUserId in this fixture, so identity stays unknown — and that is
    // fine: in byo it is advisory (issue #21), never a gate on the credentials.
    assert.equal(creds.userId, null);
  });

  it('picks the signed-in user id out of the SAME scraped HTML, for free', async () => {
    // The only place the id ever appears: the API's getUserProperties answers with
    // 8 feature-flag booleans and no identity at all (live probes, 2026-07).
    process.env.AIRTABLE_COOKIE = 'brw=9';
    const html = '<html><script>{"csrfToken":"C","sessionUserId":"usrBYO00000000000"}</script></html>';
    const creds = await loadByoCredentials({ fetchImpl: async () => ({ text: async () => html }) });
    assert.equal(creds.csrfToken, 'C');
    assert.equal(creds.userId, 'usrBYO00000000000');
  });

  it('a supplied csrf skips the fetch, so userId is simply unknown — never invented', async () => {
    process.env.AIRTABLE_COOKIE = 'brw=9';
    process.env.AIRTABLE_CSRF = 'ENV-CSRF';
    const creds = await loadByoCredentials({ fetchImpl: async () => { throw new Error('should not fetch'); } });
    assert.equal(creds.userId, null);
  });

  it('file source: reads cookie + csrf from ~/.airtable-user-mcp/credentials.json', async () => {
    fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file; sess=x', csrf: 'FILE-CSRF' }));
    const creds = await loadByoCredentials({ fetchImpl: async () => { throw new Error('should not fetch'); } });
    assert.equal(creds.cookieHeader, 'brw=file; sess=x');
    assert.equal(creds.csrfToken, 'FILE-CSRF');
  });

  it('file source without csrf: scrapes it', async () => {
    fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file2' }));
    const creds = await loadByoCredentials({ fetchImpl: async () => ({ text: async () => HTML_WITH_CSRF }) });
    assert.equal(creds.cookieHeader, 'brw=file2');
    assert.equal(creds.csrfToken, 'SCRAPED-CSRF-42');
  });

  it('env takes precedence over the file', async () => {
    process.env.AIRTABLE_COOKIE = 'brw=env';
    process.env.AIRTABLE_CSRF = 'ENV-WINS';
    fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file', csrf: 'FILE-LOSES' }));
    const creds = await loadByoCredentials();
    assert.equal(creds.cookieHeader, 'brw=env');
    assert.equal(creds.csrfToken, 'ENV-WINS');
  });

  it('csrf null (not fatal) when neither supplied nor scrapable', async () => {
    process.env.AIRTABLE_COOKIE = 'brw=1';
    const creds = await loadByoCredentials({ fetchImpl: async () => ({ text: async () => '<html>no token here</html>' }) });
    assert.equal(creds.cookieHeader, 'brw=1');
    assert.equal(creds.csrfToken, null);
  });

  it('csrf null when the scrape GET throws (network error is non-fatal)', async () => {
    process.env.AIRTABLE_COOKIE = 'brw=1';
    const creds = await loadByoCredentials({ fetchImpl: async () => { throw new Error('net down'); } });
    assert.equal(creds.csrfToken, null);
  });

  it('throws an actionable error when no cookie is available anywhere', async () => {
    await assert.rejects(() => loadByoCredentials(), /BYO_CREDENTIALS_MISSING/);
  });

  it('throws on an invalid JSON credentials file', async () => {
    fs.writeFileSync(getCredentialsPath(), '{not json');
    await assert.rejects(() => loadByoCredentials(), /not valid JSON/);
  });
});

describe('loadByoCredentials — injected in-memory store (daemon runtime channel)', () => {
  let env, tmpHome;
  beforeEach(() => {
    env = snapshotEnv();
    for (const k of ENV_KEYS) delete process.env[k];
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'byo-inj-'));
    process.env.AIRTABLE_USER_MCP_HOME = tmpHome;
    clearInjectedCredentials();
    resetStoredCredentialsForTest({ read: async () => null }); // never the real secret store
  });
  afterEach(() => {
    resetStoredCredentialsForTest();
    restoreEnv(env);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    clearInjectedCredentials();
  });

  it('injected cookie + csrf wins over both env AND file (no fetch/scrape)', async () => {
    // Env AND file both present — the injected store must still win.
    process.env.AIRTABLE_COOKIE = 'brw=env';
    process.env.AIRTABLE_CSRF = 'ENV-CSRF';
    fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file', csrf: 'FILE-CSRF' }));
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=injected', csrf: 'INJECTED-CSRF' });

    let fetched = false;
    const creds = await loadByoCredentials({ fetchImpl: async () => { fetched = true; return { text: async () => '' }; } });
    assert.equal(creds.cookieHeader, 'brw=injected');
    assert.equal(creds.csrfToken, 'INJECTED-CSRF');
    assert.equal(fetched, false); // csrf supplied → no scrape
  });

  it('injected cookie without csrf → scrapes csrf (carrying the injected cookie)', async () => {
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=injected2' });
    let seenReq;
    const creds = await loadByoCredentials({
      fetchImpl: async (url, opts) => { seenReq = { url, opts }; return { text: async () => HTML_WITH_CSRF }; },
    });
    assert.equal(creds.cookieHeader, 'brw=injected2');
    assert.equal(creds.csrfToken, 'SCRAPED-CSRF-42');
    assert.equal(seenReq.opts.headers.Cookie, 'brw=injected2');
  });

  it('empty injected store → falls back to env (existing behavior unchanged)', async () => {
    // Store cleared in beforeEach; a blank cookie must not be treated as a hit.
    setInjectedCredentials({ authMode: 'byo', cookie: '   ' });
    process.env.AIRTABLE_COOKIE = 'brw=env-fallback';
    process.env.AIRTABLE_CSRF = 'ENV-FALLBACK-CSRF';
    const creds = await loadByoCredentials();
    assert.equal(creds.cookieHeader, 'brw=env-fallback');
    assert.equal(creds.csrfToken, 'ENV-FALLBACK-CSRF');
  });

  it('no injected cookie field → falls back to file', async () => {
    setInjectedCredentials({ authMode: 'byo', csrf: 'ORPHAN-CSRF' }); // csrf but no cookie
    fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file-fallback', csrf: 'FILE-CSRF' }));
    const creds = await loadByoCredentials({ fetchImpl: async () => { throw new Error('should not fetch'); } });
    assert.equal(creds.cookieHeader, 'brw=file-fallback');
    assert.equal(creds.csrfToken, 'FILE-CSRF');
  });
});

describe('loadByoCredentials — fresh daemon waits for the editor push', () => {
  const SENTENCE =
    ' If your credentials are saved in the Airtable Formula editor extension, they are delivered only to the shared daemon while the editor is running: open the editor, then call manage_daemon with action="status" (or, with the "daemon" tool category, action="start").' +
    ' Credentials delivered to a daemon are kept in its memory unless they were saved in the secret store, so a daemon that was stopped or crashed, or a machine that rebooted, no longer has them.';
  let env, tmpHome;
  beforeEach(() => {
    env = snapshotEnv();
    for (const k of ENV_KEYS) delete process.env[k];
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'byo-grace-'));
    process.env.AIRTABLE_USER_MCP_HOME = tmpHome;
    clearInjectedCredentials();
    resetStoredCredentialsForTest({ read: async () => null }); // never the real secret store
  });
  afterEach(() => {
    resetStoredCredentialsForTest();
    restoreEnv(env);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    clearInjectedCredentials();
  });

  it('cookie injected inside the window -> returns it', async () => {
    armPushGrace(5000);
    setTimeout(() => setInjectedCredentials({ authMode: 'byo', cookie: 'brw=pushed', csrf: 'PUSHED-CSRF' }), 50);
    const t0 = Date.now();
    const creds = await loadByoCredentials();
    assert.equal(creds.cookieHeader, 'brw=pushed');
    assert.equal(creds.csrfToken, 'PUSHED-CSRF');
    assert.ok(Date.now() - t0 < 1500);
  });

  it('nothing injected, 150 ms window -> rejects MISSING, message ends with the daemon hint', async () => {
    armPushGrace(150);
    const t0 = Date.now();
    await assert.rejects(
      () => loadByoCredentials(),
      (err) => /BYO_CREDENTIALS_MISSING/.test(err.message) && err.message.endsWith(SENTENCE),
    );
    assert.ok(Date.now() - t0 >= 120);
  });

  it('grace never armed -> rejects without delay', async () => {
    const t0 = Date.now();
    await assert.rejects(() => loadByoCredentials(), /BYO_CREDENTIALS_MISSING/);
    assert.ok(Date.now() - t0 < 250);
  });
});

// ── The operating system's secret store as a source (task D) ───────────────────

describe('loadByoCredentials — the secure-store slot', () => {
  const HINT =
    ' If your credentials are saved in the Airtable Formula editor extension, they are delivered only to the shared daemon while the editor is running: open the editor, then call manage_daemon with action="status" (or, with the "daemon" tool category, action="start").' +
    ' Credentials delivered to a daemon are kept in its memory unless they were saved in the secret store, so a daemon that was stopped or crashed, or a machine that rebooted, no longer has them.';
  const MISSING =
    'BYO_CREDENTIALS_MISSING: AIRTABLE_AUTH_MODE=byo requires a session cookie, but none was found. ' +
    'Save it once with `npx airtable-user-mcp credentials set --mode byo` (kept in the operating system\'s secret store), ' +
    'or turn on "Keep credentials for the daemon" in the Airtable Formula extension\'s settings, ' +
    'or set AIRTABLE_COOKIE to a raw Cookie header string in this process\'s environment.' +
    HINT;
  const STORED = { authMode: 'byo', cookie: 'brw=stored; sess=stored', csrf: 'STORED-CSRF' };
  const noFetch = async () => { throw new Error('should not fetch'); };
  let env, tmpHome, reads, stderrLines, realWrite;

  const countingReader = (impl) => async () => { reads.push(1); return impl(); };

  beforeEach(() => {
    env = snapshotEnv();
    for (const k of ENV_KEYS) delete process.env[k];
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'byo-store-'));
    process.env.AIRTABLE_USER_MCP_HOME = tmpHome;
    clearInjectedCredentials();
    reads = [];
    resetStoredCredentialsForTest({ read: countingReader(async () => null) });
    resetPlaintextNoticeForTest();
    stderrLines = [];
    realWrite = process.stderr.write;
    process.stderr.write = (chunk) => { stderrLines.push(String(chunk)); return true; };
  });
  afterEach(() => {
    process.stderr.write = realWrite;
    restoreEnv(env);
    clearInjectedCredentials();
    resetStoredCredentialsForTest();
    resetPlaintextNoticeForTest();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  describe('order: injected > env > stored slot > credentials.json', () => {
    it('stored slot beats credentials.json', async () => {
      fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file', csrf: 'FILE-CSRF' }));
      setStoredCredentials(STORED);
      const creds = await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(creds.cookieHeader, STORED.cookie);
      assert.equal(creds.csrfToken, STORED.csrf);
    });

    it('env beats the stored slot', async () => {
      process.env.AIRTABLE_COOKIE = 'brw=env';
      process.env.AIRTABLE_CSRF = 'ENV-CSRF';
      setStoredCredentials(STORED);
      const creds = await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(creds.cookieHeader, 'brw=env');
      assert.equal(creds.csrfToken, 'ENV-CSRF');
    });

    it('the injected slot beats env and the stored slot', async () => {
      process.env.AIRTABLE_COOKIE = 'brw=env';
      setStoredCredentials(STORED);
      setInjectedCredentials({ authMode: 'byo', cookie: 'brw=injected', csrf: 'INJ-CSRF' });
      const creds = await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(creds.cookieHeader, 'brw=injected');
      assert.equal(creds.csrfToken, 'INJ-CSRF');
    });

    it('sources are not merged: a stored cookie without csrf scrapes, it does not borrow the file csrf', async () => {
      fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file', csrf: 'FILE-CSRF' }));
      setStoredCredentials({ authMode: 'byo', cookie: 'brw=stored-no-csrf' });
      const creds = await loadByoCredentials({ fetchImpl: async () => ({ text: async () => HTML_WITH_CSRF }) });
      assert.equal(creds.cookieHeader, 'brw=stored-no-csrf');
      assert.equal(creds.csrfToken, 'SCRAPED-CSRF-42');
    });

    it('a stored direct-login set (no cookie) is ignored by byo and falls through to the file', async () => {
      fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file', csrf: 'FILE-CSRF' }));
      setStoredCredentials({ authMode: 'direct-login', email: 'user@example.test', password: 'not-a-real-password' });
      const creds = await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(creds.cookieHeader, 'brw=file');
    });
  });

  describe('the asynchronous entry point', () => {
    it('a cold process with the cookie only in the secure store: ONE read, and no wait for the push grace', async () => {
      resetStoredCredentialsForTest({ read: countingReader(async () => STORED) });
      armPushGrace(5000);
      const t0 = Date.now();
      const creds = await loadByoCredentials({ fetchImpl: noFetch });
      assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms: it waited for the grace window`);
      assert.equal(creds.cookieHeader, STORED.cookie);
      assert.equal(reads.length, 1);
      await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(reads.length, 1);
    });

    it('the first resolution succeeding reads nothing and waits for nothing', async () => {
      resetStoredCredentialsForTest({ read: countingReader(async () => STORED) });
      armPushGrace(5000);
      process.env.AIRTABLE_COOKIE = 'brw=env';
      process.env.AIRTABLE_CSRF = 'ENV-CSRF';
      const t0 = Date.now();
      await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(reads.length, 0);
      assert.ok(Date.now() - t0 < 250);
    });

    it('an empty secure store falls through to the push grace, which still works', async () => {
      armPushGrace(5000);
      setTimeout(() => setInjectedCredentials({ authMode: 'byo', cookie: 'brw=pushed', csrf: 'PUSHED-CSRF' }), 50);
      const creds = await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(creds.cookieHeader, 'brw=pushed');
      assert.equal(reads.length, 1);
    });

    it('a malformed credentials.json does not stop the secure store from being read first', async () => {
      fs.writeFileSync(getCredentialsPath(), '{not json');
      resetStoredCredentialsForTest({ read: countingReader(async () => STORED) });
      const creds = await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(creds.cookieHeader, STORED.cookie);
      assert.equal(reads.length, 1);
    });

    it('a malformed credentials.json with nothing stored still throws its own error, without waiting for the grace', async () => {
      fs.writeFileSync(getCredentialsPath(), '{not json');
      armPushGrace(5000);
      const t0 = Date.now();
      await assert.rejects(() => loadByoCredentials(), /BYO credentials file .* is not valid JSON/);
      assert.ok(Date.now() - t0 < 1000);
    });
  });

  describe('phases: environment first, then the secret store, then the plaintext file', () => {
    it('cold process with BOTH a plaintext file and a stored cookie: the stored one wins and no file notice is printed', async () => {
      fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file', csrf: 'FILE-CSRF' }));
      resetStoredCredentialsForTest({ read: countingReader(async () => STORED) });
      const creds = await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(creds.cookieHeader, STORED.cookie);
      assert.equal(reads.length, 1);
      assert.deepEqual(stderrLines, []);
    });

    it('cold process with only the file: one store read (nothing), then the file, with the notice', async () => {
      fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file', csrf: 'FILE-CSRF' }));
      const creds = await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(creds.cookieHeader, 'brw=file');
      assert.equal(reads.length, 1);
      assert.equal(stderrLines.length, 1);
      assert.match(stderrLines[0], /plaintext file .*credentials\.json/);
    });

    it('a cookie from the environment: zero store reads, file not read', async () => {
      fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file', csrf: 'FILE-CSRF' }));
      process.env.AIRTABLE_COOKIE = 'brw=env';
      process.env.AIRTABLE_CSRF = 'ENV-CSRF';
      armPushGrace(5000);
      const t0 = Date.now();
      await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(reads.length, 0);
      assert.deepEqual(stderrLines, []);
      assert.ok(Date.now() - t0 < 250);
    });

    it('nothing anywhere: the store is read once, the grace is waited out once, then MISSING', async () => {
      armPushGrace(150);
      const t0 = Date.now();
      await assert.rejects(() => loadByoCredentials(), (err) => err.message === MISSING);
      assert.equal(reads.length, 1);
      assert.ok(Date.now() - t0 >= 120);
    });

    it('a process that found nothing notices a cookie saved later, after the re-read interval, without a restart', async () => {
      let t = 5_000_000;
      let answer = null;
      resetStoredCredentialsForTest({ read: countingReader(async () => answer), now: () => t });
      await assert.rejects(() => loadByoCredentials(), /BYO_CREDENTIALS_MISSING/);
      answer = STORED;
      await assert.rejects(() => loadByoCredentials(), /BYO_CREDENTIALS_MISSING/);
      assert.equal(reads.length, 1);
      t += 30_000;
      const creds = await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(creds.cookieHeader, STORED.cookie);
      assert.equal(reads.length, 2);
    });
  });

  describe('messages', () => {
    it('BYO_CREDENTIALS_MISSING is exactly the new text, followed by the daemon hint', async () => {
      await assert.rejects(() => loadByoCredentials(), (err) => err.message === MISSING);
    });

    it('the secure store holds credentials that cannot be decrypted -> the extra clause names the reason', async () => {
      resetStoredCredentialsForTest({ read: async () => { throw Object.assign(new Error('the stored credentials cannot be decrypted\nsecond line'), { code: 'SECURE_STORE_UNREADABLE' }); } });
      await assert.rejects(
        () => loadByoCredentials(),
        (err) => err.message === MISSING + " The operating system's secret store holds saved credentials that could not be decrypted (the stored credentials cannot be decrypted); save them again.",
      );
    });

    it('an unavailable or failed secure store adds no clause', async () => {
      resetStoredCredentialsForTest({ read: async () => { throw Object.assign(new Error('secret-tool is not installed'), { code: 'SECURE_STORE_UNAVAILABLE' }); } });
      await assert.rejects(() => loadByoCredentials(), (err) => err.message === MISSING);
    });

    it('a credentials.json that parses but holds no cookie adds no clause', async () => {
      fs.writeFileSync(getCredentialsPath(), JSON.stringify({ csrf: 'ONLY-CSRF' }));
      await assert.rejects(() => loadByoCredentials(), (err) => err.message === MISSING);
    });

    it('the message never names credentials.json as the place to put a cookie', async () => {
      await assert.rejects(() => loadByoCredentials(), (err) => !/credentials\.json/.test(err.message));
    });
  });

  describe('the plaintext credentials.json', () => {
    it('is still read, and says so on stderr exactly once per process, without a credential value', async () => {
      fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=plaintext-cookie', csrf: 'PLAINTEXT-CSRF' }));
      const file = getCredentialsPath();
      const first = await loadByoCredentials({ fetchImpl: noFetch });
      await loadByoCredentials({ fetchImpl: noFetch });
      await loadByoCredentials({ fetchImpl: noFetch });
      assert.equal(first.cookieHeader, 'brw=plaintext-cookie');
      assert.deepEqual(stderrLines, [
        `[airtable-mcp] credentials were read from the plaintext file ${file}. Move them to the operating system's secret store with \`npx airtable-user-mcp credentials set\` and delete the file.\n`,
      ]);
      const all = stderrLines.join('');
      assert.ok(!all.includes('plaintext-cookie') && !all.includes('PLAINTEXT-CSRF'));
    });

    it('stays silent when the cookie comes from anywhere else', async () => {
      fs.writeFileSync(getCredentialsPath(), JSON.stringify({ cookie: 'brw=file' }));
      setStoredCredentials(STORED);
      await loadByoCredentials({ fetchImpl: noFetch });
      assert.deepEqual(stderrLines, []);
    });
  });
});
