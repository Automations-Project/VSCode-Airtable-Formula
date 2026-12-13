import * as vscode from 'vscode';
import * as path from 'path';
import { spawn } from 'child_process';

/**
 * Runs the bundled server's `credentials clear`, which deletes the copy of the Airtable credentials
 * that the daemon keeps in the operating system's secret store (and tells a running daemon to forget
 * what it holds). It works with or without a daemon, so the extension uses it whenever the stored copy
 * has to go and there is no daemon to ask: turning "Keep credentials for the daemon" off, and signing out.
 *
 * Spawned the way the daemon is (`process.execPath` on the bundled `dist/mcp/index.mjs`, with
 * AIRTABLE_USER_MCP_HOME / NODE_PATH / ELECTRON_RUN_AS_NODE). The command takes no secret, and none is
 * given to it: not as an argument, and not in its environment, including a credential variable that
 * the editor itself happens to have inherited.
 */

export const CLEAR_TIMEOUT_MS = 20_000;

export const STORED_COPY_WARNING =
  'Could not remove the copy of your Airtable credentials kept in the operating system\'s secret store, or the saved login session; '
  + 'one of them may still exist. Run "npx airtable-user-mcp credentials clear" to remove it.';

export interface CredentialsClearTarget {
  /** The installed extension's root (its `dist/mcp/index.mjs` is the server entry). */
  extensionPath: string;
  /** The server's config directory (`~/.airtable-user-mcp`), passed as AIRTABLE_USER_MCP_HOME. */
  configDir: string;
}

export type CredentialsClearResult = { ok: true } | { ok: false; reason: string };

/** Variables the server reads credentials from. The command needs none of them. */
const CREDENTIAL_ENV_KEYS = ['AIRTABLE_COOKIE', 'AIRTABLE_CSRF', 'AIRTABLE_EMAIL', 'AIRTABLE_PASSWORD', 'AIRTABLE_TOTP_SECRET'];

/** Never rejects: every failure is a `{ ok: false, reason }` the caller turns into a warning. */
export function clearStoredCredentials(target: CredentialsClearTarget): Promise<CredentialsClearResult> {
  return new Promise<CredentialsClearResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: CredentialsClearResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        AIRTABLE_USER_MCP_HOME: target.configDir,
        NODE_PATH: path.join(target.extensionPath, 'dist', 'node_modules'),
        // process.execPath in the extension host is the editor's Electron binary; this makes it run the script.
        ELECTRON_RUN_AS_NODE: '1',
      };
      for (const key of CREDENTIAL_ENV_KEYS) delete env[key];

      const child = spawn(
        process.execPath,
        [path.join(target.extensionPath, 'dist', 'mcp', 'index.mjs'), 'credentials', 'clear'],
        { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
      );
      // Drain stderr so a chatty child cannot block on a full pipe; its text is never shown or logged.
      child.stderr?.on('data', () => {});

      timer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        finish({ ok: false, reason: `timed out after ${CLEAR_TIMEOUT_MS / 1000}s` });
      }, CLEAR_TIMEOUT_MS);

      child.on('error', (err: Error) => finish({ ok: false, reason: err.message }));
      child.on('close', (code: number | null) => {
        finish(code === 0 ? { ok: true } : { ok: false, reason: `exit code ${code}` });
      });
    } catch (err) {
      finish({ ok: false, reason: err instanceof Error ? err.message : 'spawn failed' });
    }
  });
}

/** `clearStoredCredentials`, plus the warning when it did not work. Resolves true when the copy is gone. */
export async function clearStoredCredentialsOrWarn(target: CredentialsClearTarget): Promise<boolean> {
  const result = await clearStoredCredentials(target);
  if (result.ok) return true;
  console.warn(`[credentials-clear] credentials clear failed: ${result.reason}`);
  void vscode.window.showWarningMessage(STORED_COPY_WARNING);
  return false;
}
