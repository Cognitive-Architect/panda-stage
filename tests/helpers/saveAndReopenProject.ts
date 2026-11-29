import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Project } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';

export async function saveAndReopenProject(project: Project): Promise<Project> {
  const directory = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-stage-template-edit-'));
  try {
    const root = path.join(directory, 'template.pandastage');
    const service = new ProjectService();
    const initial = await service.create(root, { name: project.name });
    await service.save(root, { ...project, id: initial.project.id });
    return (await service.open(root)).project;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
