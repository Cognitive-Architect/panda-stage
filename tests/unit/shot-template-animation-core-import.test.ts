import { describe, expect, it } from 'vitest';
import {
  buildImportedProjectCandidate,
  collectProjectResourceClosure,
  createLayerAnimationClip,
  evaluateShotAtTime,
  evaluatedLayerWorldMatrix,
  LayerService,
  PROJECT_FPS,
  PROJECT_HEIGHT,
  PROJECT_SCHEMA_VERSION,
  PROJECT_WIDTH,
  ProjectSchema,
  ShotService,
  type Project,
} from '../../src/domain';
import type { ProjectResourceImportSelection } from '../../src/shared/project-resource-import-api';
import {
  addTestAnimation,
  characterPartAnimationFixture,
} from '../helpers/characterPartAnimationFixture';
import { FACE_GRAPHIC_ID } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

const SPRITE_IDS = {
  project: 'e1444000-0000-4000-8000-000000000001',
  style: 'e1444000-0000-4000-8000-000000000002',
} as const;
const NOW = '2026-11-29T06:00:00.000Z';

function sequentialIds(prefix: string): () => string {
  let counter = 0;
  return () =>
    `${prefix}-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
}

function targetProject(): Project {
  return ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: SPRITE_IDS.project,
    name: '动画核目标工程',
    width: PROJECT_WIDTH,
    height: PROJECT_HEIGHT,
    fps: PROJECT_FPS,
    assets: [],
    animations: [],
    characters: [],
    voiceProfiles: [],
    subtitleStyles: [
      {
        id: SPRITE_IDS.style,
        name: '目标字幕',
        fontFamily: 'Microsoft YaHei',
        fontSize: 44,
        textColor: '#ffffff',
        backgroundColor: '#00000080',
        position: 'bottom',
        align: 'center',
        maxWidth: 1600,
      },
    ],
    shots: [],
    createdAt: NOW,
    updatedAt: NOW,
  });
}

describe('cross-project template Animation Core mapping (#1484 P2-01)', () => {
  it('instantiates a Character Clip v1 + Graphic Clip v2 template through the formal Project schema', () => {
    const fixture = characterPartAnimationFixture();
    const withClip = addTestAnimation(
      fixture.project,
      fixture.layerId,
      fixture.imagePartId,
      'transform.offsetX',
      30,
    );
    const placed = new LayerService().createFromAnimation(
      withClip,
      IDS.shot,
      {
        animationId: FACE_GRAPHIC_ID,
        startTimeMs: 0,
        position: { x: 960, y: 540 },
      },
    );
    const layerClip = createLayerAnimationClip(
      placed.project,
      IDS.shot,
      placed.layer.id,
    );
    const source = ProjectSchema.parse({
      ...placed.project,
      shots: placed.project.shots.map((shot) =>
        shot.id !== IDS.shot
          ? shot
          : {
              ...shot,
              layers: shot.layers.map((layer) =>
                layer.id === placed.layer.id
                  ? { ...layer, shotMotion: layerClip }
                  : layer,
              ),
            },
      ),
    });

    // Static + dynamic part attachments must survive the cross-project mapping
    // and resolve through the formal parent-space evaluator without fallback.
    const secondCharacterLayer = new LayerService().createFromAdaptiveCharacter(
      source,
      IDS.shot,
      fixture.characterId,
      { x: 700, y: 620 },
    );
    const propId = 'e1444800-0000-4000-8000-0000000000a1';
    const fallback = { a: 1, b: 0, c: 0, d: 1, tx: 5, ty: 7 };
    const sourceWithProp = ProjectSchema.parse({
      ...secondCharacterLayer.project,
      shots: secondCharacterLayer.project.shots.map((shot) =>
        shot.id !== IDS.shot
          ? shot
          : {
              ...shot,
              layers: [
                ...shot.layers,
                {
                  id: propId,
                  name: '跨工程道具',
                  source: { kind: 'asset', assetId: IDS.assetBg },
                  anchor: 'center',
                  x: 0,
                  y: 0,
                  scaleX: 1,
                  scaleY: 1,
                  rotationDeg: 0,
                  opacity: 1,
                  visible: true,
                  zIndex: 9,
                  locked: false,
                  flipX: false,
                  parentLayerId: fixture.layerId,
                  parentAttachment: {
                    target: { kind: 'character-part', partId: fixture.imagePartId },
                    ownerLocalFallback: fallback,
                  },
                  parentSpaceOffset: { a: 1, b: 0.1, c: -0.1, d: 1, tx: 12, ty: -4 },
                  parentKeys: [
                    {
                      timeMs: 0,
                      parentLayerId: fixture.layerId,
                      parentAttachment: {
                        target: { kind: 'character-part', partId: fixture.imagePartId },
                        ownerLocalFallback: fallback,
                      },
                      parentSpaceOffset: { a: 1, b: 0.2, c: -0.2, d: 1, tx: 9, ty: 3 },
                      depthMode: 'inherit',
                    },
                    {
                      timeMs: 1_000,
                      parentLayerId: secondCharacterLayer.layer.id,
                      parentAttachment: {
                        target: { kind: 'character-part', partId: fixture.imagePartId },
                        ownerLocalFallback: fallback,
                      },
                      parentSpaceOffset: { a: 1, b: 0, c: 0, d: 1, tx: -6, ty: 5 },
                      depthMode: 'inherit',
                    },
                  ],
                },
              ],
            },
      ),
    });
    const service = new ShotService({
      createId: sequentialIds('e1444100'),
      now: () => new Date(NOW),
    });
    const withTemplate = service.saveShotTemplate(sourceWithProp, IDS.shot, {
      name: '动画核模板',
    });
    const templateId = withTemplate.shotTemplates![0]!.id;
    const selections: ProjectResourceImportSelection[] = [
      { kind: 'shot-template', id: templateId },
    ];
    const closure = collectProjectResourceClosure(withTemplate, selections);
    expect(closure.issues).toEqual([]);

    const plannedAssets = closure.assets.map((asset, index) => ({
      sourceAsset: asset,
      targetId: `e1444200-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      reused: false,
      targetRelativePath: `assets/${asset.name}`,
      ...(asset.sha256 ? { sha256: asset.sha256 } : {}),
    }));
    const candidate = buildImportedProjectCandidate({
      targetProject: targetProject(),
      sourceProject: withTemplate,
      closure,
      plannedAssets,
      createId: sequentialIds('e1444300'),
      updatedAtIso: NOW,
      selections,
    });

    // The original failure mode: clip v2 basis kept the source Graphic id and
    // the formal Project schema rejected the candidate.
    const validated = ProjectSchema.parse(candidate.project);
    const shot = validated.shots[0]!;
    const animationLayer = shot.layers.find(
      (layer) => layer.source.kind === 'animation',
    )!;
    const animationSource = animationLayer.source;
    if (animationSource.kind !== 'animation') {
      throw new Error('Expected an animation layer.');
    }
    expect(animationSource.animationId).toBe(
      candidate.animationIdMap.get(FACE_GRAPHIC_ID),
    );
    expect(animationLayer.shotMotion?.graphicBasis).toBeDefined();
    const layerClipBasis = animationLayer.shotMotion!;
    expect(layerClipBasis.graphicBasis!.animationId).toBe(
      animationSource.animationId,
    );

    const characterLayer = shot.layers.find(
      (layer) =>
        layer.source.kind === 'character' &&
        layer.shotMotion?.adaptiveBasis,
    )!;
    const characterSource = characterLayer.source;
    if (characterSource.kind !== 'character') {
      throw new Error('Expected a character layer.');
    }
    const importedCharacter = validated.characters.find(
      (character) => character.id === characterSource.characterId,
    )!;
    expect(importedCharacter.mode).toBe('adaptive-parts');
    const partIds = new Set(
      importedCharacter.mode === 'adaptive-parts'
        ? importedCharacter.parts.map((part) => part.partId)
        : [],
    );
    const characterClip = characterLayer.shotMotion!;
    for (const basis of characterClip.adaptiveBasis!.parts) {
      expect(partIds.has(basis.target.partId)).toBe(true);
    }
    for (const track of characterClip.tracks) {
      expect(track.target.kind === 'character-part' && partIds.has(track.target.partId)).toBe(true);
      expect(track.keys[1]?.value).toBe(30);
    }
    const candidatePropId = shot.layers.find(
      (layer) => layer.name === '跨工程道具',
    )!.id;
    for (const timeMs of [0, 1_000]) {
      const evaluated = evaluateShotAtTime(shot, timeMs, validated);
      const evaluatedProp = evaluated.layers.find(
        (layer) => layer.id === candidatePropId,
      )!;
      expect(evaluatedProp.parentAttachmentFallback).toBeUndefined();
      const world = evaluatedLayerWorldMatrix(evaluatedProp);
      for (const key of ['a', 'b', 'c', 'd', 'tx', 'ty'] as const) {
        expect(Number.isFinite(world[key])).toBe(true);
      }
    }
    expect(candidate.createdShotIds).toEqual([shot.id]);
  });
});

it('keeps calibrated part pivots as staging, without copying any animated channels', () => {
  const { project, layerId, imagePartId } = characterPartAnimationFixture();
  const source = addTestAnimation(project, layerId, imagePartId, 'transform.rotationDeg', 9);
  const basis = source.shots[0]!.layers.find(l => l.id === layerId)!.shotMotion!.adaptiveBasis!;
  const part = basis.parts.find(b => b.target.partId === imagePartId)!;
  part.pivot = { space: 'target-local', x: 23, y: 119 };
  const service = new ShotService();
  const staging = service.saveStagingTemplate(source, IDS.shot, '站位', { timeMs: 0, layerIds: [layerId] });
  const next = service.createShotFromTemplate(staging.project, staging.project.shotTemplates![0]!.id);
  const actor = next.shots.at(-1)!.layers[0]!;
  expect(actor.id).not.toBe(layerId);
  expect(actor.shotMotion?.tracks).toEqual([]);
  expect(actor.shotMotion?.adaptiveBasis?.parts.find(b => b.target.partId === imagePartId))
    .toMatchObject({ target: { layerId: actor.id }, pivot: part.pivot });
});
