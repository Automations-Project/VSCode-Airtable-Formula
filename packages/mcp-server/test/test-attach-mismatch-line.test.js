import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { attachMismatchLine } from '../src/daemon/attach-proxy.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

// The one stderr line an attaching client writes when its own configuration is not the one the daemon runs under.

const daemon = (health) => ({ pid: 4242, port: 9999, health });
const line = (health, env) => attachMismatchLine({ daemon: daemon(health), env });

describe('attachMismatchLine', () => {
  it('no line when the daemon reports the same configuration', () => {
    assert.equal(line({ authMode: 'browser', httpClient: 'fetch', configDir: '/h' }, {}), null);
  });

  it('names authMode and httpClient when they differ (as before)', () => {
    const l = line({ authMode: 'direct-login', httpClient: 'impit', configDir: '/h' }, {});
    assert.match(l, /authMode=direct-login \(you configured browser\)/);
    assert.match(l, /httpClient=impit \(you configured fetch\)/);
    assert.match(l, /pid 4242 \(port 9999\)/);
    assert.match(l, /Daemon configDir=\/h/);
    assert.ok(l.endsWith('\n'));
  });

  it('only keys the daemon actually reported (an older daemon is not a mismatch)', () => {
    assert.equal(line({}, { AIRTABLE_AUTH_MODE: 'direct-login' }), null);
  });

  describe('sessionCache', () => {
    const dl = { authMode: 'direct-login', httpClient: 'fetch', configDir: '/h' };
    const mine = { AIRTABLE_AUTH_MODE: 'direct-login' };

    it('named when it differs and the daemon runs direct-login', () => {
      const l = line({ ...dl, sessionCache: 'file' }, mine);
      assert.match(l, /sessionCache=file \(you configured off\)/);
      assert.ok(!/authMode=/.test(l), 'only the differing key is named');
    });

    it('compares this client\'s parsed mode, not the raw text', () => {
      assert.equal(line({ ...dl, sessionCache: 'secret-store' }, { ...mine, AIRTABLE_SESSION_CACHE: ' ON ' }), null);
      assert.match(line({ ...dl, sessionCache: 'secret-store' }, { ...mine, AIRTABLE_SESSION_CACHE: 'file' }), /sessionCache=secret-store \(you configured file\)/);
    });

    it('not compared when the daemon did not report it (an older daemon)', () => {
      assert.equal(line(dl, { ...mine, AIRTABLE_SESSION_CACHE: 'file' }), null);
    });

    it('not compared when the daemon\'s auth mode is not direct-login', () => {
      assert.equal(line({ authMode: 'browser', httpClient: 'fetch', configDir: '/h', sessionCache: 'file' }, {}), null);
      assert.equal(line({ authMode: 'byo', httpClient: 'fetch', configDir: '/h', sessionCache: 'file' }, { AIRTABLE_AUTH_MODE: 'byo' }), null);
    });

    it('not compared when the daemon did not report its auth mode', () => {
      assert.equal(line({ sessionCache: 'file' }, {}), null);
    });

    it('listed together with another differing key', () => {
      const l = line({ authMode: 'direct-login', httpClient: 'impit', configDir: '/h', sessionCache: 'file' }, {});
      assert.match(l, /authMode=direct-login/);
      assert.match(l, /httpClient=impit/);
      assert.match(l, /sessionCache=file \(you configured off\)/);
    });
  });
});
