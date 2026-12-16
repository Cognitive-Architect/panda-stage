import { describe, expect, it, vi } from 'vitest';
import { RecoverySnapshotEncoder } from '../../src/main/services/recovery-snapshot-encoder';
import { RecoveryEnvelopeSchema } from '../../src/shared/recovery-api';
import { buildProject } from './domain/testProject';

describe('production session recovery encoding', () => {
  it('reuses unchanged Shot/catalog encoding and produces a self-contained full envelope', () => {
    const first = buildProject();
    const retained = { ...first.shots[0]!, id: '50000000-0000-4000-8000-000000000008', name: 'Retained Shot' };
    const original = { ...first, shots: [...first.shots, retained] };
    const encoder = new RecoverySnapshotEncoder();
    const header = { schemaVersion: 1, projectId: first.id, savedAtMs: 2, baseFormalModifiedAtMs: 1 };
    encoder.encode(header, original);
    const edited = { ...original, shots: [{ ...original.shots[0]!, name: 'Modified Shot' }, retained] };
    const stringify = vi.spyOn(JSON, 'stringify');
    let serialized: string;
    try {
      serialized = encoder.encode({ ...header, savedAtMs: 3 }, edited);
      const encodedInputs = stringify.mock.calls.map(call => call[0]);
      expect(encodedInputs.includes(edited.shots[0])).toBe(true);
      expect(encodedInputs.includes(retained)).toBe(false);
      expect(encodedInputs.includes(original.assets)).toBe(false);
    } finally {
      stringify.mockRestore();
    }
    expect(RecoveryEnvelopeSchema.parse(JSON.parse(serialized))).toEqual({
      ...header, savedAtMs: 3, project: edited,
    });
  });
});
