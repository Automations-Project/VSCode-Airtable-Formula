import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';

const vscodeMock = vi.hoisted(() => {
  const configValues = new Map<string, unknown>();
  const update = vi.fn(async (key: string, value: unknown) => {
    configValues.set(key, value);
  });
  const uri = (value: string) => ({
    fsPath: value,
    path: value.replaceAll('\\', '/'),
    scheme: value.startsWith('https://') ? 'https' : 'file',
    authority: value.startsWith('https://') ? new URL(value).host : '',
    toString: () => value,
  });
  return {
    configValues,
    update,
    uri,
    openExternal: vi.fn(async () => true),
    showOpenDialog: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    postMessage: vi.fn(async () => true),
  };
});

vi.mock('vscode', () => ({
  Uri: {
    parse: vi.fn((value: string) => vscodeMock.uri(value)),
    file: vi.fn((value: string) => vscodeMock.uri(value)),
    joinPath: vi.fn((base: { fsPath: string }, ...parts: string[]) => (
      vscodeMock.uri([base.fsPath, ...parts].join('/'))
    )),
  },
  env: {
    openExternal: vscodeMock.openExternal,
    clipboard: { writeText: vi.fn() },
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: vi.fn(() => ({
      get: (key: string, fallback: unknown) => vscodeMock.configValues.get(key) ?? fallback,
      update: vscodeMock.update,
    })),
    fs: {
      readFile: vi.fn(async () => new TextEncoder().encode(
        JSON.stringify({ mcpServer: '9.9.9' }),
      )),
    },
    openTextDocument: vi.fn(),
  },
  window: {
    showOpenDialog: vscodeMock.showOpenDialog,
    showSaveDialog: vi.fn(),
    showInputBox: vi.fn(),
    showWarningMessage: vscodeMock.showWarningMessage,
    showErrorMessage: vscodeMock.showErrorMessage,
    showInformationMessage: vscodeMock.showInformationMessage,
    showTextDocument: vi.fn(),
    withProgress: vi.fn(),
  },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15 },
}));

const dependencies = vi.hoisted(() => ({
  getAllIdeStatuses: vi.fn(async () => []),
  configureMcpForIde: vi.fn(async () => undefined),
  reapplyMcpForIde: vi.fn(async () => true),
  hasForeignMcpEntry: vi.fn(async () => false),
  unconfigureMcpForIde: vi.fn(async () => undefined),
  configureLspForIde: vi.fn(async () => undefined),
  updateWebviewSetting: vi.fn(async () => undefined),
  detectAllBrowsers: vi.fn(),
  stat: vi.fn(),
  readdir: vi.fn(async () => []),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  ideConfigs: {} as Record<string, { capabilities: string[] }>,
}));

// Lets one test change what getSettings() reports (the mock below spreads it over the mcp defaults).
const settingsOverride = vi.hoisted(() => ({ mcp: {} as Record<string, unknown>, auth: {} as Record<string, unknown> }));
const credentialsClear = vi.hoisted(() => ({
  clearStoredCredentialsOrWarn: vi.fn(async (_target: { extensionPath: string; configDir: string }) => true),
}));

const skill = vi.hoisted(() => {
  const env = { home: '/h', workspaceRoot: null, version: '0', skillSourceDir: '/s', detectedIdes: [] };
  return {
    env,
    scope: 'global' as 'global' | 'project',   // ai.installScope the settings mock answers
    installSkill: vi.fn(async () => ({ written: [], failed: [] })),
    checkSkill: vi.fn(async () => ({})),
    removeSkill: vi.fn(async () => ({ removed: [], failed: [] })),
    listSkillClients: vi.fn(async () => [{ id: 'agents', name: 'Standard skills folder', dir: '~/.agents/skills', status: 'missing', canonical: true }]),
    skillEnv: vi.fn(async () => env),
  };
});

vi.mock('../auto-config/index.js', () => ({
  getAllIdeStatuses: dependencies.getAllIdeStatuses,
  configureMcpForIde: dependencies.configureMcpForIde,
  reapplyMcpForIde: dependencies.reapplyMcpForIde,
  hasForeignMcpEntry: dependencies.hasForeignMcpEntry,
  unconfigureMcpForIde: dependencies.unconfigureMcpForIde,
  configureLspForIde: dependencies.configureLspForIde,
  unconfigureLspForIde: vi.fn(),
  configureOfficialAirtableMcp: vi.fn(),
  unconfigureOfficialAirtableMcp: vi.fn(),
  isOfficialAirtableConfigured: vi.fn(),
}));
vi.mock('../auto-config/ide-configs.js', () => ({ IDE_CONFIGS: dependencies.ideConfigs }));
vi.mock('../skills/installer.js', () => ({
  installSkill: skill.installSkill,
  checkSkill: skill.checkSkill,
  removeSkill: skill.removeSkill,
  listSkillClients: skill.listSkillClients,
}));
vi.mock('../skills/host-env.js', () => ({ skillEnv: skill.skillEnv }));
vi.mock('../settings.js', () => ({
  getSettings: () => ({
    mcp: {
      autoConfigureOnInstall: true,
      notifyOnUpdates: true,
      serverSource: 'bundled',
      useDaemon: true,
      persistCredentials: false,
      sessionCache: 'off',
      daemonPort: 8723,
      authMode: 'browser',
      httpClient: 'fetch',
      browserIdleParkMinutes: 30,
      ...settingsOverride.mcp,
    },
    ai: { autoInstallFiles: true, installScope: skill.scope },
    formula: { formatterVersion: 'v2' },
    script: { beautifyStyle: 'default', minifyLevel: 'standard' },
    auth: {
      autoRefresh: true,
      refreshIntervalHours: 12,
      loginMode: 'manual',
      browserChoice: { mode: 'auto' },
      ...settingsOverride.auth,
    },
    debug: { enabled: true, bufferSize: 1000, verboseHttp: false },
  }),
  updateSetting: dependencies.updateWebviewSetting,
  updateWebviewSetting: dependencies.updateWebviewSetting,
}));
vi.mock('../mcp/credentials-clear.js', () => ({
  clearStoredCredentialsOrWarn: credentialsClear.clearStoredCredentialsOrWarn,
}));
vi.mock('../mcp/browser-detect.js', () => ({
  detectAllBrowsers: dependencies.detectAllBrowsers,
}));
vi.mock('../mcp/server-path.js', () => ({
  getBundledServerPath: vi.fn(() => '/extension/dist/mcp/server.cjs'),
  getServerEntry: vi.fn(() => '/extension/dist/mcp/server.cjs'),
}));
vi.mock('../debug/exporter.js', () => ({ exportDebugLog: vi.fn() }));
vi.mock('../mcp/prompt-defs.js', () => ({
  BUILTIN_PROMPT_DEFS: [],
  BUILTIN_NAMES: new Set<string>(),
}));
vi.mock('../webview/html.js', () => ({ getWebviewHtml: vi.fn(() => '<html></html>') }));
vi.mock('fs/promises', () => ({
  stat: dependencies.stat,
  readdir: dependencies.readdir,
  readFile: dependencies.readFile,
  writeFile: dependencies.writeFile,
  mkdir: vi.fn(),
  rename: vi.fn(),
  unlink: vi.fn(async () => undefined),
}));

import * as vscode from 'vscode';
import { parseExtensionMessage } from '@airtable-formula/shared';
import { DashboardProvider } from '../webview/DashboardProvider.js';
import { DaemonManager } from '../mcp/daemon-manager.js';

type InboundMessage = (input: unknown) => void;

const makeContext = () => ({
  extensionUri: vscodeMock.uri('/extension'),
  extensionPath: '/extension',
  globalStorageUri: vscodeMock.uri('/host/global-storage'),
  extension: { packageJSON: { version: '9.9.9' } },
  globalState: {
    get: vi.fn((key: string, fallback?: unknown) => (
      key === 'npmVersionCheckTimestamp' ? Date.now() : fallback
    )),
    update: vi.fn(),
  },
  secrets: { get: vi.fn(), store: vi.fn(), delete: vi.fn() },
}) as any;

const mountProvider = () => {
  let inboundMessage: InboundMessage = () => {
    throw new Error('webview listener was not registered');
  };
  const view = {
    visible: true,
    webview: {
      options: {},
      html: '',
      postMessage: vscodeMock.postMessage,
      onDidReceiveMessage: vi.fn((listener: InboundMessage) => {
        inboundMessage = listener;
        return { dispose: vi.fn() };
      }),
    },
    onDidChangeVisibility: vi.fn(),
  } as any;
  const provider = new DashboardProvider(makeContext());
  provider.resolveWebviewView(view);
  return {
    provider,
    view,
    inboundMessage: (input: unknown) => inboundMessage(input),
  };
};

const waitForResult = async (id: string) => {
  await vi.waitFor(() => {
    expect(vscodeMock.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'action:result', id }),
    );
  });
};

describe('DashboardProvider webview trust boundary', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.readFile.mockReset();
    skill.scope = 'global';
    settingsOverride.mcp = {};
    settingsOverride.auth = {};
    credentialsClear.clearStoredCredentialsOrWarn.mockResolvedValue(true);
    vscodeMock.configValues.clear();
    for (const key of Object.keys(dependencies.ideConfigs)) delete dependencies.ideConfigs[key];
    dependencies.stat.mockImplementation(async (itemPath: string) => ({
      isDirectory: () => itemPath.endsWith('.chrome-profile') || itemPath.endsWith('chromium'),
      size: 12,
    }));
    dependencies.detectAllBrowsers.mockReturnValue([
      {
        found: true,
        id: 'chrome',
        channel: 'chrome',
        executablePath: '/host/chrome',
        label: 'Google Chrome',
      },
    ]);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('drops a malformed message before dispatching a side effect', async () => {
    const { provider, inboundMessage } = mountProvider();
    const debugCollector = { trace: vi.fn() };
    provider.setDebugCollector(debugCollector as any);

    inboundMessage({
      type: 'action:openStoragePath',
      id: 'abc123',
      path: 'C:\\Windows\\System32',
    });

    await vi.waitFor(() => {
      expect(vscode.env.openExternal).not.toHaveBeenCalled();
      expect(debugCollector.trace).toHaveBeenCalledWith(
        'ext',
        'webview',
        'webview:message_rejected',
        expect.objectContaining({ type: 'action:openStoragePath' }),
      );
    });
  });

  it('rejects an unknown link ID at the registered parser boundary', async () => {
    const { provider, inboundMessage } = mountProvider();
    const debugCollector = { trace: vi.fn() };
    provider.setDebugCollector(debugCollector as any);

    inboundMessage({ type: 'action:openLink', id: 'abc123', link: 'evil' });

    await vi.waitFor(() => {
      expect(vscode.env.openExternal).not.toHaveBeenCalled();
      expect(debugCollector.trace).toHaveBeenCalledWith(
        'ext',
        'webview',
        'webview:message_rejected',
        expect.objectContaining({ type: 'action:openLink' }),
      );
    });
  });

  it('maps docs to the fixed Marketplace URL', async () => {
    const { inboundMessage } = mountProvider();

    inboundMessage({
      type: 'action:openLink',
      id: 'abc123',
      link: 'docs',
    });

    await vi.waitFor(() => {
      expect(vscode.env.openExternal).toHaveBeenCalledWith(
        expect.objectContaining({
          scheme: 'https',
          authority: 'marketplace.visualstudio.com',
        }),
      );
    });
  });

  it.each([
    ['cursor', 'https://cursor.com/download'],
    ['windsurf', 'https://windsurf.com/download'],
    ['windsurf-next', 'https://windsurf.com/download'],
    ['claude-code', 'https://docs.claude.com/en/docs/claude-code/quickstart'],
    ['claude-desktop', 'https://claude.ai/download'],
    ['cline', 'https://marketplace.visualstudio.com/items?itemName=saoudrizwan.claude-dev'],
    ['amp', 'https://ampcode.com/'],
    ['opencode', 'https://opencode.ai'],
    ['codex-cli', 'https://github.com/openai/codex'],
    ['zed', 'https://zed.dev/download'],
    ['helix', 'https://helix-editor.com'],
    ['neovim', 'https://neovim.io'],
    ['gemini-cli', 'https://github.com/google-gemini/gemini-cli'],
  ] as const)('maps %s docs to the fixed host URL', async (ideId, expected) => {
    // The URL lives in the real IDE_CONFIGS (from the client table); this file mocks the module.
    const real = await vi.importActual<typeof import('../auto-config/ide-configs.js')>('../auto-config/ide-configs.js');
    dependencies.ideConfigs[ideId] = real.IDE_CONFIGS[ideId];
    const { inboundMessage } = mountProvider();

    inboundMessage({ type: 'action:openIdeDocs', id: 'abc123', ideId });

    await vi.waitFor(() => {
      expect(vscode.env.openExternal).toHaveBeenCalledWith(
        expect.objectContaining({ scheme: 'https', toString: expect.any(Function) }),
      );
      expect((vscodeMock.openExternal.mock.calls[0][0] as { toString(): string }).toString()).toBe(expected);
    });
  });

  it.each([
    ['browser-profile', '.chrome-profile'],
    ['tool-config', 'tools-config.json'],
    ['bundled-chromium', '/downloaded/chromium'],
  ] as const)('resolves %s from a freshly computed host inventory', async (entryId, suffix) => {
    const { provider, inboundMessage } = mountProvider();
    provider.setAuthManager({
      onDidChange: vi.fn(),
      getBrowserStorageDir: () => '/downloaded/chromium',
    } as any);

    inboundMessage({ type: 'action:openStoragePath', id: 'abc123', entryId });

    await waitForResult('abc123');
    const opened = vscodeMock.openExternal.mock.calls[0][0] as { fsPath: string };
    expect(opened.fsPath).toContain(suffix);
    expect(dependencies.stat).toHaveBeenCalled();
  });

  it('does not open a stale storage ID whose latest inventory entry is absent', async () => {
    dependencies.stat.mockRejectedValue(new Error('gone'));
    const { provider, inboundMessage } = mountProvider();
    provider.setAuthManager({
      onDidChange: vi.fn(),
      getBrowserStorageDir: () => '/downloaded/chromium',
    } as any);

    inboundMessage({
      type: 'action:openStoragePath',
      id: 'abc123',
      entryId: 'browser-profile',
    });

    await waitForResult('abc123');
    expect(vscode.env.openExternal).not.toHaveBeenCalled();
    expect(vscodeMock.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'abc123', ok: false }),
    );
  });

  it('strips every host path from the storage snapshot sent to the webview', async () => {
    const { provider } = mountProvider();
    provider.setAuthManager({
      onDidChange: vi.fn(),
      getBrowserStorageDir: () => '/downloaded/chromium',
    } as any);

    const info = await (provider as any)._computeStorageInfo();

    expect(info.entries).toEqual([
      expect.objectContaining({ id: 'browser-profile', exists: true }),
      expect.objectContaining({ id: 'tool-config', exists: true }),
      expect.objectContaining({ id: 'bundled-chromium', exists: true }),
    ]);
    expect(JSON.stringify(info)).not.toContain('.chrome-profile');
    expect(JSON.stringify(info)).not.toContain('tools-config.json');
    expect(JSON.stringify(info)).not.toContain('/downloaded/chromium');
  });

  it('resolves a detected browser ID against the latest host detection result', async () => {
    const { provider, inboundMessage } = mountProvider();
    provider.setAuthManager({
      onDidChange: vi.fn(),
      refreshBrowserDetection: vi.fn(),
      getDownloadedBrowserExecutablePath: vi.fn(),
    } as any);
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({
      type: 'action:setBrowserChoice',
      id: 'abc123',
      choice: { mode: 'detected', browserId: 'chrome' },
    });

    await waitForResult('abc123');
    expect(dependencies.detectAllBrowsers).toHaveBeenCalled();
    expect(vscodeMock.update).toHaveBeenCalledWith(
      'auth.browserChoice',
      {
        mode: 'custom',
        channel: 'chrome',
        executablePath: '/host/chrome',
        label: 'Google Chrome',
        detectedId: 'chrome',
      },
      1,
    );
  });

  it('does not persist a stale detected browser ID', async () => {
    dependencies.detectAllBrowsers.mockReturnValue([]);
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({
      type: 'action:setBrowserChoice',
      id: 'abc123',
      choice: { mode: 'detected', browserId: 'chrome' },
    });

    await waitForResult('abc123');
    expect(vscodeMock.update).not.toHaveBeenCalled();
    expect(vscodeMock.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'abc123', ok: false }),
    );
  });

  it.each([
    ['win32', 'C:\\Browsers\\chrome.exe', 'chrome'],
    ['win32', 'C:\\Browsers\\msedge.exe', 'msedge'],
    ['win32', 'C:\\Browsers\\chromium.exe', 'chromium'],
    ['win32', 'C:\\Browsers\\brave.exe', 'chromium'],
    ['linux', '/opt/google-chrome-stable', 'chrome'],
    ['linux', '/opt/google/chrome/chrome', 'chrome'],
    ['linux', '/opt/microsoft-edge-stable', 'msedge'],
    ['linux', '/opt/microsoft/msedge/msedge', 'msedge'],
    ['linux', '/opt/chromium-browser', 'chromium'],
    ['linux', '/opt/brave-browser', 'chromium'],
  ] as const)(
    'accepts exact %s Chromium-family executable %s',
    async (platform, executablePath, channel) => {
      Object.defineProperty(process, 'platform', { value: platform });
      vscodeMock.showOpenDialog.mockResolvedValueOnce([{ fsPath: executablePath }]);
      const { provider, inboundMessage } = mountProvider();
      vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

      inboundMessage({ type: 'action:selectCustomBrowser', id: 'pickok1' });

      await waitForResult('pickok1');
      expect(vscodeMock.update).toHaveBeenCalledWith(
        'auth.browserChoice',
        expect.objectContaining({
          mode: 'custom',
          channel,
          executablePath,
        }),
        1,
      );
    },
  );

  it.each([
    ['Google Chrome.app', 'Google Chrome', 'chrome'],
    ['Microsoft Edge.app', 'Microsoft Edge', 'msedge'],
    ['Chromium.app', 'Chromium', 'chromium'],
    ['Brave Browser.app', 'Brave Browser', 'chromium'],
  ] as const)(
    'accepts the exact macOS %s bundle layout',
    async (bundleName, executableName, channel) => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      vscodeMock.showOpenDialog.mockResolvedValueOnce([
        { fsPath: `/Applications/${bundleName}` },
      ]);
      const { provider, inboundMessage } = mountProvider();
      vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

      inboundMessage({ type: 'action:selectCustomBrowser', id: 'macok01' });

      await waitForResult('macok01');
      expect(vscodeMock.update).toHaveBeenCalledWith(
        'auth.browserChoice',
        expect.objectContaining({
          mode: 'custom',
          channel,
          executablePath: expect.stringMatching(
            new RegExp(
              `${bundleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\\\/]Contents[\\\\/]MacOS[\\\\/]${executableName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
            ),
          ),
        }),
        1,
      );
    },
  );

  it.each([
    ['win32', 'C:\\Temp\\chrome-helper.exe'],
    ['win32', 'C:\\Temp\\fake-chromium.exe'],
    ['win32', 'C:\\Temp\\msedge-old.exe'],
    ['win32', 'C:\\Temp\\brave-browser.exe.bak'],
    ['linux', '/tmp/google-chrome-wrapper'],
    ['linux', '/tmp/chromium-helper'],
    ['linux', '/tmp/microsoft-edge-old'],
    ['linux', '/tmp/brave-browser-wrapper'],
    ['linux', '/tmp/constructor'],
    ['linux', '/tmp/toString'],
    ['darwin', '/Applications/Google Chrome Helper.app'],
    ['darwin', '/tmp/Google Chrome'],
    ['darwin', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper'],
  ] as const)(
    'rejects deceptive %s near-match %s',
    async (platform, executablePath) => {
      Object.defineProperty(process, 'platform', { value: platform });
      vscodeMock.showOpenDialog.mockResolvedValueOnce([{ fsPath: executablePath }]);
      const { provider, inboundMessage } = mountProvider();
      vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

      inboundMessage({ type: 'action:selectCustomBrowser', id: 'badpick' });

      await waitForResult('badpick');
      expect(vscodeMock.update).not.toHaveBeenCalled();
      expect(vscodeMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'badpick',
          ok: false,
          error: 'Unsupported browser executable',
        }),
      );
    },
  );

  it('writes no custom path when the picker returns a non-browser executable', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vscodeMock.showOpenDialog.mockResolvedValueOnce([{ fsPath: '/host/firefox' }]);
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:selectCustomBrowser', id: 'badpick' });

    await waitForResult('badpick');
    expect(vscodeMock.update).not.toHaveBeenCalled();
  });

  it('posts matching setting results only after persistence, side effects, and pushed state', async () => {
    const order: string[] = [];
    dependencies.updateWebviewSetting.mockImplementationOnce(async () => { order.push('persist'); });
    const { provider, inboundMessage } = mountProvider();
    provider.setAuthManager({
      onDidChange: vi.fn(),
      restartAutoRefresh: vi.fn(() => { order.push('effect'); }),
    } as any);
    vi.spyOn(provider, 'pushState').mockImplementation(async () => { order.push('state'); });
    vscodeMock.postMessage.mockImplementation(async (message: { type: string }) => {
      if (message.type === 'action:result') order.push('result');
      return true;
    });

    inboundMessage({
      type: 'setting:change',
      id: 'setting1',
      change: { key: 'auth.autoRefresh', value: false },
    });

    await waitForResult('setting1');
    expect(order).toEqual(['persist', 'effect', 'state', 'result']);
    const result = {
      type: 'action:result',
      id: 'setting1',
      ok: true,
    };
    expect(vscodeMock.postMessage).toHaveBeenCalledWith(result);
    expect(parseExtensionMessage(result)).toEqual({ ok: true, value: result });
  });

  it('posts a matching failed setting result when persistence fails', async () => {
    dependencies.updateWebviewSetting.mockRejectedValueOnce(new Error('persistence failed'));
    const { inboundMessage } = mountProvider();

    inboundMessage({
      type: 'setting:change',
      id: 'setting2',
      change: { key: 'auth.loginMode', value: 'auto' },
    });

    await waitForResult('setting2');
    expect(vscodeMock.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'action:result',
        id: 'setting2',
        ok: false,
        error: expect.stringContaining('persistence failed'),
      }),
    );
  });

  it('keeps mcp.useDaemon snapshot-only and rejects it before configuration', async () => {
    const { provider, inboundMessage } = mountProvider();
    const debugCollector = { trace: vi.fn() };
    provider.setDebugCollector(debugCollector as any);

    inboundMessage({
      type: 'setting:change',
      id: 'readonly1',
      change: { key: 'mcp.useDaemon', value: false },
    });

    await vi.waitFor(() => {
      expect(debugCollector.trace).toHaveBeenCalledWith(
        'ext',
        'webview',
        'webview:message_rejected',
        expect.objectContaining({ type: 'setting:change' }),
      );
    });
    expect(dependencies.updateWebviewSetting).not.toHaveBeenCalled();
    expect(vscodeMock.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: 'readonly1', ok: true }),
    );
  });

  it('routes tool profiles and categories only through ToolProfileManager', async () => {
    const { provider, inboundMessage } = mountProvider();
    const manager = {
      setProfile: vi.fn(async () => undefined),
      toggleCategory: vi.fn(async () => undefined),
    };
    provider.setToolProfileManager(manager as any);
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({
      type: 'setting:change',
      id: 'profile',
      change: { key: 'mcp.toolProfile', value: 'read-only' },
    });
    inboundMessage({
      type: 'setting:change',
      id: 'category',
      change: { key: 'mcp.category', category: 'read', value: false },
    });

    await waitForResult('profile');
    await waitForResult('category');
    expect(manager.setProfile).toHaveBeenCalledWith('read-only');
    expect(manager.toggleCategory).toHaveBeenCalledWith('read', false);
    expect(dependencies.updateWebviewSetting).not.toHaveBeenCalled();
  });

  it('persists daemonPort without an automatic restart', async () => {
    const { provider, inboundMessage } = mountProvider();
    const applyEffect = vi.spyOn(provider, 'applyConfigurationSideEffect');
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({
      type: 'setting:change',
      id: 'port01',
      change: { key: 'mcp.daemonPort', value: 9000 },
    });

    await waitForResult('port01');
    expect(dependencies.updateWebviewSetting).toHaveBeenCalledWith({
      key: 'mcp.daemonPort',
      value: 9000,
    });
    expect(applyEffect).not.toHaveBeenCalled();
  });

  it('single-flights duplicate webview and configuration-event effects by key for one tick', async () => {
    let release!: () => void;
    const effect = new Promise<void>(resolve => { release = resolve; });
    const { provider } = mountProvider();
    const restartAutoRefresh = vi.fn(() => effect);
    provider.setAuthManager({ onDidChange: vi.fn(), restartAutoRefresh } as any);

    const first = provider.applyConfigurationSideEffect('auth.autoRefresh');
    const duplicate = provider.applyConfigurationSideEffect('auth.autoRefresh');
    release();
    await Promise.all([first, duplicate]);

    expect(restartAutoRefresh).toHaveBeenCalledTimes(1);
  });

  it('retains a completed setting effect until the next event-loop tick', async () => {
    const { provider } = mountProvider();
    const restartAutoRefresh = vi.fn();
    provider.setAuthManager({ onDidChange: vi.fn(), restartAutoRefresh } as any);

    await provider.applyConfigurationSideEffect('auth.autoRefresh');
    await provider.applyConfigurationSideEffect('auth.autoRefresh');
    expect(restartAutoRefresh).toHaveBeenCalledTimes(1);

    await new Promise(resolve => setTimeout(resolve, 0));
    await provider.applyConfigurationSideEffect('auth.autoRefresh');
    expect(restartAutoRefresh).toHaveBeenCalledTimes(2);
  });

  it('single-flights the daemon restart shared by webview and configuration events', async () => {
    const { provider } = mountProvider();
    const daemonManager = {
      getDaemonStatus: vi.fn(async () => ({
        running: true,
        healthy: true,
        port: 8723,
        bearerToken: 'host-only',
      })),
      restartDaemon: vi.fn(async () => undefined),
    };
    (provider as any)._daemonManager = daemonManager;
    (provider as any)._mcpChanged = { fire: vi.fn() };

    await Promise.all([
      provider.applyConfigurationSideEffect('mcp.authMode'),
      provider.applyConfigurationSideEffect('mcp.authMode'),
    ]);

    expect(daemonManager.restartDaemon).toHaveBeenCalledTimes(1);
  });

  it('rejects a transport effect when restarted-daemon credentials were not delivered', async () => {
    const { provider } = mountProvider();
    const daemonManager = {
      getDaemonStatus: vi.fn(async () => ({
        running: true,
        healthy: true,
        port: 8723,
        bearerToken: 'host-only',
      })),
      restartDaemon: vi.fn(async () => undefined),
    };
    (provider as any)._daemonManager = daemonManager;
    (provider as any)._mcpChanged = { fire: vi.fn() };
    (provider as any)._pushDaemonCredsIfNeeded = vi.fn(async () => false);

    await expect(
      provider.applyConfigurationSideEffect('mcp.authMode'),
    ).rejects.toThrow('credentials could not be updated');
  });

  describe('Keep the login session (mcp.sessionCache)', () => {
    const runningDaemon = () => ({
      getDaemonStatus: vi.fn(async () => ({ running: true, healthy: true, port: 8723, bearerToken: 'host-only' })),
      restartDaemon: vi.fn(async () => undefined),
      pushAuthCredentialsDetailed: vi.fn(async () => ({ delivered: true })),
    });

    it('publishes the setting in the state snapshot, and the snapshot passes the contract', async () => {
      for (const sessionCache of ['off', 'secret-store', 'file']) {
        vscodeMock.postMessage.mockClear();
        settingsOverride.mcp = { sessionCache };
        const { provider } = mountProvider();
        await provider.pushState();
        const stateMessage = (vscodeMock.postMessage.mock.calls as unknown as Array<[{ type: string; payload: any }]>)
          .map(c => c[0]).find(m => m.type === 'state:update')!;
        expect(stateMessage.payload.settings.mcp.sessionCache).toBe(sessionCache);
        expect(parseExtensionMessage(stateMessage).ok).toBe(true);
      }
    });

    it.each(['off', 'secret-store', 'file'] as const)('a dashboard change to %s is saved and runs the transport effect (the daemon restarts)', async (value) => {
      const { provider, inboundMessage } = mountProvider();
      const dm = runningDaemon();
      (provider as any)._daemonManager = dm;
      (provider as any)._mcpChanged = { fire: vi.fn() };
      vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);
      const applyEffect = vi.spyOn(provider, 'applyConfigurationSideEffect');

      inboundMessage({ type: 'setting:change', id: 'cache1', change: { key: 'mcp.sessionCache', value } });
      await waitForResult('cache1');

      expect(dependencies.updateWebviewSetting).toHaveBeenCalledWith({ key: 'mcp.sessionCache', value });
      expect(applyEffect).toHaveBeenCalledWith('mcp.sessionCache');
      expect(dm.restartDaemon).toHaveBeenCalledTimes(1);
    });

    it('a fourth value is rejected before anything is saved', async () => {
      const { provider, inboundMessage } = mountProvider();
      const debugCollector = { trace: vi.fn() };
      provider.setDebugCollector(debugCollector as any);
      inboundMessage({ type: 'setting:change', id: 'cache2', change: { key: 'mcp.sessionCache', value: 'registry' } });
      await vi.waitFor(() => expect(debugCollector.trace).toHaveBeenCalledWith(
        'ext', 'webview', 'webview:message_rejected', expect.objectContaining({ type: 'setting:change' }),
      ));
      expect(dependencies.updateWebviewSetting).not.toHaveBeenCalled();
    });

    it('with no daemon running the MCP servers are re-provisioned instead (stdio mode)', async () => {
      const { provider } = mountProvider();
      const fire = vi.fn();
      (provider as any)._daemonManager = { getDaemonStatus: vi.fn(async () => ({ running: false, healthy: false })), restartDaemon: vi.fn() };
      (provider as any)._mcpChanged = { fire };
      await provider.applyConfigurationSideEffect('mcp.sessionCache');
      expect(fire).toHaveBeenCalledTimes(1);
    });

    it('changed during the daemon restart, the daemon is restarted again with the new value', async () => {
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const { provider } = mountProvider();
      const dm = {
        ...runningDaemon(),
        restartDaemon: vi.fn()
          .mockImplementationOnce(async () => { await gate; })
          .mockImplementation(async () => undefined),
      };
      (provider as any)._daemonManager = dm;
      (provider as any)._mcpChanged = { fire: vi.fn() };

      const first = provider.applyConfigurationSideEffect('mcp.sessionCache');
      await vi.waitFor(() => expect(dm.restartDaemon).toHaveBeenCalledTimes(1));
      settingsOverride.mcp = { sessionCache: 'file' };
      const second = provider.applyConfigurationSideEffect('mcp.sessionCache');
      release();
      await Promise.all([first, second]);
      expect(dm.restartDaemon).toHaveBeenCalledTimes(2);
    });

    describe('a change also rewrites the MCP entries the extension wrote for other clients', () => {
      const configured = () => dependencies.getAllIdeStatuses.mockResolvedValueOnce([
        { ideId: 'cursor', label: 'Cursor', mcpConfigured: true },
        { ideId: 'zed', label: 'Zed', mcpConfigured: true },
      ] as never);
      const wireDaemon = (provider: any, order: string[]) => {
        const dm = runningDaemon();
        dm.restartDaemon.mockImplementation(async () => { order.push('restart'); });
        (provider as any)._daemonManager = dm;
        (provider as any)._mcpChanged = { fire: vi.fn() };
        return dm;
      };

      it.each(['file', 'off'] as const)('to %s: every configured client is re-applied, then the daemon restarts', async (value) => {
        settingsOverride.mcp = { sessionCache: value };
        configured();
        const order: string[] = [];
        const record = async (id: string) => { order.push(`rewrite:${id}`); return true; };
        dependencies.reapplyMcpForIde.mockImplementationOnce(record as never).mockImplementationOnce(record as never);
        const { provider } = mountProvider();
        const dm = wireDaemon(provider, order);

        await provider.applyConfigurationSideEffect('mcp.sessionCache');

        expect(order).toEqual(['rewrite:cursor', 'rewrite:zed', 'restart']);
        expect(dm.restartDaemon).toHaveBeenCalledTimes(1);
        expect(dependencies.configureMcpForIde).not.toHaveBeenCalled(); // the rewrite path, never the Setup path
      });

      it('a client whose file cannot be rewritten is reported and skipped; the others and the restart still happen', async () => {
        configured();
        dependencies.reapplyMcpForIde.mockRejectedValueOnce(new Error('bad file')).mockResolvedValueOnce(true);
        const { provider } = mountProvider();
        const order: string[] = [];
        const dm = wireDaemon(provider, order);

        await expect(provider.applyConfigurationSideEffect('mcp.sessionCache')).resolves.toBeUndefined();

        expect(dependencies.reapplyMcpForIde).toHaveBeenCalledTimes(2);
        expect(dm.restartDaemon).toHaveBeenCalledTimes(1);
        expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith('Airtable Formula: could not configure Cursor: bad file');
      });

      it('the other transport keys still do not rewrite client entries', async () => {
        dependencies.getAllIdeStatuses.mockClear();
        dependencies.reapplyMcpForIde.mockClear();
        for (const key of ['mcp.httpClient', 'mcp.authMode', 'mcp.browserIdleParkMinutes'] as const) {
          const { provider } = mountProvider();
          wireDaemon(provider, []);
          await provider.applyConfigurationSideEffect(key);
        }
        expect(dependencies.getAllIdeStatuses).not.toHaveBeenCalled();
        expect(dependencies.reapplyMcpForIde).not.toHaveBeenCalled();
      });
    });

    it("the config-mismatch check is given the editor's value", async () => {
      settingsOverride.mcp = { authMode: 'direct-login', sessionCache: 'secret-store' };
      const { provider } = mountProvider();
      const dm: any = Object.create(DaemonManager.prototype);
      Object.assign(dm, { configDir: '/cfg', _status: { uuid: null }, _lastStaleRestartAt: 0, _staleRestartGaveUp: false, _lastStaleWarnedUuid: null, _lastMismatchWarnedUuid: null });
      dm.getDaemonHealth = vi.fn(async () => ({ uuid: 'u1', authMode: 'direct-login', httpClient: 'fetch', sessionCache: 'off', configDir: '/cfg' }));
      dm.restartDaemon = vi.fn();
      dm.takeConfigMismatchWarning = vi.fn(async () => null);
      (provider as any)._daemonManager = dm;
      await (provider as any)._warnOnDaemonConfigMismatch();
      expect(dm.takeConfigMismatchWarning).toHaveBeenCalledWith({ authMode: 'direct-login', httpClient: 'fetch', sessionCache: 'secret-store' });
    });
  });

  describe('Keep credentials for the daemon (mcp.persistCredentials)', () => {
    const healthyDaemon = () => ({
      getDaemonStatus: vi.fn(async () => ({ running: true, healthy: true, port: 8723, bearerToken: 'host-only' })),
      pushAuthCredentialsDetailed: vi.fn(async (_payload: Record<string, unknown>, _opts?: { userInitiated?: boolean }): Promise<{ delivered: boolean; storeError?: string }> => ({ delivered: true })),
    });
    const noDaemon = () => ({
      getDaemonStatus: vi.fn(async () => ({ running: false, healthy: false })),
      pushAuthCredentialsDetailed: vi.fn(async (_payload: Record<string, unknown>, _opts?: { userInitiated?: boolean }): Promise<{ delivered: boolean; storeError?: string }> => ({ delivered: true })),
    });
    const wire = (daemonManager: ReturnType<typeof healthyDaemon> | ReturnType<typeof noDaemon>, auth: Record<string, unknown> = {}) => {
      const { provider, inboundMessage } = mountProvider();
      (provider as any)._daemonManager = daemonManager;
      (provider as any).authManager = {
        getCookie: vi.fn(async () => 'COOKIE-VALUE'),
        saveCookie: vi.fn(async () => undefined),
        saveCredentials: vi.fn(async () => undefined),
        getCredentials: vi.fn(async () => ({ email: 'a@b.test', password: 'PW', otpSecret: 'TOTP' })),
        ...auth,
      };
      return { provider, inboundMessage };
    };
    const setMode = (authMode: 'byo' | 'direct-login' | 'browser', persistCredentials: boolean) => {
      settingsOverride.mcp = { authMode, persistCredentials };
    };

    it('publishes the setting in the state snapshot', async () => {
      setMode('byo', true);
      const { provider } = mountProvider();
      await provider.pushState();
      const stateMessage = (vscodeMock.postMessage.mock.calls as unknown as Array<[{ type: string; payload: any }]>)
        .map(c => c[0]).find(m => m.type === 'state:update')!;
      expect(stateMessage.payload.settings.mcp.persistCredentials).toBe(true);
      expect(parseExtensionMessage(stateMessage).ok).toBe(true);
    });

    it('accepts the setting from the webview, writes it, and applies its side effect', async () => {
      setMode('byo', true);
      const dm = healthyDaemon();
      const { inboundMessage } = wire(dm);
      inboundMessage({ type: 'setting:change', id: 'persist1', change: { key: 'mcp.persistCredentials', value: true } });
      await waitForResult('persist1');
      expect(dependencies.updateWebviewSetting).toHaveBeenCalledWith({ key: 'mcp.persistCredentials', value: true });
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledWith({ authMode: 'byo', cookie: 'COOKIE-VALUE', persist: true }, { userInitiated: false });
    });

    it('byo, setting on: every push carries persist:true', async () => {
      setMode('byo', true);
      const dm = healthyDaemon();
      const { provider } = wire(dm);
      expect(await (provider as any)._pushDaemonCredsIfNeeded()).toBe(true);
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledWith({ authMode: 'byo', cookie: 'COOKIE-VALUE', persist: true }, { userInitiated: false });
    });

    it('direct-login, setting on: the push carries persist:true next to the credentials', async () => {
      setMode('direct-login', true);
      const dm = healthyDaemon();
      const { provider } = wire(dm);
      await (provider as any)._pushDaemonCredsIfNeeded();
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledWith({
        authMode: 'direct-login', email: 'a@b.test', password: 'PW', totpSecret: 'TOTP', persist: true,
      }, { userInitiated: false });
    });

    it.each(['byo', 'direct-login'] as const)('%s, setting off: the push has no persist key at all', async (mode) => {
      setMode(mode, false);
      const dm = healthyDaemon();
      const { provider } = wire(dm);
      await (provider as any)._pushDaemonCredsIfNeeded();
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1);
      expect('persist' in dm.pushAuthCredentialsDetailed.mock.calls[0][0]).toBe(false);
    });

    it('turning it ON with a daemon running pushes now with persist:true', async () => {
      setMode('byo', true);
      const dm = healthyDaemon();
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1);
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledWith({ authMode: 'byo', cookie: 'COOKIE-VALUE', persist: true }, { userInitiated: false });
      expect(credentialsClear.clearStoredCredentialsOrWarn).not.toHaveBeenCalled();
    });

    it('turning it ON with no daemon does nothing until one appears', async () => {
      setMode('byo', true);
      const dm = noDaemon();
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(dm.pushAuthCredentialsDetailed).not.toHaveBeenCalled();
      expect(credentialsClear.clearStoredCredentialsOrWarn).not.toHaveBeenCalled();
    });

    it('turning it ON when the daemon refuses the push tells the user nothing was saved yet', async () => {
      setMode('byo', true);
      const dm = healthyDaemon();
      dm.pushAuthCredentialsDetailed.mockResolvedValue({ delivered: false });
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('Keep credentials for the daemon'));
    });

    it('turning it OFF with a healthy daemon pushes persist:false and does NOT run the CLI', async () => {
      setMode('direct-login', false);
      const dm = healthyDaemon();
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1);
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledWith({
        authMode: 'direct-login', email: 'a@b.test', password: 'PW', totpSecret: 'TOTP', persist: false,
      }, { userInitiated: false });
      expect(credentialsClear.clearStoredCredentialsOrWarn).not.toHaveBeenCalled();
    });

    it('turning it OFF with no daemon runs the bundled `credentials clear` and pushes nothing', async () => {
      setMode('byo', false);
      const dm = noDaemon();
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(dm.pushAuthCredentialsDetailed).not.toHaveBeenCalled();
      expect(credentialsClear.clearStoredCredentialsOrWarn).toHaveBeenCalledTimes(1);
      expect(credentialsClear.clearStoredCredentialsOrWarn).toHaveBeenCalledWith({
        extensionPath: '/extension',
        configDir: expect.stringMatching(/\.airtable-user-mcp$/),
      });
    });

    it('turning it OFF when there is nothing to push (no cookie) still removes the stored copy', async () => {
      setMode('byo', false);
      const dm = healthyDaemon();
      const { provider } = wire(dm, { getCookie: vi.fn(async () => undefined) });
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(dm.pushAuthCredentialsDetailed).not.toHaveBeenCalled();
      expect(credentialsClear.clearStoredCredentialsOrWarn).toHaveBeenCalledTimes(1);
    });

    it('turning it OFF when the daemon did not take the push falls back to the CLI', async () => {
      setMode('byo', false);
      const dm = healthyDaemon();
      dm.pushAuthCredentialsDetailed.mockResolvedValue({ delivered: false });
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(credentialsClear.clearStoredCredentialsOrWarn).toHaveBeenCalledTimes(1);
    });

    it('turning it OFF when the daemon says the stored copy could not be deleted falls back to the CLI', async () => {
      setMode('byo', false);
      const dm = healthyDaemon();
      dm.pushAuthCredentialsDetailed.mockResolvedValue({ delivered: true, storeError: 'STORE_DELETE_FAILED: access denied' });
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1);
      expect(credentialsClear.clearStoredCredentialsOrWarn).toHaveBeenCalledTimes(1);
    });

    it('turning it OFF when nothing was stored (delivered, no error) does not run the CLI', async () => {
      setMode('byo', false);
      const dm = healthyDaemon();
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(credentialsClear.clearStoredCredentialsOrWarn).not.toHaveBeenCalled();
    });

    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(r => { resolve = r; });
      return { promise, resolve };
    };
    const persistFlags = (dm: ReturnType<typeof healthyDaemon>) => dm.pushAuthCredentialsDetailed.mock.calls.map(c => c[0].persist);

    it('ON then OFF while the first effect is still pending ends OFF: the last push says persist:false', async () => {
      setMode('byo', true);
      const gate = deferred();
      const dm = healthyDaemon();
      dm.pushAuthCredentialsDetailed.mockImplementationOnce(async () => { await gate.promise; return { delivered: true }; });
      const { provider } = wire(dm);

      const first = provider.applyConfigurationSideEffect('mcp.persistCredentials');
      await vi.waitFor(() => expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1));
      setMode('byo', false);                                        // the user switches it off meanwhile
      const second = provider.applyConfigurationSideEffect('mcp.persistCredentials');
      gate.resolve();
      await Promise.all([first, second]);

      expect(persistFlags(dm)).toEqual([true, false]);
      expect(credentialsClear.clearStoredCredentialsOrWarn).not.toHaveBeenCalled();
    });

    it('ON then OFF with no daemon ends with the CLI clear', async () => {
      setMode('byo', true);
      const gate = deferred();
      const dm = noDaemon();
      dm.getDaemonStatus.mockImplementationOnce(async () => { await gate.promise; return { running: false, healthy: false }; });
      const { provider } = wire(dm);

      const first = provider.applyConfigurationSideEffect('mcp.persistCredentials');
      await vi.waitFor(() => expect(dm.getDaemonStatus).toHaveBeenCalledTimes(1));
      setMode('byo', false);
      const second = provider.applyConfigurationSideEffect('mcp.persistCredentials');
      gate.resolve();
      await Promise.all([first, second]);

      expect(credentialsClear.clearStoredCredentialsOrWarn).toHaveBeenCalledTimes(1);
    });

    it('OFF then ON while the first effect is still pending ends ON', async () => {
      setMode('byo', false);
      const gate = deferred();
      const dm = healthyDaemon();
      dm.pushAuthCredentialsDetailed.mockImplementationOnce(async () => { await gate.promise; return { delivered: true }; });
      const { provider } = wire(dm);

      const first = provider.applyConfigurationSideEffect('mcp.persistCredentials');
      await vi.waitFor(() => expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1));
      setMode('byo', true);
      const second = provider.applyConfigurationSideEffect('mcp.persistCredentials');
      gate.resolve();
      await Promise.all([first, second]);

      expect(persistFlags(dm)).toEqual([false, true]);
    });

    it('does not run again when the setting did not change meanwhile', async () => {
      setMode('byo', true);
      const gate = deferred();
      const dm = healthyDaemon();
      dm.pushAuthCredentialsDetailed.mockImplementationOnce(async () => { await gate.promise; return { delivered: true }; });
      const { provider } = wire(dm);
      const first = provider.applyConfigurationSideEffect('mcp.persistCredentials');
      await vi.waitFor(() => expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1));
      const second = provider.applyConfigurationSideEffect('mcp.persistCredentials');
      gate.resolve();
      await Promise.all([first, second]);
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1);
    });

    // A daemon that predates the feature ignores `persist` and answers a plain {ok:true}.
    const TOO_OLD = 'daemon too old to manage its stored copy';
    const OLD_DAEMON_WARNING = "The running Airtable MCP daemon is an older version and cannot save credentials to the operating system's secret store. Restart the daemon to apply this setting.";
    const olderDaemon = (opts: { restartPending: boolean }) => {
      const dm = healthyDaemon() as ReturnType<typeof healthyDaemon> & Record<string, any>;
      dm.pushAuthCredentialsDetailed.mockResolvedValue({ delivered: true, storeError: TOO_OLD });
      dm.getDaemonHealth = vi.fn(async () => ({ uuid: 'u1', version: '9.8.0' }));
      dm.staleRestartPending = vi.fn(() => opts.restartPending);
      dm.restartDaemon = vi.fn(async () => undefined);
      return dm;
    };

    it('turning it OFF against a daemon that predates the feature still removes the stored copy with the CLI', async () => {
      setMode('byo', false);
      const dm = olderDaemon({ restartPending: false });
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1);
      expect(credentialsClear.clearStoredCredentialsOrWarn).toHaveBeenCalledTimes(1);
      expect(vscodeMock.showWarningMessage).not.toHaveBeenCalled();
    });

    it('turning it ON against such a daemon warns once, with a Restart daemon button, when no update restart is coming', async () => {
      setMode('byo', true);
      const dm = olderDaemon({ restartPending: false });
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');   // and every later push
      expect(vscodeMock.showWarningMessage).toHaveBeenCalledTimes(1);
      expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(OLD_DAEMON_WARNING, 'Restart daemon');
    });

    it('... and says nothing when the update path is about to restart that older daemon anyway', async () => {
      setMode('byo', true);
      const dm = olderDaemon({ restartPending: true });
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(vscodeMock.showWarningMessage).not.toHaveBeenCalled();
    });

    it('the button restarts the daemon', async () => {
      setMode('byo', true);
      const dm = olderDaemon({ restartPending: false });
      vscodeMock.showWarningMessage.mockResolvedValueOnce('Restart daemon');
      const { provider } = wire(dm);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      await vi.waitFor(() => expect(dm.restartDaemon).toHaveBeenCalledTimes(1));
    });

    describe('an incomplete set is skipped, not pushed', () => {
      // The daemon answers 400 to a push missing what its mode needs; sending one used to replace its credentials with nothing.
      it.each([
        ['byo with a blank cookie', 'byo', { getCookie: vi.fn(async () => '   ') }],
        ['byo with no cookie', 'byo', { getCookie: vi.fn(async () => undefined) }],
        ['direct-login with no stored credentials (a missing email or password)', 'direct-login', { getCredentials: vi.fn(async () => undefined) }],
        ['direct-login with a blank password', 'direct-login', { getCredentials: vi.fn(async () => ({ email: 'a@b.test', password: '  ' })) }],
        ['direct-login with a blank email', 'direct-login', { getCredentials: vi.fn(async () => ({ email: ' ', password: 'PW' })) }],
      ] as const)('%s', async (_name, mode, auth) => {
        setMode(mode, true);
        const dm = healthyDaemon();
        const { provider } = wire(dm, auth);
        expect(await (provider as any)._pushDaemonCredsIfNeeded({ userInitiated: true })).toBe(true);
        expect(await (provider as any)._pushDaemonCreds()).toBe('skipped');
        expect(dm.pushAuthCredentialsDetailed).not.toHaveBeenCalled();
      });

      it('a blank TOTP secret is left out of the set, not sent as an empty field', async () => {
        setMode('direct-login', false);
        const dm = healthyDaemon();
        const { provider } = wire(dm, { getCredentials: vi.fn(async () => ({ email: 'a@b.test', password: 'PW', otpSecret: '  ' })) });
        await (provider as any)._pushDaemonCredsIfNeeded();
        expect(dm.pushAuthCredentialsDetailed.mock.calls[0][0]).toEqual({ authMode: 'direct-login', email: 'a@b.test', password: 'PW' });
      });

      it('with only a cookie stored and the mode switched to direct-login, nothing is pushed', async () => {
        setMode('direct-login', false);
        const dm = healthyDaemon();
        const { provider } = wire(dm, { getCredentials: vi.fn(async () => undefined) });
        await (provider as any)._pushDaemonCredsIfNeeded();
        expect(dm.pushAuthCredentialsDetailed).not.toHaveBeenCalled();
      });
    });

    it('a refused push (400) is one failed push: saving the cookie warns once and does not retry', async () => {
      setMode('byo', false);
      const dm = healthyDaemon();
      dm.pushAuthCredentialsDetailed.mockResolvedValue({ delivered: false });
      const { provider, inboundMessage } = wire(dm);
      vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);
      inboundMessage({ type: 'auth:saveCookie', id: 'cookie400', cookie: 'COOKIE-VALUE' });
      await waitForResult('cookie400');
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1);
      expect(vscodeMock.showWarningMessage).toHaveBeenCalledTimes(1);
      expect(String(vscodeMock.showWarningMessage.mock.calls[0][0])).not.toContain('COOKIE-VALUE');
    });

    it('turning it OFF never puts a credential value in anything it hands the CLI helper', async () => {
      setMode('direct-login', false);
      const { provider } = wire(noDaemon());
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      const handed = JSON.stringify(credentialsClear.clearStoredCredentialsOrWarn.mock.calls);
      for (const secret of ['COOKIE-VALUE', 'PW', 'TOTP', 'a@b.test']) expect(handed).not.toContain(secret);
    });
  });

  describe('userInitiated: which pushes may lift the server\'s login-attempt limit', () => {
    const daemon = () => ({
      getDaemonStatus: vi.fn(async () => ({ running: true, healthy: true, port: 8723, bearerToken: 'host-only' })),
      pushAuthCredentialsDetailed: vi.fn(async (_payload: Record<string, unknown>, _opts?: { userInitiated?: boolean }): Promise<{ delivered: boolean; storeError?: string }> => ({ delivered: true })),
    });
    const wireUp = (dm: ReturnType<typeof daemon>, authMode: 'byo' | 'direct-login', persistCredentials: boolean) => {
      settingsOverride.mcp = { authMode, persistCredentials };
      const { provider, inboundMessage } = mountProvider();
      vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);
      (provider as any)._daemonManager = dm;
      (provider as any)._mcpChanged = { fire: vi.fn() };
      (provider as any).authManager = {
        getCookie: vi.fn(async () => 'COOKIE-VALUE'),
        getCredentials: vi.fn(async () => ({ email: 'a@b.test', password: 'PW', otpSecret: 'TOTP' })),
        saveCookie: vi.fn(async () => undefined),
        saveCredentials: vi.fn(async () => undefined),
      };
      return { provider, inboundMessage };
    };
    const optsOf = (dm: ReturnType<typeof daemon>) => dm.pushAuthCredentialsDetailed.mock.calls.map(c => c[1]);

    it.each([true, false])('saving credentials (direct-login, persist setting %s) pushes with userInitiated:true and the persist field unchanged', async (persist) => {
      const dm = daemon();
      const { inboundMessage } = wireUp(dm, 'direct-login', persist);
      inboundMessage({ type: 'action:saveCredentials', id: 'savecred1', email: 'a@b.test', password: 'PW', otpSecret: 'TOTP' });
      await waitForResult('savecred1');
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1);
      const [payload, opts] = dm.pushAuthCredentialsDetailed.mock.calls[0];
      expect(opts).toEqual({ userInitiated: true });
      expect('persist' in payload).toBe(persist);
      expect(payload.persist).toBe(persist ? true : undefined);
      expect(payload).not.toHaveProperty('userInitiated');
    });

    it.each([true, false])('saving the cookie (byo, persist setting %s) pushes with userInitiated:true and the persist field unchanged', async (persist) => {
      const dm = daemon();
      const { inboundMessage } = wireUp(dm, 'byo', persist);
      inboundMessage({ type: 'auth:saveCookie', id: 'cookie1', cookie: 'COOKIE-VALUE' });
      await waitForResult('cookie1');
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1);
      const [payload, opts] = dm.pushAuthCredentialsDetailed.mock.calls[0];
      expect(opts).toEqual({ userInitiated: true });
      expect('persist' in payload).toBe(persist);
    });

    it.each([true, false])('activation (setDaemonManager) pushes without userInitiated (persist setting %s)', async (persist) => {
      const dm = daemon();
      const { provider } = wireUp(dm, 'byo', persist);
      provider.setDaemonManager(dm as any);
      await vi.waitFor(() => expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalled());
      expect(optsOf(dm)).toEqual([{ userInitiated: false }]);
    });

    it('the dashboard opening ("ready") re-pushes without userInitiated', async () => {
      const dm = daemon();
      const { inboundMessage } = wireUp(dm, 'byo', true);
      inboundMessage({ type: 'ready' });
      await vi.waitFor(() => expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalled());
      expect(optsOf(dm)).toEqual([{ userInitiated: false }]);
    });

    it.each([true, false])('switching "Keep credentials" ON or OFF (now %s) never sets userInitiated', async (persist) => {
      const dm = daemon();
      const { provider } = wireUp(dm, 'direct-login', persist);
      await provider.applyConfigurationSideEffect('mcp.persistCredentials');
      expect(dm.pushAuthCredentialsDetailed).toHaveBeenCalledTimes(1);
      expect(optsOf(dm)).toEqual([{ userInitiated: false }]);
    });

    it('the push the lockfile watcher, visibility change and daemon start make (the default call) never sets it', async () => {
      const dm = daemon();
      const { provider } = wireUp(dm, 'byo', false);
      await (provider as any)._pushDaemonCredsIfNeeded();
      expect(optsOf(dm)).toEqual([{ userInitiated: false }]);
    });

    it('a transport-setting restart re-pushes without userInitiated', async () => {
      const dm = { ...daemon(), restartDaemon: vi.fn(async () => undefined) };
      const { provider } = wireUp(dm as any, 'byo', true);
      await provider.applyConfigurationSideEffect('mcp.authMode');
      expect(dm.restartDaemon).toHaveBeenCalledTimes(1);
      expect(optsOf(dm as any)).toEqual([{ userInitiated: false }]);
    });

    it('source guard: exactly the two save handlers ask for userInitiated', () => {
      const src = readFileSync(new URL('../webview/DashboardProvider.ts', import.meta.url), 'utf8');
      const requesting = src.match(/_pushDaemonCredsIfNeeded\(\{ userInitiated: true \}\)/g) ?? [];
      expect(requesting).toHaveLength(2);
      const saveCreds = src.split("msg.type === 'action:saveCredentials'")[1]!.split("msg.type === 'auth:saveCookie'")[0]!;
      const saveCookie = src.split("msg.type === 'auth:saveCookie'")[1]!.split("msg.type === 'auth:clearCookie'")[0]!;
      expect(saveCreds).toContain('_pushDaemonCredsIfNeeded({ userInitiated: true })');
      expect(saveCookie).toContain('_pushDaemonCredsIfNeeded({ userInitiated: true })');
      expect((src.match(/userInitiated: true/g) ?? []).length).toBe(2);
    });
  });

  describe('a configuration effect already running when the setting changes again', () => {
    // applyConfigurationSideEffect single-flights per key (the dashboard and onDidChangeConfiguration both
    // fire it). The joined call must not swallow the newer value: the effect runs again until the value it
    // acted on is the one now in force.
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(r => { resolve = r; });
      return { promise, resolve };
    };

    it('auth.autoRefresh: flipped while the first restart is pending, the effect runs a second time', async () => {
      const gate = deferred();
      const { provider } = mountProvider();
      const restartAutoRefresh = vi.fn()
        .mockImplementationOnce(async () => { await gate.promise; })
        .mockImplementation(async () => undefined);
      (provider as any).authManager = { restartAutoRefresh };

      const first = provider.applyConfigurationSideEffect('auth.autoRefresh');
      await vi.waitFor(() => expect(restartAutoRefresh).toHaveBeenCalledTimes(1));
      settingsOverride.auth = { autoRefresh: false };
      const second = provider.applyConfigurationSideEffect('auth.autoRefresh');
      gate.resolve();
      await Promise.all([first, second]);
      expect(restartAutoRefresh).toHaveBeenCalledTimes(2);
    });

    it('mcp.authMode: changed during the daemon restart, the daemon is restarted again with the new value', async () => {
      const gate = deferred();
      const { provider } = mountProvider();
      const dm = {
        getDaemonStatus: vi.fn(async () => ({ running: true, healthy: true, port: 8723, bearerToken: 'host-only' })),
        restartDaemon: vi.fn()
          .mockImplementationOnce(async () => { await gate.promise; })
          .mockImplementation(async () => undefined),
      };
      (provider as any)._daemonManager = dm;
      (provider as any)._mcpChanged = { fire: vi.fn() };

      const first = provider.applyConfigurationSideEffect('mcp.authMode');
      await vi.waitFor(() => expect(dm.restartDaemon).toHaveBeenCalledTimes(1));
      settingsOverride.mcp = { authMode: 'byo' };
      const second = provider.applyConfigurationSideEffect('mcp.authMode');
      gate.resolve();
      await Promise.all([first, second]);
      expect(dm.restartDaemon).toHaveBeenCalledTimes(2);
    });

    it('stops after a bounded number of repeats if the setting never settles', async () => {
      const { provider } = mountProvider();
      let n = 0;
      const restartAutoRefresh = vi.fn(async () => { settingsOverride.auth = { autoRefresh: n++ % 2 !== 0 }; });
      (provider as any).authManager = { restartAutoRefresh };
      await provider.applyConfigurationSideEffect('auth.autoRefresh');
      expect(restartAutoRefresh.mock.calls.length).toBeGreaterThan(1);
      expect(restartAutoRefresh.mock.calls.length).toBeLessThanOrEqual(5);
    });
  });

  describe('an older daemon after an extension update', () => {
    // Real decision logic (DaemonManager.takeStaleDaemonAction) behind a scripted daemon: the bundled
    // server here is 9.9.9 (the version.json the vscode mock serves).
    const BUNDLED = '9.9.9';
    const OLD_NOTICE = (daemon: string, bundled = BUNDLED) =>
      `The Airtable MCP daemon was started by another app and runs an older server (${daemon}; this editor bundles ${bundled}). Restart it to use the new server; that will also apply this editor's settings.`;
    const ownHealth = (version: string, uuid = 'u1') => ({ uuid, version, authMode: 'browser', httpClient: 'fetch', configDir: '/cfg' });

    const setup = (healths: Array<Record<string, unknown> | null>, restart: () => Promise<void> = async () => undefined) => {
      const real = DaemonManager.prototype as any;
      const dm: any = Object.create(real);
      Object.assign(dm, {
        configDir: '/cfg',
        _status: { uuid: null },
        _lastStaleRestartAt: 0,
        _staleRestartGaveUp: false,
        _lastStaleWarnedUuid: null,
        _lastMismatchWarnedUuid: null,
      });
      let call = 0;
      dm.getDaemonHealth = vi.fn(async () => healths[Math.min(call++, healths.length - 1)]);
      dm.restartDaemon = vi.fn(restart);
      dm.takeConfigMismatchWarning = vi.fn(async () => null);
      const { provider } = mountProvider();
      (provider as any)._daemonManager = dm;
      return { provider, dm };
    };
    const check = (provider: any) => provider._warnOnDaemonConfigMismatch();
    const messages = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map(c => c[0]);

    it('restarts the editor\'s own older daemon and reports the versions it actually observed', async () => {
      const { provider, dm } = setup([ownHealth('9.8.0'), ownHealth(BUNDLED, 'u2')]);
      await check(provider);
      expect(dm.restartDaemon).toHaveBeenCalledTimes(1);
      expect(messages(vscodeMock.showInformationMessage)).toEqual([
        `Restarted the Airtable MCP daemon so it runs the updated server (9.8.0 → ${BUNDLED}).`,
      ]);
      expect(vscodeMock.showWarningMessage).not.toHaveBeenCalled();
    });

    it('a restart that leaves an older daemon running claims no success, warns, and is never retried this session', async () => {
      const { provider, dm } = setup([ownHealth('9.8.0'), ownHealth('9.8.0', 'u2')]);
      await check(provider);
      expect(vscodeMock.showInformationMessage).not.toHaveBeenCalled();
      expect(messages(vscodeMock.showWarningMessage)).toEqual([OLD_NOTICE('9.8.0')]);
      expect(vscodeMock.showWarningMessage.mock.calls[0][1]).toBe('Restart daemon');

      // the lockfile watch (and ten minutes, and a day) later: still no second automatic attempt, no second warning
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
        dm.getDaemonHealth.mockResolvedValue(ownHealth('9.8.0', 'u2'));
        await check(provider);
        await check(provider);
      } finally { vi.useRealTimers(); }
      expect(dm.restartDaemon).toHaveBeenCalledTimes(1);
      expect(vscodeMock.showWarningMessage).toHaveBeenCalledTimes(1);
      expect(vscodeMock.showInformationMessage).not.toHaveBeenCalled();
    });

    it('a restart after which no daemon answers is not reported as a success either', async () => {
      const { provider, dm } = setup([ownHealth('9.8.0'), null]);
      await check(provider);
      expect(dm.restartDaemon).toHaveBeenCalledTimes(1);
      expect(vscodeMock.showInformationMessage).not.toHaveBeenCalled();
      expect(messages(vscodeMock.showWarningMessage)).toEqual([OLD_NOTICE('unknown')]);
    });

    it.each([
      ['another authMode', { authMode: 'direct-login' }],
      ['another httpClient', { httpClient: 'impit' }],
      ['another configDir', { configDir: '/somebody/else' }],
      ['no reported configDir', { configDir: undefined }],
    ])('a daemon with %s is not restarted: one warning per daemon, with the Restart button', async (_n, change) => {
      const { provider, dm } = setup([{ ...ownHealth('9.8.0'), ...change }]);
      await check(provider);
      await check(provider);
      expect(dm.restartDaemon).not.toHaveBeenCalled();
      expect(messages(vscodeMock.showWarningMessage)).toEqual([OLD_NOTICE('9.8.0')]);
      expect(vscodeMock.showWarningMessage.mock.calls[0][1]).toBe('Restart daemon');
      // the config-mismatch warning for the same daemon is not stacked on top
      expect(dm.takeConfigMismatchWarning).not.toHaveBeenCalled();
    });

    it('the Restart daemon button restarts it', async () => {
      const { provider, dm } = setup([{ ...ownHealth('9.8.0'), authMode: 'direct-login' }]);
      vscodeMock.showWarningMessage.mockResolvedValueOnce('Restart daemon');
      await check(provider);
      await vi.waitFor(() => expect(dm.restartDaemon).toHaveBeenCalledTimes(1));
    });

    it('a daemon that is already current starts nothing', async () => {
      const { provider, dm } = setup([ownHealth(BUNDLED)]);
      await check(provider);
      expect(dm.restartDaemon).not.toHaveBeenCalled();
      expect(vscodeMock.showWarningMessage).not.toHaveBeenCalled();
      expect(vscodeMock.showInformationMessage).not.toHaveBeenCalled();
    });
  });

  it('single-flights the IDE rewrite shared by webview and configuration events', async () => {
    dependencies.getAllIdeStatuses.mockResolvedValueOnce([
      { ideId: 'cursor', mcpConfigured: true },
    ]);
    const { provider } = mountProvider();

    await Promise.all([
      provider.applyConfigurationSideEffect('mcp.serverSource'),
      provider.applyConfigurationSideEffect('mcp.serverSource'),
    ]);

    // The rewrite re-applies (only entries we wrote); it never calls the explicit Setup path.
    expect(dependencies.reapplyMcpForIde).toHaveBeenCalledTimes(1);
    expect(dependencies.configureMcpForIde).not.toHaveBeenCalled();
  });

  it.each([
    ['action:delete-prompt', 'Delete prompt "custom-one"?', 'Delete'],
    ['action:reset-prompt', 'Reset prompt "custom-one" to its built-in definition?', 'Reset'],
  ] as const)('uses a native modal before %s mutation', async (type, copy, button) => {
    vscodeMock.showWarningMessage.mockResolvedValueOnce(button);
    const { provider, inboundMessage } = mountProvider();
    const mutate = vi.spyOn(provider as any, '_writePromptConfig').mockResolvedValue(undefined);
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type, id: 'prompt1', name: 'custom-one' });

    await waitForResult('prompt1');
    expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(copy, { modal: true }, button);
    expect(vscodeMock.showWarningMessage.mock.invocationCallOrder[0])
      .toBeLessThan(mutate.mock.invocationCallOrder[0]);
  });

  it.each(['action:delete-prompt', 'action:reset-prompt'] as const)(
    'posts explicit cancellation for %s',
    async type => {
      vscodeMock.showWarningMessage.mockResolvedValueOnce(undefined);
      const { provider, inboundMessage } = mountProvider();
      const mutate = vi.spyOn(provider as any, '_writePromptConfig').mockResolvedValue(undefined);

      inboundMessage({ type, id: 'prompt2', name: 'custom-one' });

      await waitForResult('prompt2');
      expect(mutate).not.toHaveBeenCalled();
      expect(vscodeMock.postMessage).toHaveBeenCalledWith({
        type: 'action:result',
        id: 'prompt2',
        ok: false,
        error: 'Cancelled',
        cancelled: true,
      });
    },
  );

  it('uses fixed host copy for unsaved-prompt confirmation and returns the native choice', async () => {
    vscodeMock.showWarningMessage.mockResolvedValueOnce('Discard');
    const { inboundMessage } = mountProvider();

    inboundMessage({
      type: 'confirmation:request',
      id: 'confirm1',
      kind: 'discard-prompt-edits',
    });

    await vi.waitFor(() => {
      expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(
        'Discard unsaved prompt changes?',
        { modal: true },
        'Discard',
      );
      expect(vscodeMock.postMessage).toHaveBeenCalledWith({
        type: 'confirmation:result',
        id: 'confirm1',
        confirmed: true,
      });
    });
  });

  it('traces rejected credentials without credential contents', async () => {
    const { provider, inboundMessage } = mountProvider();
    const debugCollector = { trace: vi.fn() };
    provider.setDebugCollector(debugCollector as any);

    inboundMessage({
      type: 'action:saveCredentials',
      id: 'abc123',
      email: 'user@example.test',
      password: 'top-secret-password',
      otpSecret: '',
      extra: true,
    });

    await vi.waitFor(() => expect(debugCollector.trace).toHaveBeenCalled());
    expect(JSON.stringify(debugCollector.trace.mock.calls)).not.toContain('top-secret-password');
    expect(JSON.stringify(debugCollector.trace.mock.calls)).not.toContain('user@example.test');
  });

  it('settles auth:saveCookie with the exact request ID after success', async () => {
    const id = '0123456789abcdef01234567';
    const saveCookie = vi.fn().mockResolvedValue(undefined);
    const { provider, inboundMessage } = mountProvider();
    provider.setAuthManager({
      onDidChange: vi.fn(),
      saveCookie,
    } as any);
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({
      type: 'auth:saveCookie',
      id,
      cookie: 'session=top-secret',
    });

    await waitForResult(id);
    expect(saveCookie).toHaveBeenCalledWith('session=top-secret');
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({
      type: 'action:result',
      id,
      ok: true,
    });
  });

  it('settles auth:saveCookie with a secret-safe failure for the exact request ID', async () => {
    const id = '1123456789abcdef01234567';
    const secret = 'session=top-secret';
    const saveCookie = vi
      .fn()
      .mockRejectedValue(new Error(`keychain rejected ${secret}`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { provider, inboundMessage } = mountProvider();
    provider.setAuthManager({
      onDidChange: vi.fn(),
      saveCookie,
    } as any);
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'auth:saveCookie', id, cookie: secret });

    await waitForResult(id);
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({
      type: 'action:result',
      id,
      ok: false,
      error: 'Failed to save the Airtable session cookie',
    });
    expect(JSON.stringify(vscodeMock.postMessage.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(vscodeMock.showErrorMessage.mock.calls)).not.toContain(
      secret,
    );
    warn.mockRestore();
  });

  it('settles auth:clearCookie with the exact request ID after success', async () => {
    const id = '2123456789abcdef01234567';
    const clearCookie = vi.fn().mockResolvedValue(undefined);
    const dropDaemonCredentials = vi.fn().mockResolvedValue(undefined);
    const { provider, inboundMessage } = mountProvider();
    provider.setAuthManager({
      onDidChange: vi.fn(),
      clearCookie,
      dropDaemonCredentials,
    } as any);
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'auth:clearCookie', id });

    await waitForResult(id);
    expect(clearCookie).toHaveBeenCalledOnce();
    expect(dropDaemonCredentials).toHaveBeenCalledOnce();
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({
      type: 'action:result',
      id,
      ok: true,
    });
  });

  it('settles auth:clearCookie with a secret-safe failure for the exact request ID', async () => {
    const id = '3123456789abcdef01234567';
    const secret = 'session=top-secret';
    const clearCookie = vi
      .fn()
      .mockRejectedValue(new Error(`keychain rejected ${secret}`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { provider, inboundMessage } = mountProvider();
    provider.setAuthManager({
      onDidChange: vi.fn(),
      clearCookie,
    } as any);
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'auth:clearCookie', id });

    await waitForResult(id);
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({
      type: 'action:result',
      id,
      ok: false,
      error: 'Failed to clear the saved Airtable session cookie',
    });
    expect(JSON.stringify(vscodeMock.postMessage.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    expect(JSON.stringify(vscodeMock.showErrorMessage.mock.calls)).not.toContain(
      secret,
    );
    warn.mockRestore();
  });

  it.each([
    ['auth:saveCookie', '4123456789abcdef01234567'],
    ['auth:clearCookie', '5123456789abcdef01234567'],
  ] as const)(
    'settles %s when the authentication manager is unavailable',
    async (type, id) => {
      const { inboundMessage } = mountProvider();

      inboundMessage(
        type === 'auth:saveCookie'
          ? { type, id, cookie: 'session=top-secret' }
          : { type, id },
      );

      await waitForResult(id);
      expect(vscodeMock.postMessage).toHaveBeenCalledWith({
        type: 'action:result',
        id,
        ok: false,
        error: 'Airtable authentication is unavailable',
      });
    },
  );

  it('sets localResourceRoots to exactly dist/webview under the extension URI', () => {
    const { view } = mountProvider();

    expect(view.webview.options).toEqual({
      enableScripts: true,
      localResourceRoots: [
        expect.objectContaining({ fsPath: '/extension/dist/webview' }),
      ],
    });
  });

  it('publishes useDaemon as read-only state with the current idle-park setting', async () => {
    const { provider } = mountProvider();

    await provider.pushState();

    const stateMessage = vscodeMock.postMessage.mock.calls
      .map(call => call[0])
      .find(message => message.type === 'state:update');
    expect(stateMessage.payload.settings.mcp).toEqual(
      expect.objectContaining({
        useDaemon: true,
        persistCredentials: false,
        browserIdleParkMinutes: 30,
      }),
    );
    expect(parseExtensionMessage(stateMessage)).toEqual({
      ok: true,
      value: stateMessage,
    });
  });

  it('action:installSkill runs one scope-wide install and answers the action', async () => {
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:installSkill', id: 'skill1' });

    await waitForResult('skill1');
    expect(skill.installSkill).toHaveBeenCalledOnce();
    expect(skill.installSkill).toHaveBeenCalledWith('global', skill.env);
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'skill1', ok: true });
  });

  it('action:removeSkill runs removeSkill with the configured scope', async () => {
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:removeSkill', id: 'skill2' });

    await waitForResult('skill2');
    expect(skill.removeSkill).toHaveBeenCalledOnce();
    expect(skill.removeSkill).toHaveBeenCalledWith('global', skill.env);
    expect(skill.installSkill).not.toHaveBeenCalled();
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'skill2', ok: true });
  });

  it('action:removeSkill in project scope with no folder open warns instead of answering removed', async () => {
    skill.scope = 'project';
    skill.skillEnv.mockResolvedValueOnce({ ...skill.env, workspaceRoot: null });
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:removeSkill', id: 'skill3' });

    await waitForResult('skill3');
    expect(skill.removeSkill).not.toHaveBeenCalled();
    const warning = 'Open a folder to install the AI skill into a project, or switch airtableFormula.ai.installScope to global.';
    expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(warning);
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'skill3', ok: false, error: warning });
  });

  it('action:setupAll installs the skill once, not once per IDE', async () => {
    dependencies.ideConfigs.cursor = { capabilities: ['mcp'] };
    dependencies.ideConfigs['claude-code'] = { capabilities: ['mcp'] };
    dependencies.getAllIdeStatuses.mockResolvedValueOnce([
      { ideId: 'cursor', detected: true },
      { ideId: 'claude-code', detected: true },
    ]);
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:setupAll', id: 'setup1' });

    await waitForResult('setup1');
    expect(dependencies.configureMcpForIde).toHaveBeenCalledTimes(2);
    expect(skill.installSkill).toHaveBeenCalledOnce();
    expect(skill.installSkill).toHaveBeenCalledWith('global', skill.env);
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'setup1', ok: true });
  });

  it('action:setupAll with one failing client configures the others, installs the skill, pushes state, and warns naming it', async () => {
    dependencies.ideConfigs.cursor = { capabilities: ['mcp'] };
    dependencies.ideConfigs['claude-code'] = { capabilities: ['mcp'] };
    dependencies.ideConfigs.zed = { capabilities: ['mcp'] };
    dependencies.getAllIdeStatuses.mockResolvedValueOnce([
      { ideId: 'cursor', label: 'Cursor', detected: true },
      { ideId: 'claude-code', label: 'Claude Code', detected: true },
      { ideId: 'zed', label: 'Zed', detected: true },
    ] as never);
    // Calls start in status order: cursor, claude-code, zed.
    dependencies.configureMcpForIde
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('~/.claude.json is not valid JSON (line 1, column 3). Nothing was written.'))
      .mockResolvedValueOnce(undefined);
    const { provider, inboundMessage } = mountProvider();
    const pushState = vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:setupAll', id: 'setup2' });

    await waitForResult('setup2');
    expect(dependencies.configureMcpForIde).toHaveBeenCalledTimes(3);
    expect(dependencies.configureMcpForIde).toHaveBeenCalledWith('zed', expect.anything(), expect.anything());
    expect(skill.installSkill).toHaveBeenCalledOnce();
    expect(pushState).toHaveBeenCalled();
    const warning = 'Airtable Formula: could not configure Claude Code: ~/.claude.json is not valid JSON (line 1, column 3). Nothing was written.';
    expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(warning);
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'setup2', ok: false, error: warning });
  });

  it('action:setupAll leaves a hand-written entry alone and reports it as already configured, not as a failure', async () => {
    dependencies.ideConfigs.cursor = { capabilities: ['mcp'] };
    dependencies.ideConfigs.zed = { capabilities: ['mcp'] };
    dependencies.getAllIdeStatuses.mockResolvedValueOnce([
      { ideId: 'cursor', label: 'Cursor', detected: true },
      { ideId: 'zed', label: 'Zed', detected: true },
    ] as never);
    // Checked in status order: Cursor has none of the user's own, Zed has a hand-written entry.
    dependencies.hasForeignMcpEntry.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:setupAll', id: 'setup3' });

    await waitForResult('setup3');
    expect(dependencies.configureMcpForIde).toHaveBeenCalledTimes(1);
    expect(dependencies.configureMcpForIde).toHaveBeenCalledWith('cursor', expect.anything(), expect.anything());
    expect(skill.installSkill).toHaveBeenCalledOnce();
    expect(vscodeMock.showWarningMessage).not.toHaveBeenCalled();
    expect(vscodeMock.showInformationMessage).toHaveBeenCalledWith(
      'Airtable Formula: Zed already configured with an airtable-user-mcp entry you wrote; left as is.',
    );
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'setup3', ok: true });
  });

  it("a card's Set up asks before replacing a hand-written entry; Cancel writes nothing", async () => {
    dependencies.ideConfigs.zed = { capabilities: ['mcp'], label: 'Zed' } as never;
    dependencies.hasForeignMcpEntry.mockResolvedValueOnce(true);
    vscodeMock.showWarningMessage.mockResolvedValueOnce(undefined);
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:setupIde', id: 'card01', ideId: 'zed' });

    await waitForResult('card01');
    expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith('Replace the airtable-user-mcp entry you wrote in Zed?', { modal: true }, 'Replace');
    expect(dependencies.configureMcpForIde).not.toHaveBeenCalled();
    expect(skill.installSkill).not.toHaveBeenCalled();
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'card01', ok: false, error: 'Cancelled', cancelled: true });
  });

  it("a card's Set up on a hand-written entry writes ours after Replace", async () => {
    dependencies.ideConfigs.zed = { capabilities: ['mcp'], label: 'Zed' } as never;
    dependencies.hasForeignMcpEntry.mockResolvedValueOnce(true);
    vscodeMock.showWarningMessage.mockResolvedValueOnce('Replace' as never);
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:setupIde', id: 'card02', ideId: 'zed' });

    await waitForResult('card02');
    expect(dependencies.configureMcpForIde).toHaveBeenCalledWith('zed', expect.anything(), expect.anything(), undefined, { replaceForeign: true });
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'card02', ok: true });
  });

  it('action:setupAll still sets up the LSP of a client whose MCP entry it leaves alone (OpenCode)', async () => {
    dependencies.ideConfigs.opencode = { capabilities: ['mcp', 'lsp'] };
    dependencies.getAllIdeStatuses.mockResolvedValueOnce([{ ideId: 'opencode', label: 'OpenCode', detected: true }] as never);
    dependencies.hasForeignMcpEntry.mockResolvedValueOnce(true);
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:setupAll', id: 'setup04' });

    await waitForResult('setup04');
    expect(dependencies.configureMcpForIde).not.toHaveBeenCalled();
    expect(dependencies.configureLspForIde).toHaveBeenCalledWith('opencode');
    expect(vscodeMock.showInformationMessage).toHaveBeenCalledWith(
      'Airtable Formula: OpenCode already configured with an airtable-user-mcp entry you wrote; left as is.',
    );
  });

  it("a card's Remove asks before deleting a hand-written entry; Cancel writes nothing", async () => {
    dependencies.ideConfigs.zed = { capabilities: ['mcp'], label: 'Zed' } as never;
    dependencies.hasForeignMcpEntry.mockResolvedValueOnce(true);
    vscodeMock.showWarningMessage.mockResolvedValueOnce(undefined);
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:unconfigureIde', id: 'remove01', ideId: 'zed' });

    await waitForResult('remove01');
    expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith('Remove the airtable-user-mcp entry you wrote in Zed?', { modal: true }, 'Remove');
    expect(dependencies.unconfigureMcpForIde).not.toHaveBeenCalled();
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'remove01', ok: false, error: 'Cancelled', cancelled: true });
  });

  it("a card's Remove deletes a hand-written entry after Remove, and does not ask for ours", async () => {
    dependencies.ideConfigs.zed = { capabilities: ['mcp'], label: 'Zed' } as never;
    dependencies.hasForeignMcpEntry.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    vscodeMock.showWarningMessage.mockResolvedValueOnce('Remove' as never);
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:unconfigureIde', id: 'remove02', ideId: 'zed' });
    await waitForResult('remove02');
    expect(dependencies.unconfigureMcpForIde).toHaveBeenCalledWith('zed');
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'remove02', ok: true });

    inboundMessage({ type: 'action:unconfigureIde', id: 'remove03', ideId: 'zed' });
    await waitForResult('remove03');
    expect(vscodeMock.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(dependencies.unconfigureMcpForIde).toHaveBeenCalledTimes(2);
  });

  it("a card's Set up with no hand-written entry does not ask", async () => {
    dependencies.ideConfigs.cursor = { capabilities: ['mcp'], label: 'Cursor' } as never;
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'action:setupIde', id: 'card03', ideId: 'cursor' });

    await waitForResult('card03');
    expect(vscodeMock.showWarningMessage).not.toHaveBeenCalled();
    expect(dependencies.configureMcpForIde).toHaveBeenCalledWith('cursor', expect.anything(), expect.anything());
  });

  it('the settings rewrite still rewrites the other clients when one fails, and warns naming it', async () => {
    dependencies.getAllIdeStatuses.mockResolvedValueOnce([
      { ideId: 'cursor', label: 'Cursor', mcpConfigured: true },
      { ideId: 'zed', label: 'Zed', mcpConfigured: true },
    ] as never);
    dependencies.reapplyMcpForIde.mockRejectedValueOnce(new Error('bad file')).mockResolvedValueOnce(true);
    const { provider } = mountProvider();

    await expect(provider.applyConfigurationSideEffect('mcp.serverSource')).resolves.toBeUndefined();

    expect(dependencies.reapplyMcpForIde).toHaveBeenCalledTimes(2);
    expect(dependencies.reapplyMcpForIde).toHaveBeenCalledWith('zed', expect.anything(), expect.anything());
    expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith('Airtable Formula: could not configure Cursor: bad file');
  });

  describe('prompt saves refresh the skill recipes', () => {
    const installedRow = { id: 'agents', name: 'Standard skills folder', dir: '~/.agents/skills', status: 'installed', canonical: true };
    const prompt = { name: 'custom-one', description: 'd', arguments: [], template: 't', isBuiltin: false, isModified: false };

    const save = async () => {
      const { provider, inboundMessage } = mountProvider();
      vi.spyOn(provider as any, '_writePromptConfig').mockResolvedValue(undefined);
      vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);
      inboundMessage({ type: 'action:save-prompt', id: 'saveprompt1', prompt });
      await waitForResult('saveprompt1');
    };

    it('save-prompt refreshes the skill when it is installed somewhere', async () => {
      skill.listSkillClients.mockResolvedValueOnce([installedRow] as any);
      await save();
      expect(skill.installSkill).toHaveBeenCalledOnce();
      expect(skill.installSkill).toHaveBeenCalledWith('global', skill.env);
    });

    it('save-prompt refreshes an outdated skill too', async () => {
      skill.listSkillClients.mockResolvedValueOnce([{ ...installedRow, status: 'outdated' }] as any);
      await save();
      expect(skill.installSkill).toHaveBeenCalledOnce();
    });

    it('save-prompt does not install the skill when it is missing everywhere', async () => {
      await save();
      expect(skill.installSkill).not.toHaveBeenCalled();
    });

    it('save-prompt never re-installs a project-scope skill, even where it is installed', async () => {
      skill.scope = 'project';
      skill.listSkillClients.mockResolvedValue([installedRow] as any);
      try {
        await save();
      } finally {
        skill.listSkillClients.mockReset();
      }
      expect(skill.installSkill).not.toHaveBeenCalled();
      expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'saveprompt1', ok: true });
    });

    it.each([
      ['action:delete-prompt', 'Delete'],
      ['action:reset-prompt', 'Reset'],
    ] as const)('%s refreshes the skill when it is installed', async (type, button) => {
      vscodeMock.showWarningMessage.mockResolvedValueOnce(button);
      skill.listSkillClients.mockResolvedValueOnce([installedRow] as any);
      const { provider, inboundMessage } = mountProvider();
      vi.spyOn(provider as any, '_writePromptConfig').mockResolvedValue(undefined);
      vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);
      inboundMessage({ type, id: 'prompt9', name: 'custom-one' });
      await waitForResult('prompt9');
      expect(skill.installSkill).toHaveBeenCalledOnce();
    });

    it('a failing refresh does not fail the prompt save, and is reported as a warning', async () => {
      skill.listSkillClients.mockResolvedValueOnce([installedRow] as any);
      skill.installSkill.mockRejectedValueOnce(new Error('disk full'));
      await save();
      expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'saveprompt1', ok: true });
      expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('disk full'));
    });

    it('per-folder install failures are reported as a warning without failing the save', async () => {
      skill.listSkillClients.mockResolvedValueOnce([installedRow] as any);
      skill.installSkill.mockResolvedValueOnce({ written: [], failed: [{ dir: '~/.agents/skills', message: 'EACCES' }] } as any);
      await save();
      expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'saveprompt1', ok: true });
      expect(vscodeMock.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
    });

    it('the refresh runs after the write and before the state push', async () => {
      skill.listSkillClients.mockResolvedValueOnce([installedRow] as any);
      const { provider, inboundMessage } = mountProvider();
      const write = vi.spyOn(provider as any, '_writePromptConfig').mockResolvedValue(undefined);
      const push = vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);
      inboundMessage({ type: 'action:save-prompt', id: 'saveprompt1', prompt });
      await waitForResult('saveprompt1');
      const install = skill.installSkill.mock.invocationCallOrder[0];
      expect(write.mock.invocationCallOrder[0]).toBeLessThan(install);
      expect(install).toBeLessThan(push.mock.invocationCallOrder[0]);
    });
  });

  it.each([
    ['[]', '[]'],
    ['overrides as a list and custom as an object', JSON.stringify({ overrides: [], custom: {} })],
  ])('a prompts.json holding %s still saves as { overrides, custom: [saved] }', async (_label, file) => {
    dependencies.readFile.mockResolvedValue(file);
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);
    const prompt = { name: 'custom-one', description: 'd', arguments: [], template: 't' };

    inboundMessage({ type: 'action:save-prompt', id: 'saveprompt2', prompt: { ...prompt, isBuiltin: false, isModified: false } });

    await waitForResult('saveprompt2');
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'saveprompt2', ok: true });
    const [, data] = dependencies.writeFile.mock.calls.at(-1)!;
    expect(JSON.parse(data)).toEqual({ overrides: {}, custom: [prompt] });
  });

  it('state:update carries the client ledger from listSkillClients', async () => {
    const { provider } = mountProvider();

    await provider.pushState();

    const stateMessage = vscodeMock.postMessage.mock.calls
      .map(call => call[0])
      .find(message => message.type === 'state:update');
    expect(stateMessage.payload.aiSkillClients).toEqual([
      { id: 'agents', name: 'Standard skills folder', dir: '~/.agents/skills', status: 'missing', canonical: true },
    ]);
    expect(skill.listSkillClients).toHaveBeenCalledWith('global', skill.env);
    expect(stateMessage.payload.settings.ai).toEqual({ autoInstallFiles: true, installScope: 'global' });
    expect(parseExtensionMessage(stateMessage)).toEqual({ ok: true, value: stateMessage });
  });

  it('persists ai.installScope through the generic setting arm', async () => {
    const { provider, inboundMessage } = mountProvider();
    vi.spyOn(provider, 'pushState').mockResolvedValue(undefined);

    inboundMessage({ type: 'setting:change', id: 'scope1', change: { key: 'ai.installScope', value: 'project' } });

    await waitForResult('scope1');
    expect(dependencies.updateWebviewSetting).toHaveBeenCalledWith({ key: 'ai.installScope', value: 'project' });
    expect(vscodeMock.postMessage).toHaveBeenCalledWith({ type: 'action:result', id: 'scope1', ok: true });
  });
});
