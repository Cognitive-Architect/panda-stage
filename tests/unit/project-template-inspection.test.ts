import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';

const roots: string[] = [];

function templateRoot(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'panda-template-inspect-'));
  roots.push(parent);
  const root = join(parent, `${name}.pandastage-template`);
  mkdirSync(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('ProjectService.inspectTemplate', () => {
  it('returns real read-only metadata without invoking open or recovery side effects', async () => {
    const root = templateRoot('Series');
    writeFileSync(join(root, 'project.json'), JSON.stringify(exampleProject));
    const onOpened = vi.fn();
    const service = new ProjectService({ onProjectOpened: onOpened });
    const expected = migrateProject(exampleProject);

    await expect(service.inspectTemplate(root)).resolves.toEqual({
      templateRoot: root,
      name: expected.name,
      shotCount: expected.shots.length,
      assetCount: expected.assets.length,
      characterCount: expected.characters.length,
    });
    expect(onOpened).not.toHaveBeenCalled();
  });

  it('rejects non-template folders and unreadable template metadata', async () => {
    const root = templateRoot('Broken');
    const service = new ProjectService();
    await expect(service.inspectTemplate(root.replace(/\.pandastage-template$/u, '.pandastage')))
      .rejects.toMatchObject({ code: 'INVALID_TEMPLATE' });
    await expect(service.inspectTemplate(root)).rejects.toMatchObject({ code: 'INVALID_TEMPLATE' });
    writeFileSync(join(root, 'project.json'), '{not json');
    await expect(service.inspectTemplate(root)).rejects.toMatchObject({ code: 'INVALID_TEMPLATE' });
  });
});
