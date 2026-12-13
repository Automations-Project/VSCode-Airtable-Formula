// duplicate_records sends the request Airtable's web app sends for "Duplicate record" (recorded
// 2026-12-13): ONE row/<new id>/create per source record, carrying serverShouldFillInMissingColumnsFromRowWithId.
// Nothing here talks to Airtable; ids are made up.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AirtableClient } from '../src/client.js';

const okRes = (data = { skippedAttachments: [] }) => ({ ok: true, status: 200, json: async () => ({ msg: 'SUCCESS', data }), text: async () => JSON.stringify({ msg: 'SUCCESS', data }) });
const failRes = (status, text = 'nope') => ({ ok: false, status, json: async () => ({}), text: async () => text });

function fakeAuth({ onPost } = {}) {
  const calls = [];
  return {
    calls,
    getSecretSocketId: () => 'socTEST',
    get(url) { calls.push({ method: 'GET', url }); return okRes(); },
    postForm(url, params) {
      calls.push({ method: 'POST', url, params });
      return onPost?.(url, params, calls) || okRes();
    },
  };
}
const payloadOf = (call) => JSON.parse(call.params.stringifiedObjectParams);
const CREATE_RE = /\/row\/rec[A-Za-z0-9]+\/create$/;
const creates = (auth) => auth.calls.filter((c) => CREATE_RE.test(c.url));
const newIdOf = (call) => call.url.match(/\/row\/(rec[A-Za-z0-9]+)\/create/)[1];

describe('AirtableClient.duplicateRecords (the web app\'s own request)', () => {
  it('sends one row create per source record with serverShouldFillInMissingColumnsFromRowWithId, no cell and no afterOverallRowIndex', async () => {
    const auth = fakeAuth();
    const result = await new AirtableClient(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1', 'recSRC2']);

    assert.equal(creates(auth).length, 2);
    const bodies = creates(auth).map(payloadOf);
    assert.deepEqual(bodies[0], { tableId: 'tblT', cellValuesByColumnId: {}, activeViewId: 'viwT', serverShouldFillInMissingColumnsFromRowWithId: 'recSRC1' });
    assert.deepEqual(bodies[1], { tableId: 'tblT', cellValuesByColumnId: {}, activeViewId: 'viwT', serverShouldFillInMissingColumnsFromRowWithId: 'recSRC2' });
    for (const b of bodies) assert.equal('afterOverallRowIndex' in b, false);

    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.duplicated.map((d) => d.sourceRowId), ['recSRC1', 'recSRC2']);
    assert.equal(result.duplicated[0].newRowId, newIdOf(creates(auth)[0]));
    assert.equal(result.duplicated[1].newRowId, newIdOf(creates(auth)[1]));
    assert.notEqual(result.duplicated[0].newRowId, result.duplicated[1].newRowId);
  });

  it('makes no read, no schema request and no link request: the create is the only request', async () => {
    const auth = fakeAuth();
    await new AirtableClient(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.equal(auth.calls.length, 1);
    assert.ok(!auth.calls.some((c) => /readQueries|updateArrayTypeCellByAddingItem|pasteCells|application\//.test(c.url)));
  });

  it('reports a refused row as failed and still copies the others', async () => {
    const auth = fakeAuth({
      onPost(url, params) {
        if (CREATE_RE.test(url) && JSON.parse(params.stringifiedObjectParams).serverShouldFillInMissingColumnsFromRowWithId === 'recGONE') return failRes(422, 'Invalid data');
        return undefined;
      },
    });
    const result = await new AirtableClient(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1', 'recGONE', 'recSRC3']);
    assert.deepEqual(result.duplicated.map((d) => d.sourceRowId), ['recSRC1', 'recSRC3']);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].sourceRowId, 'recGONE');
    assert.match(result.failed[0].error, /422/);
    assert.equal('possiblyCreatedRowId' in result.failed[0], false);
    assert.equal(creates(auth).length, 3);
  });

  it('a request with no answer is failed WITH the id that was sent', async () => {
    const auth = fakeAuth({ onPost: (url) => { if (CREATE_RE.test(url)) throw new Error('HTTP request exceeded 15s; upstream may be unresponsive'); return undefined; } });
    const result = await new AirtableClient(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.deepEqual(result.duplicated, []);
    assert.equal(result.failed[0].sourceRowId, 'recSRC1');
    assert.equal(result.failed[0].possiblyCreatedRowId, newIdOf(creates(auth)[0]));
    assert.match(result.failed[0].error, /may or may not have been created/);
  });

  it('a 5xx answer carries possiblyCreatedRowId too', async () => {
    const auth = fakeAuth({ onPost: (url) => (CREATE_RE.test(url) ? failRes(502) : undefined) });
    const result = await new AirtableClient(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.equal(result.failed[0].possiblyCreatedRowId, newIdOf(creates(auth)[0]));
  });

  it('reports the attachments Airtable skipped, per row, and only for rows that have some', async () => {
    const auth = fakeAuth({
      onPost(url, params) {
        if (!CREATE_RE.test(url)) return undefined;
        return JSON.parse(params.stringifiedObjectParams).serverShouldFillInMissingColumnsFromRowWithId === 'recSRC2'
          ? okRes({ skippedAttachments: [{ columnId: 'fldAtt', reason: 'too big' }] })
          : okRes({ skippedAttachments: [] });
      },
    });
    const result = await new AirtableClient(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1', 'recSRC2']);
    assert.equal(result.duplicated.length, 2);
    assert.deepEqual(result.skippedAttachments, [
      { sourceRowId: 'recSRC2', newRowId: result.duplicated[1].newRowId, skipped: [{ columnId: 'fldAtt', reason: 'too big' }] },
    ]);
  });

  it('has no skippedAttachments key when no row skipped any, and none of the removed keys', async () => {
    const result = await new AirtableClient(fakeAuth()).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    for (const k of ['skippedAttachments', 'skippedColumns', 'linkWarnings', 'cellWarnings']) assert.equal(k in result, false, k);
  });

  it('caps the skipped attachments of one row at 20 and says how many were left out', async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ id: `att${i}` }));
    const auth = fakeAuth({ onPost: (url) => (CREATE_RE.test(url) ? okRes({ skippedAttachments: many }) : undefined) });
    const result = await new AirtableClient(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.equal(result.skippedAttachments[0].skipped.length, 20);
    assert.equal(result.skippedAttachments[0].skippedOmitted, 5);
  });

  it('an answer whose body cannot be read still counts the row as created', async () => {
    const auth = fakeAuth({ onPost: (url) => (CREATE_RE.test(url) ? { ok: true, status: 200, json: async () => { throw new Error('bad json'); }, text: async () => '' } : undefined) });
    const result = await new AirtableClient(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.equal(result.duplicated.length, 1);
    assert.equal('skippedAttachments' in result, false);
  });

  it('copies the same source row twice when it is listed twice', async () => {
    const result = await new AirtableClient(fakeAuth()).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC2', 'recSRC2']);
    assert.equal(result.duplicated.length, 2);
    assert.notEqual(result.duplicated[0].newRowId, result.duplicated[1].newRowId);
  });

  it('rejects an empty sourceRowIds array and a non-string entry before any request', async () => {
    const auth = fakeAuth();
    const client = new AirtableClient(auth);
    await assert.rejects(() => client.duplicateRecords('appT', 'tblT', 'viwT', []), /non-empty/);
    await assert.rejects(() => client.duplicateRecords('appT', 'tblT', 'viwT', ['recA', 42]), /record IDs/);
    assert.equal(auth.calls.length, 0);
  });

  it('never sends pasteCells', async () => {
    const auth = fakeAuth();
    await new AirtableClient(auth).duplicateRecords('appT', 'tblT', 'viwT', ['recSRC1']);
    assert.ok(!auth.calls.some((c) => /pasteCells/.test(c.url)));
  });
});

describe('AirtableClient.createRecords: the copy key', () => {
  it('a row without copyFromRowId sends exactly the old body and reads no answer body', async () => {
    let jsonRead = false;
    const auth = fakeAuth({ onPost: () => ({ ok: true, status: 200, json: async () => { jsonRead = true; return {}; }, text: async () => '' }) });
    const res = await new AirtableClient(auth).createRecords('appT', 'tblT', [{ cellValuesByColumnId: { fldName: 'x' }, sourceKey: 'k' }], { viewId: 'viwT' });
    assert.deepEqual(payloadOf(creates(auth)[0]), { tableId: 'tblT', cellValuesByColumnId: { fldName: 'x' }, activeViewId: 'viwT' });
    assert.equal(jsonRead, false);
    assert.equal(res.created.length, 1);
    assert.equal('skippedAttachments' in res.created[0], false);
  });

  it('a row with copyFromRowId adds exactly that one key when the caller asks for copies', async () => {
    const auth = fakeAuth();
    await new AirtableClient(auth).createRecords('appT', 'tblT', [{ cellValuesByColumnId: {}, copyFromRowId: 'recSRC1' }], { viewId: 'viwT', allowCopyFrom: true });
    assert.deepEqual(payloadOf(creates(auth)[0]), { tableId: 'tblT', cellValuesByColumnId: {}, activeViewId: 'viwT', serverShouldFillInMissingColumnsFromRowWithId: 'recSRC1' });
  });

  it('a create_records call (validate, no allowCopyFrom) whose row carries copyFromRowId sends no fill key and reads no answer body', async () => {
    let jsonRead = false;
    const auth = fakeAuth({ onPost: () => ({ ok: true, status: 200, json: async () => { jsonRead = true; return {}; }, text: async () => '' }) });
    auth.get = (url) => { auth.calls.push({ method: 'GET', url }); return okRes({ tableSchemas: [{ id: 'tblT', name: 'T', columns: [], views: [{ id: 'viwT', type: 'grid' }] }] }); };
    const res = await new AirtableClient(auth).createRecords('appT', 'tblT', [{ cellValuesByColumnId: {}, copyFromRowId: 'recSRC1' }], { viewId: 'viwT', validate: true });
    assert.equal('serverShouldFillInMissingColumnsFromRowWithId' in payloadOf(creates(auth)[0]), false);
    assert.equal(jsonRead, false);
    assert.equal(res.created.length, 1);
  });

  it('the create_records handler does not pass allowCopyFrom, and duplicateRecords does', () => {
    const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    const handler = src.slice(src.indexOf('async create_records('), src.indexOf('async update_records('));
    assert.doesNotMatch(handler, /allowCopyFrom/);
    const clientSrc = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
    assert.match(clientSrc.slice(clientSrc.indexOf('async duplicateRecords(')), /allowCopyFrom: true/);
  });
});
