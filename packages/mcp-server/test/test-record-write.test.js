import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AirtableClient } from '../src/client.js';

function createMockAuth(responses = {}) {
  const calls = [];
  const defaultResponse = { ok: true, status: 200, json: async () => ({ data: {} }), text: async () => '{}' };
  return {
    calls,
    getSecretSocketId: () => 'socTEST',
    get(url, appId) { calls.push({ method: 'GET', url, appId }); return responses.get?.(url) || { ...defaultResponse }; },
    postForm(url, params, appId) { calls.push({ method: 'POST', url, params, appId }); return responses.postForm?.(url, params) || { ...defaultResponse }; },
  };
}
// Decode the payload the client put into stringifiedObjectParams
function payloadOf(call) { return JSON.parse(call.params.stringifiedObjectParams); }

describe('AirtableClient.createRecords', () => {
  it('creates one row per record with client-generated rec IDs', async () => {
    const auth = createMockAuth({});
    const client = new AirtableClient(auth);
    const result = await client.createRecords('appT', 'tblT', [
      { cellValuesByColumnId: { fldA: 'x' }, sourceKey: 's1' },
      { cellValuesByColumnId: { fldA: 'y' }, sourceKey: 's2' },
    ], { viewId: 'viwT' });

    assert.equal(result.created.length, 2);
    assert.equal(result.failed.length, 0);
    const createCalls = auth.calls.filter(c => /\/row\/rec[A-Za-z0-9]+\/create$/.test(c.url));
    assert.equal(createCalls.length, 2);
    const p0 = payloadOf(createCalls[0]);
    assert.equal(p0.tableId, 'tblT');
    assert.deepEqual(p0.cellValuesByColumnId, { fldA: 'x' });
    assert.equal(p0.activeViewId, 'viwT');
    assert.notEqual(result.created[0].rowId, result.created[1].rowId);
    assert.equal(result.created[0].sourceKey, 's1');
  });

  it('isolates a failing row without aborting the batch', async () => {
    const auth = createMockAuth({
      postForm(url, params) {
        const p = JSON.parse(params.stringifiedObjectParams);
        if (p.cellValuesByColumnId?.fldA === 'BOOM') return { ok: false, status: 422, json: async () => ({}), text: async () => 'computed field' };
        return { ok: true, status: 200, json: async () => ({ data: {} }), text: async () => '{}' };
      },
    });
    const client = new AirtableClient(auth);
    const result = await client.createRecords('appT', 'tblT', [
      { cellValuesByColumnId: { fldA: 'ok' }, sourceKey: 's1' },
      { cellValuesByColumnId: { fldA: 'BOOM' }, sourceKey: 's2' },
    ], { viewId: 'viwT' });
    assert.equal(result.created.length, 1);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].sourceKey, 's2');
    assert.match(result.failed[0].error, /422/);
  });
});

describe('AirtableClient.updateRecords', () => {
  it('sets each primitive cell via updatePrimitiveCell', async () => {
    const auth = createMockAuth({});
    const client = new AirtableClient(auth);
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldA: 'x', fldB: 'selZ' } },
    ]);
    assert.equal(result.updated.length, 1);
    assert.equal(result.failed.length, 0);
    const cellCalls = auth.calls.filter(c => /\/row\/rec1\/updatePrimitiveCell$/.test(c.url));
    assert.equal(cellCalls.length, 2);
    const cols = cellCalls.map(c => JSON.parse(c.params.stringifiedObjectParams).columnId).sort();
    assert.deepEqual(cols, ['fldA', 'fldB']);
  });
});

describe('AirtableClient.deleteRecords', () => {
  it('deletes rows in one destroyMultipleRows call', async () => {
    const auth = createMockAuth({
      postForm: () => ({ ok: true, status: 200, json: async () => ({ data: { actionId: 'actX' } }), text: async () => '{}' }),
    });
    const client = new AirtableClient(auth);
    const result = await client.deleteRecords('appT', 'tblT', ['rec1', 'rec2'], { viewId: 'viwT' });
    assert.equal(result.deleted, 2);
    const calls = auth.calls.filter(c => /\/table\/tblT\/destroyMultipleRows$/.test(c.url));
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(calls[0].params.stringifiedObjectParams).rowIds, ['rec1', 'rec2']);
  });
});

describe('AirtableClient.updateRecords isolation', () => {
  it('isolates a failing row and flags empty updates', async () => {
    const auth = createMockAuth({
      postForm(url, params) {
        const p = JSON.parse(params.stringifiedObjectParams);
        if (p.cellValue === 'BOOM') return { ok: false, status: 422, json: async () => ({}), text: async () => 'bad' };
        return { ok: true, status: 200, json: async () => ({ data: {} }), text: async () => '{}' };
      },
    });
    const client = new AirtableClient(auth);
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldA: 'ok' } },
      { rowId: 'rec2', cellValuesByColumnId: { fldA: 'BOOM' } },
      { rowId: 'rec3', cellValuesByColumnId: {} },
    ]);
    assert.equal(result.updated.length, 1);
    assert.equal(result.updated[0].rowId, 'rec1');
    assert.equal(result.failed.length, 2);
    assert.deepEqual(result.failed.map(f => f.rowId).sort(), ['rec2', 'rec3']);
  });
});

describe('AirtableClient.createRecords viewId fallback', () => {
  it('resolves the first view when no viewId is given', async () => {
    const auth = createMockAuth({
      get: () => ({ ok: true, status: 200, json: async () => ({ data: { tableSchemas: [{ id: 'tblT', columns: [], views: [{ id: 'viwFIRST' }, { id: 'viwSECOND' }] }] } }), text: async () => '{}' }),
    });
    const client = new AirtableClient(auth);
    const result = await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldA: 'x' } }]);
    assert.equal(result.created.length, 1);
    const createCall = auth.calls.find(c => /\/row\/rec[A-Za-z0-9]+\/create$/.test(c.url));
    assert.equal(JSON.parse(createCall.params.stringifiedObjectParams).activeViewId, 'viwFIRST');
  });
});

describe('AirtableClient record-write id guards', () => {
  it('createRecords rejects an invalid appId', async () => {
    const client = new AirtableClient(createMockAuth({}));
    await assert.rejects(() => client.createRecords('BAD!', 'tblT', [{ cellValuesByColumnId: {} }], { viewId: 'viwT' }));
  });
  it('deleteRecords rejects an invalid tableId', async () => {
    const client = new AirtableClient(createMockAuth({}));
    await assert.rejects(() => client.deleteRecords('appT', 'BAD!', ['rec1'], { viewId: 'viwT' }));
  });
});

// ── Date cell normalisation (record-cells.js) ──────────────────────────────

const DATE_TABLE = {
  id: 'tblT',
  views: [{ id: 'viwFIRST' }],
  columns: [
    { id: 'fldDate', type: 'date', typeOptions: { isDateTime: false, dateFormat: 'ISO' } },
    { id: 'fldDateTime', type: 'date', typeOptions: { isDateTime: true } },
    { id: 'fldText', type: 'text' },
    { id: 'fldNum', type: 'number' },
  ],
};

// Stub resolveTable on the instance and count the lookups.
function clientWithTable(auth, table = DATE_TABLE) {
  const client = new AirtableClient(auth);
  const stub = { calls: 0 };
  client.resolveTable = async () => { stub.calls++; return table; };
  return { client, stub };
}
const createPosts = (auth) => auth.calls.filter(c => /\/row\/rec[A-Za-z0-9]+\/create$/.test(c.url));
const cellPosts = (auth) => auth.calls.filter(c => /\/updatePrimitiveCell$/.test(c.url));

describe('AirtableClient.createRecords date normalisation', () => {
  it('converts a bare date on a date column, leaves a text column and a canonical value alone', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const result = await client.createRecords('appT', 'tblT', [
      { cellValuesByColumnId: { fldDate: '2026-12-11', fldText: '2026-12-11', fldNum: 5 } },
      { cellValuesByColumnId: { fldDate: '2026-12-11T00:00:00.000Z' } },
      { cellValuesByColumnId: { fldDate: '2026-12-11T10:00:00+02:00' } },
    ], { viewId: 'viwT' });
    assert.equal(result.created.length, 3);
    assert.equal(result.failed.length, 0);
    const posts = createPosts(auth).map(payloadOf);
    assert.deepEqual(posts[0].cellValuesByColumnId, { fldDate: '2026-12-11T00:00:00.000Z', fldText: '2026-12-11', fldNum: 5 });
    assert.deepEqual(posts[1].cellValuesByColumnId, { fldDate: '2026-12-11T00:00:00.000Z' });
    assert.deepEqual(posts[2].cellValuesByColumnId, { fldDate: '2026-12-11T08:00:00.000Z' });
  });

  it('gives a date-time column a bare date as midnight UTC', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldDateTime: '2026-12-11' } }], { viewId: 'viwT' });
    assert.equal(payloadOf(createPosts(auth)[0]).cellValuesByColumnId.fldDateTime, '2026-12-11T00:00:00.000Z');
  });

  it('leaves a column id that is not in the schema alone', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldUnknown: '2026-12-11' } }], { viewId: 'viwT' });
    assert.equal(payloadOf(createPosts(auth)[0]).cellValuesByColumnId.fldUnknown, '2026-12-11');
  });

  it('does not mutate the caller\'s row objects', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const cells = { fldDate: '2026-12-11', fldText: 'x' };
    const row = { cellValuesByColumnId: cells, sourceKey: 's1' };
    await client.createRecords('appT', 'tblT', [row], { viewId: 'viwT' });
    assert.equal(row.cellValuesByColumnId, cells);
    assert.deepEqual(cells, { fldDate: '2026-12-11', fldText: 'x' });
  });

  it('does not look the table up when a viewId is passed and nothing needs normalising', async () => {
    const auth = createMockAuth({});
    const { client, stub } = clientWithTable(auth);
    const result = await client.createRecords('appT', 'tblT', [
      { cellValuesByColumnId: { fldDate: '2026-12-11T00:00:00.000Z', fldText: 'hello', fldNum: 3 } },
      { cellValuesByColumnId: { fldDate: null } },
    ], { viewId: 'viwT' });
    assert.equal(result.created.length, 2);
    assert.equal(stub.calls, 0);
  });

  it('looks the table up exactly once without a viewId when a date needs normalising', async () => {
    const auth = createMockAuth({});
    const { client, stub } = clientWithTable(auth);
    await client.createRecords('appT', 'tblT', [
      { cellValuesByColumnId: { fldDate: '2026-12-11' } },
      { cellValuesByColumnId: { fldDate: '2026-12-12' } },
    ]);
    assert.equal(stub.calls, 1);
    const posts = createPosts(auth).map(payloadOf);
    assert.equal(posts[0].activeViewId, 'viwFIRST');
    assert.equal(posts[1].cellValuesByColumnId.fldDate, '2026-12-12T00:00:00.000Z');
  });

  it('looks the table up exactly once with a viewId when a date needs normalising', async () => {
    const auth = createMockAuth({});
    const { client, stub } = clientWithTable(auth);
    await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldDate: '2026-12-11' } }], { viewId: 'viwT' });
    assert.equal(stub.calls, 1);
  });

  it('fails only the row with an impossible date and sends no request for it', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const result = await client.createRecords('appT', 'tblT', [
      { cellValuesByColumnId: { fldDate: '2026-12-11' }, sourceKey: 'good1' },
      { cellValuesByColumnId: { fldText: 'x', fldDate: '2026-02-30' }, sourceKey: 'bad' },
      { cellValuesByColumnId: { fldDate: '2026-12-13' }, sourceKey: 'good2' },
    ], { viewId: 'viwT' });
    assert.equal(result.created.length, 2);
    assert.deepEqual(result.created.map(c => c.sourceKey), ['good1', 'good2']);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].sourceKey, 'bad');
    assert.match(result.failed[0].error, /^fldDate: "2026-02-30" is not a valid date\./);
    assert.equal(createPosts(auth).length, 2);
  });

  it('writes the values unchanged and still creates the rows when the schema lookup throws', async () => {
    const auth = createMockAuth({});
    const client = new AirtableClient(auth);
    client.resolveTable = async () => { throw new Error('schema down'); };
    const result = await client.createRecords('appT', 'tblT', [
      { cellValuesByColumnId: { fldDate: '2026-12-11' } },
    ], { viewId: 'viwT' });
    assert.equal(result.created.length, 1);
    assert.equal(result.failed.length, 0);
    assert.equal(payloadOf(createPosts(auth)[0]).cellValuesByColumnId.fldDate, '2026-12-11');
  });

  it('works through the real schema request (columns read from the table schema)', async () => {
    const auth = createMockAuth({
      get: () => ({ ok: true, status: 200, json: async () => ({ data: { tableSchemas: [DATE_TABLE] } }), text: async () => '{}' }),
    });
    const client = new AirtableClient(auth);
    await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldDate: '2026-12-11', fldText: '2026-12-11' } }]);
    const p = payloadOf(createPosts(auth)[0]);
    assert.equal(p.activeViewId, 'viwFIRST');
    assert.deepEqual(p.cellValuesByColumnId, { fldDate: '2026-12-11T00:00:00.000Z', fldText: '2026-12-11' });
  });
});

describe('AirtableClient.updateRecords date normalisation', () => {
  it('converts each date cell, leaves text and canonical values alone', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldDate: '2026-12-11', fldText: '2026-12-11', fldDateTime: '2026-12-11T10:00:00+02:00' } },
      { rowId: 'rec2', cellValuesByColumnId: { fldDate: '2026-12-11T00:00:00.000Z' } },
    ]);
    assert.equal(result.updated.length, 2);
    assert.equal(result.failed.length, 0);
    const byCol = {};
    for (const c of cellPosts(auth).filter(c => /\/rec1\//.test(c.url))) {
      const p = payloadOf(c);
      byCol[p.columnId] = p.cellValue;
    }
    assert.deepEqual(byCol, {
      fldDate: '2026-12-11T00:00:00.000Z',
      fldText: '2026-12-11',
      fldDateTime: '2026-12-11T08:00:00.000Z',
    });
    const rec2 = cellPosts(auth).filter(c => /\/rec2\//.test(c.url)).map(payloadOf);
    assert.deepEqual(rec2.map(p => p.cellValue), ['2026-12-11T00:00:00.000Z']);
  });

  it('does not mutate the caller\'s update objects', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const cells = { fldDate: '2026-12-11' };
    const update = { rowId: 'rec1', cellValuesByColumnId: cells };
    await client.updateRecords('appT', 'tblT', [update]);
    assert.equal(update.cellValuesByColumnId, cells);
    assert.deepEqual(cells, { fldDate: '2026-12-11' });
  });

  it('does not look the table up when nothing needs normalising', async () => {
    const auth = createMockAuth({});
    const { client, stub } = clientWithTable(auth);
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldDate: '2026-12-11T00:00:00.000Z', fldText: 'x', fldNum: 1 } },
    ]);
    assert.equal(result.updated.length, 1);
    assert.equal(stub.calls, 0);
  });

  it('looks the table up exactly once for the whole call', async () => {
    const auth = createMockAuth({});
    const { client, stub } = clientWithTable(auth);
    await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldDate: '2026-12-11' } },
      { rowId: 'rec2', cellValuesByColumnId: { fldDate: '2026-12-12' } },
    ]);
    assert.equal(stub.calls, 1);
  });

  it('a row with one impossible date sends zero requests; other rows still update', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldText: 'first', fldDate: '2026-13-01' } },
      { rowId: 'rec2', cellValuesByColumnId: { fldDate: '2026-12-12' } },
    ]);
    assert.deepEqual(result.updated, [{ rowId: 'rec2' }]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].rowId, 'rec1');
    assert.match(result.failed[0].error, /^fldDate: "2026-13-01" is not a valid date\./);
    assert.equal(cellPosts(auth).filter(c => /\/rec1\//.test(c.url)).length, 0);
    assert.equal(cellPosts(auth).filter(c => /\/rec2\//.test(c.url)).length, 1);
  });

  it('writes the values unchanged when the schema lookup throws', async () => {
    const auth = createMockAuth({});
    const client = new AirtableClient(auth);
    client.resolveTable = async () => { throw new Error('schema down'); };
    const result = await client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldDate: '2026-12-11' } }]);
    assert.equal(result.updated.length, 1);
    assert.equal(payloadOf(cellPosts(auth)[0]).cellValue, '2026-12-11');
  });
});
