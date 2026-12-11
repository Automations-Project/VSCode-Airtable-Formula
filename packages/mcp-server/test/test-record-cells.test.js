import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  needsDateNormalization,
  normalizeDateCellValue,
  isDateColumn,
  FIELD_FORBIDDEN_HINT,
  forbiddenHint,
} from '../src/record-cells.js';

describe('normalizeDateCellValue: values that are converted', () => {
  const cases = [
    ['bare date', '2026-12-11', '2026-12-11T00:00:00.000Z'],
    ['leap day', '2028-02-29', '2028-02-29T00:00:00.000Z'],
    ['Z without fraction', '2026-12-11T10:00:00Z', '2026-12-11T10:00:00.000Z'],
    ['Z without seconds', '2026-12-11T10:00Z', '2026-12-11T10:00:00.000Z'],
    ['positive offset with colon', '2026-12-11T10:00:00+02:00', '2026-12-11T08:00:00.000Z'],
    ['positive offset without colon', '2026-12-11T10:00:00+0200', '2026-12-11T08:00:00.000Z'],
    ['negative offset', '2026-12-11T10:00:00-05:00', '2026-12-11T15:00:00.000Z'],
    ['offset crossing midnight', '2026-12-11T01:00:00+02:00', '2026-12-10T23:00:00.000Z'],
    ['space separator', '2026-12-11 10:00:00Z', '2026-12-11T10:00:00.000Z'],
    ['space separator with offset', '2026-12-11 10:00+02:00', '2026-12-11T08:00:00.000Z'],
    ['one fractional digit', '2026-12-11T10:00:00.5Z', '2026-12-11T10:00:00.500Z'],
    ['six fractional digits', '2026-12-11T10:00:00.123456Z', '2026-12-11T10:00:00.123Z'],
  ];
  for (const [name, input, expected] of cases) {
    it(`${name}: ${input}`, () => {
      assert.equal(needsDateNormalization(input), true);
      assert.equal(normalizeDateCellValue(input), expected);
    });
  }
});

describe('normalizeDateCellValue: values that are left alone', () => {
  const same = [
    ['canonical timestamp', '2026-12-11T00:00:00.000Z'],
    ['canonical timestamp with time', '2026-12-11T08:30:15.123Z'],
    ['date-time without a zone', '2026-12-11T10:00:00'],
    ['date-time without a zone, no seconds', '2026-12-11T10:00'],
    ['free text', 'next Tuesday'],
    ['empty string', ''],
    ['slash date', '12/11/2026'],
    ['date with trailing text', '2026-12-11 is the day'],
    ['number', 1765411200000],
    ['null', null],
    ['undefined', undefined],
    ['boolean', true],
  ];
  for (const [name, input] of same) {
    it(`${name}`, () => {
      assert.equal(needsDateNormalization(input), false);
      assert.equal(normalizeDateCellValue(input), input);
    });
  }

  it('returns the very same reference for an object and an array', () => {
    const obj = { a: 1 };
    const arr = ['2026-12-11'];
    assert.equal(needsDateNormalization(obj), false);
    assert.equal(normalizeDateCellValue(obj), obj);
    assert.equal(needsDateNormalization(arr), false);
    assert.equal(normalizeDateCellValue(arr), arr);
  });
});

describe('normalizeDateCellValue: impossible dates throw', () => {
  const bad = [
    ['30 February (V8 would roll it over)', '2026-02-30'],
    ['29 February in a non-leap year', '2027-02-29'],
    ['month 13', '2026-13-01'],
    ['day 00', '2026-12-00'],
    ['hour 25', '2026-12-11T25:00:00Z'],
    ['minute 61', '2026-12-11T10:61:00Z'],
    ['30 February with a time', '2026-02-30T10:00:00Z'],
  ];
  for (const [name, input] of bad) {
    it(`${name}: ${input}`, () => {
      assert.equal(needsDateNormalization(input), true);
      assert.throws(
        () => normalizeDateCellValue(input),
        (err) => {
          assert.ok(err instanceof Error);
          assert.equal(err.code, 'INVALID_DATE_VALUE');
          assert.equal(
            err.message,
            `"${input}" is not a valid date. Send YYYY-MM-DD or an ISO 8601 timestamp with Z or an offset.`,
          );
          return true;
        },
      );
    });
  }
});

describe('isDateColumn', () => {
  it('is true for the internal and the public date type names', () => {
    assert.equal(isDateColumn({ id: 'fldA', type: 'date' }), true);
    assert.equal(isDateColumn({ id: 'fldA', type: 'dateTime' }), true);
  });
  it('is false for other types and for missing columns', () => {
    assert.equal(isDateColumn({ id: 'fldA', type: 'text' }), false);
    assert.equal(isDateColumn({ id: 'fldA', type: 'createdTime' }), false);
    assert.equal(isDateColumn({ id: 'fldA' }), false);
    assert.equal(isDateColumn(undefined), false);
    assert.equal(isDateColumn(null), false);
  });
});

describe('forbiddenHint', () => {
  it('has the agreed text', () => {
    assert.equal(
      FIELD_FORBIDDEN_HINT,
      'Airtable answers FIELD_FORBIDDEN (403 "not permitted") for a field that cannot be written (computed, or no edit permission) and also for a value whose format does not fit the field type. Check the value\'s format before the permissions.',
    );
  });
  it('is null for an empty list', () => {
    assert.equal(forbiddenHint([]), null);
  });
  it('is null when no failure mentions FIELD_FORBIDDEN', () => {
    assert.equal(forbiddenHint([{ rowId: 'rec1', error: 'updatePrimitiveCell fldA failed (422): bad' }]), null);
  });
  it('is null for entries without an error string', () => {
    assert.equal(forbiddenHint([{ rowId: 'rec1' }, { rowId: 'rec2', error: 42 }, null]), null);
  });
  it('returns the hint when one failure mentions FIELD_FORBIDDEN', () => {
    const failed = [
      { rowId: 'rec1', error: 'something else' },
      { sourceKey: 's2', error: 'FIELD_FORBIDDEN (403): {"error":{"type":"INVALID_PERMISSIONS"}}' },
    ];
    assert.equal(forbiddenHint(failed), FIELD_FORBIDDEN_HINT);
  });
  it('is null for a non-array', () => {
    assert.equal(forbiddenHint(undefined), null);
    assert.equal(forbiddenHint(null), null);
    assert.equal(forbiddenHint('FIELD_FORBIDDEN'), null);
    assert.equal(forbiddenHint({ error: 'FIELD_FORBIDDEN' }), null);
  });
});
