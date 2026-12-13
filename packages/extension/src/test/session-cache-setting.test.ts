import { describe, it, expect, vi, afterEach } from 'vitest';

// `airtableFormula.mcp.sessionCache`: the settings helpers, and the stdio server definition the editor registers with
// VS Code (the third place, next to the daemon env and the IDE config entries, that injects AIRTABLE_SESSION_CACHE).
const { mockConfig, providers, StdioDefinition } = vi.hoisted(() => {
  const providers: Array<{ provideMcpServerDefinitions: () => Promise<unknown[]> }> = [];
  class StdioDefinition {
    constructor(public label: string, public command: string, public args: string[], public env: Record<string, string>, public version: string) {}
  }
  return { mockConfig: {} as Record<string, unknown>, providers, StdioDefinition };
});

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({
      get: (key: string, defaultValue: unknown) => (key in mockConfig ? mockConfig[key] : defaultValue),
    }),
  },
  McpStdioServerDefinition: StdioDefinition,
  lm: { registerMcpServerDefinitionProvider: (_id: string, provider: { provideMcpServerDefinitions: () => Promise<unknown[]> }) => { providers.push(provider); return { dispose() {} }; } },
}));

import { applySessionCacheEnv, getSettings, normalizeSessionCache } from '../settings.js';
import { registerMcpProvider } from '../mcp/registration.js';

afterEach(() => { for (const k of Object.keys(mockConfig)) delete mockConfig[k]; providers.length = 0; });

describe('normalizeSessionCache', () => {
  it.each(['off', 'secret-store', 'file'])('keeps %s', (v) => expect(normalizeSessionCache(v)).toBe(v));
  it.each([undefined, null, '', 'on', 'true', 'FILE', 'Secret-Store', 7, true, {}])('reads %j as off', (v) => {
    expect(normalizeSessionCache(v)).toBe('off');
  });
});

describe('applySessionCacheEnv', () => {
  it('writes nothing for off, for an unknown value, and for no value', () => {
    for (const v of ['off', 'nonsense', undefined, null]) {
      const env: Record<string, string> = {};
      applySessionCacheEnv(env, v);
      expect(env).toEqual({});
    }
  });
  it.each(['secret-store', 'file'])('writes AIRTABLE_SESSION_CACHE=%s and leaves the other keys', (v) => {
    const env: Record<string, string> = { KEEP: '1' };
    applySessionCacheEnv(env, v);
    expect(env).toEqual({ KEEP: '1', AIRTABLE_SESSION_CACHE: v });
  });
});

describe('getSettings().mcp.sessionCache', () => {
  it('defaults to off', () => expect(getSettings().mcp.sessionCache).toBe('off'));
  it.each(['secret-store', 'file'])('reads %s', (v) => {
    mockConfig['mcp.sessionCache'] = v;
    expect(getSettings().mcp.sessionCache).toBe(v);
  });
  it('reads a hand-edited unknown value as off', () => {
    mockConfig['mcp.sessionCache'] = 'sure';
    expect(getSettings().mcp.sessionCache).toBe('off');
  });
});

describe('the stdio server definition registered with VS Code', () => {
  const stdioEnv = async () => {
    registerMcpProvider(
      { extensionPath: '/ext', extension: { packageJSON: { version: '1.0.0' } }, subscriptions: [] } as any,
      { event: vi.fn() } as any,
    ); // no daemon manager: the stdio fallback
    const [def] = await providers[0].provideMcpServerDefinitions();
    return (def as InstanceType<typeof StdioDefinition>).env;
  };

  it('carries no AIRTABLE_SESSION_CACHE at the default, or when the setting is off', async () => {
    expect('AIRTABLE_SESSION_CACHE' in await stdioEnv()).toBe(false);
    providers.length = 0;
    mockConfig['mcp.sessionCache'] = 'off';
    expect('AIRTABLE_SESSION_CACHE' in await stdioEnv()).toBe(false);
  });

  it.each(['secret-store', 'file'])('carries AIRTABLE_SESSION_CACHE=%s', async (v) => {
    mockConfig['mcp.sessionCache'] = v;
    expect((await stdioEnv()).AIRTABLE_SESSION_CACHE).toBe(v);
  });
});
