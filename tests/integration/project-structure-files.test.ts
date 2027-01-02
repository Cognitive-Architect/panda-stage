import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { LayerService, ProjectSchema, isFlaGraphicDefinition } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { buildSourceGraphicFixture, placeGraphicLayer, SOURCE_CIRCLE_PATH } from '../helpers/nativeGraphicProject';

it('round trips a media-free imported vector frame and changes only one placed instance', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'structure-save-'));
  const root = path.join(parent, 'graphic.pandastage');
  try {
    const service = new ProjectService({ structureFiles: true });
    const { projectFilePath, project: created } = await service.create(root, { name: '画格' });
    const { project, shotId, definitionId } = buildSourceGraphicFixture();
    project.id = created.id;
    const graphic = project.animations[0]!;
    if (!isFlaGraphicDefinition(graphic)) throw Error();
    const frame = graphic.frames[0]!;
    delete frame.assetId;
    delete frame.sha256;
    expect(ProjectSchema.safeParse(project).success).toBe(false);
    frame.drawMode = 'structure';
    const nodes = graphic.structure!.frames[0]!.layers[0]!.nodes;
    nodes.splice(2);
    for (const node of nodes) if (node.type === 'opaque') {
      node.authored = 'native';
      delete node.fallbackAssetId;
    }
    expect(ProjectSchema.safeParse({ ...project, animations: [{ ...graphic, structure: undefined }] }).success).toBe(false);
    const a = placeGraphicLayer(ProjectSchema.parse(project), shotId, definitionId);
    const b = placeGraphicLayer(a.project, shotId, definitionId);
    await service.save(root, b.project, 1);
    const directory = path.join(root, 'structures');
    const first = await readdir(directory);
    expect(first).toHaveLength(2);
    const reopened = await new ProjectService().open(root);
    expect(reopened.project.animations).toEqual(project.animations);
    const moved = new LayerService().updateFlaGraphicInstanceTransform(reopened.project, shotId, a.layerId, 0,
      [...SOURCE_CIRCLE_PATH], { a: 1, b: 0, c: 0, d: 1, tx: 30, ty: 5 });
    await new ProjectService().save(root, moved, 2);
    expect((await readdir(directory)).filter(file => !first.includes(file))).toHaveLength(1);
    const manifest = JSON.parse(await readFile(projectFilePath, 'utf8'));
    expect(manifest.animations[0].structure.frames).toBeUndefined();
    expect(manifest.animations[0].frames[0]).not.toHaveProperty('assetId');
    const layers = (await service.open(root)).project.shots[0]!.layers;
    expect(layers.find(l => l.id === a.layerId)!.flaGraphicInstanceTransformOverrides).toBeDefined();
    expect(layers.find(l => l.id === b.layerId)!.flaGraphicInstanceTransformOverrides).toBeUndefined();
    const file = path.join(directory, first[0]!);
    await rename(file, file + '.old');
    await writeFile(file, 'malformed');
    await expect(service.open(root)).rejects.toThrow();
    await rename(file + '.old', file);
    manifest.structureFiles.dependencies[0].sha256 = '../outside';
    await writeFile(projectFilePath, JSON.stringify(manifest));
    await expect(service.open(root)).rejects.toThrow();
  } finally { await rm(parent, { force: true, recursive: true }); }
});
