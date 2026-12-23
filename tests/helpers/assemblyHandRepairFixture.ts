import { randomUUID } from 'node:crypto';
import { handoffFixture } from './propHandoffFixture';
import { adaptiveCharacterOf } from './boneTreeFixtures';
import { ProjectSchema } from '../../src/domain/models/project';
import { resolveCharacterPartVisualSource } from '../../src/domain/models/character';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { CharacterPartAttachmentEventService } from '../../src/domain/services/CharacterPartAttachmentEventService';
import { planPropHandoff } from '../../src/domain/services/PropHandoffService';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';

export function assemblyHandRepairFixture() {
  const f = handoffFixture(), actorLayer = f.project.shots[0]!.layers.find(row => row.id === f.input.first.actorId)!;
  if (actorLayer.source.kind !== 'character') throw Error('actor fixture');
  const actor = adaptiveCharacterOf(f.project, actorLayer.source.characterId);
  const part = actor.parts.find(row => row.partId === f.handPart)!;
  const source = resolveCharacterPartVisualSource(part);
  if (source.kind !== 'image') throw Error('bitmap fixture');
  const old = f.project.assets.find(row => row.id === source.assetId)!;
  const newId = randomUUID(), eventId = randomUUID(), actionId = randomUUID(), dialogueId = randomUUID();
  const oldHash = 'a'.repeat(64), newHash = 'b'.repeat(64);
  let project = ProjectSchema.parse({ ...f.project, assets: [...f.project.assets.map(row => row.id === old.id ? { ...row, sha256: oldHash } : row),
    { ...old, id: newId, name: '正式手势', relativePath: 'new-hand.png', sha256: newHash }],
    characters: f.project.characters.map(row => row.id === actor.id ? { ...row, actions: [...row.actions ?? [], {
      id: actionId, name: '同场演法', kind: 'layered', tracks: [{ partId: f.sleevePart, property: 'transform.offsetX',
        keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 250, value: 0, interpolationToNext: 'linear' }] }],
    }] } : row),
    shots: f.project.shots.map(shot => shot.id === f.shotId ? { ...shot,
      timelineEvents: [...shot.timelineEvents, { id: eventId, type: 'character-action', actionId, layerId: actorLayer.id, startMs: 0, endMs: frameTimeMs(16) }],
      dialogues: [{ id: dialogueId, characterId: actor.id, speakerLayerId: actorLayer.id, voiceProfileId: actor.defaultVoiceProfileId,
        text: '递苞米', startMs: 0, endMs: frameTimeMs(16), subtitleStyleId: f.project.subtitleStyles[0]!.id }],
    } : shot),
  });
  project = planPropHandoff(project, f.shotId, f.input).project;
  project = recordPartSourceEvidence(project, newId, newHash, { use: 'project-use', decision: 'allowed', basis: '创作者获准本地手稿' });
  const keyId = randomUUID(), attachments = new CharacterPartAttachmentEventService({ createId: () => keyId });
  project = attachments.setSource(project, { shotId: f.shotId, layerId: actorLayer.id, partId: f.handPart, timeMs: frameTimeMs(1), source, sizeMode: 'original' });
  project = new CharacterPartAttachmentEventService().setInherit(project, { shotId: f.shotId, layerId: actorLayer.id, partId: f.handPart, timeMs: frameTimeMs(11) });
  const selection = { shotId: f.shotId, actorLayerId: actorLayer.id, propLayerId: f.input.propId, eventId, dialogueId,
    startMs: frameTimeMs(1), contactMs: frameTimeMs(3), endMs: frameTimeMs(15), standIn: 'borrow-hand' as const,
    calibration: { kind: 'grip' as const, markId: f.input.first.markId, partId: f.handPart, humanConfirmed: true as const } };
  const guard = { selection, attachmentEventId: keyId, originalAssetId: old.id, originalSha256: oldHash,
    replacementAssetId: newId, replacementSha256: newHash };
  return { project, guard, shotId: f.shotId };
}
