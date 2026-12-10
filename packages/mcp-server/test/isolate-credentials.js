import { beforeEach, afterEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetStoredCredentialsForTest, clearInjectedCredentials } from '../src/daemon/cred-store.js';

/**
 * Keep a test file away from the developer's own Airtable setup.
 *
 * Code that logs in, loads a cookie or touches the login budget reads the process
 * environment (AIRTABLE_EMAIL, AIRTABLE_PASSWORD, ...), `<home>/login.json`, the
 * operating system's secret store and writes `<home>/login-guard.json`. A test that
 * inherits those would use real credentials and could change the state of the real
 * daemon. Call this once at the top of a test file: for every test it moves
 * AIRTABLE_USER_MCP_HOME to a fresh temp directory, removes the credential variables,
 * and replaces the secret-store reader with one that finds nothing. Everything is
 * restored afterwards. (A test that needs a different home or reader sets its own
 * afterwards; nested hooks run after these.)
 */
const KEYS = [
  'AIRTABLE_USER_MCP_HOME', 'AIRTABLE_EMAIL', 'AIRTABLE_PASSWORD', 'AIRTABLE_TOTP_SECRET',
  'AIRTABLE_COOKIE', 'AIRTABLE_CSRF',
];

export function isolateCredentials() {
  let saved;
  let home;
  beforeEach(() => {
    saved = {};
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'at-isolated-home-'));
    process.env.AIRTABLE_USER_MCP_HOME = home;
    resetStoredCredentialsForTest({ read: async () => null }); // never the real secret store
    clearInjectedCredentials();
  });
  afterEach(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    resetStoredCredentialsForTest();
    clearInjectedCredentials();
    fs.rmSync(home, { recursive: true, force: true });
  });
}
