import { randomUUID } from 'node:crypto';
import { ProjectSchema, ShotService } from '../../src/domain';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import type { SceneCutRequest } from '../../src/domain/models/editorialCameraCut';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { buildProject, IDS } from '../unit/domain/testProject';

export function sceneCameraCutFixture(withProp = false) {
  const prop = randomUUID();
  const original = new ShotService().create(buildProject(), { name: '末端独立镜头', durationMs: 1800 });
  const id = randomUUID(), baseTakeId = randomUUID(), reaction = randomUUID(), hand = randomUUID();
  const performance = { ...original.shots[0]!, name: '同一录音的表演', durationMs: 3600,
    audioClips: [{ id: randomUUID(), role: 'sfx' as const, name: '贯穿切点的录音', assetId: id, startMs: 500, endMs: 2800,
      offsetMs: 100, volume: .7 }] };
  const asCamera = (centerX: number, zoom: number) => ({ ...performance, camera: { mode: 'manual' as const,
    keys: [{ timeMs: 0, centerX, centerY: 530, zoom, rotationDeg: 0, interpolationToNext: 'step' as const }] } });
  const project = ProjectSchema.parse({ ...original, shots: [performance, original.shots[1]],
    assets: [...original.assets, { id, kind: 'audio', name: '同期', relativePath: 'assets/sync.wav', mimeType: 'audio/wav', durationMs: 4000, sha256: 'a'.repeat(64) }],
    shotTakes: [{ shotId: IDS.shot, activeId: baseTakeId, takes: [{ id: baseTakeId, name: '全景', overrides: [] },
      { id: reaction, name: '反应机位', overrides: shotTakeOverrides(performance, asCamera(940, 1.2)) },
      { id: hand, name: '手部机位', overrides: shotTakeOverrides(performance, asCamera(1100, 1.65)) },
      ...(withProp ? [{ id: prop, name: '门板', overrides: shotTakeOverrides(performance, asCamera(1350, 1.7)) }] : []),
    ] }],
  });
  const sequenceId = randomUUID(), previousId = randomUUID(), targetId = randomUUID();
  const base = saveEditorialSequence(project, { id: sequenceId, name: '锁录音版', occurrences: [
    { id: previousId, shotId: performance.id, sourceInMs: 400, sourceOutMs: 1600 },
    { id: targetId, shotId: performance.id, sourceInMs: 500, sourceOutMs: 3000, dialogueOffsetMs: 80,
      transitionIn: { kind: 'dissolve', durationMs: 100 } },
    { id: randomUUID(), shotId: original.shots[1]!.id, sourceInMs: 100, sourceOutMs: 1000 },
  ], subtitleCues: [{ id: randomUUID(), text: '保留原字幕', startMs: 1400, endMs: 2100 }],
  audioMix: { buses: { dialogue: { gain: .9 }, effects: { gain: .6 } } } });
  const input: SceneCutRequest = { sourceSequenceId: sequenceId, occurrenceId: targetId, name: '同表演',
    angles: [{ angle: 'wide' }, { angle: 'reaction', takeId: reaction }, { angle: 'hand', takeId: hand },
      ...(withProp ? [{ angle: 'prop' as const, takeId: prop }] : [])],
    variants: [
      { mood: 'comedy', firstAngle: 'wide', cuts: [{ sourceTimeMs: frameTimeMs(24), angle: 'reaction' },
        { sourceTimeMs: frameTimeMs(36), angle: 'wide' }], soundNotes: [{ kind: 'sound-first', sourceTimeMs: frameTimeMs(25), note: '观众先听到，不重触发原声' }] },
      { mood: 'suspense', firstAngle: 'wide', cuts: [{ sourceTimeMs: frameTimeMs(36), angle: 'hand' }] },
      { mood: 'action', firstAngle: 'hand', cuts: [] },
    ],
  };
  return { base, input, previousId, targetId };
}
