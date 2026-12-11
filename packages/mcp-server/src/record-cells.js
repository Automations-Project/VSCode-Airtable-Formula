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
 */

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
