import { describe, expect, it } from 'vitest';
import {
  buildShotFromTemplateSnapshot,
  ShotSchema,
  ShotTemplateSnapshotSchema,
} from '../../src/domain';

const ids = {
  charLayer: '1a000000-0000-4000-8000-000000000001',
  animLayer: '1a000000-0000-4000-8000-000000000002',
  nodeLayer: '1a000000-0000-4000-8000-000000000003',
  propLayer: '1a000000-0000-4000-8000-000000000004',
  character: '2a000000-0000-4000-8000-000000000001',
  expression: '2a000000-0000-4000-8000-000000000002',
  animation: '3a000000-0000-4000-8000-000000000001',
  style: '4a000000-0000-4000-8000-000000000001',
  partA: '5a000000-0000-4000-8000-000000000001',
  partB: '5a000000-0000-4000-8000-000000000002',
  pose: '6a000000-0000-4000-8000-000000000001',
  propAsset: '7a000000-0000-4000-8000-000000000001',
} as const;

const NEW = {
  charLayer: '1b000000-0000-4000-8000-000000000001',
  animLayer: '1b000000-0000-4000-8000-000000000002',
  nodeLayer: '1b000000-0000-4000-8000-000000000003',
  propLayer: '1b000000-0000-4000-8000-000000000004',
  character: '2b000000-0000-4000-8000-000000000001',
  expression: '2b000000-0000-4000-8000-000000000002',
  animation: '3b000000-0000-4000-8000-000000000001',
  style: '4b000000-0000-4000-8000-000000000001',
  partA: '5b000000-0000-4000-8000-000000000001',
  partB: '5b000000-0000-4000-8000-000000000002',
  pose: '6b000000-0000-4000-8000-000000000001',
  propAsset: '7b000000-0000-4000-8000-000000000001',
} as const;

const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
const PIVOT = { space: 'target-local' as const, x: 0, y: 0 };

function baseLayer(id: string, name: string) {
  return {
    id,
    name,
    anchor: 'center' as const,
    x: 100,
    y: 100,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    visible: true,
    zIndex: 0,
    locked: false,
    flipX: false,
  };
}

function snapshot() {
  return ShotTemplateSnapshotSchema.parse({
    durationMs: 2_000,
    defaultSubtitleStyleId: ids.style,
    backgroundLayerId: null,
    audioClips: [],
    camera: {
      mode: 'manual',
      keys: [
        {
          timeMs: 0,
          centerX: 960,
          centerY: 540,
          zoom: 1,
          rotationDeg: 0,
          interpolationToNext: 'linear',
        },
      ],
      overrides: [
        {
          id: '8a000000-0000-4000-8000-000000000001',
          startMs: 1_000,
          endMs: 2_000,
        },
      ],
    },
    layers: [
      {
        ...baseLayer(ids.charLayer, '角色'),
        source: {
          kind: 'character',
          characterId: ids.character,
          expressionId: ids.expression,
        },
        animationClip: {
          version: 1,
          fixedCharacterCenter: { x: 0, y: 0 },
          targetBases: [
            {
              target: {
                kind: 'character-part',
                layerId: ids.charLayer,
                partId: ids.partA,
              },
              visualSource: {
                kind: 'image',
                assetId: ids.propAsset,
                imageMapping: {
                  sourceWidth: 10,
                  sourceHeight: 10,
                  crop: { x: 0, y: 0, width: 10, height: 10 },
                  exportScale: 1,
                },
              },
              baseTransform: IDENTITY,
              pivot: PIVOT,
              drawOrder: 0,
              visible: true,
            },
          ],
          tracks: [
            {
              target: {
                kind: 'character-part',
                layerId: ids.charLayer,
                partId: ids.partA,
              },
              property: 'transform.offsetX',
              keys: [
                { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                { timeMs: 1_000, value: 42, interpolationToNext: 'linear' },
              ],
            },
          ],
        },
      },
      {
        ...baseLayer(ids.animLayer, 'Graphic'),
        source: { kind: 'animation', animationId: ids.animation },
        animationPlayback: { mode: 'once', endBehavior: 'hold' },
        startTimeMs: 0,
        animationClip: {
          version: 2,
          targetBases: [
            {
              target: { kind: 'layer', layerId: ids.animLayer },
              animationId: ids.animation,
              baseTransform: {
                x: 100,
                y: 100,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
              },
              sourceCanvas: { width: 10, height: 10 },
              pivot: PIVOT,
            },
          ],
          tracks: [],
        },
      },
      {
        ...baseLayer(ids.nodeLayer, '节点角色'),
        source: { kind: 'character', characterId: ids.character },
        animationClip: {
          version: 3,
          targetBases: [
            {
              target: {
                kind: 'character-node',
                layerId: ids.nodeLayer,
                nodeId: `part:${ids.partB}`,
              },
              baseTransform: {
                x: 100,
                y: 100,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
              },
              pivot: PIVOT,
            },
            {
              target: {
                kind: 'character-node',
                layerId: ids.nodeLayer,
                nodeId: 'root',
              },
              baseTransform: {
                x: 100,
                y: 100,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
              },
              pivot: PIVOT,
            },
          ],
          tracks: [
            {
              target: {
                kind: 'character-node',
                layerId: ids.nodeLayer,
                nodeId: `part:${ids.partB}`,
              },
              property: 'transform.offsetY',
              keys: [
                { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                { timeMs: 500, value: 12, interpolationToNext: 'linear' },
              ],
            },
          ],
        },
      },
      {
        ...baseLayer(ids.propLayer, '手持道具'),
        source: { kind: 'asset', assetId: ids.propAsset },
        parentLayerId: ids.charLayer,
        parentAttachment: {
          target: { kind: 'character-part', partId: ids.partA },
          ownerLocalFallback: IDENTITY,
        },
        parentKeys: [
          {
            timeMs: 0,
            parentLayerId: ids.charLayer,
            parentAttachment: {
              target: { kind: 'character-part', partId: ids.partA },
              ownerLocalFallback: IDENTITY,
            },
            depthMode: 'inherit',
          },
          {
            timeMs: 1_000,
            parentLayerId: ids.nodeLayer,
            parentAttachment: {
              target: { kind: 'character-part', partId: ids.partB },
              ownerLocalFallback: IDENTITY,
            },
            depthMode: 'inherit',
          },
        ],
      },
    ],
    timelineEvents: [
      {
        id: '9a000000-0000-4000-8000-000000000001',
        type: 'mouth-pose',
        layerId: ids.charLayer,
        startMs: 0,
        endMs: 500,
        origin: 'manual',
        poseId: ids.pose,
      },
      {
        id: '9a000000-0000-4000-8000-000000000002',
        type: 'expression',
        layerId: ids.charLayer,
        startMs: 600,
        endMs: 600,
        expressionId: ids.expression,
      },
    ],
  });
}

function remap() {
  let counter = 0;
  const allocateId = () =>
    `aa000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
  return {
    allocateId,
    remap: {
      assetId: (sourceId: string) =>
        sourceId === ids.propAsset ? NEW.propAsset : sourceId,
      animationId: (sourceId: string) =>
        sourceId === ids.animation ? NEW.animation : sourceId,
      characterId: (sourceId: string) =>
        sourceId === ids.character ? NEW.character : sourceId,
      expressionId: (characterSourceId: string, expressionSourceId: string) =>
        characterSourceId === ids.character &&
        expressionSourceId === ids.expression
          ? NEW.expression
          : expressionSourceId,
      actionId: (_characterSourceId: string, actionSourceId: string) =>
        actionSourceId,
      partId: (characterSourceId: string, partSourceId: string) => {
        if (characterSourceId !== ids.character) return partSourceId;
        if (partSourceId === ids.partA) return NEW.partA;
        if (partSourceId === ids.partB) return NEW.partB;
        return partSourceId;
      },
      poseId: (characterSourceId: string, poseSourceId: string) =>
        characterSourceId === ids.character && poseSourceId === ids.pose
          ? NEW.pose
          : poseSourceId,
      subtitleStyleId: (sourceId: string) =>
        sourceId === ids.style ? NEW.style : sourceId,
    },
  };
}

describe('cross-project template definition remapping (#1484 P2-01/02/03)', () => {
  it('remaps clip v1/v2/v3 definition references, part attachments and mouth poses', () => {
    const { allocateId, remap: definitionRemap } = remap();
    const source = snapshot();
    const shot = ShotSchema.parse(
      buildShotFromTemplateSnapshot(source, {
        allocateId,
        name: '综合模板镜头',
        remap: definitionRemap,
      }),
    );

    const charLayer = shot.layers.find((layer) => layer.name === '角色')!;
    const clipV1 = charLayer.animationClip as Extract<
      NonNullable<typeof charLayer.animationClip>,
      { version: 1 }
    >;
    expect(clipV1.targetBases[0]!.target.partId).toBe(NEW.partA);
    expect(clipV1.targetBases[0]!.visualSource).toMatchObject({
      kind: 'image',
      assetId: NEW.propAsset,
    });
    expect(clipV1.tracks[0]!.target).toMatchObject({ kind: 'character-part', partId: NEW.partA });
    expect(clipV1.tracks[0]!.keys[1]!.value).toBe(42);

    const animLayer = shot.layers.find((layer) => layer.name === 'Graphic')!;
    const clipV2 = animLayer.animationClip as Extract<
      NonNullable<typeof animLayer.animationClip>,
      { version: 2 }
    >;
    expect(clipV2.targetBases[0]!.animationId).toBe(NEW.animation);
    expect(animLayer.source).toMatchObject({
      kind: 'animation',
      animationId: NEW.animation,
    });

    const nodeLayer = shot.layers.find((layer) => layer.name === '节点角色')!;
    const clipV3 = nodeLayer.animationClip as Extract<
      NonNullable<typeof nodeLayer.animationClip>,
      { version: 3 }
    >;
    const nodeIds = clipV3.targetBases.map((basis) => basis.target.nodeId);
    expect(nodeIds).toEqual([`part:${NEW.partB}`, 'root']);
    expect(clipV3.tracks[0]!.target.nodeId).toBe(`part:${NEW.partB}`);
    expect(clipV3.tracks[0]!.keys[1]!.value).toBe(12);

    const propLayer = shot.layers.find((layer) => layer.name === '手持道具')!;
    expect(propLayer.parentAttachment?.target).toEqual({
      kind: 'character-part',
      partId: NEW.partA,
    });
    expect(propLayer.parentLayerId).toBe(charLayer.id);
    expect(propLayer.parentKeys?.[0]?.parentAttachment?.target).toEqual({
      kind: 'character-part',
      partId: NEW.partA,
    });
    expect(propLayer.parentKeys?.[0]?.parentLayerId).toBe(charLayer.id);
    expect(propLayer.parentKeys?.[1]?.parentAttachment?.target).toEqual({
      kind: 'character-part',
      partId: NEW.partB,
    });
    expect(propLayer.parentKeys?.[1]?.parentLayerId).toBe(nodeLayer.id);


    const mouthPose = shot.timelineEvents.find(
      (event) => event.type === 'mouth-pose',
    );
    expect(mouthPose).toMatchObject({ poseId: NEW.pose, startMs: 0, endMs: 500 });
    const expressionEvent = shot.timelineEvents.find(
      (event) => event.type === 'expression',
    );
    expect(expressionEvent).toMatchObject({ expressionId: NEW.expression });
    expect(shot.defaultSubtitleStyleId).toBe(NEW.style);
    expect(shot.camera?.overrides?.[0]?.id).not.toBe(
      source.camera?.overrides?.[0]?.id,
    );
  });

  it('keeps definition-level clip references unchanged for in-project instantiation', () => {
    const { allocateId } = remap();
    const source = snapshot();
    const shot = ShotSchema.parse(
      buildShotFromTemplateSnapshot(source, {
        allocateId,
        name: '工程内模板镜头',
      }),
    );
    const charLayer = shot.layers.find((layer) => layer.name === '角色')!;
    const clipV1 = charLayer.animationClip as Extract<
      NonNullable<typeof charLayer.animationClip>,
      { version: 1 }
    >;
    expect(clipV1.targetBases[0]!.target.partId).toBe(ids.partA);
    expect(charLayer.source).toMatchObject({
      kind: 'character',
      characterId: ids.character,
    });
    const animLayer = shot.layers.find((layer) => layer.name === 'Graphic')!;
    expect(
      (animLayer.animationClip as Extract<
        NonNullable<typeof animLayer.animationClip>,
        { version: 2 }
      >).targetBases[0]!.animationId,
    ).toBe(ids.animation);
    expect(shot.defaultSubtitleStyleId).toBe(ids.style);
  });
});
