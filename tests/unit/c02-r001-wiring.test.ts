import { describe, expect, it } from 'vitest';
import {
  ProjectSchema,
  applyBatchKeyframeValueEdit,
  collectScopedLayerTargets,
  createCharacterPartAnimationClip,
  flaGraphicInstanceNodePathKey,
  replaceAudioAssetInPlace,
  replaceLayerSourceInPlace,
  validateScopedTargetPlanFreshness,
  type Project,
} from '../../src/domain';
import {
  BatchAssetDeleteRequestSchema,
  BatchAssetDeleteResponseSchema,
} from '../../src/shared/asset-delete-api';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { applyBatchAssetDeleteResponse } from '../../src/renderer/features/assets/applyAssetDeleteResponse';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { buildProject, IDS as BASE_IDS } from './domain/testProject';

const EXTRA = {
  shot2: '10000000-0000-4000-8000-000000000102',
  img2: '10000000-0000-4000-8000-000000000112',
  audio1: '10000000-0000-4000-8000-000000000121',
  audio2: '10000000-0000-4000-8000-000000000122',
  layerShot2: '10000000-0000-4000-8000-000000000132',
  clip1: '10000000-0000-4000-8000-000000000141',
  clip2: '10000000-0000-4000-8000-000000000142',
  dlg1: '10000000-0000-4000-8000-000000000151',
  bone1: '10000000-0000-4000-8000-000000000163',
  action1: '10000000-0000-4000-8000-000000000164',
  anim1: '10000000-0000-4000-8000-000000000171',
  anim2: '10000000-0000-4000-8000-000000000172',
  layerAnim: '10000000-0000-4000-8000-000000000173',
};

function makeGraphicAnimation(id: string, name: string, bitmapAssetId: string, frameCount: number, assetPrefix: string) {
  const duration = 1000 / 24;
  const frameAssets = Array.from({ length: frameCount }, (_, ordinal) => {
    const frameAssetId = `${assetPrefix}${String(ordinal + 1).padStart(12, '0')}`;
    return {
      id: frameAssetId,
      kind: 'image' as const,
      name: `${name} Frame ${ordinal}`,
      relativePath: `assets/${name}-${ordinal}.svg`,
      mimeType: 'image/svg+xml' as const,
      sha256: 'a'.repeat(64),
      width: 200,
      height: 180,
      usage: 'prop' as const,
      keywords: [],
      flaGraphicFrame: { definitionId: id, ordinal },
    };
  });
  return {
    frameAssets,
    definition: {
      id,
      name,
      kind: 'fla-graphic' as const,
      source: {
        basename: `${name}.fla`,
        sha256: 'c'.repeat(64),
        renderTargetId: name,
        targetKind: 'graphic-symbol' as const,
        targetName: name,
        startFrameIndex: 0,
        endFrameIndex: frameCount - 1,
        sourceFps: 24,
        canvas: { width: 200, height: 180 },
        anchor: { x: 0, y: 0 },
        documentCanvas: { width: 1920, height: 1080 },
      },
      durationMs: frameCount * duration,
      frames: frameAssets.map((frameAsset, ordinal) => ({
        ordinal,
        sourceFrameIndex: ordinal,
        assetId: frameAsset.id,
        sha256: frameAsset.sha256,
        sourceViewport: { x: 0, y: 0, width: 200, height: 180 },
        offset: { x: 0, y: 0 },
        startMs: ordinal * duration,
        durationMs: duration,
        createdBySequenceImport: false,
      })),
      structure: {
        version: 1 as const,
        frames: Array.from({ length: frameCount }, (_, ordinal) => ({
          ordinal,
          layers: [
            {
              name: 'part',
              nodes: [
                {
                  id: `node-${ordinal}`,
                  type: 'bitmap' as const,
                  drawOrder: 0,
                  bitmapRef: 'bmp',
                  assetId: bitmapAssetId,
                  localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
                },
              ],
            },
          ],
        })),
      },
    },
  };
}

function makeBaseTwoShotProject(): Project {
  const base = buildProject();
  const shot1 = base.shots[0]!;
  const styleId = shot1.defaultSubtitleStyleId;
  const assetLayer = shot1.layers.find((l) => l.id === BASE_IDS.layerAsset)!;
  const g1 = makeGraphicAnimation(EXTRA.anim1, 'Anim1', BASE_IDS.assetProp, 3, '93000000-0000-4000-8000-');
  const g2 = makeGraphicAnimation(EXTRA.anim2, 'Anim2', EXTRA.img2, 1, '94000000-0000-4000-8000-');
  const node0Path = flaGraphicInstanceNodePathKey(['node-0']);

  return ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      ...g1.frameAssets,
      ...g2.frameAssets,
      {
        id: EXTRA.img2,
        name: 'Unused Image 2',
        relativePath: 'assets/img2.png',
        mimeType: 'image/png',
        kind: 'image',
        width: 200,
        height: 200,
        usage: 'prop',
        keywords: [],
      },
      {
        id: EXTRA.audio1,
        name: 'Audio1',
        relativePath: 'assets/a1.wav',
        mimeType: 'audio/wav',
        kind: 'audio',
        durationMs: 3000,
        keywords: [],
      },
      {
        id: EXTRA.audio2,
        name: 'Audio2',
        relativePath: 'assets/a2.wav',
        mimeType: 'audio/wav',
        kind: 'audio',
        durationMs: 1500,
        keywords: [],
      },
    ],
    animations: [g1.definition, g2.definition],
    shots: [
      {
        ...shot1,
        dialogues: [
          {
            id: EXTRA.dlg1,
            audioClipId: EXTRA.clip1,
            subtitleStyleId: styleId,
            startMs: 500,
            endMs: 1500,
            text: 'Hello',
            speakerType: 'narrator',
          },
        ],
        audioClips: [
          {
            id: EXTRA.clip1,
            name: 'Line1',
            assetId: EXTRA.audio1,
            startMs: 500,
            endMs: 1500,
            offsetMs: 200,
            volume: 0.9,
            role: 'dialogue',
          },
          {
            id: EXTRA.clip2,
            name: 'BGM',
            assetId: EXTRA.audio1,
            startMs: 0,
            endMs: 2000,
            offsetMs: 0,
            volume: 0.5,
            role: 'bgm',
          },
        ],
        layers: [
          ...shot1.layers,
          {
            ...assetLayer,
            id: EXTRA.layerAnim,
            name: 'AnimLayer',
            source: { kind: 'animation', animationId: EXTRA.anim1 },
            zIndex: shot1.layers.length,
            startTimeMs: 0,
            animationPlayback: { mode: 'loop', endBehavior: 'hold' },
            animationSourceRange: { firstFrame: 0, lastFrame: 2 },
            flaGraphicInstanceTransformOverrides: {
              '0': { [node0Path]: { a: 1.5, b: 0, c: 0, d: 1.5, tx: 12, ty: 8 } },
            },
            flaGraphicInstanceTextOverrides: {
              '0': { 'node-1': 'Keep Me' },
            },
          },
        ],
      },
      {
        id: EXTRA.shot2,
        name: 'Shot 2',
        durationMs: 4000,
        defaultSubtitleStyleId: styleId,
        backgroundLayerId: null,
        dialogues: [],
        audioClips: [],
        timelineEvents: [],
        layers: [
          {
            ...assetLayer,
            id: EXTRA.layerShot2,
            name: 'Prop Shot 2',
            zIndex: 0,
          },
        ],
      },
    ],
  });
}

describe('R001: Cross-shot binding, multi-domain keys, lossless swap & batch asset delete', () => {
  it('binds cross-shot target plan to projectInstanceId/revision and rejects stale plans', () => {
    const project = makeBaseTwoShotProject();
    const plan = collectScopedLayerTargets(project, {
      scope: { kind: 'project' },
      projectInstanceId: 7,
      baseRevision: 3,
      commandKind: 'batch-property',
      seedTargets: [{ shotId: BASE_IDS.shot, layerId: BASE_IDS.layerAsset }],
      semantic: 'same-source',
    });

    expect(plan.projectId).toBe(project.id);
    expect(plan.shotCount).toBe(2);
    expect(plan.eligibleTargets).toHaveLength(2);
    expect(
      validateScopedTargetPlanFreshness(plan, project, {
        projectInstanceId: 7,
        currentRevision: 3,
        expectedCommandKind: 'batch-property',
      }),
    ).toEqual({ ok: true });

    expect(
      validateScopedTargetPlanFreshness(plan, project, {
        projectInstanceId: 7,
        currentRevision: 4,
        expectedCommandKind: 'batch-property',
      }).ok,
    ).toBe(false);

    expect(
      validateScopedTargetPlanFreshness(plan, project, {
        projectInstanceId: 8,
        currentRevision: 3,
      }).ok,
    ).toBe(false);
  });

  it('batch-edits SHOT part/bone keys and SOURCE layered action keys together without touching unselected keys', () => {
    const fixture = buildBoneFixture();
    const withBone = withBones(fixture.project, fixture.characterId, [
      {
        id: EXTRA.bone1,
        name: 'right-arm',
        parentBoneId: null,
        restLocal: { x: 0, y: 0, rotationDeg: 0 },
      },
    ]);
    const part0 = fixture.partIds[0]!;
    const shotId = withBone.shots[0]!.id;
    const clip = createCharacterPartAnimationClip(withBone, shotId, fixture.layerId);
    const prepared = ProjectSchema.parse({
      ...withBone,
      characters: withBone.characters.map((ch) =>
        ch.id !== fixture.characterId || ch.mode !== 'adaptive-parts'
          ? ch
          : {
              ...ch,
              actions: [
                {
                  id: EXTRA.action1,
                  name: 'Wave',
                  kind: 'layered',
                  tracks: [
                    {
                      partId: part0,
                      property: 'transform.rotationDeg',
                      keys: [
                        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                        { timeMs: 500, value: 20, interpolationToNext: 'linear' },
                      ],
                    },
                  ],
                },
              ],
            },
      ),
      shots: withBone.shots.map((shot) =>
        shot.id !== shotId
          ? shot
          : {
              ...shot,
              layers: shot.layers.map((layer) =>
                layer.id !== fixture.layerId
                  ? layer
                  : {
                      ...layer,
                      shotMotion: {
                        ...clip,
                        tracks: [
                          {
                            target: { kind: 'character-part', layerId: layer.id, partId: part0 },
                            property: 'transform.rotationDeg',
                            keys: [
                              { timeMs: 0, value: 10, interpolationToNext: 'linear' },
                              { timeMs: 500, value: 30, interpolationToNext: 'linear' },
                            ],
                          },
                          {
                            target: { kind: 'character-bone', layerId: layer.id, boneId: EXTRA.bone1 },
                            property: 'transform.rotationDeg',
                            keys: [
                              { timeMs: 0, value: 5, interpolationToNext: 'linear' },
                              { timeMs: 500, value: 15, interpolationToNext: 'linear' },
                            ],
                          },
                        ],
                      },
                    },
              ),
            },
      ),
    });

    const res = applyBatchKeyframeValueEdit(
      prepared,
      [
        {
          domain: 'shot',
          shotId,
          layerId: fixture.layerId,
          target: { kind: 'character-part', layerId: fixture.layerId, partId: part0 },
          property: 'transform.rotationDeg',
          timeMs: 500,
        },
        {
          domain: 'shot',
          shotId,
          layerId: fixture.layerId,
          target: { kind: 'character-bone', layerId: fixture.layerId, boneId: EXTRA.bone1 },
          property: 'transform.rotationDeg',
          timeMs: 500,
        },
        {
          domain: 'source',
          characterId: fixture.characterId,
          actionId: EXTRA.action1,
          partId: part0,
          property: 'transform.rotationDeg',
          timeMs: 500,
        },
      ],
      'relative',
      10,
    );

    expect(res.editedCount).toBe(3);
    const charLayer = res.project.shots[0]!.layers.find((l) => l.id === fixture.layerId)!;
    expect(charLayer.shotMotion!.tracks[0]!.keys[0]!.value).toBe(10);
    expect(charLayer.shotMotion!.tracks[0]!.keys[1]!.value).toBe(40);
    expect(charLayer.shotMotion!.tracks[1]!.keys[1]!.value).toBe(25);
    const charDef = res.project.characters.find((c) => c.id === fixture.characterId)!;
    if (charDef.mode !== 'adaptive-parts') throw new Error('expected adaptive-parts');
    const layeredAction = charDef.actions![0]!;
    if (!('kind' in layeredAction)) throw new Error('expected layered');
    expect(layeredAction.tracks[0]!.keys[0]!.value).toBe(0);
    expect(layeredAction.tracks[0]!.keys[1]!.value).toBe(30);
  });

  it('replaces animation source non-destructively (keeps overrides & adapts frame range) and replaces audio in place', () => {
    const project = makeBaseTwoShotProject();
    const animSwap = replaceLayerSourceInPlace(
      project,
      [{ shotId: BASE_IDS.shot, layerId: EXTRA.layerAnim }],
      { kind: 'animation', animationId: EXTRA.anim2 },
    );
    expect(animSwap.applied).toHaveLength(1);
    const node0Path = flaGraphicInstanceNodePathKey(['node-0']);
    const swappedLayer = animSwap.project.shots[0]!.layers.find((l) => l.id === EXTRA.layerAnim)!;
    expect(swappedLayer.source).toEqual({ kind: 'animation', animationId: EXTRA.anim2 });
    expect(swappedLayer.flaGraphicInstanceTransformOverrides).toEqual({
      '0': { [node0Path]: { a: 1.5, b: 0, c: 0, d: 1.5, tx: 12, ty: 8 } },
    });
    expect(swappedLayer.flaGraphicInstanceTextOverrides).toEqual({
      '0': { 'node-1': 'Keep Me' },
    });
    expect(swappedLayer.animationSourceRange).toEqual({ firstFrame: 0, lastFrame: 0 });

    const audioSwap = replaceAudioAssetInPlace(
      animSwap.project,
      [{ shotId: BASE_IDS.shot, kind: 'dialogue', dialogueId: EXTRA.dlg1 }],
      EXTRA.audio2,
    );
    expect(audioSwap.applied).toHaveLength(1);
    const clip1 = audioSwap.project.shots[0]!.audioClips.find((c) => c.id === EXTRA.clip1)!;
    const clip2 = audioSwap.project.shots[0]!.audioClips.find((c) => c.id === EXTRA.clip2)!;
    expect(clip1.assetId).toBe(EXTRA.audio2);
    expect(clip1.volume).toBe(0.9);
    // Unspecified BGM clip must remain completely untouched
    expect(clip2.assetId).toBe(EXTRA.audio1);
  });

  it('validates BatchAssetDelete IPC schemas and applies one atomic store receipt', () => {
    const project = makeBaseTwoShotProject();
    const store = new EditorProjectStore();
    store.open('D:/tmp/r001.pandastage', project);

    const parsedReq = BatchAssetDeleteRequestSchema.parse({
      projectRoot: 'D:/tmp/r001.pandastage',
      project,
      baseRevision: 0,
      assetIds: [EXTRA.audio2],
    });
    expect(parsedReq.assetIds).toHaveLength(1);

    const release = store.beginAssetDeleteBatch([EXTRA.audio2]);
    expect(store.isAssetDeletePending(EXTRA.audio2)).toBe(true);

    const savedProject: Project = ProjectSchema.parse({
      ...project,
      assets: project.assets.filter((a) => a.id !== EXTRA.audio2),
    });
    const response = BatchAssetDeleteResponseSchema.parse({
      ok: true,
      project: savedProject,
      baseRevision: 0,
      savedRevision: 1,
      deletedAssetIds: [EXTRA.audio2],
      skipped: [],
      cleanupResidualPaths: [],
    });

    const outcome = applyBatchAssetDeleteResponse(response, store);
    release();
    expect(outcome.applied).toBe(true);
    expect(outcome.deletedAssetIds).toEqual([EXTRA.audio2]);
    expect(store.getSnapshot()!.revision).toBe(1);
    expect(store.getSnapshot()!.dirty).toBe(false);
    expect(store.getSnapshot()!.project.assets.some((a) => a.id === EXTRA.audio2)).toBe(false);
  });
});
