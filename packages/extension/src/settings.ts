import * as vscode from 'vscode';

const NS = 'airtableFormula';

export type HostBrowserChoice =
  | { mode: 'auto' }
  | {
      mode: 'custom';
      channel: 'chrome' | 'msedge' | 'chromium';
      executablePath: string;
      label: string;
      detectedId?: import('@airtable-formula/shared').BrowserId;
    };

export type SessionCacheMode = import('@airtable-formula/shared').SessionCacheMode;

/** The three values of `airtableFormula.mcp.sessionCache`. Anything else (a hand-edited settings file) reads as 'off': nothing is saved. */
export function normalizeSessionCache(value: unknown): SessionCacheMode {
  return value === 'secret-store' || value === 'file' ? value : 'off';
}

/**
 * AIRTABLE_SESSION_CACHE for a server this editor starts or configures. Injected only when the setting is
 * not 'off', so an externally set variable still applies at the default (like AIRTABLE_AUTH_MODE).
 */
export function applySessionCacheEnv(env: Record<string, string>, value: unknown): void {
  const mode = normalizeSessionCache(value);
  if (mode !== 'off') env.AIRTABLE_SESSION_CACHE = mode;
}

export interface Settings {
  mcp: { autoConfigureOnInstall: boolean; serverPathOverride: string; notifyOnUpdates: boolean; serverSource: 'bundled' | 'npx'; useDaemon: boolean; persistCredentials: boolean; sessionCache: SessionCacheMode; daemonPort: number; authMode: 'browser' | 'byo' | 'direct-login'; httpClient: 'fetch' | 'impit'; browserIdleParkMinutes: number };
  ai:  { autoInstallFiles: boolean; installScope: import('@airtable-formula/shared').SkillScope };
  formula: { formatterVersion: 'v1' | 'v2'; defaultBeautifyStyle: string };
  script: { beautifyStyle: string; minifyLevel: string };
  auth: { autoRefresh: boolean; refreshIntervalHours: number; loginMode: 'manual' | 'auto'; browserChoice?: HostBrowserChoice };
  debug: { enabled: boolean; bufferSize: number; verboseHttp: boolean };
}

export function getSettings(): Settings {
  const cfg = vscode.workspace.getConfiguration(NS);
  return {
    mcp: {
      autoConfigureOnInstall: cfg.get('mcp.autoConfigureOnInstall', true),
      serverPathOverride:     cfg.get('mcp.serverPathOverride', ''),
      notifyOnUpdates:        cfg.get('mcp.notifyOnUpdates', true),
      serverSource:           cfg.get('mcp.serverSource', 'bundled') as 'bundled' | 'npx',
      useDaemon:              cfg.get('mcp.useDaemon', true),
      persistCredentials:     cfg.get('mcp.persistCredentials', false),
      sessionCache:           normalizeSessionCache(cfg.get('mcp.sessionCache', 'off')),
      daemonPort:             cfg.get('mcp.daemonPort', 8723),
      authMode:               cfg.get('mcp.authMode', 'browser') as 'browser' | 'byo' | 'direct-login',
      httpClient:             cfg.get('mcp.httpClient', 'fetch') as 'fetch' | 'impit',
      browserIdleParkMinutes: cfg.get('mcp.browserIdleParkMinutes', 30),
    },
    ai: {
      autoInstallFiles: cfg.get('ai.autoInstallFiles', true),
      // A hand-edited unknown value falls back to global: only an explicit 'project' may write into a repository.
      installScope:     cfg.get<string>('ai.installScope', 'global') === 'project' ? 'project' : 'global',
    },
    formula: {
      formatterVersion:      cfg.get('formula.formatterVersion', 'v2') as 'v1' | 'v2',
      defaultBeautifyStyle:  cfg.get('formula.defaultBeautifyStyle', 'readable'),
    },
    script: {
      beautifyStyle: cfg.get('script.beautifyStyle', 'default'),
      minifyLevel:   cfg.get('script.minifyLevel', 'standard'),
    },
    auth: {
      autoRefresh:           cfg.get('auth.autoRefresh', true),
      refreshIntervalHours:  cfg.get('auth.refreshIntervalHours', 12),
      loginMode:             cfg.get('auth.loginMode', 'manual') as 'manual' | 'auto',
      browserChoice:         cfg.get<HostBrowserChoice | undefined>('auth.browserChoice', undefined),
    },
    debug: {
      enabled:     cfg.get('debug.enabled', true),
      bufferSize:  cfg.get('debug.bufferSize', 1000),
      verboseHttp: cfg.get('debug.verboseHttp', false),
    },
  };
}

export async function updateSetting(key: string, value: unknown): Promise<void> {
  const cfg = vscode.workspace.getConfiguration(NS);
  await cfg.update(key, value, vscode.ConfigurationTarget.Global);
}

export async function updateWebviewSetting(
  change: import('@airtable-formula/shared').WebviewSettingChange,
): Promise<void> {
  if (change.key === 'mcp.category') {
    throw new Error('Tool categories must be updated through ToolProfileManager');
  }

  await updateSetting(change.key, change.value);
}

/** Convert dashboard minutes setting → AIRTABLE_BROWSER_IDLE_PARK_MS. 0 disables. */
export function minutesToIdleParkMs(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.round(minutes * 60_000);
}
