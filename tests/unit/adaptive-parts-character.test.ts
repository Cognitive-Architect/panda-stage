import { describe, expect, it } from 'vitest';
import {
  AdaptivePartsCharacterSchema,
  CharacterService,
  CharacterServiceError,
  LayerService,
  LayerServiceError,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  ProjectV14Schema,
  ShotService,
  buildEditorStageRenderModel,
  createCharacterPartAnimationClip,
  evaluateShotAtTime,
  migrateProject,
  scanAdaptivePartReferences,
  scanAssetReferences,
  visualPartRenderTransform,
  type Project,
} from '../../src/domain';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { findVisibleImageBounds } from '../../src/renderer/features/characters/characterAssemblyPreview';
import { getVisibleBoundsThumbnailTransform } from '../../src/renderer/features/characters/VisibleBoundsThumbnail';
import {
  adaptivePartsFixture,
  adaptivePartsSourceRootTransform,
} from '../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from './domain/testProject';

function createAdaptivePartsProject(): {
  service: CharacterService;
  project: Project;
  characterId: string;
} {
  const service = new CharacterService();
  const project = service.createAdaptiveParts(buildProject(), {
    name: 'Synthetic Static Parts',
    sourceRootTransform: adaptivePartsSourceRootTransform(),
    parts: adaptivePartsFixture(IDS.assetChar),
  });
  const character = project.characters.find(
    (candidate) => candidate.name === 'Synthetic Static Parts',
  );
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('Expected the Adaptive Parts test Character.');
  }
  return { service, project, characterId: character.id };
}

function expectDefinitionError(action: () => unknown): CharacterServiceError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(CharacterServiceError);
    expect((error as CharacterServiceError).code).toBe(
      'INVALID_ADAPTIVE_PARTS_DEFINITION',
    );
    return error as CharacterServiceError;
  }
  throw new Error('Expected an invalid Adaptive Parts definition error.');
}

describe('Adaptive Parts Character C1 model', () => {
  it('keeps five source instances in bottom-to-top order and accepts a separate composite Part', () => {
    const { service, project, characterId } = createAdaptivePartsProject();
    const character = project.characters.find(
      (candidate) => candidate.id === characterId,
    );

    expect(character).toMatchObject({ mode: 'adaptive-parts' });
    if (!character || character.mode !== 'adaptive-parts') return;
    expect(character.parts).toHaveLength(6);
    expect(character.parts.map((part) => part.displayName)).toEqual([
      'com6',
      'com2',
      'com5',
      'com4',
      'com3',
      'Body + arm composite',
    ]);
    expect(character.parts.map((part) => part.drawOrder)).toEqual([
      0, 1, 2, 3, 4, 5,
    ]);
    expect(character.sourceRootTransform).toEqual(
      adaptivePartsSourceRootTransform(),
    );
    expect(character.parts.slice(0, 5).map((part) => part.restTransform)).toEqual([
      { a: 1, b: 0, c: 0, d: 1, tx: 191.1, ty: 424.75 },
      { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 396.3 },
      { a: 1, b: 0, c: 0, d: 1, tx: 167.05, ty: 665.2 },
      { a: 1, b: 0, c: 0, d: 1, tx: 151.7, ty: 191.1 },
      { a: 1, b: 0, c: 0, d: 1, tx: 230.2, ty: 669.7 },
    ]);
    expect(character.parts.slice(0, 5).map((part) => part.source)).toEqual([
      {
        kind: 'source-instance',
        sourceId: 'com1.instances[4]:com6',
        sourcePoseFrame: 0,
        effectiveFrame: 0,
      },
      {
        kind: 'source-instance',
        sourceId: 'com1.instances[3]:com2',
        sourcePoseFrame: 0,
        effectiveFrame: 0,
      },
      {
        kind: 'source-instance',
        sourceId: 'com1.instances[2]:com5',
        sourcePoseFrame: 0,
        effectiveFrame: 0,
      },
      {
        kind: 'source-instance',
        sourceId: 'com1.instances[1]:com4',
        sourcePoseFrame: 0,
        effectiveFrame: 0,
      },
      {
        kind: 'source-instance',
        sourceId: 'com1.instances[0]:com3',
        sourcePoseFrame: 0,
        effectiveFrame: 0,
      },
    ]);
    expect(character.parts[5]!.source).toEqual({
      kind: 'manual',
      sourceId: 'manual:fixture:body-arm-composite',
    });
    expect(new Set(character.parts.map((part) => part.partId)).size).toBe(6);
    expect(new Set(character.parts.map((part) => part.source.sourceId)).size).toBe(6);
    expect(new Set(character.parts.map((part) => part.assetId))).toEqual(
      new Set([IDS.assetChar]),
    );
    expect(
      scanAssetReferences(project, IDS.assetChar).filter(
        (reference) => reference.kind === 'character-part',
      ),
    ).toHaveLength(6);

    const definition = service.getAdaptivePartsDefinition(project, characterId);
    definition.parts[0]!.restTransform.tx = -999;
    expect(character.parts[0]!.restTransform.tx).toBe(191.1);
    const freshDefinition = service.getAdaptivePartsDefinition(project, characterId);
    expect(service.applyAdaptivePartsDefinition(project, characterId, freshDefinition)).toBe(
      project,
    );

    const updated = service.updateAdaptivePart(
      project,
      characterId,
      character.parts[5]!.partId,
      { visible: false },
    );
    const updatedCharacter = updated.characters.find(
      (candidate) => candidate.id === characterId,
    );
    expect(updatedCharacter?.mode).toBe('adaptive-parts');
    if (updatedCharacter?.mode === 'adaptive-parts') {
      expect(updatedCharacter.parts[5]).toMatchObject({
        partId: character.parts[5]!.partId,
        visible: false,
      });
    }

    const updatedDefinition = service.getAdaptivePartsDefinition(
      updated,
      characterId,
    );
    updatedDefinition.sourceRootTransform.tx = 791;
    const movedSourceRoot = service.updateAdaptivePartsDefinition(
      updated,
      characterId,
      updatedDefinition,
    );
    const movedCharacter = movedSourceRoot.characters.find(
      (candidate) => candidate.id === characterId,
    );
    expect(movedCharacter?.mode).toBe('adaptive-parts');
    if (movedCharacter?.mode === 'adaptive-parts') {
      expect(movedCharacter.sourceRootTransform.tx).toBe(791);
      expect(movedCharacter.parts[0]!.restTransform.tx).toBe(191.1);
    }
  });

  it('rejects duplicate identity/source instances, invalid order, transforms, crops, and asset mappings', () => {
    const { service, project, characterId } = createAdaptivePartsProject();
    const validDefinition = service.getAdaptivePartsDefinition(project, characterId);
    const valid = validDefinition.parts;
    const definitionFor = (parts: typeof valid) => ({
      sourceRootTransform: validDefinition.sourceRootTransform,
      parts,
    });

    const duplicatePartId = structuredClone(valid);
    duplicatePartId[1]!.partId = duplicatePartId[0]!.partId;
    expectDefinitionError(() =>
      service.applyAdaptivePartsDefinition(
        project,
        characterId,
        definitionFor(duplicatePartId),
      ),
    );

    const duplicateSource = structuredClone(valid);
    duplicateSource[1]!.source.sourceId = duplicateSource[0]!.source.sourceId;
    expectDefinitionError(() =>
      service.applyAdaptivePartsDefinition(
        project,
        characterId,
        definitionFor(duplicateSource),
      ),
    );

    const duplicateDrawOrder = structuredClone(valid);
    duplicateDrawOrder[1]!.drawOrder = 0;
    expectDefinitionError(() =>
      service.applyAdaptivePartsDefinition(
        project,
        characterId,
        definitionFor(duplicateDrawOrder),
      ),
    );

    const singularTransform = structuredClone(valid);
    singularTransform[0]!.restTransform = {
      a: 0,
      b: 0,
      c: 0,
      d: 1,
      tx: 0,
      ty: 0,
    };
    expectDefinitionError(() =>
      service.applyAdaptivePartsDefinition(
        project,
        characterId,
        definitionFor(singularTransform),
      ),
    );

    const outOfBoundsCrop = structuredClone(valid);
    outOfBoundsCrop[0]!.imageMapping!.crop.width = 641;
    expectDefinitionError(() =>
      service.applyAdaptivePartsDefinition(
        project,
        characterId,
        definitionFor(outOfBoundsCrop),
      ),
    );

    const wrongAssetSize = structuredClone(valid);
    wrongAssetSize[0]!.assetId = IDS.assetBg;
    expectDefinitionError(() =>
      service.applyAdaptivePartsDefinition(
        project,
        characterId,
        definitionFor(wrongAssetSize),
      ),
    );

    const missingAsset = structuredClone(valid);
    missingAsset[0]!.assetId = '79000000-0000-4000-8000-000000000001';
    expect(() =>
      service.applyAdaptivePartsDefinition(
        project,
        characterId,
        definitionFor(missingAsset),
      ),
    ).toThrowError(expect.objectContaining({ code: 'IMAGE_ASSET_REQUIRED' }));

    const unsafeSourcePath = structuredClone(valid);
    unsafeSourcePath[0]!.source.sourceId = '../private/source';
    expectDefinitionError(() =>
      service.applyAdaptivePartsDefinition(
        project,
        characterId,
        definitionFor(unsafeSourcePath),
      ),
    );
  });

  it('keeps v14 strict and migrates its legacy Character shape to v15 unchanged', () => {
    const base = buildProject();
    const version14 = ProjectV14Schema.parse({
      ...base,
      schemaVersion: 14,
    });

    const migrated = migrateProject(version14);
    expect(migrated.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(migrated.characters).toEqual(version14.characters);
    expect(() => migrateProject({ ...version14, unknownFutureField: true })).toThrow();

    const adaptive = createAdaptivePartsProject().project.characters.at(-1)!;
    expect(adaptive.mode).toBe('adaptive-parts');
    expect(
      AdaptivePartsCharacterSchema.safeParse(adaptive).success,
    ).toBe(true);
    expect(
      ProjectV14Schema.safeParse({
        ...version14,
        characters: [adaptive],
      }).success,
    ).toBe(false);
  });

  it('renders Adaptive Parts through the formal Stage model without weakening identity checks', () => {
    const { project, characterId } = createAdaptivePartsProject();
    const characterLayer = project.shots[0]!.layers.find(
      (layer) => layer.source.kind === 'character',
    )!;
    const character = project.characters.find(
      (candidate) => candidate.id === characterId,
    )!;
    if (character.mode !== 'adaptive-parts') {
      throw new Error('Expected the Adaptive Parts test Character.');
    }

    const layerService = new LayerService();
    try {
      layerService.createFromAsset(project, IDS.shot, {
        version: 2,
        assetId: IDS.assetChar,
        type: 'character-expression',
        characterId,
        expressionId: IDS.expressionNormal,
        position: { x: 500, y: 600 },
      });
      throw new Error('Expected C1 to reject a Stage Character layer.');
    } catch (error) {
      expect(error).toBeInstanceOf(LayerServiceError);
      expect((error as LayerServiceError).code).toBe('CHARACTER_IDENTITY_MISMATCH');
    }

    const placed = layerService.createFromAdaptiveCharacter(
      project,
      IDS.shot,
      characterId,
      { x: 960, y: 540 },
    );
    expect(placed.layer.source).toEqual({ kind: 'character', characterId });
    expect(placed.layer).toMatchObject({ x: 960, y: 540, scaleX: 1, scaleY: 1 });
    const shot = placed.project.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 0, placed.project);
    const rendered = buildEditorStageRenderModel(placed.project, shot, evaluated);
    const layer = rendered.layers.find(
      (candidate) => candidate.layer.id === placed.layer.id,
    )!;
    expect(layer.evaluated).toMatchObject({ assetId: '', visible: true });
    expect(layer.visual.kind).toBe('adaptive-parts-character');
    expect(layer.visual.parts).toHaveLength(6);
    expect(layer.visual.parts.map((part) => part.partId)).toEqual(
      character.parts.map((part) => `${placed.layer.id}:${part.partId}`),
    );
    expect(new Set(layer.visual.parts.map((part) => part.assetId))).toEqual(
      new Set([IDS.assetChar]),
    );
    expect(layer.render.visible).toBe(true);
    expect(layer.asset.id).toBe(IDS.assetChar);

    const previewAndExport = buildStageRenderModel(
      placed.project,
      evaluated,
      Object.fromEntries(
        placed.project.assets
          .filter((asset) => asset.kind === 'image')
          .map((asset) => [asset.id, `synthetic://${asset.id}`]),
      ),
    );
    const sharedLayer = previewAndExport.layers.find(
      (candidate) => candidate.id === placed.layer.id,
    )!;
    expect(sharedLayer.parts.map(({ id, drawOrder }) => ({ id, drawOrder }))).toEqual(
      layer.visual.parts.map(({ partId, drawOrder }) => ({
        id: partId,
        drawOrder,
      })),
    );
    const partAssetUrl = `synthetic://${character.parts[0]!.assetId}`;
    expect(sharedLayer.parts.map(({ sourceUrl }) => sourceUrl)).toEqual(
      character.parts.map(() => partAssetUrl),
    );
    expect(sharedLayer.parts.map(({ render }) => ({
      x: render.x,
      y: render.y,
      scaleX: render.scaleX,
      scaleY: render.scaleY,
      rotationDeg: render.rotationDeg,
      skewX: render.skewX,
      visible: render.visible,
    }))).toEqual(
      layer.visual.parts.map((part) => {
        const transform = visualPartRenderTransform(part);
        return {
          x: transform.x,
          y: transform.y,
          scaleX: transform.scaleX,
          scaleY: transform.scaleY,
          rotationDeg: transform.rotation,
          skewX: transform.skewX,
          visible: part.visible !== false,
        };
      }),
    );

    const unsupportedProject = {
      ...project,
      shots: project.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) =>
          layer.id === characterLayer.id
            ? {
                ...layer,
                source: {
                  kind: 'character' as const,
                  characterId,
                  expressionId: IDS.expressionNormal,
                },
              }
            : layer,
        ),
      })),
    } as Project;
    expect(() => ProjectSchema.parse(unsupportedProject)).toThrow(
      /must not reference an Expression/u,
    );

  });
});

describe('visible bounds thumbnails', () => {
  it('measures alpha bounds from the visible pixels only', () => {
    const pixels = new Uint8Array(4 * 2 * 4);
    pixels[(0 * 4 + 1) * 4 + 3] = 255;
    pixels[(1 * 4 + 2) * 4 + 3] = 255;

    expect(findVisibleImageBounds(pixels, 4, 2)).toEqual({
      x: 0.25,
      y: 0,
      width: 0.5,
      height: 1,
    });
    expect(findVisibleImageBounds(new Uint8Array(4 * 2 * 4), 4, 2)).toBeNull();
  });

  it('uniformly scales and centers visible content without stretching it', () => {
    const transform = getVisibleBoundsThumbnailTransform(
      { x: 0.4, y: 0.1, width: 0.1, height: 0.3 },
      1920,
      1080,
      48,
      48,
    );

    expect(transform).not.toBeNull();
    expect(transform!.scale).toBeGreaterThan(1);
    expect(transform!.translateX).toBeGreaterThan(0);
    expect(transform!.translateY).toBeGreaterThan(0);
  });

  it('falls back when bounds or image/container dimensions are invalid', () => {
    expect(getVisibleBoundsThumbnailTransform(
      { x: 0, y: 0, width: 1, height: 1 },
      0,
      1080,
      48,
      48,
    )).toBeNull();
  });
});

describe('Adaptive Parts templates resource protection (#1484 P2-05)', () => {
  it('scans and cleans template clip targets and part attachments when a part is removed', () => {
    const { service, project, characterId } = createAdaptivePartsProject();
    const character = project.characters.find(
      (candidate) => candidate.id === characterId,
    );
    if (!character || character.mode !== 'adaptive-parts') {
      throw new Error('Expected the Adaptive Parts test Character.');
    }
    const partId = character.parts[0]!.partId;
    const placed = new LayerService().createFromAdaptiveCharacter(
      project,
      IDS.shot,
      characterId,
      { x: 960, y: 540 },
    );
    const clip = createCharacterPartAnimationClip(
      placed.project,
      IDS.shot,
      placed.layer.id,
    );
    const authoringOnly = ProjectSchema.parse({
      ...placed.project,
      shots: placed.project.shots.map((shot) =>
        shot.id !== IDS.shot
          ? shot
          : {
              ...shot,
              layers: shot.layers.map((layer) =>
                layer.id !== placed.layer.id
                  ? layer
                  : {
                      ...layer,
                      animationClip: {
                        ...clip,
                        tracks: [
                          {
                            target: {
                              kind: 'character-part',
                              layerId: placed.layer.id,
                              partId,
                            },
                            property: 'transform.offsetX',
                            keys: [
                              {
                                timeMs: 0,
                                value: 0,
                                interpolationToNext: 'linear',
                              },
                              {
                                timeMs: 1_000,
                                value: 20,
                                interpolationToNext: 'linear',
                              },
                            ],
                          },
                        ],
                      },
                    },
              ),
            },
      ),
    });
    const propLayerId = '1c000000-0000-4000-8000-000000000001';
    const withAttachment = ProjectSchema.parse({
      ...authoringOnly,
      shots: authoringOnly.shots.map((shot) =>
        shot.id !== IDS.shot
          ? shot
          : {
              ...shot,
              layers: [
                ...shot.layers,
                {
                  id: propLayerId,
                  name: '手持道具',
                  source: { kind: 'asset', assetId: IDS.assetBg },
                  anchor: 'center',
                  x: 900,
                  y: 600,
                  scaleX: 1,
                  scaleY: 1,
                  rotationDeg: 0,
                  opacity: 1,
                  visible: true,
                  zIndex: 5,
                  locked: false,
                  flipX: false,
                  parentLayerId: placed.layer.id,
                  parentAttachment: {
                    target: { kind: 'character-part', partId },
                    ownerLocalFallback: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
                  },
                  parentKeys: [
                    {
                      timeMs: 0,
                      parentLayerId: placed.layer.id,
                      parentAttachment: {
                        target: { kind: 'character-part', partId },
                        ownerLocalFallback: {
                          a: 1,
                          b: 0,
                          c: 0,
                          d: 1,
                          tx: 0,
                          ty: 0,
                        },
                      },
                      depthMode: 'inherit',
                    },
                  ],
                },
              ],
            },
      ),
    });
    const withTemplate = new ShotService({
      createId: (() => {
        let counter = 0;
        return () =>
          `1d000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
      })(),
      now: () => new Date('2026-11-29T05:00:00.000Z'),
    }).saveShotTemplate(withAttachment, IDS.shot, { name: '部件模板' });
    const templateId = withTemplate.shotTemplates![0]!.id;

    expect(scanAdaptivePartReferences(withTemplate, characterId, partId)).toMatchObject({
      templateCount: 1,
      templateLayerCount: 2,
      templateAnimatedLayerCount: 1,
      templateKeyframeCount: 2,
      templateAttachmentCount: 2,
    });

    const definition = service.getAdaptivePartsDefinition(withTemplate, characterId);
    const nextDefinition = {
      sourceRootTransform: definition.sourceRootTransform,
      parts: definition.parts
        .filter((part) => part.partId !== partId)
        .sort((left, right) => left.drawOrder - right.drawOrder)
        .map((part, drawOrder) => ({ ...part, drawOrder })),
    };
    const updated = service.applyAdaptivePartsDefinition(
      withTemplate,
      characterId,
      nextDefinition,
    );

    const template = updated.shotTemplates![0]!;
    const characterLayer = template.snapshot.layers.find(
      (layer) => layer.name === placed.layer.name,
    );
    if (!characterLayer || characterLayer.animationClip?.version !== 1) {
      throw new Error('Expected the template Character clip.');
    }
    expect(
      characterLayer.animationClip.targetBases.some(
        (basis) => basis.target.partId === partId,
      ),
    ).toBe(false);
    expect(
      characterLayer.animationClip.tracks.some(
        (track) => track.target.kind === 'character-part' && track.target.partId === partId,
      ),
    ).toBe(false);
    const propLayer = template.snapshot.layers.find(
      (layer) => layer.name === '手持道具',
    )!;
    expect(propLayer.parentAttachment).toBeUndefined();
    expect(propLayer.parentKeys?.[0]?.parentAttachment).toBeUndefined();

    const instantiated = new ShotService().createShotFromTemplate(
      updated,
      templateId,
      { name: '部件模板实例' },
    );
    expect(instantiated.shots.at(-1)!.layers.length).toBeGreaterThan(0);
    expect(updated.shotTemplates![0]!.snapshot.layers.length).toBe(
      template.snapshot.layers.length,
    );
  });
});
