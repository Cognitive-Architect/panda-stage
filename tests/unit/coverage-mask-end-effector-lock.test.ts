import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  CharacterBoneService,
  LayerService,
  TimelineEventBatchService,
  buildProjectResourceImportPreview,
  duplicateCharacterActionForInstance,
  upsertCharacterActionEvent,
  type FlaGraphicDefinition,
  CharacterEndEffectorLockService,
  ProjectSchema,
  ShotService,
  buildImportedProjectCandidate,
  collectProjectResourceClosure,
  migrateProject,
  buildCoverageMaskClips,
  buildEditorStageRenderModel,
  evaluateShotAtTime,
  evaluatePreparedShotAtTime, evaluatePreparedShotObjectAtTime,
  prepareShotCached,
  isDrawableStageLayer,
  type CharacterBone,
  type Project,
} from '../../src/domain';
import * as lockSolver from '../../src/domain/character-end-effector-lock';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import {
  buildSourceGraphicFixture,
  CIRCLE_REGION,
  editableRegion,
  placeGraphicLayer,
  SOURCE_CIRCLE_PATH,
} from '../helpers/nativeGraphicProject';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { buildProject, IDS } from './domain/testProject';
import { buildBoneFixture, withBones, withClip } from '../helpers/boneTreeFixtures';

/**
 * #1454 x #1456: the end-effector lock post-pass re-parents the Shot and used
 * to feed the raw (pre-mask-projection) Layers back into `applyLayerParenting`,
 * so a successfully solved frame lost `coverageMask`. The mask projection must
 * be resolved once after the final bone/parent-space evaluation.
 */

const PELVIS = '00000000-0000-4000-8000-000000000601';
const THIGH = '00000000-0000-4000-8000-000000000602';
const SHIN = '00000000-0000-4000-8000-000000000603';
const FOOT = '00000000-0000-4000-8000-000000000604';
const MASK_LAYER_ID = '60000000-0000-4000-8000-000000000010';

function legBones(footPartId: string): CharacterBone[] {
  return [
    { id: PELVIS, parentBoneId: null, restLocal: { x: 500, y: 200, rotationDeg: 0 } },
    { id: THIGH, parentBoneId: PELVIS, restLocal: { x: -60, y: 80, rotationDeg: 0 } },
    { id: SHIN, parentBoneId: THIGH, restLocal: { x: 0, y: 120, rotationDeg: 0 } },
    {
      id: FOOT,
      parentBoneId: SHIN,
      restLocal: { x: 0, y: 120, rotationDeg: 0 },
      partId: footPartId,
      length: 60,
    },
  ];
}

function maskLayer(): Record<string, unknown> {
  return {
    id: MASK_LAYER_ID,
    name: '道具遮罩',
    source: { kind: 'asset', assetId: IDS.assetChar },
    anchor: 'center',
    x: 960,
    y: 540,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    visible: true,
    zIndex: 5,
    locked: false,
    flipX: false,
    maskTargets: [IDS.layerAsset],
  };
}

interface Fixture {
  readonly project: Project;
  readonly shotId: string;
  readonly layerId: string;
}

/** Adaptive-parts character with a Bone tree, Clip v1 and one unrelated masked prop. */
function maskedCharacterFixture(): Fixture {
  const base = buildBoneFixture(4);
  const withLegs = withClip(
    withBones(base.project, base.characterId, legBones(base.partIds[3]!)),
    base.shotId,
    base.layerId,
  );
  const project = ProjectSchema.parse({
    ...withLegs,
    shots: withLegs.shots.map((shot) =>
      shot.id === base.shotId
        ? { ...shot, layers: [...shot.layers, maskLayer()] }
        : shot),
  });
  return { project, shotId: base.shotId, layerId: base.layerId };
}

const FULL_BONE_POSE = {
  'transform.offsetX': 1,
  'transform.offsetY': 1,
  'transform.rotationDeg': 1,
  'transform.scaleX': 1.1,
  'transform.scaleY': 1.1,
} as const;

/**
 * Pins the foot to its 0 ms stage pose, then moves the pelvis so the lock has
 * to solve on later frames (a no-op lock would not trigger the second pass).
 * The two movable Bones carry full pose tracks so the evaluated Layer stays
 * renderable after the solver rewrites their animation values.
 */
function lockedFixture(pelvisDeltaY: number): Fixture {
  const fixture = maskedCharacterFixture();
  const service = new CharacterBoneService();
  let project = fixture.project;
  for (const boneId of [THIGH, SHIN]) {
    for (const timeMs of [0, 1_000]) {
      project = service.applyBonePose(project, {
        shotId: fixture.shotId,
        layerId: fixture.layerId,
        boneId,
        timeMs,
      }, FULL_BONE_POSE);
    }
  }
  let seed = 0;
  const pinned = new CharacterEndEffectorLockService({
    createId: () => `90000000-0000-4000-8000-${String(++seed).padStart(12, '0')}`,
  }).pinFromCurrentPose(project, {
    shotId: fixture.shotId,
    layerId: fixture.layerId,
    timeMs: 0,
  }, { boneId: FOOT, space: 'stage' });
  project = pinned.project;
  if (pelvisDeltaY !== 0) {
    project = service.applyBonePose(project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      boneId: PELVIS,
      timeMs: 0,
    }, { 'transform.offsetY': 0 });
    project = service.applyBonePose(project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      boneId: PELVIS,
      timeMs: 1_000,
    }, { 'transform.offsetY': pelvisDeltaY });
  }
  return { project, shotId: fixture.shotId, layerId: fixture.layerId };
}

function evaluatedAt(fixture: Fixture, timeMs: number) {
  return evaluateShotAtTime(
    fixture.project.shots.find(({ id }) => id === fixture.shotId)!,
    timeMs,
    fixture.project,
  );
}

function clipEntriesOf(project: Project, evaluated: ReturnType<typeof evaluateShotAtTime>) {
  const shot = project.shots.find(({ id }) => id === evaluated.shotId)!;
  const editorModel = buildEditorStageRenderModel(project, shot, evaluated);
  const stageModel = buildStageRenderModel(
    project,
    evaluated,
    Object.fromEntries(project.assets.map((asset) => [asset.id, `file:///${asset.relativePath}`])),
  );
  const editorClips = buildCoverageMaskClips(editorModel, undefined);
  const stageClips = buildCoverageMaskClips(
    {
      width: stageModel.width,
      height: stageModel.height,
      layers: stageModel.layers.map((layer) => ({
        evaluated: layer,
        visual: layer.visual,
        render: layer.render,
      })),
    },
    undefined,
  );
  const entries = (clips: ReturnType<typeof buildCoverageMaskClips>) =>
    [...clips.clips.entries()].map(
      ([targetId, clip]) => [targetId, clip.maskLayerId, clip.paths.map((path) => path.d)],
    );
  return {
    editor: entries(editorClips),
    stage: entries(stageClips),
    editorUnresolved: [...editorClips.unresolvedMaskLayerIds],
    stageUnresolved: [...stageClips.unresolvedMaskLayerIds],
    editorClip: editorClips.clips.get(IDS.layerAsset),
  };
}

describe('coverage mask survives the end-effector lock re-evaluation (#1464 R1)', () => {
  it('copies a joint native Graphic, mask, rig, Pin Warp and private action template', () => {
    const locked = lockedFixture(60);
    const initialShot = locked.project.shots[0]!;
    const owner = initialShot.layers.find(({ id }) => id === locked.layerId)!.source;
    if (owner.kind !== 'character') throw new Error('Expected a Character layer');
    const character = locked.project.characters.find(({ id }) => id === owner.characterId)!;
    if (character.mode !== 'adaptive-parts') throw new Error('Expected an adaptive Character');
    const sharedId = randomUUID();
    const actionId = randomUUID();

    const external = buildSourceGraphicFixture();
    const source = external.project.animations[0] as FlaGraphicDefinition;
    const { basename, sha256, renderTargetId, ...geometry } = source.source;
    void basename;
    void sha256;
    void renderTargetId;
    const nativeId = randomUUID();
    const native: FlaGraphicDefinition = {
      ...source,
      id: nativeId,
      name: 'Native tween for template',
      source: { ...geometry, origin: 'native' },
      frames: source.frames.map((frame) => ({ ...frame, assetId: undefined, sha256: undefined })),
      structure: {
        ...source.structure!,
        shapeTweenTracks: [{
          tweenId: 'rig-template-tween',
          target: {
            ownerKind: 'frame',
            sourceFrameOrdinal: 0,
            sourceNodePath: [...SOURCE_CIRCLE_PATH],
            nodeTrackId: 'addr:graphic:source/frame-0/0',
            regionRef: CIRCLE_REGION.regionRef,
          },
          easing: 'linear',
          startTimeMs: 0,
          endTimeMs: 1000,
          from: CIRCLE_REGION,
          to: editableRegion(CIRCLE_REGION.regionRef, 0, 0, 80, 120),
        }],
      },
    };
    const assets = new Map([...locked.project.assets, ...external.project.assets].map((asset) => [asset.id, asset]));
    let authored = ProjectSchema.parse({
      ...locked.project,
      assets: [...assets.values()],
      animations: [...locked.project.animations, native],
      characters: locked.project.characters.map((entry) => entry.id === character.id ? {
        ...entry,
        actions: [{
          id: sharedId,
          name: 'Shared gesture',
          kind: 'layered',
          tracks: [{
            partId: character.parts[0]!.partId,
            property: 'transform.offsetX',
            keys: [0, 500].map((timeMs) => ({ timeMs, value: 10, interpolationToNext: 'linear' })),
          }],
        }],
      } : entry),
    });
    authored = upsertCharacterActionEvent(authored, locked.shotId, locked.layerId, {
      startMs: 0, endMs: 500, actionId: sharedId,
    }, () => actionId);
    const privateCopy = duplicateCharacterActionForInstance(authored, {
      shotId: locked.shotId, layerId: locked.layerId, eventId: actionId,
    });
    const placed = placeGraphicLayer(privateCopy.project, locked.shotId, nativeId);
    const layers = new LayerService();
    authored = layers.setParent(placed.project, locked.shotId, placed.layerId, locked.layerId, 0, {
      kind: 'character-part', partId: character.parts[0]!.partId,
    });
    authored = layers.bindPinWarp(authored, locked.shotId, IDS.layerAsset, 0);
    authored = layers.setPinWarpPin(authored, locked.shotId, IDS.layerAsset, 1_000, 1, { x: 0, y: 80 });
    const lock = initialShot.layers.find(({ id }) => id === locked.layerId)!.endEffectorLocks![0]!;
    authored = new CharacterEndEffectorLockService().updateLock(
      authored, { shotId: locked.shotId, layerId: locked.layerId }, lock.id,
      { activeRange: { startMs: 500, endMs: 1500 } },
    );
    const gap = new TimelineEventBatchService().planInsertGap(authored, {
      shotId: locked.shotId, atMs: 0, durationMs: 250,
      layerIds: [locked.layerId, IDS.layerAsset],
    });
    expect(gap.unsupported.map(({ kind }) => kind))
      .toEqual(expect.arrayContaining(['end-effector-lock', 'pin-warp-pose', 'character-clip-key']));
    expect(gap.unsupported.find(({ kind }) => kind === 'character-clip-key')?.label).toContain('骨骼姿态');

    const fixture = { ...locked, project: authored };
    const service = new ShotService();
    const project = service.saveShotTemplate(authored, fixture.shotId, { name: 'Masked rig' });
    const template = project.shotTemplates![0]!;
    expect(template.snapshot.timelineEvents).toContainEqual(expect.objectContaining({ actionId: sharedId }));
    expect(authored.shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({ actionId: privateCopy.actionId }));
    const instantiated = service.createShotFromTemplate(project, template.id);
    const local = instantiated.shots.at(-1)!;

    const selections = [{ kind: 'shot-template' as const, id: template.id }];
    const closure = collectProjectResourceClosure(project, selections);
    expect(closure.issues).toEqual([]);
    const targetProject = { ...buildProject(), id: randomUUID() };
    const preview = buildProjectResourceImportPreview(project, targetProject, selections, false);
    expect(preview.issues).toEqual([]);
    expect(preview.templateCount).toBe(1);
    const { project: imported } = buildImportedProjectCandidate({
      sourceProject: project,
      targetProject,
      closure,
      selections,
      plannedAssets: closure.assets.map((sourceAsset, index) => ({
        sourceAsset, targetId: randomUUID(), reused: false,
        targetRelativePath: 'assets/masked-rig-' + index + '.png', sha256: sourceAsset.sha256,
      })),
      createId: randomUUID,
      updatedAtIso: '2026-11-29T00:00:00.000Z',
    });
    const editor = new EditorProjectStore();
    editor.open('D:/rig-template-target', targetProject);
    editor.updateProject(imported, 'Import rig template');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toHaveLength(targetProject.shots.length);
    expect(editor.redo()).toBe(true);
    editor.clear();
    const reopened = migrateProject(JSON.parse(JSON.stringify(imported)) as unknown);
    const original = evaluatedAt(fixture, 1_000).layers.find(({ id }) => id === fixture.layerId)!;
    for (const [owner, shot] of [[instantiated, local], [reopened, reopened.shots.at(-1)!]] as const) {
      const evaluated = evaluateShotAtTime(shot, 1_000, owner);
      const mask = evaluated.layers.find(({ coverageMask }) => coverageMask?.role === 'mask-layer')!;
      const masked = evaluated.layers.find(({ coverageMask }) => coverageMask?.role === 'masked-target')!;
      const rig = evaluated.layers.find(({ characterBonePose }) => characterBonePose?.length)!;
      expect(mask.id).not.toBe(MASK_LAYER_ID);
      expect(mask.coverageMask).toEqual({ role: 'mask-layer', targetLayerIds: [masked.id] });
      expect(masked.coverageMask).toEqual({ role: 'masked-target', maskLayerId: mask.id });
      expect(rig.characterBonePose).toEqual(original.characterBonePose);
      expect(rig.endEffectorResiduals ?? []).toEqual([]);
      const prop = shot.layers.find(({ parentLayerId }) => parentLayerId === rig.id)!;
      expect(prop.parentAttachment?.target.kind).toBe('character-part');
      expect(prop.source.kind).toBe('animation');
      if (prop.source.kind !== 'animation') throw new Error('Expected a Graphic prop');
      const animationId = prop.source.animationId;
      const graphic = owner.animations.find(({ id }) => id === animationId) as FlaGraphicDefinition;
      expect(graphic.source.origin).toBe('native');
      expect(graphic.structure?.shapeTweenTracks).toEqual(native.structure?.shapeTweenTracks);
      expect(shot.layers.find(({ id }) => id === masked.id)?.pinWarp?.poses.at(-1)?.timeMs).toBe(1_000);
      expect(shot.timelineEvents).not.toContainEqual(expect.objectContaining({ actionId: privateCopy.actionId }));
    }
  });

  it('keeps the mask projection when a lock solves a moved pelvis', () => {
    const fixture = lockedFixture(60);
    const evaluated = evaluatedAt(fixture, 1_000);
    const mask = evaluated.layers.find(({ id }) => id === MASK_LAYER_ID)!;
    const target = evaluated.layers.find(({ id }) => id === IDS.layerAsset)!;
    const character = evaluated.layers.find(({ id }) => id === fixture.layerId)!;

    // The lock post-pass really ran and solved the leg on this frame.
    expect(character.endEffectorResiduals ?? []).toEqual([]);
    expect(character.characterBonePose?.length).toBeGreaterThan(0);
    const shot = fixture.project.shots.find(({ id }) => id === fixture.shotId)!;
    expect(evaluatePreparedShotObjectAtTime(prepareShotCached(fixture.project, shot), fixture.layerId, 1_000))
      .toStrictEqual({ timeMs: 1_000, layer: character });

    expect(mask.coverageMask).toEqual({
      role: 'mask-layer',
      targetLayerIds: [IDS.layerAsset],
    });
    expect(target.coverageMask).toEqual({
      role: 'masked-target',
      maskLayerId: MASK_LAYER_ID,
    });
  });

  it('does not solve an unrelated locked rig when querying an isolated layer', () => {
    const fixture = lockedFixture(60);
    const originalShot = fixture.project.shots.find(({ id }) => id === fixture.shotId)!;
    const base = originalShot.layers.find(({ id }) => id === IDS.layerAsset)!;
    const rig = originalShot.layers.find(({ id }) => id === fixture.layerId)!;
    const shot = { ...originalShot, layers: originalShot.layers.map(layer => layer === base
      ? { ...layer, depth: 1 } : layer) };
    const characters = [...fixture.project.characters];
    const project = { ...fixture.project, characters, shots: [shot] };
    const characterScans = vi.spyOn(characters, 'find');
    const row = evaluatePreparedShotObjectAtTime(prepareShotCached(project, shot), base.id, 1_000);
    expect(row?.layer.effectiveDepth).toBe(1);
    expect(row?.layer.coverageMask).toEqual({ role: 'masked-target', maskLayerId: MASK_LAYER_ID });
    expect(characterScans).not.toHaveBeenCalled();
    expect(evaluatePreparedShotObjectAtTime(prepareShotCached(project, shot), rig.id, 1_000)
      ?.layer.characterBonePose?.length).toBeGreaterThan(0);
    expect(characterScans).toHaveBeenCalled();
  });

  it('retains the evaluated lock group across an unrelated edit and rebuilds on a new parent edge', () => {
    const fixture = lockedFixture(60);
    const original = fixture.project.shots.find(({ id }) => id === fixture.shotId)!;
    const prop = original.layers.find(({ id }) => id === IDS.layerAsset)!;
    const chars = [...fixture.project.characters];
    const project = { ...fixture.project, characters: chars };
    const solve = vi.spyOn(lockSolver, 'applyCharacterEndEffectorLocksToValues');
    const evaluate = (shot: typeof original) => {
      const owner = { ...project, shots: [shot] };
      return evaluatePreparedShotAtTime(prepareShotCached(owner, shot), 1_000);
    };
    const before = evaluate(original);
    expect(solve).toHaveBeenCalled();
    solve.mockClear();
    const editedProp = { ...prop, x: prop.x + 40 };
    const edited = { ...original, layers: original.layers.map(layer => layer === prop ? editedProp : layer) };
    const after = evaluate(edited);
    expect(solve).not.toHaveBeenCalled();
    expect(after.layers.find(layer => layer.id === prop.id)?.x).toBe(prop.x + 40);
    expect(after.layers.find(layer => layer.id === fixture.layerId))
      .toStrictEqual(before.layers.find(layer => layer.id === fixture.layerId));
    const linked = { ...edited, layers: edited.layers.map(layer => layer === editedProp
      ? { ...editedProp, parentLayerId: fixture.layerId } : layer) };
    const linkedResult = evaluate(linked);
    expect(solve).toHaveBeenCalled();
    expect(linkedResult.layers.find(layer => layer.id === prop.id)?.parentSpace).toBeDefined();
    expect(linkedResult).toStrictEqual(evaluateShotAtTime(linked, 1_000, { ...project, shots: [linked] }));
    expect(evaluate(edited).layers.find(layer => layer.id === prop.id)?.parentSpace).toBeUndefined();
    solve.mockRestore();
  });

  it('invalidates the solved IK component when an ancestor or timed attachment changes', () => {
    const fixture = lockedFixture(60);
    const original = fixture.project.shots.find(({ id }) => id === fixture.shotId)!;
    const rig = original.layers.find(({ id }) => id === fixture.layerId)!;
    const prop = original.layers.find(({ id }) => id === IDS.layerAsset)!;
    const characterId = rig.source.kind === 'character' ? rig.source.characterId : undefined;
    const character = fixture.project.characters.find(({ id }) => id === characterId);
    const partId = character?.mode === 'adaptive-parts' ? character.parts.at(-1)?.partId : undefined;
    if (!partId) throw new Error('Expected the locked rig Part.');
    const anchor = { ...prop, id: randomUUID(), zIndex: 7, x: 20, y: 0, rotationDeg: 0 };
    const attach = {
      target: { kind: 'character-part' as const, partId },
      ownerLocalFallback: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    };
    const shot = { ...original, layers: [
      ...original.layers.map(layer => layer === rig ? { ...rig, parentLayerId: anchor.id }
        : layer === prop ? { ...prop, parentLayerId: rig.id, parentAttachment: attach,
          parentKeys: [{ timeMs: 900, parentLayerId: anchor.id }] } : layer),
      anchor,
    ] };
    const shifted = { ...shot, layers: shot.layers.map(layer => layer === anchor
      ? { ...anchor, x: anchor.x + 60, rotationDeg: 30 } : layer) };
    const sample = (candidate: typeof shot, timeMs: number) => {
      const project = { ...fixture.project, shots: [candidate] };
      const result = evaluatePreparedShotAtTime(prepareShotCached(project, candidate), timeMs);
      expect(result).toStrictEqual(evaluateShotAtTime(candidate, timeMs, project));
      return result.layers.find(({ id }) => id === prop.id);
    };
    const originalSpace = sample(shot, 800)?.parentSpace;
    const shiftedSpace = sample(shifted, 800)?.parentSpace;
    expect(shiftedSpace).toBeDefined();
    expect(shiftedSpace).not.toEqual(originalSpace);
    expect(sample(shifted, 900)?.parentSpace).not.toEqual(shiftedSpace);
    expect(sample(shifted, 800)?.parentSpace).toEqual(shiftedSpace);
    expect(sample(shot, 800)?.parentSpace).toEqual(originalSpace);
  });

  it('clips the target with the shared mask geometry after the lock solve', () => {
    const fixture = lockedFixture(60);
    const evaluated = evaluatedAt(fixture, 1_000);
    const { editor, stage, editorUnresolved, stageUnresolved, editorClip } =
      clipEntriesOf(fixture.project, evaluated);
    expect(isDrawableStageLayer(evaluated.layers.find(({ id }) => id === MASK_LAYER_ID)!))
      .toBe(false);
    expect(editorClip?.maskLayerId).toBe(MASK_LAYER_ID);
    expect(editorClip?.paths.length).toBeGreaterThan(0);
    expect(editorUnresolved).toEqual([]);
    expect(stageUnresolved).toEqual([]);
    expect(editor).toEqual(stage);
    expect(editor).toEqual([[IDS.layerAsset, MASK_LAYER_ID, [
      'M 640 220 L 1280 220 L 1280 860 L 640 860 Z',
    ]]]);
  });

  it('keeps the lock-frame mask deterministic across random seeks', () => {
    const fixture = lockedFixture(60);
    for (const timeMs of [0, 137, 500, 833, 1_000]) {
      const first = clipEntriesOf(fixture.project, evaluatedAt(fixture, timeMs));
      const second = clipEntriesOf(fixture.project, evaluatedAt(fixture, timeMs));
      expect(second).toEqual(first);
      expect(first.editor).toEqual([[IDS.layerAsset, MASK_LAYER_ID, [
        'M 640 220 L 1280 220 L 1280 860 L 640 860 Z',
      ]]]);
    }
  });

  it('keeps the no-lock Shot evaluation mask projection unchanged', () => {
    const fixture = maskedCharacterFixture();
    const evaluated = evaluatedAt(fixture, 0);
    expect(evaluated.layers.find(({ id }) => id === MASK_LAYER_ID)?.coverageMask).toEqual({
      role: 'mask-layer',
      targetLayerIds: [IDS.layerAsset],
    });
    expect(evaluated.layers.find(({ id }) => id === IDS.layerAsset)?.coverageMask).toEqual({
      role: 'masked-target',
      maskLayerId: MASK_LAYER_ID,
    });
    // No lock pass happened: the evaluated mask Layer stays in its authored z slot.
    expect(evaluated.layers.map(({ id }) => id).at(-1)).toBe(MASK_LAYER_ID);
  });
});
