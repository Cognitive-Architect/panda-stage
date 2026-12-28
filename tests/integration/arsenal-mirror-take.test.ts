import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { CharacterMotionService, CharacterService, LayerService, ProjectSchema } from '../../src/domain';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { retainCharacterMirrorCandidate } from '../../src/domain/services/CharacterMirrorPreview';
import { editShotTake, listShotTakes } from '../../src/domain/services/ShotTakeService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from '../unit/domain/testProject';

it('retains a mirror variant, permits later native part correction, and reopens both versions with original media intact', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'arsenal-mirror-'));
  const root = path.join(parent, 'actor.pandastage'), projects = new ProjectService(), editor = new EditorProjectStore();
  try {
    const { project: created } = await projects.create(root, { name: 'Mirror fixture' });
    const base = buildProject();
    const assets = await Promise.all(base.assets.map(async (asset, index) => {
      if (asset.kind !== 'image') throw Error('Expected fixture image');
      const png = encodeRgbaPng({ width: asset.width, height: asset.height,
        data: new Uint8Array(asset.width * asset.height * 4).fill(255 - index * 20) });
      const relativePath = `assets/mirror-${index}.png`;
      await writeFile(path.join(root, relativePath), png);
      return { ...asset, relativePath, sha256: createHash('sha256').update(png).digest('hex') };
    }));
    const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((row, i) =>
      ({ ...row, displayName: ['文字', '眼罩', '握剑手'][i] }));
    const cast = new CharacterService().createAdaptiveParts(ProjectSchema.parse({ ...base, id: created.id, assets }), { name: 'Actor', parts });
    const { project, layer } = new LayerService().createFromAdaptiveCharacter(cast, IDS.shot, cast.characters.at(-1)!.id, { x: 650, y: 450 });
    const saved = (await projects.save(root, project)).project;
    const shot = (p: typeof project) => p.shots.find(row => row.id === IDS.shot)!;
    editor.open(root, saved);
    const current = () => editor.getSnapshot()!.project;
    editor.editProject(p => retainCharacterMirrorCandidate(p, {
      shotId: IDS.shot, layerId: layer.id, times: [0, 500], protectedPartIds: parts.slice(0, 2).map(row => row.partId),
    }));
    expect(shot(current())).toEqual(shot(saved));
    const takes = listShotTakes(current(), IDS.shot)!;
    const original = takes.find(row => row.active)!, candidate = takes.find(row => !row.active)!;
    editor.editProject(p => editShotTake(p, IDS.shot, { kind: 'switch', takeId: candidate.id }));
    const selected = (p: typeof project) => shot(p).layers.find(row => row.id === layer.id)!;
    expect(selected(current()).characterPartOverrides?.[parts[0]!.partId]?.visual?.alignment.a).toBe(-1);
    expect(selected(current()).characterPartOverrides?.[parts[1]!.partId]?.visual?.alignment.a).toBe(-1);
    editor.editProject(p => new CharacterPartInstanceService().setAdjustment(p, {
      shotId: IDS.shot, layerId: layer.id, partId: parts[1]!.partId,
    }, { offsetX: 5, offsetY: -8, rotationDeg: 7, scaleX: 1, scaleY: 1 }));
    editor.editProject(p => new CharacterMotionService().apply(p, {
      shotId: IDS.shot, layerId: layer.id, partId: parts[2]!.partId, timeMs: 500, autoKey: true,
    }, { 'transform.offsetX': 21 }));
    const final = (await projects.save(root, current())).project;
    const reopened = (await new ProjectService().openReadOnly(root)).project;
    expect(shot(reopened)).toEqual(shot(final));
    expect(selected(reopened).characterPartOverrides?.[parts[1]!.partId]?.adjustment?.rotationDeg).toBe(7);
    expect(shot(editShotTake(reopened, IDS.shot, { kind: 'switch', takeId: original.id }))).toEqual(shot(saved));
    expect(reopened.characters).toEqual(saved.characters);
    for (const asset of assets) {
      expect(createHash('sha256').update(await readFile(path.join(root, asset.relativePath))).digest('hex')).toBe(asset.sha256);
    }
  } finally { editor.clear(); await rm(parent, { recursive: true, force: true }); }
});
