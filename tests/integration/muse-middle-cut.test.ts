import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { readShotTake } from '../../src/domain/services/RehearsalChanges';
import { editorialClock, editorialView } from '../../src/domain/selectors/editorialClock';
import { stableReceiptJson } from '../../src/domain/scene/stable-receipt-json';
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

it('assigns speech, performance, possession and knowledge only to the chosen appearance and keeps the original cast', async () => {
  const { project: base, review, sequenceId, occurrences, sourceId } = museWatchFixture({ acting: true });
  const characterId = crypto.randomUUID(), voice = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...base,
    characters: [...base.characters, { ...base.characters[0]!, id: characterId, name: '店员', defaultVoiceProfileId: voice }],
    voiceProfiles: [...base.voiceProfiles, { ...base.voiceProfiles[0]!, id: voice, characterId }] });
  const shot = project.shots[1]!, actor = shot.layers[2]!, prop = shot.layers[1]!;
  const original = structuredClone(project);
  const scene = { occurrenceId: occurrences[1]!.id, actorId: IDS.character, layerId: actor.id,
    takeId: crypto.randomUUID(), originalTakeId: crypto.randomUUID(), motivation: '还表', relationship: '代人保管',
    dialogueIds: [shot.dialogues[0]!.id], heldLayerIds: [prop.id],
    knowledge: [{ clueKey: 'watch', state: 'suspects' as const, atMs: 1300, opportunity: '见到划痕' }] };
  const request = { sourceId, operationId: crypto.randomUUID(), review: { ...review, operation: 'merge-role' as const },
    merge: { characterId, explanation: '店员替掌柜还表', scenes: [scene] } };
  const fail = (change: Partial<typeof scene>) => () => planMuseCausalShorten(project, {
    ...request, merge: { ...request.merge, scenes: [{ ...scene, ...change }] } });
  expect(fail({ heldLayerIds: [] })).toThrow(/持有/);
  expect(fail({ knowledge: [{ ...scene.knowledge[0]!, atMs: 1100 }] })).toThrow(/接触/);
  expect(fail({ dialogueIds: [] })).toThrow(/说话人/);
  const plan = planMuseCausalShorten(project, request);
  expect(project).toEqual(original);
  const adopted = applyMuseCausalShorten(project, request, plan.receipt.beforeDigest).project;
  expect(museCausalCutPicturePins(project, adopted, request).size).toBe(1);
  const saved = await reopen(adopted);
  const spans = editorialClock(editorialView(saved, sequenceId)).spans;
  expect(spans[0]!.shot).toEqual(original.shots[0]);
  expect(spans[2]!.shot).toEqual(original.shots[2]);
  expect(spans[1]!.shot.dialogues[0]).toMatchObject({ speakerLayerId: actor.id, characterId, voiceProfileId: voice, startMs: 100 });
  expect(spans[1]!.shot.layers[1]).toMatchObject({ id: prop.id, parentLayerId: actor.id });
  expect(spans[1]!.shot.layers[2]!.source).toMatchObject({ characterId });
  expect(readShotTake(saved.shots[1]!, saved.shotTakes![0]!.takes[0]!.overrides)).toEqual(shot);
  const owner = saved.genesisScriptSources![0]!;
  const trace = previewMuseCausalReview(saved, owner, request.review).trace;
  expect(trace.knowledge).toContainEqual(expect.objectContaining({ actor: '店员', state: 'suspects', atMs: 1300, basis: 'role' }));
  expect(owner.adaptation).toEqual(original.genesisScriptSources![0]!.adaptation);
  const restored = withdrawMuseCausalShorten(saved, sourceId, request.operationId);
  expect(restored.editorialSequences).toEqual(original.editorialSequences);
  expect(restored.shotTakes).toEqual(original.shotTakes);
  expect(restored.genesisScriptSources![0]!.causalBindings).toEqual(original.genesisScriptSources![0]!.causalBindings);
  const second = { ...actor, source: { ...actor.source, characterId }, id: crypto.randomUUID(), name: '店员', x: 920, zIndex: 8 };
  const two = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id === shot.id ?
    { ...shot, layers: [...shot.layers, second] } : row) });
  const together = ProjectSchema.parse({ ...two, genesisScriptSources: two.genesisScriptSources!.map(item => ({
    ...item, shots: item.shots.map(row => row.shotId === shot.id ? { ...row, snapshot: stableReceiptJson(two.shots[1]!) } : row),
  })) });
  expect(() => planMuseCausalShorten(together, request)).toThrow(/两人同场/);
  const handoff = planMuseCausalShorten(together, { ...request, merge: { ...request.merge,
    scenes: [{ ...scene, speakerLayerId: second.id }] } });
  const view = editorialClock(editorialView(handoff.project, sequenceId)).spans[1]!.shot;
  expect(view.layers).toEqual(together.shots[1]!.layers);
  expect(view.dialogues[0]).toMatchObject({ characterId, speakerLayerId: second.id });
});
