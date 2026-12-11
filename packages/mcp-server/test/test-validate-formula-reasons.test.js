// validate_formula (benchmark 2026-12-11): when Airtable says a formula is invalid it gives no
// reason, so the reply adds what is known locally: linter diagnostics, unknown {Field} refs and
// the server's own small `details`. Nothing here talks to Airtable.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AirtableClient } from '../src/client.js';
import { findUnknownFieldRefs, validateFormulaWithReasons } from '../src/formula-validate.js';

const APP = 'appTESTTESTTEST1';
const TBL = 'tblTESTTESTTEST1';
const TABLE = {
  id: TBL, name: 'T',
  columns: [
    { id: 'fldAAAAAAAAAAAAAA', name: 'Name', type: 'text' },
    { id: 'fldBBBBBBBBBBBBBB', name: 'Due date', type: 'date' },
  ],
};

function fakeAuth(post) {
  const calls = [];
  return {
    calls,
    getSecretSocketId: () => 'socTEST',
    get(url) { calls.push({ method: 'GET', url }); return { ok: true, status: 200, json: async () => ({ data: { tableSchemas: [TABLE] } }), text: async () => '{}' }; },
    postForm(url, params) { calls.push({ method: 'POST', url }); return post(); },
  };
}
const body = (status, obj) => ({ ok: status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) });
const invalid = (error = { type: 'FAILED_STATE_CHECK' }) => () => body(422, { error });

describe('findUnknownFieldRefs', () => {
  const names = (t) => findUnknownFieldRefs(t, TABLE);
  it('lists refs that match no field name or id, once each', () => {
    assert.deepEqual(names('{Name} & {Nope} & {Nope} & {Missing 2}'), ['Nope', 'Missing 2']);
  });
  it('accepts a field id and the stored column_value_ form', () => {
    assert.deepEqual(names('{fldAAAAAAAAAAAAAA} & {column_value_fldBBBBBBBBBBBBBB}'), []);
    assert.deepEqual(names('{fldZZZZZZZZZZZZZZ}'), ['fldZZZZZZZZZZZZZZ']);
  });
  it('ignores braces inside string literals', () => {
    assert.deepEqual(names('"{not a field}" & \'{nor this}\' & {Name}'), []);
  });
  it('is exact about names but tolerates surrounding spaces', () => {
    assert.deepEqual(names('{ Name }'), []);
    assert.deepEqual(names('{name}'), ['name']);
  });
  it('lists at most 20', () => {
    const many = Array.from({ length: 30 }, (_, i) => `{X${i}}`).join('+');
    assert.equal(names(many).length, 20);
  });
});

describe('validateFormulaWithReasons', () => {
  it('keeps valid, error and message and adds unknownFields and diagnostics for an invalid formula', async () => {
    const auth = fakeAuth(invalid());
    const client = new AirtableClient(auth);
    const r = await validateFormulaWithReasons(client, APP, TBL, 'IF({Nope}, 1');
    assert.equal(r.valid, false);
    assert.equal(r.error, 'FAILED_STATE_CHECK');
    assert.equal(r.message, 'Formula validation failed');
    assert.deepEqual(r.unknownFields, ['Nope']);
    assert.equal(r.diagnostics.length, 1);
    assert.equal(r.diagnostics[0].severity, 'error');
    assert.match(r.diagnostics[0].message, /closing parenthesis/i);
  });

  it('adds nothing for a valid formula and makes no schema request', async () => {
    const auth = fakeAuth(() => body(200, { msg: 'SUCCESS', data: { pass: true, resultType: 'text' } }));
    const client = new AirtableClient(auth);
    const r = await validateFormulaWithReasons(client, APP, TBL, '{Whatever}');
    assert.deepEqual(r, { valid: true, resultType: 'text' });
    assert.equal(auth.calls.filter((c) => c.method === 'GET').length, 0);
  });

  it('omits both keys when there is nothing to add, and survives a failed schema lookup', async () => {
    const auth = fakeAuth(invalid());
    const client = new AirtableClient(auth);
    client.resolveTable = async () => { throw new Error('boom'); };
    const r = await validateFormulaWithReasons(client, APP, TBL, '1 +');
    assert.equal('unknownFields' in r, false);
    assert.equal(r.valid, false);
    const clean = await validateFormulaWithReasons(new AirtableClient(fakeAuth(invalid())), APP, TBL, '{Name}');
    assert.equal('unknownFields' in clean, false);
    assert.equal('diagnostics' in clean, false);
  });

  it('passes the server details through when they are small, drops them when they are 2 KB or more', async () => {
    const small = await validateFormulaWithReasons(new AirtableClient(fakeAuth(invalid({ type: 'FAILED_STATE_CHECK', details: { why: 'x' } }))), APP, TBL, '{Name}');
    assert.deepEqual(small.details, { why: 'x' });
    const big = await validateFormulaWithReasons(new AirtableClient(fakeAuth(invalid({ type: 'FAILED_STATE_CHECK', details: { why: 'x'.repeat(3000) } }))), APP, TBL, '{Name}');
    assert.equal('details' in big, false);
  });

  it('also explains a 200 answer with pass false', async () => {
    const auth = fakeAuth(() => body(200, { msg: 'SUCCESS', data: { pass: false } }));
    const r = await validateFormulaWithReasons(new AirtableClient(auth), APP, TBL, '{Nope}');
    assert.equal(r.valid, false);
    assert.deepEqual(r.unknownFields, ['Nope']);
  });
});
