import { buildProject, IDS } from '../unit/domain/testProject';
import { ProjectSchema } from '../../src/domain/models/project';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';

// Two existing halves of a shell and a held actor without a hand rig.
export function mouthFixture() {
  const base = buildProject(), shot = base.shots[0]!;
  const [, body, actor] = shot.layers;
  const control = { ...body!, zIndex: 1, id: crypto.randomUUID(), source: { kind: 'control' }, x: 0, y: 0 };
  const grip = { id: crypto.randomUUID(), kind: 'grip', name: '壳沿', start: { x: 0, y: -28 } };
  const palm = { id: crypto.randomUUID(), kind: 'grip' as const, name: '掌心', start: { x: -94, y: 20 } };
  const mouth = { id: crypto.randomUUID(), kind: 'mouth', name: '牙齿', start: { x: 42, y: -65 } };
  const half = (name: string, assetId: string, sign: number) => {
    const id = crypto.randomUUID();
    return { ...body!, id, name, source: { kind: 'asset', assetId }, zIndex: sign > 0 ? 3 : 4, x: 420,
      shotMotion: { tracks: ['transform.offsetX', 'transform.offsetY', 'transform.rotationDeg'].map((property, i) => ({
        target: { kind: 'layer', layerId: id }, property, keys: [0, 5, 12, 15, 19, 28].map((frame, index) => ({
          timeMs: frameTimeMs(frame), interpolationToNext: 'linear', value: [
            [0, 15, 80, 80, 80 + sign * 35, 80 + sign * 85],
            [0, -33, -52, -52, -37, 150], [0, 0, 0, 0, sign * 23, sign * 75],
          ][i]![index],
        })),
      })) } };
  };
  const right = half('右壳', IDS.assetChar, 1), left = half('左壳', IDS.assetChar2, -1);
  const project = ProjectSchema.parse({ ...base, shots: [{ ...shot, backgroundLayerId: null,
    layers: [control, { ...actor, parentLayerId: control.id, contactMarks: [mouth, palm] },
      { ...right, contactMarks: [grip] }, left],
    timelineEvents: [{ id: crypto.randomUUID(), type: 'move', layerId: control.id, startMs: 0,
      endMs: frameTimeMs(20), from: { x: 0, y: 0 }, to: { x: 83, y: 22 }, easing: 'linear' }],
  }] });
  return { project, palm, shotId: shot.id, input: { mode: 'align-authored' as const, propId: right.id,
    actorId: actor!.id, gripMarkId: grip.id, mouthMarkId: mouth.id, companionIds: [left.id],
    graspFrame: 5, mouthFrame: 12, openEndFrame: 15, releaseFrame: 22 } };
}
