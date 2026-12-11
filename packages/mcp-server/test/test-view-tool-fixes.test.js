// View tools, benchmark 2026-12-11: create_view types (BUG 8), reorder_view_fields text (BUG 9),
// move_view_to_section (BUG 10) and set_view_cell_wrap (BUG 4). Nothing here talks to Airtable.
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

function fakeAuth({ sections = 1, post }) {
  const calls = [];
  const sectionIds = Array.from({ length: sections }, (_, i) => `vscSEC${i}`);
  const table = {
    id: TBL, name: 'T', columns: [], views: [{ id: 'viwFIRST' }],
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

describe('create_view: timeline and gantt (BUG 8)', () => {
  it('sends timeline as typed', async () => {
    const auth = fakeAuth({ post: () => json({ msg: 'SUCCESS', data: null }) });
    const client = new AirtableClient(auth);
    await client.createView(APP, TBL, { name: 'V', type: 'timeline', copyFromViewId: 'viwFIRST' });
    assert.equal(payloadOf(posts(auth)[0]).type, 'timeline');
  });

  for (const typed of ['gantt', 'Gantt', 'GANTT']) {
    it(`refuses "${typed}" before any request, with the exact text`, async () => {
      const auth = fakeAuth({ post: () => json({}) });
      const client = new AirtableClient(auth);
      await assert.rejects(
        () => client.createView(APP, TBL, { name: 'V', type: typed }),
        {
          message: 'Gantt views cannot be created by this tool yet: Airtable does not accept "gantt" as a view type in this request, and the request its web app sends for a Gantt view has not been recorded. Use type "timeline" for a timeline view.',
        },
      );
      assert.equal(auth.calls.length, 0, 'no request of any kind');
    });
  }

  it('the description and the schema document timeline and no longer list gantt', () => {
    const src = toolSource('create_view');
    assert.match(src, /"timeline"/);
    assert.doesNotMatch(src, /gantt/i, 'gantt is not offered as a type');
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

describe('set_view_cell_wrap (BUG 4)', () => {
  const SENTENCE = 'Airtable refused this request although it matches the one recorded from its web app in April 2026; the web app\'s request has probably changed since. This tool is currently not working on at least grid and gallery views.';

  it('a 403 answer carries the added sentence after the original error', async () => {
    const body = { error: { type: 'INVALID_PERMISSIONS', message: 'You are not permitted to perform this operation' } };
    const auth = fakeAuth({ post: () => json(body, 403) });
    const client = new AirtableClient(auth);
    await assert.rejects(
      () => client.setViewCellWrap(APP, 'viwTESTTESTTEST1', true),
      (e) => { assert.match(e.message, /^updateShouldWrapCellValues failed \(403\): /); assert.ok(e.message.endsWith(SENTENCE)); return true; },
    );
  });

  it('a 403 that the transport throws as FIELD_FORBIDDEN gets the sentence too, and keeps its code', async () => {
    const thrown = Object.assign(new Error('FIELD_FORBIDDEN (403): {"error":{"type":"INVALID_PERMISSIONS"}}'), { code: 'FIELD_FORBIDDEN' });
    const auth = fakeAuth({ post: () => { throw thrown; } });
    const client = new AirtableClient(auth);
    await assert.rejects(
      () => client.setViewCellWrap(APP, 'viwTESTTESTTEST1', false),
      (e) => { assert.ok(e.message.startsWith('FIELD_FORBIDDEN (403)')); assert.ok(e.message.endsWith(SENTENCE)); assert.equal(e.code, 'FIELD_FORBIDDEN'); return true; },
    );
  });

  it('other failures are unchanged', async () => {
    const auth = fakeAuth({ post: () => json({ error: { type: 'INTERNAL' } }, 500) });
    const client = new AirtableClient(auth);
    await assert.rejects(
      () => client.setViewCellWrap(APP, 'viwTESTTESTTEST1', true),
      (e) => { assert.match(e.message, /failed \(500\)/); assert.ok(!e.message.includes('April 2026')); return true; },
    );
    const auth2 = fakeAuth({ post: () => { throw new Error('socket hang up'); } });
    await assert.rejects(() => new AirtableClient(auth2).setViewCellWrap(APP, 'viwTESTTESTTEST1', true), { message: 'socket hang up' });
  });

  it('a 200 is unchanged and the request is the recorded one', async () => {
    const auth = fakeAuth({ post: () => json({ msg: 'SUCCESS', data: null }) });
    const client = new AirtableClient(auth);
    const r = await client.setViewCellWrap(APP, 'viwTESTTESTTEST1', true);
    assert.deepEqual(r, { msg: 'SUCCESS', data: null });
    assert.ok(posts(auth)[0].url.endsWith('/view/viwTESTTESTTEST1/updateShouldWrapCellValues'));
    assert.deepEqual(payloadOf(posts(auth)[0]), { shouldWrapCellValues: true });
  });

  it('the description starts with the known issue', () => {
    const src = toolSource('set_view_cell_wrap');
    assert.match(src, /description: 'Known issue \(2026-12\): Airtable currently refuses this request \(HTTP 403\) on at least grid and gallery views\./);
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
