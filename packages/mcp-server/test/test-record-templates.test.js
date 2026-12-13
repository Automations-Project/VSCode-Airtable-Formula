// list_record_templates reads the right place (benchmark 2026-12-11, BUG 3).
// It used to read getApplicationScaffoldingData, which holds no templates, so it always answered [].
// Templates are in the application read, per table, under rowTemplatesById (an object keyed by rtp...).
// Nothing here talks to Airtable.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AirtableClient } from '../src/client.js';

const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

const APP = 'appTESTTESTTEST1';
const TBL = 'tblTESTTESTTEST1';

// The entry shape recorded from a real application read (values made up).
function template(id, name, extra = {}) {
  return {
    id,
    name,
    description: null,
    createdTime: '2026-05-01T10:00:00.000Z',
    initialCreatedByUserId: 'usrFAKEFAKEFAKE01',
    metadata: {
      version: 1,
      relativeDateTimeIgnoreWeekends: true,
      visibleColumnIdsByTableId: { [TBL]: { isPartialSelection: true, orderedVisibleColumnIds: ['fldAAAAAAAAAAAAA1', 'fldAAAAAAAAAAAAA2'] } },
      usage: { usageCount: 3, lastUsage: '2026-05-02T10:00:00.000Z' },
    },
    cellObjectsByColumnId: { fldAAAAAAAAAAAAA1: { type: 'static', value: 'hello' } },
    disabledForUser: false,
    ...extra,
  };
}

// A fake base: reads answer from `store`; template mutations change `store`, as the real server would.
function fakeBase(initial = {}) {
  const store = { rowTemplatesById: { ...initial } };
  const calls = [];
  const auth = {
    calls,
    getSecretSocketId: () => 'socTEST',
    get(url) {
      calls.push({ method: 'GET', url });
      if (url.includes('/application/') && url.includes('/read')) {
        return json({ data: { tableSchemas: [{ id: TBL, name: 'T', columns: [], views: [], rowTemplatesById: store.rowTemplatesById }] } });
      }
      // The scaffolding data holds no templates at all (recorded): anything that still reads it gets nothing.
      return json({ tableById: { [TBL]: { id: TBL, name: 'T', isHiddenFromSwitcher: false } }, lastTableIdUsed: TBL, visibleTableOrder: [TBL] });
    },
    postForm(url, params) {
      calls.push({ method: 'POST', url, params });
      const m = url.match(/\/rowTemplate\/(rtp[A-Za-z0-9]+)\/create$/);
      if (m) {
        const payload = JSON.parse(params.stringifiedObjectParams);
        store.rowTemplatesById[m[1]] = template(m[1], payload.name);
      }
      return json({ msg: 'SUCCESS', data: null });
    },
  };
  return { auth, store, calls };
}

describe('listRowTemplates', () => {
  it('lists one entry per template from rowTemplatesById, without user ids', async () => {
    const { auth } = fakeBase({
      rtpAAAAAAAAAAAAA1: template('rtpAAAAAAAAAAAAA1', 'First', { description: 'desc' }),
      rtpAAAAAAAAAAAAA2: template('rtpAAAAAAAAAAAAA2', 'Second'),
    });
    const client = new AirtableClient(auth);
    const r = await client.listRowTemplates(APP, TBL);
    assert.equal(r.templates.length, 2);
    assert.deepEqual(r.templates[0], {
      id: 'rtpAAAAAAAAAAAAA1',
      name: 'First',
      description: 'desc',
      createdTime: '2026-05-01T10:00:00.000Z',
      cellObjectsByColumnId: { fldAAAAAAAAAAAAA1: { type: 'static', value: 'hello' } },
      visibleColumnIds: ['fldAAAAAAAAAAAAA1', 'fldAAAAAAAAAAAAA2'],
    });
    assert.deepEqual(Object.keys(r.templates[1]).sort(), ['cellObjectsByColumnId', 'createdTime', 'description', 'id', 'name', 'visibleColumnIds']);
    assert.ok(!JSON.stringify(r.templates).includes('usr'), 'no user id in the reply');
    assert.ok(!JSON.stringify(r.templates).includes('usage'), 'no usage counters');
  });

  it('an empty map gives []', async () => {
    const { auth } = fakeBase({});
    const client = new AirtableClient(auth);
    const r = await client.listRowTemplates(APP, TBL);
    assert.deepEqual(r.templates, []);
  });

  it('a template without a visible-columns entry gets visibleColumnIds null', async () => {
    const t = template('rtpAAAAAAAAAAAAA1', 'X');
    delete t.metadata.visibleColumnIdsByTableId;
    const client = new AirtableClient(fakeBase({ rtpAAAAAAAAAAAAA1: t }).auth);
    const r = await client.listRowTemplates(APP, TBL);
    assert.equal(r.templates[0].visibleColumnIds, null);
  });

  it('a list right after a create sees the new template, with no wait', async () => {
    const { auth } = fakeBase({});
    const client = new AirtableClient(auth);
    assert.deepEqual((await client.listRowTemplates(APP, TBL)).templates, []); // warms the 15 s schema cache
    const created = await client.createRowTemplate(APP, TBL, 'Fresh');
    const r = await client.listRowTemplates(APP, TBL);
    assert.deepEqual(r.templates.map((t) => [t.id, t.name]), [[created.templateId, 'Fresh']]);
  });

  it('reads the application read of that table, not the scaffolding data', async () => {
    const { auth, calls } = fakeBase({ rtpAAAAAAAAAAAAA1: template('rtpAAAAAAAAAAAAA1', 'X') });
    const client = new AirtableClient(auth);
    await client.listRowTemplates(APP, TBL);
    assert.ok(calls.every((c) => !c.url.includes('getApplicationScaffoldingData')));
    assert.ok(calls.some((c) => c.url.includes(`/application/${APP}/read`)));
  });

  it('_raw is the table\'s raw template map (what debug adds), nothing bigger', async () => {
    const { auth, store } = fakeBase({ rtpAAAAAAAAAAAAA1: template('rtpAAAAAAAAAAAAA1', 'X') });
    const client = new AirtableClient(auth);
    const r = await client.listRowTemplates(APP, TBL);
    assert.deepEqual(r._raw, store.rowTemplatesById);
  });

  it('a table that is not in the answer is an error, not an empty list', async () => {
    const { auth } = fakeBase({});
    const client = new AirtableClient(auth);
    await assert.rejects(() => client.listRowTemplates(APP, 'tblOTHEROTHEROTH1'), /not found/);
  });
});
