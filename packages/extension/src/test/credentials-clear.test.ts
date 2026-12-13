import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as path from 'path';

/**
 * The bundled server's `credentials clear` is run by the extension in two places (turning the
 * "Keep credentials for the daemon" setting off with no daemon to tell, and every sign-out). This
 * pins how it is spawned: same entry/env shape as the daemon spawn, nothing secret on the command
 * line or in the environment, a 20 s cap, and a warning (never a throw) when it does not work.
 * The spawn is faked; no real process starts.
 */

class FakeChild extends EventEmitter {
  stderr = new EventEmitter();
  kill = vi.fn(() => true);
}
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: spawnMock };
});

const showWarningMessage = vi.hoisted(() => vi.fn());
vi.mock('vscode', () => ({ window: { showWarningMessage } }));

import {
  clearStoredCredentials,
  clearStoredCredentialsOrWarn,
  STORED_COPY_WARNING,
  CLEAR_TIMEOUT_MS,
} from '../mcp/credentials-clear.js';

const target = { extensionPath: path.join('/ext', 'root'), configDir: path.join('/home', 'u', '.airtable-user-mcp') };
let child: FakeChild;

beforeEach(() => {
  vi.useFakeTimers();
  child = new FakeChild();
  spawnMock.mockReset();
  spawnMock.mockImplementation(() => child);
  showWarningMessage.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('clearStoredCredentials', () => {
  it('runs `credentials clear` on the bundled entry with the daemon-spawn environment', async () => {
    const pending = clearStoredCredentials(target);
    child.emit('close', 0);
    await expect(pending).resolves.toEqual({ ok: true });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [exe, args, opts] = spawnMock.mock.calls[0];
    expect(exe).toBe(process.execPath);
    expect(args).toEqual([path.join(target.extensionPath, 'dist', 'mcp', 'index.mjs'), 'credentials', 'clear']);
    expect(opts.env.AIRTABLE_USER_MCP_HOME).toBe(target.configDir);
    expect(opts.env.NODE_PATH).toBe(path.join(target.extensionPath, 'dist', 'node_modules'));
    expect(opts.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(opts.windowsHide).toBe(true);
  });

  it('puts no credential on the command line or in the environment, even one inherited from the editor', async () => {
    vi.stubEnv('AIRTABLE_COOKIE', 'SECRET-COOKIE');
    vi.stubEnv('AIRTABLE_PASSWORD', 'SECRET-PASSWORD');
    vi.stubEnv('AIRTABLE_EMAIL', 'secret@example.test');
    vi.stubEnv('AIRTABLE_TOTP_SECRET', 'SECRET-TOTP');
    const pending = clearStoredCredentials(target);
    child.emit('close', 0);
    await pending;

    const [, args, opts] = spawnMock.mock.calls[0];
    const everything = JSON.stringify([args, opts.env]);
    for (const secret of ['SECRET-COOKIE', 'SECRET-PASSWORD', 'secret@example.test', 'SECRET-TOTP']) {
      expect(everything).not.toContain(secret);
    }
  });

  it('reports a non-zero exit with the exit code, not the child output', async () => {
    const pending = clearStoredCredentials(target);
    child.stderr.emit('data', Buffer.from('boom'));
    child.emit('close', 3);
    const result = await pending;
    expect(result).toEqual({ ok: false, reason: 'exit code 3' });
  });

  it('reports a spawn failure', async () => {
    const pending = clearStoredCredentials(target);
    child.emit('error', new Error('spawn ENOENT'));
    await expect(pending).resolves.toEqual({ ok: false, reason: 'spawn ENOENT' });
  });

  it('turns a throwing spawn into a failure instead of rejecting', async () => {
    spawnMock.mockImplementation(() => { throw new Error('EPERM'); });
    await expect(clearStoredCredentials(target)).resolves.toEqual({ ok: false, reason: 'EPERM' });
  });

  it('gives up after 20 seconds and kills the child', async () => {
    expect(CLEAR_TIMEOUT_MS).toBe(20_000);
    const pending = clearStoredCredentials(target);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalled();
    await expect(pending).resolves.toEqual({ ok: false, reason: 'timed out after 20s' });
  });

  it('settles once: a late close after the timeout changes nothing', async () => {
    const pending = clearStoredCredentials(target);
    await vi.advanceTimersByTimeAsync(20_000);
    child.emit('close', 0);
    await expect(pending).resolves.toEqual({ ok: false, reason: 'timed out after 20s' });
  });
});

describe('clearStoredCredentialsOrWarn', () => {
  it('is silent and true on success', async () => {
    const pending = clearStoredCredentialsOrWarn(target);
    child.emit('close', 0);
    await expect(pending).resolves.toBe(true);
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  it('warns that the stored copy may still exist and names the manual command, then resolves false', async () => {
    const pending = clearStoredCredentialsOrWarn(target);
    child.emit('close', 1);
    await expect(pending).resolves.toBe(false);
    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    const text = showWarningMessage.mock.calls[0][0] as string;
    expect(text).toBe(STORED_COPY_WARNING);
    expect(text).toContain('may still exist');
    // the bundled `credentials clear` also removes the saved login session and fails when that removal fails
    expect(text).toContain('credentials kept in the operating system\'s secret store, or the saved login session');
    expect(text).toContain('npx airtable-user-mcp credentials clear');
  });
});
