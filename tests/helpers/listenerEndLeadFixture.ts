import { randomUUID } from 'node:crypto';
import { ProjectSchema } from '../../src/domain';
import { buildProject, IDS } from '../unit/domain/testProject';

export function listenerEndLeadFixture() {
  const base = buildProject(), listener = randomUUID(), bystander = randomUUID(), dialogueId = randomUUID(), assetId = randomUUID(), clipId = randomUUID();
  const authored = { id: randomUUID(), type: 'expression' as const, layerId: bystander,
    startMs: 500, endMs: 500, expressionId: IDS.expressionAngry, switchClock: 'frame' as const };
  const source = ProjectSchema.parse({ ...base,
    assets: [...base.assets, { id: assetId, kind: 'audio', name: '原声', relativePath: 'assets/speech.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: base.shots.map(shot => {
      const actor = shot.layers.find(layer => layer.id === IDS.layerChar)!;
      return { ...shot, camera: { mode: 'static', keys: [] }, layers: [...shot.layers,
        { ...actor, id: listener, name: '指定听者' }, { ...actor, id: bystander, name: '未指定者' }],
        dialogues: [{ id: dialogueId, text: '原对白', startMs: 400, endMs: 1000, speakerLayerId: IDS.layerChar, characterId: IDS.character,
          voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, audioClipId: clipId }],
        audioClips: [{ id: clipId, role: 'dialogue', assetId, startMs: 400, endMs: 1000, name: '原声', offsetMs: 0, volume: 1 }],
        timelineEvents: [authored],
      };
    }) });
  return { source, listener, bystander, dialogueId, authored };
}
