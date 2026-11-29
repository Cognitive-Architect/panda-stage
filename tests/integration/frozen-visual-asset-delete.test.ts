import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  createCharacterPartAnimationClip,
  ShotService,
  type Project,
} from '../../src/domain';
import { AssetDeleteService } from '../../src/main/services/AssetDeleteService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { IDS } from '../unit/domain/testProject';

const FROZEN_ASSET_ID = 'ff149600-0000-4000-8000-000000000001';
const NOW = '2026-11-29T09:00:00.000Z';
const IMAGE_MAPPING = {
  sourceWidth: 640,
  sourceHeight: 640,
  crop: { x: 0, y: 0, width: 640, height: 640 },
  exportScale: 1,
};
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
});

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

async function exists(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function buildFrozenTemplateProject(
  frozenSha: string,
  projectId: string,
): Promise<Project> {
  const fixture = characterPartAnimationFixture();
  const withFrozenAsset = ProjectSchema.parse({
    ...fixture.project,
    id: projectId,
    assets: [
      ...fixture.project.assets,
      {
        id: FROZEN_ASSET_ID,
        kind: 'image',
        name: '冻结视觉素材',
        relativePath: 'assets/frozen.png',
        mimeType: 'image/png',
        sha256: frozenSha,
        width: 640,
        height: 640,
        usage: 'prop',
        keywords: [],
      },
    ],
  });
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
                ? { ...layer, animationClip: clip }
                : layer,
            ),
          },
    ),
  });
  const changed = replacePartVisualSource(
    withClip,
    fixture.characterId,
    [fixture.imagePartId, fixture.graphicPartId],
    IDS.assetChar2,
  );
  return new ShotService({
    createId: (() => {
      let counter = 0;
      return () =>
        `ff149610-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
    })(),
    now: () => new Date(NOW),
  }).saveShotTemplate(changed, IDS.shot, { name: '冻结视觉模板' });
}

describe('frozen visual asset deletion protection (#1494 P1-01)', () => {
  it('blocks deleting a frozen-visual-only asset and allows deleting it after the last reference is gone', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'panda-frozen-delete-'));
    tempDirs.push(parent);
    const projectRoot = path.join(parent, '冻结.pandastage');
    const projectService = new ProjectService({ now: () => new Date(NOW) });
    const created = await projectService.create(projectRoot, { name: '冻结删除目标' });
    await mkdir(path.join(projectRoot, 'assets'), { recursive: true });
    const frozenPath = path.join(projectRoot, 'assets', 'frozen.png');
    const frozenBytes = Buffer.from('frozen visual asset bytes');
    await writeFile(frozenPath, frozenBytes);
    const frozenSha = createHash('sha256').update(frozenBytes).digest('hex');
    const withTemplateAndSourceShot = await buildFrozenTemplateProject(
      frozenSha,
      created.project.id,
    );
    const templateId = withTemplateAndSourceShot.shotTemplates![0]!.id;
    // Only the named template keeps the frozen basis after the source shot is
    // removed through the formal ShotService.
    const project = new ShotService().remove(
      withTemplateAndSourceShot,
      IDS.shot,
    );
    expect(project.shots).toEqual([]);
    expect(project.shotTemplates).toHaveLength(1);
    await projectService.save(projectRoot, project, 1);

    const service = new AssetDeleteService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 1 }),
      now: () => new Date(NOW),
    });
    await expect(
      service.deleteAsset({
        projectRoot,
        project,
        baseRevision: 1,
        assetId: FROZEN_ASSET_ID,
      }),
    ).rejects.toMatchObject({
      code: 'ASSET_DELETE_REFERENCED',
      references: expect.arrayContaining([
        expect.objectContaining({ kind: 'shot-template-clip-visual' }),
      ]),
    });
    expect(await exists(frozenPath)).toBe(true);
    const onDisk = ProjectSchema.parse(
      JSON.parse(await readFile(path.join(projectRoot, 'project.json'), 'utf8')),
    );
    expect(onDisk.assets.some((asset) => asset.id === FROZEN_ASSET_ID)).toBe(true);

    const withoutReferences = new ShotService().deleteShotTemplate(
      project,
      templateId,
    );
    expect(withoutReferences.shotTemplates).toEqual([]);
    await projectService.save(projectRoot, withoutReferences, 2);
    const service2 = new AssetDeleteService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: withoutReferences, revision: 2 }),
      now: () => new Date(NOW),
    });
    const deleted = await service2.deleteAsset({
      projectRoot,
      project: withoutReferences,
      baseRevision: 2,
      assetId: FROZEN_ASSET_ID,
    });
    expect(deleted.project.assets.some((asset) => asset.id === FROZEN_ASSET_ID)).toBe(false);
    expect(await exists(frozenPath)).toBe(false);
  });
});
