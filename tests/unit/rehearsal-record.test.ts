import { expect, it } from 'vitest';
import { parseRehearsalRecord, serializeRehearsalRecord } from '../../src/shared/rehearsal-record';

it('preserves ordinary records byte for byte and rejects missing, forward and chained links', () => {
  const row = { semantics: { before: '手臂', after: null } };
  const record = { changes: [row, row, row] };
  const plain = JSON.stringify(record);
  expect(serializeRehearsalRecord(record, 1024)).toBe(plain);
  expect(parseRehearsalRecord(plain)).toEqual(record);
  expect(parseRehearsalRecord(serializeRehearsalRecord(record, 1))).toEqual(record);
  expect(JSON.stringify(record)).toBe(plain);
  for (const changes of [[{ semantics: 1 }, row], [{}, { semantics: 0 }], [row, { semantics: 0 }, { semantics: 1 }]]) {
    expect(() => parseRehearsalRecord(JSON.stringify({ changes }))).toThrow('reference');
  }
});
