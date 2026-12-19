import { expect, it } from 'vitest';
import type { ContactPass } from '../../src/domain/models/layer';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { activeHandoffEdit } from '../../src/renderer/features/properties/PropHandoffControl';
import { handoffFixture } from '../helpers/propHandoffFixture';

it('selects only the exact active handoff for the selected prop, refusing overlapping history and counterpart writes', () => {
  const { project, shotId, input } = handoffFixture();
  const prop = project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.propId)!;
  const make = (start: number, end: number, frame: number): ContactPass => ({
    kind: 'handoff', shotId, layerId: prop.id, startMs: frameTimeMs(start), endMs: frameTimeMs(end),
    positions: [], parents: [], locks: [], createdMotion: false,
    handoffLink: { kind: 'adjacent', rightPropId: crypto.randomUUID(), rightShotId: crypto.randomUUID(), frame },
  });
  // Newer entry is deliberately persisted first.
  const a = make(1, 10, 7), b = make(21, 30, 28);
  const owned = { ...prop, contactPasses: [b, a] };
  const at = (frame: number) => activeHandoffEdit(owned, shotId, frameTimeMs(frame));
  expect(at(7)).toMatchObject({ kind: 'linked', cut: { frame: 7 } });
  expect(at(25)).toMatchObject({ kind: 'linked', cut: { frame: 28 } });
  expect([at(0), at(10), at(20), at(30)]).toEqual(Array.from({ length: 4 }, () => ({ kind: 'unbound' })));
  expect(activeHandoffEdit({ ...prop, contactPasses: [a, make(5, 12, 8)] }, shotId, frameTimeMs(7))).toEqual({ kind: 'ambiguous' });
  expect(activeHandoffEdit({ ...prop, contactPasses: [{ ...b, handoffLink: undefined,
    handoffSource: { shotId: crypto.randomUUID(), propId: crypto.randomUUID() } }] }, shotId, frameTimeMs(25)))
    .toEqual({ kind: 'counterpart' });
  expect(activeHandoffEdit(owned, crypto.randomUUID(), frameTimeMs(25))).toEqual({ kind: 'unbound' });
});
