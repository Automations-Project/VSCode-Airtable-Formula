// validate_formula: Airtable answers an invalid formula with `FAILED_STATE_CHECK` and no reason.
// This adds what can be known without another call to Airtable: the offline linter's findings
// and the `{Field}` references that match no field of the table.
import { lintAirtableCode } from './lint.js';

const MAX_UNKNOWN_FIELDS = 20;
const MAX_DIAGNOSTICS_SHOWN = 10;

/**
 * Names (or ids) written as `{...}` in the formula that match no field of the table. Text inside
 * string literals is skipped; `{fldX}` and the stored `{column_value_fldX}` forms match by id;
 * a name matches exactly, ignoring spaces around it. Each unknown reference is listed once.
 * @param {string} formulaText
 * @param {{columns?: object[], fields?: object[]}} table
 * @returns {string[]}
 */
export function findUnknownFieldRefs(formulaText, table) {
  const columns = table?.columns || table?.fields || [];
  const known = new Set();
  for (const c of columns) {
    if (c?.id) known.add(c.id);
    if (typeof c?.name === 'string') known.add(c.name.trim());
  }
  const unknown = [];
  const text = String(formulaText ?? '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === '\\') i++;
    } else if (ch === '{') {
      const end = text.indexOf('}', i + 1);
      if (end < 0) break;
      const ref = text.slice(i + 1, end);
      i = end;
      const key = ref.trim().replace(/^column_value_(?=fld)/, '');
      if (key && !known.has(key) && !unknown.includes(ref.trim())) unknown.push(ref.trim());
      if (unknown.length >= MAX_UNKNOWN_FIELDS) break;
    }
  }
  return unknown;
}

/**
 * `client.validateFormula` plus, when the answer is "invalid", `diagnostics` (the bundled formula
 * linter, when it reports anything) and `unknownFields` (when the table can be read and some
 * reference matches no field). `valid`, `error`, `message` and the server's `details` stay as the
 * client returned them. A valid answer is returned untouched with no extra work or request.
 */
export async function validateFormulaWithReasons(client, appId, tableId, formulaText) {
  const result = await client.validateFormula(appId, tableId, formulaText);
  if (result.valid !== false) return result;

  try {
    const lint = lintAirtableCode({ language: 'formula', text: formulaText });
    if (lint.diagnostics.length > 0) {
      result.diagnostics = lint.diagnostics
        .slice(0, MAX_DIAGNOSTICS_SHOWN)
        .map(({ severity, line, column, message }) => ({ severity, line, column, message }));
    }
  } catch { /* the linter is a help, never a reason to fail the call */ }

  try {
    // Cached application read: the same call every table-scoped tool makes.
    const table = await client.resolveTable(appId, tableId);
    const unknownFields = findUnknownFieldRefs(formulaText, table);
    if (unknownFields.length > 0) result.unknownFields = unknownFields;
  } catch { /* table not readable: skip this part */ }

  return result;
}
