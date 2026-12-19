import { randomUUID } from 'node:crypto';
import { ProjectSchema, ShotService } from '../../src/domain';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { buildProject, IDS } from '../unit/domain/testProject';

export function cameraBorrowFixture() {
  const oldMark = randomUUID(), newMark = randomUUID(), oldSeq = randomUUID(), targetSeq = randomUUID(), targetOccurrence = randomUUID();
  let old = new ShotService().create(buildProject(), { name: '旧 · 脚步', durationMs: 1200 });
  old = new ShotService().create(old, { name: '旧 · 反应', durationMs: 1700 });
  old = ProjectSchema.parse({ ...old, id: randomUUID(), name: '授权旧片',
    shots: old.shots.map((shot, i) => ({ ...shot, ...(i === 0 && { durationMs: 1000, name: '旧 · 建立' }),
      ...(i === 1 && { timelineMarkers: [{ id: oldMark, name: '发现声响', timeMs: 500 }] }),
      camera: { mode: 'manual', keys: [{ timeMs: 0, centerX: 690 + i * 90, centerY: 480 + i * 30,
        zoom: 1 + i * .25, rotationDeg: 0, interpolationToNext: 'linear' },
      { timeMs: 750, centerX: 730 + i * 90, centerY: 500 + i * 30,
        zoom: 1.1 + i * .25, rotationDeg: 4, interpolationToNext: 'linear' }] },
    })),
  });
  old = saveEditorialSequence(old, { id: oldSeq, name: '旧片正本', occurrences: old.shots.map(shot => ({
    id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs,
  })) });
  const entries = old.editorialSequences![0]!.occurrences;
  const source = { kind: 'saved-camera' as const, sequenceId: oldSeq, firstId: entries[0]!.id,
    anchorEntryId: entries[1]!.id, markerId: oldMark };
  let target = new ShotService().create(buildProject(), { name: '未选镜头', durationMs: 1200 });
  target = ProjectSchema.parse({ ...target, name: '新 · 竖幅',
    shots: target.shots.map((shot, i) => i ? shot : ({ ...shot, durationMs: 3600,
      timelineMarkers: [{ id: newMark, name: '发现声响 · 新演员', timeMs: frameTimeMs(38) }],
      camera: { mode: 'manual', keys: [{ timeMs: 0, centerX: 524, centerY: 901, zoom: 1.1, rotationDeg: 11, interpolationToNext: 'linear' }] },
      dialogues: shot.dialogues,
    })) });
  target = saveEditorialSequence(target, { id: targetSeq, name: '不动的原剪辑', occurrences: [
    { id: targetOccurrence, shotId: IDS.shot, sourceInMs: 500, sourceOutMs: 3100 },
    { id: randomUUID(), shotId: target.shots[1]!.id, sourceInMs: 0, sourceOutMs: 1200 },
  ] });
  const match = { shotId: IDS.shot, sequenceId: targetSeq, occurrenceId: targetOccurrence, markerId: newMark, output: { width: 1080, height: 1920, fit: 'crop' as const } };
  return { old, target, source, match };
}
