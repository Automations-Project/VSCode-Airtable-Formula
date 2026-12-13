import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import {
  parseWebviewMessage,
  type AuthState,
  type ConfirmationKind,
  type DaemonStatusInfo,
  type DashboardState,
  type IdeId,
  type IdeStatus,
  type StorageEntry,
  type StorageEntryId,
  type ToolProfileSnapshot,
  type WebviewLinkId,
  type WebviewMessage,
} from '@airtable-formula/shared';
import { getWebviewHtml } from './html.js';
import { getAllIdeStatuses, configureMcpForIde, hasForeignMcpEntry, reapplyMcpForIde, unconfigureMcpForIde, configureLspForIde, unconfigureLspForIde, configureOfficialAirtableMcp, unconfigureOfficialAirtableMcp, isOfficialAirtableConfigured } from '../auto-config/index.js';
import { IDE_CONFIGS } from '../auto-config/ide-configs.js';
import { MCP_CLIENTS } from '../auto-config/mcp-clients.js';
import { settleByClient, type ClientFailure } from '../auto-config/settle-by-client.js';
import { installSkill, checkSkill, removeSkill, listSkillClients } from '../skills/installer.js';
import { skillEnv } from '../skills/host-env.js';
import { getSettings, updateWebviewSetting, type HostBrowserChoice } from '../settings.js';
import { getBundledServerPath, getServerEntry } from '../mcp/server-path.js';
import { detectAllBrowsers } from '../mcp/browser-detect.js';
import { clearStoredCredentialsOrWarn } from '../mcp/credentials-clear.js';
import { exportDebugLog } from '../debug/exporter.js';
import type { AuthManager } from '../mcp/auth-manager.js';
import type { ToolProfileManager } from '../mcp/tool-profile.js';
import type { DebugCollector } from '../debug/collector.js';
import { DAEMON_TOO_OLD_FOR_STORE, type DaemonManager } from '../mcp/daemon-manager.js';
import { BUILTIN_NAMES } from '../mcp/prompt-defs.js';
import { readMergedPrompts, normalizePromptsConfig, type PromptsConfig } from '../mcp/prompts-state.js';

const WEBVIEW_LINKS: Record<WebviewLinkId, string> = {
  docs: 'https://marketplace.visualstudio.com/items?itemName=Nskha.airtable-formula',
  changelog: 'https://github.com/Automations-Project/VSCode-Airtable-Formula/blob/main/CHANGELOG.md',
  github: 'https://github.com/Automations-Project/VSCode-Airtable-Formula',
  chrome: 'https://www.google.com/chrome/',
};

const CONFIRMATION_COPY: Record<ConfirmationKind, string> = {
  'discard-prompt-edits': 'Discard unsaved prompt changes?',
};

const AUTH_UNAVAILABLE_ERROR = 'Airtable authentication is unavailable';
const SAVE_COOKIE_ERROR = 'Failed to save the Airtable session cookie';
const CLEAR_COOKIE_ERROR = 'Failed to clear the saved Airtable session cookie';

type CustomBrowserChannel = 'chrome' | 'msedge' | 'chromium';

interface ResolvedCustomBrowserExecutable {
  channel: CustomBrowserChannel;
  executablePath: string;
  label: string;
}

const WINDOWS_CUSTOM_BROWSER_EXECUTABLES: ReadonlyMap<
  string,
  CustomBrowserChannel
> = new Map([
  ['chrome.exe', 'chrome'],
  ['msedge.exe', 'msedge'],
  ['chromium.exe', 'chromium'],
  ['brave.exe', 'chromium'],
]);

const LINUX_CUSTOM_BROWSER_EXECUTABLES: ReadonlyMap<
  string,
  CustomBrowserChannel
> = new Map([
  ['google-chrome', 'chrome'],
  ['google-chrome-stable', 'chrome'],
  ['chrome', 'chrome'],
  ['microsoft-edge', 'msedge'],
  ['microsoft-edge-stable', 'msedge'],
  ['msedge', 'msedge'],
  ['chromium', 'chromium'],
  ['chromium-browser', 'chromium'],
  ['brave', 'chromium'],
  ['brave-browser', 'chromium'],
]);

const MACOS_CUSTOM_BROWSER_BUNDLES: ReadonlyArray<{
  bundle: string;
  executable: string;
  channel: CustomBrowserChannel;
}> = [
  {
    bundle: 'Google Chrome.app',
    executable: 'Google Chrome',
    channel: 'chrome',
  },
  {
    bundle: 'Microsoft Edge.app',
    executable: 'Microsoft Edge',
    channel: 'msedge',
  },
  {
    bundle: 'Chromium.app',
    executable: 'Chromium',
    channel: 'chromium',
  },
  {
    bundle: 'Brave Browser.app',
    executable: 'Brave Browser',
    channel: 'chromium',
  },
];

function resolveCustomBrowserExecutable(
  selectedPath: string,
): ResolvedCustomBrowserExecutable | undefined {
  if (process.platform === 'win32') {
    const label = path.win32.basename(selectedPath);
    const channel = WINDOWS_CUSTOM_BROWSER_EXECUTABLES.get(label.toLowerCase());
    return channel ? { channel, executablePath: selectedPath, label } : undefined;
  }

  if (process.platform === 'darwin') {
    const normalizedPath = selectedPath.replaceAll('\\', '/');

    for (const browser of MACOS_CUSTOM_BROWSER_BUNDLES) {
      const bundleSuffix = `/${browser.bundle}`;
      const executableSuffix = `${bundleSuffix}/Contents/MacOS/${browser.executable}`;

      if (normalizedPath.endsWith(executableSuffix)) {
        return {
          channel: browser.channel,
          executablePath: selectedPath,
          label: browser.executable,
        };
      }

      if (normalizedPath.endsWith(bundleSuffix)) {
        return {
          channel: browser.channel,
          executablePath: path.join(
            selectedPath,
            'Contents',
            'MacOS',
            browser.executable,
          ),
          label: browser.executable,
        };
      }
    }

    return undefined;
  }

  const label = path.posix.basename(selectedPath);
  const channel = LINUX_CUSTOM_BROWSER_EXECUTABLES.get(label);
  return channel ? { channel, executablePath: selectedPath, label } : undefined;
}

function withoutUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const NO_WORKSPACE_SKILL_WARNING = 'Open a folder to install the AI skill into a project, or switch airtableFormula.ai.installScope to global.';

/** `2 folders: <a>, <b>` */
function folderList(dirs: readonly string[]): string {
  return `${dirs.length} ${dirs.length === 1 ? 'folder' : 'folders'}: ${dirs.join(', ')}`;
}

/** Shows one warning when a skill action did not fully succeed and returns its text; undefined when it did. */
export function warnSkillProblems(failed: readonly { dir: string; message: string }[], noWorkspace?: true): string | undefined {
  const text = noWorkspace
    ? NO_WORKSPACE_SKILL_WARNING
    : failed.length
      ? `Airtable Formula: the AI skill failed in ${failed.length === 1 ? '1 folder' : `${failed.length} folders`}: ${failed.map(f => `${f.dir}: ${f.message}`).join('; ')}`
      : undefined;
  if (text) void vscode.window.showWarningMessage(text);
  return text;
}

/** The summary line for clients Setup all left alone because their entry is one the user wrote; undefined when none. */
export function alreadyConfiguredNote(skipped: readonly { label: string }[]): string | undefined {
  if (skipped.length === 0) return undefined;
  return `${skipped.map(s => s.label).join(', ')} already configured with an airtable-user-mcp entry you wrote; left as is.`;
}

/** Shows one warning naming the clients whose MCP config could not be written and returns its text; undefined when none failed. */
export function warnClientFailures(failed: readonly ClientFailure[]): string | undefined {
  if (failed.length === 0) return undefined;
  const text = `Airtable Formula: could not configure ${failed.map(f => `${f.label}: ${f.message}`).join('; ')}`;
  void vscode.window.showWarningMessage(text);
  return text;
}

interface HostStorageEntry extends StorageEntry {
  path: string;
}

export type ConfigurationSideEffectKey =
  | 'auth.autoRefresh'
  | 'auth.refreshIntervalHours'
  | 'mcp.serverSource'
  | 'mcp.authMode'
  | 'mcp.httpClient'
  | 'mcp.sessionCache'
  | 'mcp.browserIdleParkMinutes'
  | 'mcp.persistCredentials'
  | 'debug.enabled'
  | 'debug.bufferSize';

export class DashboardProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'airtable-formula.dashboard';
  private view?: vscode.WebviewView;
  private authManager?: AuthManager;
  private toolProfileManager?: ToolProfileManager;
  private _debugCollector?: DebugCollector;
  private _storageCache?: { info: import('@airtable-formula/shared').StorageInfo; ts: number };
  private readonly settingEffects =
    new Map<ConfigurationSideEffectKey, Promise<void>>();

  constructor(private readonly context: vscode.ExtensionContext) {}

  setDebugCollector(collector: DebugCollector): void {
    this._debugCollector = collector;
  }

  setAuthManager(authManager: AuthManager): void {
    this.authManager = authManager;
    authManager.onDidChange(state => {
      this.view?.webview.postMessage({
        type: 'auth:state',
        payload: withoutUndefined(state),
      });
    });
  }

  setToolProfileManager(mgr: ToolProfileManager): void {
    this.toolProfileManager = mgr;
  }

  private _daemonManager?: DaemonManager;
  private _daemonStarting = false;
  private _lockfileWatcher?: import('fs').FSWatcher;
  /** Coalesces the burst of fs.watch events a single lockfile write emits into one reaction, so
   *  the cred-push / mcp-sync chain runs once per real change instead of N times per write. */
  private _lockfileDebounce?: ReturnType<typeof setTimeout>;
  private _mcpChanged?: vscode.EventEmitter<void>;
  /** Daemon HTTP port VS Code was last provisioned with. Lets us detect an EXTERNAL daemon
   *  restart (CLI/OS) onto a new ephemeral port and re-provision the MCP definition only then. */
  private _lastMcpPort: number | null | undefined = undefined;

  setDaemonManager(mgr: DaemonManager): void {
    this._daemonManager = mgr;
    void this._initLockfileWatch();
    // A daemon already running at activation (byo/direct-login) needs its creds delivered
    // without waiting for the dashboard to open. setAuthManager runs first, so authManager is set.
    void this._pushDaemonCredsIfNeeded().then(() => this._warnOnDaemonConfigMismatch());
  }

  /**
   * Any MCP client can start the shared daemon now, and it runs under THAT process's environment, so the
   * daemon this editor adopts may not be using this editor's authMode / httpClient (credentials pushed to
   * it are then silently ignored). Visibility, not refusal: say so once per daemon and offer the restart;
   * never restart on our own. Never throws — it runs inside the lockfile-watch chain.
   */
  private async _warnOnDaemonConfigMismatch(): Promise<void> {
    try {
      const dm = this._daemonManager;
      const mcp = getSettings().mcp;
      if (!dm || !mcp.useDaemon) return;
      // A daemon restarted onto the updated server makes the mismatch check moot (it matches by construction).
      if (await this._restartStaleDaemon(dm, mcp.serverSource)) return;
      const message = await dm.takeConfigMismatchWarning({ authMode: mcp.authMode, httpClient: mcp.httpClient, sessionCache: mcp.sessionCache });
      if (!message) return;
      // Not awaited: the toast stays up until dismissed, and the callers chain more work behind us.
      void Promise.resolve(vscode.window.showWarningMessage(message, 'Restart daemon')).then(async (choice) => {
        if (choice !== 'Restart daemon') return;
        try { await dm.restartDaemon(); } catch (err) {
          vscode.window.showErrorMessage(`Daemon restart failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    } catch (err) {
      console.warn('[DashboardProvider] daemon config check failed:', err instanceof Error ? err.message : 'unknown error');
    }
  }

  /**
   * The daemon is a detached process that outlives an extension update, so it keeps serving the OLD
   * bundled server until something restarts it. When it reports an older server version than the one
   * bundled here:
   *  - and it is evidently the editor's own kind (same authMode / httpClient / configDir, see
   *    DaemonManager.takeStaleDaemonAction): restart it (at most once per 10 minutes) and read the daemon
   *    that is running AFTERWARDS, claiming success only when it reports the bundled version. If it is
   *    still older (something brought another daemon back in the gap) say so and never retry this session;
   *  - otherwise another app started it (it runs under THAT app's environment): restarting from here would
   *    replace that configuration, so warn once per daemon and offer the button.
   * Bundled source only: with `npx` the bundled version is not what the daemon should be running.
   * Returns true when this took care of the daemon (so the config-mismatch warning is not stacked on it).
   * Never throws; a failed restart is not retried.
   */
  private async _restartStaleDaemon(dm: DaemonManager, serverSource: string): Promise<boolean> {
    try {
      if (serverSource !== 'bundled') return false;
      const health = await dm.getDaemonHealth();
      if (!health) return false;
      const bundled = await this.readBundledMcpVersion();
      const mcp = getSettings().mcp;
      const decision = dm.takeStaleDaemonAction(health, bundled, { authMode: mcp.authMode, httpClient: mcp.httpClient });
      if (!decision) return false;
      if (decision.action === 'quiet') return true;
      if (decision.action === 'warn') {
        this._offerStaleDaemonRestart(dm, decision.daemonVersion, bundled);
        return true;
      }
      const old = decision.daemonVersion;
      try {
        await dm.restartDaemon();
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        void Promise.resolve(vscode.window.showWarningMessage(
          `The Airtable MCP daemon is still running the older server (${old}, updated: ${bundled}) and could not be restarted: ${reason}`,
          'Restart daemon',
        )).then(async (choice) => {
          if (choice !== 'Restart daemon') return;
          try { await dm.restartDaemon(); } catch (e) {
            vscode.window.showErrorMessage(`Daemon restart failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        });
        return true;
      }
      // restartDaemon stops, waits, then adopts WHATEVER daemon is there: another app's proxy may have
      // respawned its own older one in the gap. Believe the daemon that is running, not the restart.
      const after = await dm.getDaemonHealth().catch(() => null);
      const now = typeof after?.version === 'string' ? after.version : null;
      if (now !== null && now === bundled) {
        void Promise.resolve(vscode.window.showInformationMessage(
          `Restarted the Airtable MCP daemon so it runs the updated server (${old} → ${now}).`,
        ));
      } else {
        dm.giveUpStaleRestart(typeof after?.uuid === 'string' ? after.uuid : null);
        this._offerStaleDaemonRestart(dm, now ?? 'unknown', bundled);
      }
      return true;
    } catch (err) {
      console.warn('[DashboardProvider] stale daemon check failed:', err instanceof Error ? err.message : 'unknown error');
      return false;
    }
  }

  /** The "runs an older server and was started by another app" warning, with the Restart daemon button. */
  private _offerStaleDaemonRestart(dm: DaemonManager, daemonVersion: string, bundled: string): void {
    void Promise.resolve(vscode.window.showWarningMessage(
      `The Airtable MCP daemon was started by another app and runs an older server (${daemonVersion}; this editor bundles ${bundled}). Restart it to use the new server; that will also apply this editor's settings.`,
      'Restart daemon',
    )).then(async (choice) => {
      if (choice !== 'Restart daemon') return;
      try { await dm.restartDaemon(); } catch (e) {
        vscode.window.showErrorMessage(`Daemon restart failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
  }

  /** The MCP-definitions change emitter — firing it makes VS Code re-provision the MCP servers,
   *  which respawns the stdio server with a fresh env (how authMode/httpClient take effect in
   *  no-daemon mode, where there is no daemon to restart). */
  setMcpChanged(emitter: vscode.EventEmitter<void>): void {
    this._mcpChanged = emitter;
  }

  private async _initLockfileWatch(): Promise<void> {
    const fsMod = await import('fs');
    const configDir = path.join(os.homedir(), '.airtable-user-mcp');
    try {
      this._lockfileWatcher?.close();
      clearTimeout(this._lockfileDebounce);
      this._lockfileWatcher = fsMod.watch(configDir, { persistent: false }, (_, filename) => {
        if (filename === 'daemon.lock') {
          // Debounce: one lockfile write fires several fs.watch events, and a restart writes it more
          // than once. Coalesce into a single reaction ~250ms after the burst settles so we don't
          // stampede the cred-push / mcp-sync chain (which each read daemon status) per raw event.
          clearTimeout(this._lockfileDebounce);
          this._lockfileDebounce = setTimeout(() => {
            void this.pushState();
            // Catch an EXTERNAL daemon restart onto a new port. Our own start/restart/stop handlers
            // already fire _mcpChanged, so skip while we are the one (re)starting. An external restart
            // also loses the daemon's in-memory creds — re-deliver them FIRST (push-then-sync), so the
            // daemon has creds before VS Code reconnects on the (possibly new) port.
            if (!this._daemonStarting) {
              void (async () => { await this._pushDaemonCredsIfNeeded(); await this._syncMcpDefinition(); await this._warnOnDaemonConfigMismatch(); })();
            }
          }, 250);
        }
      });
      this._lockfileWatcher.on('error', () => { /* transient FS errors — ignore */ });
    } catch { /* configDir doesn't exist yet — re-initialized after first daemon start */ }
    // Seed the last-known port WITHOUT firing, so _syncMcpDefinition only fires on a real change.
    try {
      const s = await this._daemonManager?.getDaemonStatus();
      this._lastMcpPort = s?.running ? (s.port ?? null) : null;
    } catch { /* best-effort */ }
  }

  /**
   * Re-provision the MCP server definition (registration.ts reads the live lockfile port) IFF the
   * daemon's HTTP port changed since VS Code last provisioned it — so an external daemon restart
   * onto a new ephemeral port is picked up instead of leaving VS Code on a stale URI. Records the
   * current port; best-effort (never throws).
   */
  private async _syncMcpDefinition(): Promise<void> {
    try {
      const s = await this._daemonManager?.getDaemonStatus();
      const port = s?.running ? (s.port ?? null) : null;
      if (port !== this._lastMcpPort) {
        this._lastMcpPort = port;
        this._mcpChanged?.fire();
      }
    } catch { /* best-effort */ }
  }

  /** Fire _mcpChanged for a KNOWN daemon lifecycle change (our start/restart/stop, authMode change),
   *  recording the current port so the detect-mode _syncMcpDefinition() does not then re-fire. */
  private async _fireMcpChanged(): Promise<void> {
    try { const s = await this._daemonManager?.getDaemonStatus(); this._lastMcpPort = s?.running ? (s.port ?? null) : null; }
    catch { /* best-effort — still fire below */ }
    this._mcpChanged?.fire();
  }

  /**
   * Transport settings (authMode / httpClient / sessionCache / browserIdleParkMinutes) are injected
   * into the daemon env at spawn time (buildDaemonEnv / auto-config), so a running
   * daemon must be restarted for the change to take effect. Shared by the webview
   * setting:change handler AND extension.ts's onDidChangeConfiguration so settings.json
   * / Settings-UI edits behave identically to dashboard edits.
   */
  async applyTransportSettingChange(): Promise<void> {
    const dm = this._daemonManager;
    if (!dm) {
      // No daemon manager wired → still re-provision for a stdio server.
      await this._fireMcpChanged();
      return;
    }
    const status = await dm.getDaemonStatus();
    if (status?.running) {
      // Daemon mode: restart so the new AIRTABLE_* transport env re-injects.
      // Guard the lockfile watcher against our own restart so it does not double-fire
      // (cleared in finally); _fireMcpChanged records the port so the watcher's detect
      // path also finds no change.
      this._daemonStarting = true;
      let credentialDeliveryFailed = false;
      try {
        await dm.restartDaemon();
        // Fresh daemon is creds-free in env by design — deliver byo/direct-login
        // creds over the endpoint so the new auth mode has what it needs.
        const pushed = await this._pushDaemonCredsIfNeeded();
        if (!pushed) {
          void vscode.window.showWarningMessage('Transport settings changed and the daemon restarted, but its credentials could not be updated — restart the daemon to apply them.');
          credentialDeliveryFailed = true;
        }
        // The restart may have changed the port — re-query the definition provider
        // so VS Code rebuilds the HTTP URI from the current daemon.lock.
        await this._fireMcpChanged();
      } catch (err) {
        void vscode.window.showErrorMessage(`Daemon restart failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      } finally {
        this._daemonStarting = false;
      }
      if (credentialDeliveryFailed) {
        throw new Error('Transport settings changed, but restarted-daemon credentials could not be updated');
      }
      return;
    }
    // No-daemon (stdio) mode: no daemon to restart — re-provision the MCP servers so VS Code
    // respawns the stdio server with the fresh env.
    await this._fireMcpChanged();
  }

  async applyConfigurationSideEffect(
    key: ConfigurationSideEffectKey,
  ): Promise<void> {
    const current = this.settingEffects.get(key);
    if (current) return current;

    const running = this.runEffectUntilSettled(key).finally(() => {
      setTimeout(() => {
        if (this.settingEffects.get(key) === running) {
          this.settingEffects.delete(key);
        }
      }, 0);
    });
    this.settingEffects.set(key, running);
    return running;
  }

  /** The value of the setting behind `key` right now (what an effect for it acts on). */
  private configurationEffectValue(key: ConfigurationSideEffectKey): unknown {
    const settings = getSettings();
    switch (key) {
      case 'auth.autoRefresh': return settings.auth.autoRefresh;
      case 'auth.refreshIntervalHours': return settings.auth.refreshIntervalHours;
      case 'mcp.serverSource': return settings.mcp.serverSource;
      case 'mcp.authMode': return settings.mcp.authMode;
      case 'mcp.httpClient': return settings.mcp.httpClient;
      case 'mcp.sessionCache': return settings.mcp.sessionCache;
      case 'mcp.browserIdleParkMinutes': return settings.mcp.browserIdleParkMinutes;
      case 'mcp.persistCredentials': return settings.mcp.persistCredentials;
      case 'debug.enabled': return settings.debug.enabled;
      case 'debug.bufferSize': return settings.debug.bufferSize;
    }
  }

  /**
   * One effect per key at a time (the dashboard handler and onDidChangeConfiguration both fire it), but a
   * call that joins one in flight must not lose its newer value: when an effect finishes, run it again if
   * the setting no longer holds what it acted on, until they agree. Without this, switching "Keep
   * credentials" on and quickly off left the credentials stored, and an authMode changed during a daemon
   * restart was never applied. Bounded, in case something keeps flipping the setting.
   */
  private async runEffectUntilSettled(key: ConfigurationSideEffectKey): Promise<void> {
    for (let run = 0; run < 5; run++) {
      const acted = this.configurationEffectValue(key);
      await this.performConfigurationSideEffect(key);
      if (Object.is(this.configurationEffectValue(key), acted)) return;
    }
  }

  private async performConfigurationSideEffect(
    key: ConfigurationSideEffectKey,
  ): Promise<void> {
    switch (key) {
      case 'auth.autoRefresh':
      case 'auth.refreshIntervalHours':
        await this.authManager?.restartAutoRefresh();
        return;
      case 'mcp.serverSource':
        await this.rewriteConfiguredIdeMcpEntries();
        return;
      case 'mcp.sessionCache':
        // Unlike mcp.httpClient, this key also rewrites the entries we wrote for other clients first: an entry
        // written before the switch was turned on lacks AIRTABLE_SESSION_CACHE, and a client that starts the daemon
        // from it starts it without the switch, and a daemon without the switch removes the saved session at its start.
        // A failing client is reported and skipped (settleByClient), as for mcp.serverSource; it never stops the restart.
        await this.rewriteConfiguredIdeMcpEntries();
        await this.applyTransportSettingChange();
        return;
      case 'mcp.authMode':
      case 'mcp.httpClient':
      case 'mcp.browserIdleParkMinutes':
        await this.applyTransportSettingChange();
        return;
      case 'mcp.persistCredentials':
        await this.applyPersistCredentialsChange();
        return;
      case 'debug.enabled':
        if (this._debugCollector) {
          this._debugCollector.enabled = getSettings().debug.enabled;
        }
        return;
      case 'debug.bufferSize':
        this._debugCollector?.resize(getSettings().debug.bufferSize);
        return;
    }
  }

  /**
   * When running the daemon transport with a credential-based auth mode
   * (byo / direct-login), push the stored credentials to the running daemon
   * over its bearer-authenticated /daemon/auth-credentials endpoint. The daemon
   * deliberately gets no creds in its env or on disk — this endpoint is the ONLY
   * channel. Fully best-effort: every await is guarded and nothing throws to the
   * webview. No secret value is ever logged.
   */
  private async _pushDaemonCredsIfNeeded(opts?: { userInitiated?: boolean }): Promise<boolean> {
    return (await this._pushDaemonCreds(undefined, opts)) !== 'failed';
  }

  /**
   * The push behind `_pushDaemonCredsIfNeeded`, saying what happened:
   *   'pushed'  — a healthy daemon took the credentials,
   *   'skipped' — nothing was sent (no healthy daemon, no byo/direct-login, no stored credentials),
   *   'failed'  — a push was attempted and not confirmed,
   *   'store-uncleared' — a `persist:false` push was delivered but the daemon could not delete its
   *               stored copy (the caller falls back to the bundled `credentials clear`),
   *   'daemon-too-old' — a push that carried `persist` came back without a `persisted` field: the daemon
   *               predates the feature and neither saved nor deleted anything.
   *
   * `persist` is the "Keep credentials for the daemon" instruction sent with the credentials: left
   * undefined it follows the setting (ON → `persist: true` on every push, so the stored copy follows a
   * changed password; OFF → no `persist` key at all, so a copy the user saved with the server's own CLI
   * is never deleted by the extension). Only turning the setting off passes `false` explicitly.
   *
   * `opts.userInitiated` is true ONLY for a push that is the direct result of a person saving
   * credentials (the two save handlers). Every automatic push (activation, lockfile watch, visibility,
   * daemon start, transport/persist setting changes) leaves it off: the daemon re-arms its
   * login-attempt limit on a user-initiated save, and each daemon restart must not reset it.
   */
  private async _pushDaemonCreds(
    persist?: boolean,
    opts?: { userInitiated?: boolean },
  ): Promise<'pushed' | 'skipped' | 'failed' | 'store-uncleared' | 'daemon-too-old'> {
    try {
      const settings = getSettings();
      const authMode = settings.mcp.authMode;
      // Nothing to push in these cases.
      if (!settings.mcp.useDaemon) return 'skipped';
      if (authMode !== 'byo' && authMode !== 'direct-login') return 'skipped';

      const dm = this._daemonManager;
      const am = this.authManager;
      if (!dm || !am) return 'skipped';

      // Only push to a daemon that is actually up AND healthy. Pushing to a still-starting daemon
      // is pointless, and — critically — must never itself cause a spawn: this runs from the
      // lockfile watcher, so a spawn here would rewrite the lockfile and re-fire the watcher.
      const status = await dm.getDaemonStatus();
      if (!status.running || !status.healthy) return 'skipped';

      const wantPersist = persist ?? (settings.mcp.persistCredentials ? true : undefined);
      const persistField = wantPersist === undefined ? {} : { persist: wantPersist };

      const pushOpts = { userInitiated: opts?.userInitiated === true };
      let result: { delivered: boolean; storeError?: string };
      if (authMode === 'byo') {
        const cookie = await am.getCookie();
        // A missing or blank cookie is not a set the daemon accepts (400): nothing to push.
        if (!cookie || !cookie.trim()) return 'skipped';
        // CSRF is auto-scraped server-side from the cookie's session — not stored/sent here.
        // false ONLY when a real push failed.
        result = await dm.pushAuthCredentialsDetailed({ authMode, cookie, ...persistField }, pushOpts);
      } else {
        // { ensureDaemon: false }: we already confirmed the daemon is healthy above; never let the
        // credential read spawn one (that is the runaway-loop trigger).
        const creds = await am.getCredentials({ ensureDaemon: false });
        // Email AND password, both non-blank, or no push at all (the daemon answers 400 otherwise and an
        // earlier daemon would have replaced its credentials with nothing).
        if (!creds || !creds.email?.trim() || !creds.password?.trim()) return 'skipped';
        result = await dm.pushAuthCredentialsDetailed({
          authMode,
          email: creds.email,
          password: creds.password,
          ...(creds.otpSecret?.trim() ? { totpSecret: creds.otpSecret } : {}),
          ...persistField,
        }, pushOpts);
      }
      if (!result.delivered) return 'failed';
      if (result.storeError === DAEMON_TOO_OLD_FOR_STORE) {
        if (wantPersist === true) await this._warnOldDaemonCannotPersist(dm);
        return 'daemon-too-old';
      }
      return result.storeError !== undefined ? 'store-uncleared' : 'pushed';
    } catch (err) {
      // An unexpected throw means delivery could NOT be confirmed — report it as a failure so the
      // explicit-action callers (saveCookie/saveCredentials/authMode change) can warn the user. The
      // background callers (`void this._pushDaemonCredsIfNeeded()`) ignore the return, so this never
      // adds noise there. Log the error (message only — the secret payload is never logged, here or
      // in pushAuthCredentials) for diagnosis.
      console.warn('[DashboardProvider] credential push threw:', err instanceof Error ? err.message : 'unknown error');
      return 'failed';
    }
  }

  private _oldDaemonStoreWarned = false;

  /**
   * "Keep credentials for the daemon" is on and the daemon answered like one that predates it: nothing
   * was saved. A daemon older than the bundled server is about to be restarted (or the user is offered
   * the restart) by the update path, which makes the next push carry the setting; say nothing then.
   * Otherwise ONE warning per extension-host session. Never throws.
   */
  private async _warnOldDaemonCannotPersist(dm: DaemonManager): Promise<void> {
    try {
      if (this._oldDaemonStoreWarned) return;
      if (getSettings().mcp.serverSource === 'bundled') {
        const health = await dm.getDaemonHealth();
        if (dm.staleRestartPending(health, await this.readBundledMcpVersion())) return;
      }
      this._oldDaemonStoreWarned = true;
      void Promise.resolve(vscode.window.showWarningMessage(
        "The running Airtable MCP daemon is an older version and cannot save credentials to the operating system's secret store. Restart the daemon to apply this setting.",
        'Restart daemon',
      )).then(async (choice) => {
        if (choice !== 'Restart daemon') return;
        try { await dm.restartDaemon(); } catch (err) {
          vscode.window.showErrorMessage(`Daemon restart failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    } catch (err) {
      console.warn('[DashboardProvider] old-daemon store check failed:', err instanceof Error ? err.message : 'unknown error');
    }
  }

  /**
   * "Keep credentials for the daemon" was switched (from the dashboard or settings.json).
   *   ON : hand the running daemon the credentials now, with `persist: true`. No daemon: nothing to do
   *        until one appears (its first push carries `persist: true`).
   *   OFF: the stored copy must go, daemon or not. A healthy daemon is told with `persist: false`
   *        alongside the credentials it still needs. When that could not be done (no healthy daemon,
   *        nothing to push, or the push failed) the bundled `credentials clear` removes the copy
   *        instead. Never both: the CLI also tells a running daemon to forget what it holds.
   */
  async applyPersistCredentialsChange(): Promise<void> {
    if (getSettings().mcp.persistCredentials) {
      if (await this._pushDaemonCreds() === 'failed') {
        void vscode.window.showWarningMessage(
          'Keep credentials for the daemon is on, but the running daemon did not accept the credentials, so nothing was saved to the secret store yet. Restart the daemon to apply it.',
        );
      }
      return;
    }
    if (await this._pushDaemonCreds(false) === 'pushed') return;
    await clearStoredCredentialsOrWarn({
      extensionPath: this.context.extensionPath,
      configDir: path.join(os.homedir(), '.airtable-user-mcp'),
    });
  }

  /**
   * After the keychain credentials are cleared in a daemon + byo/direct-login
   * setup, the running daemon still holds the injected credentials in memory —
   * only a restart drops them.
   *
   * The implementation lives on AuthManager so that every credential-clearing
   * path (this provider's narrow "clear cookie" action AND both logout entry
   * points, which route through `AuthManager.logout()`) shares ONE drop. Kept as
   * a thin wrapper for the non-logout call sites.
   */
  private async _restartDaemonAfterCredClear(): Promise<void> {
    await this.authManager?.dropDaemonCredentials();
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview')],
    };
    webviewView.webview.html = getWebviewHtml(webviewView.webview, this.context);
    webviewView.webview.onDidReceiveMessage(input => {
      void this.handleIncomingMessage(input);
    });
    // Re-sync when the sidebar is re-opened — daemon/tunnel/auth state may
    // have changed while the view was hidden and no watcher fired since.
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        void this.pushState();
        // An externally-restarted daemon (CLI/OS) loses its in-memory creds and may be on a new
        // port — re-deliver creds FIRST, then re-provision the MCP def if the port changed, so the
        // daemon has creds before the definition is re-provisioned. Best-effort.
        void (async () => { await this._pushDaemonCredsIfNeeded(); await this._syncMcpDefinition(); })();
      }
    });
  }

  private async handleIncomingMessage(input: unknown): Promise<void> {
    const parsed = parseWebviewMessage(input);
    if (!parsed.ok) {
      this._debugCollector?.trace('ext', 'webview', 'webview:message_rejected', {
        type: parsed.type ?? 'unknown',
        reason: parsed.reason,
      });
      return;
    }

    await this.handleMessage(parsed.value);
  }

  private async handleMessage(msg: WebviewMessage): Promise<void> {
    this._debugCollector?.trace('ext', 'webview', 'webview:message_in', {
      type: msg.type,
    });
    if (msg.type === 'ready') {
      await this.pushState();
      // An externally-restarted daemon (CLI/OS) loses its in-memory creds and may be on a new
      // port — re-deliver creds FIRST, then re-provision the MCP def if the port changed, so the
      // daemon has creds before the definition is re-provisioned. Best-effort.
      void (async () => { await this._pushDaemonCredsIfNeeded(); await this._syncMcpDefinition(); })();
      return;
    }
    if (msg.type === 'action:refresh') {
      await this.pushState();
      this.postResult(msg.id, true);
      return;
    }
    if (msg.type === 'action:setupIde') {
      try {
        const serverPath = getBundledServerPath(this.context);
        const serverEntry = getServerEntry(this.context);
        const settings = getSettings();
        const caps = IDE_CONFIGS[msg.ideId].capabilities;
        // The one place the user points at a client: an entry they wrote may be replaced, after asking.
        let replaceForeign = false;
        if (caps.includes('mcp') && await hasForeignMcpEntry(msg.ideId)) {
          const choice = await vscode.window.showWarningMessage(
            `Replace the airtable-user-mcp entry you wrote in ${IDE_CONFIGS[msg.ideId].label}?`,
            { modal: true },
            'Replace',
          );
          if (choice !== 'Replace') {
            this.postResult(msg.id, false, 'Cancelled', true);
            return;
          }
          replaceForeign = true;
        }
        if (caps.includes('mcp')) {
          if (replaceForeign) await configureMcpForIde(msg.ideId, serverPath, serverEntry, undefined, { replaceForeign: true });
          else await configureMcpForIde(msg.ideId, serverPath, serverEntry);
        }
        if (caps.includes('lsp')) await configureLspForIde(msg.ideId);
        await installSkill(settings.ai.installScope, await skillEnv(this.context));
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        vscode.window.showErrorMessage(`Setup failed for ${msg.ideId}: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:setupAll') {
      try {
        const serverPath = getBundledServerPath(this.context);
        const serverEntry = getServerEntry(this.context);
        const settings = getSettings();
        const statuses = await getAllIdeStatuses();
        const detected = statuses.filter(s => s.detected);
        const skipped = new Set<string>();
        // One client's bad config file fails that client only: the rest, the skill and the state push still run.
        const { failed } = await settleByClient(detected, async s => {
          // An MCP entry the user wrote is a working setup of theirs: Setup all leaves it byte for
          // byte. Their client's LSP entry is still ours to set up (OpenCode).
          const theirs = await hasForeignMcpEntry(s.ideId);
          if (theirs) skipped.add(s.ideId);
          const caps = IDE_CONFIGS[s.ideId].capabilities;
          if (caps.includes('mcp') && !theirs) await configureMcpForIde(s.ideId, serverPath, serverEntry);
          if (caps.includes('lsp')) await configureLspForIde(s.ideId);
        });
        this.traceClientFailures('setup_all', failed);
        // Once, not per IDE: every client reads the same skill folders.
        await installSkill(settings.ai.installScope, await skillEnv(this.context));
        await this.pushState();
        const warning = warnClientFailures(failed);
        const note = alreadyConfiguredNote(detected.filter(s => skipped.has(s.ideId)));
        if (note) void vscode.window.showInformationMessage(`Airtable Formula: ${note}`);
        this.postResult(msg.id, warning === undefined, warning);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:installSkill') {
      try {
        const { written, failed, noWorkspace } = await installSkill(getSettings().ai.installScope, await skillEnv(this.context));
        if (written.length) void vscode.window.showInformationMessage(`Airtable Formula: AI skill installed in ${folderList(written)}`);
        const warning = warnSkillProblems(failed, noWorkspace);
        await this.pushState();
        this.postResult(msg.id, warning === undefined, warning);
      } catch (err) {
        vscode.window.showErrorMessage(`AI skill install failed: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:removeSkill') {
      try {
        const scope = getSettings().ai.installScope;
        const env = await skillEnv(this.context);
        // Project scope with no folder open has nothing to remove; answering "removed" would be a lie.
        const noWorkspace = scope === 'project' && env.workspaceRoot === null;
        const { removed, failed } = noWorkspace ? { removed: [], failed: [] } : await removeSkill(scope, env);
        if (removed.length) void vscode.window.showInformationMessage(`Airtable Formula: AI skill removed from ${folderList(removed)}`);
        const warning = warnSkillProblems(failed, noWorkspace || undefined);
        await this.pushState();
        this.postResult(msg.id, warning === undefined, warning);
      } catch (err) {
        vscode.window.showErrorMessage(`AI skill removal failed: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:unconfigureIde') {
      try {
        const caps = IDE_CONFIGS[msg.ideId].capabilities;
        // Removing an entry the user wrote takes their own setup away: ask, as Set up does.
        if (caps.includes('mcp') && await hasForeignMcpEntry(msg.ideId)) {
          const choice = await vscode.window.showWarningMessage(
            `Remove the airtable-user-mcp entry you wrote in ${IDE_CONFIGS[msg.ideId].label}?`,
            { modal: true },
            'Remove',
          );
          if (choice !== 'Remove') {
            this.postResult(msg.id, false, 'Cancelled', true);
            return;
          }
        }
        if (caps.includes('mcp')) await unconfigureMcpForIde(msg.ideId);
        if (caps.includes('lsp')) await unconfigureLspForIde(msg.ideId);
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        vscode.window.showErrorMessage(`Unconfigure failed for ${msg.ideId}: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:saveCredentials') {
      try {
        await this.authManager?.saveCredentials(msg.email, msg.password, msg.otpSecret || undefined);
        // If in a daemon + byo/direct-login setup, deliver the fresh creds to the
        // running daemon over its endpoint (never env/disk). Best-effort. A person just saved
        // these, so this push (and only this kind of push) may lift the daemon's login-attempt limit.
        const pushed = await this._pushDaemonCredsIfNeeded({ userInitiated: true });
        await this.pushState();
        if (!pushed) {
          vscode.window.showWarningMessage('Credentials saved to the keychain, but the running daemon could not be updated — restart the daemon to apply them.');
        }
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'auth:saveCookie') {
      if (!this.authManager) {
        this.postResult(msg.id, false, AUTH_UNAVAILABLE_ERROR);
        return;
      }
      try {
        // CSRF is auto-scraped server-side from the cookie's authed session, so it's not collected here.
        await this.authManager.saveCookie(msg.cookie);
        const pushed = await this._pushDaemonCredsIfNeeded({ userInitiated: true });
        await this.pushState();
        if (!pushed) {
          // Cookie is safely in the keychain, but the running daemon didn't take it.
          vscode.window.showWarningMessage('Cookie saved to the keychain, but the running daemon could not be updated — restart the daemon to apply it.');
        } else {
          // Confirm the save — never echo the cookie value.
          vscode.window.showInformationMessage('Airtable session cookie saved to the keychain.');
        }
        this.postResult(msg.id, true);
      } catch {
        console.warn('[DashboardProvider] saveCookie failed');
        vscode.window.showErrorMessage(SAVE_COOKIE_ERROR);
        this.postResult(msg.id, false, SAVE_COOKIE_ERROR);
      }
      return;
    }
    if (msg.type === 'auth:clearCookie') {
      if (!this.authManager) {
        this.postResult(msg.id, false, AUTH_UNAVAILABLE_ERROR);
        return;
      }
      let failed = false;
      try {
        await this.authManager.clearCookie();
        // Drop the daemon's in-memory copy of the (now-cleared) cookie.
        await this._restartDaemonAfterCredClear();
      } catch {
        failed = true;
        console.warn('[DashboardProvider] clearCookie failed');
        vscode.window.showErrorMessage(CLEAR_COOKIE_ERROR);
      }
      try {
        await this.pushState();
      } catch {
        if (!failed) {
          console.warn('[DashboardProvider] clearCookie state refresh failed');
          vscode.window.showErrorMessage(CLEAR_COOKIE_ERROR);
        }
        failed = true;
      }
      this.postResult(msg.id, !failed, failed ? CLEAR_COOKIE_ERROR : undefined);
      return;
    }
    if (msg.type === 'action:login') {
      try {
        await this.authManager?.login();
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:logout') {
      try {
        const confirm = await vscode.window.showWarningMessage(
          'This will clear your Airtable browser session and any stored credentials. You\'ll need to log in again.',
          { modal: true },
          'Logout',
        );
        if (confirm === 'Logout') {
          // logout() itself releases the daemon's browser session and drops its
          // in-memory creds — the single logout path both entry points share.
          const result = await this.authManager!.logout();
          await this.pushState();
          if (!result.daemonSessionDropped) {
            vscode.window.showWarningMessage(
              'Logged out locally, but the background MCP service could not be confirmed stopped — it may still be serving your Airtable session. Stop or restart the daemon from the Setup tab.',
            );
          }
          this.postResult(msg.id, true);
        } else {
          // User dismissed the modal — surface that so the webview doesn't
          // flip into a "logged out" state on a no-op.
          this.postResult(msg.id, false, 'Cancelled');
        }
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:manualLogin') {
      try {
        await this.authManager!.manualLogin();
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:status') {
      try {
        await this.authManager?.checkSession();
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:install-browser') {
      try {
        await this.authManager?.downloadBrowser();
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:removeBrowser') {
      try {
        await this.authManager?.removeDownloadedBrowser();
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:openLink') {
      try {
        await vscode.env.openExternal(vscode.Uri.parse(WEBVIEW_LINKS[msg.link]));
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:openIdeDocs') {
      try {
        // A fixed host URL from the client table: the webview only names the id.
        await vscode.env.openExternal(vscode.Uri.parse(IDE_CONFIGS[msg.ideId].docsUrl));
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:openStoragePath') {
      try {
        const inventory = await this._computeStorageInventory();
        const entry = inventory.find(candidate => candidate.id === msg.entryId);
        if (!entry?.exists) {
          this.postResult(msg.id, false, 'Storage entry is unavailable');
          return;
        }
        await vscode.env.openExternal(vscode.Uri.file(entry.path));
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:openToolConfig') {
      try {
        await this.toolProfileManager?.openConfigFile();
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:debug.startSession') {
      this._debugCollector?.startSession();
      await this.pushState();
      this.postResult(msg.id, true);
      return;
    }
    if (msg.type === 'action:debug.stopAndExport') {
      const session = this._debugCollector?.stopSession() ?? null;
      const extVersion = String((this.context.extension.packageJSON as { version?: string }).version ?? '0.0.0');
      if (this._debugCollector) {
        const uri = await exportDebugLog(this._debugCollector, session, extVersion, getSettings().debug.bufferSize);
        if (uri) {
          const doc = await vscode.workspace.openTextDocument(uri);
          await vscode.window.showTextDocument(doc);
        }
      }
      await this.pushState();
      this.postResult(msg.id, true);
      return;
    }
    if (msg.type === 'action:debug.export') {
      const extVersion = String((this.context.extension.packageJSON as { version?: string }).version ?? '0.0.0');
      if (this._debugCollector) {
        const uri = await exportDebugLog(this._debugCollector, null, extVersion, getSettings().debug.bufferSize);
        if (uri) {
          const doc = await vscode.workspace.openTextDocument(uri);
          await vscode.window.showTextDocument(doc);
        }
      }
      await this.pushState();
      this.postResult(msg.id, true);
      return;
    }
    if (msg.type === 'action:selectCustomBrowser') {
      try {
        const filters: Record<string, string[]> = process.platform === 'win32'
          ? { 'Executables': ['exe'] }
          : process.platform === 'darwin'
            ? { 'Applications': ['app'] }
            : {};

        const result = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          filters,
          title: 'Select a Chromium-based browser',
        });

        if (result?.[0]) {
          const browser = resolveCustomBrowserExecutable(result[0].fsPath);
          if (!browser) {
            void vscode.window.showWarningMessage('Only Chromium-based browsers are supported (Chrome, Edge, Chromium, Brave).');
            this.postResult(msg.id, false, 'Unsupported browser executable');
            return;
          }

          const choice: HostBrowserChoice = {
            mode: 'custom',
            channel: browser.channel,
            executablePath: browser.executablePath,
            label: browser.label,
          };
          const cfg = vscode.workspace.getConfiguration('airtableFormula');
          await cfg.update('auth.browserChoice', choice, vscode.ConfigurationTarget.Global);
          this.authManager?.refreshBrowserDetection();
          await this.rewriteConfiguredIdeMcpEntries();
          await this.pushState();
        }
        this.postResult(msg.id, result?.[0] !== undefined, result?.[0] ? undefined : 'Cancelled', result?.[0] ? undefined : true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:setBrowserChoice') {
      try {
        let choice: HostBrowserChoice;
        if (msg.choice.mode === 'auto') {
          choice = { mode: 'auto' };
        } else {
          const downloadedPath = this.authManager?.getDownloadedBrowserExecutablePath();
          const browsers = detectAllBrowsers(downloadedPath);
          const selected = browsers.find(
            browser => browser.found && browser.id === msg.choice.browserId,
          );
          if (!selected?.found) {
            this.postResult(msg.id, false, 'Selected browser is no longer available');
            return;
          }
          choice = {
            mode: 'custom',
            channel: selected.channel,
            executablePath: selected.executablePath,
            label: selected.label,
            detectedId: selected.id,
          };
        }
        const cfg = vscode.workspace.getConfiguration('airtableFormula');
        await cfg.update('auth.browserChoice', choice, vscode.ConfigurationTarget.Global);
        this.authManager?.refreshBrowserDetection();
        await this.rewriteConfiguredIdeMcpEntries();
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }
    if (msg.type === 'action:backupSession') {
      try {
        const { backupSession } = await import('../mcp/session-backup.js');
        const date = new Date().toISOString().slice(0, 10);
        const dest = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(`airtable-session-backup-${date}.zip`),
          filters: { 'Zip Archives': ['zip'] },
        });
        if (!dest) { this.postResult(msg.id, true); return; }

        const password = await vscode.window.showInputBox({
          prompt: 'Enter a password to encrypt the backup (leave empty for unencrypted)',
          password: true,
        });

        await backupSession(dest.fsPath, password || undefined);
        vscode.window.showInformationMessage(`Session backed up to ${dest.fsPath}`);
        this.postResult(msg.id, true);
      } catch (err) {
        vscode.window.showErrorMessage(`Backup failed: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'action:restoreSession') {
      try {
        const { restoreSession, isEncryptedBackupFile } = await import('../mcp/session-backup.js');
        const files = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          filters: { 'Zip Archives': ['zip'] },
        });
        if (!files?.[0]) { this.postResult(msg.id, true); return; }

        let password: string | undefined;
        if (await isEncryptedBackupFile(files[0].fsPath)) {
          password = await vscode.window.showInputBox({
            prompt: 'Enter the backup password',
            password: true,
          });
          if (password === undefined) { this.postResult(msg.id, true); return; }
        }

        const confirm = await vscode.window.showWarningMessage(
          'This will replace your current session data. Continue?',
          { modal: true },
          'Restore',
        );
        if (confirm !== 'Restore') { this.postResult(msg.id, true); return; }

        await restoreSession(files[0].fsPath, password);

        const { secureDirectory } = await import('../mcp/secure-permissions.js');
        const osMod = await import('os');
        const pathMod = await import('path');
        await secureDirectory(pathMod.join(osMod.homedir(), '.airtable-user-mcp'));
        await this.authManager?.checkSession();

        vscode.window.showInformationMessage('Session restored successfully');
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        vscode.window.showErrorMessage(`Restore failed: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'setting:change') {
      try {
        const { change } = msg;
        if (change.key === 'mcp.toolProfile') {
          if (!this.toolProfileManager) {
            throw new Error('Tool profile manager is unavailable');
          }
          await this.toolProfileManager.setProfile(change.value);
        } else if (change.key === 'mcp.category') {
          if (!this.toolProfileManager) {
            throw new Error('Tool profile manager is unavailable');
          }
          await this.toolProfileManager.toggleCategory(change.category, change.value);
        } else {
          await updateWebviewSetting(change);
        }

        const sideEffectKey = this.configurationSideEffectKey(change.key);
        if (sideEffectKey) {
          await this.applyConfigurationSideEffect(sideEffectKey);
        }
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (msg.type === 'tunnel:set-ngrok-authtoken') {
      try {
        await this.context.secrets.store('airtable-formula.ngrok.authtoken', msg.authtoken);
        this.postResult(msg.id, true);
      } catch (err) { this.postResult(msg.id, false, String(err)); }
      return;
    }

    if (msg.type === 'tunnel:enable') {
      try {
        const status = await this._daemonManager?.getDaemonStatus();
        if (!status?.running || !status.port || !status.bearerToken) {
          void vscode.window.showErrorMessage('Cannot enable tunnel: daemon is not running. Start the daemon first via the Setup tab.');
          this.postResult(msg.id, false, 'Daemon not running');
          return;
        }
        // For ngrok: store the authtoken when provided inline, then read it back from SecretStorage.
        // This ensures store-then-use is atomic within the same handler (fixes T-07-21 race condition).
        let authtoken: string | undefined = msg.authtoken;
        if (msg.provider === 'ngrok') {
          if (authtoken) {
            await this.context.secrets.store('airtable-formula.ngrok.authtoken', authtoken);
          } else {
            authtoken = await this.context.secrets.get('airtable-formula.ngrok.authtoken') ?? undefined;
          }
        }

        // cf-named with an explicit hostname: run named-create FIRST. The
        // daemon's enable-tunnel starts from the on-disk YAML, so without
        // this pre-step a changed hostname would be silently ignored and the
        // old one kept serving. named-create is idempotent for the same
        // hostname and reconfigures (route dns + YAML rewrite) for a new one.
        if (msg.provider === 'cf-named' && msg.domain) {
          try {
            const createResp = await fetch(`http://127.0.0.1:${status.port}/daemon/tunnel/named-create`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${status.bearerToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ hostname: msg.domain }),
              signal: AbortSignal.timeout(60_000),
            });
            if (!createResp.ok) {
              const b = await createResp.json().catch(() => ({})) as Record<string, unknown>;
              const createErr = typeof b.error === 'string' ? b.error : `HTTP ${createResp.status}`;
              if (/not installed|login required|cert/i.test(createErr)) {
                // First-time setup missing — fall through; enable-tunnel's
                // error path routes into the full setup wizard below.
              } else {
                // Real failure (e.g. DNS route rejected). Abort rather than
                // silently starting the tunnel on the previous hostname.
                void vscode.window.showErrorMessage(`Tunnel hostname configuration failed: ${createErr}`);
                this.postResult(msg.id, false, createErr);
                await this.pushState();
                return;
              }
            }
          } catch { /* daemon unreachable — the enable call below surfaces it */ }
        }

        const enableResp = await fetch(`http://127.0.0.1:${status.port}/daemon/enable-tunnel`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${status.bearerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ provider: msg.provider, authtoken, domain: msg.domain }),
        });

        if (!enableResp.ok) {
          const body = await enableResp.json().catch(() => ({})) as Record<string, unknown>;
          const errMsg = typeof body.error === 'string' ? body.error : `HTTP ${enableResp.status}`;
          const action = body.action as { kind?: string } | undefined;

          if (body.needsInstall === true) {
            // cloudflared binary missing — offer to auto-download, then retry
            const choice = await vscode.window.showErrorMessage(
              `Tunnel binary not found: ${errMsg}`,
              'Download cloudflared',
              'Cancel',
            );
            if (choice === 'Download cloudflared') {
              await this._installCloudflared(status, msg);
            } else {
              this.postResult(msg.id, false, errMsg);
            }
          } else if (msg.provider === 'cf-named' && (action?.kind === 'run-command' || action?.kind === 'cf-named-setup')) {
            // Named tunnel needs login and/or create — run the full setup flow then retry
            await this._ensureCfNamedSetup(status, msg);
          } else {
            void vscode.window.showErrorMessage(`Tunnel enable failed: ${errMsg}`);
            this.postResult(msg.id, false, errMsg);
          }
          await this.pushState();
          return;
        }

        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        void vscode.window.showErrorMessage(`Tunnel enable failed: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'tunnel:disable') {
      try {
        const status = await this._daemonManager?.getDaemonStatus();
        if (status?.running && status.port && status.bearerToken) {
          await fetch(`http://127.0.0.1:${status.port}/daemon/disable-tunnel`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${status.bearerToken}` },
          });
        }
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) { this.postResult(msg.id, false, String(err)); }
      return;
    }

    if (msg.type === 'daemon:start' || msg.type === 'daemon:restart') {
      // Fire-and-forget: push a "starting" state immediately so the UI shows
      // feedback, then run ensureDaemon in the background (can take ~15s).
      this._daemonStarting = true;
      void this.pushState();
      const dm = this._daemonManager;
      if (dm) {
        this.postResult(msg.id, true);
        // Start = attach-if-healthy (idempotent, reuses a running daemon); Restart = force stop+respawn.
        // Previously both routed through restartDaemon(), so pressing Start killed a healthy
        // daemon and respawned it on a new port — the reported "forgets the running process" bug.
        (msg.type === 'daemon:restart' ? dm.restartDaemon() : dm.ensureDaemon())
          // A freshly (re)started daemon is spawned creds-free by design; in byo/direct-login
          // mode it needs the keychain creds delivered over its endpoint, or every tool call fails.
          // A (re)start with an ephemeral daemonPort (default 0) yields a NEW port —
          // fire mcpChanged so VS Code re-queries the definition provider and rebuilds
          // the HTTP URI from the current daemon.lock, instead of keeping the stale one.
          .then(async () => { this._daemonStarting = false; void this._initLockfileWatch(); await this._pushDaemonCredsIfNeeded(); await this._warnOnDaemonConfigMismatch(); await this._fireMcpChanged(); return this.pushState(); })
          .catch(err => {
            this._daemonStarting = false;
            vscode.window.showErrorMessage(`Daemon start failed: ${err instanceof Error ? err.message : String(err)}`);
            void this.pushState();
          });
      } else {
        this._daemonStarting = false;
        void this.pushState();
        this.postResult(msg.id, false, 'Daemon manager unavailable');
      }
      return;
    }

    if (msg.type === 'daemon:stop') {
      // Clear any in-flight (possibly stuck) start so the UI doesn't keep
      // showing "Starting…/running" after a Stop — that's what makes Stop look
      // like it did nothing / acted like a restart.
      this._daemonStarting = false;
      try {
        // forceStop: graceful stop + OWNERSHIP-SCOPED sweep of orphaned daemons / stray profile
        // browsers the lockfile can't see (otherwise "Stop" is a no-op when the
        // lock is missing and a browser keeps holding the profile). Processes that
        // cannot be attributed to this install are left alive and reported.
        const result = await this._daemonManager?.forceStop();
        await this.pushState();
        // Fail-safe reporting: whatever the stop outcome, tell the user which daemon-like
        // processes were deliberately NOT killed because ownership was unverifiable.
        if (result?.skippedUnowned && result.skippedUnowned.length > 0) {
          vscode.window.showWarningMessage(
            `${result.skippedUnowned.length} daemon-like process(es) left running — ownership could not be verified ` +
            `(PID ${result.skippedUnowned.map(p => p.pid).join(', ')}). Stop them manually if they are yours.`,
          );
        }
        if (result && !result.stopped) {
          const reason = result.reason ?? 'Daemon did not exit.';
          vscode.window.showErrorMessage(`Daemon stop failed: ${reason}`);
          this.postResult(msg.id, false, reason);
        } else {
          if (result?.reason) {
            // Stopped, but with a caveat (e.g. stale lock cleaned up) — inform, don't alarm.
            vscode.window.showInformationMessage(`Daemon stopped: ${result.reason}`);
          }
          // Re-query the definition provider so VS Code drops the now-dead HTTP URI.
          try { await this._fireMcpChanged(); } catch { /* best-effort */ }
          this.postResult(msg.id, true);
        }
      } catch (err) {
        vscode.window.showErrorMessage(`Daemon stop failed: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'daemon:copy-bearer-token') {
      // Token is read directly from the lockfile on the extension host — it
      // never enters the webview DOM (D-07, T-08-01).
      try {
        const fsMod = await import('fs');
        const lockPath = path.join(os.homedir(), '.airtable-user-mcp', 'daemon.lock');
        const raw = fsMod.readFileSync(lockPath, 'utf8');
        const lock = JSON.parse(raw) as Record<string, unknown>;
        const token = typeof lock.bearerToken === 'string' ? lock.bearerToken : null;
        if (!token) {
          void vscode.window.showErrorMessage('Bearer token not found — is the daemon running?');
          this.postResult(msg.id, false, 'Token not found');
          return;
        }
        await vscode.env.clipboard.writeText(token);
        void vscode.window.showInformationMessage('Bearer token copied to clipboard.');
        this.postResult(msg.id, true);
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not copy bearer token: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'daemon:rotate-token') {
      try {
        const status = await this._daemonManager?.getDaemonStatus();
        if (!status?.running || !status.port || !status.bearerToken) {
          void vscode.window.showErrorMessage('Cannot rotate token: daemon is not running.');
          this.postResult(msg.id, false, 'Daemon not running');
          return;
        }
        const resp = await fetch(`http://127.0.0.1:${status.port}/daemon/rotate-token`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${status.bearerToken}` },
        });
        if (!resp.ok) {
          void vscode.window.showErrorMessage(`Token rotation failed: HTTP ${resp.status}`);
          this.postResult(msg.id, false, `HTTP ${resp.status}`);
          return;
        }
        void vscode.window.showInformationMessage('Bearer token rotated. Use "Copy Token" to get the new value.');
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        void vscode.window.showErrorMessage(`Token rotation failed: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'action:save-airtable-pat') {
      try {
        if (msg.pat) {
          await this.context.secrets.store('airtable-formula.airtable.pat', msg.pat);
          void vscode.window.showInformationMessage('Airtable PAT saved securely.');
        } else {
          await this.context.secrets.delete('airtable-formula.airtable.pat');
        }
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'action:copy-airtable-pat') {
      try {
        const pat = await this.context.secrets.get('airtable-formula.airtable.pat');
        if (!pat) {
          void vscode.window.showErrorMessage('No Airtable PAT saved. Enter your token first.');
          this.postResult(msg.id, false, 'No PAT');
          return;
        }
        await vscode.env.clipboard.writeText(pat);
        void vscode.window.showInformationMessage('Airtable PAT copied to clipboard.');
        this.postResult(msg.id, true);
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not copy PAT: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'action:configure-official-airtable') {
      try {
        const pat = await this.context.secrets.get('airtable-formula.airtable.pat');
        if (!pat) {
          void vscode.window.showErrorMessage('No Airtable PAT saved. Enter your Personal Access Token first.');
          this.postResult(msg.id, false, 'No PAT');
          return;
        }
        await configureOfficialAirtableMcp(msg.ideId, pat);
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        void vscode.window.showErrorMessage(`Configure failed: ${err instanceof Error ? err.message : String(err)}`);
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'action:unconfigure-official-airtable') {
      try {
        await unconfigureOfficialAirtableMcp(msg.ideId);
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) {
        this.postResult(msg.id, false, String(err));
      }
      return;
    }

    if (msg.type === 'action:save-prompt') {
      try {
        await this._writePromptConfig(cfg => {
          const { isBuiltin, isModified, ...def } = msg.prompt;
          if (isBuiltin || BUILTIN_NAMES.has(def.name)) {
            cfg.overrides = cfg.overrides ?? {};
            cfg.overrides[def.name] = def;
          } else {
            cfg.custom = cfg.custom ?? [];
            const idx = (cfg.custom as ({ name?: unknown } | null)[]).findIndex(p => p?.name === def.name);
            if (idx >= 0) cfg.custom[idx] = def; else cfg.custom.push(def);
          }
        });
        await this.refreshSkillRecipes();
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) { this.postResult(msg.id, false, String(err)); }
      return;
    }

    if (msg.type === 'action:delete-prompt') {
      try {
        const choice = await vscode.window.showWarningMessage(
          `Delete prompt "${msg.name}"?`,
          { modal: true },
          'Delete',
        );
        if (choice !== 'Delete') {
          this.postResult(msg.id, false, 'Cancelled', true);
          return;
        }
        await this._writePromptConfig(cfg => {
          cfg.custom = ((cfg.custom ?? []) as ({ name?: unknown } | null)[]).filter(p => p?.name !== msg.name);
        });
        await this.refreshSkillRecipes();
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) { this.postResult(msg.id, false, String(err)); }
      return;
    }

    if (msg.type === 'action:reset-prompt') {
      try {
        const choice = await vscode.window.showWarningMessage(
          `Reset prompt "${msg.name}" to its built-in definition?`,
          { modal: true },
          'Reset',
        );
        if (choice !== 'Reset') {
          this.postResult(msg.id, false, 'Cancelled', true);
          return;
        }
        await this._writePromptConfig(cfg => {
          if (cfg.overrides) delete cfg.overrides[msg.name];
        });
        await this.refreshSkillRecipes();
        await this.pushState();
        this.postResult(msg.id, true);
      } catch (err) { this.postResult(msg.id, false, String(err)); }
      return;
    }
    if (msg.type === 'confirmation:request') {
      const choice = await vscode.window.showWarningMessage(
        CONFIRMATION_COPY[msg.kind],
        { modal: true },
        'Discard',
      );
      this.view?.webview.postMessage({
        type: 'confirmation:result',
        id: msg.id,
        confirmed: choice === 'Discard',
      });
      return;
    }
  }

  private configurationSideEffectKey(
    key: import('@airtable-formula/shared').WebviewSettingChange['key'],
  ): ConfigurationSideEffectKey | undefined {
    switch (key) {
      case 'auth.autoRefresh':
      case 'auth.refreshIntervalHours':
      case 'mcp.serverSource':
      case 'mcp.authMode':
      case 'mcp.httpClient':
      case 'mcp.sessionCache':
      case 'mcp.browserIdleParkMinutes':
      case 'mcp.persistCredentials':
      case 'debug.enabled':
      case 'debug.bufferSize':
        return key;
      default:
        return undefined;
    }
  }

  // pushState is async and reads daemon.lock / settings from disk; concurrent
  // runs (e.g. several fs.watch events in a burst) can finish out of order and
  // post a STALE state:update last. Serialize: one run at a time, and coalesce
  // requests that arrive mid-run into a single trailing re-run.
  private _pushInFlight: Promise<void> | null = null;
  private _pushQueued = false;

  pushState(): Promise<void> {
    // The lockfile watcher fails silently when ~/.airtable-user-mcp doesn't
    // exist yet (cold start before any daemon spawn). Retry here — by the
    // time state changes are worth pushing, the daemon has created the dir.
    if (!this._lockfileWatcher && this._daemonManager) void this._initLockfileWatch();
    if (this._pushInFlight) {
      this._pushQueued = true;
      return this._pushInFlight;
    }
    this._pushInFlight = (async () => {
      try {
        do {
          this._pushQueued = false;
          await this._computeAndPostState();
        } while (this._pushQueued);
      } finally {
        this._pushInFlight = null;
      }
    })();
    return this._pushInFlight;
  }

  private async _computeAndPostState(): Promise<void> {
    if (!this.view) return;
    this._debugCollector?.trace('ext', 'webview', 'webview:message_out', {
      type: 'state:update',
    });
    const settings = getSettings();
    const scope = settings.ai.installScope;
    const env = await skillEnv(this.context);
    const [ideStatuses, skills, aiSkillClients] = await Promise.all([
      getAllIdeStatuses(),
      checkSkill(scope, env),
      listSkillClients(scope, env),
    ]);
    const enriched: IdeStatus[] = ideStatuses.map(s => ({ ...s, aiSkill: skills[s.ideId] }));

    // Always query SecretStorage fresh for hasCredentials — the AuthManager's
    // cached _state starts as { hasCredentials: false } and is only updated
    // when init() finishes. If pushState runs before init() completes (which
    // happens on cold starts with the dashboard pinned), the cached state
    // reports stale hasCredentials. Querying directly avoids that race.
    const baseAuthState: AuthState = this.authManager?.state ?? { status: 'unknown', hasCredentials: false };
    const freshHasCredentials = this.authManager ? await this.authManager.hasCredentials() : false;
    const freshHasCookie = this.authManager ? await this.authManager.hasCookie() : false;
    const authState: AuthState = { ...baseAuthState, hasCredentials: freshHasCredentials, hasCookie: freshHasCookie };

    // Fall back to a 'full' snapshot with every category enabled if the
    // ToolProfileManager isn't wired yet — keeps the webview render-safe
    // during very early activation.
    const toolProfile: ToolProfileSnapshot = this.toolProfileManager?.getSnapshot() ?? {
      profile:      'full',
      enabledCount: 72,
      totalCount:   72,
      categories: {
        read: true,                 recordRead: true,
        tableWrite: true,           tableDestructive: true,
        fieldWrite: true,           fieldDestructive: true,
        recordDestructive: true,    viewWrite: true,
        viewDestructive: true,      viewSection: true,
        viewSectionDestructive: true, formWrite: true,
        recordWrite: true,          extension: true,
        sync: true,                 daemon: true,
        localWrite: true,
      },
    };

    const mcpServerBundled = await this.readBundledMcpVersion();
    const mcpServerPublished = await this.checkPublishedVersion(mcpServerBundled);
    const storage = await this._computeStorageInfo();

    const debugState = this._debugCollector ? {
      enabled: this._debugCollector.enabled,
      sessionActive: this._debugCollector.isSessionActive,
      eventCount: this._debugCollector.eventCount,
      bufferCapacity: getSettings().debug.bufferSize,
      verboseHttp: getSettings().debug.verboseHttp,
    } : undefined;

    const state: DashboardState = {
      ideStatuses: enriched,
      versions: {
        extension: this.getExtensionVersion(),
        mcpServerBundled,
        mcpServerPublished,
      },
      aiSkillCount: enriched.filter(s => s.aiSkill.status === 'installed').length,
      aiSkillClients,
      loading: false,
      settings: {
        mcp:     {
          autoConfigureOnInstall: settings.mcp.autoConfigureOnInstall,
          notifyOnUpdates:        settings.mcp.notifyOnUpdates,
          toolProfile,
          serverSource:           settings.mcp.serverSource,
          daemonPort:             settings.mcp.daemonPort,
          authMode:               settings.mcp.authMode,
          httpClient:             settings.mcp.httpClient,
          useDaemon:              settings.mcp.useDaemon,
          persistCredentials:     settings.mcp.persistCredentials,
          sessionCache:           settings.mcp.sessionCache,
          browserIdleParkMinutes: settings.mcp.browserIdleParkMinutes,
        },
        ai:      { autoInstallFiles: settings.ai.autoInstallFiles, installScope: settings.ai.installScope },
        formula: { formatterVersion: settings.formula.formatterVersion },
        script:  { beautifyStyle: settings.script.beautifyStyle, minifyLevel: settings.script.minifyLevel },
        auth:    {
          autoRefresh: settings.auth.autoRefresh,
          refreshIntervalHours: settings.auth.refreshIntervalHours,
          loginMode: settings.auth.loginMode,
          browserChoice: authState.browserChoice,
        },
        debug:   { enabled: settings.debug.enabled, verboseHttp: settings.debug.verboseHttp, bufferSize: settings.debug.bufferSize },
      },
      auth: authState,
      debug: debugState,
      storage,
      tunnel:          await this._computeTunnelState(),
      daemon:          await this._computeDaemonStatusInfo(),
      officialAirtable: await this._computeOfficialAirtableState(),
      prompts:          await this._computePromptsState(),
    };

    this.view.webview.postMessage({
      type: 'state:update',
      payload: withoutUndefined(state),
    });
  }

  private async _computeStorageInfo(): Promise<import('@airtable-formula/shared').StorageInfo> {
    const now = Date.now();
    if (this._storageCache && now - this._storageCache.ts < 60_000) {
      return this._storageCache.info;
    }

    const inventory = await this._computeStorageInventory();
    const info = {
      entries: inventory.map(({ path: _path, ...entry }) => entry),
    };
    this._storageCache = { info, ts: now };
    return info;
  }

  private async _computeStorageInventory(): Promise<HostStorageEntry[]> {
    const fsP = await import('fs/promises');
    const configDir = path.join(os.homedir(), '.airtable-user-mcp');
    const profileDir = path.join(configDir, '.chrome-profile');
    const toolConfig = path.join(configDir, 'tools-config.json');
    const storageDir = this.authManager?.getBrowserStorageDir()
      ?? path.join(this.context.globalStorageUri.fsPath, 'browsers');

    return Promise.all([
      this._storageEntry('browser-profile', 'Browser Profile', profileDir, fsP),
      this._storageEntry('tool-config', 'Tool Config', toolConfig, fsP),
      this._storageEntry('bundled-chromium', 'Bundled Chromium', storageDir, fsP),
    ]);
  }

  private async _storageEntry(
    id: StorageEntryId,
    label: string,
    itemPath: string,
    fsP: typeof import('fs/promises'),
  ): Promise<HostStorageEntry> {
    try {
      const stat = await fsP.stat(itemPath);
      let sizeBytes: number;
      if (stat.isDirectory()) {
        sizeBytes = await this._dirSize(itemPath, fsP);
      } else {
        sizeBytes = stat.size;
      }
      return { id, label, path: itemPath, sizeBytes, exists: true };
    } catch {
      return { id, label, path: itemPath, exists: false };
    }
  }

  private async _dirSize(dirPath: string, fsP: typeof import('fs/promises')): Promise<number> {
    let total = 0;
    try {
      const pathMod = await import('path');
      const entries = await fsP.readdir(dirPath, { withFileTypes: true, recursive: true });
      for (const entry of entries) {
        if (entry.isFile()) {
          try {
            const p = pathMod.join(entry.parentPath ?? entry.path, entry.name);
            const s = await fsP.stat(p);
            total += s.size;
          } catch {
            // skip
          }
        }
      }
    } catch {
      // empty or inaccessible
    }
    return total;
  }

  private async _computeTunnelState(): Promise<import('@airtable-formula/shared').TunnelState | undefined> {
    try {
      const pathMod = await import('path');
      const osMod = await import('os');
      const fsMod = await import('fs');
      const configDir = pathMod.join(osMod.homedir(), '.airtable-user-mcp');
      const settingsPath = pathMod.join(configDir, 'tunnel-settings.json');
      const lockPath = pathMod.join(configDir, 'daemon.lock');

      // Read tunnel-settings.json for provider + enabled state
      let provider: import('@airtable-formula/shared').TunnelProviderId = 'cf-quick';
      let enabled = false;
      let autoDisabled = false;
      let autoDisabledReason: import('@airtable-formula/shared').TunnelAutoDisabledReason | null = null;
      if (fsMod.existsSync(settingsPath)) {
        try {
          const settings = JSON.parse(fsMod.readFileSync(settingsPath, 'utf8'));
          if (['cf-quick', 'ngrok', 'cf-named'].includes(settings.provider)) {
            provider = settings.provider;
          }
          enabled = settings.enabled === true;
          autoDisabled = settings.autoDisabled === true;
          if (autoDisabled && settings.autoDisabledReason && typeof settings.autoDisabledReason.failures === 'number') {
            autoDisabledReason = {
              failures: settings.autoDisabledReason.failures,
              windowMs: typeof settings.autoDisabledReason.windowMs === 'number' ? settings.autoDisabledReason.windowMs : 0,
              ip: typeof settings.autoDisabledReason.ip === 'string' ? settings.autoDisabledReason.ip : null,
            };
          }
        } catch { /* use defaults */ }
      }

      // Read lockfile for tunnelUrl
      let tunnelUrl: string | null = null;
      if (fsMod.existsSync(lockPath)) {
        try {
          const lock = JSON.parse(fsMod.readFileSync(lockPath, 'utf8'));
          tunnelUrl = typeof lock.tunnelUrl === 'string' ? lock.tunnelUrl : null;
        } catch { /* no tunnelUrl */ }
      }

      // Check SecretStorage for ngrok authtoken
      const ngrokAuthtokenSet = !!(await this.context.secrets.get('airtable-formula.ngrok.authtoken'));

      // Read the named-tunnel hostname from cloudflared-named.yml (written by
      // the daemon's writeTunnelConfig — fixed mechanical format, same
      // `- hostname:` extraction as the daemon's parseConfigYaml).
      let namedTunnelHostname: string | null = null;
      const namedConfigPath = pathMod.join(configDir, 'cloudflared-named.yml');
      if (fsMod.existsSync(namedConfigPath)) {
        try {
          const rawYaml = fsMod.readFileSync(namedConfigPath, 'utf8');
          for (const line of rawYaml.split(/\r?\n/)) {
            const m = line.trim().match(/^- hostname:\s*(.+)$/u);
            if (m) {
              const value = m[1].trim();
              namedTunnelHostname = value.startsWith('"') && value.endsWith('"')
                ? value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
                : value;
              break;
            }
          }
        } catch { /* unreadable — treat as not configured */ }
      }

      // Determine TunnelStatus
      let status: import('@airtable-formula/shared').TunnelStatus = 'disabled';
      if (tunnelUrl) {
        status = 'active';
      } else if (!enabled && autoDisabled) {
        status = 'auto-disabled'; // 401-burst auto-disable: show warning banner
      } else if (enabled) {
        status = 'starting'; // enabled but no URL yet — may be starting
      }

      return {
        status,
        url: tunnelUrl,
        provider,
        ngrokAuthtokenSet,
        autoDisabledReason,
        namedTunnelHostname,
      };
    } catch {
      return undefined;
    }
  }

  private async _computeDaemonStatusInfo(): Promise<DaemonStatusInfo | undefined> {
    try {
      const status = await this._daemonManager?.getDaemonStatus();
      if (!status?.running) {
        // Surface "starting" indicator so the webview can show progress feedback
        // while ensureDaemon polls in the background.
        if (this._daemonStarting) {
          return { running: false, healthy: false, port: null, port_lsp: null, tunnelUrl: null, uptime: null, starting: true };
        }
        // Explicit "stopped" object, NOT undefined: undefined is dropped during
        // webview message serialization, so the store's spread keeps the stale
        // "Running" card. A concrete value overwrites it → the UI shows Stopped.
        return { running: false, healthy: false, port: null, port_lsp: null, tunnelUrl: null, uptime: null, starting: false };
      }
      return {
        running:   status.running,
        healthy:   status.healthy,
        port:      status.port,
        port_lsp:  status.port_lsp,
        tunnelUrl: status.tunnelUrl,
        uptime:    status.uptime,
        starting:  this._daemonStarting,
        // bearerToken intentionally excluded (D-07, T-08-01)
        // pid intentionally excluded (T-08-02)
      };
    } catch {
      return undefined;
    }
  }

  private async _computeOfficialAirtableState(): Promise<import('@airtable-formula/shared').OfficialAirtableMcpState> {
    const patSet = !!(await this.context.secrets.get('airtable-formula.airtable.pat'));
    // Only the rows that carry the official entry; elsewhere an 'airtable' server is the user's own.
    const results = await Promise.all(MCP_CLIENTS.filter(r => r.official).map(async r => ({
      ideId: r.id,
      configured: await isOfficialAirtableConfigured(r.id),
    })));
    const ideConfigured: Partial<Record<IdeId, boolean>> = {};
    for (const { ideId, configured } of results) {
      ideConfigured[ideId] = configured;
    }
    return { patSet, ideConfigured };
  }

  private async _computePromptsState(): Promise<import('@airtable-formula/shared').PromptsState> {
    return { prompts: await readMergedPrompts(os.homedir()) };
  }

  /**
   * The skill carries the prompts as recipes (references/prompts.md), so a prompt edit
   * re-renders them, but only where the skill is already installed: saving a prompt must
   * never install it. Problems become a warning; they never fail the prompt action.
   * Global scope only: a project copy carries the built-ins, which an edit does not change,
   * and re-installing it would touch the user's repository (skill folders, the Cursor
   * pointer rule, legacy-file deletion) on every save.
   */
  private async refreshSkillRecipes(): Promise<void> {
    try {
      const scope = getSettings().ai.installScope;
      if (scope === 'project') { return; }
      const env = await skillEnv(this.context);
      const clients = await listSkillClients(scope, env);
      if (!clients.some(c => c.status === 'installed' || c.status === 'outdated')) { return; }
      const { failed } = await installSkill(scope, env);
      warnSkillProblems(failed);
    } catch (err) {
      warnSkillProblems([{ dir: 'references/prompts.md', message: err instanceof Error ? err.message : String(err) }]);
    }
  }

  private async _writePromptConfig(mutate: (cfg: PromptsConfig) => void): Promise<void> {
    const configPath = path.join(os.homedir(), '.airtable-user-mcp', 'prompts.json');
    const fsP = await import('fs/promises');
    let raw: unknown;
    try {
      raw = JSON.parse(await fsP.readFile(configPath, 'utf8'));
    } catch { /* no config yet */ }
    // A hand-edited file may hold any JSON: `[]`, or `overrides` as a list; never mutate that shape.
    const cfg = normalizePromptsConfig(raw);
    mutate(cfg);
    await fsP.mkdir(path.dirname(configPath), { recursive: true });
    const data = JSON.stringify(cfg, null, 2) + '\n';
    const tmp = configPath + '.tmp';
    try {
      await fsP.writeFile(tmp, data, 'utf8');
      await fsP.rename(tmp, configPath);
    } catch (err) {
      await fsP.unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  private async _installCloudflared(
    daemonStatus: import('../mcp/daemon-manager.js').DaemonStatus,
    originalMsg: Extract<import('@airtable-formula/shared').WebviewMessage, { type: 'tunnel:enable' }>,
  ): Promise<void> {
    const serverPath = path.join(this.context.extensionPath, 'dist', 'mcp', 'index.mjs');
    const configDir = path.join(os.homedir(), '.airtable-user-mcp');

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Downloading cloudflared binary…', cancellable: false },
      async () => {
        const { spawn } = await import('child_process');
        await new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, [serverPath, 'daemon', 'install-tunnel'], {
            stdio: 'ignore',
            env: { ...process.env, AIRTABLE_USER_MCP_HOME: configDir },
          });
          child.on('exit', code => code === 0 ? resolve() : reject(new Error(`install-tunnel exited ${code}`)));
          child.on('error', reject);
        });
      },
    );

    // Retry enabling the tunnel now that the binary is present
    const retryResp = await fetch(`http://127.0.0.1:${daemonStatus.port}/daemon/enable-tunnel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemonStatus.bearerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ provider: originalMsg.provider, domain: originalMsg.domain }),
    }).catch(() => null);

    if (!retryResp?.ok) {
      const body = await retryResp?.json().catch(() => ({})) as Record<string, unknown>;
      void vscode.window.showErrorMessage(`Tunnel enable failed after install: ${body.error ?? retryResp?.status}`);
      this.postResult(originalMsg.id, false, String(body.error ?? retryResp?.status));
    } else {
      this.postResult(originalMsg.id, true);
    }
    await this.pushState();
  }

  private async _ensureCfNamedSetup(
    daemonStatus: import('../mcp/daemon-manager.js').DaemonStatus,
    originalMsg: Extract<import('@airtable-formula/shared').WebviewMessage, { type: 'tunnel:enable' }>,
  ): Promise<void> {
    const port = daemonStatus.port!;
    const token = daemonStatus.bearerToken!;
    const base = `http://127.0.0.1:${port}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Cloudflare Named Tunnel Setup', cancellable: false },
        async (progress) => {
          // Step 1: Login (no-op if cert already present)
          progress.report({ message: 'Authenticating with Cloudflare… (complete login in browser if prompted)' });
          const loginResp = await fetch(`${base}/daemon/tunnel/named-login`, {
            method: 'POST', headers,
            signal: AbortSignal.timeout(11 * 60 * 1000),
          });
          if (!loginResp.ok) {
            const b = await loginResp.json().catch(() => ({})) as Record<string, unknown>;
            throw new Error(`Cloudflare login failed: ${b.error ?? loginResp.status}`);
          }

          // Step 2: Create tunnel (no-op if already configured)
          let hostname = originalMsg.domain;
          if (!hostname) {
            // Last-resort prompt — the Setup tab has a Hostname field, but the
            // flow can also be reached from commands that never showed it.
            hostname = await vscode.window.showInputBox({
              title: 'Cloudflare Named Tunnel',
              prompt: 'Hostname for the tunnel — a domain you manage in Cloudflare',
              placeHolder: 'mcp.your-domain.com',
              ignoreFocusOut: true,
              validateInput: (v) => (v.trim().length === 0 ? 'Hostname is required for first-time setup' : undefined),
            });
            hostname = hostname?.trim() || undefined;
          }
          if (!hostname) throw new Error('Named tunnel requires a hostname (domain). Enter it in the Hostname field under the tunnel provider in the Setup tab.');
          progress.report({ message: `Creating tunnel for ${hostname}…` });
          const createResp = await fetch(`${base}/daemon/tunnel/named-create`, {
            method: 'POST', headers,
            body: JSON.stringify({ hostname }),
            signal: AbortSignal.timeout(60_000),
          });
          if (!createResp.ok) {
            const b = await createResp.json().catch(() => ({})) as Record<string, unknown>;
            throw new Error(`Tunnel creation failed: ${b.error ?? createResp.status}`);
          }

          // Step 3: Retry enable-tunnel now that setup is complete — with the
          // RESOLVED hostname (originalMsg.domain may have been empty).
          progress.report({ message: 'Starting tunnel…' });
          const enableResp = await fetch(`${base}/daemon/enable-tunnel`, {
            method: 'POST', headers,
            body: JSON.stringify({ provider: originalMsg.provider, domain: hostname }),
            signal: AbortSignal.timeout(90_000),
          });
          if (!enableResp.ok) {
            const b = await enableResp.json().catch(() => ({})) as Record<string, unknown>;
            throw new Error(typeof b.error === 'string' ? b.error : `HTTP ${enableResp.status}`);
          }
        },
      );
      this.postResult(originalMsg.id, true);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Named tunnel setup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.postResult(originalMsg.id, false, String(err));
    }
  }

  async disableTunnel(): Promise<void> {
    const status = await this._daemonManager?.getDaemonStatus();
    if (status?.running && status.port && status.bearerToken) {
      await fetch(`http://127.0.0.1:${status.port}/daemon/disable-tunnel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${status.bearerToken}` },
      }).catch(() => undefined);
    }
    await this.pushState();
  }

  // Re-writes the MCP entry in every IDE that already has one, so env changes
  // (browserChoice, serverSource, profile dir) propagate immediately instead
  // of going stale until the user next runs Setup for that IDE.
  private async rewriteConfiguredIdeMcpEntries(): Promise<void> {
    const serverPath = getBundledServerPath(this.context);
    const serverEntry = getServerEntry(this.context);
    const statuses = await getAllIdeStatuses();
    // Only entries we wrote are re-written; a hand-written one keeps its own env. One client's
    // bad config file is reported and skipped; the others are still rewritten.
    const { failed } = await settleByClient(
      statuses.filter(s => s.mcpConfigured),
      s => reapplyMcpForIde(s.ideId, serverPath, serverEntry),
    );
    this.traceClientFailures('rewrite', failed);
    warnClientFailures(failed);
  }

  private traceClientFailures(phase: string, failed: readonly ClientFailure[]): void {
    for (const f of failed) {
      this._debugCollector?.trace('ext', 'error', `mcp_config:${phase}_failed`, { ideId: f.ideId, label: f.label }, f.message);
      console.error(`[airtable-formula] Failed to write the MCP config for ${f.label} (${phase}): ${f.message}`);
    }
  }

  private postResult(
    id: string,
    ok: boolean,
    error?: string,
    cancelled?: boolean,
  ): void {
    this.view?.webview.postMessage({
      type: 'action:result',
      id,
      ok,
      ...(error === undefined ? {} : { error }),
      ...(cancelled === undefined ? {} : { cancelled }),
    });
  }

  private async readBundledMcpVersion(): Promise<string> {
    try {
      const uri = vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'mcp', 'version.json');
      const bytes = await vscode.workspace.fs.readFile(uri);
      const manifest = JSON.parse(new TextDecoder().decode(bytes));
      return typeof manifest.mcpServer === 'string' ? manifest.mcpServer : 'unknown';
    } catch (err) {
      this._debugCollector?.trace('ext', 'error', 'mcp_version:read_failed', {}, String(err));
      console.error('[airtable-formula] Failed to read MCP version manifest', err);
      return 'unknown';
    }
  }

  private getExtensionVersion(): string {
    return (this.context.extension.packageJSON as { version?: string }).version ?? 'unknown';
  }

  private async checkPublishedVersion(bundledVersion: string): Promise<string | undefined> {
    try {
      const lastCheck = this.context.globalState.get<number>('npmVersionCheckTimestamp', 0);
      const now = Date.now();
      if (now - lastCheck < 24 * 60 * 60 * 1000) {
        return this.context.globalState.get<string>('npmVersionCheckResult');
      }
      const resp = await fetch('https://registry.npmjs.org/airtable-user-mcp');
      if (!resp.ok) return undefined;
      const data = (await resp.json()) as { 'dist-tags'?: { latest?: string } };
      const latest = data?.['dist-tags']?.latest;
      await this.context.globalState.update('npmVersionCheckTimestamp', now);
      await this.context.globalState.update('npmVersionCheckResult', latest);
      if (latest && this.isNewerVersion(latest, bundledVersion)) return latest;
      return undefined;
    } catch {
      return undefined;
    }
  }

  private isNewerVersion(a: string, b: string): boolean {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) > (pb[i] || 0)) return true;
      if ((pa[i] || 0) < (pb[i] || 0)) return false;
    }
    return false;
  }

  async refresh(): Promise<void> { await this.pushState(); }
}
