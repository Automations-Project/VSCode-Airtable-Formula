import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OWN_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * The version of THIS server, in both layouts.
 *
 * - Bundled in the extension, esbuild inlines every module into
 *   `<ext>/dist/mcp/index.mjs`, so `dir` is that folder and the bundler's
 *   `version.json` sits in it.
 * - Source / npm: `dir` is `src/`, and `../package.json` is ours.
 *
 * The package name is checked because in the bundle `../package.json` is the
 * EXTENSION's manifest (a different product, a different version): trusting
 * it made the daemon lockfile and the MCP `initialize` answer report the
 * extension's version as the server's.
 */
export function resolveServerVersion(dir = OWN_DIR, read = readFileSync) {
  try {
    const parsed = JSON.parse(read(join(dir, 'version.json'), 'utf8'));
    if (typeof parsed?.mcpServer === 'string') return parsed.mcpServer;
  } catch { /* not the bundled layout */ }
  try {
    const manifest = JSON.parse(read(join(dir, '..', 'package.json'), 'utf8'));
    if (manifest?.name === 'airtable-user-mcp' && typeof manifest.version === 'string') return manifest.version;
  } catch { /* no manifest of ours */ }
  return 'unknown';
}
