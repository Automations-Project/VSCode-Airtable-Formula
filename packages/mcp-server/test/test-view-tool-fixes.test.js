// View tools, benchmark 2026-12-11: create_view types (BUG 8), reorder_view_fields text (BUG 9),
// move_view_to_section (BUG 10) and set_view_cell_wrap (BUG 4; corrected 2026-12-13 from the recorded web app).
// Nothing here talks to Airtable.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AirtableClient } from '../src/client.js';

const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const payloadOf = (call) => JSON.parse(call.params.stringifiedObjectParams);
const SRC = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// The text of one tool definition in src/index.js (the TOOLS array is not exported).
function toolSource(name) {
  const start = SRC.indexOf(`    name: '${name}',`);
  assert.ok(start > 0, `tool ${name} is defined`);
  const next = SRC.indexOf('\n  {\n    name: ', start);
  return SRC.slice(start, next > 0 ? next : start + 4000);
}

const TBL = 'tblTESTTESTTEST1';
const APP = 'appTESTTESTTEST1';

function fakeAuth({ sections = 1, post, views = [{ id: 'viwFIRST' }] }) {
  const calls = [];
  const sectionIds = Array.from({ length: sections }, (_, i) => `vscSEC${i}`);
  const table = {
    id: TBL, name: 'T', columns: [], views,
    viewSectionsById: Object.fromEntries(sectionIds.map((id) => [id, { id, name: id, viewOrder: [] }])),
    viewOrder: [...sectionIds, 'viwA', 'viwB'],
  };
  return {
    calls,
    getSecretSocketId: () => 'socTEST',
    get(url) { calls.push({ method: 'GET', url }); return json({ data: { tableSchemas: [table] } }); },
    postForm(url, params) { calls.push({ method: 'POST', url, params }); return post(url, params, calls); },
  };
}
const posts = (auth) => auth.calls.filter((c) => c.method === 'POST');
const gets = (auth) => auth.calls.filter((c) => c.method === 'GET');

describe('create_view: timeline and gantt (BUG 8; gantt recorded 2026-12-13)', () => {
  const GANTT_NOTE = 'The view is created. Airtable stores a Gantt view as type "block" (that is what list_views shows), and this tool cannot configure it: choose its start and end date fields in Airtable itself.';
  const make = async (type, extra = {}) => {
    const auth = fakeAuth({ post: () => json({ msg: 'SUCCESS', data: null }) });
    const result = await new AirtableClient(auth).createView(APP, TBL, { name: 'V', type, copyFromViewId: 'viwFIRST', ...extra });
    return { auth, result };
  };

  for (const typed of ['gantt', 'Gantt', 'GANTT']) {
    it(`sends "${typed}" as the internal type block, the rest of the recorded request unchanged`, async () => {
      const { auth, result } = await make(typed);
      assert.equal(posts(auth).length, 1);
      assert.match(posts(auth)[0].url, /\/view\/viw[A-Za-z0-9]+\/create$/);
      assert.deepEqual(payloadOf(posts(auth)[0]), {
        tableId: TBL, name: 'V', type: 'block', copyFromViewId: 'viwFIRST', copyMode: 'new', personalForUserId: null, lock: null,
      });
      assert.equal(result.note, GANTT_NOTE);
      assert.match(result.viewId, /^viw/);
    });
  }

  it('sends block as block, with no note', async () => {
    const { auth, result } = await make('block');
    assert.equal(payloadOf(posts(auth)[0]).type, 'block');
    assert.equal('note' in result, false);
  });

  it('sends timeline, grid and kanban as typed, with no note', async () => {
    for (const type of ['timeline', 'grid', 'kanban']) {
      const { auth, result } = await make(type);
      assert.equal(payloadOf(posts(auth)[0]).type, type);
      assert.equal('note' in result, false);
    }
  });

  it('no refusal remains in the client', () => {
    const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
    assert.doesNotMatch(client, /GANTT_REFUSAL/);
    assert.doesNotMatch(client, /cannot be created by this tool yet/);
  });

  it('the description and the type property list gantt and say what it cannot do', () => {
    const src = toolSource('create_view');
    assert.match(src, /"gantt"/);
    assert.match(src, /stores a Gantt view as type "block"/);
    assert.match(src, /start and end date fields/);
  });
});

describe('reorder_view_fields text (BUG 9)', () => {
  it('says the number is the position in the overall column order, primary = 0, 0 treated as 1', () => {
    const src = toolSource('reorder_view_fields');
    assert.doesNotMatch(src, /Index 0 is the leftmost position after the primary field/);
    assert.match(src, /primary field is position 0/);
    assert.match(src, /cannot be moved/);
    assert.match(src, /1 is the first position after the primary/);
    assert.match(src, /0 is treated as 1/);
  });
});

describe('move_view_to_section (BUG 10)', () => {
  const refuse = { error: { type: 'FAILED_STATE_CHECK' } };
  const move = (client, id, index, section) => client.moveViewOrViewSection(APP, TBL, id, index, section);

  it('the schema accepts null for targetSectionId', () => {
    const src = toolSource('move_view_to_section');
    assert.match(src, /targetSectionId: \{ type: \['string', 'null'\]/);
  });

  it('the description says that sections come first at the top level', () => {
    const src = toolSource('move_view_to_section');
    assert.match(src, /sections come first/i);
    assert.match(src, /number of sections/);
  });

  it('null is treated as no section: no targetViewSectionId is sent', async () => {
    const auth = fakeAuth({ post: () => json({ msg: 'SUCCESS' }) });
    const client = new AirtableClient(auth);
    await move(client, 'viwA', 2, null);
    assert.deepEqual(payloadOf(posts(auth)[0]), { viewIdOrViewSectionId: 'viwA', targetIndex: 2 });
  });

  it('a normal move is untouched: one request, no schema read, same result', async () => {
    const auth = fakeAuth({ post: () => json({ msg: 'SUCCESS', data: null }) });
    const client = new AirtableClient(auth);
    const r = await move(client, 'viwA', 2, undefined);
    assert.deepEqual(r, { msg: 'SUCCESS', data: null });
    assert.equal(posts(auth).length, 1);
    assert.equal(gets(auth).length, 0);
  });

  it('a view moved to the top level at an index below the section count, refused with FAILED_STATE_CHECK, is retried once at the section count', async () => {
    const auth = fakeAuth({ sections: 1, post: (url, params, calls) => (posts({ calls }).length === 1 ? json(refuse, 422) : json({ msg: 'SUCCESS', data: null })) });
    const client = new AirtableClient(auth);
    const r = await move(client, 'viwA', 0, undefined);
    assert.equal(posts(auth).length, 2);
    assert.equal(payloadOf(posts(auth)[0]).targetIndex, 0, 'what was asked is sent first');
    assert.equal(payloadOf(posts(auth)[1]).targetIndex, 1);
    assert.equal('targetViewSectionId' in payloadOf(posts(auth)[1]), false);
    assert.deepEqual(r.indexAdjusted, { requestedTargetIndex: 0, targetIndex: 1, sectionCount: 1 });
  });

  it('with two sections an index of 1 is retried at 2', async () => {
    const auth = fakeAuth({ sections: 2, post: (url, params, calls) => (posts({ calls }).length === 1 ? json(refuse, 422) : json({ msg: 'SUCCESS' })) });
    const client = new AirtableClient(auth);
    const r = await move(client, 'viwA', 1, undefined);
    assert.equal(payloadOf(posts(auth)[1]).targetIndex, 2);
    assert.equal(r.indexAdjusted.targetIndex, 2);
  });

  it('if the second try fails too, the original error comes back with one sentence about the order', async () => {
    const auth = fakeAuth({ sections: 1, post: () => json(refuse, 422) });
    const client = new AirtableClient(auth);
    await assert.rejects(
      () => move(client, 'viwA', 0, undefined),
      (e) => {
        assert.match(e.message, /^moveViewOrViewSection failed \(422\): .*FAILED_STATE_CHECK/);
        assert.match(e.message, /sections are listed first/);
        assert.match(e.message, /number of sections \(1\)/);
        return true;
      },
    );
    assert.equal(posts(auth).length, 2, 'tried once more, not more');
  });

  it('a refusal at an index that is not below the section count is not retried', async () => {
    const auth = fakeAuth({ sections: 1, post: () => json(refuse, 422) });
    const client = new AirtableClient(auth);
    await assert.rejects(() => move(client, 'viwA', 1, undefined), /failed \(422\)/);
    assert.equal(posts(auth).length, 1);
  });

  it('a negative index is refused by Airtable as it is and not retried (fix round F1, A5)', async () => {
    const auth = fakeAuth({ sections: 2, post: () => json(refuse, 422) });
    const client = new AirtableClient(auth);
    await assert.rejects(() => move(client, 'viwA', -1, undefined), /failed \(422\)/);
    assert.equal(posts(auth).length, 1);
    assert.equal(gets(auth).length, 0, 'the sections are not even counted');
  });

  it('a section move is never retried', async () => {
    const auth = fakeAuth({ sections: 2, post: () => json(refuse, 422) });
    const client = new AirtableClient(auth);
    await assert.rejects(() => move(client, 'vscSEC1', 0, undefined), /failed \(422\)/);
    assert.equal(posts(auth).length, 1);
    assert.equal(gets(auth).length, 0);
  });

  it('a move into a section is never retried', async () => {
    const auth = fakeAuth({ sections: 2, post: () => json(refuse, 422) });
    const client = new AirtableClient(auth);
    await assert.rejects(() => move(client, 'viwA', 0, 'vscSEC0'), /failed \(422\)/);
    assert.equal(posts(auth).length, 1);
  });

  it('another kind of failure is not retried', async () => {
    const auth = fakeAuth({ sections: 1, post: () => json({ error: { type: 'INTERNAL' } }, 500) });
    const client = new AirtableClient(auth);
    await assert.rejects(() => move(client, 'viwA', 0, undefined), /failed \(500\)/);
    assert.equal(posts(auth).length, 1);
  });

  it('a table with no sections is not retried', async () => {
    const auth = fakeAuth({ sections: 0, post: () => json(refuse, 422) });
    const client = new AirtableClient(auth);
    await assert.rejects(() => move(client, 'viwA', 0, undefined), /failed \(422\)/);
    assert.equal(posts(auth).length, 1);
  });
});

describe('set_view_cell_wrap (BUG 4; corrected 2026-12-13)', () => {
  const NOTE = 'Airtable refused this setting for this view. It does not exist on grid views, was refused on a gallery view in a test on 2026-12-11, and was recorded working in April 2026 on a kanban or gallery view.';
  const GRID_REFUSAL = 'Grid views have no cell-wrap setting in Airtable. Cell text wraps when rows are taller: use update_view_row_height. To wrap the header row, pass shouldAutoWrapHeaders.';
  const NEITHER = 'Pass shouldWrapCellValues, shouldAutoWrapHeaders, or both.';
  const VIEWS = [{ id: 'viwGRID0000000001', type: 'grid' }, { id: 'viwKANB0000000001', type: 'kanban' }, { id: 'viwGALL0000000001', type: 'gallery' }];
  const KANBAN = 'viwKANB0000000001';
  const GRID = 'viwGRID0000000001';
  const OK = () => json({ msg: 'SUCCESS', data: null });
  const wrap = (client, viewId, args) => client.setViewWrap(APP, viewId, args);

  it('shouldAutoWrapHeaders sends the recorded request, and only that one', async () => {
    const auth = fakeAuth({ views: VIEWS, post: OK });
    const r = await wrap(new AirtableClient(auth), GRID, { shouldAutoWrapHeaders: true });
    assert.equal(posts(auth).length, 1);
    assert.ok(posts(auth)[0].url.endsWith(`/view/${GRID}/updateShouldAutoWrapHeaders`));
    assert.deepEqual(payloadOf(posts(auth)[0]), { shouldAutoWrapHeaders: true });
    assert.deepEqual(r.headers, { msg: 'SUCCESS', data: null });
  });

  it('false is sent as false', async () => {
    const auth = fakeAuth({ views: VIEWS, post: OK });
    await wrap(new AirtableClient(auth), GRID, { shouldAutoWrapHeaders: false });
    assert.deepEqual(payloadOf(posts(auth)[0]), { shouldAutoWrapHeaders: false });
  });

  it('neither parameter given is refused with no request of any kind', async () => {
    const auth = fakeAuth({ views: VIEWS, post: OK });
    const client = new AirtableClient(auth);
    await assert.rejects(() => wrap(client, GRID, {}), { message: NEITHER });
    await assert.rejects(() => wrap(client, GRID, { shouldWrapCellValues: undefined, shouldAutoWrapHeaders: null }), { message: NEITHER });
    assert.equal(auth.calls.length, 0);
  });

  it('shouldWrapCellValues on a grid view is refused with the exact text and no request', async () => {
    const auth = fakeAuth({ views: VIEWS, post: OK });
    await assert.rejects(() => wrap(new AirtableClient(auth), GRID, { shouldWrapCellValues: true }), { message: GRID_REFUSAL });
    assert.equal(posts(auth).length, 0);
  });

  it('both parameters on a grid view apply the header setting, send no cell-wrap request and say both things', async () => {
    const auth = fakeAuth({ views: VIEWS, post: OK });
    const r = await wrap(new AirtableClient(auth), GRID, { shouldWrapCellValues: false, shouldAutoWrapHeaders: true });
    assert.deepEqual(posts(auth).map((c) => c.url.split('/').pop()), ['updateShouldAutoWrapHeaders']);
    assert.deepEqual(payloadOf(posts(auth)[0]), { shouldAutoWrapHeaders: true });
    assert.deepEqual(r.headers, { msg: 'SUCCESS', data: null });
    assert.equal('cells' in r, false);
    assert.match(r.note, /shouldAutoWrapHeaders was applied/);
    assert.match(r.note, /shouldWrapCellValues was not sent/);
    assert.match(r.note, /grid views have no cell-wrap setting/i);
    assert.match(r.note, /update_view_row_height/);
  });

  it('both parameters on a grid view with a refused header request throw that error and nothing was applied', async () => {
    const auth = fakeAuth({ views: VIEWS, post: () => json({ error: { type: 'INVALID_REQUEST' } }, 422) });
    await assert.rejects(
      () => wrap(new AirtableClient(auth), GRID, { shouldWrapCellValues: true, shouldAutoWrapHeaders: true }),
      (e) => { assert.match(e.message, /updateShouldAutoWrapHeaders failed \(422\)/); return true; },
    );
    assert.equal(posts(auth).length, 1);
  });

  it('shouldWrapCellValues on a kanban view is sent as before', async () => {
    const auth = fakeAuth({ views: VIEWS, post: OK });
    const r = await wrap(new AirtableClient(auth), KANBAN, { shouldWrapCellValues: true });
    assert.equal(posts(auth).length, 1);
    assert.ok(posts(auth)[0].url.endsWith(`/view/${KANBAN}/updateShouldWrapCellValues`));
    assert.deepEqual(payloadOf(posts(auth)[0]), { shouldWrapCellValues: true });
    assert.deepEqual(r.cells, { msg: 'SUCCESS', data: null });
  });

  it('a view whose type cannot be resolved gets the request as before', async () => {
    const auth = fakeAuth({ views: VIEWS, post: OK });
    await wrap(new AirtableClient(auth), 'viwUNKNOWN0000001', { shouldWrapCellValues: true });
    assert.ok(posts(auth)[0].url.endsWith('/updateShouldWrapCellValues'));
    const failing = fakeAuth({ views: VIEWS, post: OK });
    failing.get = () => { throw new Error('schema read failed'); };
    await wrap(new AirtableClient(failing), GRID, { shouldWrapCellValues: true });
    assert.equal(posts(failing).length, 1);
  });

  it('both parameters on a kanban view send both requests, cell wrap first', async () => {
    const auth = fakeAuth({ views: VIEWS, post: OK });
    const r = await wrap(new AirtableClient(auth), KANBAN, { shouldWrapCellValues: true, shouldAutoWrapHeaders: true });
    assert.deepEqual(posts(auth).map((c) => c.url.split('/').pop()), ['updateShouldWrapCellValues', 'updateShouldAutoWrapHeaders']);
    assert.ok(r.cells && r.headers);
  });

  it('when the header request is refused after the cell-wrap one worked, the error says which was applied and which was not', async () => {
    const auth = fakeAuth({ views: VIEWS, post: (url) => (url.endsWith('updateShouldAutoWrapHeaders') ? json({ error: { type: 'INVALID_REQUEST' } }, 422) : OK()) });
    await assert.rejects(
      () => wrap(new AirtableClient(auth), KANBAN, { shouldWrapCellValues: true, shouldAutoWrapHeaders: true }),
      (e) => { assert.match(e.message, /updateShouldAutoWrapHeaders failed \(422\)/); assert.match(e.message, /shouldWrapCellValues was applied; shouldAutoWrapHeaders was not applied\./); return true; },
    );
  });

  it('when the header request gets a 5xx or no answer, the error says it may or may not have been applied', async () => {
    const auth = fakeAuth({ views: VIEWS, post: (url) => (url.endsWith('updateShouldAutoWrapHeaders') ? json({ error: { type: 'INTERNAL' } }, 500) : OK()) });
    await assert.rejects(
      () => wrap(new AirtableClient(auth), KANBAN, { shouldWrapCellValues: true, shouldAutoWrapHeaders: true }),
      (e) => { assert.match(e.message, /failed \(500\)/); assert.match(e.message, /shouldWrapCellValues was applied; shouldAutoWrapHeaders may or may not have been applied/); return true; },
    );
    const auth2 = fakeAuth({ views: VIEWS, post: (url) => { if (url.endsWith('updateShouldAutoWrapHeaders')) throw new Error('socket hang up'); return OK(); } });
    await assert.rejects(
      () => wrap(new AirtableClient(auth2), KANBAN, { shouldWrapCellValues: true, shouldAutoWrapHeaders: true }),
      (e) => { assert.match(e.message, /^socket hang up/); assert.match(e.message, /shouldAutoWrapHeaders may or may not have been applied/); return true; },
    );
  });

  it('when the cell-wrap request fails and the header one was also asked for, the error says what was and was not sent', async () => {
    const refused = fakeAuth({ views: VIEWS, post: () => json({ error: { type: 'INVALID_PERMISSIONS' } }, 403) });
    await assert.rejects(
      () => wrap(new AirtableClient(refused), KANBAN, { shouldWrapCellValues: true, shouldAutoWrapHeaders: true }),
      (e) => { assert.ok(e.message.includes(NOTE)); assert.match(e.message, /shouldWrapCellValues was not applied; shouldAutoWrapHeaders was not sent\./); return true; },
    );
    assert.equal(posts(refused).length, 1);
    const lost = fakeAuth({ views: VIEWS, post: () => { throw new Error('socket hang up'); } });
    await assert.rejects(
      () => wrap(new AirtableClient(lost), KANBAN, { shouldWrapCellValues: true, shouldAutoWrapHeaders: true }),
      (e) => { assert.match(e.message, /shouldWrapCellValues may or may not have been applied; shouldAutoWrapHeaders was not sent\./); return true; },
    );
    const server = fakeAuth({ views: VIEWS, post: () => json({ error: { type: 'INTERNAL' } }, 502) });
    await assert.rejects(
      () => wrap(new AirtableClient(server), KANBAN, { shouldWrapCellValues: true, shouldAutoWrapHeaders: true }),
      (e) => { assert.match(e.message, /shouldWrapCellValues may or may not have been applied; shouldAutoWrapHeaders was not sent\./); return true; },
    );
  });

  it('a failure with only one parameter given carries no applied / not-applied sentence', async () => {
    const auth = fakeAuth({ views: VIEWS, post: () => json({ error: { type: 'INTERNAL' } }, 500) });
    await assert.rejects(() => wrap(new AirtableClient(auth), KANBAN, { shouldWrapCellValues: true }), (e) => { assert.doesNotMatch(e.message, /applied/); return true; });
    await assert.rejects(() => wrap(new AirtableClient(auth), GRID, { shouldAutoWrapHeaders: true }), (e) => { assert.doesNotMatch(e.message, /applied/); return true; });
  });

  it('a 403 answer carries the new sentence after the original error', async () => {
    const body = { error: { type: 'INVALID_PERMISSIONS', message: 'You are not permitted to perform this operation' } };
    const auth = fakeAuth({ views: VIEWS, post: () => json(body, 403) });
    await assert.rejects(
      () => wrap(new AirtableClient(auth), KANBAN, { shouldWrapCellValues: true }),
      (e) => { assert.match(e.message, /^updateShouldWrapCellValues failed \(403\): /); assert.ok(e.message.endsWith(NOTE)); return true; },
    );
  });

  it('a 403 that the transport throws as FIELD_FORBIDDEN gets the sentence too, and keeps its code', async () => {
    const thrown = Object.assign(new Error('FIELD_FORBIDDEN (403): {"error":{"type":"INVALID_PERMISSIONS"}}'), { code: 'FIELD_FORBIDDEN' });
    const auth = fakeAuth({ views: VIEWS, post: () => { throw thrown; } });
    await assert.rejects(
      () => new AirtableClient(auth).setViewCellWrap(APP, KANBAN, false),
      (e) => { assert.ok(e.message.startsWith('FIELD_FORBIDDEN (403)')); assert.ok(e.message.endsWith(NOTE)); assert.equal(e.code, 'FIELD_FORBIDDEN'); return true; },
    );
  });

  it('other failures are unchanged', async () => {
    const auth = fakeAuth({ views: VIEWS, post: () => json({ error: { type: 'INTERNAL' } }, 500) });
    await assert.rejects(
      () => wrap(new AirtableClient(auth), KANBAN, { shouldWrapCellValues: true }),
      (e) => { assert.match(e.message, /failed \(500\)/); assert.ok(!e.message.includes('2026-12-11')); return true; },
    );
    const auth2 = fakeAuth({ views: VIEWS, post: () => { throw new Error('socket hang up'); } });
    await assert.rejects(() => wrap(new AirtableClient(auth2), KANBAN, { shouldWrapCellValues: true }), { message: 'socket hang up' });
  });

  it('the description states what each parameter does and no longer opens with a known issue', () => {
    const src = toolSource('set_view_cell_wrap');
    assert.doesNotMatch(src, /Known issue/);
    assert.match(src, /shouldAutoWrapHeaders/);
    assert.match(src, /Grid views have no cell-wrap setting/);
    assert.match(src, /update_view_row_height/);
    assert.doesNotMatch(src, /required: \['appId', 'viewId', 'shouldWrapCellValues'\]/);
  });
});

describe('move_view_to_section: the retry gets no answer (follow-up to fix round F1, item 4)', () => {
  const refuse = { error: { type: 'FAILED_STATE_CHECK' } };
  const move = (client, id, index, section) => client.moveViewOrViewSection(APP, TBL, id, index, section);

  it('a retry that throws keeps the first refusal and says the view may or may not have been moved', async () => {
    const auth = fakeAuth({ sections: 2, post: (url, params, calls) => {
      if (posts({ calls }).length === 1) return json(refuse, 422);
      throw new Error('HTTP request exceeded 15s; upstream may be unresponsive');
    } });
    await assert.rejects(
      () => move(new AirtableClient(auth), 'viwA', 0, undefined),
      (e) => {
        assert.match(e.message, /^moveViewOrViewSection failed \(422\): .*FAILED_STATE_CHECK/);
        assert.match(e.message, /second try at index 2 got no answer/);
        assert.match(e.message, /may or may not have been moved to index 2/);
        assert.match(e.message, /HTTP request exceeded 15s/);
        return true;
      },
    );
    assert.equal(posts(auth).length, 2);
  });

  it('a retry answered with a 503 says the same; a retry answered with a 422 does not', async () => {
    const mk = (status) => fakeAuth({ sections: 1, post: (url, params, calls) => (posts({ calls }).length === 1 ? json(refuse, 422) : json({ error: { type: 'X' } }, status)) });
    await assert.rejects(() => move(new AirtableClient(mk(503)), 'viwA', 0, undefined), /may or may not have been moved to index 1/);
    await assert.rejects(
      () => move(new AirtableClient(mk(422)), 'viwA', 0, undefined),
      (e) => { assert.doesNotMatch(e.message, /may or may not/); assert.match(e.message, /second try at index 1 failed too/); return true; },
    );
  });
});
