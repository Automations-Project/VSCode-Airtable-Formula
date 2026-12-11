import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AirtableClient } from '../src/client.js';
import { prepareCells, recordWriteHint, FIELD_FORBIDDEN_HINT, isDefiniteRefusal } from '../src/record-cells.js';

// Fake auth in the style of test-record-write.test.js: records every call, answers 200 unless told otherwise.
function createMockAuth(responses = {}) {
  const calls = [];
  const okRes = () => ({ ok: true, status: 200, json: async () => ({ data: {} }), text: async () => '{}' });
  return {
    calls,
    getSecretSocketId: () => 'socTEST',
    get(url, appId) { calls.push({ method: 'GET', url, appId }); return responses.get?.(url) || okRes(); },
    postForm(url, params, appId) { calls.push({ method: 'POST', url, params, appId }); return responses.postForm?.(url, params) || okRes(); },
  };
}
const payloadOf = (call) => JSON.parse(call.params.stringifiedObjectParams);
const createPosts = (auth) => auth.calls.filter((c) => /\/row\/rec[A-Za-z0-9]+\/create$/.test(c.url));
const cellPosts = (auth) => auth.calls.filter((c) => /\/updatePrimitiveCell$/.test(c.url));

const SEL_A = 'selAAAAAAAAAAAAAA';
const SEL_B = 'selBBBBBBBBBBBBBB';
const SEL_C = 'selCCCCCCCCCCCCCC';
const SEL_D = 'selDDDDDDDDDDDDDD';
const TABLE = {
  id: 'tblT',
  views: [{ id: 'viwFIRST' }],
  columns: [
    { id: 'fldText', name: 'Name', type: 'text' },
    { id: 'fldDate', name: 'Due', type: 'date', typeOptions: { isDateTime: false } },
    {
      id: 'fldSel', name: 'Status', type: 'select',
      typeOptions: { choices: { [SEL_A]: { id: SEL_A, name: 'A' }, [SEL_B]: { id: SEL_B, name: 'B' }, [SEL_C]: { id: SEL_C, name: 'Dup' }, [SEL_D]: { id: SEL_D, name: 'Dup' } } },
    },
    {
      id: 'fldMulti', name: 'Tags', type: 'multiSelect',
      typeOptions: { choices: { [SEL_A]: { id: SEL_A, name: 'A' }, [SEL_B]: { id: SEL_B, name: 'B' } } },
    },
    { id: 'fldAtt', name: 'Files', type: 'multipleAttachment' },
    { id: 'fldLink', name: 'Related', type: 'foreignKey' },
    { id: 'fldCollab', name: 'Owner', type: 'multiCollaborator' },
    { id: 'fldFormula', name: 'Total', type: 'formula' },
  ],
};

function clientWithTable(auth, table = TABLE) {
  const client = new AirtableClient(auth);
  const stub = { calls: 0 };
  client.resolveTable = async () => { stub.calls++; return table; };
  return { client, stub };
}

describe('prepareCells: select cells', () => {
  it('passes null, a choice id and a text value of another column through', () => {
    const r = prepareCells([['fldSel', null], ['fldText', 'x']], TABLE, { mode: 'update' });
    assert.deepEqual(r.entries, [['fldSel', null], ['fldText', 'x']]);
    const r2 = prepareCells([['fldSel', SEL_A]], TABLE, { mode: 'update' });
    assert.deepEqual(r2.entries, [['fldSel', SEL_A]]);
  });

  it('turns an exact (trimmed) choice name into its id', () => {
    assert.deepEqual(prepareCells([['fldSel', 'B']], TABLE, { mode: 'update' }).entries, [['fldSel', SEL_B]]);
    assert.deepEqual(prepareCells([['fldSel', '  B ']], TABLE, { mode: 'create' }).entries, [['fldSel', SEL_B]]);
  });

  it('is case sensitive: a name that differs by case is not a choice', () => {
    const r = prepareCells([['fldSel', 'b']], TABLE, { mode: 'update' });
    assert.match(r.error, /^"b" is not a choice of Status\. Use a choice id \(sel…\) or an exact choice name\. Choices: A, B, Dup, Dup\.$/);
  });

  it('fails an unknown name and lists the choices, capped at 20 names', () => {
    const choices = {};
    for (let i = 0; i < 25; i++) { const id = `sel${String(i).padStart(14, '0')}`; choices[id] = { id, name: `N${i}` }; }
    const big = { id: 'tblT', columns: [{ id: 'fldSel', name: 'Big', type: 'select', typeOptions: { choices } }] };
    const r = prepareCells([['fldSel', 'zzz']], big, { mode: 'update' });
    assert.match(r.error, /^"zzz" is not a choice of Big\. Use a choice id \(sel…\) or an exact choice name\. Choices: N0, N1,/);
    assert.match(r.error, /N19, … and 5 more\.$/);
    assert.ok(!r.error.includes('N20'));
  });

  it('fails when two choices carry the same name, naming the ids', () => {
    const r = prepareCells([['fldSel', 'Dup']], TABLE, { mode: 'update' });
    assert.match(r.error, /"Dup" matches more than one choice of Status/);
    assert.ok(r.error.includes(SEL_C) && r.error.includes(SEL_D));
  });

  it('sends the value unchanged when the schema lists no choices at all (nothing to check against)', () => {
    const t = { id: 'tblT', columns: [{ id: 'fldSel', name: 'S', type: 'select' }] };
    assert.deepEqual(prepareCells([['fldSel', 'whatever']], t, { mode: 'update' }).entries, [['fldSel', 'whatever']]);
  });
});

describe('prepareCells: multi-select in create', () => {
  it('maps every item: an id passes, an exact name becomes its id', () => {
    const r = prepareCells([['fldMulti', [SEL_A, 'B']]], TABLE, { mode: 'create' });
    assert.deepEqual(r.entries, [['fldMulti', [SEL_A, SEL_B]]]);
  });
  it('fails an item that is no choice, and a value that is no array', () => {
    assert.match(prepareCells([['fldMulti', ['A', 'nope']]], TABLE, { mode: 'create' }).error, /"nope" is not a choice of Tags/);
    assert.match(prepareCells([['fldMulti', 'A']], TABLE, { mode: 'create' }).error, /Tags is a multiple-select field: send an array/);
  });
  it('passes null through', () => {
    assert.deepEqual(prepareCells([['fldMulti', null]], TABLE, { mode: 'create' }).entries, [['fldMulti', null]]);
  });
});

describe('prepareCells: columns', () => {
  it('fails a column that is not in the table', () => {
    assert.equal(prepareCells([['fldNope', 'x']], TABLE, { mode: 'update' }).error, 'fldNope: no such field in this table.');
  });
  it('fails a computed column in both modes', () => {
    for (const mode of ['create', 'update']) {
      assert.equal(prepareCells([['fldFormula', 1]], TABLE, { mode }).error, 'Total is a computed field and cannot be written.');
    }
  });
  it('reports every bad cell of the row, not just the first', () => {
    const r = prepareCells([['fldNope', 'x'], ['fldFormula', 1]], TABLE, { mode: 'update' });
    assert.match(r.error, /fldNope: no such field in this table\. Total is a computed field/);
  });
  it('normalises dates in the same pass and reports an impossible date as <fieldId>: ...', () => {
    assert.deepEqual(prepareCells([['fldDate', '2026-12-11']], TABLE, { mode: 'update' }).entries, [['fldDate', '2026-12-11T00:00:00.000Z']]);
    assert.match(prepareCells([['fldDate', '2026-02-30']], TABLE, { mode: 'update' }).error, /^fldDate: "2026-02-30" is not a valid date/);
  });
});

describe('prepareCells: update_records refuses arrays before sending', () => {
  it('names create_records for a multiple-select', () => {
    assert.equal(prepareCells([['fldMulti', [SEL_A]]], TABLE, { mode: 'update' }).error,
      'Tags is a multiple-select field: update_records cannot change it yet; create_records can set it on a new record.');
  });
  it('points an attachment cell to upload_attachment', () => {
    assert.match(prepareCells([['fldAtt', [{ url: 'https://x.test/a.png' }]]], TABLE, { mode: 'update' }).error, /Files is an attachment field.*upload_attachment/);
  });
  it('says plainly that a linked-record cell cannot be changed yet', () => {
    assert.match(prepareCells([['fldLink', ['recX']]], TABLE, { mode: 'update' }).error, /Related is a linked-record field: update_records cannot change that kind of cell yet\./);
  });
  it('says plainly that a collaborator cell cannot be changed yet', () => {
    assert.match(prepareCells([['fldCollab', ['usrX']]], TABLE, { mode: 'update' }).error, /Owner is a collaborator field: update_records cannot change that kind of cell yet\./);
  });
  it('refuses an array for an ordinary column too, but lets null clear an array-kind cell', () => {
    assert.match(prepareCells([['fldText', ['a']]], TABLE, { mode: 'update' }).error, /Name is a text field and does not take an array/);
    assert.deepEqual(prepareCells([['fldLink', null]], TABLE, { mode: 'update' }).entries, [['fldLink', null]]);
  });
});

describe('recordWriteHint', () => {
  it('is null for a clean result', () => {
    assert.equal(recordWriteHint([]), null);
    assert.equal(recordWriteHint(undefined), null);
  });
  it('gives the FIELD_FORBIDDEN hint alone when nothing was written', () => {
    assert.equal(recordWriteHint([{ rowId: 'r', error: 'FIELD_FORBIDDEN (403)', writtenColumnIds: [] }]), FIELD_FORBIDDEN_HINT);
  });
  it('adds one sentence about partly written rows', () => {
    const h = recordWriteHint([{ rowId: 'r', error: 'x', failedColumnId: 'fldB', writtenColumnIds: ['fldA'], notAttemptedColumnIds: [] }]);
    assert.match(h, /^Some cells of a failed row were written/);
    assert.match(h, /writtenColumnIds/);
    assert.equal(h.split('Some cells of a failed row').length, 2);
  });
  it('joins both when both apply', () => {
    const h = recordWriteHint([{ rowId: 'r', error: 'FIELD_FORBIDDEN (403)', writtenColumnIds: ['fldA'] }]);
    assert.ok(h.startsWith(FIELD_FORBIDDEN_HINT));
    assert.match(h, /Some cells of a failed row were written/);
  });
});

describe('AirtableClient.updateRecords with validate', () => {
  it('sends NOTHING for a row that fails a check and writes the other rows', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldDate: '2026-12-13', fldSel: 'nope' } },
      { rowId: 'rec2', cellValuesByColumnId: { fldDate: '2026-12-13', fldSel: 'B' } },
    ], { validate: true });
    assert.deepEqual(result.updated, [{ rowId: 'rec2' }]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].rowId, 'rec1');
    assert.match(result.failed[0].error, /"nope" is not a choice of Status/);
    assert.equal('writtenColumnIds' in result.failed[0], false);
    const posts = cellPosts(auth);
    assert.equal(posts.length, 2);
    assert.ok(posts.every((p) => p.url.includes('/row/rec2/')));
    const sel = posts.map(payloadOf).find((p) => p.columnId === 'fldSel');
    assert.equal(sel.cellValue, SEL_B);
    const date = posts.map(payloadOf).find((p) => p.columnId === 'fldDate');
    assert.equal(date.cellValue, '2026-12-13T00:00:00.000Z');
  });

  it('refuses an array in update before any request', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldText: 'ok', fldMulti: [SEL_A] } },
    ], { validate: true });
    assert.equal(result.updated.length, 0);
    assert.match(result.failed[0].error, /Tags is a multiple-select field/);
    assert.equal(cellPosts(auth).length, 0);
  });

  it('reports failedColumnId, writtenColumnIds and notAttemptedColumnIds when the 2nd of 3 cells fails', async () => {
    const auth = createMockAuth({
      postForm(url, params) {
        if (JSON.parse(params.stringifiedObjectParams).columnId === 'fldB') {
          return { ok: false, status: 422, json: async () => ({}), text: async () => 'bad value' };
        }
        return undefined;
      },
    });
    const { client } = clientWithTable(auth, { id: 'tblT', columns: [
      { id: 'fldA', name: 'A', type: 'text' }, { id: 'fldB', name: 'B', type: 'text' }, { id: 'fldC', name: 'C', type: 'text' },
    ] });
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldA: '1', fldB: '2', fldC: '3' } },
    ], { validate: true });
    assert.equal(result.updated.length, 0);
    assert.equal(result.failed.length, 1);
    assert.deepEqual(
      { ...result.failed[0], error: undefined },
      { rowId: 'rec1', error: undefined, failedColumnId: 'fldB', writtenColumnIds: ['fldA'], notAttemptedColumnIds: ['fldC'] },
    );
    assert.match(result.failed[0].error, /fldB failed \(422\)/);
    assert.equal(cellPosts(auth).length, 2);
    assert.match(recordWriteHint(result.failed), /Some cells of a failed row were written/);
  });

  it('attributes a thrown FIELD_FORBIDDEN to the cell that threw', async () => {
    const auth = createMockAuth({
      postForm(url, params) {
        if (JSON.parse(params.stringifiedObjectParams).columnId === 'fldB') {
          const e = new Error('FIELD_FORBIDDEN (403): not permitted'); e.code = 'FIELD_FORBIDDEN'; throw e;
        }
        return undefined;
      },
    });
    const { client } = clientWithTable(auth, { id: 'tblT', columns: [
      { id: 'fldA', name: 'A', type: 'text' }, { id: 'fldB', name: 'B', type: 'text' },
    ] });
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldA: '1', fldB: '2' } },
    ], { validate: true });
    assert.match(result.failed[0].error, /FIELD_FORBIDDEN/);
    assert.equal(result.failed[0].failedColumnId, 'fldB');
    assert.deepEqual(result.failed[0].writtenColumnIds, ['fldA']);
    assert.deepEqual(result.failed[0].notAttemptedColumnIds, []);
  });

  it('sends the values unchanged when the schema cannot be read', async () => {
    const auth = createMockAuth({});
    const client = new AirtableClient(auth);
    client.resolveTable = async () => { throw new Error('boom'); };
    const result = await client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldSel: 'B' } }], { validate: true });
    assert.equal(result.updated.length, 1);
    assert.equal(payloadOf(cellPosts(auth)[0]).cellValue, 'B');
  });
});

describe('AirtableClient.createRecords with validate', () => {
  it('maps select names and multi-select names to ids in the one create request', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const result = await client.createRecords('appT', 'tblT', [
      { cellValuesByColumnId: { fldText: 'x', fldSel: 'A', fldMulti: ['A', SEL_B], fldDate: '2026-12-11' }, sourceKey: 's1' },
    ], { viewId: 'viwT', validate: true });
    assert.equal(result.created.length, 1);
    assert.deepEqual(payloadOf(createPosts(auth)[0]).cellValuesByColumnId, {
      fldText: 'x', fldSel: SEL_A, fldMulti: [SEL_A, SEL_B], fldDate: '2026-12-11T00:00:00.000Z',
    });
  });

  it('sends nothing for a row that fails a check and still creates the others', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const result = await client.createRecords('appT', 'tblT', [
      { cellValuesByColumnId: { fldFormula: 1 }, sourceKey: 'bad' },
      { cellValuesByColumnId: { fldText: 'ok' }, sourceKey: 'good' },
    ], { viewId: 'viwT', validate: true });
    assert.equal(result.created.length, 1);
    assert.equal(result.created[0].sourceKey, 'good');
    assert.deepEqual(result.failed, [{ sourceKey: 'bad', error: 'Total is a computed field and cannot be written.' }]);
    assert.equal(createPosts(auth).length, 1);
  });
});

describe('sync-engine path: no validate option', () => {
  it('createRecords makes no schema request for canonical values and leaves a string in a select column untouched', async () => {
    const auth = createMockAuth({});
    const { client, stub } = clientWithTable(auth);
    await client.createRecords('appT', 'tblT', [
      { cellValuesByColumnId: { fldSel: 'B', fldMulti: ['B'], fldDate: '2026-12-11T00:00:00.000Z', fldFormula: 1 } },
    ], { viewId: 'viwT' });
    assert.equal(stub.calls, 0);
    assert.equal(auth.calls.filter((c) => c.method === 'GET').length, 0);
    assert.deepEqual(payloadOf(createPosts(auth)[0]).cellValuesByColumnId,
      { fldSel: 'B', fldMulti: ['B'], fldDate: '2026-12-11T00:00:00.000Z', fldFormula: 1 });
  });

  it('updateRecords makes no schema request for canonical values, sends a select string and an array as they are', async () => {
    const auth = createMockAuth({});
    const { client, stub } = clientWithTable(auth);
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldSel: 'B', fldMulti: [SEL_A] } },
    ], { gate: (fn) => fn() });
    assert.equal(stub.calls, 0);
    assert.equal(result.updated.length, 1);
    const posts = cellPosts(auth).map(payloadOf);
    assert.deepEqual(posts.map((p) => [p.columnId, p.cellValue]), [['fldSel', 'B'], ['fldMulti', [SEL_A]]]);
  });
});

describe('single collaborator column is a scalar (user id), multiCollaborator is an array kind', () => {
  const T = {
    id: 'tblT',
    views: [{ id: 'viwFIRST' }],
    columns: [
      { id: 'fldOne', name: 'Reviewer', type: 'collaborator' },
      { id: 'fldMany', name: 'Owners', type: 'multiCollaborator' },
    ],
  };

  it('passes a user id on a single collaborator column through unchanged, in update and in create', () => {
    assert.deepEqual(prepareCells([['fldOne', 'usrAAAAAAAAAAAAAA']], T, { mode: 'update' }).entries, [['fldOne', 'usrAAAAAAAAAAAAAA']]);
    assert.deepEqual(prepareCells([['fldOne', 'usrAAAAAAAAAAAAAA']], T, { mode: 'create' }).entries, [['fldOne', 'usrAAAAAAAAAAAAAA']]);
  });

  it('still refuses an array on a single collaborator column in update, with the collaborator message', () => {
    assert.match(prepareCells([['fldOne', ['usrX']]], T, { mode: 'update' }).error, /Reviewer is a collaborator field: update_records cannot change that kind of cell yet\./);
  });

  it('keeps refusing multiCollaborator in update (value or array) and lets null clear it', () => {
    assert.match(prepareCells([['fldMany', ['usrX']]], T, { mode: 'update' }).error, /Owners is a collaborator field/);
    assert.match(prepareCells([['fldMany', 'usrX']], T, { mode: 'update' }).error, /Owners is a collaborator field/);
    assert.deepEqual(prepareCells([['fldMany', null]], T, { mode: 'update' }).entries, [['fldMany', null]]);
  });

  it('updateRecords with validate sends the user id of a single collaborator cell', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth, T);
    const result = await client.updateRecords('appT', 'tblT', [
      { rowId: 'rec1', cellValuesByColumnId: { fldOne: 'usrAAAAAAAAAAAAAA' } },
    ], { validate: true });
    assert.equal(result.failed?.length || 0, 0);
    assert.deepEqual(cellPosts(auth).map(payloadOf).map((p) => [p.columnId, p.cellValue]), [['fldOne', 'usrAAAAAAAAAAAAAA']]);
  });
});

describe('a request that got no answer may have been carried out (fix round F1, A1 and A2)', () => {
  const T = { id: 'tblT', views: [{ id: 'viwFIRST' }], columns: [
    { id: 'fldA', name: 'A', type: 'text' }, { id: 'fldB', name: 'B', type: 'text' }, { id: 'fldC', name: 'C', type: 'text' },
  ] };
  const timeout = () => { throw new Error('HTTP request exceeded 15s; upstream may be unresponsive'); };

  it('createRecords: a create that threw carries the row id it sent and says the row may exist', async () => {
    const auth = createMockAuth({ postForm: timeout });
    const { client } = clientWithTable(auth, T);
    const r = await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldA: 'x' }, sourceKey: 'k1' }], { viewId: 'viwT' });
    assert.equal(r.created.length, 0);
    const sentId = auth.calls[0].url.match(/row\/(rec[A-Za-z0-9]+)\/create/)[1];
    assert.equal(r.failed[0].sourceKey, 'k1');
    assert.equal(r.failed[0].mayExist, true);
    assert.equal(r.failed[0].rowId, sentId);
    assert.ok(r.failed[0].error.startsWith('HTTP request exceeded 15s'), 'the original text stays first');
    assert.ok(r.failed[0].error.includes(sentId) && /may or may not/.test(r.failed[0].error));
  });

  it('createRecords: an answered refusal stays as it is (nothing was created)', async () => {
    const auth = createMockAuth({ postForm: () => ({ ok: false, status: 422, json: async () => ({}), text: async () => 'nope' }) });
    const { client } = clientWithTable(auth, T);
    const r = await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldA: 'x' }, sourceKey: 'k1' }], { viewId: 'viwT' });
    assert.deepEqual(r.failed, [{ sourceKey: 'k1', error: 'createRecords row failed (422): nope' }]);
  });

  it('createRecords: a thrown FIELD_FORBIDDEN is an answer (403), so no mayExist', async () => {
    const auth = createMockAuth({ postForm: () => { const e = new Error('FIELD_FORBIDDEN (403): x'); e.code = 'FIELD_FORBIDDEN'; throw e; } });
    const { client } = clientWithTable(auth, T);
    const r = await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldA: 'x' }, sourceKey: 'k1' }], { viewId: 'viwT' });
    assert.deepEqual(r.failed, [{ sourceKey: 'k1', error: 'FIELD_FORBIDDEN (403): x' }]);
  });

  it('createRecords: a row refused before any request has no mayExist', async () => {
    const auth = createMockAuth({});
    const { client } = clientWithTable(auth);
    const r = await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldFormula: 1 }, sourceKey: 'bad' }], { viewId: 'viwT', validate: true });
    assert.equal('mayExist' in r.failed[0], false);
  });

  it('updateRecords: a cell request that threw without an answer is marked possibly written', async () => {
    const auth = createMockAuth({ postForm(url, params) { if (JSON.parse(params.stringifiedObjectParams).columnId === 'fldB') timeout(); return undefined; } });
    const { client } = clientWithTable(auth, T);
    const r = await client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldA: '1', fldB: '2', fldC: '3' } }], { validate: true });
    const f = r.failed[0];
    assert.equal(f.failedColumnId, 'fldB');
    assert.equal(f.failedCellMayHaveBeenWritten, true);
    assert.deepEqual(f.writtenColumnIds, ['fldA']);
    assert.deepEqual(f.notAttemptedColumnIds, ['fldC']);
    assert.ok(f.error.startsWith('HTTP request exceeded 15s'));
    assert.match(f.error, /fldB may or may not have been written/);
    assert.match(recordWriteHint(r.failed), /failedCellMayHaveBeenWritten/);
  });

  it('updateRecords: a definite refusal (HTTP answer, FIELD_FORBIDDEN) is not marked', async () => {
    const forbidden = createMockAuth({ postForm(url, params) { if (JSON.parse(params.stringifiedObjectParams).columnId === 'fldB') { const e = new Error('FIELD_FORBIDDEN (403): x'); e.code = 'FIELD_FORBIDDEN'; throw e; } return undefined; } });
    const a = clientWithTable(forbidden, T);
    const r1 = await a.client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldA: '1', fldB: '2' } }], { validate: true });
    assert.equal('failedCellMayHaveBeenWritten' in r1.failed[0], false);
    const refused = createMockAuth({ postForm: () => ({ ok: false, status: 422, json: async () => ({}), text: async () => 'bad' }) });
    const b = clientWithTable(refused, T);
    const r2 = await b.client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldA: '1' } }], { validate: true });
    assert.equal('failedCellMayHaveBeenWritten' in r2.failed[0], false);
    assert.equal(recordWriteHint(r2.failed), null);
  });
});

describe('cell checking reads the schema fresh once before refusing for a missing field or choice (fix round F1, A6)', () => {
  const STALE = { id: 'tblT', views: [{ id: 'viwFIRST' }], columns: [
    { id: 'fldText', name: 'Name', type: 'text' },
    { id: 'fldSel', name: 'Status', type: 'select', typeOptions: { choices: { [SEL_A]: { id: SEL_A, name: 'A' } } } },
  ] };
  const FRESH = { id: 'tblT', views: [{ id: 'viwFIRST' }], columns: [
    { id: 'fldText', name: 'Name', type: 'text' },
    { id: 'fldNew', name: 'New', type: 'text' },
    { id: 'fldSel', name: 'Status', type: 'select', typeOptions: { choices: { [SEL_A]: { id: SEL_A, name: 'A' }, [SEL_B]: { id: SEL_B, name: 'Fresh' } } } },
  ] };
  // resolveTable answers the cached (stale) schema until the cache entry is invalidated, then the fresh one.
  function staleClient(auth) {
    const client = new AirtableClient(auth);
    const state = { reads: 0, invalidated: 0, fresh: false };
    client.cache.invalidate = () => { state.invalidated++; state.fresh = true; };
    client.resolveTable = async () => { state.reads++; return state.fresh ? FRESH : STALE; };
    return { client, state };
  }

  it('update: a choice that only the fresh schema has is accepted and sent', async () => {
    const auth = createMockAuth({});
    const { client, state } = staleClient(auth);
    const r = await client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldSel: 'Fresh' } }], { validate: true });
    assert.equal(r.failed.length, 0);
    assert.equal(payloadOf(cellPosts(auth)[0]).cellValue, SEL_B);
    assert.equal(state.reads, 2);
    assert.equal(state.invalidated, 1);
  });

  it('create: a column that only the fresh schema has is accepted and sent', async () => {
    const auth = createMockAuth({});
    const { client } = staleClient(auth);
    const r = await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldNew: 'v' }, sourceKey: 1 }], { viewId: 'viwT', validate: true });
    assert.equal(r.failed.length, 0);
    assert.deepEqual(payloadOf(createPosts(auth)[0]).cellValuesByColumnId, { fldNew: 'v' });
  });

  it('many failing rows cause ONE fresh read, and a row that still fails is refused', async () => {
    const auth = createMockAuth({});
    const { client, state } = staleClient(auth);
    const rows = [1, 2, 3, 4].map((n) => ({ rowId: `rec${n}`, cellValuesByColumnId: { fldSel: 'Nope' } }));
    const r = await client.updateRecords('appT', 'tblT', rows, { validate: true });
    assert.equal(r.failed.length, 4);
    assert.match(r.failed[0].error, /"Nope" is not a choice of Status/);
    assert.equal(state.reads, 2, 'one cached read plus one fresh read for the whole call');
    assert.equal(state.invalidated, 1);
    assert.equal(cellPosts(auth).length, 0);
  });

  it('no fresh read when every row passes the first time, or when the failure is not a missing field or choice', async () => {
    const auth = createMockAuth({});
    const { client, state } = staleClient(auth);
    await client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldSel: 'A' } }], { validate: true });
    assert.equal(state.reads, 1);
    const other = staleClient(createMockAuth({}));
    const r = await other.client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldText: ['x'] } }], { validate: true });
    assert.equal(r.failed.length, 1);
    assert.equal(other.state.reads, 1);
    assert.equal(other.state.invalidated, 0);
  });

  it('a failed fresh read refuses the row on the cached answer', async () => {
    const auth = createMockAuth({});
    const client = new AirtableClient(auth);
    let n = 0;
    client.cache.invalidate = () => {};
    client.resolveTable = async () => { if (n++ === 0) return STALE; throw new Error('boom'); };
    const r = await client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldNope: 'x' } }], { validate: true });
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0].error, /fldNope: no such field/);
  });
});

describe('a 5xx answer is not a refusal (follow-up to fix round F1, item 1)', () => {
  const T = { id: 'tblT', views: [{ id: 'viwFIRST' }], columns: [
    { id: 'fldA', name: 'A', type: 'text' }, { id: 'fldB', name: 'B', type: 'text' },
  ] };
  const answer = (status) => () => ({ ok: false, status, json: async () => ({}), text: async () => `body${status}` });

  it('isDefiniteRefusal: a status below 500 is definite, 500 and above is not, FIELD_FORBIDDEN always is', () => {
    const withStatus = (status) => Object.assign(new Error('x'), { status });
    assert.equal(isDefiniteRefusal(withStatus(422)), true);
    assert.equal(isDefiniteRefusal(withStatus(404)), true);
    assert.equal(isDefiniteRefusal(withStatus(500)), false);
    assert.equal(isDefiniteRefusal(withStatus(502)), false);
    assert.equal(isDefiniteRefusal(withStatus(504)), false);
    assert.equal(isDefiniteRefusal(Object.assign(new Error('FIELD_FORBIDDEN (403)'), { code: 'FIELD_FORBIDDEN' })), true);
  });

  it('createRecords: a 422 answer is a plain failure, a 503 answer is uncertain with the row id', async () => {
    const a = clientWithTable(createMockAuth({ postForm: answer(422) }), T);
    const r1 = await a.client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldA: 'x' }, sourceKey: 'k' }], { viewId: 'viwT' });
    assert.deepEqual(r1.failed, [{ sourceKey: 'k', error: 'createRecords row failed (422): body422' }]);

    const auth = createMockAuth({ postForm: answer(503) });
    const b = clientWithTable(auth, T);
    const r2 = await b.client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldA: 'x' }, sourceKey: 'k' }], { viewId: 'viwT' });
    const sentId = auth.calls[0].url.match(/row\/(rec[A-Za-z0-9]+)\/create/)[1];
    assert.equal(r2.created.length, 0);
    assert.equal(r2.failed[0].mayExist, true);
    assert.equal(r2.failed[0].rowId, sentId);
    assert.ok(r2.failed[0].error.startsWith('createRecords row failed (503): body503'));
    assert.ok(r2.failed[0].error.includes(sentId) && /may or may not have been created/.test(r2.failed[0].error));
    assert.match(recordWriteHint(r2.failed), /mayExist/);
  });

  it('createRecords: a thrown error that carries a 5xx status is uncertain too', async () => {
    const auth = createMockAuth({ postForm: () => { throw Object.assign(new Error('bad gateway'), { status: 502 }); } });
    const { client } = clientWithTable(auth, T);
    const r = await client.createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldA: 'x' }, sourceKey: 'k' }], { viewId: 'viwT' });
    assert.equal(r.failed[0].mayExist, true);
  });

  it('updateRecords: a 422 answer is a plain failure, a 503 answer marks the cell as possibly written', async () => {
    const onB = (status) => createMockAuth({ postForm(url, params) { return JSON.parse(params.stringifiedObjectParams).columnId === 'fldB' ? answer(status)() : undefined; } });
    const a = clientWithTable(onB(422), T);
    const r1 = await a.client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldA: '1', fldB: '2' } }], { validate: true });
    assert.equal('failedCellMayHaveBeenWritten' in r1.failed[0], false);
    assert.match(r1.failed[0].error, /^updatePrimitiveCell fldB failed \(422\): body422$/);

    const b = clientWithTable(onB(503), T);
    const r2 = await b.client.updateRecords('appT', 'tblT', [{ rowId: 'rec1', cellValuesByColumnId: { fldA: '1', fldB: '2' } }], { validate: true });
    const f = r2.failed[0];
    assert.equal(f.failedCellMayHaveBeenWritten, true);
    assert.equal(f.failedColumnId, 'fldB');
    assert.deepEqual(f.writtenColumnIds, ['fldA']);
    assert.ok(f.error.startsWith('updatePrimitiveCell fldB failed (503): body503'));
    assert.match(f.error, /fldB may or may not have been written/);
  });
});
