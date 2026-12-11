import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AirtableClient } from '../src/client.js';

const SEL_A = 'selAAAAAAAAAAAAAA';
const SEL_B = 'selBBBBBBBBBBBBBB';
const SEL_T1 = 'selTTTTTTTTTTTTT1';

const TABLE = {
  id: 'tblT',
  views: [{ id: 'viwFIRST' }],
  columns: [
    { id: 'fldName', name: 'Name', type: 'text' },
    { id: 'fldNum', name: 'Qty', type: 'number' },
    { id: 'fldDate', name: 'Due', type: 'date', typeOptions: { isDateTime: false } },
    { id: 'fldSel', name: 'Status', type: 'select', typeOptions: { choices: { [SEL_A]: { id: SEL_A, name: 'A' }, [SEL_B]: { id: SEL_B, name: 'B' } } } },
    { id: 'fldMulti', name: 'Tags', type: 'multiSelect', typeOptions: { choices: { [SEL_T1]: { id: SEL_T1, name: 'T1' } } } },
    { id: 'fldLink', name: 'Related', type: 'foreignKey' },
    { id: 'fldAtt', name: 'Files', type: 'multipleAttachment' },
    { id: 'fldOwner', name: 'Owner', type: 'multiCollaborator' },
    { id: 'fldFormula', name: 'Total', type: 'formula' },
  ],
};

const SOURCE_FIELDS = {
  recSRC1: {
    fldName: 'dup me', fldNum: 3, fldDate: '2026-12-11T00:00:00.000Z', fldSel: SEL_B, fldMulti: [SEL_T1],
    fldLink: [{ foreignRowId: 'recF1', foreignRowDisplayName: 'First' }, { foreignRowId: 'recF2', foreignRowDisplayName: 'Second' }],
    fldAtt: [{ id: 'attX', url: 'https://x.test/a.png' }], fldOwner: [{ id: 'usrX' }], fldFormula: 'computed',
  },
  recSRC2: { fldName: 'second' },
};

const okRes = (body = {}) => ({ ok: true, status: 200, json: async () => ({ data: body }), text: async () => JSON.stringify({ data: body }) });

// readQueries answers the rows of `viewRows`; everything else is 200 unless `onPost` returns a response.
function fakeAuth({ viewRows = Object.keys(SOURCE_FIELDS), onPost } = {}) {
  const calls = [];
  return {
    calls,
    getSecretSocketId: () => 'socTEST',
    get(url) { calls.push({ method: 'GET', url }); return okRes(); },
    postForm(url, params) {
      calls.push({ method: 'POST', url, params });
      if (/\/readQueries$/.test(url)) {
        const partialRowById = {};
        for (const id of viewRows) partialRowById[id] = { cellValuesByColumnId: SOURCE_FIELDS[id] };
        return okRes({ querySlices: [{ rowIds: viewRows }], tableDataById: { tblT: { partialRowById } } });
      }
      return onPost?.(url, params) || okRes();
    },
  };
}
const payloadOf = (call) => JSON.parse(call.params.stringifiedObjectParams);
const creates = (auth) => auth.calls.filter((c) => /\/row\/rec[A-Za-z0-9]+\/create$/.test(c.url));
const linkAdds = (auth) => auth.calls.filter((c) => /\/updateArrayTypeCellByAddingItem$/.test(c.url));

function clientFor(auth) {
  const client = new AirtableClient(auth);
  client.resolveTable = async () => TABLE;
  return client;
}

describe('AirtableClient.duplicateRecords', () => {
  it('creates a new row with every writable cell and returns the new id per source record', async () => {
    const auth = fakeAuth();
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);

    assert.equal(creates(auth).length, 1);
    const p = payloadOf(creates(auth)[0]);
    assert.equal(p.tableId, 'tblT');
    assert.equal(p.activeViewId, 'viwT');
    assert.deepEqual(p.cellValuesByColumnId, {
      fldName: 'dup me', fldNum: 3, fldDate: '2026-12-11T00:00:00.000Z', fldSel: SEL_B, fldMulti: [SEL_T1],
    });
    // computed, attachment, collaborator and link cells are not in the create request
    for (const k of ['fldFormula', 'fldAtt', 'fldOwner', 'fldLink']) assert.ok(!(k in p.cellValuesByColumnId), k);

    assert.equal(result.duplicated.length, 1);
    assert.equal(result.duplicated[0].sourceRowId, 'recSRC1');
    assert.match(result.duplicated[0].newRowId, /^rec[A-Za-z0-9]+$/);
    assert.equal(result.duplicated[0].newRowId, creates(auth)[0].url.match(/\/row\/(rec[A-Za-z0-9]+)\/create/)[1]);
    assert.deepEqual(result.failed, []);
    assert.equal('linkWarnings' in result, false);
  });

  it('names the columns it left out (attachment, collaborator) and stays silent about computed ones', async () => {
    const result = await clientFor(fakeAuth()).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.deepEqual(result.skippedColumns.map((c) => c.id).sort(), ['fldAtt', 'fldOwner']);
    const att = result.skippedColumns.find((c) => c.id === 'fldAtt');
    assert.equal(att.name, 'Files');
    assert.match(att.reason, /attachment/i);
    assert.ok(!result.skippedColumns.some((c) => c.id === 'fldFormula'));
  });

  it('adds the linked-record cells with addLinkItems after the create', async () => {
    const auth = fakeAuth();
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    const newId = result.duplicated[0].newRowId;
    const adds = linkAdds(auth);
    assert.equal(adds.length, 2);
    assert.ok(adds.every((c) => c.url.includes(`/row/${newId}/`)));
    assert.deepEqual(adds.map((c) => payloadOf(c)), [
      { columnId: 'fldLink', item: { foreignRowId: 'recF1', foreignRowDisplayName: 'First' } },
      { columnId: 'fldLink', item: { foreignRowId: 'recF2', foreignRowDisplayName: 'Second' } },
    ]);
    // order: the create request comes before the first link request
    const iCreate = auth.calls.indexOf(creates(auth)[0]);
    assert.ok(iCreate < auth.calls.indexOf(adds[0]));
  });

  it('reports a source id that is not in the view as failed, naming the read limit', async () => {
    const auth = fakeAuth({ viewRows: ['recSRC2'] });
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1', 'recSRC2']);
    assert.equal(result.duplicated.length, 1);
    assert.equal(result.duplicated[0].sourceRowId, 'recSRC2');
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].sourceRowId, 'recSRC1');
    assert.match(result.failed[0].error, /not found in view viwT/);
    assert.match(result.failed[0].error, /first 1000 rows/);
    assert.equal(creates(auth).length, 1);
  });

  it('reports a failed create as failed and makes no link call for it', async () => {
    const auth = fakeAuth({
      onPost(url) {
        if (/\/row\/rec[A-Za-z0-9]+\/create$/.test(url)) return { ok: false, status: 422, json: async () => ({}), text: async () => 'nope' };
        return undefined;
      },
    });
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.deepEqual(result.duplicated, []);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].sourceRowId, 'recSRC1');
    assert.match(result.failed[0].error, /422/);
    assert.equal(linkAdds(auth).length, 0);
  });

  it('keeps a row as duplicated when its link call fails and reports a linkWarnings entry naming the field', async () => {
    const auth = fakeAuth({
      onPost(url) {
        if (/updateArrayTypeCellByAddingItem$/.test(url)) return { ok: false, status: 403, json: async () => ({}), text: async () => 'denied' };
        return undefined;
      },
    });
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.equal(result.duplicated.length, 1);
    assert.deepEqual(result.failed, []);
    assert.equal(result.linkWarnings.length, 1);
    assert.equal(result.linkWarnings[0].sourceRowId, 'recSRC1');
    assert.equal(result.linkWarnings[0].newRowId, result.duplicated[0].newRowId);
    assert.equal(result.linkWarnings[0].fieldId, 'fldLink');
    assert.equal(result.linkWarnings[0].fieldName, 'Related');
    assert.match(result.linkWarnings[0].error, /403/);
  });

  it('never sends pasteCells', async () => {
    const auth = fakeAuth();
    await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1', 'recSRC2']);
    assert.ok(!auth.calls.some((c) => /pasteCells/.test(c.url)));
  });

  it('rejects an empty sourceRowIds array', async () => {
    await assert.rejects(() => clientFor(fakeAuth()).duplicateRecords('appT', 'tblT', 'viwT', []), /non-empty/);
  });

  it('copies the same source row twice when it is listed twice', async () => {
    const auth = fakeAuth();
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC2', 'recSRC2']);
    assert.equal(result.duplicated.length, 2);
    assert.notEqual(result.duplicated[0].newRowId, result.duplicated[1].newRowId);
  });
});

describe('AirtableClient.duplicateRecords: uncertain results (fix round F1, A1 and A4)', () => {
  it('a create that got no answer is failed WITH the id that was sent, and says the row may exist', async () => {
    const auth = fakeAuth({
      onPost(url) {
        if (/\/row\/rec[A-Za-z0-9]+\/create$/.test(url)) throw new Error('HTTP request exceeded 15s; upstream may be unresponsive');
        return undefined;
      },
    });
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    const sentId = creates(auth)[0].url.match(/row\/(rec[A-Za-z0-9]+)\/create/)[1];
    assert.deepEqual(result.duplicated, []);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].sourceRowId, 'recSRC1');
    assert.equal(result.failed[0].possiblyCreatedRowId, sentId);
    assert.match(result.failed[0].error, /may or may not have been created/);
    assert.equal(linkAdds(auth).length, 0);
  });

  it('a create Airtable answered with a refusal has no possiblyCreatedRowId', async () => {
    const auth = fakeAuth({
      onPost(url) {
        if (/\/row\/rec[A-Za-z0-9]+\/create$/.test(url)) return { ok: false, status: 422, json: async () => ({}), text: async () => 'nope' };
        return undefined;
      },
    });
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.equal('possiblyCreatedRowId' in result.failed[0], false);
  });

  it('a link warning says how many links were added before the failure', async () => {
    let n = 0;
    const auth = fakeAuth({
      onPost(url) {
        if (/updateArrayTypeCellByAddingItem$/.test(url) && ++n === 2) return { ok: false, status: 500, json: async () => ({}), text: async () => 'boom' };
        return undefined;
      },
    });
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.equal(result.linkWarnings.length, 1);
    assert.equal(result.linkWarnings[0].linksAdded, 1);
    assert.equal(result.linkWarnings[0].linksWanted, 2);
    assert.match(result.linkWarnings[0].error, /1 of 2 links were added before the failure/);
  });

  it('a link warning with nothing added says so', async () => {
    const auth = fakeAuth({
      onPost(url) {
        if (/updateArrayTypeCellByAddingItem$/.test(url)) return { ok: false, status: 403, json: async () => ({}), text: async () => 'denied' };
        return undefined;
      },
    });
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.equal(result.linkWarnings[0].linksAdded, 0);
    assert.match(result.linkWarnings[0].error, /0 of 2 links were added before the failure/);
  });
});

describe('AirtableClient.duplicateRecords: a link request with no definite answer (follow-up to fix round F1, item 3)', () => {
  it('a link request that threw without a definite answer says the link may or may not have been added', async () => {
    let n = 0;
    const auth = fakeAuth({
      onPost(url) {
        if (/updateArrayTypeCellByAddingItem$/.test(url) && ++n === 2) throw new Error('HTTP request exceeded 15s; upstream may be unresponsive');
        return undefined;
      },
    });
    const result = await clientFor(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    const w = result.linkWarnings[0];
    assert.equal(w.linksAdded, 1);
    assert.equal(w.lastLinkMayHaveBeenAdded, true);
    assert.match(w.error, /^HTTP request exceeded 15s/);
    assert.match(w.error, /the next link may or may not have been added/);
  });

  it('a 502 answer is uncertain too; a 403 answer is a plain failure', async () => {
    const answer = (status) => ({ ok: false, status, json: async () => ({}), text: async () => 'x' });
    const a = fakeAuth({ onPost: (url) => (/updateArrayTypeCellByAddingItem$/.test(url) ? answer(502) : undefined) });
    const r1 = await clientFor(a).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.equal(r1.linkWarnings[0].lastLinkMayHaveBeenAdded, true);
    const b = fakeAuth({ onPost: (url) => (/updateArrayTypeCellByAddingItem$/.test(url) ? answer(403) : undefined) });
    const r2 = await clientFor(b).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.equal('lastLinkMayHaveBeenAdded' in r2.linkWarnings[0], false);
    assert.doesNotMatch(r2.linkWarnings[0].error, /may or may not/);
  });
});
