import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Project } from '../../src/domain/models/project';
import { previewMuseCausalReview } from '../../src/domain/scene/museAdaptation';
import { applyMuseCausalShorten, planMuseCausalShorten, withdrawMuseCausalShorten, museCausalCutPicturePins } from '../../src/domain/scene/museCausalCut';
import { museLandingOptions } from '../../src/domain/scene/museMiddleCut';
import { saveEditorialReveal } from '../../src/domain/services/EditorialRevealService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { museWatchFixture } from '../helpers/museWatchFixture';
import { IDS } from '../unit/domain/testProject';

async function reopen(project: Project) {
  const dir = await mkdtemp(path.join(tmpdir(), 'muse-cut-'));
  try {
    let first = true;
    const service = new ProjectService({ createId: () => {
      if (!first) return crypto.randomUUID();
      first = false;
      return project.id;
    } });
    const root = path.join(dir, 'saved.pandastage');
    await service.create(root, { name: project.name });
    await service.save(root, project);
    return (await service.openReadOnly(root)).project;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

it('plays, saves, undoes and restores the middle occurrence with its clues and witness evidence', async () => {
  const { project, sourceId, sequenceId, review, requests, occurrences, assetId } = museWatchFixture();
  const middle = occurrences[1]!;
  const point = { kind: 'frame' as const, occurrenceId: middle.id, shotId: middle.shotId, sourceTimeMs: 200 };
  const recorded = saveEditorialReveal(project, sequenceId, { id: crypto.randomUUID(), name: '接表', audienceTargetMs: 2500,
    sourceClue: { sourceId, clueKey: 'watch' }, happens: point,
    knowledge: [{ kind: 'character', characterId: IDS.character, state: 'suspects', at: point, note: '见磨痕' }], evidence: [], reactions: [] });
  const source = recorded.genesisScriptSources![0]!;
  const landing = museLandingOptions(recorded, source, source.causalBindings![1]!)[0]!;
  const decision = { kind: 'move' as const, target: landing.target, bindingOperationId: requests[1]!.operationId, atMs: 650 };
  const request = { sourceId, review, operationId: crypto.randomUUID(), removeOccurrence: true as const,
    middle: { reason: '合并递表特写', emotion: '留住迟疑', decisions: [decision] } };
  const original = structuredClone(recorded);
  const trial = planMuseCausalShorten(recorded, request);
  expect(trial.receipt.middle).toMatchObject({ index: 1, durationMs: 2000, firstDifferenceMs: 650 });
  expect(trial.project.shots).toEqual(original.shots);
  expect(museCausalCutPicturePins(recorded, trial.project, request).has(assetId)).toBe(true);
  const shortened = planMuseCausalShorten(recorded, { ...request, removeOccurrence: undefined, sourceOutMs: 500,
    middle: { ...request.middle, decisions: [] } });
  expect(shortened.receipt.middle).toMatchObject({ durationMs: 2500, firstDifferenceMs: 1500 });
  expect(shortened.project.editorialSequences![0]!.reveals![0]!.audienceTargetMs).toBe(2000);
  expect(recorded).toEqual(original);
  expect(() => planMuseCausalShorten(recorded, { ...request, middle: { ...request.middle, decisions: [] } })).toThrow(/去处/);
  expect(() => planMuseCausalShorten(recorded, { ...request, middle: { ...request.middle, decisions: [{ ...decision, atMs: 50 }] } }))
    .toThrow(/顺序/);
  const adopted = applyMuseCausalShorten(recorded, request, trial.receipt.beforeDigest).project;
  editorProjectStore.open('middle.pandastage', recorded);
  try {
    editorProjectStore.editProject(() => adopted, '中场迁移');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(original.editorialSequences);
    expect(editorProjectStore.redo()).toBe(true);
    const opened = await reopen(editorProjectStore.getSnapshot()!.project);
    const editedSource = opened.genesisScriptSources![0]!;
    const report = previewMuseCausalReview(opened, editedSource, { ...review, affectedOccurrenceIds: [occurrences[0]!.id] });
    expect(report.rows.map(row => row.atMs)).toEqual([200,650,1500]);
    expect(report.trace.knowledge.find(row => row.state === 'suspects')?.atMs).toBe(650);
    expect(report.trace.knowledge.find(row => row.state === 'confirmed')?.atMs).toBe(1500);
    expect(editedSource.adaptation).toEqual(source.adaptation);
    expect(applyMuseCausalShorten(opened, request, trial.receipt.beforeDigest).project).toBe(opened);
    const restored = withdrawMuseCausalShorten(opened, sourceId, request.operationId);
    expect(restored.editorialSequences).toEqual(original.editorialSequences);
    expect(restored.genesisScriptSources![0]!.causalBindings).toEqual(source.causalBindings);
  } finally { editorProjectStore.clear(); }
});
