import { describe, expect, it } from 'vitest';
import {
  LayerMotionService,
  ProjectSchema,
  ShotService,
  applyBatchKeyframeValueEdit,
  applyGroupSpatialTransform,
  applyScopedBatchPropertyEdit,
  applySelectivePaste,
  captureSelectiveLayerSnapshot,
  collectScopedLayerTargets,
  replaceLayerSourceInPlace,
  transformActionPresetBatchApplication,
  transformScopedActionPresetBatch,
  updateMixedAssetsAuthorMetadata,
  type Layer,
} from '../../src/domain';
import { applyBatchPropertyEdit } from '../../src/renderer/features/properties/batchPropertyEditing';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';

const SHOT_2_ID = '00000000-0000-4000-8000-000000000802';
const LAYER_BG_2 = '00000000-0000-4000-8000-000000000810';
const LAYER_CHAR_SHOT2 = '00000000-0000-4000-8000-000000000811';
const LAYER_CHAR_LOCKED = '00000000-0000-4000-8000-000000000812';
const LAYER_ASSET_2 = '00000000-0000-4000-8000-000000000813';
const LAYER_CHILD = '00000000-0000-4000-8000-000000000814';
const ASSET_IMAGE_ALT = '00000000-0000-4000-8000-000000000821';
const ASSET_AUDIO_1 = '00000000-0000-4000-8000-000000000822';

function buildCutBProject() {
  const base = buildProjectWithAnimation();
  const shot1 = base.shots[0]!;
  const bg = shot1.layers.find((l) => l.id === shot1.backgroundLayerId)!;
  const charLayer = shot1.layers.find((l) => l.id === IDS.layerChar)!;
  const assetLayer = shot1.layers.find((l) => l.id === IDS.layerAsset)!;
  if (assetLayer.source.kind !== 'asset') throw new Error('Expected asset layer');
  const imageAssetId = assetLayer.source.assetId;
  const imageAsset = base.assets.find((a) => a.id === imageAssetId)!;
  if (imageAsset.kind !== 'image') throw new Error('Expected image asset');

  const altImageAsset = {
    ...imageAsset,
    id: ASSET_IMAGE_ALT,
    name: 'Alt Prop',
    width: imageAsset.width * 2,
    height: imageAsset.height * 2,
    relativePath: 'assets/alt-prop.png',
  };

  const audioAsset = {
    id: ASSET_AUDIO_1,
    kind: 'audio' as const,
    name: 'Click SFX',
    usage: 'uncategorized' as const,
    keywords: [],
    relativePath: 'assets/click.wav',
    mimeType: 'audio/wav' as const,
    durationMs: 500,
    sha256: 'b'.repeat(64),
  };

  const extraShot1Layers: Layer[] = [
    {
      ...assetLayer,
      id: LAYER_ASSET_2,
      name: 'Prop Two',
      x: 400,
      y: 300,
      scaleX: 2,
      scaleY: 2,
      zIndex: 10,
    },
    {
      ...assetLayer,
      id: LAYER_CHILD,
      name: 'Child Of Asset',
      parentLayerId: IDS.layerAsset,
      x: 200,
      y: 200,
      zIndex: 11,
    },
    {
      ...charLayer,
      id: LAYER_CHAR_LOCKED,
      name: 'Locked Hero',
      locked: true,
      x: 900,
      zIndex: 12,
    },
  ];

  const shot2 = {
    ...shot1,
    id: SHOT_2_ID,
    name: 'Shot 2',
    layers: [
      { ...bg, id: LAYER_BG_2, zIndex: 0 },
      { ...charLayer, id: LAYER_CHAR_SHOT2, name: 'Hero Shot 2', scaleX: 1.5, scaleY: 1.5, zIndex: 1 },
    ],
    backgroundLayerId: LAYER_BG_2,
    timelineEvents: [],
    dialogues: [],
    audioClips: [],
  };

  return ProjectSchema.parse({
    ...base,
    assets: [...base.assets, altImageAsset, audioAsset],
    shots: [
      { ...shot1, layers: [...shot1.layers, ...extraShot1Layers] },
      shot2,
    ],
  });
}

describe('C02 Cut B: Editing Revolution (U01–U03, Q16–Q24)', () => {
  it('U01/Q16/Q17/Q23: edits cross-shot same-source targets in one transaction & one undo with proportional scale and visibility', () => {
    const project = buildCutBProject();
    const editor = new EditorProjectStore();
    editor.open('D:/u01.pandastage', project);

    const plan = collectScopedLayerTargets(project, {
      scope: { kind: 'project' },
      seedTargets: [{ shotId: IDS.shot, layerId: IDS.layerChar }],
      semantic: 'same-source',
    });

    expect(plan.eligibleTargets).toEqual([
      { shotId: IDS.shot, layerId: IDS.layerChar },
      { shotId: SHOT_2_ID, layerId: LAYER_CHAR_SHOT2 },
    ]);
    expect(plan.skippedLocked).toEqual([{ shotId: IDS.shot, layerId: LAYER_CHAR_LOCKED }]);

    const result = applyScopedBatchPropertyEdit(project, plan.targets, {
      scale: { mode: 'factor', value: 1.2 },
      opacity: { mode: 'absolute', value: 0.75 },
      visible: false,
      visualEffects: {
        blend: 'multiply',
        blur: 2,
        glow: { radius: 0, color: '#fff4ad' },
        outline: { radius: 0, color: '#000000' },
        feather: 0,
      },
    });

    editor.updateProject(result.project, '跨镜头批量修改同源角色');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(result.applied).toHaveLength(2);
    expect(result.skipped).toHaveLength(1);

    const updatedShot1Char = result.project.shots[0]!.layers.find((l) => l.id === IDS.layerChar)!;
    const updatedShot2Char = result.project.shots[1]!.layers.find((l) => l.id === LAYER_CHAR_SHOT2)!;
    const untouchedLocked = result.project.shots[0]!.layers.find((l) => l.id === LAYER_CHAR_LOCKED)!;
    const untouchedAsset = result.project.shots[0]!.layers.find((l) => l.id === IDS.layerAsset)!;

    const origShot1ScaleX = project.shots[0]!.layers.find((l) => l.id === IDS.layerChar)!.scaleX;
    expect(updatedShot1Char.scaleX).toBeCloseTo(origShot1ScaleX * 1.2, 5);
    expect(updatedShot2Char.scaleX).toBeCloseTo(1.8, 5); // 1.5 * 1.2 preserves original scale difference!
    expect(updatedShot1Char.opacity).toBeCloseTo(0.75, 5);
    expect(updatedShot2Char.visible).toBe(false);
    expect(updatedShot2Char.visualEffects?.blend).toBe('multiply');
    expect(untouchedLocked.visible).toBe(true);
    expect(untouchedAsset.visible).toBe(true);

    // One undo restores all shots atomically
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[1]!.layers.find((l) => l.id === LAYER_CHAR_SHOT2)!.visible).toBe(true);
  });

  it('U02/Q17: distinguishes factor scale and performs group spatial transform without double-transforming children', () => {
    const project = buildCutBProject();
    // Factor mode in batchPropertyEditing preserves different original scales
    const scaled = applyBatchPropertyEdit(
      project,
      IDS.shot,
      [IDS.layerAsset, LAYER_ASSET_2],
      IDS.layerAsset,
      0,
      false,
      'scale',
      'factor',
      1.5,
    );
    const a1 = scaled.shots[0]!.layers.find((l) => l.id === IDS.layerAsset)!;
    const a2 = scaled.shots[0]!.layers.find((l) => l.id === LAYER_ASSET_2)!;
    expect(a1.scaleX).toBeCloseTo(1.5, 5);
    expect(a2.scaleX).toBeCloseTo(3.0, 5);

    // Group spatial transform including parent (IDS.layerAsset) and child (LAYER_CHILD)
    const beforeChild = project.shots[0]!.layers.find((l) => l.id === LAYER_CHILD)!;
    const grouped = applyGroupSpatialTransform(project, {
      shotId: IDS.shot,
      layerIds: [IDS.layerAsset, LAYER_ASSET_2, LAYER_CHILD],
      pivotMode: 'selection-center',
      deltaX: 50,
      scaleFactor: 2,
    });

    expect(grouped.skippedAncestorChildren).toEqual([LAYER_CHILD]);
    expect(grouped.transformedLayerIds).toEqual([IDS.layerAsset, LAYER_ASSET_2]);
    // Child local coordinates are NOT double-transformed
    const afterChild = grouped.project.shots[0]!.layers.find((l) => l.id === LAYER_CHILD)!;
    expect(afterChild.x).toBe(beforeChild.x);
    expect(afterChild.scaleX).toBe(beforeChild.scaleX);
  });

  it('Q18: selectively pastes only chosen property groups and remaps motion track layerId', () => {
    const base = buildCutBProject();
    const screenBase = ProjectSchema.parse({
      ...base,
      shots: base.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) =>
          layer.id === IDS.layerAsset ? { ...layer, cameraSpace: 'screen' as const } : layer,
        ),
      })),
    });
    const motion = new LayerMotionService();
    const withMotion = motion.applyTransform(
      screenBase,
      { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500, autoKey: true },
      { x: 600 },
    );
    const sourceStyled = applyScopedBatchPropertyEdit(
      withMotion,
      [{ shotId: IDS.shot, layerId: IDS.layerAsset }],
      {
        opacity: { mode: 'absolute', value: 0.4 },
        visualEffects: {
          blend: 'screen',
          blur: 4,
          glow: { radius: 0, color: '#fff4ad' },
          outline: { radius: 0, color: '#000000' },
          feather: 0,
        },
      },
    ).project;

    const snap = captureSelectiveLayerSnapshot(sourceStyled, {
      shotId: IDS.shot,
      layerId: IDS.layerAsset,
    });
    const beforeTarget = sourceStyled.shots[0]!.layers.find((l) => l.id === LAYER_ASSET_2)!;

    // Paste ONLY opacity, visualEffects, and motionKeys — keep target's transform untouched!
    const pasted = applySelectivePaste(
      sourceStyled,
      snap,
      [{ shotId: IDS.shot, layerId: LAYER_ASSET_2 }],
      { groups: ['opacity', 'visualEffects', 'motionKeys'], timeAnchor: 'preserve-times' },
    );

    const afterTarget = pasted.project.shots[0]!.layers.find((l) => l.id === LAYER_ASSET_2)!;
    expect(afterTarget.x).toBe(beforeTarget.x); // transform preserved!
    expect(afterTarget.scaleX).toBe(beforeTarget.scaleX); // transform preserved!
    expect(afterTarget.opacity).toBeCloseTo(0.4, 5);
    expect(afterTarget.visualEffects?.blur).toBe(4);
    expect(
      afterTarget.shotMotion?.tracks.every(
        (track) => track.target.kind === 'layer' && track.target.layerId === LAYER_ASSET_2,
      ),
    ).toBe(true);
  });

  it('Q19: batch-edits multiple selected keyframes while preserving timestamps and unselected keys', () => {
    const rawBase = buildProject();
    const base = ProjectSchema.parse({
      ...rawBase,
      shots: rawBase.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) =>
          layer.id === IDS.layerAsset ? { ...layer, cameraSpace: 'screen' as const } : layer,
        ),
      })),
    });
    const motion = new LayerMotionService();
    let project = motion.applyTransform(
      base,
      { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500, autoKey: true },
      { x: 610 },
    );
    project = motion.applyTransform(
      project,
      { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 1000, autoKey: true },
      { x: 750 },
    );
    const layer = project.shots[0]!.layers.find((l) => l.id === IDS.layerAsset)!;
    const xTrack = layer.shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!;
    const key0 = xTrack.keys[0]!;
    const key500 = xTrack.keys.find((k) => k.timeMs === 500)!;
    const key1000 = xTrack.keys.find((k) => k.timeMs === 1000)!;

    const edited = applyBatchKeyframeValueEdit(
      project,
      [
        {
          shotId: IDS.shot,
          layerId: IDS.layerAsset,
          target: xTrack.target,
          property: xTrack.property,
          timeMs: 500,
        },
        {
          shotId: IDS.shot,
          layerId: IDS.layerAsset,
          target: xTrack.target,
          property: xTrack.property,
          timeMs: 1000,
        },
      ],
      'relative',
      40,
    );

    expect(edited.editedCount).toBe(2);
    const nextTrack = edited.project.shots[0]!.layers
      .find((l) => l.id === IDS.layerAsset)!
      .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!;
    expect(nextTrack.keys[0]!.value).toBe(key0.value); // unselected 0ms key preserved
    expect(nextTrack.keys.find((k) => k.timeMs === 500)!.value).toBeCloseTo(key500.value + 40, 5);
    expect(nextTrack.keys.find((k) => k.timeMs === 1000)!.value).toBeCloseTo(key1000.value + 40, 5);
  });

  it('Q20/U02: applies staggered action presets keeping skipped slot pacing and supports cross-shot batching', () => {
    const project = buildCutBProject();
    // Order: [layerAsset (slot 0), LAYER_CHAR_LOCKED (slot 1, skipped), LAYER_ASSET_2 (slot 2)]
    const staggered = transformActionPresetBatchApplication(project, {
      shotId: IDS.shot,
      layerIds: [IDS.layerAsset, LAYER_CHAR_LOCKED, LAYER_ASSET_2],
      presetId: 'fade-in',
      params: { startMs: 0, durationMs: 400 },
      staggerMs: 250,
    });

    expect(staggered.ok).toBe(true);
    if (!staggered.ok) return;
    expect(staggered.appliedLayerIds).toEqual([IDS.layerAsset, LAYER_ASSET_2]);
    expect(staggered.skipped).toHaveLength(1);
    const ev1 = staggered.project.shots[0]!.timelineEvents.find((e) => e.layerId === IDS.layerAsset && e.type === 'opacity')!;
    const ev2 = staggered.project.shots[0]!.timelineEvents.find((e) => e.layerId === LAYER_ASSET_2 && e.type === 'opacity')!;
    expect(ev1.startMs).toBe(0);
    // Slot 2 keeps start = 0 + 2 * 250 = 500ms even though slot 1 was locked/skipped!
    expect(ev2.startMs).toBe(500);

    // Cross-shot batch action in one candidate
    const crossShot = transformScopedActionPresetBatch(project, {
      targets: [
        { shotId: IDS.shot, layerId: IDS.layerChar },
        { shotId: SHOT_2_ID, layerId: LAYER_CHAR_SHOT2 },
      ],
      presetId: 'fade-in',
      params: { startMs: 100, durationMs: 400 },
    });
    expect(crossShot.ok).toBe(true);
    if (crossShot.ok) {
      expect(crossShot.appliedTargets).toHaveLength(2);
    }
  });

  it('U03/Q21/Q22: updates mixed asset metadata deduplicated by ID and replaces layer source in-place preserving identity & visual size', () => {
    const project = buildCutBProject();
    const animId = project.animations[0]!.id;
    const assetLayer = project.shots[0]!.layers.find((l) => l.id === IDS.layerAsset)!;
    const origAssetId = assetLayer.source.kind === 'asset' ? assetLayer.source.assetId : '';

    const mixed = updateMixedAssetsAuthorMetadata(project, [
      { targetKind: 'image', id: origAssetId, usage: 'prop', appendKeywords: ['desk'] },
      // Duplicate image asset ID in same batch deduplicates cleanly
      { targetKind: 'image', id: origAssetId, usage: 'prop', appendKeywords: ['desk', 'classroom'] },
      { targetKind: 'audio', id: ASSET_AUDIO_1, usage: 'sfx', keywords: ['ui'] },
      { targetKind: 'animation', id: animId, usage: 'prop', keywords: ['cycle'] },
    ]);

    expect(mixed.updatedIds).toHaveLength(3);
    const img = mixed.project.assets.find((a) => a.id === origAssetId)!;
    const aud = mixed.project.assets.find((a) => a.id === ASSET_AUDIO_1)!;
    const anim = mixed.project.animations.find((a) => a.id === animId)!;
    expect(img.kind === 'image' && img.usage).toBe('prop');
    expect(aud.kind === 'audio' && aud.usage).toBe('sfx');
    expect(anim.usage).toBe('prop');

    // In-place replacement of ONLY IDS.layerAsset (leaving LAYER_ASSET_2 on old source!)
    const replaced = replaceLayerSourceInPlace(
      mixed.project,
      [{ shotId: IDS.shot, layerId: IDS.layerAsset }],
      { kind: 'asset', assetId: ASSET_IMAGE_ALT },
      { sizeAdaptation: 'fit-visual-size' },
    );
    expect(replaced.applied).toEqual([{ shotId: IDS.shot, layerId: IDS.layerAsset }]);
    const updatedLayer = replaced.project.shots[0]!.layers.find((l) => l.id === IDS.layerAsset)!;
    const untouchedLayer = replaced.project.shots[0]!.layers.find((l) => l.id === LAYER_ASSET_2)!;
    expect(updatedLayer.id).toBe(IDS.layerAsset); // identity preserved!
    expect(updatedLayer.source).toEqual({ kind: 'asset', assetId: ASSET_IMAGE_ALT });
    // ALT image is 2x dimensions, so fit-visual-size halves scale to keep identical visual size!
    expect(updatedLayer.scaleX).toBeCloseTo(0.5, 5);
    expect(untouchedLayer.source).toEqual({ kind: 'asset', assetId: origAssetId });
  });
});
