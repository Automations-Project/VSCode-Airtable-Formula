// Minor items of the 2026-12-11 benchmark: apply_record_template wording, sync_base same-base
// refusal, manage_tools totals. The tool handlers are not exported, so wording is checked against
// the source text of src/index.js; behaviour is checked through the exported functions.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
function toolSource(name) {
  const start = SRC.indexOf(`    name: '${name}',`);
  assert.ok(start > 0, `tool ${name} is defined`);
  const next = SRC.indexOf('\n  {\n    name: ', start);
  return SRC.slice(start, next > 0 ? next : start + 4000);
}
function handlerSource(name) {
  const start = SRC.indexOf(`  async ${name}(`);
  assert.ok(start > 0, `handler ${name} exists`);
  return SRC.slice(start, SRC.indexOf('\n  },\n', start));
}

describe('apply_record_template', () => {
  it('no longer claims to return the new record, and the reply says why there is no id', () => {
    const def = toolSource('apply_record_template');
    assert.doesNotMatch(def, /Returns the new record data/);
    assert.match(def, /does not return the id of the new record/);
    assert.match(def, /query_records/);
    const h = handlerSource('apply_record_template');
    assert.match(h, /applied: true, templateId, note: /);
    assert.match(h, /does not return the new record\\'s id/);
    assert.match(h, /query_records/);
  });
});

describe('manage_tools: counts and the always-on manage_tools itself', () => {
  const h = handlerSource('manage_tools');
  it('every reply that reports a total carries the same note, and the counts are unchanged', () => {
    assert.match(SRC, /const MANAGE_TOOLS_COUNT_NOTE =\n\s*`The counts cover the \$\{Object\.keys\(TOOL_CATEGORIES\)\.length\} tools that profiles can turn on and off; manage_tools itself is always available and is not counted\.`;/);
    assert.equal((h.match(/countNote: MANAGE_TOOLS_COUNT_NOTE/g) || []).length, 3, 'list_profiles, switch_profile, get_tool_status');
    assert.match(h, /totalTools: Object\.keys\(TOOL_CATEGORIES\)\.length/);
    assert.match(h, /total: Object\.keys\(TOOL_CATEGORIES\)\.length,/);
  });
  it('the number in the note is the real number of categorised tools', async () => {
    const { TOOL_CATEGORIES } = await import('../src/tool-config.js');
    assert.equal(Object.keys(TOOL_CATEGORIES).length, 73);
    assert.equal('manage_tools' in TOOL_CATEGORIES, false);
  });
});
