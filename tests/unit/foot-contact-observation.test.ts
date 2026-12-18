import { describe, expect, it } from 'vitest';
import type { FootContactObservation } from '../../src/domain/models/footContactObservation';
import { mergeLocalContactProposals, observeFootContacts } from '../../src/domain/services/FootContactObservationService';

function sample(lift: number[], pan = 0): FootContactObservation {
  const points = [{ x: 8, y: 12 }, { x: 90, y: 35 }, { x: 55, y: 96 }, { x: 95, y: 95 }];
  return { version: 'reference', fps: 30, width: 100, height: 100, frames: lift.map((height, i) => ({
    frame: i,
    background: i ? [...points.map(p => ({ before: { x: p.x + (i - 1) * pan, y: p.y }, after: { x: p.x + i * pan, y: p.y } })),
      { before: { x: 60, y: 15 }, after: { x: 65.5 + pan, y: 15 } }] : undefined,
    feet: { left: { ankle: { x: 50 + i * pan, y: 90 - height }, confidence: 0.9 },
      right: { ankle: { x: 62 + i * pan, y: 90 }, confidence: 0.9 } },
  })) };
}

describe('camera-relative foot-contact proposals', () => {
  it('does not mistake pure pan for a step, and retains one real cycle in a moving follow shot', () => {
    expect(observeFootContacts(sample([0, 0, 0, 0, 0, 0], -4))).toEqual({ gaps: [], proposals: [] });
    const walk = observeFootContacts(sample([0, 0, 3, 12, 12, 5, 0, 0, 0], -4));
    expect(walk.gaps).toEqual([]);
    expect(walk.proposals.map(p => [p.side, p.phase, p.occurrence, p.source.frame])).toEqual([
      ['left', 'support', 1, 0], ['left', 'lift-off', 1, 2], ['left', 'landing', 1, 6],
    ]);
    expect(walk.proposals.every(p => p.origin === 'inferred' && !p.heel && !p.forefoot)).toBe(true);
  });

  it('uses separated shoe evidence for actual heel lift and does not infer one from an ankle', () => {
    const input = sample([0, 0, 3, 12, 5, 0, 0], 1);
    input.frames.forEach((f, i) => {
      f.feet.left!.heel = { x: 49 + i, y: i === 2 ? 84 : 90 };
      f.feet.left!.forefoot = { x: 54 + i, y: 90 };
    });
    expect(observeFootContacts(input).proposals[1]).toMatchObject({
      phase: 'heel-lift', origin: 'observed', heel: { x: 51, y: 84 }, forefoot: { x: 56, y: 90 },
    });
  });

  it('reports shot resets, unreliable background and occlusion without bridging a fake cycle', () => {
    const input = sample([0, 0, 5, 12, 3, 0, 0, 0], 1);
    input.frames[4]!.cut = true;
    input.frames[6]!.background = [];
    delete input.frames[7]!.feet.left;
    const result = observeFootContacts(input);
    expect(result.proposals).toEqual([]);
    expect(result.gaps).toEqual([
      { firstFrame: 4, lastFrame: 4, reason: 'cut' },
      { firstFrame: 6, lastFrame: 6, reason: 'background' },
      { firstFrame: 7, lastFrame: 7, reason: 'occluded', side: 'left' },
    ]);
  });
});

it('does not turn a one-frame jump or stretch into a complete footstep', () => {
  expect(observeFootContacts(sample([0, 0, 28, 0, 0, 0, 0])).proposals).toEqual([]);
});

it('preserves complete straddling proposals and keeps accepted occurrence identities in local re-analysis', () => {
  const contacts = observeFootContacts(sample([0, 0, 4, 12, 6, 0, 0, 0, 4, 12, 6, 0, 0])).proposals;
  const first = contacts.filter(row => row.occurrence === 1);
  const second = contacts.filter(row => row.occurrence === 2);
  expect(first).toHaveLength(3);
  expect(second).toHaveLength(3);
  const shifted = second.map(row => ({ ...row, occurrence: 1, source: { ...row.source, frame: row.source.frame + 1 } }));
  expect(mergeLocalContactProposals(contacts, [shifted.at(-1)!], [], { firstFrame: 9, lastFrame: 12 })).toEqual(contacts);

  const accepted = [first[0]!, first[1]!, first[2]!, second[0]!];
  const proposed = second.slice(1);
  const local = mergeLocalContactProposals(proposed, shifted, accepted, { firstFrame: 5, lastFrame: 12 });
  expect(local).toEqual(shifted.slice(1).map(row => ({ ...row, occurrence: 2 })));
  expect(accepted).toEqual([first[0], first[1], first[2], second[0]]);
});
