/**
 * Cell-value helpers for record writes (create_records / update_records).
 *
 * Pure: no I/O and no imports from the client. The client decides WHICH columns
 * are date columns; this module decides what a date value must look like.
 *
 * Why: Airtable's internal API wants the canonical timestamp
 * `YYYY-MM-DDTHH:mm:ss.sssZ` for a date field. A bare `2026-12-11` is answered
 * with `403 INVALID_PERMISSIONS`, which reads like a permission problem but is a
 * format problem. The same call with `2026-12-11T00:00:00.000Z` succeeds.
 *
 * `prepareCells` (below) is the one pass the record-write TOOLS run over a row before the first
 * request for it: unknown or computed columns, select names, arrays update_records cannot write,
 * and the dates above. The sync engine does not call it (it sends canonical values already).
 */

import { isComputedType } from './sync/snapshot.js';

// (a) a bare date
const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;
// (b) an ISO 8601 date-time with an explicit zone (T or one space; optional seconds and fraction)
const ZONED_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/;
// what Airtable already accepts as is
const CANONICAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * True only for a string that is a bare date or a zoned ISO 8601 date-time and is
 * not already canonical. A date-time with no zone is ambiguous and is left alone.
 * @param {unknown} value
 * @returns {boolean}
 */
export function needsDateNormalization(value) {
  if (typeof value !== 'string') return false;
  if (CANONICAL.test(value)) return false;
  return BARE_DATE.test(value) || ZONED_DATE_TIME.test(value);
}

function invalidDate(value) {
  const err = new Error(`"${value}" is not a valid date. Send YYYY-MM-DD or an ISO 8601 timestamp with Z or an offset.`);
  err.code = 'INVALID_DATE_VALUE';
  return err;
}

// V8 rolls 2026-02-30 over to March instead of rejecting it, so the calendar date is checked
// by a round trip: the parsed date, re-rendered, must give back the same YYYY-MM-DD.
function isRealCalendarDate(ymd) {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

/**
 * Convert a date value to the canonical `YYYY-MM-DDTHH:mm:ss.sssZ`.
 *  - `YYYY-MM-DD`              -> midnight UTC.
 *  - ISO 8601 with Z / offset  -> the same instant in canonical form.
 *  - anything else (including an already canonical value) -> returned unchanged, same reference.
 * A value of either shape that is not a real date/time throws an Error with
 * `code === 'INVALID_DATE_VALUE'`.
 * @param {unknown} value
 * @returns {unknown}
 */
export function normalizeDateCellValue(value) {
  if (!needsDateNormalization(value)) return value;

  if (BARE_DATE.test(value)) {
    if (!isRealCalendarDate(value)) throw invalidDate(value);
    return `${value}T00:00:00.000Z`;
  }

  const m = ZONED_DATE_TIME.exec(value);
  const [, ymd, hh, mm, ss = '00', frac = '', zone] = m;
  if (!isRealCalendarDate(ymd)) throw invalidDate(value);
  // Rebuild in the one shape every Node version parses the same way: `T` separator, exactly
  // three fraction digits (extra digits truncated, as Date does), offset with a colon.
  const ms = (frac + '000').slice(0, 3);
  const zoneIso = zone === 'Z' || zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const parsed = new Date(`${ymd}T${hh}:${mm}:${ss}.${ms}${zoneIso}`);
  if (Number.isNaN(parsed.getTime())) throw invalidDate(value);
  return parsed.toISOString();
}

/**
 * The raw schema uses the internal type name `date` for date-only AND date-time fields
 * (`typeOptions.isDateTime` tells them apart); `dateTime` is accepted in case a caller hands
 * a public-name schema. Both kinds are normalised the same way.
 * @param {{type?: string}|null|undefined} column
 * @returns {boolean}
 */
export function isDateColumn(column) {
  return column?.type === 'date' || column?.type === 'dateTime';
}

export const FIELD_FORBIDDEN_HINT =
  'Airtable answers FIELD_FORBIDDEN (403 "not permitted") for a field that cannot be written (computed, or no edit permission) and also for a value whose format does not fit the field type. Check the value\'s format before the permissions.';

/**
 * The hint for a create/update result: FIELD_FORBIDDEN_HINT when at least one failure's
 * `error` string mentions FIELD_FORBIDDEN, else null.
 * @param {unknown} failed  the `failed` array of a createRecords / updateRecords result
 * @returns {string|null}
 */
export function forbiddenHint(failed) {
  if (!Array.isArray(failed)) return null;
  const hit = failed.some((f) => typeof f?.error === 'string' && f.error.includes('FIELD_FORBIDDEN'));
  return hit ? FIELD_FORBIDDEN_HINT : null;
}

// ── Pre-send check of one row (create_records / update_records) ─────────────────────────────

const SELECT_TYPES = new Set(['select', 'singleSelect']);
const MULTI_SELECT_TYPES = new Set(['multiSelect', 'multipleSelects']);
const ATTACHMENT_TYPES = new Set(['multipleAttachment', 'multipleAttachments']);
const LINK_TYPES = new Set(['foreignKey', 'multipleRecordLinks']);
// A single `collaborator` cell is a scalar (one user id; the sync engine writes it through updateRecords).
// Only the multi kinds are arrays. Duplicate still skips both: no recording shows what row/create takes.
const MULTI_COLLABORATOR_TYPES = new Set(['multiCollaborator', 'multipleCollaborators']);
const COLLABORATOR_TYPES = new Set(['collaborator', ...MULTI_COLLABORATOR_TYPES]);
const MAX_CHOICES_LISTED = 20;

const columnLabel = (column) => column.name || column.id;

/** `[{ id, name }]` for a select column, or null when the schema carries no choices at all. */
function choicesOf(column) {
  const raw = column?.typeOptions?.choices;
  if (!raw || typeof raw !== 'object') return null;
  const entries = Array.isArray(raw) ? raw.map((c) => [c?.id, c]) : Object.entries(raw);
  return entries.map(([key, c]) => ({ id: c?.id ?? key, name: typeof c?.name === 'string' ? c.name : '' }));
}

function choicesText(choices) {
  const names = choices.map((c) => c.name);
  const shown = names.slice(0, MAX_CHOICES_LISTED).join(', ');
  const more = names.length - MAX_CHOICES_LISTED;
  return more > 0 ? `${shown}, … and ${more} more` : shown || '(none)';
}

/**
 * Map one select value to a choice id.
 *  - null clears; a string that is a choice id passes; an exact (trimmed) name of ONE choice
 *    becomes that choice's id; anything else, or a name two choices share, is an error.
 * @returns {{value: unknown}|{error: string}}
 */
function mapChoice(value, column, choices) {
  if (value === null) return { value };
  const label = columnLabel(column);
  if (typeof value === 'string') {
    if (choices.some((c) => c.id === value)) return { value };
    const name = value.trim();
    const hits = choices.filter((c) => c.name === name || c.name.trim() === name);
    if (hits.length === 1) return { value: hits[0].id };
    if (hits.length > 1) {
      return { error: `"${value}" matches more than one choice of ${label} (${hits.map((c) => c.id).join(', ')}). Use a choice id (sel…).` };
    }
  }
  return { error: `"${String(value)}" is not a choice of ${label}. Use a choice id (sel…) or an exact choice name. Choices: ${choicesText(choices)}.` };
}

function refuseUpdateOfArray(column) {
  const label = columnLabel(column);
  if (MULTI_SELECT_TYPES.has(column.type)) {
    return `${label} is a multiple-select field: update_records cannot change it yet; create_records can set it on a new record.`;
  }
  if (ATTACHMENT_TYPES.has(column.type)) {
    return `${label} is an attachment field: update_records cannot change it; use upload_attachment.`;
  }
  if (LINK_TYPES.has(column.type)) return `${label} is a linked-record field: update_records cannot change that kind of cell yet.`;
  if (COLLABORATOR_TYPES.has(column.type)) return `${label} is a collaborator field: update_records cannot change that kind of cell yet.`;
  return `${label} is a ${column.type} field and does not take an array value.`;
}

const isArrayKind = (type) =>
  MULTI_SELECT_TYPES.has(type) || ATTACHMENT_TYPES.has(type) || LINK_TYPES.has(type) || MULTI_COLLABORATOR_TYPES.has(type);

/**
 * Check every cell of one row against the table schema BEFORE any request for the row, and
 * return the cells ready to send. Pure: no I/O, never mutates its input.
 *
 * `entries` are `[columnId, value]` pairs; `table` is the raw table (`columns[]` with `id`,
 * `name`, `type`, `typeOptions`). `mode` is `'create'` or `'update'` (update refuses arrays:
 * update_records writes one primitive cell per request and cannot set an array cell).
 * Every problem of the row is reported (joined by one space), not only the first.
 *
 * @param {Array<[string, unknown]>} entries
 * @param {{columns?: object[], fields?: object[]}} table
 * @param {{mode: 'create'|'update'}} opts
 * @returns {{entries: Array<[string, unknown]>}|{error: string}}
 */
export function prepareCells(entries, table, { mode }) {
  const columns = table?.columns || table?.fields || [];
  const byId = new Map(columns.map((c) => [c.id, c]));
  const out = [];
  const errors = [];
  for (const [columnId, value] of entries) {
    const column = byId.get(columnId);
    if (!column) { errors.push(`${columnId}: no such field in this table.`); continue; }
    if (isComputedType(column.type)) { errors.push(`${columnLabel(column)} is a computed field and cannot be written.`); continue; }

    if (mode === 'update' && value !== null && (Array.isArray(value) || isArrayKind(column.type))) {
      errors.push(refuseUpdateOfArray(column));
      continue;
    }

    if (SELECT_TYPES.has(column.type)) {
      const choices = choicesOf(column);
      if (!choices) { out.push([columnId, value]); continue; } // nothing to check against: send as is
      const r = mapChoice(value, column, choices);
      if (r.error) errors.push(r.error); else out.push([columnId, r.value]);
      continue;
    }

    if (MULTI_SELECT_TYPES.has(column.type) && value !== null) {
      const choices = choicesOf(column);
      if (!Array.isArray(value)) {
        errors.push(`${columnLabel(column)} is a multiple-select field: send an array of choice ids or exact choice names.`);
        continue;
      }
      if (!choices) { out.push([columnId, value]); continue; }
      const mapped = [];
      let bad = null;
      for (const item of value) {
        const r = mapChoice(item, column, choices);
        if (r.error || r.value === null) { bad = r.error || mapChoice(String(item), column, choices).error; break; }
        mapped.push(r.value);
      }
      if (bad) errors.push(bad); else out.push([columnId, mapped]);
      continue;
    }

    if (isDateColumn(column) && needsDateNormalization(value)) {
      try {
        out.push([columnId, normalizeDateCellValue(value)]);
      } catch (err) {
        errors.push(`${columnId}: ${err.message}`);
      }
      continue;
    }

    out.push([columnId, value]);
  }
  return errors.length ? { error: errors.join(' ') } : { entries: out };
}

export const PARTIAL_WRITE_HINT =
  'Some cells of a failed row were written before the failure: see writtenColumnIds, failedColumnId and notAttemptedColumnIds on each failed entry.';

/**
 * The `hint` of a create/update reply: the FIELD_FORBIDDEN hint and/or the partial-write
 * sentence (a failed entry with a non-empty `writtenColumnIds`), joined by one space; null when
 * neither applies.
 * @param {unknown} failed  the `failed` array of a createRecords / updateRecords result
 * @returns {string|null}
 */
export function recordWriteHint(failed) {
  if (!Array.isArray(failed)) return null;
  const partial = failed.some((f) => Array.isArray(f?.writtenColumnIds) && f.writtenColumnIds.length > 0);
  const parts = [forbiddenHint(failed), partial ? PARTIAL_WRITE_HINT : null].filter(Boolean);
  return parts.length ? parts.join(' ') : null;
}

// ── Which columns duplicate_records can copy ────────────────────────────────────────────────

/**
 * Split a table's columns for duplicate_records. Computed columns are dropped silently (they
 * recompute); attachment and collaborator columns are left out and NAMED in `skipped`; link
 * columns are copied through addLinkItems after the create (`links`); everything else is copied
 * in the create request (`copy`).
 * @param {object[]} columns
 * @returns {{copy: object[], links: object[], skipped: {id: string, name: string, reason: string}[]}}
 */
export function planDuplicateColumns(columns) {
  const copy = [];
  const links = [];
  const skipped = [];
  for (const c of columns || []) {
    if (isComputedType(c.type)) continue;
    if (ATTACHMENT_TYPES.has(c.type)) {
      skipped.push({ id: c.id, name: c.name || c.id, reason: 'attachment cells are not copied (add the files again with upload_attachment)' });
    } else if (COLLABORATOR_TYPES.has(c.type)) {
      skipped.push({ id: c.id, name: c.name || c.id, reason: 'collaborator cells are not copied' });
    } else if (LINK_TYPES.has(c.type)) {
      links.push(c);
    } else {
      copy.push(c);
    }
  }
  return { copy, links, skipped };
}
