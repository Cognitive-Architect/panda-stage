import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  buildImportedProjectCandidate,
  collectProjectResourceClosure,
  createCharacterPartAnimationClip,
  LayerService,
  PROJECT_FPS,
  PROJECT_HEIGHT,
  PROJECT_SCHEMA_VERSION,
  PROJECT_WIDTH,
  ProjectSchema,
  scanAssetReferences,
  ShotService,
  type Project,
} from '../../src/domain';
import type { ProjectResourceImportSelection } from '../../src/shared/project-resource-import-api';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { FACE_GRAPHIC_ID } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

const TARGET = {
  project: 'f1444000-0000-4000-8000-000000000001',
  style: 'f1444000-0000-4000-8000-000000000002',
} as const;
const FROZEN_ASSET_ID = 'f1444000-0000-4000-8000-000000000003';
const NOW = '2026-11-29T07:00:00.000Z';
const IMAGE_MAPPING = {
  sourceWidth: 640,
  sourceHeight: 640,
  crop: { x: 0, y: 0, width: 640, height: 640 },
  exportScale: 1,
};

function sequentialIds(prefix: string): () => string {
  let counter = 0;
  return () =>
    `${prefix}-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
}

function targetProject(): Project {
  return ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: TARGET.project,
    name: '冻结视觉目标工程',
    width: PROJECT_WIDTH,
    height: PROJECT_HEIGHT,
    fps: PROJECT_FPS,
    assets: [],
    animations: [],
    characters: [],
    voiceProfiles: [],
    subtitleStyles: [
      {
        id: TARGET.style,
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

function replacePartVisualSource(
  project: Project,
  characterId: string,
  partIds: readonly string[],
  assetId: string,
): Project {
  const service = new CharacterService();
  const definition = service.getAdaptivePartsDefinition(project, characterId);
  return service.applyAdaptivePartsDefinition(project, characterId, {
    sourceRootTransform: definition.sourceRootTransform,
    parts: definition.parts.map((part) =>
      partIds.includes(part.partId)
        ? {
            ...part,
            assetId,
            imageMapping: IMAGE_MAPPING,
            visualSource: {
              kind: 'image' as const,
              assetId,
              imageMapping: IMAGE_MAPPING,
            },
          }
        : part,
    ),
  });
}

describe('frozen Clip visual dependency collection (#1486 P2-01)', () => {
  it('imports assets and Graphic definitions that only a frozen Clip basis still references', () => {
    const fixture = characterPartAnimationFixture();
    const withFrozenAsset = ProjectSchema.parse({
      ...fixture.project,
      assets: [
        ...fixture.project.assets,
        {
          id: FROZEN_ASSET_ID,
          kind: 'image',
          name: '冻结视觉素材',
          relativePath: 'assets/frozen.png',
          mimeType: 'image/png',
          sha256: '4'.repeat(64),
          width: 640,
          height: 640,
          usage: 'prop',
          keywords: [],
        },
      ],
    });
    // The image part and the Graphic part start from distinct visual sources.
    const withFrozenPart = replacePartVisualSource(
      withFrozenAsset,
      fixture.characterId,
      [fixture.imagePartId],
      FROZEN_ASSET_ID,
    );
    const placed = new LayerService().createFromAdaptiveCharacter(
      withFrozenPart,
      IDS.shot,
      fixture.characterId,
      { x: 960, y: 540 },
    );
    const clip = createCharacterPartAnimationClip(
      placed.project,
      IDS.shot,
      placed.layer.id,
    );
    const withClip = ProjectSchema.parse({
      ...placed.project,
      shots: placed.project.shots.map((shot) =>
        shot.id !== IDS.shot
          ? shot
          : {
              ...shot,
              layers: shot.layers.map((layer) =>
                layer.id === placed.layer.id
                  ? { ...layer, shotMotion: clip }
                  : layer,
              ),
            },
      ),
    });
    // Now both parts point at a different visual source while keeping part ids;
    // the Clip keeps the frozen sources.
    const changed = replacePartVisualSource(
      withClip,
      fixture.characterId,
      [fixture.imagePartId, fixture.graphicPartId],
      IDS.assetChar2,
    );
    const layer = changed.shots[0]!.layers.find(
      (candidate) => candidate.id === placed.layer.id,
    )!;
    expect(layer.shotMotion?.adaptiveBasis).toBeDefined();

    const withTemplate = new ShotService({
      createId: sequentialIds('f1444300'),
      now: () => new Date(NOW),
    }).saveShotTemplate(changed, IDS.shot, { name: '冻结视觉模板' });
    const template = withTemplate.shotTemplates![0]!;
    const templateLayer = template.snapshot.layers.find(
      (candidate) => candidate.shotMotion?.adaptiveBasis,
    )!;
    const bases = templateLayer.shotMotion!;
    const frozenImageAssetId = bases.adaptiveBasis!.parts.flatMap((basis) =>
      basis.visualSource.kind === 'image' ? [basis.visualSource.assetId] : [],
    )[0];
    const frozenGraphicId = bases.adaptiveBasis!.parts.flatMap((basis) =>
      basis.visualSource.kind === 'fla-graphic'
        ? [basis.visualSource.animationId]
        : [],
    )[0];
    expect(frozenImageAssetId).toBe(FROZEN_ASSET_ID);
    expect(frozenGraphicId).toBe(FACE_GRAPHIC_ID);

    const shotReferences = scanAssetReferences(changed, FROZEN_ASSET_ID);
    const layerIndex = changed.shots[0]!.layers.indexOf(layer);
    expect(shotReferences.filter(({ kind }) => kind === 'shot-clip-visual')).toEqual([
      expect.objectContaining({
        path: `shots[0].layers[${layerIndex}].shotMotion.adaptiveBasis.parts[0].visualSource.assetId`,
      }),
    ]);
    const templateReferences = scanAssetReferences(withTemplate, FROZEN_ASSET_ID);
    expect(
      templateReferences.some(
        (reference) => reference.kind === 'shot-template-clip-visual',
      ),
    ).toBe(true);
    const withoutReferences = ProjectSchema.parse({
      ...withTemplate,
      shots: [],
      shotTemplates: [],
    });
    expect(scanAssetReferences(withoutReferences, FROZEN_ASSET_ID)).toEqual([]);

    const selections: ProjectResourceImportSelection[] = [
      { kind: 'shot-template', id: template.id },
    ];
    const closure = collectProjectResourceClosure(withTemplate, selections);
    expect(closure.issues).toEqual([]);
    expect(closure.assetIds).toContain(FROZEN_ASSET_ID);
    expect(closure.animationIds).toContain(FACE_GRAPHIC_ID);

    const candidate = buildImportedProjectCandidate({
      targetProject: targetProject(),
      sourceProject: withTemplate,
      closure,
      plannedAssets: closure.assets.map((asset, index) => ({
        sourceAsset: asset,
        targetId: `f1444400-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        reused: false,
        targetRelativePath: `assets/${asset.name}`,
        ...(asset.sha256 ? { sha256: asset.sha256 } : {}),
      })),
      createId: sequentialIds('f1444500'),
      updatedAtIso: NOW,
      selections,
    });
    const validated = ProjectSchema.parse(candidate.project);
    const shot = validated.shots[0]!;
    const characterLayer = shot.layers.find(
      (candidateLayer) =>
        candidateLayer.shotMotion?.adaptiveBasis &&
        candidateLayer.source.kind === 'character',
    )!;
    const candidateClip = characterLayer.shotMotion!;
    const imageBasis = candidateClip.adaptiveBasis!.parts.find(
      (basis) => basis.visualSource.kind === 'image',
    )!;
    const graphicBasis = candidateClip.adaptiveBasis!.parts.find(
      (basis) => basis.visualSource.kind === 'fla-graphic',
    )!;
    expect(imageBasis.visualSource).toMatchObject({
      kind: 'image',
      assetId: candidate.assetIdMap.get(FROZEN_ASSET_ID),
    });
    expect(graphicBasis.visualSource).toMatchObject({
      kind: 'fla-graphic',
      animationId: candidate.animationIdMap.get(FACE_GRAPHIC_ID),
    });
    expect(
      validated.animations.some(
        (animation) => animation.id === candidate.animationIdMap.get(FACE_GRAPHIC_ID),
      ),
    ).toBe(true);
  });
});
