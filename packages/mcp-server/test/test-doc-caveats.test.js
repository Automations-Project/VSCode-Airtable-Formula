// The three caveats of the 2026-12-13 rebuild are written once and must read the same wherever a user looks:
// the tool descriptions (src/index.js), the server README, the skill reference and the registry manifest.
// Backticks are ignored: the descriptions are plain text, the documents use code spans.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n').replace(/`/g, '').replace(/\\'/g, "'");
const PLACES = {
  'src/index.js': read('../src/index.js'),
  'README.md': read('../README.md'),
  'references/mcp-tools.md': read('../../extension/src/skills/airtable-formula/references/mcp-tools.md'),
  'server.json': read('../server.json'),
};

const CAV1 = 'The reply is { duplicated: [{ sourceRowId, newRowId }], failed, skippedAttachments? } (before version 2.7.4 duplicated was true, with count and rowIds).';
const CAV2 = "The copy is added where a new record lands: the request leaves out the position in the view and the select cell that Airtable's web app also sends, and this has not been tried against Airtable.";
const CAV3 = 'shouldWrapCellValues does not exist on grid views (refused before any request), was refused by Airtable on a gallery view in one test (2026-12-11), and was recorded working on a kanban or gallery view in April 2026; which view types accept it is not known.';

describe('the three caveats read the same everywhere', () => {
  for (const [label, text] of [['duplicate_records reply', CAV1], ['duplicate_records position and select cell', CAV2], ['set_view_cell_wrap view types', CAV3]]) {
    for (const [file, content] of Object.entries(PLACES)) {
      it(`${label}: ${file}`, () => assert.ok(content.includes(text), `${file} lacks: ${text}`));
    }
  }
});
