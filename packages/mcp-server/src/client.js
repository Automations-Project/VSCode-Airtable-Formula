import { SchemaCache } from './cache.js';
import { formulaRefsToIds } from './formula-refs.js';
import { isColumnVisible } from './column-visibility.js';
import { needsDateNormalization, normalizeDateCellValue, isDateColumn, prepareCells, isDefiniteRefusal, isUncertainStatus } from './record-cells.js';
import { randomBytes, createHash } from 'node:crypto';

/**
 * Generate an Airtable-style filter ID: "flt" + 14 base62 characters.
 * Airtable's internal API requires every filter object (leaf and nested group)
 * to carry a unique `id` field with this format.
 */
function generateFilterId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(14);
  let id = 'flt';
  for (let i = 0; i < 14; i++) {
    id += chars[bytes[i] % chars.length];
  }
  return id;
}

/**
 * Recursively inject missing `id` fields into a filterSet array.
 * Handles leaf filters ({ columnId, operator, value }) and
 * nested groups ({ type: "nested", conjunction, filterSet: [...] }).
 */
function ensureFilterIds(filterSet) {
  if (!Array.isArray(filterSet)) return filterSet;
  return filterSet.map(filter => {
    const f = { ...filter };
    if (!f.id) f.id = generateFilterId();
    if (f.type === 'nested' && Array.isArray(f.filterSet)) {
      f.filterSet = ensureFilterIds(f.filterSet);
    }
    return f;
  });
}

/**
 * Map user-friendly operator names to Airtable internal API operators.
 * Verified against captured UI traffic (2026-04-17): for text and singleSelect
 * fields, the UI sends "=" / "!=" — not "is" / "isNot" / "isAnyOf".
 *
 * Leaves nested groups and already-correct operators untouched.
 */
function normalizeFilterOperator(op) {
  if (op === 'is') return '=';
  if (op === 'isNot') return '!=';
  return op;
}

/**
 * Walk the filterSet and throw a descriptive Error if any leaf filter uses
 * `isEmpty` / `isNotEmpty` against a linked-record (foreignKey) field. The
 * internal API rejects those operators on foreignKey with `422 FAILED_STATE_CHECK`
 * and no workaround is available client-side beyond a transitive helper formula.
 */
function assertNoForeignKeyEmptiness(filterSet, fieldsById) {
  if (!Array.isArray(filterSet)) return;
  for (const filter of filterSet) {
    if (filter.type === 'nested' && Array.isArray(filter.filterSet)) {
      assertNoForeignKeyEmptiness(filter.filterSet, fieldsById);
      continue;
    }
    const op = filter.operator;
    if (op !== 'isEmpty' && op !== 'isNotEmpty') continue;
    const field = fieldsById[filter.columnId];
    if (field?.type === 'foreignKey') {
      throw new Error(
        `Airtable's internal API does not support "${op}" on linked-record fields ` +
        `(field "${field.name || filter.columnId}", id ${filter.columnId}). ` +
        `Workaround: create a helper formula field (e.g. \`IF(LEN({Linked} & "")>0,"yes","")\`) ` +
        `and filter on that helper with "=" / "!=".`,
      );
    }
  }
}

/**
 * Build a more useful Error for a failed filter mutation. Airtable returns
 * `{"error": {"type": "FAILED_STATE_CHECK"}}` with no further detail — we
 * inspect the just-sent payload to surface the most likely culprit
 * (operator/field-type mismatch, nesting depth, etc.) and attach the upstream
 * status + body so callers can still see the raw response.
 */
function enrichFilterError(status, body, payload) {
  let parsed;
  try { parsed = body ? JSON.parse(body) : null; } catch { /* keep raw */ }
  const errType = parsed?.error?.type;
  const reasons = [];
  const filterSet = payload?.filterSet;
  if (Array.isArray(filterSet)) {
    const depth = nestingDepth(filterSet);
    if (depth > 2) {
      reasons.push(
        `Nested filter depth is ${depth}; the internal API only accepts up to 2 ` +
        `(top conjunction + one nested layer). Flatten by repeating shared conditions ` +
        `inside each leaf group (user report 2026-04-30 §2.4).`,
      );
    }
    walkLeaves(filterSet, leaf => {
      if (leaf.operator === 'isEmpty' || leaf.operator === 'isNotEmpty') {
        reasons.push(
          `Leaf filter uses "${leaf.operator}" on field ${leaf.columnId}. If this is a ` +
          `linked-record / lookup / rollup field, the internal API may reject it; ` +
          `text and formula(text) fields are auto-rewritten to "=" / "!=" "" by this client.`,
        );
      }
    });
  }
  const summary = reasons.length
    ? `\n  Likely causes:\n    - ${reasons.join('\n    - ')}`
    : '';
  return new Error(
    `updateViewFilters failed (${status}${errType ? ' ' + errType : ''}): ${body || '(empty body)'}` + summary,
  );
}

function nestingDepth(filterSet, current = 1) {
  if (!Array.isArray(filterSet)) return current;
  let max = current;
  for (const f of filterSet) {
    if (f.type === 'nested' && Array.isArray(f.filterSet)) {
      max = Math.max(max, nestingDepth(f.filterSet, current + 1));
    }
  }
  return max;
}

/**
 * Merge a partial fieldId → targetPosition map with the current ordered field
 * list and return a complete `fieldId → finalPosition` map covering every
 * field in `currentOrder`. Moved fields are applied in ascending target-order
 * so multiple moves with overlapping positions resolve deterministically.
 */
function mergePartialFieldOrder(currentOrder, partial) {
  const primaryColumnId = currentOrder[0];
  // Primary column is immovable — never displace it from index 0
  const movedIds = Object.keys(partial).filter(id => id !== primaryColumnId && currentOrder.includes(id));
  const remaining = currentOrder.filter(id => !movedIds.includes(id)); // primaryColumnId is always first
  const moves = movedIds
    .map(id => ({ id, target: Number(partial[id]) }))
    .filter(m => Number.isFinite(m.target))
    .sort((a, b) => a.target - b.target);

  const result = remaining.slice();
  for (const { id, target } of moves) {
    // Clamp to [1, result.length] — index 0 is locked to the primary column
    const insertAt = Math.max(1, Math.min(target, result.length));
    result.splice(insertAt, 0, id);
  }
  const indices = {};
  for (let i = 0; i < result.length; i++) indices[result[i]] = i;
  return indices;
}

function walkLeaves(filterSet, fn) {
  if (!Array.isArray(filterSet)) return;
  for (const f of filterSet) {
    if (f.type === 'nested' && Array.isArray(f.filterSet)) walkLeaves(f.filterSet, fn);
    else if (f.columnId) fn(f);
  }
}

/**
 * Field types where Airtable's internal filter API rejects `isEmpty` / `isNotEmpty`
 * with `422 FAILED_STATE_CHECK` even though docs claim support. For these we
 * rewrite to `=` / `!=` against the empty string, which the UI uses internally
 * for the same semantics. Verified against capture 2026-04-17 + user report
 * 2026-04-30 (MCP_FEATURE_REQUESTS — §2.1 text, §2.2 formula(text)).
 */
const EMPTINESS_REWRITE_TYPES = new Set(['text', 'formula', 'lookup', 'rollup']);

function isTextResultType(field) {
  if (!field) return false;
  if (field.type === 'text') return true;
  // Formula / lookup / rollup expose their cell result type via typeOptions.resultType
  // (verified 2026-04-17). When unknown we still try the rewrite — if the result
  // is numeric, Airtable accepts `=` `""` semantically as "is empty" too.
  const result = field?.typeOptions?.resultType;
  if (EMPTINESS_REWRITE_TYPES.has(field.type)) return result === undefined || result === 'text';
  return false;
}

/**
 * Type-aware second pass: walk the filterSet (post static normalization) and
 * rewrite `isEmpty` / `isNotEmpty` to the equivalent `=`/`!=` `""` form on
 * field types where the internal API rejects the documented operators.
 *
 * `fieldsById` is a `{ [fieldId]: { type, typeOptions } }` map — built once
 * by the caller from the table schema.
 */
function normalizeEmptinessByFieldType(filterSet, fieldsById) {
  if (!Array.isArray(filterSet)) return filterSet;
  return filterSet.map(filter => {
    if (filter.type === 'nested' && Array.isArray(filter.filterSet)) {
      return { ...filter, filterSet: normalizeEmptinessByFieldType(filter.filterSet, fieldsById) };
    }
    if (!filter.operator || !filter.columnId) return filter;
    const field = fieldsById[filter.columnId];
    if (!field || !isTextResultType(field)) return filter;
    if (filter.operator === 'isEmpty') {
      return { ...filter, operator: '=', value: '' };
    }
    if (filter.operator === 'isNotEmpty') {
      return { ...filter, operator: '!=', value: '' };
    }
    return filter;
  });
}

function normalizeFilterSet(filterSet) {
  if (!Array.isArray(filterSet)) return filterSet;
  return filterSet.map(filter => {
    if (filter.type === 'nested' && Array.isArray(filter.filterSet)) {
      return { ...filter, filterSet: normalizeFilterSet(filter.filterSet) };
    }
    if (!filter.operator) return filter;
    const next = { ...filter, operator: normalizeFilterOperator(filter.operator) };
    // isAnyOf with a single scalar or single-element array collapses to "=" with scalar value
    if (filter.operator === 'isAnyOf' && filter.value !== undefined) {
      if (Array.isArray(filter.value) && filter.value.length === 1) {
        next.operator = '=';
        next.value = filter.value[0];
      } else if (!Array.isArray(filter.value)) {
        next.operator = '=';
      }
    }
    return next;
  });
}

/**
 * Normalize user-friendly field types to Airtable's internal API shape.
 * Verified against captured UI traffic (2026-04-17):
 *   URL      → type: "text",  typeOptions: { validatorName: "url" }
 *   Email    → type: "text",  typeOptions: { validatorName: "email" }
 *   Phone    → type: "text",  typeOptions: { validatorName: "phoneNumber" }
 *   DateTime → type: "date",  typeOptions: { isDateTime: true, dateFormat, timeFormat, timeZone, shouldDisplayTimeZone }
 *             Note: dateFormat/timeFormat are FLAT STRINGS ("Local", "24hour"), not { name: "..." } as in the public REST API.
 *
 * Users who pass the canonical internal type ("text" / "date") get their typeOptions passed through.
 */

/**
 * Generate an Airtable-style choice ID: "sel" + 14 base62 characters.
 * Verified format: the internal API rejects IDs shorter than this (VALIDATION_FAILED).
 */
function generateChoiceId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(14);
  let id = 'sel';
  for (let i = 0; i < 14; i++) {
    id += chars[bytes[i] % chars.length];
  }
  return id;
}

/**
 * Normalize a choices value from caller-friendly array form to the object form
 * the internal API requires.
 *
 * Caller may pass:
 *   Array:  [{ name, color }]              → new choice, ID generated
 *           [{ id: "selXXX", name, color }] → existing choice, ID preserved
 * Internal: { selXXX: { name, color } }    → already correct, returned as-is
 *
 * Verified: the internal API rejects array format with VALIDATION_FAILED.
 * Verified: choice IDs must be "sel" + 14 alphanumeric characters.
 */
function normalizeChoices(choices) {
  if (!choices) return choices;
  if (!Array.isArray(choices)) {
    // Already object-keyed — ensure each value includes its own id (required by internal API).
    const result = {};
    for (const [key, val] of Object.entries(choices)) {
      result[key] = { id: key, ...val };
    }
    return result;
  }
  // Array form: generate IDs for new choices, preserve existing ids.
  const result = {};
  for (const { id, name, color, ...rest } of choices) {
    const key = id || generateChoiceId();
    result[key] = { id: key, name, ...(color ? { color } : {}), ...rest };
  }
  return result;
}

function normalizeFieldType(type, typeOptions = {}) {
  let opts = typeOptions || {};
  // Downloaded/stored formulas carry {column_value_fldXXX} refs; the write API only
  // accepts {fldXXX} or {Field Name}. Normalize here so every create/update path
  // (formula, rollup) round-trips regardless of which form the caller supplies.
  if (typeof opts.formulaText === 'string') {
    opts = { ...opts, formulaText: formulaRefsToIds(opts.formulaText) };
  }

  if (type === 'url' || type === 'URL') {
    return { type: 'text', typeOptions: { validatorName: 'url', ...opts } };
  }
  if (type === 'email' || type === 'Email') {
    return { type: 'text', typeOptions: { validatorName: 'email', ...opts } };
  }
  if (type === 'phone' || type === 'phoneNumber' || type === 'Phone') {
    return { type: 'text', typeOptions: { validatorName: 'phoneNumber', ...opts } };
  }
  if (type === 'dateTime' || type === 'datetime' || type === 'DateTime') {
    return {
      type: 'date',
      typeOptions: {
        isDateTime: true,
        dateFormat: normalizeDateFormat(opts.dateFormat, 'Local'),
        timeFormat: flattenFormatOption(opts.timeFormat, '24hour'),
        timeZone: opts.timeZone || 'UTC',
        shouldDisplayTimeZone: opts.shouldDisplayTimeZone !== undefined ? opts.shouldDisplayTimeZone : true,
      },
    };
  }
  // date type — if isDateTime is true, normalize format options the same way
  if (type === 'date' && opts.isDateTime) {
    return {
      type: 'date',
      typeOptions: {
        ...opts,
        dateFormat: normalizeDateFormat(opts.dateFormat, 'Local'),
        timeFormat: flattenFormatOption(opts.timeFormat, '24hour'),
      },
    };
  }
  // plain date (no time): only the format the caller gave is touched, nothing is added
  if (type === 'date' && opts.dateFormat !== undefined) {
    return { type: 'date', typeOptions: { ...opts, dateFormat: normalizeDateFormat(opts.dateFormat, opts.dateFormat) } };
  }
  // "multipleSelects" is the public/REST API name; internal API uses "multiSelect" (no "s").
  // Internal API requires: choices as keyed object with id inside each value, choiceOrder array,
  // disableColors bool. default (array of IDs) lives OUTSIDE typeOptions at the payload root.
  if (type === 'multipleSelects' || type === 'multiSelect') {
    const { default: defaultVal, choices, choiceOrder: inputOrder, disableColors, ...restOpts } = opts;
    const normalizedChoices = choices ? normalizeChoices(choices) : null;
    const order = inputOrder || (normalizedChoices ? Object.keys(normalizedChoices) : null);
    const typeOpts = { ...restOpts };
    if (normalizedChoices) typeOpts.choices = normalizedChoices;
    if (order) typeOpts.choiceOrder = order;
    typeOpts.disableColors = disableColors !== undefined ? disableColors : false;
    const result = { type: 'multiSelect', typeOptions: typeOpts };
    if (defaultVal !== undefined) result.default = defaultVal;
    return result;
  }
  // Rollup and lookup use different key names in the internal API vs the public REST API.
  // Translate the public names (fieldIdInLinkedTable, recordLinkFieldId) to the internal
  // names (foreignTableRollupColumnId, relationColumnId) so callers can use either vocabulary.
  // formulaText is required for rollup; relationColumnId + foreignTableRollupColumnId for lookup.
  if (type === 'rollup' || type === 'lookup') {
    const translated = { ...opts };
    if (opts.recordLinkFieldId !== undefined && opts.relationColumnId === undefined) {
      translated.relationColumnId = opts.recordLinkFieldId;
      delete translated.recordLinkFieldId;
    }
    if (opts.fieldIdInLinkedTable !== undefined && opts.foreignTableRollupColumnId === undefined) {
      translated.foreignTableRollupColumnId = opts.fieldIdInLinkedTable;
      delete translated.fieldIdInLinkedTable;
    }
    return { type, typeOptions: translated };
  }
  // "singleSelect" is the public/REST API name; internal API uses "select".
  // Internal API requires: choices as keyed object with id inside each value, choiceOrder array,
  // disableColors bool. default (single ID string) lives OUTSIDE typeOptions at the payload root.
  if (type === 'singleSelect' || type === 'select') {
    const { default: defaultVal, choices, choiceOrder: inputOrder, disableColors, ...restOpts } = opts;
    const normalizedChoices = choices ? normalizeChoices(choices) : null;
    const order = inputOrder || (normalizedChoices ? Object.keys(normalizedChoices) : null);
    const typeOpts = { ...restOpts };
    if (normalizedChoices) typeOpts.choices = normalizedChoices;
    if (order) typeOpts.choiceOrder = order;
    typeOpts.disableColors = disableColors !== undefined ? disableColors : false;
    const result = { type: 'select', typeOptions: typeOpts };
    if (defaultVal !== undefined) result.default = defaultVal;
    return result;
  }
  return { type, typeOptions: opts };
}

/** Accept either "Local"/"iso"/"friendly" (flat string, what internal API expects)
 *  or the public REST shape { name: "iso" } and flatten. */
function flattenFormatOption(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && typeof value.name === 'string') return value.name;
  return fallback;
}

// set_view_cell_wrap: updateShouldWrapCellValues was recorded working in April 2026 (kanban or gallery). A grid view
// has no such setting (the web app, recorded 2026-12-13, wraps a grid's text through row height and its header row
// through updateShouldAutoWrapHeaders), which is why Airtable answers 403 there.
const CELL_WRAP_403_NOTE = 'Airtable refused this setting for this view. It does not exist on grid views, was refused on a gallery view in a test on 2026-12-11, and was recorded working in April 2026 on a kanban or gallery view.';
const CELL_WRAP_GRID_REFUSAL = 'Grid views have no cell-wrap setting in Airtable. Cell text wraps when rows are taller: use update_view_row_height. To wrap the header row, pass shouldAutoWrapHeaders.';
const CELL_WRAP_NEITHER = 'Pass shouldWrapCellValues, shouldAutoWrapHeaders, or both.';
// Both parameters on a grid view: the header setting exists there, the cell-wrap one does not.
const CELL_WRAP_GRID_WITH_HEADERS = 'shouldAutoWrapHeaders was applied. shouldWrapCellValues was not sent: grid views have no cell-wrap setting in Airtable. Cell text wraps when rows are taller: use update_view_row_height.';

// A Gantt view is created with the ordinary view/create and the internal type "block" (recorded 2026-12-13).
const GANTT_NOTE = 'The view is created. Airtable stores a Gantt view as type "block" (that is what list_views shows), and this tool cannot configure it: choose its start and end date fields in Airtable itself.';

/** Most dependents listed in one refusal; the rest are counted (`dependentsOmitted`). */
const MAX_DEPENDENTS = 50;

/** Keep the small scalar keys of one entry of the server's `dependents` list; never a nested graph. */
function slimDependent(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (typeof v === 'string') out[k] = v.length > 200 ? `${v.slice(0, 200)}...` : v;
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Airtable accepts only its own spellings of a date format ("ISO" works, "iso" is a 422
 * "The options are not valid"). Match case-insensitively and send the stored spelling.
 * "Local", "ISO" and "Friendly" are seen in recorded data; "US" and "European" are NOT
 * recorded anywhere: they follow the same pattern and are unverified. Anything else is sent as typed.
 */
const DATE_FORMAT_SPELLINGS = { local: 'Local', friendly: 'Friendly', iso: 'ISO', us: 'US', european: 'European' };
function normalizeDateFormat(value, fallback) {
  const flat = flattenFormatOption(value, fallback);
  if (typeof flat !== 'string') return flat;
  return Object.hasOwn(DATE_FORMAT_SPELLINGS, flat.toLowerCase()) ? DATE_FORMAT_SPELLINGS[flat.toLowerCase()] : flat;
}

/** The options Airtable accepts for a rating field created with none (the working call: max 5, star, yellow). */
const RATING_DEFAULTS = { max: 5, icon: 'star', color: 'yellow' };

/**
 * Summarize the refusal details of a failed column destroy (SCHEMA_DEPENDENCIES_VALIDATION_FAILED).
 * The details hold the server's whole dependency graph (hundreds of edges across the base), so the
 * result is only what a caller can act on: { dependents, dependentCount, dependentsOmitted?, edgeCounts? }.
 *
 *  - When the details carry a `dependents` array (found by key at the top level, never by position) the
 *    entries come from it, reduced to their small scalar keys, at most `max` of them.
 *  - Otherwise the edges of this field are read in the shape recorded from a real refusal
 *    ({ source: { modelId, modelClassName }, destination: { modelId, modelClassName }, edgeType }):
 *    the column destinations become dependents ({ kind: 'field', id, edgeType }) and every edge is
 *    counted per edgeType in `edgeCounts`. Edges to views (viewVisibleColumn and the like) exist for
 *    nearly every field, so they are only counted, never listed.
 */
function summarizeFieldDependencies(details, fieldId, max = MAX_DEPENDENTS) {
  const given = Array.isArray(details?.dependents) ? details.dependents : [];
  if (given.length > 0) {
    const slim = given.map(slimDependent).filter(Boolean);
    const out = { dependents: slim.slice(0, max), dependentCount: slim.length };
    if (slim.length > max) out.dependentsOmitted = slim.length - max;
    return out;
  }
  const edges = details?.applicationDependencyGraphEdgesBySourceObjectId?.[fieldId];
  if (!Array.isArray(edges) || edges.length === 0) return { dependents: [], dependentCount: 0 };
  const edgeCounts = {};
  const seen = new Map();
  for (const edge of edges) {
    const edgeType = typeof edge?.edgeType === 'string' ? edge.edgeType : 'unknown';
    edgeCounts[edgeType] = (edgeCounts[edgeType] || 0) + 1;
    const id = edge?.destination?.modelId;
    const cls = String(edge?.destination?.modelClassName || '').toLowerCase();
    if (typeof id === 'string' && id !== fieldId && !seen.has(id) && (cls === 'column' || id.startsWith('fld'))) {
      seen.set(id, { kind: 'field', id, edgeType });
    }
  }
  const all = [...seen.values()];
  const out = { dependents: all.slice(0, max), dependentCount: all.length, edgeCounts };
  if (all.length > max) out.dependentsOmitted = all.length - max;
  return out;
}

/**
 * The text of a delete_fields reply without `debug`: counts, the failed entries, the hint. One entry per
 * refused field is still big when 100 fields are refused, so past MAX_REFUSED_WITH_LISTS failures the JSON is
 * written without indentation (about a third smaller).
 * @param {{succeeded: object[], failed: object[], hint?: string}} result  what `deleteFields` returned
 * @param {number} total  how many fields the call named
 * @returns {string}
 */
export function deleteFieldsReplyText(result, total) {
  const summary = {
    succeeded: result.succeeded.length,
    failed: result.failed.length,
    total,
    ...(result.failed.length > 0 ? { failures: result.failed } : {}),
    ...(result.hint ? { hint: result.hint } : {}),
  };
  return JSON.stringify(summary, null, result.failed.length > MAX_REFUSED_WITH_LISTS ? undefined : 2);
}

/** What force: true does, in one plain sentence (the same promise the tool descriptions make, no more). */
/** Dependents listed per field when several fields are refused in one delete_fields call. */
const MAX_ENTRY_DEPENDENTS = 5;
/** Only this many refused fields of one delete_fields call carry a dependents list; the others carry dependentCount only. */
const MAX_REFUSED_WITH_LISTS = 20;
const SHORT_DEPENDENCY_ERROR = 'Field has schema dependencies; force=false';
const FORCE_DELETE_HINT_MANY = 'Fields listed with dependents were refused because other objects depend on them; force: true deletes such fields anyway (the dependents are not deleted and may stop working or show errors).';
const FORCE_DELETE_HINT = 'force: true deletes the field anyway; the dependents are not deleted and may stop working or show errors.';
const DEPENDENCY_REFUSAL_REASON = 'Airtable refused to delete this field because other objects depend on it (SCHEMA_DEPENDENCIES_VALIDATION_FAILED).';

/**
 * Airtable Internal API Client.
 *
 * Endpoint names verified against real captured traffic (2026-03-20):
 *   column/{id}/create       — create field (form-encoded, secretSocketId)
 *   column/{id}/destroy      — delete field (NOT /delete)
 *   column/{id}/updateConfig — update field config (flat payload, NOT wrapped in config)
 *   column/{id}/updateName   — rename field (NOT /rename)
 *   view/{id}/create         — create view
 *   view/{id}/updateFilters  — update view filters
 *   view/{id}/showOrHideAllColumns — toggle all columns visibility
 *   table/{id}/getUnsavedColumnConfigResultType — validate formula before saving
 */

/** Valid Airtable ID format: 3-letter prefix + alphanumeric. Prevents path traversal. */
const AIRTABLE_ID_RE = /^[a-z]{3}[A-Za-z0-9]+$/;

function assertAirtableId(id, label = 'id') {
  if (typeof id !== 'string' || !AIRTABLE_ID_RE.test(id)) {
    throw new Error(`Invalid ${label}: "${id}". Expected an Airtable-style ID (e.g., appXXX, tblXXX, fldXXX).`);
  }
}

/** Most skipped-attachment entries reported per duplicated record. */
const DUPLICATE_SKIPPED_CAP = 20;

export class AirtableClient {
  constructor(auth) {
    this.auth = auth;
    this.cache = new SchemaCache();
  }

  // ─── Read Operations ──────────────────────────────────────────

  async getApplicationData(appId) {
    assertAirtableId(appId, 'appId');
    const cached = this.cache.getFull(appId);
    if (cached) return cached;

    const params = new URLSearchParams({
      stringifiedObjectParams: JSON.stringify({
        includeDataForTableIds: null,
        includeDataForViewIds: null,
        shouldIncludeSchemaChecksum: false,
      }),
      requestId: this._genRequestId(),
    });
    const url = `https://airtable.com/v0.3/application/${appId}/read?${params}`;
    // Use a generous timeout — full-base responses can exceed 1MB on large bases.
    const res = await this.auth.get(url, appId, { evalTimeoutMs: 60_000 });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`getApplicationData failed (${res.status}): ${text}`);
    }
    const data = await res.json();
    this.cache.setFull(appId, data);
    return data;
  }

  /**
   * Fetch schema data for a single table using includeDataForTableIds.
   * Dramatically reduces response size on large bases (avoids downloading all tables).
   * Falls back to caching full data if the endpoint returns all tables anyway.
   */
  async getApplicationDataForTable(appId, tableId) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');

    const cachedTable = this.cache.getTable(appId, tableId);
    if (cachedTable) return cachedTable;

    // Also accept a warm full-cache hit — no extra fetch needed.
    const cachedFull = this.cache.getFull(appId);
    if (cachedFull) return cachedFull;

    const params = new URLSearchParams({
      stringifiedObjectParams: JSON.stringify({
        includeDataForTableIds: [tableId],
        includeDataForViewIds: null,
        shouldIncludeSchemaChecksum: false,
      }),
      requestId: this._genRequestId(),
    });
    const url = `https://airtable.com/v0.3/application/${appId}/read?${params}`;
    const res = await this.auth.get(url, appId, { evalTimeoutMs: 60_000 });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`getApplicationDataForTable failed (${res.status}): ${text}`);
    }
    const data = await res.json();
    const tables = data?.data?.tableSchemas || data?.data?.tables || [];

    if (tables.length === 1 && tables[0].id === tableId) {
      // Targeted response — cache per-table only (don't pollute the full cache).
      this.cache.setTable(appId, tableId, data);
    } else {
      // Endpoint returned the full base (no server-side filtering) — cache as full.
      this.cache.setFull(appId, data);
    }
    return data;
  }

  async getScaffoldingData(appId) {
    assertAirtableId(appId, 'appId');
    const cached = this.cache.getScaffolding(appId);
    if (cached) return cached;

    const url = `https://airtable.com/v0.3/${appId}/getApplicationScaffoldingData`;
    const res = await this.auth.get(url, appId);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`getScaffoldingData failed (${res.status}): ${text}`);
    }
    const data = await res.json();
    this.cache.setScaffolding(appId, data);
    return data;
  }

  // Normalizes the data block from getScaffoldingData into a flat table array.
  // The scaffolding endpoint (getApplicationScaffoldingData) returns tableById +
  // visibleTableOrder at the TOP level (no `.data` wrapper) — unlike getApplicationData,
  // which nests under `.data`. Accept either shape so callers can pass the raw response.
  // Guards every candidate with a length check — empty arrays are truthy and would
  // short-circuit the chain before reaching tableById.
  parseScaffoldingTables(d) {
    d = d?.data ?? d;
    const order = (d?.visibleTableOrder?.length > 0 && d.visibleTableOrder) ||
      (d?.tableOrder?.length > 0 && d.tableOrder);
    return (d?.tableSchemas?.length > 0 && d.tableSchemas) ||
      (d?.tables?.length > 0 && d.tables) ||
      (order && order.map(id => {
        const t = d?.tableById?.[id] || d?.tableDatas?.[id] || {};
        return { id, name: t.name || id };
      })) ||
      Object.values(d?.tableById || {});
  }

  async getUserProperties() {
    const res = await this.auth.get('https://airtable.com/v0.3/getUserProperties');
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`getUserProperties failed (${res.status}): ${text}`);
    }
    return res.json();
  }

  // ─── Schema Resolution Helpers ────────────────────────────────

  async resolveTable(appId, tableIdOrName) {
    // When caller passes a table ID we can do a targeted single-table fetch,
    // avoiding a full-base download on large bases.
    const data = tableIdOrName.startsWith('tbl')
      ? await this.getApplicationDataForTable(appId, tableIdOrName)
      : await this.getApplicationData(appId);
    const tables = data?.data?.tableSchemas || data?.data?.tables || [];

    // Exact ID match is always unambiguous.
    const byId = tables.find(t => t.id === tableIdOrName);
    if (byId) return byId;

    // Name lookup: collect all matches and reject ambiguous results instead
    // of silently returning the first one.
    const byName = tables.filter(t => t.name === tableIdOrName);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      const matches = byName.map(t => `${t.name} (${t.id})`).join(', ');
      throw new Error(
        `Ambiguous table name "${tableIdOrName}" \u2014 ${byName.length} tables share this name: ${matches}. ` +
        `Use the table ID to disambiguate.`
      );
    }

    const available = tables.map(t => `${t.name} (${t.id})`).join(', ');
    throw new Error(`Table "${tableIdOrName}" not found. Available: ${available}`);
  }

  async resolveField(appId, fieldId) {
    const data = await this.getApplicationData(appId);
    const tables = data?.data?.tableSchemas || data?.data?.tables || [];
    // Field IDs are globally unique within a base, so an ID-based lookup can't
    // be ambiguous. Return the first (and only) match.
    for (const table of tables) {
      const fields = table.columns || table.fields || [];
      const field = fields.find(f => f.id === fieldId);
      if (field) return { field, table };
    }
    throw new Error(`Field "${fieldId}" not found in any table of app ${appId}`);
  }

  // ─── Mutation Helpers ─────────────────────────────────────────

  /**
   * Build standard mutation params with stringifiedObjectParams,
   * requestId, and secretSocketId (when available).
   */
  _mutationParams(payload, appId) {
    const params = {
      stringifiedObjectParams: JSON.stringify(payload),
      requestId: this._genRequestId(),
    };
    const socketId = this.auth.getSecretSocketId(appId);
    if (socketId) {
      params.secretSocketId = socketId;
    }
    return params;
  }

  // ─── Field Mutations ──────────────────────────────────────────

  /**
   * Create a new field in a table.
   * Verified payload shape: { tableId, name, config: { type, typeOptions }, description?, activeViewId?, afterOverallColumnIndex?, origin? }
   */
  async createField(appId, tableId, fieldConfig) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    const columnId = 'fld' + this._genRandomId();
    const url = `https://airtable.com/v0.3/column/${columnId}/create`;

    const normalized = normalizeFieldType(fieldConfig.type, fieldConfig.typeOptions);

    const config = { type: normalized.type };
    if (normalized.default !== undefined) config.default = normalized.default;
    // A rating with no options is rejected (422); the keys the caller gave win over the defaults.
    if (normalized.type === 'rating') {
      normalized.typeOptions = { ...RATING_DEFAULTS, ...normalized.typeOptions };
    }
    if (normalized.typeOptions && Object.keys(normalized.typeOptions).length > 0) {
      config.typeOptions = normalized.typeOptions;
    }

    const payload = {
      tableId,
      name: fieldConfig.name,
      config,
    };

    if (fieldConfig.description) {
      payload.description = fieldConfig.description;
    }
    if (fieldConfig.insertAfterFieldId) {
      payload.afterOverallColumnIndex = fieldConfig.insertAfterFieldId;
    }

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`createField failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    const data = await res.json().catch(() => ({}));
    // storedType (only when it differs from the type the caller asked for) is Airtable's internal name.
    return {
      columnId,
      ...data,
      ...(normalized.type !== fieldConfig.type ? { storedType: normalized.type } : {}),
    };
  }

  /**
   * Update the configuration of an existing field.
   * Verified payload shape: FLAT { type, typeOptions, schemaDependenciesCheckParams? }
   * NOT wrapped in { config: ... } — that's only for create.
   */
  async updateFieldConfig(appId, columnId, config) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(columnId, 'columnId');
    await this.resolveField(appId, columnId);

    const url = `https://airtable.com/v0.3/column/${columnId}/updateConfig`;

    const normalized = normalizeFieldType(config.type, config.typeOptions);

    // Flat payload — matches real Airtable requests. Omit typeOptions when empty;
    // the internal API rejects typeOptions: {} for field types that have no options.
    const payload = { type: normalized.type };
    if (normalized.default !== undefined) payload.default = normalized.default;
    if (normalized.typeOptions && Object.keys(normalized.typeOptions).length > 0) {
      payload.typeOptions = normalized.typeOptions;
    }

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateFieldConfig failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    return res.json();
  }

  /**
   * Rename a field.
   * Real endpoint: /v0.3/column/{id}/updateName (NOT /rename)
   * Payload: { name: "new name" }
   */
  async renameField(appId, columnId, newName) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(columnId, 'columnId');
    const { field } = await this.resolveField(appId, columnId);
    if (field.name === newName) {
      return { message: 'Field already has this name', fieldId: columnId, name: newName };
    }

    const url = `https://airtable.com/v0.3/column/${columnId}/updateName`;
    const res = await this.auth.postForm(url, this._mutationParams({ name: newName }, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`renameField failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    return res.json();
  }

  /**
   * Delete a field. Two-step process matching real Airtable behavior:
   *   1. POST /column/{id}/destroy with { checkSchemaDependencies: true }
   *      → If 422 SCHEMA_DEPENDENCIES_VALIDATION_FAILED, there are downstream deps.
   *        We return the dependency info so the caller can decide.
   *      → If 200, field was deleted (no deps).
   *   2. If deps existed and force=true, POST /column/{id}/destroy with {} to force delete.
   *
   * Requires expectedName as safety guard.
   */
  async deleteField(appId, fieldId, expectedName, { force = false, debug = false } = {}) {
    const { field } = await this.resolveField(appId, fieldId);

    if (field.name !== expectedName) {
      throw new Error(
        `Safety check failed: field ${fieldId} is named "${field.name}" but expectedName was "${expectedName}". ` +
        `Refusing to delete to prevent accidental data loss.`
      );
    }

    const url = `https://airtable.com/v0.3/column/${fieldId}/destroy`;

    // Step 1: Check dependencies
    const checkRes = await this.auth.postForm(
      url,
      this._mutationParams({ checkSchemaDependencies: true }, appId),
      appId,
    );

    if (checkRes.ok) {
      // No dependencies, deleted successfully
      this.cache.invalidate(appId);
      const data = await checkRes.json().catch(() => ({}));
      return { deleted: true, fieldId, name: expectedName, ...data };
    }

    // Check if it's a dependency error
    const checkBody = await checkRes.json().catch(() => null);
    const isDependencyError = checkBody?.error?.type === 'SCHEMA_DEPENDENCIES_VALIDATION_FAILED';

    if (!isDependencyError) {
      throw new Error(`deleteField failed (${checkRes.status}): ${JSON.stringify(checkBody)}`);
    }

    if (!force) {
      // A short refusal: the dependents, never the server's whole-base graph. The raw details
      // are returned only when the caller asked for debug (the handler moves them out of the reply).
      const summary = summarizeFieldDependencies(checkBody.error.details, fieldId);
      return {
        deleted: false,
        fieldId,
        name: expectedName,
        reason: DEPENDENCY_REFUSAL_REASON,
        ...summary,
        hint: FORCE_DELETE_HINT,
        ...(debug ? { rawDependencyGraph: checkBody.error.details } : {}),
      };
    }

    // Step 2: Force delete (no dependency check)
    const forceRes = await this.auth.postForm(
      url,
      this._mutationParams({}, appId),
      appId,
    );

    if (!forceRes.ok) {
      const errBody = await forceRes.text().catch(() => '');
      throw new Error(`deleteField force failed (${forceRes.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    const data = await forceRes.json().catch(() => ({}));
    return { deleted: true, fieldId, name: expectedName, forced: true, ...data };
  }

  /**
   * After a destroyMultipleColumns network error, verify which fields are actually
   * gone from a fresh schema fetch. This handles the case where the request timed
   * out at the MCP layer but Airtable had already deleted the fields (Bug 6).
   */
  async _verifyFieldsDeletion(appId, tableFields) {
    this.cache.invalidate(appId);
    const freshData = await this.getApplicationData(appId);
    const tables = freshData?.data?.tableSchemas || freshData?.data?.tables || [];
    const stillExist = new Set();
    for (const t of tables) {
      for (const f of (t.columns || t.fields || [])) stillExist.add(f.id);
    }
    const succeeded = [];
    const failed = [];
    for (const { fieldId, expectedName } of tableFields) {
      if (!stillExist.has(fieldId)) {
        succeeded.push({ fieldId, name: expectedName, deleted: true, forced: false, timedOut: true });
      } else {
        failed.push({ fieldId, name: expectedName, error: 'destroyMultipleColumns timed out; field still exists' });
      }
    }
    return { succeeded, failed };
  }

  /**
   * Delete multiple fields using the native batch endpoint (destroyMultipleColumns).
   * Fields are grouped by tableId and each table's fields are deleted in 1-2 API
   * calls instead of N×3. Returns { succeeded, failed }.
   *
   * @param {string} appId
   * @param {{fieldId: string, expectedName: string}[]} fields
   * @param {{ force?: boolean, onProgress?: Function }} options
   */
  async deleteFields(appId, fields, { force = false, onProgress } = {}) {
    const succeeded = [];
    const failed = [];

    // Step 1: Validate expectedName safety checks and group by tableId.
    // getApplicationData is cached, so N resolveField calls cost one network round-trip.
    const byTable = new Map(); // tableId → [{ fieldId, expectedName }]

    for (const { fieldId, expectedName } of fields) {
      try {
        const { field, table } = await this.resolveField(appId, fieldId);
        if (field.name !== expectedName) {
          failed.push({
            fieldId,
            name: expectedName,
            error: `Safety check failed: field is named "${field.name}" but expectedName was "${expectedName}"`,
          });
        } else {
          if (!byTable.has(table.id)) byTable.set(table.id, []);
          byTable.get(table.id).push({ fieldId, expectedName });
        }
      } catch (err) {
        failed.push({ fieldId, name: expectedName, error: err.message });
      }
    }

    const total = fields.length;
    // Progress after each field the fallback settles one by one, and once at the end. `settledFieldIds`
    // lists the fields that are final (deleted, or failed for good), so a checkpoint can name what is left.
    const settle = async () => {
      if (!onProgress) return;
      const settledFieldIds = [...succeeded.map((x) => x.fieldId), ...failed.map((x) => x.fieldId)];
      try {
        await onProgress({ index: settledFieldIds.length - 1, total, succeeded: succeeded.length, failed: failed.length, settledFieldIds });
      } catch { /* a checkpoint that cannot be written must not undo a deletion */ }
    };

    // Step 2: Batch-delete each table's fields via destroyMultipleColumns (1-2 calls per table).
    for (const [tableId, tableFields] of byTable) {
      const columnIds = tableFields.map(f => f.fieldId);

      let checkRes;
      try {
        checkRes = await this.auth.postForm(
          `https://airtable.com/v0.3/table/${tableId}/destroyMultipleColumns`,
          this._mutationParams({ columnIds, checkSchemaDependencies: true }, appId),
          appId,
        );
      } catch (err) {
        // Network/timeout — Airtable may have already deleted the fields.
        // Verify by re-fetching the schema (Bug 6: silent success masking).
        const verified = await this._verifyFieldsDeletion(appId, tableFields).catch(ve => ({
          succeeded: [],
          failed: tableFields.map(f => ({ fieldId: f.fieldId, name: f.expectedName, error: `destroyMultipleColumns network error: ${err.message}; verification also failed: ${ve.message}` })),
        }));
        succeeded.push(...verified.succeeded);
        failed.push(...verified.failed);
        continue;
      }

      if (checkRes.ok) {
        this.cache.invalidate(appId);
        for (const f of tableFields) {
          succeeded.push({ fieldId: f.fieldId, name: f.expectedName, deleted: true, forced: false });
        }
        continue;
      }

      const checkBody = await checkRes.json().catch(() => null);
      const isDependencyError = checkBody?.error?.type === 'SCHEMA_DEPENDENCIES_VALIDATION_FAILED';

      if (!isDependencyError) {
        for (const f of tableFields) {
          failed.push({ fieldId: f.fieldId, name: f.expectedName, error: `destroyMultipleColumns failed (${checkRes.status})` });
        }
        continue;
      }

      if (!force) {
        // The server refuses the batch as a whole, which says nothing about WHICH field has
        // dependents. A group of one needs no further question; a larger group is asked field by
        // field so only the fields that really have dependents are reported.
        if (tableFields.length === 1) {
          const [f] = tableFields;
          failed.push(this._refusedFieldEntry(f, summarizeFieldDependencies(checkBody?.error?.details, f.fieldId, MAX_ENTRY_DEPENDENTS)));
        } else {
          await this._deleteFieldsOneByOne(appId, tableFields, { succeeded, failed, settle });
        }
        continue;
      }

      // Deps exist and force=true: second call without checkSchemaDependencies
      let forceRes;
      try {
        forceRes = await this.auth.postForm(
          `https://airtable.com/v0.3/table/${tableId}/destroyMultipleColumns`,
          this._mutationParams({ columnIds }, appId),
          appId,
        );
      } catch (err) {
        const verified = await this._verifyFieldsDeletion(appId, tableFields).catch(ve => ({
          succeeded: [],
          failed: tableFields.map(f => ({ fieldId: f.fieldId, name: f.expectedName, error: `destroyMultipleColumns force network error: ${err.message}; verification also failed: ${ve.message}` })),
        }));
        succeeded.push(...verified.succeeded);
        failed.push(...verified.failed);
        continue;
      }

      if (!forceRes.ok) {
        const errText = await forceRes.text().catch(() => '');
        for (const f of tableFields) {
          failed.push({ fieldId: f.fieldId, name: f.expectedName, error: `destroyMultipleColumns force-delete failed (${forceRes.status}): ${errText}` });
        }
      } else {
        this.cache.invalidate(appId);
        for (const f of tableFields) {
          succeeded.push({ fieldId: f.fieldId, name: f.expectedName, deleted: true, forced: true });
        }
      }
    }

    if (fields.length > 0) await settle();
    // The reply to a model stays small: past the first MAX_REFUSED_WITH_LISTS refused fields only the count stays.
    const refusedEntries = failed.filter((f) => f.dependentCount !== undefined);
    let shortened = 0;
    refusedEntries.forEach((f, i) => {
      if (i >= MAX_REFUSED_WITH_LISTS) {
        if (f.dependentCount > 0) shortened++;
        delete f.dependents;
        delete f.dependentsOmitted;
        delete f.edgeCounts;
        f.error = SHORT_DEPENDENCY_ERROR; // the one-line reason, without the details the entry left out
      } else if (f.dependentsOmitted) {
        shortened++;
      }
    });
    const shortenedNote = shortened > 0
      ? ` ${shortened} refused field${shortened === 1 ? ' is' : 's are'} listed shortened (at most ${MAX_ENTRY_DEPENDENTS} dependents each, and only the first ${MAX_REFUSED_WITH_LISTS} refused fields list any); dependentCount is always the full count.`
      : '';
    return { succeeded, failed, ...(refusedEntries.length > 0 ? { hint: FORCE_DELETE_HINT_MANY + shortenedNote } : {}) };
  }

  /** A failed entry for a field the server refused to delete because of its dependents. */
  _refusedFieldEntry({ fieldId, expectedName }, summary) {
    return {
      fieldId,
      name: expectedName,
      error: 'Field has schema dependencies (dependents listed); force=false',
      ...summary,
    };
  }

  /**
   * One checked delete (the request delete_field sends first). Returns
   *   { kind: 'deleted' } | { kind: 'refused', details } | { kind: 'failed', error }.
   * A request that throws is checked against a fresh schema: the field may be gone although the
   * answer was lost, and it must not be reported as not deleted when it may have been.
   */
  async _destroyColumnChecked(appId, { fieldId, expectedName }) {
    let res;
    try {
      res = await this.auth.postForm(
        `https://airtable.com/v0.3/column/${fieldId}/destroy`,
        this._mutationParams({ checkSchemaDependencies: true }, appId),
        appId,
      );
    } catch (err) {
      try {
        const verified = await this._verifyFieldsDeletion(appId, [{ fieldId, expectedName }]);
        if (verified.succeeded.length > 0) return { kind: 'deleted' };
        return { kind: 'failed', error: `column destroy failed: ${err.message}; the field still exists` };
      } catch (ve) {
        return { kind: 'failed', error: `column destroy failed: ${err.message}; checking afterwards also failed (${ve.message}), so the field may or may not be deleted` };
      }
    }
    if (res.ok) {
      this.cache.invalidate(appId);
      return { kind: 'deleted' };
    }
    const body = await res.json().catch(() => null);
    if (body?.error?.type === 'SCHEMA_DEPENDENCIES_VALIDATION_FAILED') return { kind: 'refused', details: body.error.details };
    return { kind: 'failed', error: `column destroy failed (${res.status}): ${JSON.stringify(body)?.slice(0, 300)}` };
  }

  /**
   * delete_fields without force, after the server refused the batch of one table: ask for each field
   * on its own. Refused fields are asked again in further passes for as long as a pass deletes at
   * least one field (a field whose only dependent was another field of this batch can then go); what
   * is still refused at the end is reported per field with its own dependents.
   */
  async _deleteFieldsOneByOne(appId, tableFields, { succeeded, failed, settle }) {
    let pending = tableFields.map((f) => ({ ...f, details: undefined }));
    while (pending.length > 0) {
      const stillRefused = [];
      let deletedInPass = 0;
      for (const f of pending) {
        const r = await this._destroyColumnChecked(appId, f);
        if (r.kind === 'deleted') {
          succeeded.push({ fieldId: f.fieldId, name: f.expectedName, deleted: true, forced: false });
          deletedInPass++;
          await settle();
        } else if (r.kind === 'refused') {
          stillRefused.push({ ...f, details: r.details });
        } else {
          failed.push({ fieldId: f.fieldId, name: f.expectedName, error: r.error });
          await settle();
        }
      }
      if (deletedInPass === 0) {
        for (const f of stillRefused) failed.push(this._refusedFieldEntry(f, summarizeFieldDependencies(f.details, f.fieldId, MAX_ENTRY_DEPENDENTS)));
        return;
      }
      pending = stillRefused;
    }
  }

  // ─── Formula Validation ───────────────────────────────────────

  /**
   * Validate a formula before saving it.
   * Uses: POST /v0.3/table/{tableId}/getUnsavedColumnConfigResultType
   * Returns { pass: boolean, resultType: string } or error details.
   */
  async validateFormula(appId, tableId, formulaText) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    const url = `https://airtable.com/v0.3/table/${tableId}/getUnsavedColumnConfigResultType`;
    const payload = {
      config: {
        default: null,
        type: 'formula',
        // Same normalization as the write path: {column_value_fldX} → {fldX}
        typeOptions: { formulaText: formulaRefsToIds(formulaText) },
      },
    };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
    const data = await res.json().catch(() => null);

    if (!res.ok) {
      const out = {
        valid: false,
        error: data?.error?.type || `HTTP ${res.status}`,
        message: data?.error?.message || 'Formula validation failed',
      };
      // Whatever reason the server did give, when it is small enough to read.
      const details = data?.error?.details;
      if (details != null && JSON.stringify(details).length < 2048) out.details = details;
      return out;
    }

    return {
      valid: data?.data?.pass === true,
      resultType: data?.data?.resultType || null,
    };
  }

  // ─── Table Mutations ──────────────────────────────────────────

  /**
   * Create a new table in a base.
   * Verified (2026-04-17): POST /v0.3/table/{newTblId}/create
   * Payload: { applicationId, name }
   */
  async createTable(appId, name) {
    assertAirtableId(appId, 'appId');
    const tableId = 'tbl' + this._genRandomId();
    const url = `https://airtable.com/v0.3/table/${tableId}/create`;

    const payload = { applicationId: appId, name };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`createTable failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    const data = await res.json().catch(() => ({}));
    return { tableId, ...data };
  }

  /**
   * Rename a table.
   * Verified (2026-04-17): POST /v0.3/table/{tblId}/updateName
   * Payload: { name }
   */
  async renameTable(appId, tableId, newName) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    const { name } = await this._resolveTableById(appId, tableId);
    if (name === newName) {
      return { message: 'Table already has this name', tableId, name: newName };
    }

    const url = `https://airtable.com/v0.3/table/${tableId}/updateName`;
    const res = await this.auth.postForm(url, this._mutationParams({ name: newName }, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`renameTable failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    return res.json();
  }

  /**
   * Delete a table.
   * Verified (2026-04-17): POST /v0.3/table/{tblId}/destroy
   * Payload: {}
   *
   * Airtable rejects deleting the only remaining table in a base.
   * Requires expectedName as a safety guard, matching delete_field's pattern.
   */
  async deleteTable(appId, tableId, expectedName) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    const { name } = await this._resolveTableById(appId, tableId);

    if (name !== expectedName) {
      throw new Error(
        `Safety check failed: table ${tableId} is named "${name}" but expectedName was "${expectedName}". ` +
        `Refusing to delete to prevent accidental data loss.`
      );
    }

    const url = `https://airtable.com/v0.3/table/${tableId}/destroy`;
    const res = await this.auth.postForm(url, this._mutationParams({}, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`deleteTable failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    const data = await res.json().catch(() => ({}));
    return { deleted: true, tableId, name: expectedName, ...data };
  }

  /** Internal: resolve a table by ID only (no name matching). */
  async _resolveTableById(appId, tableId) {
    const data = await this.getApplicationData(appId);
    const tables = data?.data?.tableSchemas || data?.data?.tables || [];
    const table = tables.find(t => t.id === tableId);
    if (!table) {
      throw new Error(`Table "${tableId}" not found in base ${appId}.`);
    }
    return table;
  }

  // ─── View Reads ───────────────────────────────────────────────

  /**
   * Fetch the live state of one view from `/v0.3/table/{tableId}/readData`.
   * The application/read endpoint only carries static view metadata (id, name,
   * type) — it does NOT include filters, sorts, groupLevels, or columnOrder.
   * Those fields live in table/readData under `data.viewDatas[]`.
   *
   * Verified against captured traffic 2026-04-18 (appnnJC0PWnw1kVMF).
   */
  async readTableData(appId, tableId, viewId) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    assertAirtableId(viewId, 'viewId');
    const params = new URLSearchParams({
      stringifiedObjectParams: JSON.stringify({
        includeDataForViewIds: [viewId],
        shouldIncludeSchemaChecksum: false,
        mayOnlyIncludeRowAndCellDataForIncludedViews: true,
        mayExcludeCellDataForLargeViews: true,
      }),
      requestId: this._genRequestId(),
    });
    const url = `https://airtable.com/v0.3/table/${tableId}/readData?${params}`;
    const res = await this.auth.get(url, appId);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`readTableData failed (${res.status}): ${text}`);
    }
    return res.json();
  }

  /**
   * Read a view's current configuration (filters, sorts, grouping, column
   * visibility, row height). Uses two calls:
   *   1. Cached application/read to resolve tableId + static metadata
   *   2. Un-cached table/{tableId}/readData for the live view state
   */
  async getView(appId, viewId) {
    const data = await this.getApplicationData(appId);
    const tables = data?.data?.tableSchemas || data?.data?.tables || [];
    let tableId = null;
    let staticMeta = null;
    for (const table of tables) {
      const match = (table.views || []).find(v => v.id === viewId);
      if (match) {
        tableId = table.id;
        staticMeta = match;
        break;
      }
    }
    if (!tableId) {
      throw new Error(`View "${viewId}" not found in base ${appId}.`);
    }

    const tableData = await this.readTableData(appId, tableId, viewId);
    const viewDatas = tableData?.data?.viewDatas || [];
    const viewData = viewDatas.find(v => v.id === viewId) || {};

    const columnOrder = Array.isArray(viewData.columnOrder) ? viewData.columnOrder : null;
    const visibleColumnOrder = columnOrder
      ? columnOrder.filter(isColumnVisible).map(c => c.columnId)
      : null;

    return {
      id: viewId,
      name: staticMeta?.name ?? null,
      type: viewData.type ?? staticMeta?.type ?? null,
      tableId,
      filters: viewData.filters ?? null,
      sorts: viewData.lastSortsApplied ?? null,
      groupLevels: viewData.groupLevels ?? null,
      columnOrder,
      visibleColumnOrder,
      frozenColumnCount: viewData.frozenColumnCount ?? null,
      colorConfig: viewData.colorConfig ?? null,
      metadata: viewData.metadata ?? null,
      rowHeight: viewData.rowHeight
        ?? viewData.metadata?.grid?.rowHeight
        ?? viewData.metadata?.rowHeight
        ?? null,
      description: viewData.description ?? staticMeta?.description ?? null,
      createdByUserId: staticMeta?.createdByUserId ?? viewData.createdByUserId ?? null,
      personalForUserId: staticMeta?.personalForUserId ?? null,
    };
  }

  // ─── View Mutations ───────────────────────────────────────────

  /**
   * Create a new view in a table.
   * Verified payload: { tableId, name, type, copyFromViewId?, copyMode?, personalForUserId?, lock? }
   * View types: "grid", "form", "kanban", "calendar", "gallery", "timeline", "levels" (list), "gantt".
   * "gantt" is sent as the internal type "block", as the web app does (recorded 2026-12-13); Airtable
   * answers the public name with 422. Every other type is sent as typed, "block" included (the sync
   * engine passes a source view's stored type). The web app then configures the Gantt through a block
   * installation whose id it learns only from the realtime socket, so a Gantt view made here has no
   * date fields (the result carries a `note` saying so).
   */
  async createView(appId, tableId, viewConfig) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    const isGantt = typeof viewConfig?.type === 'string' && viewConfig.type.trim().toLowerCase() === 'gantt';
    // Airtable requires copyFromViewId — resolve first view if not provided
    let copyFromViewId = viewConfig.copyFromViewId || null;
    if (!copyFromViewId) {
      const table = await this.resolveTable(appId, tableId);
      const views = table.views || [];
      if (views.length > 0) copyFromViewId = views[0].id;
    }

    const viewId = 'viw' + this._genRandomId();
    const url = `https://airtable.com/v0.3/view/${viewId}/create`;

    const payload = {
      tableId,
      name: viewConfig.name,
      type: isGantt ? 'block' : (viewConfig.type || 'grid'),
      copyFromViewId,
      copyMode: copyFromViewId ? 'new' : null,
      personalForUserId: viewConfig.personalForUserId || null,
      lock: viewConfig.lock || null,
    };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`createView failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    const data = await res.json().catch(() => ({}));
    return { viewId, ...data, ...(isGantt ? { note: GANTT_NOTE } : {}) };
  }

  /**
   * Duplicate an existing view.
   * Uses view/create with copyMode: "duplicate".
   */
  async duplicateView(appId, tableId, sourceViewId, newName) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    assertAirtableId(sourceViewId, 'sourceViewId');
    const viewId = 'viw' + this._genRandomId();
    const url = `https://airtable.com/v0.3/view/${viewId}/create`;

    const payload = {
      tableId,
      name: newName,
      type: 'grid', // type is inherited from source when duplicating
      copyFromViewId: sourceViewId,
      copyMode: 'duplicate',
      personalForUserId: null,
      lock: null,
    };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`duplicateView failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    const data = await res.json().catch(() => ({}));
    return { viewId, ...data };
  }

  /**
   * Rename a view.
   * Real endpoint: /v0.3/view/{id}/updateName
   * Payload: { name: "...", origin: "viewName" }
   */
  async renameView(appId, viewId, newName) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/updateName`;
    const payload = { name: newName, origin: 'viewName' };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`renameView failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    return res.json();
  }

  /**
   * Delete a view.
   * Real endpoint: /v0.3/view/{id}/destroy (empty payload)
   */
  async deleteView(appId, viewId) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/destroy`;

    const res = await this.auth.postForm(url, this._mutationParams({}, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`deleteView failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    return res.json();
  }

  /**
   * Update view description.
   * Payload: { description: "..." }
   */
  async updateViewDescription(appId, viewId, description) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/updateDescription`;
    const payload = { description };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateViewDescription failed (${res.status}): ${errBody}`);
    }

    return res.json();
  }

  /**
   * Update filters on a view.
   * Verified payload: { filters: { filterSet: [...], conjunction: "and"|"or" } }
   * Each filter in filterSet MUST have a unique "id" (flt-prefixed). Missing IDs
   * are auto-generated before sending.
   */
  async updateViewFilters(appId, viewId, filters) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    // Passing null / empty clears filters.
    let processedFilters = filters;
    if (filters && Array.isArray(filters.filterSet)) {
      // Build a fieldId → { type, typeOptions } map for the view's table so we
      // can rewrite `isEmpty`/`isNotEmpty` on text / formula(text) / lookup /
      // rollup fields, where the internal API rejects those operators with
      // 422 FAILED_STATE_CHECK (user report 2026-04-30 §2.1 + §2.2).
      // Skipping this map only forfeits the rewrite — IDs and static
      // operator normalization still happen below.
      const fieldsById = await this._fieldsByIdForView(appId, viewId).catch(() => ({}));

      // Refuse foreignKey isEmpty/isNotEmpty with a clear error rather than
      // letting Airtable's opaque 422 through (user report §2.3 — no
      // workaround available client-side; the internal API genuinely doesn't
      // support these operators on linked-record fields).
      assertNoForeignKeyEmptiness(filters.filterSet, fieldsById);

      const staticNormalized = normalizeFilterSet(filters.filterSet);
      const typeNormalized = normalizeEmptinessByFieldType(staticNormalized, fieldsById);
      processedFilters = {
        ...filters,
        filterSet: ensureFilterIds(typeNormalized),
      };
    }

    const url = `https://airtable.com/v0.3/view/${viewId}/updateFilters`;
    const payload = { filters: processedFilters };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw enrichFilterError(res.status, errBody, processedFilters);
    }

    return res.json();
  }

  /** Build { fieldId: { type, typeOptions } } for the table containing `viewId`. */
  async _fieldsByIdForView(appId, viewId) {
    const data = await this.getApplicationData(appId);
    const tables = data?.data?.tableSchemas || data?.data?.tables || [];
    const table = tables.find(t => (t.views || []).some(v => v.id === viewId));
    if (!table) return {};
    const map = {};
    for (const f of table.columns || table.fields || []) {
      map[f.id] = { type: f.type, typeOptions: f.typeOptions || {}, name: f.name };
    }
    return map;
  }

  /**
   * Reorder fields (columns) within a view.
   * Payload: { targetOverallColumnIndicesById: { fldXXX: 0, fldYYY: 1, ... } }
   *
   * Accepts a *partial* map: the caller may pass only the fields they want to
   * move, e.g. `{ fldX: 1 }`. We resolve the view's current columnOrder and
   * merge — moved fields are placed at their target positions, every other
   * field keeps its relative order. Verified safer than passing a single-key
   * map directly (user report 2026-04-30 §2.6 — Airtable's internal API
   * 422s on incomplete maps).
   */
  async reorderViewFields(appId, viewId, fieldOrder) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    if (!fieldOrder || typeof fieldOrder !== 'object') {
      throw new Error('reorderViewFields requires a fieldOrder object mapping field IDs to target positions.');
    }

    const view = await this.getView(appId, viewId);
    const currentOrder = Array.isArray(view.columnOrder) ? view.columnOrder.map(c => c.columnId) : null;

    // If we couldn't resolve the current order (rare — usually an unknown viewId),
    // fall back to passing the user's map straight through. The upstream 422
    // they get will at least include their original payload.
    const fullMap = currentOrder
      ? mergePartialFieldOrder(currentOrder, fieldOrder)
      : fieldOrder;

    const url = `https://airtable.com/v0.3/view/${viewId}/updateMultipleViewConfigs`;
    const payload = { targetOverallColumnIndicesById: fullMap };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`reorderViewFields failed (${res.status}): ${errBody}`);
    }

    return res.json();
  }

  /**
   * Show or hide specific columns in a view.
   * Payload: { columnIds: ["fldXXX", ...], visibility: boolean }
   */
  async showOrHideColumns(appId, viewId, columnIds, visibility) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/showOrHideColumns`;
    const payload = { columnIds, visibility };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`showOrHideColumns failed (${res.status}): ${errBody}`);
    }

    return res.json();
  }

  /**
   * Apply sorts to a view.
   * Payload: { sortObjs: [{ id, columnId, ascending }], shouldAutoSort: true }
   */
  async applySorts(appId, viewId, sortObjs) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/applySorts`;
    // Generate sort IDs if not provided
    const sorts = sortObjs.map(s => ({
      id: s.id || ('srt' + this._genRandomId()),
      columnId: s.columnId,
      ascending: s.ascending !== false,
    }));
    const payload = { sortObjs: sorts, shouldAutoSort: true };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`applySorts failed (${res.status}): ${errBody}`);
    }

    return res.json();
  }

  /**
   * Update group levels on a view.
   * Payload: { groupLevels: [{ id, columnId, order: "ascending"|"descending", emptyGroupState: "hidden"|"visible" }] }
   */
  async updateGroupLevels(appId, viewId, groupLevels) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/updateGroupLevels`;
    const levels = groupLevels.map(g => ({
      id: g.id || ('glv' + this._genRandomId()),
      columnId: g.columnId,
      order: g.order || 'ascending',
      emptyGroupState: 'hidden', // API only accepts "hidden"; "visible" causes INVALID_REQUEST
    }));
    const payload = { groupLevels: levels };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateGroupLevels failed (${res.status}): ${errBody}`);
    }

    return res.json();
  }

  /**
   * Update row height in a view.
   * Payload: { rowHeight: "small"|"medium"|"large"|"xlarge" }
   */
  async updateRowHeight(appId, viewId, rowHeight) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/updateRowHeight`;

    const res = await this.auth.postForm(url, this._mutationParams({ rowHeight }, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateRowHeight failed (${res.status}): ${errBody}`);
    }

    return res.json();
  }

  // ─── View Sections (sidebar grouping) ─────────────────────────
  // All endpoints captured 2026-04-30 (user report Recording 1).

  /**
   * List all sidebar sections for a table.
   *
   * Reads `table.viewSectionsById` from the cached `application/{appId}/read`
   * response. Each entry has `{id, name, createdByUserId, pinnedForUserId,
   * viewOrder}`. Verified against capture 2026-05-01 (probe-sections-probe).
   *
   * Note: the realtime WebSocket delta model uses `tables.{tblId}.viewSections`
   * (different key name) — that's what 2.4.0/2.4.1 mistakenly looked at,
   * surfacing empty results. 2.4.2 added a fallback that surfaces section IDs
   * from `tableViewOrder`; 2.4.3 reads from the correct `viewSectionsById`
   * path so the rich shape (names, viewOrder, etc.) is available again.
   */
  async listViewSections(appId, tableIdOrName) {
    assertAirtableId(appId, 'appId');
    const table = await this.resolveTable(appId, tableIdOrName);
    const tableViewOrder = Array.isArray(table.viewOrder) ? table.viewOrder : [];
    // Real Airtable response key is `viewSectionsById`. Tests / fixtures and
    // the realtime delta model use the legacy `viewSections` name; accept
    // both so we don't break older callers and so test mocks stay simple.
    const sectionsObj = table.viewSectionsById || table.viewSections || {};
    const richSections = Object.values(sectionsObj).map(s => ({
      id: s.id,
      name: s.name ?? null,
      viewOrder: Array.isArray(s.viewOrder) ? s.viewOrder : [],
      viewCount: Array.isArray(s.viewOrder) ? s.viewOrder.length : 0,
      pinnedForUserId: s.pinnedForUserId ?? null,
      createdByUserId: s.createdByUserId ?? null,
      partial: false,
    }));

    let sections = richSections;
    let partial = false;
    if (richSections.length === 0) {
      // Fallback: surface section IDs from tableViewOrder so the agent
      // at least knows which IDs exist. Names + viewOrder are unknown
      // until the full-fix capture lands.
      const idsFromOrder = tableViewOrder.filter(id => typeof id === 'string' && id.startsWith('vsc'));
      if (idsFromOrder.length > 0) {
        partial = true;
        sections = idsFromOrder.map(id => ({
          id,
          name: null,
          viewOrder: null,
          viewCount: null,
          pinnedForUserId: null,
          createdByUserId: null,
          partial: true,
        }));
      }
    }

    return {
      tableId: table.id,
      tableName: table.name,
      sections,
      tableViewOrder,
      ...(partial ? {
        introspectionPartial: true,
        introspectionNote:
          'Section names and viewOrder are not currently readable from the cached schema response on this base. ' +
          'IDs come from tableViewOrder. move_view_to_section / rename_view_section / delete_view_section still work — only this read is partial.',
      } : {}),
    };
  }

  /**
   * Create a sidebar section. The section ID is client-generated (Airtable lets
   * us choose the `vsc...` prefix and 14-char body, same pattern as `fld` / `viw`).
   */
  async createViewSection(appId, tableId, name) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    const sectionId = 'vsc' + this._genRandomId();
    const url = `https://airtable.com/v0.3/viewSection/${sectionId}/create`;
    const payload = { tableId, name: name || 'View section' };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`createViewSection failed (${res.status}): ${errBody}`);
    }
    this.cache.invalidate(appId);
    const body = await res.json();
    return { id: sectionId, name: payload.name, tableId, raw: body };
  }

  async renameViewSection(appId, sectionId, name) {
    assertAirtableId(appId, 'appId');
    if (!sectionId || !sectionId.startsWith('vsc')) {
      throw new Error(`renameViewSection: expected sectionId to start with "vsc", got "${sectionId}"`);
    }
    const url = `https://airtable.com/v0.3/viewSection/${sectionId}/updateName`;
    const res = await this.auth.postForm(url, this._mutationParams({ name }, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`renameViewSection failed (${res.status}): ${errBody}`);
    }
    this.cache.invalidate(appId);
    return res.json();
  }

  /**
   * Destroy a sidebar section. Airtable handles non-empty sections natively:
   * any views inside the section are auto-promoted into the table's top-level
   * `viewOrder` at the position the section used to occupy. Verified 2026-04-30.
   */
  async deleteViewSection(appId, sectionId) {
    assertAirtableId(appId, 'appId');
    if (!sectionId || !sectionId.startsWith('vsc')) {
      throw new Error(`deleteViewSection: expected sectionId to start with "vsc", got "${sectionId}"`);
    }
    const url = `https://airtable.com/v0.3/viewSection/${sectionId}/destroy`;
    const res = await this.auth.postForm(url, this._mutationParams({}, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`deleteViewSection failed (${res.status}): ${errBody}`);
    }
    this.cache.invalidate(appId);
    return res.json();
  }

  /**
   * Move a view or a section within the sidebar. The single endpoint covers
   * four user actions:
   *   - viewId + targetViewSectionId          → put view INTO that section at index
   *   - viewId + (no targetViewSectionId)     → move view OUT to ungrouped at index
   *   - sectionId + targetIndex               → reorder section among other sections
   *   - viewId + same section + new index     → reorder within a section
   * `targetIndex` is the destination index (0 = top of the list). For section
   * reorders, the index is into the table's top-level `viewOrder`; for moves
   * within a section, it's into that section's `viewOrder`.
   */
  async moveViewOrViewSection(appId, tableId, viewIdOrViewSectionId, targetIndex, targetViewSectionId = undefined) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    if (!viewIdOrViewSectionId) {
      throw new Error('moveViewOrViewSection requires viewIdOrViewSectionId');
    }
    const url = `https://airtable.com/v0.3/table/${tableId}/moveViewOrViewSection`;
    const payload = { viewIdOrViewSectionId, targetIndex: Number.isFinite(targetIndex) ? targetIndex : 0 };
    if (targetViewSectionId) payload.targetViewSectionId = targetViewSectionId;

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const failure = `moveViewOrViewSection failed (${res.status}): ${errBody}`;
      // A VIEW moved to the top level (no target section) at an index below the number of sections:
      // the recorded top-level order lists every section first and the ungrouped views after them, so
      // that index would put the view in front of a section. This is an inference from recorded read
      // responses, not a recorded failure, so what was asked is sent first and only a refusal with
      // FAILED_STATE_CHECK is retried, ONCE, at the first slot after the sections.
      if (!targetViewSectionId && String(viewIdOrViewSectionId).startsWith('viw') && /FAILED_STATE_CHECK/.test(errBody)) {
        const sectionCount = payload.targetIndex >= 0 ? await this._countViewSections(appId, tableId) : 0;
        if (sectionCount > payload.targetIndex && payload.targetIndex >= 0) {
          const retry = { ...payload, targetIndex: sectionCount };
          let res2;
          try {
            res2 = await this.auth.postForm(url, this._mutationParams(retry, appId), appId);
          } catch (retryErr) {
            const why = String(retryErr?.message || retryErr);
            throw new Error(
              isDefiniteRefusal(retryErr)
                ? `${failure} (a second try at index ${sectionCount} failed too: ${why})`
                : `${failure} (a second try at index ${sectionCount} got no answer: ${why}; the view may or may not have been moved to index ${sectionCount}.)`,
            );
          }
          if (res2.ok) {
            this.cache.invalidate(appId);
            const data = await res2.json().catch(() => ({}));
            return {
              ...(data && typeof data === 'object' ? data : {}),
              indexAdjusted: { requestedTargetIndex: payload.targetIndex, targetIndex: sectionCount, sectionCount },
            };
          }
          if (isUncertainStatus(res2.status)) {
            const body2 = await res2.text().catch(() => '');
            throw new Error(`${failure} (a second try at index ${sectionCount} got an answer that does not say whether it was carried out (${res2.status}): ${body2}, so the view may or may not have been moved to index ${sectionCount}.)`);
          }
          throw new Error(
            `${failure} (a second try at index ${sectionCount} failed too.) ` +
            `At the top level of a table the sections are listed first and the ungrouped views after them, so the first position for an ungrouped view is the number of sections (${sectionCount}).`,
          );
        }
      }
      throw new Error(failure);
    }
    this.cache.invalidate(appId);
    return res.json();
  }

  /** How many sidebar sections a table has (read fresh; used only after a refused move). 0 when it cannot be read. */
  async _countViewSections(appId, tableId) {
    try {
      this.cache.invalidate(appId);
      const table = await this.resolveTable(appId, tableId);
      const byId = table.viewSectionsById || table.viewSections || {};
      const n = Object.keys(byId).length;
      if (n > 0) return n;
      return (Array.isArray(table.viewOrder) ? table.viewOrder : []).filter((id) => typeof id === 'string' && id.startsWith('vsc')).length;
    } catch {
      return 0;
    }
  }

  // ─── View Columns (visibility, ordering, freezing) ────────────
  // Endpoints captured 2026-04-30 (user report Recording 2 + 3).

  /** Hide or show every column in a view in one call. */
  async showOrHideAllColumns(appId, viewId, visibility) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/showOrHideAllColumns`;
    const res = await this.auth.postForm(url, this._mutationParams({ visibility: !!visibility }, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`showOrHideAllColumns failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  /**
   * Move one or more columns within the *visible-only* index. Index 0 is the
   * leftmost visible column. Different from `reorderViewFields`, which writes
   * the full overall column order (visible + hidden).
   */
  async moveVisibleColumns(appId, viewId, columnIds, targetVisibleIndex) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    if (!Array.isArray(columnIds) || columnIds.length === 0) {
      throw new Error('moveVisibleColumns requires a non-empty columnIds array');
    }
    const url = `https://airtable.com/v0.3/view/${viewId}/moveVisibleColumns`;
    const payload = { columnIds, targetVisibleIndex: Number(targetVisibleIndex) };
    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`moveVisibleColumns failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  /**
   * Move one or more columns within the *overall* index (visible + hidden).
   * Sibling of `moveVisibleColumns`; complements existing `reorderViewFields`.
   */
  async moveOverallColumns(appId, viewId, columnIds, targetOverallIndex) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    if (!Array.isArray(columnIds) || columnIds.length === 0) {
      throw new Error('moveOverallColumns requires a non-empty columnIds array');
    }
    const url = `https://airtable.com/v0.3/view/${viewId}/moveOverallColumns`;
    const payload = { columnIds, targetOverallIndex: Number(targetOverallIndex) };
    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`moveOverallColumns failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  /** Update the frozen-column divider position for a grid view. */
  async updateFrozenColumnCount(appId, viewId, frozenColumnCount) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/updateFrozenColumnCount`;
    const payload = { frozenColumnCount: Number(frozenColumnCount) };
    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateFrozenColumnCount failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  /**
   * One-shot view-column setup. Composes hide-all → show-the-requested-set →
   * batch-move into target positions → optional frozen-column count. Solves
   * the user report's §1.4 "new views show all 168 fields, unusable until
   * manually trimmed" problem.
   *
   * `visibleColumnIds` (required): array of field IDs that should be visible.
   *   All other fields are hidden. Order in this array becomes the visible
   *   left-to-right order.
   * `frozenColumnCount` (optional): if set, frozen-column divider is placed
   *   N columns from the left.
   *
   * Implementation note (2026-05-01 hotfix — user follow-up Bug 1):
   *   v2.4.0 looped per-id `moveVisibleColumns([id], i)` starting at index 0,
   *   which 422'd because grid views pin the primary column at visible index
   *   0 (you can't move anything else there) and per-id moves of an already-
   *   correctly-positioned column also fail. The fix is one batched call
   *   inserting the entire ordered list starting at index 1, after the
   *   primary. Verified by the reporter against 11 grid views in their
   *   workaround snippet — succeeds 100% of the time.
   */
  async setViewColumns(appId, viewId, { visibleColumnIds, frozenColumnCount } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    if (!Array.isArray(visibleColumnIds) || visibleColumnIds.length === 0) {
      throw new Error('setViewColumns requires a non-empty visibleColumnIds array');
    }

    // 1. Hide everything.
    await this.showOrHideAllColumns(appId, viewId, false);
    // 2. Show the requested set, verifying via read-back and retrying any columns
    //    that didn't take. Under a bulk run (100s of views configured back-to-back)
    //    a single showOrHideColumns can return 200 yet leave columns hidden until the
    //    backend settles — a one-shot call then silently under-applies. Retry-until-confirmed.
    await this._showColumnsWithRetry(appId, viewId, visibleColumnIds);
    // 3. Identify the primary column (always index 0, immovable) so we can
    //    exclude it from the move call — including it causes FAILED_STATE_CHECK.
    const view = await this.getView(appId, viewId);
    const primaryId = view.columnOrder?.[0]?.columnId;
    const moveIds = primaryId ? visibleColumnIds.filter(id => id !== primaryId) : visibleColumnIds;
    // 4. Single batched move — places the ordered list starting at visible
    //    index 1 (after the pinned primary column at index 0).
    if (moveIds.length > 0) {
      await this.moveVisibleColumns(appId, viewId, moveIds, 1);
    }
    // 5. Optional frozen-column divider.
    if (Number.isFinite(frozenColumnCount) && frozenColumnCount >= 0) {
      await this.updateFrozenColumnCount(appId, viewId, frozenColumnCount);
    }
    return { updated: true, viewId, visibleColumnIds, frozenColumnCount: frozenColumnCount ?? null };
  }

  /**
   * Show the given columns, re-reading the view and retrying any that didn't take.
   * Works around the internal API silently under-applying a large showOrHideColumns
   * call under sustained bulk load (returns 200 but leaves columns hidden until the
   * backend settles). Returns the number of columns confirmed visible.
   */
  async _showColumnsWithRetry(appId, viewId, columnIds, maxAttempts = 5) {
    const wanted = Array.from(new Set(columnIds));
    let remaining = wanted;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await this.showOrHideColumns(appId, viewId, remaining, true);
      const view = await this.getView(appId, viewId);
      // Must use the SAME predicate getView uses to build visibleColumnOrder
      // (isColumnVisible, imported above) — a column with no `visibility` key
      // is VISIBLE by default. A divergent truthy `c.visibility` check treats
      // an absent key as hidden, so a freshly-shown column (which the API
      // often returns without a `visibility` key at all) never reads back as
      // confirmed — burning every retry attempt for nothing.
      const visible = new Set((view.columnOrder || []).filter(isColumnVisible).map((c) => c.columnId));
      remaining = wanted.filter((id) => !visible.has(id));
      if (remaining.length === 0) return wanted.length;
      // Let eventual consistency settle before retrying the columns that didn't take.
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return wanted.length - remaining.length; // best-effort
  }

  // ─── View Presentation (cover image, color rules, cell wrap) ──
  // Endpoints captured 2026-04-30 (Recording 3 — Kanban + Gallery).

  /**
   * Set the cover-image field and crop/fit mode for Kanban or Gallery views.
   * Pass `coverColumnId: null` to remove the cover.
   */
  async setViewCover(appId, viewId, { coverColumnId, coverFitType } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const out = {};
    // Either or both fields can be passed; we issue the corresponding endpoint(s).
    if (coverColumnId !== undefined) {
      const url = `https://airtable.com/v0.3/view/${viewId}/updateCoverColumnId`;
      const res = await this.auth.postForm(url, this._mutationParams({ coverColumnId: coverColumnId || null }, appId), appId);
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`updateCoverColumnId failed (${res.status}): ${errBody}`);
      }
      out.coverColumnId = coverColumnId || null;
    }
    if (coverFitType !== undefined) {
      if (coverFitType !== 'fit' && coverFitType !== 'crop') {
        throw new Error(`setViewCover: coverFitType must be "fit" or "crop", got "${coverFitType}"`);
      }
      const url = `https://airtable.com/v0.3/view/${viewId}/updateCoverFitType`;
      const res = await this.auth.postForm(url, this._mutationParams({ coverFitType }, appId), appId);
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`updateCoverFitType failed (${res.status}): ${errBody}`);
      }
      out.coverFitType = coverFitType;
    }
    return { updated: true, viewId, ...out };
  }

  /**
   * Apply a color config to a view. Currently supports `type: "selectColumn"` —
   * card colors come from a single-select field's choice colors. Other types
   * (e.g. rule-based coloring) exist in Airtable's UI but aren't captured yet;
   * passing an unknown type is forwarded as-is so callers willing to experiment
   * aren't blocked.
   */
  async setViewColorConfig(appId, viewId, colorConfig) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    if (!colorConfig || typeof colorConfig !== 'object') {
      throw new Error('setViewColorConfig requires a colorConfig object');
    }
    const url = `https://airtable.com/v0.3/view/${viewId}/updateColorConfig`;
    const res = await this.auth.postForm(url, this._mutationParams({ colorConfig }, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateColorConfig failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  /**
   * The type of a view from the cached schema, or null when it cannot be resolved (view not found,
   * schema read failed). Used only to refuse a request that cannot work: a null never blocks one.
   */
  async _viewTypeOrNull(appId, viewId) {
    try {
      const data = await this.getApplicationData(appId);
      for (const table of data?.data?.tableSchemas || data?.data?.tables || []) {
        const match = (table.views || []).find((v) => v.id === viewId);
        if (match) return match.type ?? null;
      }
    } catch { /* the type is advice, not a precondition */ }
    return null;
  }

  /**
   * set_view_cell_wrap: wrap cell text (`shouldWrapCellValues`) and/or the header row
   * (`shouldAutoWrapHeaders`). At least one must be a boolean, or nothing is sent. A grid view has
   * no cell-wrap setting, so `shouldWrapCellValues` alone on one is refused before any request; with
   * the header setting too, only the header request is sent and the result carries a `note` that says
   * so. Otherwise the cell-wrap request goes first, and when one of two requests fails the error says
   * which setting was applied and which was not (a request with no definite answer: "may or may not
   * have been applied"). Returns `{ cells?, headers?, note? }`, the answers of the requests sent.
   */
  async setViewWrap(appId, viewId, { shouldWrapCellValues, shouldAutoWrapHeaders } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const wantCells = typeof shouldWrapCellValues === 'boolean';
    const wantHeaders = typeof shouldAutoWrapHeaders === 'boolean';
    if (!wantCells && !wantHeaders) throw new Error(CELL_WRAP_NEITHER);
    let sendCells = wantCells;
    const result = {};
    if (wantCells && (await this._viewTypeOrNull(appId, viewId)) === 'grid') {
      if (!wantHeaders) throw new Error(CELL_WRAP_GRID_REFUSAL);
      sendCells = false;
      result.note = CELL_WRAP_GRID_WITH_HEADERS;
    }
    // A setting's state after a failed request: a definite refusal changed nothing, any other failure may have.
    const state = (err, word) => (isDefiniteRefusal(err) ? `was not ${word}` : `may or may not have been ${word}`);
    const withOutcome = (err, sentence) => {
      const wrapped = new Error(`${err.message} (${sentence})`, { cause: err });
      if (err.code) wrapped.code = err.code;
      if (err.status) wrapped.status = err.status;
      return wrapped;
    };
    if (sendCells) {
      try {
        result.cells = await this.setViewCellWrap(appId, viewId, shouldWrapCellValues);
      } catch (err) {
        if (!wantHeaders) throw err;
        throw withOutcome(err, `shouldWrapCellValues ${state(err, 'applied')}; shouldAutoWrapHeaders was not sent.`);
      }
    }
    if (wantHeaders) {
      try {
        result.headers = await this.setViewHeaderWrap(appId, viewId, shouldAutoWrapHeaders);
      } catch (err) {
        if (!sendCells) throw err;
        throw withOutcome(err, `shouldWrapCellValues was applied; shouldAutoWrapHeaders ${state(err, 'applied')}.`);
      }
    }
    return result;
  }

  /** Wrap the header row of a grid view (recorded from the web app 2026-12-13: updateShouldAutoWrapHeaders). */
  async setViewHeaderWrap(appId, viewId, shouldAutoWrapHeaders) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/updateShouldAutoWrapHeaders`;
    const res = await this.auth.postForm(url, this._mutationParams({ shouldAutoWrapHeaders: !!shouldAutoWrapHeaders }, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw Object.assign(new Error(`updateShouldAutoWrapHeaders failed (${res.status}): ${errBody}`), { status: res.status });
    }
    return res.json();
  }

  /** Toggle whether long cell values wrap or truncate (not on grid views: see setViewWrap). */
  async setViewCellWrap(appId, viewId, shouldWrapCellValues) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const url = `https://airtable.com/v0.3/view/${viewId}/updateShouldWrapCellValues`;
    const payload = { shouldWrapCellValues: !!shouldWrapCellValues };
    let res;
    try {
      res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
    } catch (err) {
      // The transport throws a permanent 403 as FIELD_FORBIDDEN; the explanation belongs on it as well.
      if (err?.code === 'FIELD_FORBIDDEN' || /\(403\)/.test(String(err?.message))) {
        const wrapped = new Error(`${err.message} ${CELL_WRAP_403_NOTE}`, { cause: err });
        if (err.code) wrapped.code = err.code;
        throw wrapped;
      }
      throw err;
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw Object.assign(new Error(`updateShouldWrapCellValues failed (${res.status}): ${errBody}${res.status === 403 ? ` ${CELL_WRAP_403_NOTE}` : ''}`), { status: res.status });
    }
    return res.json();
  }

  // ─── Calendar metadata ────────────────────────────────────────
  // Endpoint captured 2026-04-30 (Recording 4).

  /**
   * Set the date-column ranges shown on a Calendar view. Each entry is either:
   *   { startColumnId }                       → single-point events
   *   { startColumnId, endColumnId }          → range events
   * The array form lets a single calendar overlay multiple date series at once.
   */
  async setCalendarDateColumns(appId, viewId, dateColumnRanges) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    if (!Array.isArray(dateColumnRanges) || dateColumnRanges.length === 0) {
      throw new Error('setCalendarDateColumns requires a non-empty dateColumnRanges array');
    }
    const url = `https://airtable.com/v0.3/view/${viewId}/updateCalendarDateColumnRanges`;
    const res = await this.auth.postForm(url, this._mutationParams({ dateColumnRanges }, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateCalendarDateColumnRanges failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  // ─── Form metadata (legacy form views) ────────────────────────
  // Endpoints captured 2026-04-30 (Recording 6). Builder-form ("Interfaces"
  // page/* endpoints) are intentionally out of scope — they're a separate
  // product surface.

  /**
   * Update one or more legacy-form-view metadata properties. Unset properties
   * are not touched. Each property maps to its own atomic endpoint; we fan
   * out so callers can patch multiple things in one logical operation.
   */
  async setFormMetadata(appId, viewId, props = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    const ops = [];
    if (props.description !== undefined)
      ops.push(['updateFormDescription', { description: props.description }]);
    if (props.afterSubmitMessage !== undefined)
      ops.push(['updateFormAfterSubmitMessage', { afterSubmitMessage: props.afterSubmitMessage }]);
    if (props.redirectUrl !== undefined)
      ops.push(['updateFormRedirectUrl', { redirectUrl: props.redirectUrl }]);
    if (props.refreshAfterSubmit !== undefined)
      ops.push(['updateFormRefreshAfterSubmit', { refreshAfterSubmit: props.refreshAfterSubmit }]);
    if (props.shouldAllowRequestCopyOfResponse !== undefined)
      ops.push(['updateFormShouldAllowRequestCopyOfResponse', { shouldAllowRequestCopyOfResponse: !!props.shouldAllowRequestCopyOfResponse }]);
    if (props.shouldAttributeResponses !== undefined)
      ops.push(['updateFormShouldAttributeResponses', { shouldAttributeResponses: !!props.shouldAttributeResponses }]);
    if (props.isAirtableBrandingRemoved !== undefined)
      ops.push(['updateFormIsAirtableBrandingRemoved', { isAirtableBrandingRemoved: !!props.isAirtableBrandingRemoved }]);

    if (ops.length === 0) {
      throw new Error('setFormMetadata requires at least one property to update');
    }

    const applied = {};
    for (const [endpoint, payload] of ops) {
      const url = `https://airtable.com/v0.3/view/${viewId}/${endpoint}`;
      const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`${endpoint} failed (${res.status}): ${errBody}`);
      }
      Object.assign(applied, payload);
    }
    return { updated: true, viewId, applied };
  }

  /**
   * Toggle email-on-submit notifications for a specific user on a form view.
   * Per-user, not per-form — that's why this is separate from setFormMetadata.
   */
  async setFormSubmissionNotification(appId, viewId, userId, shouldEnable) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(viewId, 'viewId');
    if (!userId || !userId.startsWith('usr')) {
      throw new Error(`setFormSubmissionNotification: expected userId to start with "usr", got "${userId}"`);
    }
    const url = `https://airtable.com/v0.3/view/${viewId}/updateFormSubmissionNotificationPreferencesForUser`;
    const payload = { userId, shouldEnable: !!shouldEnable };
    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateFormSubmissionNotificationPreferencesForUser failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  // ─── Field Extra Operations ───────────────────────────────────

  /**
   * Update a field's description.
   * Real endpoint: /v0.3/column/{id}/updateDescription
   */
  async updateFieldDescription(appId, fieldId, description) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(fieldId, 'fieldId');
    const url = `https://airtable.com/v0.3/column/${fieldId}/updateDescription`;

    const res = await this.auth.postForm(url, this._mutationParams({ description }, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateFieldDescription failed (${res.status}): ${errBody}`);
    }

    return res.json();
  }

  /**
   * Duplicate (clone) a field.
   * Real endpoint: /v0.3/column/{newFieldId}/createAsClone
   * Note: activeViewId is required — if not provided, resolves the first view in the table.
   */
  async duplicateField(appId, tableId, sourceFieldId, { duplicateCells = false, activeViewId = null } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(sourceFieldId, 'sourceFieldId');
    // activeViewId is required by Airtable — resolve if not provided
    if (!activeViewId) {
      const table = await this.resolveTable(appId, tableId);
      const views = table.views || [];
      if (views.length > 0) activeViewId = views[0].id;
    }

    const columnId = 'fld' + this._genRandomId();
    const url = `https://airtable.com/v0.3/column/${columnId}/createAsClone`;

    const payload = {
      tableId,
      activeViewId,
      columnIdToClone: sourceFieldId,
      shouldDuplicateCells: duplicateCells,
      afterOverallColumnIndex: null,
    };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`duplicateField failed (${res.status}): ${errBody}`);
    }

    this.cache.invalidate(appId);
    const data = await res.json().catch(() => ({}));
    return { columnId, ...data };
  }

  // ─── Extension/Block Operations ───────────────────────────────

  /**
   * Create a new block (extension) in a base.
   * Endpoint: /v0.3/block/{blkId}/create
   * Payload: { name, applicationId, latestReleaseId }
   */
  async createBlock(appId, name, latestReleaseId) {
    assertAirtableId(appId, 'appId');
    const blockId = 'blk' + this._genRandomId();
    const url = `https://airtable.com/v0.3/block/${blockId}/create`;

    const payload = {
      name,
      applicationId: appId,
      latestReleaseId,
    };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`createBlock failed (${res.status}): ${errBody}`);
    }

    const data = await res.json().catch(() => ({}));
    return { blockId, ...data };
  }

  /**
   * Create a block installation page (dashboard).
   * Endpoint: /v0.3/blockInstallationPage/{bipId}/create
   */
  async createBlockInstallationPage(appId, name) {
    assertAirtableId(appId, 'appId');
    const pageId = 'bip' + this._genRandomId();
    const url = `https://airtable.com/v0.3/blockInstallationPage/${pageId}/create`;

    const payload = {
      applicationId: appId,
      name,
      developmentBlockId: null,
      developerUserId: null,
    };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`createBlockInstallationPage failed (${res.status}): ${errBody}`);
    }

    const data = await res.json().catch(() => ({}));
    return { pageId, ...data };
  }

  /**
   * Install a block on a dashboard page.
   * Endpoint: /v0.3/blockInstallation/{bliId}/create
   */
  async installBlock(appId, blockId, pageId, name, { type = 'release' } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(blockId, 'blockId');
    assertAirtableId(pageId, 'pageId');
    const installationId = 'bli' + this._genRandomId();
    const url = `https://airtable.com/v0.3/blockInstallation/${installationId}/create`;

    const payload = {
      blockInstallationPageId: pageId,
      blockId,
      name,
      type,
    };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`installBlock failed (${res.status}): ${errBody}`);
    }

    const data = await res.json().catch(() => ({}));
    return { installationId, ...data };
  }

  /**
   * Update block installation state (enable/disable).
   * Endpoint: /v0.3/blockInstallation/{bliId}/updateState
   */
  async updateBlockInstallationState(appId, installationId, state) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(installationId, 'installationId');
    const url = `https://airtable.com/v0.3/blockInstallation/${installationId}/updateState`;

    const res = await this.auth.postForm(url, this._mutationParams({ state }, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateBlockInstallationState failed (${res.status}): ${errBody}`);
    }

    return res.json();
  }

  /**
   * Rename a block installation.
   * Endpoint: /v0.3/blockInstallation/{bliId}/updateName
   */
  async renameBlockInstallation(appId, installationId, name) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(installationId, 'installationId');
    const url = `https://airtable.com/v0.3/blockInstallation/${installationId}/updateName`;

    const res = await this.auth.postForm(url, this._mutationParams({ name }, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`renameBlockInstallation failed (${res.status}): ${errBody}`);
    }

    return res.json();
  }

  /**
   * Duplicate a block installation.
   * Endpoint: /v0.3/blockInstallation/{newBliId}/createAsClone
   */
  async duplicateBlockInstallation(appId, sourceInstallationId, pageId) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(sourceInstallationId, 'sourceInstallationId');
    assertAirtableId(pageId, 'pageId');
    const installationId = 'bli' + this._genRandomId();
    const url = `https://airtable.com/v0.3/blockInstallation/${installationId}/createAsClone`;

    const payload = {
      blockInstallationIdToClone: sourceInstallationId,
      blockInstallationPageId: pageId,
    };

    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`duplicateBlockInstallation failed (${res.status}): ${errBody}`);
    }

    const data = await res.json().catch(() => ({}));
    return { installationId, ...data };
  }

  /**
   * Remove a block installation.
   * Endpoint: /v0.3/blockInstallation/{bliId}/destroy
   */
  async removeBlockInstallation(appId, installationId) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(installationId, 'installationId');
    const url = `https://airtable.com/v0.3/blockInstallation/${installationId}/destroy`;

    const res = await this.auth.postForm(url, this._mutationParams({}, appId), appId);

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`removeBlockInstallation failed (${res.status}): ${errBody}`);
    }

    return res.json();
  }

  // ─── Row Templates ──────────────────────────────────────────────────────────
  // Endpoints captured 2026-05-01. Template IDs are rtp-prefixed and generated
  // client-side (same pattern as view sections).

  /**
   * List a table's record templates. They are NOT in the scaffolding data (which only names the
   * tables): each table of the application read (`application/{appId}/read`, the call behind
   * resolveTable) carries them under `rowTemplatesById`, an object keyed by template id.
   * The schema cache lives 15 s and the template mutations do not invalidate it, so this read is
   * always fresh: a list right after a create, rename or delete must not be stale.
   */
  async listRowTemplates(appId, tableId) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    this.cache.invalidate(appId);
    const table = await this.resolveTable(appId, tableId);
    const byId = table?.rowTemplatesById && typeof table.rowTemplatesById === 'object' ? table.rowTemplatesById : {};
    const templates = Object.values(byId).map((t) => ({
      id: t.id,
      name: t.name,
      description: t.description ?? null,
      createdTime: t.createdTime,
      cellObjectsByColumnId: t.cellObjectsByColumnId ?? {},
      visibleColumnIds: t.metadata?.visibleColumnIdsByTableId?.[tableId]?.orderedVisibleColumnIds ?? null,
    }));
    return { tableId, templates, _raw: byId };
  }

  async createRowTemplate(appId, tableId, name) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    const templateId = 'rtp' + this._genRandomId();
    const url = `https://airtable.com/v0.3/rowTemplate/${templateId}/create`;
    const res = await this.auth.postForm(url, this._mutationParams({ tableId, name: name || 'New template' }, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`createRowTemplate failed (${res.status}): ${errBody}`);
    }
    return { templateId, ...(await res.json()) };
  }

  async renameRowTemplate(appId, templateId, name) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(templateId, 'templateId');
    const url = `https://airtable.com/v0.3/rowTemplate/${templateId}/updateName`;
    const res = await this.auth.postForm(url, this._mutationParams({ name }, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`renameRowTemplate failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  async updateRowTemplateDescription(appId, templateId, description) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(templateId, 'templateId');
    const url = `https://airtable.com/v0.3/rowTemplate/${templateId}/updateDescription`;
    const res = await this.auth.postForm(url, this._mutationParams({ description }, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`updateRowTemplateDescription failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  async setRowTemplateCell(appId, templateId, columnId, cellObject) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(columnId, 'columnId');
    assertAirtableId(templateId, 'templateId');
    const url = `https://airtable.com/v0.3/rowTemplate/${templateId}/updateCell`;
    const res = await this.auth.postForm(url, this._mutationParams({ columnId, cellObject }, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`setRowTemplateCell failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  async setRowTemplateVisibleColumns(appId, templateId, columnIds, isPartialSelection = true) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(templateId, 'templateId');
    const url = `https://airtable.com/v0.3/rowTemplate/${templateId}/updateVisibleColumns`;
    const res = await this.auth.postForm(
      url,
      this._mutationParams({ isPartialSelection, orderedVisibleColumnIds: columnIds }, appId),
      appId,
    );
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`setRowTemplateVisibleColumns failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  async duplicateRowTemplate(appId, sourceTemplateId, tableId, newName) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    const newTemplateId = 'rtp' + this._genRandomId();
    assertAirtableId(sourceTemplateId, 'sourceTemplateId');
    const url = `https://airtable.com/v0.3/rowTemplate/${sourceTemplateId}/duplicate`;
    const res = await this.auth.postForm(
      url,
      this._mutationParams({ tableId, newRowTemplateId: newTemplateId, newRowTemplateName: newName ?? null }, appId),
      appId,
    );
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`duplicateRowTemplate failed (${res.status}): ${errBody}`);
    }
    return { newTemplateId, ...(await res.json()) };
  }

  async applyRowTemplate(appId, templateId) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(templateId, 'templateId');
    const url = `https://airtable.com/v0.3/rowTemplate/${templateId}/instantiate`;
    const res = await this.auth.postForm(url, this._mutationParams({}, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`applyRowTemplate failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  async deleteRowTemplate(appId, templateId) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(templateId, 'templateId');
    const url = `https://airtable.com/v0.3/rowTemplate/${templateId}/destroy`;
    const res = await this.auth.postForm(url, this._mutationParams({ shouldDestroyRecursively: true }, appId), appId);
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`deleteRowTemplate failed (${res.status}): ${errBody}`);
    }
    return res.json();
  }

  // ─── Helpers ──────────────────────────────────────────────────

  // ─── Record Read ──────────────────────────────────────────────

  /**
   * Query records from a view via the readQueries snapshot endpoint.
   * Uses allowMsgpackOfResult:false to get a JSON response.
   *
   * @param {string} appId
   * @param {string} tableId
   * @param {string} viewId
   * @param {{ columnIds?: string[], limit?: number }} options
   */
  async queryRecords(appId, tableId, viewId, { columnIds, limit = 100, search } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    assertAirtableId(viewId, 'viewId');

    let resolvedColumnIds = columnIds;
    if (!resolvedColumnIds || resolvedColumnIds.length === 0) {
      const table = await this.resolveTable(appId, tableId);
      resolvedColumnIds = (table.columns || table.fields || []).map(f => f.id);
    }

    const queryId = 'qry' + this._genRandomId();
    const clampedLimit = Math.max(1, Math.min(limit ?? 100, 1000));

    const payload = {
      queries: [{
        id: queryId,
        spec: {
          source: { type: 'view', tableId, viewId },
          columnIds: resolvedColumnIds,
          filters: null,
          sorts: [],
          limit: clampedLimit,
        },
        realm: { type: 'application' },
        mayHaveAcceptableAuthorizationError: false,
      }],
      subscribeToRealtimeUpdates: false,
      allowMsgpackOfResult: false,
    };

    const url = `https://airtable.com/v0.3/application/${appId}/readQueries`;
    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`readQueries failed (${res.status}): ${errText}`);
    }

    // Fetch as text first so a non-JSON (msgpack) response surfaces as an error
    // instead of silently returning empty results.
    const text = await res.text().catch(() => '');
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new Error(
        `readQueries returned non-JSON (${text.length} bytes, first byte 0x${text.charCodeAt(0).toString(16)}). ` +
        `The server may not be honoring allowMsgpackOfResult:false. ` +
        `Try re-authenticating or filing a bug.`,
      );
    }

    // Surface query-level failures (e.g. bad viewId, permissions).
    const failure = data?.data?.failureReasonByQueryId?.[queryId];
    if (failure) throw new Error(`readQueries query failed: ${JSON.stringify(failure)}`);

    // Response structure (captured 2026-05-21):
    //   data.querySlices[0].rowIds          — ordered record IDs for this query
    //   data.tableDataById[tableId]
    //     .partialRowById[rowId]
    //     .cellValuesByColumnId             — resolved cell values per field
    const slice = data?.data?.querySlices?.[0] || {};
    const rowIds = slice.rowIds || [];
    const tableData = data?.data?.tableDataById?.[tableId] || {};

    const mapped = rowIds.map(rowId => {
      const rowData = tableData.partialRowById?.[rowId] || {};
      return { id: rowId, fields: rowData.cellValuesByColumnId || {} };
    });

    // Client-side substring search across all resolved field values (including lookup fields).
    // This avoids the FIND()/SEARCH() formula limitation of the REST API that doesn't reach
    // into lookup-resolved strings.
    const filtered = search
      ? (() => {
          const needle = search.toLowerCase();
          return mapped.filter(r =>
            Object.values(r.fields).some(v => {
              if (v === null || v === undefined) return false;
              if (Array.isArray(v)) return v.some(item => String(item).toLowerCase().includes(needle));
              return String(v).toLowerCase().includes(needle);
            })
          );
        })()
      : mapped;

    return {
      summary: {
        tableId,
        viewId,
        limit: clampedLimit,
        search: search || null,
        count: filtered.length,
        rows: filtered,
      },
      raw: data,
    };
  }

  // ─── Record Write ─────────────────────────────────────────────

  /**
   * Duplicate records in the same table with the request Airtable's web app sends for "Duplicate
   * record" (recorded 2026-12-13): the ordinary `row/<new id>/create` with ONE extra key,
   * `serverShouldFillInMissingColumnsFromRowWithId` = the source record's id. Airtable itself copies every column the
   * request leaves out, attachments included (its answer lists the attachments it skipped). One request per record, sent by
   * `createRecords` (id generation, rate gate and the no-answer handling stay there).
   *
   * The web app also sends `afterOverallRowIndex` (where the copy sits in the view) and the value of
   * the group's select cell. This sends neither: the copy then lands where a new row lands, and
   * computing the source row's position would need a read. Leaving them out is untested against Airtable.
   *
   * What Airtable answers for a source id that does not exist was not recorded: whatever error comes
   * back is that row's failure; the table is not read to check first.
   *
   * @param {string} appId
   * @param {string} tableId
   * @param {string} viewId  the view the new rows are added to (the request's activeViewId)
   * @param {string[]} sourceRowIds
   * @returns {Promise<{duplicated: {sourceRowId:string, newRowId:string}[], failed: {sourceRowId:string, error:string, possiblyCreatedRowId?:string}[], skippedAttachments?: {sourceRowId:string, newRowId:string, skipped:object[], skippedOmitted?:number}[]}>}
   */
  async duplicateRecords(appId, tableId, viewId, sourceRowIds) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    assertAirtableId(viewId, 'viewId');

    if (!Array.isArray(sourceRowIds) || sourceRowIds.length === 0) {
      throw new Error('sourceRowIds must be a non-empty array of record IDs');
    }
    if (sourceRowIds.some((id) => typeof id !== 'string' || id.length === 0)) {
      throw new Error('sourceRowIds must contain only record IDs (non-empty strings)');
    }

    const res = await this.createRecords(
      appId, tableId,
      sourceRowIds.map((id, index) => ({ cellValuesByColumnId: {}, sourceKey: index, copyFromRowId: id })),
      { viewId, allowCopyFrom: true },
    );

    const duplicated = [];
    const skippedAttachments = [];
    for (const c of res.created) {
      const sourceRowId = sourceRowIds[c.sourceKey];
      duplicated.push({ sourceRowId, newRowId: c.rowId });
      if (Array.isArray(c.skippedAttachments) && c.skippedAttachments.length > 0) {
        const entry = { sourceRowId, newRowId: c.rowId, skipped: c.skippedAttachments.slice(0, DUPLICATE_SKIPPED_CAP) };
        if (c.skippedAttachments.length > DUPLICATE_SKIPPED_CAP) entry.skippedOmitted = c.skippedAttachments.length - DUPLICATE_SKIPPED_CAP;
        skippedAttachments.push(entry);
      }
    }
    // A create that got no answer may have made the row: hand the caller its id (the error text says so).
    const failed = res.failed.map((f) => ({
      sourceRowId: sourceRowIds[f.sourceKey],
      error: f.error,
      ...(f.mayExist ? { possiblyCreatedRowId: f.rowId } : {}),
    }));

    const result = { duplicated, failed };
    if (skippedAttachments.length > 0) result.skippedAttachments = skippedAttachments;
    return result;
  }

  /**
   * Create a cross-base data transfer policy (step 1 of server-side attachment copy).
   *
   * POSTs to `application/{sourceAppId}/createDataTransferPolicyV2` and returns the
   * `signedDataTransferPolicy` object needed by `pasteAttachmentsCrossBase`.
   *
   * @param {string} sourceAppId
   * @param {string} tableId            - SOURCE table ID
   * @param {{rowId:string, columnId:string, attachmentId:string}[]} attachmentIdsWithCellLocation
   * @returns {Promise<object>}         - signedDataTransferPolicy { version, data }
   */
  async createDataTransferPolicy(sourceAppId, tableId, attachmentIdsWithCellLocation) {
    const payload = { attachmentIdsWithCellLocation, tableId };
    const url = `https://airtable.com/v0.3/application/${sourceAppId}/createDataTransferPolicyV2`;
    const res = await this.auth.postForm(url, this._mutationParams(payload, sourceAppId), sourceAppId);

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`createDataTransferPolicy failed (${res.status}): ${errText}`);
    }

    const data = await res.json().catch(() => ({}));
    return data?.data?.signedDataTransferPolicy;
  }

  /**
   * Paste attachments cross-base via server-side transfer (step 2 of cross-base attachment copy).
   *
   * POSTs to `table/{destTableId}/pasteCells` using a signed data transfer policy acquired from
   * `createDataTransferPolicy`. The operation SETS (replaces) the target cells, so re-running is
   * idempotent — no duplicate attachments accumulate.
   *
   * @param {string} destAppId
   * @param {string} destTableId
   * @param {object} opts
   * @param {string}   opts.viewId
   * @param {string}   opts.sourceAppId
   * @param {string}   opts.sourceTableId
   * @param {Array}    opts.sourceColumnConfigs     - [{id, name, type, typeOptions}]
   * @param {Array}    opts.sourceCellValues2dArray - [rowIdx][colIdx] = attachment array
   * @param {string[]} opts.targetRowIds
   * @param {string[]} opts.targetColumnIds
   * @param {object}   opts.signedDataTransferPolicy
   * @param {string[]} opts.sourceRowIds
   * @returns {Promise<object>} - { numUpdatedCells, pastedRowIds, pastedColumnIds, skippedAttachments, ... }
   */
  async pasteAttachmentsCrossBase(destAppId, destTableId, {
    viewId,
    sourceAppId,
    sourceTableId,
    sourceColumnConfigs,
    sourceCellValues2dArray,
    targetRowIds,
    targetColumnIds,
    signedDataTransferPolicy,
    sourceRowIds,
  }) {
    const payload = {
      viewId,
      sourceApplicationId: sourceAppId,
      sourceTableId,
      sourceColumnConfigs,
      sourceCellValues2dArray,
      targetRowIds,
      targetColumnIds,
      signedDataTransferPolicy,
      isCut: false,
      sourceRowIds,
    };

    const url = `https://airtable.com/v0.3/table/${destTableId}/pasteCells`;
    const res = await this.auth.postForm(url, this._mutationParams(payload, destAppId), destAppId);

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`pasteAttachmentsCrossBase failed (${res.status}): ${errText}`);
    }

    const data = await res.json().catch(() => ({}));
    return data?.data || {};
  }

  /**
   * `prepareCells` for one row, with ONE fresh schema read per tool call. The schema comes from a cache
   * of up to 15 s, so a field or a select choice added in Airtable's own UI a moment ago is refused as "no
   * such field" / "is not a choice". Before such a refusal stands, the cache entry is dropped and the table
   * is read again (once per call, whatever the number of rows); the row is then checked against the fresh
   * schema, and every later row of the call too. `ctx = { table, refreshed }` is the call's state. Nothing
   * is read when the row passes the first time, or fails for another reason. A failed fresh read leaves the
   * cached answer standing.
   */
  async _prepareRow(entries, ctx, appId, tableId, mode) {
    let checked = prepareCells(entries, ctx.table, { mode });
    if (checked.error && checked.schemaMayBeStale && !ctx.refreshed) {
      ctx.refreshed = true;
      this.cache.invalidate(appId);
      const fresh = await this.resolveTable(appId, tableId).catch(() => null);
      if (fresh) {
        ctx.table = fresh;
        checked = prepareCells(entries, ctx.table, { mode });
      }
    }
    return checked;
  }

  /**
   * Ids of the date columns of `table` (see record-cells.js), or null when the table is unknown.
   * @param {object|null} table
   * @returns {Set<string>|null}
   */
  _dateColumnIds(table) {
    if (!table) return null;
    const columns = table.columns || table.fields || [];
    return new Set(columns.filter(isDateColumn).map((c) => c.id));
  }

  /**
   * [columnId, value] entries with date values converted to the canonical timestamp. Only values
   * of date columns are touched; everything else (and a column id missing from the schema) passes
   * through. Returns NEW entries, never mutates the caller's. Throws `<fieldId>: <message>` for an
   * impossible date.
   */
  _normalizeDateEntries(entries, dateColumnIds) {
    return entries.map(([columnId, value]) => {
      if (!dateColumnIds.has(columnId) || !needsDateNormalization(value)) return [columnId, value];
      try {
        return [columnId, normalizeDateCellValue(value)];
      } catch (err) {
        throw new Error(`${columnId}: ${err.message}`);
      }
    });
  }

  /**
   * Create records (one row per item). The client generates each rowId locally
   * (Airtable accepts a client-supplied rec ID in the URL), so the returned
   * rowId is final — no response parsing needed for the ID map.
   * Per-row isolation: a failing row is collected in `failed`, not thrown.
   *
   * @param {string} appId
   * @param {string} tableId
   * @param {{cellValuesByColumnId: object, sourceKey?: string, copyFromRowId?: string}[]} rows
   *   `copyFromRowId` (duplicate_records only; honoured only with `allowCopyFrom`, so a create_records row that carries the key is
   *   an ordinary row): the id of a record in the same table; sent as
   *   `serverShouldFillInMissingColumnsFromRowWithId`, so Airtable fills every column the row leaves out from that record. The
   *   answer is then read and a created entry carries `skippedAttachments` (what Airtable did not copy) when it lists any.
   *   A row without the key sends and reads exactly what it always did.
   * @param {{viewId?: string, gate?: Function, validate?: boolean, allowCopyFrom?: boolean}} [opts]
   *   `allowCopyFrom` (duplicateRecords sets it, nothing else does): honour each row's `copyFromRowId`.
   *   `validate` (the create_records tool sets it; the sync engine does not): read the table schema
   *   and check every cell of a row with `prepareCells` before the row's request. A row that fails a
   *   check is reported failed and nothing is sent for it. All cells of a row travel in ONE request,
   *   so a failed row wrote nothing. A failed entry for a request with no definite answer (a timeout, a
   *   network error, or a status of 500 or above) also carries `rowId` (the id this call sent) and
   *   `mayExist: true`: Airtable may have created that row, and `error` says so. A refusal Airtable answered
   *   (a status below 500) carries neither: nothing was created.
   *   With `validate`, a row refused for an unknown column or a select value that is no choice is checked
   *   once more against a fresh schema (one fresh read per call, none when every row passes).
   * @returns {Promise<{created: {rowId:string, sourceKey:any, skippedAttachments?:object[]}[], failed: {sourceKey:any, error:string, rowId?:string, mayExist?:true}[]}>}
   */
  async createRecords(appId, tableId, rows, { viewId, gate, validate = false, allowCopyFrom = false } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error('rows must be a non-empty array');
    }
    if (viewId) assertAirtableId(viewId, 'viewId');
    // `gate` wraps each per-row POST so a caller (the records sync) can pace/retry the INNER
    // requests under a phase-local rate limiter — without throttling the shared auth queue that
    // also serves interactive tool calls. Defaults to pass-through.
    const g = gate || ((fn) => fn());
    let activeViewId = viewId;
    let table = null;
    if (!activeViewId) {
      table = await this.resolveTable(appId, tableId);
      activeViewId = (table.views || [])[0]?.id || null;
    }

    // Date values (record-cells.js): the schema is read only when a value needs converting, so a
    // caller that already sends canonical values (the sync engine) pays no extra request. The table
    // fetched for the view above is reused; if the lookup itself fails the values go out unchanged.
    let dateColumnIds = null;
    if (validate && !table) table = await this.resolveTable(appId, tableId).catch(() => null);
    const checkCtx = validate && table ? { table, refreshed: false } : null; // a failed lookup sends the values unchanged
    if (!checkCtx && rows.some((r) => Object.values(r?.cellValuesByColumnId || {}).some(needsDateNormalization))) {
      if (!table) table = await this.resolveTable(appId, tableId).catch(() => null);
      dateColumnIds = this._dateColumnIds(table);
    }

    const created = [];
    const failed = [];
    for (const row of rows) {
      const rowId = 'rec' + this._genRandomId();
      let cells = row.cellValuesByColumnId || {};
      if (checkCtx) {
        const checked = await this._prepareRow(Object.entries(cells), checkCtx, appId, tableId, 'create');
        if (checked.error) {
          failed.push({ sourceKey: row.sourceKey ?? null, error: checked.error });
          continue;
        }
        cells = Object.fromEntries(checked.entries);
      } else if (dateColumnIds) {
        try {
          cells = Object.fromEntries(this._normalizeDateEntries(Object.entries(cells), dateColumnIds));
        } catch (err) {
          failed.push({ sourceKey: row.sourceKey ?? null, error: String(err?.message || err) });
          continue;
        }
      }
      const payload = { tableId, cellValuesByColumnId: cells };
      if (activeViewId) payload.activeViewId = activeViewId;
      const copyFrom = allowCopyFrom && row.copyFromRowId ? row.copyFromRowId : null;
      if (copyFrom) payload.serverShouldFillInMissingColumnsFromRowWithId = copyFrom;
      const url = `https://airtable.com/v0.3/row/${rowId}/create`;
      try {
        const res = await g(() => this.auth.postForm(url, this._mutationParams(payload, appId), appId));
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          const error = `createRecords row failed (${res.status}): ${body}`;
          if (isUncertainStatus(res.status)) {
            // A 5xx answer does not say whether the row was created (a 502 or 504 can follow the write).
            failed.push({
              sourceKey: row.sourceKey ?? null,
              error: `${error}. Airtable answered with an error status that does not say whether the request was carried out, so row ${rowId} may or may not have been created: look for it before creating this record again.`,
              rowId,
              mayExist: true,
            });
          } else {
            failed.push({ sourceKey: row.sourceKey ?? null, error });
          }
          continue;
        }
        const entry = { rowId, sourceKey: row.sourceKey ?? null };
        if (copyFrom) {
          // The answer of a duplicate lists the attachments Airtable did not copy; an unreadable body does not undo the create.
          const answer = await res.json().catch(() => null);
          const skipped = answer?.data?.skippedAttachments;
          if (Array.isArray(skipped) && skipped.length > 0) entry.skippedAttachments = skipped;
        }
        created.push(entry);
      } catch (err) {
        const text = String(err?.message || err);
        if (isDefiniteRefusal(err)) {
          failed.push({ sourceKey: row.sourceKey ?? null, error: text });
        } else {
          // No answer came back (timeout, network error): Airtable may have created the row under the id this client chose.
          failed.push({
            sourceKey: row.sourceKey ?? null,
            error: `${text}. The request got no answer, so row ${rowId} may or may not have been created: look for it before creating this record again.`,
            rowId,
            mayExist: true,
          });
        }
      }
    }
    return { created, failed };
  }

  /**
   * Update records' PRIMITIVE / single-select cells via updatePrimitiveCell, one request per cell.
   * Array cells (multi-select / link / attachment) are NOT handled here — the
   * engine sets those via pasteCells (Milestone 3) where column configs exist.
   *
   * A request that fails mid-row leaves the cells before it written, so a failed entry says which:
   * `{ rowId, error, failedColumnId, writtenColumnIds, notAttemptedColumnIds }`. A row that fails
   * BEFORE its first request (empty, bad date, failed `validate` check) has only `{ rowId, error }`.
   * When the failing request got no definite answer (a timeout, a network error, a status of 500 or
   * above), the entry also has `failedCellMayHaveBeenWritten: true` and `error` says that cell may be written;
   * a refusal Airtable answered (a status below 500, FIELD_FORBIDDEN) does not.
   *
   * @param {string} appId
   * @param {string} tableId   (kept for symmetry / future routing)
   * @param {{rowId:string, cellValuesByColumnId:object}[]} updates
   * @param {{gate?: Function, validate?: boolean}} [opts]
   *   `validate` (the update_records tool sets it; the sync engine does not): read the table schema
   *   and check every cell of a row with `prepareCells` before the row's first request — unknown or
   *   computed columns, select names (turned into ids), arrays (refused), dates.
   * @returns {Promise<{updated:{rowId:string}[], failed:{rowId:string, error:string, failedColumnId?:string, writtenColumnIds?:string[], notAttemptedColumnIds?:string[], failedCellMayHaveBeenWritten?:true}[]}>}
   */
  async updateRecords(appId, tableId, updates, { gate, validate = false } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    if (!Array.isArray(updates) || updates.length === 0) {
      throw new Error('updates must be a non-empty array');
    }
    const g = gate || ((fn) => fn()); // see createRecords: paces inner per-cell POSTs when supplied
    // Without `validate`, date values only: same rule as createRecords — one schema read, only when a value needs converting.
    let dateColumnIds = null;
    let checkCtx = null;
    if (validate) {
      const checkTable = await this.resolveTable(appId, tableId).catch(() => null); // a failed lookup sends the values unchanged
      if (checkTable) checkCtx = { table: checkTable, refreshed: false };
    }
    if (!checkCtx && updates.some((u) => Object.values(u?.cellValuesByColumnId || {}).some(needsDateNormalization))) {
      dateColumnIds = this._dateColumnIds(await this.resolveTable(appId, tableId).catch(() => null));
    }
    const updated = [];
    const failed = [];
    for (const u of updates) {
      try {
        assertAirtableId(u.rowId, 'rowId');
        let entries = Object.entries(u.cellValuesByColumnId || {});
        if (entries.length === 0) {
          failed.push({ rowId: u.rowId, error: 'cellValuesByColumnId is empty — nothing to update' });
          continue;
        }
        if (checkCtx) {
          // every cell is checked before the first is posted: a row with one bad cell writes nothing
          const checked = await this._prepareRow(entries, checkCtx, appId, tableId, 'update');
          if (checked.error) {
            failed.push({ rowId: u.rowId, error: checked.error });
            continue;
          }
          entries = checked.entries;
        } else if (dateColumnIds) {
          // every cell is converted before the first is posted: a row with one impossible date writes nothing
          try {
            entries = this._normalizeDateEntries(entries, dateColumnIds);
          } catch (err) {
            failed.push({ rowId: u.rowId, error: String(err?.message || err) });
            continue;
          }
        }
        const url = `https://airtable.com/v0.3/row/${u.rowId}/updatePrimitiveCell`;
        const writtenColumnIds = [];
        let rowFailed = null;
        let failedColumnId = null;
        let cellMayHaveBeenWritten = false;
        for (const [columnId, cellValue] of entries) {
          try {
            const res = await g(() => this.auth.postForm(url, this._mutationParams({ columnId, cellValue }, appId), appId));
            if (!res.ok) {
              const body = await res.text().catch(() => '');
              rowFailed = `updatePrimitiveCell ${columnId} failed (${res.status}): ${body}`;
              failedColumnId = columnId;
              if (isUncertainStatus(res.status)) {
                // A 5xx answer does not say whether the cell was written.
                cellMayHaveBeenWritten = true;
                rowFailed = `${rowFailed}. Airtable answered with an error status that does not say whether the request was carried out, so ${columnId} may or may not have been written.`;
              }
              break;
            }
            writtenColumnIds.push(columnId);
          } catch (err) {
            rowFailed = String(err?.message || err); // e.g. FIELD_FORBIDDEN thrown by the transport
            failedColumnId = columnId;
            if (!isDefiniteRefusal(err)) {
              // No answer came back (timeout, network error): this cell may be written although the request failed.
              cellMayHaveBeenWritten = true;
              rowFailed = `${rowFailed}. The request got no answer, so ${columnId} may or may not have been written.`;
            }
            break;
          }
        }
        if (rowFailed) {
          const notAttemptedColumnIds = entries.map(([id]) => id).slice(writtenColumnIds.length + 1);
          failed.push({
            rowId: u.rowId, error: rowFailed, failedColumnId, writtenColumnIds, notAttemptedColumnIds,
            ...(cellMayHaveBeenWritten ? { failedCellMayHaveBeenWritten: true } : {}),
          });
        } else {
          updated.push({ rowId: u.rowId });
        }
      } catch (err) {
        failed.push({ rowId: u.rowId ?? '(unknown)', error: String(err?.message || err) });
      }
    }
    return { updated, failed };
  }

  /**
   * Delete records in one native batch call (destroyMultipleRows).
   *
   * @param {string} appId
   * @param {string} tableId
   * @param {string[]} rowIds
   * @param {{viewId?: string}} [opts]
   * @returns {Promise<{deleted:number, actionId:string|null}>}
   * @note deleted count is optimistic (rowIds.length); the server may skip already-deleted rows.
   */
  async deleteRecords(appId, tableId, rowIds, { viewId } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(tableId, 'tableId');
    if (!Array.isArray(rowIds) || rowIds.length === 0) {
      throw new Error('rowIds must be a non-empty array');
    }
    if (viewId) assertAirtableId(viewId, 'viewId');
    let activeViewId = viewId;
    if (!activeViewId) {
      const table = await this.resolveTable(appId, tableId);
      activeViewId = (table.views || [])[0]?.id || null;
    }
    const payload = { rowIds };
    if (activeViewId) payload.activeViewId = activeViewId;
    const url = `https://airtable.com/v0.3/table/${tableId}/destroyMultipleRows`;
    const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`destroyMultipleRows failed (${res.status}): ${body}`);
    }
    const data = (await res.json().catch(() => ({})))?.data || {};
    return { deleted: rowIds.length, actionId: data.actionId || null };
  }

  /** Raw S3 presigned PUT of file bytes. Returns { ok, etag, error? }. Overridable in tests. */
  async _putBytes(presignedUrl, bytes, checksumB64) {
    try {
      // Captured presigned URL signs only `host;x-amz-checksum-sha256` (X-Amz-SignedHeaders),
      // so we send exactly that one header — adding others (e.g. Content-Type) is unnecessary
      // and risks a signature mismatch if S3 ever signs them.
      const res = await fetch(presignedUrl, {
        method: 'PUT',
        body: bytes,
        headers: { 'x-amz-checksum-sha256': checksumB64 },
      });
      if (!res.ok) return { ok: false, error: `S3 PUT failed (${res.status})` };
      return { ok: true, etag: res.headers.get('etag') || '' };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  /**
   * Upload a file into an attachment cell via the 5-step multipart flow.
   * Soft-fails (returns {ok:false,error}) instead of throwing, so one bad
   * attachment doesn't abort a record sync.
   *
   * @param {string} appId
   * @param {string} rowId
   * @param {string} columnId
   * @param {{bytes: Buffer|Uint8Array, filename: string, contentType: string}} file
   * @returns {Promise<{ok:boolean, attachmentId?:string, url?:string, error?:string}>}
   */
  async uploadAttachment(appId, rowId, columnId, { bytes, filename, contentType }) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(rowId, 'rowId');
    assertAirtableId(columnId, 'columnId');
    const checksumB64 = createHash('sha256').update(bytes).digest('base64');
    const post = async (verb, payload) => {
      const url = `https://airtable.com/v0.3/application/${appId}/${verb}`;
      const res = await this.auth.postForm(url, this._mutationParams(payload, appId), appId);
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`${verb} failed (${res.status}): ${body}`);
      }
      return (await res.json().catch(() => ({})))?.data || {};
    };
    try {
      const create = await post('createMultipartUpload', {
        uploadCandidate: { contentLength: bytes.length, filename, contentType, directUploadUserContentPurpose: 'directUploadAttachment' },
      });
      const getUrl = await post('getUrlMultipartUpload', {
        uploadPartCandidate: { uploadId: create.uploadId, objectKey: create.objectKey, partNumber: 1, checksumSHA256: checksumB64, directUploadUserContentPurpose: 'directUploadAttachment' },
      });
      if (!getUrl.presignedUrl) return { ok: false, error: 'getUrlMultipartUpload: no presignedUrl in response' };
      const put = await this._putBytes(getUrl.presignedUrl, bytes, checksumB64);
      if (!put.ok) return { ok: false, error: put.error };
      const complete = await post('completeMultipartUpload', {
        multipartUploadComplete: {
          uploadId: create.uploadId, objectKey: create.objectKey,
          parts: [{ etag: put.etag, partNumber: 1, checksumSHA256: checksumB64 }],
          directUploadUserContentPurpose: 'directUploadAttachment',
        },
      });
      const attachmentId = 'att' + this._genRandomId();
      const item = { id: attachmentId, ...complete.propsToAddToAttachmentObj, filename, expiringInitialPreviewUrl: complete.signedUrl };
      const attachUrl = `https://airtable.com/v0.3/row/${rowId}/updateArrayTypeCellByAddingItem`;
      const res = await this.auth.postForm(attachUrl, this._mutationParams({ columnId, item }, appId), appId);
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return { ok: false, error: `attach failed (${res.status}): ${body}` };
      }
      return { ok: true, attachmentId, url: complete.url };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  /**
   * Attach a file to an attachment cell BY URL — Airtable's servers fetch the
   * URL (this is the UI's "Add attachment → Add URL", NOT a byte proxy through
   * this server). Two internal calls:
   *   A. POST /v0.3/attachments/urlUpload (JSON) — Airtable downloads the URL and
   *      returns fileUploadResult { propsToAddToAttachmentObj, filename, expiringInitialPreviewUrl }.
   *   B. POST /v0.3/row/{rowId}/updateArrayTypeCellByAddingItem (form) — append the item.
   * Soft-fails (returns {ok:false,error}) instead of throwing.
   *
   * @param {string} appId
   * @param {string} rowId
   * @param {string} columnId
   * @param {{url: string, filename?: string}} opts
   * @returns {Promise<{ok:boolean, attachmentId?:string, url?:string, error?:string}>}
   */
  async addAttachmentByUrl(appId, rowId, columnId, { url, filename } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(rowId, 'rowId');
    assertAirtableId(columnId, 'columnId');
    if (!url) return { ok: false, error: 'url is required' };
    try {
      // Call A — Airtable server-side fetch of the URL.
      const uploadBody = {
        url,
        userId: this.auth.userId,
        applicationId: appId,
        enterpriseAccountId: null,
        directUploadUserContentPurpose: 'directUploadAttachment',
        // No _csrf here: auth._rawApiCall injects the CURRENT token into every
        // JSON body at send time (mirrors how form POSTs get theirs from
        // _mutationParams, which also never sets _csrf). Baking it in this early
        // would risk shipping a token a concurrent session recovery has since
        // rotated — the request can sit queued (ensureLoggedIn/backoff) between
        // this line running and the actual network call.
      };
      const upRes = await this.auth.postJSON('https://airtable.com/v0.3/attachments/urlUpload', uploadBody, appId);
      if (!upRes.ok) {
        const body = await upRes.text().catch(() => '');
        return { ok: false, error: `urlUpload failed (${upRes.status}): ${body}` };
      }
      const upData = await upRes.json().catch(() => ({}));
      const fur = upData?.fileUploadResult;
      if (!upData?.success || !fur?.propsToAddToAttachmentObj) {
        return { ok: false, error: `urlUpload: unexpected response — ${JSON.stringify(upData).slice(0, 200)}` };
      }
      // Call B — append the attachment item to the cell (same as the multipart path).
      const attachmentId = 'att' + this._genRandomId();
      const item = {
        id: attachmentId,
        ...fur.propsToAddToAttachmentObj,
        filename: filename || fur.filename,
        expiringInitialPreviewUrl: fur.expiringInitialPreviewUrl,
      };
      const attachUrl = `https://airtable.com/v0.3/row/${rowId}/updateArrayTypeCellByAddingItem`;
      const res = await this.auth.postForm(attachUrl, this._mutationParams({ columnId, item }, appId), appId);
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return { ok: false, error: `attach failed (${res.status}): ${body}` };
      }
      return { ok: true, attachmentId, url: fur.url };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  /**
   * Add linked-record items to a link cell via `updateArrayTypeCellByAddingItem`.
   * Called once per item (Airtable has no SET endpoint for link cells — only APPEND).
   * Soft-fails (returns {ok:false,error}) instead of throwing, so one bad link
   * doesn't abort a record sync.
   *
   * @param {string} appId
   * @param {string} rowId
   * @param {string} columnId
   * @param {Array<{foreignRowId:string, foreignRowDisplayName:string}>} items
   * @returns {Promise<{ok:boolean, added:number, error?:string}>}
   */
  async addLinkItems(appId, rowId, columnId, items, { gate } = {}) {
    const url = `https://airtable.com/v0.3/row/${rowId}/updateArrayTypeCellByAddingItem`;
    const g = gate || ((fn) => fn()); // see createRecords: paces inner per-item POSTs when supplied
    let added = 0;
    try {
      for (const item of items) {
        const res = await g(() => this.auth.postForm(url, this._mutationParams({ columnId, item }, appId), appId));
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          return { ok: false, added, error: `addLinkItem failed (${res.status}): ${body}`, ...(isUncertainStatus(res.status) ? { uncertain: true } : {}) };
        }
        added++;
      }
      return { ok: true, added };
    } catch (err) {
      // `uncertain`: the request that threw got no definite answer, so the link in flight may have been added.
      return { ok: false, added, error: String(err?.message || err), ...(isDefiniteRefusal(err) ? {} : { uncertain: true }) };
    }
  }

  /**
   * Converge an array-of-ids cell (multiSelect / multiCollaborator) to `desiredIds`.
   *
   * Internal API has no SET for these cells — only append/remove:
   *   POST /v0.3/row/{rowId}/updateArrayTypeCellByAddingItem   { columnId, item }
   *   POST /v0.3/row/{rowId}/updateArrayTypeCellByRemovingItem { columnId, item }
   * where `item` is the choice/user id string (not an object).
   *
   * Soft-fails (returns {ok:false}) so one bad cell does not abort a table sync.
   *
   * @param {string} appId
   * @param {string} rowId
   * @param {string} columnId
   * @param {string[]} desiredIds  target membership (order ignored)
   * @param {{ currentIds?: string[], gate?: Function }} [opts]
   * @returns {Promise<{ok:boolean, added:number, removed:number, error?:string}>}
   */
  async setArrayChoiceCell(appId, rowId, columnId, desiredIds, { currentIds = [], gate } = {}) {
    assertAirtableId(appId, 'appId');
    assertAirtableId(rowId, 'rowId');
    assertAirtableId(columnId, 'columnId');
    const g = gate || ((fn) => fn());
    const want = new Set((desiredIds || []).filter((x) => typeof x === 'string' && x.length > 0));
    const have = new Set((currentIds || []).filter((x) => typeof x === 'string' && x.length > 0));
    const toAdd = [...want].filter((id) => !have.has(id));
    const toRemove = [...have].filter((id) => !want.has(id));
    let added = 0;
    let removed = 0;
    const addUrl = 'https://airtable.com/v0.3/row/' + rowId + '/updateArrayTypeCellByAddingItem';
    const removeUrl = 'https://airtable.com/v0.3/row/' + rowId + '/updateArrayTypeCellByRemovingItem';
    try {
      // Remove first so a full replace never briefly exceeds choice limits.
      for (const item of toRemove) {
        try {
          const res = await g(() =>
            this.auth.postForm(removeUrl, this._mutationParams({ columnId, item }, appId), appId),
          );
          if (!res.ok) {
            const body = await res.text().catch(() => '');
            // Idempotent: removing an id that is already gone can 403/404.
            if (res.status === 403 || res.status === 404) {
              removed++;
              continue;
            }
            return { ok: false, added, removed, error: 'removeArrayItem failed (' + res.status + '): ' + body };
          }
          removed++;
        } catch (err) {
          // auth._apiCall throws FIELD_FORBIDDEN on some 403s — treat remove as soft-ok.
          const msg = String(err && err.message || err);
          if (/FIELD_FORBIDDEN|403|NOT_FOUND|404/i.test(msg)) {
            removed++;
            continue;
          }
          return { ok: false, added, removed, error: msg };
        }
      }
      for (const item of toAdd) {
        try {
          const res = await g(() =>
            this.auth.postForm(addUrl, this._mutationParams({ columnId, item }, appId), appId),
          );
          if (!res.ok) {
            const body = await res.text().catch(() => '');
            return { ok: false, added, removed, error: 'addArrayItem failed (' + res.status + '): ' + body };
          }
          added++;
        } catch (err) {
          return { ok: false, added, removed, error: String(err && err.message || err) };
        }
      }
      return { ok: true, added, removed };
    } catch (err) {
      return { ok: false, added, removed, error: String(err && err.message || err) };
    }
  }

  _genRequestId() {
    return 'req' + this._genRandomId();
  }

  _genRandomId() {
    // Use crypto.randomBytes for uniform distribution and lower collision rate
    // than Math.random(). `randomBytes` is already imported at the top of the file
    // for generateFilterId().
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = randomBytes(14);
    let result = '';
    for (let i = 0; i < 14; i++) {
      result += chars[bytes[i] % chars.length];
    }
    return result;
  }
}
