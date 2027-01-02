import { describe, expect, it } from 'vitest';
import { PROJECT_SCHEMA_VERSION, migrateProject } from '../../src/domain';
import { formatProjectSaveFeedback, saveCurrentProject } from '../../src/renderer/features/recovery/saveCurrentProject';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { ProjectOperationResponse } from '../../src/shared/project-api';
import { renderWorkbenchCommands } from '../helpers/render-workbench-commands';
import exampleProject from '../../demo-project/project-v1.example.json';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('saveCurrentProject', () => {
  it('matches compact receipts to the sent revision without replacing a newer edit', async () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    const projectRoot = 'D:/tracked.pandastage';
    store.open(projectRoot, project);
    store.updateProject({ ...project, name: 'First' });
    const acknowledged = {
      snapshot: store.getSnapshot()!, instanceId: store.getProjectInstanceId()!, token: crypto.randomUUID(),
    };
    const receipt = {
      projectRoot, projectFilePath: projectRoot + '/project.json', migrated: false, sourceVersion: PROJECT_SCHEMA_VERSION,
    } as const;
    const save = async (): Promise<never> => { throw Error('Unexpected fallback'); };
    await expect(saveCurrentProject({ save, saveTracked: async proof => ({
      ok: true, receipt, proof: { ...proof, revision: proof.revision + 1 },
    }) }, store, acknowledged)).rejects.toThrow('保存回执');
    expect(store.getSnapshot()?.dirty).toBe(true);
    const rotatedToken = crypto.randomUUID();
    const result = await saveCurrentProject({ save, saveTracked: async proof => {
      expect(proof.receiptOnly).toBe(true);
      store.updateProject({ ...project, name: 'Second' });
      return {
        ok: true,
        receipt: { ...receipt, fileVersion: '1/9/512/100/100' },
        proof: { ...proof, nextUpdateToken: rotatedToken },
      };
    } }, store, acknowledged);
    expect(result).toMatchObject({
      ok: true,
      value: { project: { name: 'First' } },
      acknowledgement: 'stale',
      fileVersion: '1/9/512/100/100',
      nextUpdateToken: rotatedToken,
    });
    expect(store.getSnapshot()).toMatchObject({ dirty: true, project: { name: 'Second' } });
  });

  it('acknowledges the request-time revision instead of a newer response-time revision', async () => {
    const store = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    store.open('D:\\project.pandastage', project);
    store.updateProject({ ...project, name: 'Revision 1' });
    const revisionTwo = { ...project, name: 'Revision 2' };
    store.updateProject(revisionTwo);
    const response = deferred<ProjectOperationResponse>();
    let requestedRevision: number | undefined;
    const saving = saveCurrentProject(
      {
        save: (request) => {
          requestedRevision = request.revision;
          return response.promise;
        },
      },
      store,
    );

    store.updateProject({ ...project, name: 'Revision 3' });
    response.resolve({
      ok: true,
      value: {
        projectRoot: 'D:\\project.pandastage',
        projectFilePath: 'D:\\project.pandastage\\project.json',
        project: revisionTwo,
        migrated: false,
        sourceVersion: PROJECT_SCHEMA_VERSION,
        savedPerformanceIssues: [
          { shotId: revisionTwo.shots[0]!.id, pending: 2, omitted: 1 },
        ],
      },
    });
    const result = await saving;

    expect(requestedRevision).toBe(2);
    expect(result).toMatchObject({
      ok: true,
      savedRevision: 2,
      acknowledgement: 'stale',
    });
    expect(store.getSnapshot()).toMatchObject({
      project: { name: 'Revision 3' },
      dirty: true,
      revision: 3,
    });
    if (!result.ok) throw new Error('Expected a successful, stale acknowledgement');
    const message = formatProjectSaveFeedback(result, store.getSnapshot());
    expect(message).toContain('已保存修订 2');
    expect(message).toContain('修订 3');
    expect(message).toContain('未保存');
    expect(message).toContain(revisionTwo.shots[0]!.name);
    expect(message).toContain('2 项待补存');
    expect(message).toContain('1 项不能补存');
    expect(message).toContain('排练 → 已存动作');
    expect(store.getSnapshot()).toMatchObject({ dirty: true, revision: 3 });
    expect(store.getSavedProjectSnapshot()?.project.name).toBe('Revision 2');
    const displayed = renderWorkbenchCommands(store.getSnapshot()!, { status: message });
    expect(displayed).toContain(message);
    expect(displayed).toContain('aria-label="保存项目（有未保存更改）"');
    expect(formatProjectSaveFeedback({ ...result, acknowledgement: 'current', value: {
      ...result.value, savedPerformanceIssues: undefined,
    } }, null)).toBe('项目已保存。');
  });
});
