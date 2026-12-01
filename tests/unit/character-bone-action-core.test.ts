import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  CharacterMotionService,
  CharacterService,
  LayerService,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  characterActionSourceExtentMs,
  evaluateShotAtTime,
  migrateProject,
  resolveLayerVisualParts,
  saveLayeredCharacterAction,
  upsertCharacterActionEvent,
  type CharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ARM_BONE = '76000000-0000-4000-8000-000000000001';
const ROOT_BONE = '76000000-0000-4000-8000-000000000000';
const ACTION_WAVE = '76000000-0000-4000-8000-000000000010';
const EVENT_WAVE = '76000000-0000-4000-8000-000000000020';

interface BoneRig {
  project: Project;
  characterId: string;
  /** Layer that authors the Bone Clip keys. */
  sourceLayerId: string;
  /** Second instance of the same Character definition. */
  targetLayerId: string;
  armPartId: string;
  restPartId: string;
}

/**
 * One Adaptive Parts Character with a two-Bone chain. The source Layer owns
 * authored Bone pose keys; the target Layer owns none, which is exactly the
 * "no manual Bone Clip" instance #1532 has to make playable.
 */
function boneRig(): BoneRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), { name: '骨轨角色', parts });
  const characterId = created.characters.at(-1)!.id;
  const [armPartId, , restPartId] = parts.map((part) => part.partId) as [string, string, string];
  const bones = new CharacterBoneService({ createId: () => ROOT_BONE });
  let project = bones.createBone(created, characterId, {
    parentBoneId: null,
    name: 'root',
    restLocal: { x: 0, y: 0, rotationDeg: 0 },
    length: 10,
  });
  project = new CharacterBoneService({ createId: () => ARM_BONE }).createBone(project, characterId, {
    parentBoneId: ROOT_BONE,
    partId: armPartId,
    name: 'upperArm.L',
    restLocal: { x: 0, y: 0, rotationDeg: 0 },
    length: 60,
  });
  const source = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, characterId, { x: 400, y: 400 });
  const target = new LayerService().createFromAdaptiveCharacter(source.project, IDS.shot, characterId, { x: 900, y: 400 });
  // Two authored Bone pose keys so the capture has a real curve to keep.
  const service = new CharacterBoneService();
  let authored = service.applyBonePose(target.project, {
    shotId: IDS.shot, layerId: source.layer.id, boneId: ARM_BONE, timeMs: 0,
  }, { 'transform.rotationDeg': 0 });
  authored = service.applyBonePose(authored, {
    shotId: IDS.shot, layerId: source.layer.id, boneId: ARM_BONE, timeMs: 500,
  }, { 'transform.rotationDeg': 45 });
  // One authored Part channel as well, so a mixed capture also has a Part track.
  authored = new CharacterMotionService().apply(authored, {
    shotId: IDS.shot, layerId: source.layer.id, partId: restPartId, timeMs: 500, autoKey: true,
  }, { 'transform.rotationDeg': 10 });
  return {
    project: authored,
    characterId,
    sourceLayerId: source.layer.id,
    targetLayerId: target.layer.id,
    armPartId,
    restPartId,
  };
}

function boneAction(project: Project, characterId: string): LayeredCharacterAction {
  const action = project.characters
    .find((character) => character.id === characterId)!
    .actions?.find((candidate): candidate is LayeredCharacterAction =>
      'kind' in candidate && candidate.id === ACTION_WAVE);
  if (!action) throw new Error('Missing captured layered action.');
  return action;
}

function characterActionEvent(project: Project, eventId: string): CharacterActionEvent {
  const event = project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === eventId,
  );
  if (!event) throw new Error(`Missing character-action event ${eventId}.`);
  return event;
}

/** Absolute rotation of one Part through the formal visual chain. */
function partRotation(project: Project, layerId: string, partId: string, timeMs: number): number {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  const part = resolveLayerVisualParts(project, shot, evaluated, timeMs)
    .parts.find((entry) => entry.partId === `${layerId}:${partId}`)!;
  const transform = part.imageTransform!;
  return Math.atan2(transform.b, transform.a) * 180 / Math.PI;
}

/** Capture the Bone-only action, then play it on the Clip-less second instance. */
function capturedAndPlayed(rig: BoneRig = boneRig()): { rig: BoneRig; project: Project } {
  let project = saveLayeredCharacterAction(rig.project, IDS.shot, rig.sourceLayerId, {
    name: '挥手', startMs: 0, endMs: 500, partIds: [], boneIds: [ARM_BONE],
  }, () => ACTION_WAVE);
  project = upsertCharacterActionEvent(project, IDS.shot, rig.targetLayerId, {
    actionId: ACTION_WAVE, startMs: 0, endMs: 1000,
  }, () => EVENT_WAVE);
  return { rig, project };
}

describe('bone-track layered actions (#1532)', () => {
  it('captures a pure Bone action with an empty Part track list', () => {
    const rig = boneRig();
    const project = saveLayeredCharacterAction(rig.project, IDS.shot, rig.sourceLayerId, {
      name: '挥手', startMs: 0, endMs: 500, partIds: [], boneIds: [ARM_BONE],
    }, () => ACTION_WAVE);
    const action = boneAction(project, rig.characterId);
    expect(action.tracks).toEqual([]);
    expect(action.boneTracks?.map((track) => [track.boneId, track.property])).toEqual([
      [ARM_BONE, 'transform.rotationDeg'],
    ]);
    // Source 0 ms is the reference key and the terminal key is the captured end.
    expect(action.boneTracks?.[0]?.keys.map((key) => key.timeMs)).toEqual([0, 500]);
    expect(action.boneTracks?.[0]?.keys.map((key) => key.value)).toEqual([0, 45]);
    expect(characterActionSourceExtentMs(action)).toBe(500);
  });

  it('rejects a capture with neither Part nor Bone selection', () => {
    const rig = boneRig();
    expect(() => saveLayeredCharacterAction(rig.project, IDS.shot, rig.sourceLayerId, {
      name: '空动作', startMs: 0, endMs: 500, partIds: [],
    }, () => ACTION_WAVE)).toThrow(/没有可保存的属性轨/);
  });

  it('plays the captured Bone action on a second instance that owns no Bone Clip', () => {
    const { rig, project } = capturedAndPlayed();
    const targetLayer = project.shots[0]!.layers.find((layer) => layer.id === rig.targetLayerId)!;
    expect(targetLayer.animationClip).toBeUndefined();
    const atStart = evaluateShotAtTime(project.shots[0]!, 0, project)
      .layers.find((layer) => layer.id === rig.targetLayerId)!;
    const atEnd = evaluateShotAtTime(project.shots[0]!, 900, project)
      .layers.find((layer) => layer.id === rig.targetLayerId)!;
    expect(atStart.characterBonePose?.length).toBeGreaterThan(0);
    expect(atEnd.characterBonePose?.length).toBeGreaterThan(0);
    // Bone delta is identity at the source reference and animated at the end.
    expect(atStart.characterBonePose!.find((pose) => pose.boneId === ARM_BONE)!.delta.a).toBeCloseTo(1, 9);
    const rotated = atEnd.characterBonePose!.find((pose) => pose.boneId === ARM_BONE)!;
    expect(Math.atan2(rotated.delta.b, rotated.delta.a) * 180 / Math.PI).toBeCloseTo(45, 4);
    // The bound Part actually follows through the shared visual seam.
    expect(partRotation(project, rig.targetLayerId, rig.armPartId, 900)).toBeCloseTo(45, 4);
    expect(partRotation(project, rig.targetLayerId, rig.armPartId, 0)).toBeCloseTo(0, 4);
    // An unbound Part is untouched by the Bone action.
    expect(partRotation(project, rig.targetLayerId, rig.restPartId, 900)).toBeCloseTo(0, 4);
    // The ownership read names the winning segment and channel.
    const channels = atEnd.characterBoneActionChannels ?? [];
    expect(channels).toContainEqual({ boneId: ARM_BONE, property: 'transform.rotationDeg', eventId: EVENT_WAVE });
  });

  it('keeps the captured curve and the source window on a bounded event', () => {
    const { rig, project } = capturedAndPlayed();
    const event = characterActionEvent(project, EVENT_WAVE);
    expect(event.actionId).toBe(ACTION_WAVE);
    // Source extent comes from the Bone track only, so a window is meaningful.
    expect(characterActionSourceExtentMs(boneAction(project, rig.characterId))).toBe(500);
    expect(partRotation(project, rig.targetLayerId, rig.armPartId, 250)).toBeCloseTo(22.5, 4);
  });

  it('reads a v49 project through the frozen envelope and lands on the current schema', () => {
    const rig = boneRig();
    const legacy = {
      ...rig.project,
      schemaVersion: 49,
      characters: rig.project.characters.map((character) => character.id !== rig.characterId ? character : ({
        ...character,
        actions: [{
          id: ACTION_WAVE,
          name: '部件动作',
          kind: 'layered' as const,
          tracks: [{
            partId: rig.armPartId,
            property: 'transform.rotationDeg' as const,
            keys: [
              { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
              { timeMs: 500, value: 30, interpolationToNext: 'linear' as const },
            ],
          }],
        }],
      })),
    };
    const migrated = ProjectSchema.parse(migrateProject(legacy));
    expect(PROJECT_SCHEMA_VERSION).toBe(51);
    expect(migrated.schemaVersion).toBe(51);
    const action = boneAction(migrated, rig.characterId);
    expect(action.boneTracks).toBeUndefined();
    expect(action.tracks).toHaveLength(1);
  });

  it('refuses a Bone track that addresses a Bone of another definition', () => {
    const rig = boneRig();
    const broken = {
      ...rig.project,
      characters: rig.project.characters.map((character) => character.id !== rig.characterId ? character : {
        ...character,
        actions: [{
          id: ACTION_WAVE,
          name: '串位动作',
          kind: 'layered' as const,
          tracks: [],
          boneTracks: [{
            boneId: '76000000-0000-4000-8000-00000000dead',
            property: 'transform.rotationDeg' as const,
            keys: [
              { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
              { timeMs: 500, value: 20, interpolationToNext: 'linear' as const },
            ],
          }],
        }],
      }),
    };
    expect(() => ProjectSchema.parse(broken)).toThrow();
  });

  it('prunes Bone tracks of a deleted Bone and refuses to empty an action', () => {
    const rig = boneRig();
    const boneOnly = saveLayeredCharacterAction(rig.project, IDS.shot, rig.sourceLayerId, {
      name: '挥手', startMs: 0, endMs: 500, partIds: [], boneIds: [ARM_BONE],
    }, () => ACTION_WAVE);
    const bones = new CharacterBoneService();
    // The action is the only consumer, so deleting the driving Bone is refused.
    expect(() => bones.deleteBone(boneOnly, rig.characterId, ARM_BONE)).toThrow(/只由将被删除的骨骼驱动/);

    // A mixed action keeps its Part track and only loses the Bone channel.
    const mixed = saveLayeredCharacterAction(rig.project, IDS.shot, rig.sourceLayerId, {
      name: '混合', startMs: 0, endMs: 500, partIds: [rig.restPartId], boneIds: [ARM_BONE],
    }, () => '76000000-0000-4000-8000-000000000011');
    const pruned = bones.deleteBone(mixed, rig.characterId, ARM_BONE);
    const action = pruned.characters.find((character) => character.id === rig.characterId)!
      .actions!.find((candidate): candidate is LayeredCharacterAction =>
        'kind' in candidate && candidate.name === '混合')!;
    expect(action.boneTracks).toBeUndefined();
    expect(action.tracks).toHaveLength(1);
  });
});
