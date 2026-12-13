// delete_field / delete_fields: a short, correct refusal (benchmark 2026-12-11, BUG 5 and BUG 6).
//   BUG 5  the refusal carried the server's whole dependency graph (about 165 KB) and a parser that read keys the
//          server does not send (every id was null).
//   BUG 6  one blocked field made the whole batch report "Fields have schema dependencies" for every field.
// Nothing here talks to Airtable: the fake auth below answers from tables of canned responses.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AirtableClient, deleteFieldsReplyText } from '../src/client.js';

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const DEP_TYPE = 'SCHEMA_DEPENDENCIES_VALIDATION_FAILED';
const payloadOf = (call) => JSON.parse(call.params.stringifiedObjectParams);

const SCHEMA = {
  data: {
    tableSchemas: [
      {
        id: 'tbl1', name: 'T',
        columns: [
          { id: 'fldA', name: 'A', type: 'text', typeOptions: {} },
          { id: 'fldB', name: 'B', type: 'formula', typeOptions: {} },
          { id: 'fldC', name: 'C', type: 'text', typeOptions: {} },
        ],
        views: [],
      },
      {
        id: 'tbl2', name: 'U',
        columns: [{ id: 'fldD', name: 'D', type: 'text', typeOptions: {} }],
        views: [],
      },
    ],
  },
};

// The edge shape recorded from a real refusal (a table destroy, key names only):
// { source: { modelId, modelClassName }, destination: { modelId, modelClassName }, edgeType }.
const edge = (src, dstId, dstClass, edgeType, extra = {}) => ({
  source: { modelId: src, modelClassName: 'column' },
  destination: { modelId: dstId, modelClassName: dstClass },
  edgeType,
  ...extra,
});

function fakeAuth(route) {
  const calls = [];
  return {
    calls,
    getSecretSocketId: () => 'socTEST',
    get: () => json(200, SCHEMA),
    postForm(url, params) {
      calls.push({ url, params });
      return route(url, params, calls);
    },
  };
}

describe('delete_field refusal (BUG 5)', () => {
  // 400 edges: 5 for the field itself, the rest hang off other source ids of the base (whole-closure graph).
  function bigDetails({ withDependents }) {
    const bySource = { fldA: [
      edge('fldA', 'fldB', 'column', 'referencedColumnIdForValue'),
      edge('fldA', 'fldB', 'column', 'referencedColumnIdForFilters'),
      edge('fldA', 'fldQ', 'column', 'referencedColumnIdForValue'),
      edge('fldA', 'viwX', 'view', 'viewVisibleColumn'),
      edge('fldA', 'viwY', 'view', 'viewVisibleColumn'),
    ] };
    for (let i = 0; i < 395; i++) {
      const key = `fldZ${i % 25}`;
      (bySource[key] ||= []).push(edge(key, `viw${i}`, 'view', 'viewVisibleColumn', { metadata: { elementLabel: 'x'.repeat(40) } }));
    }
    const details = { applicationDependencyGraphEdgesBySourceObjectId: bySource };
    if (withDependents) {
      details.dependents = [
        { kind: 'field', id: 'fldB', name: 'T Formula File', tableName: 'T', graph: { nested: 'x'.repeat(5000) } },
      ];
    }
    return details;
  }

  const refuse = (details) => () => json(422, { error: { type: DEP_TYPE, message: 'm', details } });

  it('stays under 4 KB without debug for a 400-edge refusal, and names the dependents it was given', async () => {
    const auth = fakeAuth(refuse(bigDetails({ withDependents: true })));
    const client = new AirtableClient(auth);
    const r = await client.deleteField('appX', 'fldA', 'A');
    assert.equal(r.deleted, false);
    assert.equal(r.fieldId, 'fldA');
    assert.equal(r.name, 'A');
    assert.equal(typeof r.reason, 'string');
    assert.equal(r.dependentCount, 1);
    assert.deepEqual(r.dependents, [{ kind: 'field', id: 'fldB', name: 'T Formula File', tableName: 'T' }]);
    assert.match(r.hint, /force: true/);
    assert.equal('rawDependencyGraph' in r, false, 'the raw graph is only for debug');
    assert.ok(JSON.stringify(r).length < 4096, `reply is ${JSON.stringify(r).length} bytes`);
    assert.equal('hasDependencies' in r, false);
  });

  it('puts the raw graph in the reply only when debug is passed', async () => {
    const details = bigDetails({ withDependents: true });
    const client = new AirtableClient(fakeAuth(refuse(details)));
    const withDebug = await client.deleteField('appX', 'fldA', 'A', { debug: true });
    assert.deepEqual(withDebug.rawDependencyGraph, details);
    const without = await client.deleteField('appX', 'fldA', 'A', { debug: false });
    assert.equal(without.rawDependencyGraph, undefined);
  });

  it('finds `dependents` by key at the top level of the details, caps it at 50 and says how many were left out', async () => {
    const dependents = Array.from({ length: 60 }, (_, i) => ({ kind: 'field', id: `fldD${i}`, name: `Dep ${i}`, extra: { deep: [1, 2, 3] }, flag: true, none: null }));
    // `dependents` is deliberately NOT the first key of the details.
    const details = { applicationDependencyGraphEdgesBySourceObjectId: { fldA: [] }, note: 'x', dependents };
    const client = new AirtableClient(fakeAuth(refuse(details)));
    const r = await client.deleteField('appX', 'fldA', 'A');
    assert.equal(r.dependentCount, 60);
    assert.equal(r.dependents.length, 50);
    assert.equal(r.dependentsOmitted, 10);
    assert.deepEqual(r.dependents[0], { kind: 'field', id: 'fldD0', name: 'Dep 0', flag: true }, 'scalar keys only: no nested object, no null');
    assert.ok(JSON.stringify(r).length < 4096);
  });

  it('without a dependents array: counts edges per edgeType with the recorded edge shape, ids no longer null', async () => {
    const client = new AirtableClient(fakeAuth(refuse(bigDetails({ withDependents: false }))));
    const r = await client.deleteField('appX', 'fldA', 'A');
    assert.deepEqual(r.edgeCounts, { referencedColumnIdForValue: 2, referencedColumnIdForFilters: 1, viewVisibleColumn: 2 });
    assert.deepEqual(r.dependents, [
      { kind: 'field', id: 'fldB', edgeType: 'referencedColumnIdForValue' },
      { kind: 'field', id: 'fldQ', edgeType: 'referencedColumnIdForValue' },
    ]);
    assert.equal(r.dependentCount, 2);
    assert.ok(JSON.stringify(r).length < 4096);
    assert.ok(!JSON.stringify(r).includes('"id":null'));
  });

  it('a refusal with no usable graph still answers short and true', async () => {
    const client = new AirtableClient(fakeAuth(refuse({})));
    const r = await client.deleteField('appX', 'fldA', 'A');
    assert.equal(r.deleted, false);
    assert.deepEqual(r.dependents, []);
    assert.equal(r.dependentCount, 0);
    assert.ok(r.hint);
  });

  it('success path and expectedName guard are unchanged', async () => {
    const auth = fakeAuth(() => json(200, { msg: 'SUCCESS' }));
    const client = new AirtableClient(auth);
    const ok = await client.deleteField('appX', 'fldA', 'A');
    assert.equal(ok.deleted, true);
    assert.equal(ok.name, 'A');
    await assert.rejects(() => client.deleteField('appX', 'fldA', 'Wrong'), /Safety check failed/);
  });

  it('force still sends the second, unchecked request', async () => {
    let n = 0;
    const auth = fakeAuth(() => (++n === 1 ? json(422, { error: { type: DEP_TYPE, details: {} } }) : json(200, {})));
    const client = new AirtableClient(auth);
    const r = await client.deleteField('appX', 'fldA', 'A', { force: true });
    assert.equal(r.deleted, true);
    assert.equal(r.forced, true);
    assert.equal(auth.calls.length, 2);
    assert.deepEqual(payloadOf(auth.calls[1]), {});
  });
});

describe('delete_fields refuses only the fields that have dependents (BUG 6)', () => {
  const batchUrl = (t) => `https://airtable.com/v0.3/table/${t}/destroyMultipleColumns`;
  const colUrl = (f) => `https://airtable.com/v0.3/column/${f}/destroy`;
  const refusal = (dependents) => json(422, { error: { type: DEP_TYPE, details: { dependents } } });

  it('one blocked and one free field: the free one is deleted, only the blocked one is reported', async () => {
    const auth = fakeAuth((url) => {
      if (url === batchUrl('tbl1')) return refusal([{ kind: 'field', name: 'B' }]);
      if (url === colUrl('fldA')) return refusal([{ kind: 'field', id: 'fldB', name: 'B' }]);
      if (url === colUrl('fldC')) return json(200, {});
      throw new Error(`unexpected ${url}`);
    });
    const client = new AirtableClient(auth);
    const r = await client.deleteFields('appX', [
      { fieldId: 'fldA', expectedName: 'A' },
      { fieldId: 'fldC', expectedName: 'C' },
    ]);
    assert.deepEqual(r.succeeded.map((s) => s.fieldId), ['fldC']);
    assert.equal(r.succeeded[0].deleted, true);
    assert.equal(r.succeeded[0].forced, false);
    assert.equal(r.failed.length, 1);
    const f = r.failed[0];
    assert.equal(f.fieldId, 'fldA');
    assert.equal(f.name, 'A');
    assert.match(f.error, /dependencies/);
    assert.deepEqual(f.dependents, [{ kind: 'field', id: 'fldB', name: 'B' }]);
    assert.equal(f.dependentCount, 1);
    assert.match(r.hint, /force: true/);
    // the checked per-field requests carry checkSchemaDependencies: true
    const single = auth.calls.filter((c) => c.url === colUrl('fldC'));
    assert.deepEqual(payloadOf(single[0]), { checkSchemaDependencies: true });
  });

  it('B depends on A and nothing else does: both are deleted across passes', async () => {
    const gone = new Set();
    const auth = fakeAuth((url) => {
      if (url === batchUrl('tbl1')) return refusal([]);
      if (url === colUrl('fldA')) {
        if (!gone.has('fldB')) return refusal([{ kind: 'field', id: 'fldB', name: 'B' }]);
        gone.add('fldA');
        return json(200, {});
      }
      if (url === colUrl('fldB')) { gone.add('fldB'); return json(200, {}); }
      throw new Error(`unexpected ${url}`);
    });
    const client = new AirtableClient(auth);
    const r = await client.deleteFields('appX', [
      { fieldId: 'fldA', expectedName: 'A' },
      { fieldId: 'fldB', expectedName: 'B' },
    ]);
    assert.deepEqual(r.succeeded.map((s) => s.fieldId).sort(), ['fldA', 'fldB']);
    assert.equal(r.failed.length, 0);
    assert.equal(r.hint, undefined);
  });

  it('stops retrying when a pass deletes nothing, and reports every refused field with its own dependents', async () => {
    const auth = fakeAuth((url) => {
      if (url === batchUrl('tbl1')) return refusal([]);
      if (url === colUrl('fldA')) return refusal([{ kind: 'field', name: 'X' }]);
      if (url === colUrl('fldB')) return refusal([{ kind: 'view', name: 'V' }]);
      throw new Error(`unexpected ${url}`);
    });
    const client = new AirtableClient(auth);
    const r = await client.deleteFields('appX', [
      { fieldId: 'fldA', expectedName: 'A' },
      { fieldId: 'fldB', expectedName: 'B' },
    ]);
    assert.equal(r.succeeded.length, 0);
    assert.equal(r.failed.length, 2);
    assert.deepEqual(r.failed.map((f) => f.dependents[0].name), ['X', 'V']);
    // 1 batch + one pass of 2 checked deletes: a pass without a deletion ends the retrying
    assert.equal(auth.calls.length, 3);
  });

  it('a failure that is not a dependency refusal is reported once and not retried', async () => {
    const auth = fakeAuth((url) => {
      if (url === batchUrl('tbl1')) return refusal([]);
      if (url === colUrl('fldA')) return json(500, { error: { type: 'INTERNAL' } });
      if (url === colUrl('fldC')) return json(200, {});
      throw new Error(`unexpected ${url}`);
    });
    const client = new AirtableClient(auth);
    const r = await client.deleteFields('appX', [
      { fieldId: 'fldA', expectedName: 'A' },
      { fieldId: 'fldC', expectedName: 'C' },
    ]);
    assert.deepEqual(r.succeeded.map((s) => s.fieldId), ['fldC']);
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0].error, /500/);
    assert.equal(r.failed[0].dependents, undefined);
    assert.equal(auth.calls.filter((c) => c.url === colUrl('fldA')).length, 1);
  });

  it('a request that throws is verified against a fresh schema, not guessed', async () => {
    let schemaReads = 0;
    const auth = fakeAuth((url) => {
      if (url === batchUrl('tbl1')) return refusal([]);
      if (url === colUrl('fldA')) throw new Error('socket hang up');
      if (url === colUrl('fldC')) return json(200, {});
      throw new Error(`unexpected ${url}`);
    });
    const origGet = auth.get;
    auth.get = (...a) => { schemaReads++; return origGet(...a); };
    const client = new AirtableClient(auth);
    const r = await client.deleteFields('appX', [
      { fieldId: 'fldA', expectedName: 'A' },
      { fieldId: 'fldC', expectedName: 'C' },
    ]);
    // the fresh schema still lists fldA, so it is reported as failed with the cause, and not as deleted
    assert.deepEqual(r.succeeded.map((s) => s.fieldId), ['fldC']);
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0].error, /socket hang up/);
    assert.ok(schemaReads >= 1);
  });

  it('a group of one blocked field is reported from the batch refusal without extra requests', async () => {
    const auth = fakeAuth((url) => {
      if (url === batchUrl('tbl1')) return refusal([{ kind: 'field', id: 'fldB', name: 'B' }]);
      throw new Error(`unexpected ${url}`);
    });
    const client = new AirtableClient(auth);
    const r = await client.deleteFields('appX', [{ fieldId: 'fldA', expectedName: 'A' }]);
    assert.equal(r.failed.length, 1);
    assert.equal(r.failed[0].dependentCount, 1);
    assert.equal(auth.calls.length, 1);
  });

  it('fields of other tables are not touched by the fallback of one table', async () => {
    const auth = fakeAuth((url) => {
      if (url === batchUrl('tbl1')) return refusal([]);
      if (url === colUrl('fldA')) return refusal([{ kind: 'field', name: 'X' }]);
      if (url === colUrl('fldC')) return json(200, {});
      if (url === batchUrl('tbl2')) return json(200, {});
      throw new Error(`unexpected ${url}`);
    });
    const client = new AirtableClient(auth);
    const r = await client.deleteFields('appX', [
      { fieldId: 'fldA', expectedName: 'A' },
      { fieldId: 'fldC', expectedName: 'C' },
      { fieldId: 'fldD', expectedName: 'D' },
    ]);
    assert.deepEqual(r.succeeded.map((s) => s.fieldId).sort(), ['fldC', 'fldD']);
    assert.deepEqual(r.failed.map((f) => f.fieldId), ['fldA']);
  });

  it('force: true is unchanged: two batch requests, nothing per field', async () => {
    let n = 0;
    const auth = fakeAuth((url) => {
      assert.equal(url, batchUrl('tbl1'));
      return ++n === 1 ? refusal([]) : json(200, {});
    });
    const client = new AirtableClient(auth);
    const r = await client.deleteFields('appX', [
      { fieldId: 'fldA', expectedName: 'A' },
      { fieldId: 'fldC', expectedName: 'C' },
    ], { force: true });
    assert.equal(r.succeeded.length, 2);
    assert.ok(r.succeeded.every((s) => s.forced === true));
    assert.equal(auth.calls.length, 2);
    assert.equal(payloadOf(auth.calls[1]).checkSchemaDependencies, undefined);
  });

  it('onProgress fires after each field of the fallback and once at the end, with the ids already settled', async () => {
    const auth = fakeAuth((url) => {
      if (url === batchUrl('tbl1')) return refusal([]);
      if (url === colUrl('fldA')) return refusal([{ kind: 'field', name: 'X' }]);
      if (url === colUrl('fldC')) return json(200, {});
      throw new Error(`unexpected ${url}`);
    });
    const client = new AirtableClient(auth);
    const log = [];
    await client.deleteFields('appX', [
      { fieldId: 'fldA', expectedName: 'A' },
      { fieldId: 'fldC', expectedName: 'C' },
    ], { onProgress: (p) => log.push(p) });
    assert.equal(log.length, 2, 'one for the deleted field C, one at the end');
    assert.deepEqual(log[0].settledFieldIds, ['fldC']);
    assert.equal(log[0].succeeded, 1);
    assert.equal(log[0].total, 2);
    assert.deepEqual(log[1].settledFieldIds.sort(), ['fldA', 'fldC']);
    assert.equal(log[1].index, 1);
    assert.equal(log[1].failed, 1);
  });
});

describe('delete_fields reply size when many fields are refused (fix round F1, A3)', () => {
  const batchUrl = (t) => `https://airtable.com/v0.3/table/${t}/destroyMultipleColumns`;
  const colUrl = (f) => `https://airtable.com/v0.3/column/${f}/destroy`;
  const idOf = (i) => `fld${String(i).padStart(14, '0')}`;

  // N fields in one table, every one refused with `deps` dependents of its own (the `dependents` list shape).
  function manyRefused(n, deps) {
    const columns = Array.from({ length: n }, (_, i) => ({ id: idOf(i), name: `Field ${i}`, type: 'text', typeOptions: {} }));
    const schema = { data: { tableSchemas: [{ id: 'tbl1', name: 'T', columns, views: [] }] } };
    const dependentsOf = (i) => Array.from({ length: deps }, (_, d) => ({ kind: 'field', id: idOf(1000 + i * 10 + d), name: `Formula ${i}-${d}` }));
    const auth = {
      calls: [],
      getSecretSocketId: () => 'socTEST',
      get: () => json(200, schema),
      postForm(url) {
        this.calls.push(url);
        if (url === batchUrl('tbl1')) return json(422, { error: { type: DEP_TYPE, details: { dependents: [] } } });
        const m = url.match(/column\/(fld\d+)\/destroy$/);
        if (m) return json(422, { error: { type: DEP_TYPE, details: { dependents: dependentsOf(Number(m[1].slice(3))) } } });
        throw new Error(`unexpected ${url}`);
      },
    };
    return { auth, fields: columns.map((c) => ({ fieldId: c.id, expectedName: c.name })) };
  }
  // the text the delete_fields handler returns without debug
  const replyOf = (r, total) => deleteFieldsReplyText(r, total);

  it('100 refused fields, 2 dependents each: the reply stays under 16 KB without debug', async () => {
    const { auth, fields } = manyRefused(100, 2);
    const r = await new AirtableClient(auth).deleteFields('appX', fields);
    assert.equal(r.failed.length, 100);
    assert.ok(replyOf(r, 100).length < 16 * 1024, `reply is ${replyOf(r, 100).length} bytes`);
  });

  it('at most 5 dependents per refused field, with dependentsOmitted and the complete dependentCount', async () => {
    const { auth, fields } = manyRefused(3, 8);
    const r = await new AirtableClient(auth).deleteFields('appX', fields);
    for (const f of r.failed) {
      assert.equal(f.dependents.length, 5);
      assert.equal(f.dependentCount, 8);
      assert.equal(f.dependentsOmitted, 3);
    }
  });

  it('only the first 20 refused fields carry a dependents list; the others carry dependentCount only, and the hint says how many were shortened once', async () => {
    const { auth, fields } = manyRefused(30, 2);
    const r = await new AirtableClient(auth).deleteFields('appX', fields);
    assert.equal(r.failed.length, 30);
    for (const f of r.failed.slice(0, 20)) assert.equal(f.dependents.length, 2);
    for (const f of r.failed.slice(20)) {
      assert.equal('dependents' in f, false);
      assert.equal('dependentsOmitted' in f, false);
      assert.equal(f.dependentCount, 2);
      assert.equal(f.error, 'Field has schema dependencies; force=false', 'every failed entry says why it failed');
      assert.deepEqual(Object.keys(f).sort(), ['dependentCount', 'error', 'fieldId', 'name']);
    }
    assert.match(r.hint, /force: true/);
    assert.equal(r.hint.match(/10 refused fields/g)?.length, 1, 'says once that 10 entries were shortened');
  });

  it('a small refusal is not shortened and the hint is the plain one', async () => {
    const { auth, fields } = manyRefused(3, 2);
    const r = await new AirtableClient(auth).deleteFields('appX', fields);
    for (const f of r.failed) assert.equal(f.dependents.length, 2);
    assert.doesNotMatch(r.hint, /shortened/);
  });
});
