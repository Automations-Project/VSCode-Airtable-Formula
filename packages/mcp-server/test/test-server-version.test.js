import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { resolveServerVersion } from '../src/server-version.js';
import { scrubbedEnv } from './scrub-env.js';

// The shipped bundle reported the EXTENSION's version (2.2.3) as the server's:
// the bundled layout has no ../package.json of its own, so the old per-module
// resolvers walked up into the extension's manifest.
function tmp() {
  return mkdtempSync(join(tmpdir(), 'server-version-'));
}

describe('resolveServerVersion', () => {
  it('bundled layout: version.json next to the module wins', () => {
    const root = tmp();
    try {
      const dir = join(root, 'dist', 'mcp');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'version.json'), JSON.stringify({ mcpServer: '9.8.7' }));
      // The extension manifest sits above dist/ and must never be consulted.
      writeFileSync(join(root, 'dist', 'package.json'), JSON.stringify({ name: 'airtable-formula', version: '2.2.3' }));
      assert.strictEqual(resolveServerVersion(dir), '9.8.7');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('source layout: ../package.json named airtable-user-mcp', () => {
    const root = tmp();
    try {
      const dir = join(root, 'src');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'airtable-user-mcp', version: '1.2.3' }));
      assert.strictEqual(resolveServerVersion(dir), '1.2.3');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a parent manifest with another name is not ours -> unknown', () => {
    const root = tmp();
    try {
      const dir = join(root, 'dist');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'airtable-formula', version: '2.2.3' }));
      assert.strictEqual(resolveServerVersion(dir), 'unknown');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('version.json without a string mcpServer falls through to the manifest', () => {
    const root = tmp();
    try {
      const dir = join(root, 'src');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'version.json'), JSON.stringify({ mcpServer: 5 }));
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'airtable-user-mcp', version: '1.2.3' }));
      assert.strictEqual(resolveServerVersion(dir), '1.2.3');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('defaults resolve to this package\'s own version', () => {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const expected = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
    assert.strictEqual(resolveServerVersion(), expected);
  });

  it('the CLI --version prints the same resolved version', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const expected = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version;
    const home = mkdtempSync(join(tmpdir(), 'server-version-cli-'));
    try {
      const out = execFileSync(process.execPath, [join(here, '..', 'src', 'index.js'), '--version'], {
        env: scrubbedEnv({ AIRTABLE_USER_MCP_HOME: home }),
        encoding: 'utf8',
      });
      assert.strictEqual(out.trim(), expected);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
