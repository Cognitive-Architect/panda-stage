import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CharacterService } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { faceSource, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from '../unit/domain/testProject';

describe('Graphic face file lifecycle (#1112)', () => {
  it('saves and reopens Graphic expression/default/mouth identity without raster aliases', async () => {
    const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-face-'));
    try {
      const root = path.join(parent, 'graphic.pandastage');
      await mkdir(root);
      const initial = graphicFaceProject();
      await writeFile(path.join(root, 'project.json'), JSON.stringify(initial));
      const service = new CharacterService();
      let project = service.setExpressionVisualSource(initial, IDS.character, IDS.expressionNormal, faceSource(1));
      project = service.setMouthOpenVisualSource(project, IDS.character, faceSource(3));
      await new ProjectService().save(root, project, 1);
      const reopened = await new ProjectService().open(root);
      expect(reopened.project).toEqual(project);
      expect(reopened.project.characters[0]).not.toHaveProperty('baseAssetId');
      expect(reopened.project.characters[0]).not.toHaveProperty('mouthOpenAssetId');
      expect(reopened.project.characters[0]).toHaveProperty('expressions.0.visualSource', faceSource(1));
      expect(reopened.project.characters[0]).toHaveProperty('mouthOpenVisualSource', faceSource(3));
      expect(reopened.project.animations).toEqual(initial.animations);
    } finally { await rm(parent, { recursive: true, force: true }); }
  });
});
