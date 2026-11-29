import { describe, expect, it } from 'vitest';
import {
  buildImportedProjectCandidate,
  collectProjectResourceClosure,
  createLayerAnimationClip,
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
                  ? { ...layer, animationClip: layerClip }
                  : layer,
              ),
            },
      ),
    });
    const service = new ShotService({
      createId: sequentialIds('e1444100'),
      now: () => new Date(NOW),
    });
    const withTemplate = service.saveShotTemplate(source, IDS.shot, {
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
    expect(animationLayer.animationClip?.version).toBe(2);
    const layerClipBasis = animationLayer.animationClip as Extract<
      NonNullable<typeof animationLayer.animationClip>,
      { version: 2 }
    >;
    expect(layerClipBasis.targetBases[0]!.animationId).toBe(
      animationSource.animationId,
    );

    const characterLayer = shot.layers.find(
      (layer) =>
        layer.source.kind === 'character' &&
        layer.animationClip?.version === 1,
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
    const characterClip = characterLayer.animationClip as Extract<
      NonNullable<typeof characterLayer.animationClip>,
      { version: 1 }
    >;
    for (const basis of characterClip.targetBases) {
      expect(partIds.has(basis.target.partId)).toBe(true);
    }
    for (const track of characterClip.tracks) {
      expect(partIds.has(track.target.partId)).toBe(true);
      expect(track.keys[1]?.value).toBe(30);
    }
    expect(candidate.createdShotIds).toEqual([shot.id]);
  });
});
