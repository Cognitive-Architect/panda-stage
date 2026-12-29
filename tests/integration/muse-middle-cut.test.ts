import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { readShotTake } from '../../src/domain/services/RehearsalChanges';
import { editorialClock, editorialView } from '../../src/domain/selectors/editorialClock';
import { stableReceiptJson } from '../../src/domain/scene/stable-receipt-json';
import { previewMuseCausalReview } from '../../src/domain/scene/museAdaptation';
import { confirmMuseCausalBinding, planMuseCausalBinding } from '../../src/domain/scene/museCausalBinding';
import { applyMuseCausalShorten, planMuseCausalShorten, withdrawMuseCausalShorten, museCausalCutPicturePins } from '../../src/domain/scene/museCausalCut';
import { museLandingOptions } from '../../src/domain/scene/museMiddleCut';
import { museRoleDuties } from '../../src/domain/scene/museRoleMerge';
import { applyMusePropRevision, planMusePropRevision, withdrawMusePropRevision } from '../../src/domain/scene/musePropRevision';
import { MusePropRevisionRequestSchema } from '../../src/domain/models/museAdaptation';
import { musePropVersions, previewMusePropVersion } from '../../src/domain/scene/musePropVersions';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { resolveLayerContactMarkStagePoint } from '../../src/domain/services/LayerContactMarkService';
import { saveEditorialReveal } from '../../src/domain/services/EditorialRevealService';
import { editShotApproval, guardFinalShots } from '../../src/domain/services/ShotFinalService';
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

it('shortens a quiet middle tail without touching an ordinary locked backdrop', () => {
  const { project, sourceId, review } = museWatchFixture({ lockedBackdrop: true });
  const request = { sourceId, review, operationId: crypto.randomUUID(), sourceOutMs: 500,
    middle: { reason: '去掉空景停顿', emotion: '迟疑仍保留', decisions: [] } };
  const trial = planMuseCausalShorten(project, request);
  expect(trial.receipt.middle?.durationMs).toBe(2500);
  expect(trial.project.shots).toEqual(project.shots);
  expect(trial.project.shots[1]!.layers[0]!.locked).toBe(true);
  expect(withdrawMuseCausalShorten(trial.project, sourceId, request.operationId).editorialSequences)
    .toEqual(project.editorialSequences);
});

it('trims only the staged occurrence between full lines and leaves the source performance editable', async () => {
  const { project, sourceId, review, requests } = museWatchFixture({ acting: true });
  const shot = project.shots[1]!, actor = shot.layers[2]!, source = project.genesisScriptSources![0]!;
  const updateBaseline = () => { source.shots[1]!.snapshot = stableReceiptJson(shot); };
  actor.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: actor.id }, property: 'transform.offsetX',
    keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 875, value: 10, interpolationToNext: 'linear' }] }] };
  shot.camera = { mode: 'manual', keys: [{ timeMs: 625, centerX: 960, centerY: 540, zoom: 1.1, rotationDeg: 0, interpolationToNext: 'linear' }] };
  shot.timelineEvents.push({ id: crypto.randomUUID(), layerId: actor.id, startMs: 700, endMs: 700,
    type: 'expression', expressionId: IDS.expressionAngry });
  const last = { ...shot.dialogues[0]!, id: crypto.randomUUID(), startMs: 500, endMs: 950, text: '再看一下。' };
  shot.dialogues.push(last);
  const sound = { id: crypto.randomUUID(), assetId: crypto.randomUUID(), name: '叮', startMs: 500, endMs: 850,
    offsetMs: 0, volume: 1, role: 'sfx' as const };
  project.assets.push({ id: sound.assetId, name: sound.name, kind: 'audio', usage: 'sfx', durationMs: 1000,
    relativePath: 'ding.wav', mimeType: 'audio/wav' });
  shot.audioClips.push(sound);
  updateBaseline();
  const request = { sourceId, review, operationId: crypto.randomUUID(), sourceOutMs: 500,
    middle: { reason: '省去重复叮嘱', emotion: '留第一次反应', decisions: [], trimPerformance: true as const } };
  const trial = planMuseCausalShorten(project, request);
  expect(trial.receipt.middle?.durationMs).toBe(2500);
  expect(trial.project.shots).toEqual(project.shots);
  const opened = await reopen(trial.project);
  expect(withdrawMuseCausalShorten(opened, sourceId, request.operationId).editorialSequences).toEqual(project.editorialSequences);
  const landing = museLandingOptions(project, source, source.causalBindings![1]!)[0]!;
  const decision = { kind: 'move' as const, target: landing.target, bindingOperationId: requests[1]!.operationId, atMs: 650 };
  expect(planMuseCausalShorten(project, { ...request, sourceOutMs: undefined, removeOccurrence: true,
    middle: { ...request.middle, decisions: [decision] } }).receipt.middle?.durationMs).toBe(2000);
  expect(() => planMuseCausalShorten(project, { ...request, middle: { ...request.middle, trimPerformance: undefined } })).toThrow();
  expect(() => planMuseCausalShorten(project, { ...request, sourceOutMs: 400 })).toThrow(/对白/);
  sound.startMs = 460;
  updateBaseline();
  expect(() => planMuseCausalShorten(project, request)).toThrow(/声音/);
  sound.startMs = 500;
  last.subtitleWindow = { startMs: 420, endMs: 925 };
  updateBaseline();
  expect(() => planMuseCausalShorten(project, request)).toThrow(/字幕/);
  delete last.subtitleWindow;
  actor.locked = true;
  updateBaseline();
  expect(() => planMuseCausalShorten(project, request)).toThrow();
});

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

it.each([false, true])('assigns speech, performance, possession and knowledge only to the chosen appearance (handoff %s)', async timed => {
  const { project: base, review, sequenceId, occurrences, sourceId, requests } = museWatchFixture({ acting: true, handoff: timed });
  const characterId = crypto.randomUUID(), voice = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...base,
    characters: [...base.characters, { ...base.characters[0]!, id: characterId, name: '店员', defaultVoiceProfileId: voice }],
    voiceProfiles: [...base.voiceProfiles, { ...base.voiceProfiles[0]!, id: voice, characterId }] });
  const shot = project.shots[1]!, actor = shot.layers[2]!, prop = shot.layers[1]!;
  expect(museRoleDuties(shot, actor.id).heldLayerIds).toEqual([prop.id]);
  if (timed) {
    expect(museRoleDuties(shot, actor.id, 0, 250).heldLayerIds).toEqual([]);
    expect(museRoleDuties(shot, actor.id, 450, 600).heldLayerIds).toEqual([prop.id]);
    expect(museRoleDuties(shot, actor.id, 750, 1000).heldLayerIds).toEqual([]);
  }
  const original = structuredClone(project);
  const scene = { occurrenceId: occurrences[1]!.id, actorId: IDS.character, layerId: actor.id,
    takeId: crypto.randomUUID(), originalTakeId: crypto.randomUUID(), motivation: '还表', relationship: '代人保管',
    dialogueIds: [shot.dialogues[0]!.id], heldLayerIds: [prop.id],
    knowledge: [{ clueKey: 'watch', state: 'suspects' as const, atMs: 1300, opportunity: '见到划痕',
      ...(timed && { confirmationId: requests[1]!.operationId }) }] };
  const request = { sourceId, operationId: crypto.randomUUID(), review: { ...review, operation: 'merge-role' as const },
    merge: { characterId, explanation: '店员替掌柜还表', scenes: [scene] } };
  const fail = (change: Partial<typeof scene>) => () => planMuseCausalShorten(project, {
    ...request, merge: { ...request.merge, scenes: [{ ...scene, ...change }] } });
  expect(fail({ heldLayerIds: [] })).toThrow(/持有/);
  expect(fail({ knowledge: [{ ...scene.knowledge[0]!, atMs: 1100 }] })).toThrow(/接触/);
  expect(fail({ knowledge: [{ ...scene.knowledge[0]!, confirmationId: requests[0]!.operationId }] })).toThrow(/接触/);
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
  expect(spans[1]!.shot.layers[1]).toMatchObject(timed
    ? { id: prop.id, parentKeys: prop.parentKeys } : { id: prop.id, parentLayerId: actor.id });
  expect(spans[1]!.shot.layers[2]!.source).toMatchObject({ characterId });
  expect(readShotTake(saved.shots[1]!, saved.shotTakes![0]!.takes[0]!.overrides)).toEqual(shot);
  const owner = saved.genesisScriptSources![0]!;
  expect(owner.causalCuts![0]!.request.merge!.scenes[0]!.knowledge).toEqual(scene.knowledge);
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

function propFixture(linkedChild = false) {
  const { project: base, review, sourceId, workId, occurrences, assetId, requests } = museWatchFixture({ grips: true, linkedChild });
  const v2 = crypto.randomUUID(), v3 = crypto.randomUUID();
  const old = base.assets.find(asset => asset.id === assetId)!;
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets,
    { ...old, id: v2, name: '收据', width: 200, height: 120, relativePath: 'assets/v2.png', sha256: 'b'.repeat(64) },
    { ...old, id: v3, name: '折痕收据', width: 220, height: 120, relativePath: 'assets/v3.png', sha256: 'c'.repeat(64) }],
    shots: base.shots.map((shot, i) => i ? shot : { ...shot, layers: [...shot.layers,
      { ...shot.layers[1]!, id: crypto.randomUUID(), zIndex: 9 }] }) });
  const group = requests.slice(0,2).map((row, i) => ({
    bindingOperationId: row.operationId, reason: '纸张由左向右展开',
    grip: { markId: project.shots[i]!.layers[1]!.contactMarks![0]!.id,
      point: { x: -60, y: 4 }, material: '薄纸', motion: { action: 'unfold', startFrame: 2, endFrame: 12 } },
  }));
  const request = MusePropRevisionRequestSchema.parse({ sourceId, operationId: crypto.randomUUID(), group,
    review: { sourceAssetId: assetId, replacementAssetId: v2, occurrenceId: occurrences[0]!.id,
      targetId: project.shots[0]!.layers[1]!.id, causalReview: { ...review, affectedOccurrenceIds: occurrences.slice(0,2).map(row => row.id) },
      compare: { workId, version: 'V2', removedKeys: [], replacements: [
        { key: 'seen', text: '交接收据', at: { chapter: '第35章', start: 35, end: 35 } }] } } });
  return { project, sourceId, request, v2, v3, assetId };
}

it('keeps an earlier empty script receipt while changing only the later staged prop pair', async () => {
  const { project, sourceId, request, v2 } = propFixture();
  const owner = project.genesisScriptSources![0]!;
  const receipt = { id: crypto.randomUUID(), name: '分镜初稿', shots: owner.shots.map((row, i) => ({
    ...row, layerIds: [] as string[], snapshot: stableReceiptJson({ ...project.shots[i], layers: [], backgroundLayerId: null }),
  })) };
  project.genesisScriptSources!.unshift(receipt);
  const original = structuredClone(project);
  const trial = planMusePropRevision(project, request);
  const adopted = await reopen(applyMusePropRevision(project, request, trial.receipt.beforeDigest).project);
  expect(adopted.genesisScriptSources![0]).toEqual(receipt);
  for (const shot of adopted.shots.slice(0, 2)) expect(shot.layers[1]!.source).toMatchObject({ assetId: v2 });
  expect(withdrawMusePropRevision(adopted, sourceId, request.operationId).shots).toEqual(original.shots);
  receipt.shots[1]!.layerIds.push(project.shots[1]!.layers[1]!.id);
  expect(() => planMusePropRevision(project, request)).toThrow(/整组.*中场/u);
  receipt.shots[1]!.layerIds.length = 0;
  project.genesisScriptSources![0]!.originalPictureAssets = [owner.originalPictureAssets![1]!];
  expect(() => planMusePropRevision(project, request)).toThrow(/整组.*中场/u);
  delete project.genesisScriptSources![0]!.originalPictureAssets;
  project.genesisScriptSources![0]!.adaptation = structuredClone(owner.adaptation);
  project.genesisScriptSources![0]!.adaptationBindings = [owner.adaptationBindings![1]!];
  expect(() => planMusePropRevision(project, request)).toThrow(/整组.*中场/u);
});

it('keeps floor contact through a larger rolling prop and shifts the reverse grip along a moving hand', async () => {
  const fixture = propFixture();
  let project = fixture.project;
  const { sourceId, request, assetId, v2 } = fixture;
  Object.assign(project.assets.find(asset => asset.id === assetId)!, { width: 200, height: 200 });
  Object.assign(project.assets.find(asset => asset.id === v2)!, { width: 260, height: 260 });
  const source = project.genesisScriptSources![0]!;
  const bindings = source.causalBindings!.map(row => row.request);
  delete source.causalBindings;
  for (const i of [0,1]) {
    const shot = project.shots[i]!, layer = shot.layers[1]!, grip = request.group![i]!.grip!;
    const target = { kind: 'layer' as const, layerId: layer.id };
    const keys = (from: number, to: number) => [from,to].map((value,j) => ({
      value, timeMs: frameTimeMs(j*16), interpolationToNext: 'linear' as const }));
    layer.scaleX = layer.scaleY = 0.5;
    layer.contactMarks![0]!.start = { x: 0, y: i ? 60 : 0 };
    layer.shotMotion = { tracks: [
      { target, property: 'transform.offsetX', keys: keys(-45,0) },
      { target, property: 'transform.rotationDeg', keys: keys(0,i ? 0 : 169) },
      { target, property: 'transform.scaleY', keys: keys(1,1) },
      { target, property: 'transform.scaleX', keys: keys(1,1) },
    ] };
    source.shots[i]!.snapshot = stableReceiptJson(shot);
    grip.point = i ? { x: 18, y: 100 } : { x: 0, y: 0 };
    if (i) delete grip.motion;
    else grip.motion = { action: 'roll', startFrame: 0, endFrame: 16 };
  }
  for (const binding of bindings) {
    const plan = planMuseCausalBinding(project, binding);
    project = confirmMuseCausalBinding(project, binding, plan.proof).project;
  }
  const trial = planMusePropRevision(project, request);
  const opened = await reopen(applyMusePropRevision(project, request, trial.receipt.beforeDigest).project);
  const old = project.shots[0]!.layers[1]!, rolled = opened.shots[0]!.layers[1]!;
  expect(rolled.y + 65).toBeCloseTo(old.y + 50, 8);
  expect(rolled.shotMotion!.tracks[1]!.keys[1]!.value).toBeCloseTo(130, 8);
  for (const frame of [0,1,8,15,16,17]) {
    const palm = (p: Project) => {
      const shot = p.shots[1]!, prop = shot.layers[1]!;
      const live = evaluateShotAtTime(shot, frameTimeMs(frame), p).layers.find(l => l.id === prop.id)!;
      return resolveLayerContactMarkStagePoint(prop, live, prop.contactMarks![0]!);
    };
    expect(palm(opened)).toEqual(palm(project));
  }
  expect(withdrawMusePropRevision(opened, sourceId, request.operationId).shots).toEqual(project.shots);
  request.group![0]!.grip!.motion!.endFrame = 12;
  expect(() => planMusePropRevision(project, request)).toThrow(/滚动/u);
  delete request.group![0]!.grip!.motion;
  request.group![0]!.grip!.point.x = 8;
  expect(() => planMusePropRevision(project, request)).toThrow(/独立动作/u);
});

it('does not reuse an old binding after deleting and recreating a same-name reverse-shot prop', async () => {
  const { project, request } = propFixture();
  const proposal = planMusePropRevision(project, request);
  const reverse = project.shots[1]!;
  reverse.layers.splice(1, 1, { ...reverse.layers[1]!, id: crypto.randomUUID() });
  const reopened = await reopen(project);
  const preserved = structuredClone(reopened);
  expect(() => applyMusePropRevision(reopened, request, proposal.receipt.beforeDigest)).toThrow(/整组.*中场/u);
  expect(reopened).toEqual(preserved);
});

it('retains both reverse shots when one replacement would disturb a timed child attachment', () => {
  const { project, request } = propFixture(true);
  const original = structuredClone(project);
  expect(() => planMusePropRevision(project, request)).toThrow(/整组.*中场.*关联/u);
  expect(project).toEqual(original);
  const narrow = structuredClone(request);
  narrow.group!.pop();
  narrow.review.causalReview.affectedOccurrenceIds.pop();
  expect(planMusePropRevision(project, narrow).project.shots[1]).toEqual(original.shots[1]);
});

it('keeps a bound reverse-shot pair atomic and the marked grip fixed through an actual unfolding take', async () => {
  const { project, sourceId, request, v2 } = propFixture();
  const original = structuredClone(project);
  const broken = structuredClone(request);
  broken.group![1]!.grip!.point.x = -150;
  expect(() => planMusePropRevision(project, broken)).toThrow(/整组.*中场.*握点/u);
  broken.group!.pop();
  expect(() => planMusePropRevision(project, broken)).toThrow(/缩选/u);
  broken.review.causalReview.affectedOccurrenceIds.pop();
  const narrow = planMusePropRevision(project, broken);
  expect(narrow.project.shots[1]).toEqual(project.shots[1]);
  const plan = planMusePropRevision(project, request);
  expect(project).toEqual(original);
  const next = applyMusePropRevision(project, request, plan.receipt.beforeDigest).project;
  expect(next.shots[2]).toEqual(project.shots[2]);
  expect(next.shots[0]!.layers[3]).toEqual(project.shots[0]!.layers[3]);
  const opened = await reopen(next);
  expect(applyMusePropRevision(opened, request, plan.receipt.beforeDigest).project).toBe(opened);
  const report = previewMuseCausalReview(opened, opened.genesisScriptSources![0]!, request.review.causalReview);
  expect(report.unresolved).toEqual([]);
  for (const i of [0,1]) {
    const shot = opened.shots[i]!, prop = shot.layers[1]!;
    expect(prop.source).toMatchObject({ assetId: v2 });
    const scale = [];
    for (const f of [2,5,8,12]) {
      const live = evaluateShotAtTime(shot, frameTimeMs(f), opened).layers.find(row => row.id === prop.id)!;
      const at = resolveLayerContactMarkStagePoint(prop, live, prop.contactMarks![0]!);
      expect(at.x).toBeCloseTo(514);
      expect(at.y).toBeCloseTo(603);
      scale.push(live.scaleX);
    }
    expect(scale[0]).toBeLessThan(scale[2]!);
    expect(scale[3]).toBeCloseTo(1);
  }
  const undone = withdrawMusePropRevision(opened, sourceId, request.operationId);
  expect(undone.shots).toEqual(original.shots);
});

function upgraded() {
  const { project, sourceId, request, v2, v3 } = propFixture();
  const first = planMusePropRevision(project, request).project;
  const third = structuredClone(request);
  third.operationId = crypto.randomUUID();
  Object.assign(third.review, { baseVersion: 'V2', sourceAssetId: v2, replacementAssetId: v3 });
  third.review.compare.version = 'V3';
  third.review.compare.replacements[0]!.text = '交接折痕收据';
  for (const item of third.group!) item.grip!.motion!.action = 'fold';
  return { project, sourceId, first, third, request, v3 };
}

it('undoes one paired version, preserves a later face edit after reopen, and rejects a conflicting grip', async () => {
  const { project, sourceId, request, first, third } = upgraded();
  const plan = planMusePropRevision(first, third);
  const source = plan.project.genesisScriptSources![0]!;
  const previousRecord = source.propRevisions![0]!;
  expect(previewMusePropVersion(plan.project, source, previousRecord, false).shots).toEqual(first.shots);
  expect(previewMusePropVersion(plan.project, source, previousRecord, true).shots).toEqual(project.shots);
  expect(musePropVersions(plan.project, source, third.review.causalReview.sequenceId).map(row => row.status))
    .toEqual(['已采用', '已采用', '待审']);
  editorProjectStore.open('props.pandastage', first);
  try {
    editorProjectStore.editProject(() => plan.project, '双镜换件');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(first.shots);
    expect(editorProjectStore.redo()).toBe(true);
    const latest = structuredClone(editorProjectStore.getSnapshot()!.project);
    expect(latest.shots).toEqual(plan.project.shots);
    const face = latest.shots[1]!.layers[2]!.source;
    if (face.kind !== 'character') throw Error('missing scene partner');
    face.expressionId = IDS.expressionAngry;
    const reopened = await reopen(latest);
    expect(() => withdrawMusePropRevision(reopened, sourceId, request.operationId)).toThrow(/先撤回/);
    const previous = await reopen(withdrawMusePropRevision(reopened, sourceId, third.operationId));
    expect(previous.shots[1]!.layers[2]!.source).toEqual(face);
    expect(previous.shots[0]).toEqual(first.shots[0]);
    const record = previous.genesisScriptSources![0]!.withdrawnPropRevisions![0]!;
    const recovered = applyMusePropRevision(previous, record.request, record.beforeDigest).project;
    expect(recovered.shots).toEqual(reopened.shots);
    expect(recovered.genesisScriptSources![0]!.withdrawnPropRevisions).toEqual([]);
    expect(applyMusePropRevision(recovered, record.request, record.beforeDigest).project).toBe(recovered);
    recovered.shots[1]!.layers[1]!.contactMarks![0]!.start.x = -52;
    const handEdited = structuredClone(recovered);
    expect(() => withdrawMusePropRevision(recovered, sourceId, third.operationId)).toThrow(/同一握点/);
    expect(recovered).toEqual(handEdited);
  } finally { editorProjectStore.clear(); }
});

it('carries an explicitly preserved hand edit into V3 and restores that exact V2 grip', async () => {
  const { sourceId, first, third } = upgraded();
  first.shots[0]!.layers[1]!.contactMarks![0]!.start.x = -54;
  expect(() => planMusePropRevision(first, third)).toThrow(/手修/);
  const selected = third.group![0]!;
  selected.keepGripEdits = true;
  selected.grip!.point.x = -54;
  delete selected.grip!.motion;
  const next = planMusePropRevision(first, third).project;
  expect(next.shots[0]!.layers[1]!.contactMarks).toEqual(first.shots[0]!.layers[1]!.contactMarks);
  const restored = withdrawMusePropRevision(await reopen(next), sourceId, third.operationId);
  expect(restored.shots).toEqual(first.shots);
});

it('stores a finalized pair only as a separate candidate or an intentional hold', async () => {
  const { first, third, v3 } = upgraded();
  const final = editShotApproval(first, first.shots[0]!.id, 'finalize');
  expect(() => planMusePropRevision(final, third)).toThrow(/定稿/);
  const plan = planMusePropRevision(final, { ...third, reviewOnly: 'candidate' });
  if (!('projection' in plan)) throw Error('missing rehearsal');
  expect(plan.projection.shots[0]!.layers[1]!.source).toMatchObject({ assetId: v3 });
  guardFinalShots(final, plan.project);
  const opened = await reopen(plan.project);
  expect(opened.shots).toEqual(first.shots);
  expect(opened.shotFinals).toEqual(final.shotFinals);
  const hold = planMusePropRevision(final, { ...third, reviewOnly: 'retain' });
  expect(hold.project.shots).toEqual(first.shots);
  const held = hold.project.genesisScriptSources![0]!;
  const changed = structuredClone(third.review.compare);
  changed.version = 'V4';
  const status = () => musePropVersions(hold.project, held, third.review.causalReview.sequenceId, changed)[0]!;
  expect(status()).toMatchObject({ status: '主动保留', version: 'V2' });
  changed.replacements[0]!.text = '改为纸条';
  expect(status().status).toBe('依据变化，需复核');
});
