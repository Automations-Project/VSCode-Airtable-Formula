// sync_base with sourceAppId === destAppId (benchmark 2026-12-11): apply and reconcile are
// refused before anything happens (no job file, no lock, no request); diff and plan still run.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MockClient } from './helpers/mock-client.js';
import { apply, applyJob, reconcile, diff, plan, syncStatus } from '../../src/sync/index.js';
import { syncDir } from '../../src/sync/idmap.js';

const BASE = 'appSAMESAMESAME1';

function freshHome() {
  process.env.AIRTABLE_USER_MCP_HOME = mkdtempSync(join(tmpdir(), 'same-base-'));
}
const refused = (e) => e.code === 'SAME_BASE' && /cannot be synced onto itself/.test(e.message);

describe('sync engine: a base cannot be synced onto itself', () => {
  it('apply, applyJob and reconcile refuse with SAME_BASE before anything else happens', async () => {
    freshHome();
    const client = new MockClient();
    await assert.rejects(() => apply({ client, sourceBaseId: BASE, destBaseId: BASE, planId: 'plnX', runStartedAt: 'ts' }), refused);
    assert.throws(() => applyJob({ client, sourceBaseId: BASE, destBaseId: BASE, planId: 'plnX' }), refused);
    await assert.rejects(() => reconcile({ client, sourceBaseId: BASE, destBaseId: BASE }), refused);
    assert.deepEqual(client.calls, [], 'no request was made');
    assert.equal(existsSync(syncDir(BASE, BASE)), false, 'no job file, lock or journal was written');
    assert.equal(syncStatus({ sourceBaseId: BASE, destBaseId: BASE, planId: 'plnX' }).phase, 'unknown');
  });

  it('two different bases are not refused by this guard (apply reaches its plan lookup)', async () => {
    freshHome();
    await assert.rejects(
      () => apply({ client: new MockClient(), sourceBaseId: BASE, destBaseId: 'appOTHEROTHEROTH1', planId: 'plnY', runStartedAt: 'ts' }),
      /No saved plan/,
    );
  });

  it('diff and plan still run on the same base', async () => {
    freshHome();
    const client = new MockClient();
    const d = await diff({ client, sourceBaseId: BASE, destBaseId: BASE, diffId: 'difSAME' });
    assert.ok(d);
    const p = await plan({ client, sourceBaseId: BASE, destBaseId: BASE, planId: 'plnSAME' });
    assert.ok(p);
  });
});

describe('sync_base tool handler', () => {
  const SRC = readFileSync(new URL('../../src/index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = SRC.indexOf('  async sync_base(');
  const handler = SRC.slice(start, SRC.indexOf('    if (mode === \'plan\') {', start));
  it('refuses apply and reconcile for the same base before the plan/apply branches, not plan or diff', () => {
    assert.match(handler, /\(mode === 'apply' \|\| mode === 'reconcile'\) && sourceAppId && sourceAppId === destAppId/);
    assert.match(handler, /return err\('SAME_BASE: ' \+ sync\.SAME_BASE_MESSAGE\)/);
  });
});
