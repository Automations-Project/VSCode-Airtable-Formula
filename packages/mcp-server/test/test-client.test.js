import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AirtableClient } from '../src/client.js';

// Minimal mock auth that records calls and returns configurable responses
function createMockAuth(responses = {}) {
  const calls = [];
  const defaultResponse = {
    ok: true,
    status: 200,
    json: async () => ({}),
    text: async () => '{}',
  };

  return {
    calls,
    getSecretSocketId: () => 'socTEST123',
    get(url, appId) {
      calls.push({ method: 'GET', url, appId });
      return responses.get?.(url) || { ...defaultResponse };
    },
    postForm(url, params, appId) {
      calls.push({ method: 'POST', url, params, appId, type: 'form' });
      return responses.postForm?.(url, params) || { ...defaultResponse };
    },
    postJSON(url, body, appId) {
      calls.push({ method: 'POST', url, body, appId, type: 'json' });
      return responses.postJSON?.(url, body) || { ...defaultResponse };
    },
  };
}

// Sample schema data matching Airtable's response shape
const MOCK_SCHEMA = {
  data: {
    tableSchemas: [
      {
        id: 'tblAAA',
        name: 'Tasks',
        columns: [
          { id: 'fld111', name: 'Name', type: 'text', typeOptions: {} },
          { id: 'fld222', name: 'Status', type: 'singleSelect', typeOptions: {} },
          { id: 'fld333', name: 'Formula', type: 'formula', typeOptions: { formulaText: '1+1' } },
        ],
        views: [
          { id: 'viw001', name: 'Grid view', type: 'grid' },
        ],
      },
      {
        id: 'tblBBB',
        name: 'Projects',
        columns: [
          { id: 'fld444', name: 'Project Name', type: 'text', typeOptions: {} },
        ],
        views: [],
      },
    ],
  },
};

describe('AirtableClient', () => {
  let mockAuth;
  let client;

  beforeEach(() => {
    mockAuth = createMockAuth({
      get: (url) => {
        if (url.includes('/read') || url.includes('getApplicationScaffoldingData')) {
          return {
            ok: true,
            status: 200,
            json: async () => MOCK_SCHEMA,
            text: async () => JSON.stringify(MOCK_SCHEMA),
          };
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
      },
    });
    client = new AirtableClient(mockAuth);
  });

  describe('resolveTable', () => {
    it('resolves table by ID', async () => {
      const table = await client.resolveTable('appXXX', 'tblAAA');
      assert.equal(table.id, 'tblAAA');
      assert.equal(table.name, 'Tasks');
    });

    it('resolves table by name', async () => {
      const table = await client.resolveTable('appXXX', 'Projects');
      assert.equal(table.id, 'tblBBB');
    });

    it('throws for unknown table', async () => {
      await assert.rejects(
        () => client.resolveTable('appXXX', 'Nonexistent'),
        { message: /Table "Nonexistent" not found/ },
      );
    });

    it('includes available tables in error message', async () => {
      await assert.rejects(
        () => client.resolveTable('appXXX', 'nope'),
        { message: /Tasks.*Projects/ },
      );
    });
  });

  describe('resolveField', () => {
    it('resolves field by ID and returns table context', async () => {
      const { field, table } = await client.resolveField('appXXX', 'fld222');
      assert.equal(field.id, 'fld222');
      assert.equal(field.name, 'Status');
      assert.equal(table.id, 'tblAAA');
    });

    it('finds field across tables', async () => {
      const { field, table } = await client.resolveField('appXXX', 'fld444');
      assert.equal(field.name, 'Project Name');
      assert.equal(table.id, 'tblBBB');
    });

    it('throws for unknown field', async () => {
      await assert.rejects(
        () => client.resolveField('appXXX', 'fldNOPE'),
        { message: /Field "fldNOPE" not found/ },
      );
    });
  });

  describe('deleteField safety guard', () => {
    it('refuses if expectedName does not match actual name', async () => {
      mockAuth.postForm = () => ({ ok: true, status: 200, json: async () => ({}) });

      await assert.rejects(
        () => client.deleteField('appXXX', 'fld222', 'WrongName'),
        { message: /Safety check failed.*"Status".*"WrongName"/ },
      );

      // Verify no POST was made (safety check prevented it)
      const postCalls = mockAuth.calls.filter(c => c.method === 'POST');
      assert.equal(postCalls.length, 0);
    });

    it('proceeds when expectedName matches and no deps', async () => {
      mockAuth.postForm = () => ({
        ok: true,
        status: 200,
        json: async () => ({ msg: 'SUCCESS', data: { actionId: 'actXXX' } }),
        text: async () => '{"msg":"SUCCESS"}',
      });

      const result = await client.deleteField('appXXX', 'fld222', 'Status');
      assert.equal(result.deleted, true);
      assert.equal(result.name, 'Status');
    });

    it('returns dependency info when deps found and force=false', async () => {
      let callCount = 0;
      mockAuth.postForm = () => {
        callCount++;
        // First call (checkSchemaDependencies) returns 422
        return {
          ok: false,
          status: 422,
          json: async () => ({
            error: {
              type: 'SCHEMA_DEPENDENCIES_VALIDATION_FAILED',
              details: { applicationDependencyGraphEdgesBySourceObjectId: { fld222: [] } },
            },
          }),
          text: async () => 'dependency error',
        };
      };

      const result = await client.deleteField('appXXX', 'fld222', 'Status');
      assert.equal(result.deleted, false);
      assert.equal(result.dependentCount, 0);
      assert.equal(callCount, 1); // Only the check call, no force
    });

    it('force-deletes when deps found and force=true', async () => {
      let callCount = 0;
      mockAuth.postForm = () => {
        callCount++;
        if (callCount === 1) {
          // First call returns dependency error
          return {
            ok: false,
            status: 422,
            json: async () => ({
              error: {
                type: 'SCHEMA_DEPENDENCIES_VALIDATION_FAILED',
                details: {},
              },
            }),
            text: async () => 'deps',
          };
        }
        // Second call succeeds
        return {
          ok: true,
          status: 200,
          json: async () => ({ msg: 'SUCCESS', data: { actionId: 'actXXX' } }),
          text: async () => '{"msg":"SUCCESS"}',
        };
      };

      const result = await client.deleteField('appXXX', 'fld222', 'Status', { force: true });
      assert.equal(result.deleted, true);
      assert.equal(result.forced, true);
      assert.equal(callCount, 2);
    });
  });

  describe('correct endpoints (verified against captured traffic)', () => {
    // Helper: override postForm while still tracking calls
    function trackingPostForm(fn) {
      mockAuth.postForm = (url, params, appId) => {
        mockAuth.calls.push({ method: 'POST', url, params, appId, type: 'form' });
        return fn(url, params, appId);
      };
    }

    it('renameField uses /updateName not /rename', async () => {
      trackingPostForm(() => ({
        ok: true, status: 200, json: async () => ({ msg: 'SUCCESS' }), text: async () => '{}',
      }));

      await client.renameField('appXXX', 'fld111', 'New Name');
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.ok(postCall.url.includes('/updateName'), `Expected /updateName, got ${postCall.url}`);
      assert.ok(!postCall.url.includes('/rename'), 'Should not use /rename');
    });

    it('deleteField uses /destroy not /delete', async () => {
      trackingPostForm(() => ({
        ok: true, status: 200,
        json: async () => ({ msg: 'SUCCESS' }),
        text: async () => '{}',
      }));

      await client.deleteField('appXXX', 'fld222', 'Status');
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.ok(postCall.url.includes('/destroy'), `Expected /destroy, got ${postCall.url}`);
      assert.ok(!postCall.url.includes('/delete'), 'Should not use /delete');
    });

    it('updateFieldConfig sends flat payload (not wrapped in config)', async () => {
      trackingPostForm(() => ({
        ok: true, status: 200, json: async () => ({ msg: 'SUCCESS' }), text: async () => '{}',
      }));

      await client.updateFieldConfig('appXXX', 'fld333', {
        type: 'formula',
        typeOptions: { formulaText: '2+2' },
      });

      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.type, 'formula');
      assert.deepEqual(decoded.typeOptions, { formulaText: '2+2' });
      assert.equal(decoded.config, undefined, 'Should NOT have config wrapper');
    });

    it('createField wraps in config (create is different from update)', async () => {
      trackingPostForm(() => ({
        ok: true, status: 200, json: async () => ({}), text: async () => '{}',
      }));

      await client.createField('appXXX', 'tblAAA', {
        name: 'Test',
        type: 'formula',
        typeOptions: { formulaText: '1+1' },
      });

      const postCall = mockAuth.calls.find(c => c.method === 'POST' && c.url.includes('/create'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.ok(decoded.config, 'Create should have config wrapper');
      assert.equal(decoded.config.type, 'formula');
    });

    it('includes secretSocketId in mutation params', async () => {
      trackingPostForm(() => ({
        ok: true, status: 200, json: async () => ({}), text: async () => '{}',
      }));

      await client.renameField('appXXX', 'fld111', 'NewName');
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.equal(postCall.params.secretSocketId, 'socTEST123');
    });
  });

  describe('caching', () => {
    it('caches getApplicationData on second call', async () => {
      await client.getApplicationData('appXXX');
      await client.getApplicationData('appXXX');
      const getCalls = mockAuth.calls.filter(c => c.method === 'GET');
      assert.equal(getCalls.length, 1);
    });

    it('invalidates cache after createField', async () => {
      mockAuth.postForm = () => ({
        ok: true, status: 200, json: async () => ({}), text: async () => '{}',
      });

      await client.getApplicationData('appXXX');
      await client.createField('appXXX', 'tblAAA', { name: 'New', type: 'text' });
      await client.getApplicationData('appXXX');
      const getCalls = mockAuth.calls.filter(c => c.method === 'GET');
      assert.equal(getCalls.length, 2);
    });

    it('invalidates cache after renameField', async () => {
      mockAuth.postForm = () => ({
        ok: true, status: 200, json: async () => ({}), text: async () => '{}',
      });

      await client.getApplicationData('appXXX');
      await client.renameField('appXXX', 'fld111', 'New Name');
      await client.getApplicationData('appXXX');
      const getCalls = mockAuth.calls.filter(c => c.method === 'GET');
      assert.equal(getCalls.length, 2);
    });
  });

  describe('getScaffoldingData', () => {
    it('uses correct URL with appId (no hardcoded ID)', async () => {
      await client.getScaffoldingData('appMYAPP');
      const call = mockAuth.calls.find(c => c.url.includes('Scaffolding'));
      assert.ok(call.url.includes('appMYAPP'));
      assert.ok(!call.url.includes('appGPLAKpvUTgTRsx'), 'should not contain hardcoded appId');
    });
  });

  // Regression tests for issue #9 — list_tables returned [] when the scaffolding
  // endpoint returned tableById + visibleTableOrder (empty arrays are truthy and
  // previously short-circuited the fallback chain before reaching tableById).
  describe('parseScaffoldingTables (issue #9 regression)', () => {
    it('returns tables from tableById when tables:[] is present (empty-array truthy bug)', () => {
      const result = client.parseScaffoldingTables({
        tables: [],  // empty array — truthy, was short-circuiting the fallback chain
        tableById: {
          tblAAA: { id: 'tblAAA', name: 'Tasks' },
          tblBBB: { id: 'tblBBB', name: 'Projects' },
        },
        visibleTableOrder: ['tblAAA', 'tblBBB'],
      });
      assert.equal(result.length, 2);
      assert.deepEqual(result.map(t => t.id), ['tblAAA', 'tblBBB']);
    });

    it('respects visibleTableOrder for correct sort', () => {
      const result = client.parseScaffoldingTables({
        tableById: {
          tblAAA: { id: 'tblAAA', name: 'Tasks' },
          tblBBB: { id: 'tblBBB', name: 'Projects' },
        },
        visibleTableOrder: ['tblBBB', 'tblAAA'],
      });
      assert.equal(result[0].name, 'Projects');
      assert.equal(result[1].name, 'Tasks');
    });

    it('prefers non-empty tableSchemas over tableById', () => {
      const result = client.parseScaffoldingTables({
        tableSchemas: [{ id: 'tblXXX', name: 'Schema Table' }],
        tableById: { tblYYY: { id: 'tblYYY', name: 'Dict Table' } },
      });
      assert.equal(result.length, 1);
      assert.equal(result[0].id, 'tblXXX');
    });

    it('skips empty tableSchemas and uses tableById', () => {
      const result = client.parseScaffoldingTables({
        tableSchemas: [],
        tableById: { tblAAA: { id: 'tblAAA', name: 'Tasks' } },
      });
      assert.equal(result.length, 1);
      assert.equal(result[0].name, 'Tasks');
    });

    it('returns [] for empty data', () => {
      assert.deepEqual(client.parseScaffoldingTables({}), []);
      assert.deepEqual(client.parseScaffoldingTables(null), []);
    });
  });

  describe('validateFormula', () => {
    it('returns valid result for good formula', async () => {
      mockAuth.postForm = () => ({
        ok: true,
        status: 200,
        json: async () => ({ msg: 'SUCCESS', data: { pass: true, resultType: 'text' } }),
        text: async () => '{}',
      });

      const result = await client.validateFormula('appXXX', 'tblAAA', "'hello'");
      assert.equal(result.valid, true);
      assert.equal(result.resultType, 'text');
    });

    it('returns invalid result for bad formula', async () => {
      mockAuth.postForm = () => ({
        ok: false,
        status: 422,
        json: async () => ({ error: { type: 'FAILED_STATE_CHECK' } }),
        text: async () => '{}',
      });

      const result = await client.validateFormula('appXXX', 'tblAAA', '');
      assert.equal(result.valid, false);
      assert.equal(result.error, 'FAILED_STATE_CHECK');
    });
  });

  describe('view operations (verified against captured traffic)', () => {
    function trackingPostForm(fn) {
      mockAuth.postForm = (url, params, appId) => {
        mockAuth.calls.push({ method: 'POST', url, params, appId, type: 'form' });
        return fn(url, params, appId);
      };
    }

    const successRes = () => ({
      ok: true, status: 200,
      json: async () => ({ msg: 'SUCCESS', data: null }),
      text: async () => '{}',
    });

    it('renameView uses /updateName with origin field', async () => {
      trackingPostForm(successRes);

      await client.renameView('appXXX', 'viw001', 'New View Name');
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.ok(postCall.url.includes('/updateName'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.name, 'New View Name');
      assert.equal(decoded.origin, 'viewName');
    });

    it('deleteView uses /destroy with empty payload', async () => {
      trackingPostForm(successRes);

      await client.deleteView('appXXX', 'viw001');
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.ok(postCall.url.includes('/destroy'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.deepEqual(decoded, {});
    });

    it('duplicateView uses copyMode "duplicate"', async () => {
      trackingPostForm(successRes);

      await client.duplicateView('appXXX', 'tblAAA', 'viw001', 'Copy of Grid');
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.ok(postCall.url.includes('/create'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.copyMode, 'duplicate');
      assert.equal(decoded.copyFromViewId, 'viw001');
      assert.equal(decoded.name, 'Copy of Grid');
    });

    it('updateViewDescription sends description payload', async () => {
      trackingPostForm(successRes);

      await client.updateViewDescription('appXXX', 'viw001', 'My description');
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.ok(postCall.url.includes('/updateDescription'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.description, 'My description');
    });

    it('reorderViewFields uses updateMultipleViewConfigs with field index map', async () => {
      trackingPostForm(successRes);

      const order = { fld111: 0, fld222: 1, fld333: 2 };
      await client.reorderViewFields('appXXX', 'viw001', order);
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.ok(postCall.url.includes('/updateMultipleViewConfigs'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.deepEqual(decoded.targetOverallColumnIndicesById, order);
    });

    it('createView uses copyMode "new" when copyFromViewId provided', async () => {
      trackingPostForm(successRes);

      await client.createView('appXXX', 'tblAAA', {
        name: 'Calendar',
        type: 'calendar',
        copyFromViewId: 'viw001',
      });
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.copyMode, 'new');
      assert.equal(decoded.type, 'calendar');
    });

    it('createView auto-resolves copyFromViewId when not provided', async () => {
      trackingPostForm(successRes);

      await client.createView('appXXX', 'tblAAA', { name: 'Fresh Grid' });
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      // Auto-resolved from first view in mock schema (viw001)
      assert.equal(decoded.copyFromViewId, 'viw001');
      assert.equal(decoded.copyMode, 'new');
    });
  });

  describe('field type normalization (verified against 2026-04-17 capture)', () => {
    function trackingPostForm(fn) {
      mockAuth.postForm = (url, params, appId) => {
        mockAuth.calls.push({ method: 'POST', url, params, appId, type: 'form' });
        return fn(url, params, appId);
      };
    }
    const successRes = () => ({
      ok: true, status: 200, json: async () => ({}), text: async () => '{}',
    });

    it('createField maps fieldType "url" to type "text" + validatorName "url"', async () => {
      trackingPostForm(successRes);

      await client.createField('appXXX', 'tblAAA', { name: 'Homepage', type: 'url' });

      const postCall = mockAuth.calls.find(c => c.url.includes('/create'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.config.type, 'text');
      assert.equal(decoded.config.typeOptions.validatorName, 'url');
    });

    it('createField maps "email" and "phoneNumber" to text + validatorName', async () => {
      trackingPostForm(successRes);
      await client.createField('appXXX', 'tblAAA', { name: 'Email', type: 'email' });
      await client.createField('appXXX', 'tblAAA', { name: 'Phone', type: 'phone' });

      const creates = mockAuth.calls.filter(c => c.url.includes('/create'));
      const emailPayload = JSON.parse(creates[0].params.stringifiedObjectParams);
      const phonePayload = JSON.parse(creates[1].params.stringifiedObjectParams);
      assert.equal(emailPayload.config.typeOptions.validatorName, 'email');
      assert.equal(phonePayload.config.typeOptions.validatorName, 'phoneNumber');
    });

    it('createField maps "dateTime" to type "date" with isDateTime:true and flat-string formats', async () => {
      trackingPostForm(successRes);
      await client.createField('appXXX', 'tblAAA', {
        name: 'Timestamp',
        type: 'dateTime',
        typeOptions: { dateFormat: 'iso', timeFormat: '24hour', timeZone: 'UTC' },
      });

      const postCall = mockAuth.calls.find(c => c.url.includes('/create'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.config.type, 'date');
      assert.equal(decoded.config.typeOptions.isDateTime, true);
      // Airtable accepts only its own spellings: "iso" is a 422, "ISO" works
      assert.equal(decoded.config.typeOptions.dateFormat, 'ISO');
      assert.equal(decoded.config.typeOptions.timeFormat, '24hour');
      assert.equal(decoded.config.typeOptions.timeZone, 'UTC');
    });

    it('createField flattens { name: "iso" } format objects to plain strings', async () => {
      trackingPostForm(successRes);
      await client.createField('appXXX', 'tblAAA', {
        name: 'Timestamp',
        type: 'dateTime',
        typeOptions: { dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } },
      });

      const postCall = mockAuth.calls.find(c => c.url.includes('/create'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.config.typeOptions.dateFormat, 'ISO');
      assert.equal(decoded.config.typeOptions.timeFormat, '24hour');
    });

    // BUG 7a: dateFormat is matched case-insensitively and sent in Airtable's spelling, by both tools.
    const DATE_SPELLINGS = [['local', 'Local'], ['FRIENDLY', 'Friendly'], ['iso', 'ISO'], ['Us', 'US'], ['european', 'European']];
    const createdOptions = () => JSON.parse(mockAuth.calls.find(c => c.url.includes('/create')).params.stringifiedObjectParams).config.typeOptions;
    const updatedOptions = () => JSON.parse(mockAuth.calls.find(c => c.url.includes('/updateConfig')).params.stringifiedObjectParams).typeOptions;

    for (const [typed, stored] of DATE_SPELLINGS) {
      it(`dateFormat "${typed}" is sent as "${stored}" by create_field (date and dateTime) and update_field_config`, async () => {
        trackingPostForm(successRes);
        await client.createField('appXXX', 'tblAAA', { name: 'D', type: 'date', typeOptions: { dateFormat: typed } });
        assert.equal(createdOptions().dateFormat, stored);
        assert.equal(createdOptions().timeFormat, undefined, 'a plain date gets no time options it was not given');

        mockAuth.calls.length = 0;
        await client.createField('appXXX', 'tblAAA', { name: 'DT', type: 'dateTime', typeOptions: { dateFormat: typed } });
        assert.equal(createdOptions().dateFormat, stored);

        mockAuth.calls.length = 0;
        await client.createField('appXXX', 'tblAAA', { name: 'D2', type: 'date', typeOptions: { isDateTime: true, dateFormat: typed } });
        assert.equal(createdOptions().dateFormat, stored);

        mockAuth.calls.length = 0;
        await client.updateFieldConfig('appXXX', 'fld333', { type: 'date', typeOptions: { dateFormat: typed } });
        assert.equal(updatedOptions().dateFormat, stored);

        mockAuth.calls.length = 0;
        await client.updateFieldConfig('appXXX', 'fld333', { type: 'dateTime', typeOptions: { dateFormat: { name: typed } } });
        assert.equal(updatedOptions().dateFormat, stored);
      });
    }

    it('a dateFormat that is none of the five is sent as typed; timeFormat and timeZone are untouched', async () => {
      trackingPostForm(successRes);
      await client.createField('appXXX', 'tblAAA', {
        name: 'D', type: 'dateTime', typeOptions: { dateFormat: 'Weird', timeFormat: '12hour', timeZone: 'client' },
      });
      const o = createdOptions();
      assert.equal(o.dateFormat, 'Weird');
      assert.equal(o.timeFormat, '12hour');
      assert.equal(o.timeZone, 'client');
    });

    // BUG 7b: rating with no options was a 422; the working call is { max: 5, icon: 'star', color: 'yellow' }.
    it('createField rating with no typeOptions sends the working defaults', async () => {
      trackingPostForm(successRes);
      await client.createField('appXXX', 'tblAAA', { name: 'R', type: 'rating' });
      assert.deepEqual(createdOptions(), { max: 5, icon: 'star', color: 'yellow' });
      mockAuth.calls.length = 0;
      await client.createField('appXXX', 'tblAAA', { name: 'R', type: 'rating', typeOptions: {} });
      assert.deepEqual(createdOptions(), { max: 5, icon: 'star', color: 'yellow' });
    });

    it('createField rating: the keys the caller gave win over the defaults', async () => {
      trackingPostForm(successRes);
      await client.createField('appXXX', 'tblAAA', { name: 'R', type: 'rating', typeOptions: { max: 10, color: 'red' } });
      assert.deepEqual(createdOptions(), { max: 10, icon: 'star', color: 'red' });
    });

    it('updateFieldConfig does not invent rating options the caller did not send', async () => {
      trackingPostForm(successRes);
      await client.updateFieldConfig('appXXX', 'fld333', { type: 'rating', typeOptions: { max: 7 } });
      assert.deepEqual(updatedOptions(), { max: 7 });
    });

    // Cosmetic: the reply echoed the alias the caller passed.
    it('createField returns the internal stored type as storedType, only when it differs from the requested type', async () => {
      trackingPostForm(successRes);
      const dt = await client.createField('appXXX', 'tblAAA', { name: 'T', type: 'dateTime' });
      assert.equal(dt.storedType, 'date');
      const url = await client.createField('appXXX', 'tblAAA', { name: 'U', type: 'url' });
      assert.equal(url.storedType, 'text');
      const email = await client.createField('appXXX', 'tblAAA', { name: 'E', type: 'email' });
      assert.equal(email.storedType, 'text');
      const single = await client.createField('appXXX', 'tblAAA', { name: 'S', type: 'singleSelect', typeOptions: { choices: [{ name: 'a' }] } });
      assert.equal(single.storedType, 'select');
      const plain = await client.createField('appXXX', 'tblAAA', { name: 'N', type: 'number', typeOptions: { format: 'integer' } });
      assert.equal('storedType' in plain, false);
      for (const r of [dt, url, email, single, plain]) {
        assert.equal('fieldType' in r, false);
        assert.equal('requestedFieldType' in r, false);
      }
      assert.match(plain.columnId, /^fld/);
    });

    it('the create_field reply keeps `type` (what the caller asked for) and adds storedType, never fieldType', () => {
      const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
      const start = src.indexOf('  async create_field(');
      const handler = src.slice(start, src.indexOf('  async create_formula_field(', start));
      assert.match(handler, /created: true,\n\s+fieldId: result\.columnId,\n\s+name,\n\s+type: fieldType,/);
      assert.match(handler, /result\.storedType \? \{ storedType: result\.storedType \}/);
      assert.doesNotMatch(handler, /fieldType: result|requestedFieldType/);
    });

    it('updateFieldConfig also normalizes dateTime', async () => {
      trackingPostForm(successRes);
      await client.updateFieldConfig('appXXX', 'fld333', {
        type: 'dateTime',
        typeOptions: {},
      });

      const postCall = mockAuth.calls.find(c => c.url.includes('/updateConfig'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.type, 'date');
      assert.equal(decoded.typeOptions.isDateTime, true);
    });

    it('createField passes through canonical types without mangling', async () => {
      trackingPostForm(successRes);
      await client.createField('appXXX', 'tblAAA', { name: 'Count', type: 'number', typeOptions: { format: 'integer' } });

      const postCall = mockAuth.calls.find(c => c.url.includes('/create'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.config.type, 'number');
      assert.deepEqual(decoded.config.typeOptions, { format: 'integer' });
    });
  });

  describe('filter operator normalization (verified against 2026-04-17 capture)', () => {
    function trackingPostForm(fn) {
      mockAuth.postForm = (url, params, appId) => {
        mockAuth.calls.push({ method: 'POST', url, params, appId, type: 'form' });
        return fn(url, params, appId);
      };
    }
    const successRes = () => ({
      ok: true, status: 200, json: async () => ({ msg: 'SUCCESS', data: null }), text: async () => '{}',
    });

    it('translates "is" → "=" for leaf filters', async () => {
      trackingPostForm(successRes);

      await client.updateViewFilters('appXXX', 'viw001', {
        filterSet: [{ columnId: 'fld111', operator: 'is', value: 'Prime' }],
        conjunction: 'and',
      });

      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.filters.filterSet[0].operator, '=');
      assert.equal(decoded.filters.filterSet[0].value, 'Prime');
    });

    it('translates "isNot" → "!="', async () => {
      trackingPostForm(successRes);

      await client.updateViewFilters('appXXX', 'viw001', {
        filterSet: [{ columnId: 'fld111', operator: 'isNot', value: 'x' }],
        conjunction: 'and',
      });
      const decoded = JSON.parse(mockAuth.calls.find(c => c.method === 'POST').params.stringifiedObjectParams);
      assert.equal(decoded.filters.filterSet[0].operator, '!=');
    });

    it('collapses "isAnyOf" with single-element array to "=" + scalar value', async () => {
      trackingPostForm(successRes);

      await client.updateViewFilters('appXXX', 'viw001', {
        filterSet: [{ columnId: 'fld222', operator: 'isAnyOf', value: ['selABC'] }],
        conjunction: 'and',
      });
      const decoded = JSON.parse(mockAuth.calls.find(c => c.method === 'POST').params.stringifiedObjectParams);
      assert.equal(decoded.filters.filterSet[0].operator, '=');
      assert.equal(decoded.filters.filterSet[0].value, 'selABC');
    });

    it('leaves "isAnyOf" with multi-value array alone', async () => {
      trackingPostForm(successRes);

      await client.updateViewFilters('appXXX', 'viw001', {
        filterSet: [{ columnId: 'fld222', operator: 'isAnyOf', value: ['selA', 'selB'] }],
        conjunction: 'and',
      });
      const decoded = JSON.parse(mockAuth.calls.find(c => c.method === 'POST').params.stringifiedObjectParams);
      assert.equal(decoded.filters.filterSet[0].operator, 'isAnyOf');
      assert.deepEqual(decoded.filters.filterSet[0].value, ['selA', 'selB']);
    });

    it('auto-injects flt-prefixed id on filters missing one', async () => {
      trackingPostForm(successRes);

      await client.updateViewFilters('appXXX', 'viw001', {
        filterSet: [{ columnId: 'fld111', operator: 'contains', value: 'hi' }],
        conjunction: 'and',
      });
      const decoded = JSON.parse(mockAuth.calls.find(c => c.method === 'POST').params.stringifiedObjectParams);
      const injected = decoded.filters.filterSet[0].id;
      assert.match(injected, /^flt[A-Za-z0-9]{14}$/);
    });

    it('passes filters:null through to clear all filters', async () => {
      trackingPostForm(successRes);

      await client.updateViewFilters('appXXX', 'viw001', null);
      const decoded = JSON.parse(mockAuth.calls.find(c => c.method === 'POST').params.stringifiedObjectParams);
      assert.equal(decoded.filters, null);
    });

    it('normalizes operators inside nested groups', async () => {
      trackingPostForm(successRes);

      await client.updateViewFilters('appXXX', 'viw001', {
        filterSet: [{
          type: 'nested',
          conjunction: 'or',
          filterSet: [{ columnId: 'fld111', operator: 'is', value: 'x' }],
        }],
        conjunction: 'and',
      });
      const decoded = JSON.parse(mockAuth.calls.find(c => c.method === 'POST').params.stringifiedObjectParams);
      assert.equal(decoded.filters.filterSet[0].type, 'nested');
      assert.equal(decoded.filters.filterSet[0].filterSet[0].operator, '=');
    });
  });

  describe('table operations (verified against 2026-04-17 capture)', () => {
    function trackingPostForm(fn) {
      mockAuth.postForm = (url, params, appId) => {
        mockAuth.calls.push({ method: 'POST', url, params, appId, type: 'form' });
        return fn(url, params, appId);
      };
    }
    const successRes = () => ({
      ok: true, status: 200, json: async () => ({ msg: 'SUCCESS', data: null }), text: async () => '{}',
    });

    it('createTable POSTs to /v0.3/table/{newId}/create with applicationId + name', async () => {
      trackingPostForm(successRes);

      const result = await client.createTable('appXXX', 'My New Table');
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.match(postCall.url, /\/v0\.3\/table\/tbl[A-Za-z0-9]{14}\/create$/);
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.applicationId, 'appXXX');
      assert.equal(decoded.name, 'My New Table');
      assert.match(result.tableId, /^tbl[A-Za-z0-9]{14}$/);
    });

    it('renameTable POSTs to /table/{id}/updateName with { name }', async () => {
      trackingPostForm(successRes);

      await client.renameTable('appXXX', 'tblAAA', 'Renamed Tasks');
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.ok(postCall.url.includes('/updateName'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.equal(decoded.name, 'Renamed Tasks');
    });

    it('renameTable no-ops when the name already matches', async () => {
      trackingPostForm(successRes);

      const result = await client.renameTable('appXXX', 'tblAAA', 'Tasks');
      assert.match(result.message, /already has this name/);
      assert.equal(mockAuth.calls.filter(c => c.method === 'POST').length, 0);
    });

    it('deleteTable POSTs to /table/{id}/destroy with empty {} and returns deleted:true', async () => {
      trackingPostForm(successRes);

      const result = await client.deleteTable('appXXX', 'tblAAA', 'Tasks');
      const postCall = mockAuth.calls.find(c => c.method === 'POST');
      assert.ok(postCall.url.includes('/destroy'));
      const decoded = JSON.parse(postCall.params.stringifiedObjectParams);
      assert.deepEqual(decoded, {});
      assert.equal(result.deleted, true);
      assert.equal(result.tableId, 'tblAAA');
    });

    it('deleteTable refuses when expectedName does not match actual', async () => {
      trackingPostForm(successRes);

      await assert.rejects(
        () => client.deleteTable('appXXX', 'tblAAA', 'WrongName'),
        { message: /Safety check failed.*"Tasks".*"WrongName"/ },
      );
      assert.equal(mockAuth.calls.filter(c => c.method === 'POST').length, 0);
    });

    it('deleteTable throws a helpful error for unknown table IDs', async () => {
      await assert.rejects(
        () => client.deleteTable('appXXX', 'tblNOPE', 'Tasks'),
        { message: /Table "tblNOPE" not found/ },
      );
    });
  });

  describe('getView', () => {
    it('merges static metadata from app-read with live state from table/readData', async () => {
      // Two GETs: application/read (schema) then table/{tableId}/readData (live state)
      mockAuth = createMockAuth({
        get: (url) => {
          if (url.includes('/application/') && url.includes('/read?')) {
            return {
              ok: true, status: 200,
              json: async () => ({
                data: {
                  tableSchemas: [{
                    id: 'tblAAA', name: 'Tasks',
                    columns: [{ id: 'fld111', name: 'Name', type: 'text' }],
                    views: [{
                      id: 'viw001',
                      name: 'Grid view',
                      type: 'grid',
                      description: 'Primary view',
                      createdByUserId: 'usrZZZ',
                    }],
                  }],
                },
              }),
              text: async () => '{}',
            };
          }
          if (url.includes('/table/tblAAA/readData')) {
            return {
              ok: true, status: 200,
              json: async () => ({
                data: {
                  viewDatas: [{
                    id: 'viw001',
                    type: 'grid',
                    description: 'Primary view',
                    filters: { filterSet: [{ id: 'flt1', columnId: 'fld111', operator: '=', value: 'x' }], conjunction: 'and' },
                    lastSortsApplied: [{ id: 'srt1', columnId: 'fld111', ascending: true }],
                    groupLevels: [],
                    columnOrder: [
                      { columnId: 'fld111', visibility: true, width: 200 },
                      { columnId: 'fld222', visibility: false },
                    ],
                    frozenColumnCount: 1,
                    colorConfig: null,
                    metadata: { grid: { rowHeight: 'medium' } },
                  }],
                },
              }),
              text: async () => '{}',
            };
          }
          throw new Error(`Unexpected GET in test: ${url}`);
        },
      });
      client = new AirtableClient(mockAuth);

      const result = await client.getView('appXXX', 'viw001');
      assert.equal(result.id, 'viw001');
      assert.equal(result.name, 'Grid view');
      assert.equal(result.tableId, 'tblAAA');
      assert.equal(result.type, 'grid');
      assert.equal(result.filters.conjunction, 'and');
      assert.equal(result.filters.filterSet[0].operator, '=');
      assert.equal(result.sorts[0].columnId, 'fld111');
      assert.deepEqual(result.groupLevels, []);
      assert.equal(result.columnOrder.length, 2);
      assert.deepEqual(result.visibleColumnOrder, ['fld111']);
      assert.equal(result.frozenColumnCount, 1);
      assert.equal(result.rowHeight, 'medium');
      assert.equal(result.description, 'Primary view');
    });

    it('throws for unknown viewId', async () => {
      await assert.rejects(
        () => client.getView('appXXX', 'viwNOPE'),
        { message: /View "viwNOPE" not found/ },
      );
    });
  });

  describe('deleteField dependency summarization', () => {
    it('summarizes the dependency graph from the recorded edge shape (source/destination/edgeType)', async () => {
      const edge = (id, cls, edgeType) => ({
        source: { modelId: 'fld222', modelClassName: 'column' },
        destination: { modelId: id, modelClassName: cls },
        edgeType,
      });
      mockAuth.postForm = () => ({
        ok: false,
        status: 422,
        json: async () => ({
          error: {
            type: 'SCHEMA_DEPENDENCIES_VALIDATION_FAILED',
            details: {
              applicationDependencyGraphEdgesBySourceObjectId: {
                fld222: [
                  edge('viw001', 'view', 'viewVisibleColumn'),
                  edge('viw002', 'view', 'viewSort'),
                  edge('viw003', 'view', 'viewFilters'),
                  edge('fld444', 'column', 'referencedColumnIdForValue'),
                ],
              },
            },
          },
        }),
        text: async () => 'deps',
      });

      const result = await client.deleteField('appXXX', 'fld222', 'Status');
      assert.equal(result.deleted, false);
      assert.deepEqual(result.dependents, [{ kind: 'field', id: 'fld444', edgeType: 'referencedColumnIdForValue' }]);
      assert.deepEqual(result.edgeCounts, { viewVisibleColumn: 1, viewSort: 1, viewFilters: 1, referencedColumnIdForValue: 1 });
      // The raw graph is only returned with debug
      assert.equal(result.rawDependencyGraph, undefined);
      const debugResult = await client.deleteField('appXXX', 'fld222', 'Status', { debug: true });
      assert.ok(debugResult.rawDependencyGraph);
    });
  });

  // Regression tests for issue #10 — queryRecords returned {count:0, rows:[]} because:
  //   1. Wrong response field: code used queryResults[queryId] but API returns querySlices[0]
  //   2. Cell values at tableDataById[tableId].partialRowById[rowId].cellValuesByColumnId
  //   3. Silent failure: res.json().catch(()=>({})) hid msgpack parse errors
  describe('queryRecords (issue #10 regression)', () => {
    function makeReadQueriesAuth(querySlicesResponse) {
      return createMockAuth({
        get: (url) => {
          if (url.includes('/read') || url.includes('getApplicationScaffoldingData')) {
            return { ok: true, status: 200, json: async () => MOCK_SCHEMA, text: async () => JSON.stringify(MOCK_SCHEMA) };
          }
          return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
        },
        postForm: () => ({
          ok: true,
          status: 200,
          json: async () => querySlicesResponse,
          text: async () => JSON.stringify(querySlicesResponse),
        }),
      });
    }

    it('parses querySlices+tableDataById response correctly', async () => {
      const mockApiResponse = {
        data: {
          querySlices: [{
            tableId: 'tblAAA',
            rowIds: ['recAAA', 'recBBB'],
            columnIds: ['fld111', 'fld222'],
          }],
          tableDataById: {
            tblAAA: {
              partialRowById: {
                recAAA: { createdTime: '2026-01-01T00:00:00.000Z', cellValuesByColumnId: { fld111: 'Task 1', fld222: 'Done' } },
                recBBB: { createdTime: '2026-01-02T00:00:00.000Z', cellValuesByColumnId: { fld111: 'Task 2', fld222: 'In Progress' } },
              },
            },
          },
          failureReasonByQueryId: {},
        },
      };
      const auth = makeReadQueriesAuth(mockApiResponse);
      const client = new AirtableClient(auth);
      const { summary } = await client.queryRecords('appXXX', 'tblAAA', 'viwBBB', { limit: 10 });
      assert.equal(summary.count, 2);
      assert.equal(summary.rows[0].id, 'recAAA');
      assert.equal(summary.rows[0].fields.fld111, 'Task 1');
      assert.equal(summary.rows[1].fields.fld222, 'In Progress');
    });

    it('returns 0 rows when querySlices is absent (not an error)', async () => {
      const auth = makeReadQueriesAuth({ data: { querySlices: [], tableDataById: {}, failureReasonByQueryId: {} } });
      const client = new AirtableClient(auth);
      const { summary } = await client.queryRecords('appXXX', 'tblAAA', 'viwBBB');
      assert.equal(summary.count, 0);
    });

    it('throws on non-JSON response instead of silently returning empty', async () => {
      const auth = createMockAuth({
        get: (url) => ({ ok: true, status: 200, json: async () => MOCK_SCHEMA, text: async () => JSON.stringify(MOCK_SCHEMA) }),
        postForm: () => ({
          ok: true,
          status: 200,
          text: async () => '\xfd\x72\x40binary-not-json',  // msgpack-like binary
        }),
      });
      const client = new AirtableClient(auth);
      await assert.rejects(
        () => client.queryRecords('appXXX', 'tblAAA', 'viwBBB'),
        { message: /non-JSON/ },
      );
    });

    it('throws on query-level failure', async () => {
      const auth = makeReadQueriesAuth({
        data: {
          querySlices: [],
          tableDataById: {},
          failureReasonByQueryId: { 'qryANYID': { type: 'PERMISSION_DENIED' } },
        },
      });
      // We need to override postForm to capture the dynamic queryId and inject it into failure map.
      // Instead, test with a static failure that doesn't need the exact queryId:
      const staticAuth = createMockAuth({
        get: (url) => ({ ok: true, status: 200, json: async () => MOCK_SCHEMA, text: async () => JSON.stringify(MOCK_SCHEMA) }),
        postForm: (url, params) => {
          const payload = JSON.parse(params.stringifiedObjectParams);
          const qid = payload.queries[0].id;
          const resp = { data: { querySlices: [], tableDataById: {}, failureReasonByQueryId: { [qid]: { type: 'PERMISSION_DENIED' } } } };
          return { ok: true, status: 200, text: async () => JSON.stringify(resp) };
        },
      });
      const client = new AirtableClient(staticAuth);
      await assert.rejects(
        () => client.queryRecords('appXXX', 'tblAAA', 'viwBBB'),
        { message: /PERMISSION_DENIED/ },
      );
    });
  });

  describe('Airtable ID validation (defense-in-depth)', () => {
    // These tests guard against URL-injection regressions. Every client
    // method that interpolates an ID into a URL must validate it up-front.

    it('renameTable rejects a malformed tableId', async () => {
      await assert.rejects(
        () => client.renameTable('appXXX', '../../evil', 'NewName'),
        { message: /Invalid tableId/ },
      );
    });

    it('deleteTable rejects a malformed tableId', async () => {
      await assert.rejects(
        () => client.deleteTable('appXXX', 'NOT_AN_ID', 'Tasks'),
        { message: /Invalid tableId/ },
      );
    });

    it('createView rejects a malformed tableId', async () => {
      await assert.rejects(
        () => client.createView('appXXX', 'not-a-tbl-id', { name: 'X' }),
        { message: /Invalid tableId/ },
      );
    });

    it('updateFieldConfig rejects a malformed columnId', async () => {
      await assert.rejects(
        () => client.updateFieldConfig('appXXX', '../evil/col', { type: 'text' }),
        { message: /Invalid columnId/ },
      );
    });

    it('renameField rejects a malformed columnId', async () => {
      await assert.rejects(
        () => client.renameField('appXXX', 'NOT_FLD', 'X'),
        { message: /Invalid columnId/ },
      );
    });

    it('renameTable rejects a malformed appId', async () => {
      await assert.rejects(
        () => client.renameTable('../evil', 'tblAAA', 'X'),
        { message: /Invalid appId/ },
      );
    });
  });
});
