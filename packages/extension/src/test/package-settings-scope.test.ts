import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';

/**
 * Every airtableFormula.mcp.* and airtableFormula.auth.* setting configures ONE machine-global daemon and
 * one global set of client configs, and a repository can ship a `.vscode/settings.json`. A setting with no
 * `scope` defaults to `window`, which that file can set: opening someone else's repository could then turn
 * on "keep my Airtable credentials in the OS secret store", change which program is run, or enable the
 * destructive tool categories for an agent. `application` (user settings only, still Settings Sync'd) and
 * `machine` (this computer only) are ignored in workspace settings by VS Code itself.
 *
 * formula.*, ai.*, script.* and debug.* are legitimately per-project and are deliberately not checked.
 */
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  contributes: { configuration: { properties: Record<string, { scope?: string }> } };
};
const properties = pkg.contributes.configuration.properties;
const guarded = Object.keys(properties).filter(k => k.startsWith('airtableFormula.mcp.') || k.startsWith('airtableFormula.auth.'));

/** A consent, or a value that is specific to this computer: never synced, never from a repository. */
const MACHINE = [
  'airtableFormula.auth.browserChoice',
  'airtableFormula.mcp.daemonPort',
  'airtableFormula.mcp.persistCredentials',
  'airtableFormula.mcp.serverPathOverride',
  'airtableFormula.mcp.sessionCache',
];

describe('package.json setting scopes', () => {
  it('finds the settings it is meant to guard (a rename of the prefix cannot silence this test)', () => {
    expect(guarded.length).toBeGreaterThanOrEqual(30);
    expect(guarded).toContain('airtableFormula.mcp.toolProfile');
    expect(guarded).toContain('airtableFormula.mcp.categories.recordDestructive');
  });

  it('gives every mcp.* and auth.* setting an application or machine scope', () => {
    const unscoped = guarded.filter(k => properties[k].scope !== 'application' && properties[k].scope !== 'machine');
    expect(unscoped).toEqual([]);
  });

  it('pins exactly the machine-scoped five', () => {
    const machine = guarded.filter(k => properties[k].scope === 'machine').sort();
    expect(machine).toEqual([...MACHINE].sort());
  });

  it('keeps every other guarded setting application-scoped (user settings, still synced)', () => {
    for (const key of guarded.filter(k => !MACHINE.includes(k))) {
      expect(properties[key].scope, key).toBe('application');
    }
  });
});
