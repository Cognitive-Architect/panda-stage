import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { compareOccurrenceKeyNeighborhood, planReturnedOccurrenceRetime } from '../../src/domain/services/ShotTakeComposeService';
import { createRehearsalDraftStore } from '../../src/main/ipc/desktop-automation-rehearsal-drafts';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { RehearsalDraftSchema } from '../../src/shared/desktop-automation-rehearsal-api';
import { buildProject, IDS } from './domain/testProject';

function repeatedProp() {
  const project = buildProject();
  const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID();
  const input = { projectId: project.id, sequenceId, occurrenceId, shotId: IDS.shot, layerId: IDS.layerAsset,
    property: 'transform.offsetX' as const, keyTimeMs: 708, startMs: 500, endMs: 1001, value: 460,
    protectedRanges: [{ startMs: 0, endMs: 330 }] };
  const prop = project.shots[0]!.layers.find(layer => layer.id === input.layerId)!;
  prop.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: prop.id }, property: input.property,
    keys: [0, 500, 708, 1000].map(timeMs => ({ timeMs, value: timeMs === 708 ? 341 : 240, interpolationToNext: 'linear' })) }] };
  const activeId = crypto.randomUUID(), takeId = crypto.randomUUID();
  const shot = project.shots[0]!;
  const renamed = { ...shot, layers: shot.layers.map(layer => layer.id === input.layerId ? { ...layer, name: '第二只袋' } : layer) };
  return { input, project: ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
    shotTakes: [{ shotId: input.shotId, activeId, takes: [{ id: activeId, name: '原镜', overrides: [] },
      { id: takeId, name: '摔门', overrides: shotTakeOverrides(shot, renamed) }] }],
    editorialSequences: [{ id: sequenceId, name: '重复出场', occurrences: [crypto.randomUUID(), occurrenceId].map(id =>
      ({ id, shotId: input.shotId, sourceInMs: 0, sourceOutMs: 2000, ...(id === occurrenceId && { takeId }) })) }] }) };
}

it('keeps a return with its reviewed second appearance and protection after reopening (#2247)', async () => {
  const { project, input } = repeatedProp();
  const folder = await mkdtemp(join(tmpdir(), 'panda-return-'));
  const store = createRehearsalDraftStore(folder);
  const sessionId = crypto.randomUUID();
  const revision = () => editorProjectStore.getSnapshot()!.revision;
  const dispatch = (action: object, rehearsalDraft?: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test', rehearsalDraft,
    command: { name: 'rehearsal', session: { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! },
      action: { expectedRevision: revision(), ...action } },
  }), () => true);
  const run = (action: object, draft?: unknown) => {
    const reply = dispatch(action, draft);
    if (!reply.ok) throw Error(reply.message);
    return reply.data;
  };
  editorProjectStore.open(folder, project);
  try {
    const { setId } = run({ kind: 'occurrence-key-start', input });
    const review = { kind: 'occurrence-key-review', setId };
    const { candidateTakeId } = run({ ...review, preview: 'original' });
    const reason = '保留落点，只试晚两帧';
    const reject = { kind: 'retain', setId, candidateId: setId, returnReview: { candidateTakeId, reason } };
    expect(dispatch(reject)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const viewed = run({ ...review, preview: 'candidate' });
    expect(dispatch({ ...reject, returnReview: { reason, candidateTakeId: crypto.randomUUID() } })).toMatchObject({ ok: false });
    const draft = RehearsalDraftSchema.parse(run(reject).retainedDraft);
    expect(draft.occurrenceKeyArchive).toMatchObject({ decision: 'returned', input, baselineRevision: revision(),
      returnReview: { candidateTakeId, reason, sample: viewed.comparisonSample, originalValue: 341, layerName: '第二只袋', takeName: '摔门' } });
    expect(draft.occurrenceKeyComparison?.candidateTakeId).toBe(candidateTakeId);
    expect(dispatch({ kind: 'occurrence-key-accept', setId, candidateTakeId, confirm: true })).toMatchObject({ ok: false });
    expect(run(reject).retainedDraft).toEqual(draft);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
    await store.retain(project.id, folder, draft);
    editorProjectStore.clear();
    editorProjectStore.open(folder, structuredClone(project));
    const saved = await store.resume(project.id, folder, draft.id);
    const resume = { kind: 'resume', draftId: draft.id };
    expect(run(resume, saved)).toMatchObject({ status: 'occurrence-key-archive', archive: draft.occurrenceKeyArchive,
      currentTarget: { layerId: input.layerId, layerName: '第二只袋', takeName: '摔门', value: 341, sourceTimeMs: 708 } });
    const keysOf = (model: typeof project) => model.shots[0]!.layers.find(row => row.id === input.layerId)!
      .shotMotion!.tracks.find(track => track.property === input.property)!.keys;
    const changed = structuredClone(project);
    keysOf(changed).find(key => key.timeMs === input.keyTimeMs)!.value = 400;
    editorProjectStore.editProject(() => changed, '改动同一横移键');
    const withPin = editorProjectStore.getSnapshot()!.project;
    expect(run(resume, saved)).toMatchObject({ archive: draft.occurrenceKeyArchive,
      currentTarget: { layerName: '第二只袋', value: 341 }, previewAvailable: false });
    expect(editorProjectStore.getSnapshot()!.project).toBe(withPin);
    const shortened = structuredClone(withPin);
    const sequence = shortened.editorialSequences!.find(row => row.id === input.sequenceId)!;
    delete sequence.occurrences.find(row => row.id === input.occurrenceId)!.takeId;
    keysOf(shortened).pop();
    editorProjectStore.editProject(() => shortened, '切回原镜，删掉后一键');
    expect(run(resume, saved)).toMatchObject({ currentTarget: { layerName: '道具', value: 400, sourceTimeMs: 708 }, previewAvailable: false });
  } finally { editorProjectStore.clear(); await rm(folder, { force: true, recursive: true }); }
});

it('plans a +2 source-frame retime from a returned occurrence archive, preserves independent expressions, and rejects same-property conflicts (#2247)', () => {
  const base = buildProject();
  const sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const exprEventId = crypto.randomUUID();
  const angryExpr = base.characters[0]!.expressions![1]!;
  const input = {
    projectId: base.id, sequenceId, occurrenceId: second, shotId: IDS.shot, layerId: IDS.layerAsset,
    property: 'transform.offsetX' as const, keyTimeMs: 708, startMs: 375, endMs: 959, value: 460,
    protectedRanges: [{ startMs: 0, endMs: 330 }],
  };
  const customCurve = { bezier: { x1: 0.25, y1: 0.1, x2: 0.25, y2: 1 } };
  const project = ProjectSchema.parse({
    ...base,
    activeEditorialSequenceId: sequenceId,
    shots: base.shots.map(shot => shot.id !== IDS.shot ? shot : {
      ...shot,
      durationMs: 2500,
      layers: shot.layers.map(layer => layer.id !== IDS.layerAsset ? layer : {
        ...layer,
        name: '麻袋',
        shotMotion: {
          tracks: [{
            target: { kind: 'layer' as const, layerId: layer.id },
            property: 'transform.offsetX' as const,
            keys: [
              { timeMs: 0, value: 240, interpolationToNext: 'linear' as const },
              { timeMs: 375, value: 280, interpolationToNext: 'linear' as const },
              { timeMs: 708, value: 341, interpolationToNext: 'ease-in-out' as const, curveToNext: customCurve },
              { timeMs: 958, value: 372, interpolationToNext: 'linear' as const },
            ],
          }],
        },
      }),
      timelineEvents: [
        { id: exprEventId, type: 'expression' as const, layerId: IDS.layerChar, startMs: 542, endMs: 542, expressionId: angryExpr.id },
      ],
    }),
    editorialSequences: [{
      id: sequenceId,
      name: '试拍·两次出场',
      occurrences: [first, second].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 })),
    }],
  });

  const archivedShot = editorialClock(project).spans[1]!.shot;
  // Director independently moves the angry expression from 542ms to 458ms.
  const withExprEdit = ProjectSchema.parse({
    ...project,
    shots: project.shots.map(shot => shot.id !== IDS.shot ? shot : {
      ...shot,
      timelineEvents: shot.timelineEvents.map(event => event.id === exprEventId ? { ...event, startMs: 458, endMs: 458 } : event),
    }),
  });

  const planned = planReturnedOccurrenceRetime(withExprEdit, {
    input, archivedShot, originalValue: 341, archivedLayerName: '麻袋', deltaFrames: 2,
  });
  expect(planned.status).toBe('ready');
  if (planned.status !== 'ready') throw Error(planned.reason);
  expect(planned.input).toMatchObject({ keyTimeMs: 708, targetTimeMs: 792, value: 341, startMs: 375, endMs: 959, protectedRanges: [{ startMs: 0, endMs: 330 }] });

  const spans = editorialClock(planned.candidateProject).spans;
  const firstKeys = spans[0]!.shot.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys;
  const secondKeys = spans[1]!.shot.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys;
  // First occurrence stays untouched at 708ms; second moves to 792ms with value 341 and preserves cubic-bezier curve.
  expect(firstKeys.map(k => [k.timeMs, k.value])).toEqual([[0, 240], [375, 280], [708, 341], [958, 372]]);
  expect(secondKeys.map(k => [k.timeMs, k.value])).toEqual([[0, 240], [375, 280], [792, 341], [958, 372]]);
  expect(secondKeys[2]).toMatchObject({ timeMs: 792, value: 341, interpolationToNext: 'ease-in-out', curveToNext: customCurve });
  // Independent expression shift (542 -> 458ms) is preserved on the candidate!
  expect(spans[1]!.shot.timelineEvents.find(event => event.id === exprEventId)).toMatchObject({ startMs: 458, endMs: 458, expressionId: angryExpr.id });

  // Neighborhood comparison succeeds for retimed key and picks an actual changed output frame.
  const comparison = compareOccurrenceKeyNeighborhood(withExprEdit, planned.candidateProject, planned.input);
  expect(comparison).toBeDefined();
  expect(comparison!.originalKeys.map(k => k.sourceTimeMs)).toEqual([375, 708, 958]);
  expect(comparison!.candidateKeys.map(k => k.sourceTimeMs)).toEqual([375, 792, 958]);
  expect(comparison!.frames[1]!.sample).toMatchObject({ frame: 67, sourceTimeMs: 791 });

  // Same-property value edit conflicts instead of silently overwriting.
  const editedValue = structuredClone(withExprEdit);
  editedValue.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys[2]!.value = 400;
  expect(planReturnedOccurrenceRetime(editedValue, {
    input, archivedShot, originalValue: 341, archivedLayerName: '麻袋', deltaFrames: 2,
  })).toMatchObject({ status: 'conflict', reason: expect.stringMatching(/麻袋.*375–959/) });

  // Crossing adjacent key conflicts with exact source range.
  expect(planReturnedOccurrenceRetime(withExprEdit, {
    input, archivedShot, originalValue: 341, archivedLayerName: '麻袋', deltaFrames: 6,
  })).toMatchObject({ status: 'conflict', reason: expect.stringMatching(/麻袋.*375–958/) });

  // Overlapping protection conflicts with exact protected range.
  expect(planReturnedOccurrenceRetime(withExprEdit, {
    input: { ...input, protectedRanges: [{ startMs: 750, endMs: 900 }] },
    archivedShot, originalValue: 341, archivedLayerName: '麻袋', deltaFrames: 2,
  })).toMatchObject({ status: 'conflict', reason: expect.stringMatching(/麻袋.*750–900/) });

  // Replaced occurrence (pinned to a different take) conflicts.
  const altTakeId = crypto.randomUUID(), activeTakeId = crypto.randomUUID();
  const replaced = ProjectSchema.parse({
    ...withExprEdit,
    shotTakes: [{ shotId: IDS.shot, activeId: activeTakeId, takes: [
      { id: activeTakeId, name: '原镜', overrides: [] },
      { id: altTakeId, name: '另版', overrides: [] },
    ] }],
    editorialSequences: withExprEdit.editorialSequences!.map(seq => ({
      ...seq,
      occurrences: seq.occurrences.map(occ => occ.id === second ? { ...occ, takeId: altTakeId } : occ),
    })),
  });
  expect(planReturnedOccurrenceRetime(replaced, {
    input, archivedShot, originalValue: 341, archivedLayerName: '麻袋', deltaFrames: 2,
  })).toMatchObject({ status: 'conflict', reason: expect.stringMatching(/麻袋.*375–959/) });

  // Deleted key conflicts with exact object & source range.
  const deletedKey = structuredClone(withExprEdit);
  deletedKey.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.splice(2, 1);
  expect(planReturnedOccurrenceRetime(deletedKey, {
    input, archivedShot, originalValue: 341, archivedLayerName: '麻袋', deltaFrames: 2,
  })).toMatchObject({ status: 'conflict', reason: expect.stringMatching(/麻袋.*375–959/) });

  // Neighbor easing change conflicts with exact object & source range.
  const neighborChanged = structuredClone(withExprEdit);
  neighborChanged.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys[1]!.interpolationToNext = 'step';
  expect(planReturnedOccurrenceRetime(neighborChanged, {
    input, archivedShot, originalValue: 341, archivedLayerName: '麻袋', deltaFrames: 2,
  })).toMatchObject({ status: 'conflict', reason: expect.stringMatching(/麻袋.*375–959/) });

  // Archived image asset replacement (sha256 changed) conflicts.
  const replacedAsset = ProjectSchema.parse({
    ...withExprEdit,
    assets: withExprEdit.assets.map(asset => asset.id === IDS.assetBg ? { ...asset, sha256: 'b'.repeat(64) } : asset),
  });
  const archivedAssets = withExprEdit.assets.map(asset => asset.id === IDS.assetBg ? { ...asset, sha256: 'a'.repeat(64) } : asset);
  expect(planReturnedOccurrenceRetime(replacedAsset, {
    input, archivedShot, originalValue: 341, archivedLayerName: '麻袋', archivedAssets, deltaFrames: 2,
  })).toMatchObject({ status: 'conflict', reason: expect.stringMatching(/麻袋.*375–959/) });
});

it('continues a returned archive by +2 frames via resume, keeps historical evidence after independent expression edit, and supports accept/undo/redo/reopen (#2247)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'panda-retime-continue-'));
  const folder = join(dir, 'episode.pandastage');
  const projects = new ProjectService();
  const created = await projects.create(folder, { name: '续改测试' });
  const pngBytes = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const pngSha = createHash('sha256').update(pngBytes).digest('hex');
  const base = buildProject();
  const sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const exprEventId = crypto.randomUUID();
  const angryExpr = base.characters[0]!.expressions![1]!;
  const input = {
    projectId: created.project.id, sequenceId, occurrenceId: second, shotId: IDS.shot, layerId: IDS.layerAsset,
    property: 'transform.offsetX' as const, keyTimeMs: 708, startMs: 375, endMs: 959, value: 460,
    protectedRanges: [{ startMs: 0, endMs: 330 }],
  };
  const project = ProjectSchema.parse({
    ...base,
    id: created.project.id,
    assets: base.assets.map(asset => ({ ...asset, ...(asset.kind === 'image' && { width: 16, height: 12 }), sha256: pngSha, relativePath: 'assets/' + asset.relativePath })),
    activeEditorialSequenceId: sequenceId,
    shots: base.shots.map(shot => shot.id !== IDS.shot ? shot : {
      ...shot,
      durationMs: 2500,
      layers: shot.layers.map(layer => layer.id !== IDS.layerAsset ? layer : {
        ...layer,
        name: '麻袋',
        shotMotion: {
          tracks: [{
            target: { kind: 'layer' as const, layerId: layer.id },
            property: 'transform.offsetX' as const,
            keys: [
              { timeMs: 0, value: 240, interpolationToNext: 'linear' as const },
              { timeMs: 375, value: 280, interpolationToNext: 'linear' as const },
              { timeMs: 708, value: 341, interpolationToNext: 'linear' as const },
              { timeMs: 958, value: 372, interpolationToNext: 'linear' as const },
            ],
          }],
        },
      }),
      timelineEvents: [
        { id: exprEventId, type: 'expression' as const, layerId: IDS.layerChar, startMs: 542, endMs: 542, expressionId: angryExpr.id },
      ],
    }),
    editorialSequences: [{
      id: sequenceId, name: '两次出场',
      occurrences: [first, second].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 })),
    }],
  });
  for (const asset of project.assets) {
    await writeFile(join(folder, asset.relativePath), pngBytes);
  }
  await projects.save(folder, project);
  const opened = (await projects.openReadOnly(folder)).project;

  const store = createRehearsalDraftStore(dir);
  let sessionId = crypto.randomUUID();
  const previews: Project[] = [];
  const revision = () => editorProjectStore.getSnapshot()!.revision;
  const dispatch = (action: object, rehearsalDraft?: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test', rehearsalDraft,
    command: { name: 'rehearsal', session: { sessionId, projectId: opened.id, instanceId: editorProjectStore.getProjectInstanceId()! },
      action: { expectedRevision: revision(), ...action } },
  }), previewProject => { previews.push(previewProject); return true; });
  const run = (action: object, draft?: unknown) => {
    const reply = dispatch(action, draft);
    if (!reply.ok) throw Error(reply.message);
    return reply.data;
  };

  editorProjectStore.open(folder, opened);
  try {
    // 1. Propose 341 -> 460, review candidate, return with reason, persist draft.
    const { setId: oldSetId } = run({ kind: 'occurrence-key-start', input });
    const { candidateTakeId: oldTakeId } = run({ kind: 'occurrence-key-review', setId: oldSetId, preview: 'candidate' });
    const retained = run({ kind: 'retain', setId: oldSetId, candidateId: oldSetId,
      returnReview: { candidateTakeId: oldTakeId, reason: '袋口留空，保留原落点，只试晚两帧' } });
    const draft = RehearsalDraftSchema.parse(retained.retainedDraft);
    expect(await store.retain(opened.id, folder, draft)).toBe('stored');

    // 2. Reopen project and independently move the angry expression 542 -> 458ms.
    editorProjectStore.clear();
    editorProjectStore.open(folder, structuredClone(opened));
    sessionId = crypto.randomUUID();
    editorProjectStore.editProject(current => ProjectSchema.parse({
      ...current,
      shots: current.shots.map(shot => shot.id !== IDS.shot ? shot : {
        ...shot,
        timelineEvents: shot.timelineEvents.map(event => event.id === exprEventId ? { ...event, startMs: 458, endMs: 458 } : event),
      }),
    }), '怒吼提前两帧');
    const liveWithExpr = editorProjectStore.getSnapshot()!.project;

    // 3. Read-only resume still restores TRUE historical comparison (angry at 542ms) while reporting current target.
    const saved = await store.resume(opened.id, folder, draft.id);
    previews.length = 0;
    const inspected = run({ kind: 'resume', draftId: draft.id,
      occurrencePreview: { variant: 'candidate', sequenceId, occurrenceId: second } }, saved);
    expect(inspected, String(inspected.reason)).toMatchObject({
      status: 'occurrence-key-archive', previewAvailable: true, previewed: true,
      currentTarget: { layerName: '麻袋', sourceTimeMs: 708, value: 341 },
    });
    // Historical evidence shows yesterday's 542ms expression and 460 value, NOT today's 458ms.
    expect(editorialClock(previews.at(-1)!).spans[1]!.shot.timelineEvents.find(e => e.id === exprEventId)).toMatchObject({ startMs: 542 });
    expect(editorProjectStore.getSnapshot()!.project).toBe(liveWithExpr);

    // 4. Explicit continuation by +2 frames creates a brand new proposal (not auto-accepted, fresh setId/takeId).
    const continued = run({ kind: 'resume', draftId: draft.id,
      occurrenceContinue: { sequenceId, occurrenceId: second, deltaFrames: 2 } }, saved);
    expect(continued).toMatchObject({
      status: 'occurrence-key-proposed',
      continuedFromDraftId: draft.id,
      scope: { keyTimeMs: 708, targetTimeMs: 792, value: 341, startMs: 375, endMs: 959, protectedRanges: [{ startMs: 0, endMs: 330 }] },
    });
    expect(continued.setId).not.toBe(oldSetId);
    expect(continued.setId).not.toBe(draft.id);
    expect(editorProjectStore.getSnapshot()!.project).toBe(liveWithExpr);

    // 5. Preview and accept the new candidate.
    previews.length = 0;
    const reviewed = run({ kind: 'occurrence-key-review', setId: continued.setId, preview: 'candidate' });
    expect(reviewed).toMatchObject({ status: 'occurrence-key-reviewed', previewed: true, candidatePreviewRequested: true,
      comparisonSample: { frame: 67, sourceTimeMs: 791 } });
    expect(reviewed.candidateTakeId).not.toBe(oldTakeId);
    const previewedSecond = editorialClock(previews.at(-1)!).spans[1]!.shot;
    expect(previewedSecond.timelineEvents.find(e => e.id === exprEventId)).toMatchObject({ startMs: 458 });
    expect(previewedSecond.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.map(k => [k.timeMs, k.value]))
      .toEqual([[0, 240], [375, 280], [792, 341], [958, 372]]);

    const accepted = run({ kind: 'occurrence-key-accept', setId: continued.setId,
      candidateTakeId: reviewed.candidateTakeId, confirm: true });
    expect(accepted).toMatchObject({ status: 'occurrence-key-accepted', takeId: reviewed.candidateTakeId });
    const afterAccept = editorProjectStore.getSnapshot()!.project;
    expect(editorialClock(afterAccept).spans[0]!.shot.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.map(k => k.timeMs))
      .toEqual([0, 375, 708, 958]);
    expect(editorialClock(afterAccept).spans[1]!.shot.layers.find(row => row.id === IDS.layerAsset)!.shotMotion!.tracks[0]!.keys.map(k => [k.timeMs, k.value]))
      .toEqual([[0, 240], [375, 280], [792, 341], [958, 372]]);
    expect(editorialClock(afterAccept).spans[1]!.shot.timelineEvents.find(e => e.id === exprEventId)).toMatchObject({ startMs: 458 });

    // 6. Single undo restores liveWithExpr; single redo restores afterAccept.
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(liveWithExpr);
    expect(editorProjectStore.redo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(afterAccept);

    // 7. Re-continuing the old returned archive now conflicts cleanly (occurrence replaced / key moved).
    expect(run({ kind: 'resume', draftId: draft.id,
      occurrenceContinue: { sequenceId, occurrenceId: second, deltaFrames: 2 } }, saved))
      .toMatchObject({ status: 'conflict' });
    // Combining occurrencePreview and occurrenceContinue is rejected by schema.
    expect(() => DesktopAutomationRendererRequestSchema.parse({
      requestId: crypto.randomUUID(), sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session: { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! },
        action: { kind: 'resume', draftId: draft.id, expectedRevision: revision(),
          occurrencePreview: { variant: 'original', sequenceId, occurrenceId: second },
          occurrenceContinue: { sequenceId, occurrenceId: second, deltaFrames: 2 } } },
    })).toThrow();
    // Accepted (non-returned) archive cannot be continued via occurrenceContinue.
    const acceptedDraft = RehearsalDraftSchema.parse(accepted.retainedDraft);
    expect(dispatch({ kind: 'resume', draftId: acceptedDraft.id,
      occurrenceContinue: { sequenceId, occurrenceId: second, deltaFrames: 2 } }, acceptedDraft))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

    // 8. Save/reopen preserves accepted state and allows further rework on 792ms.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(afterAccept)));
    editorProjectStore.clear();
    editorProjectStore.open(folder, reopened);
    sessionId = crypto.randomUUID();
    const followUp = run({ kind: 'occurrence-key-start', input: {
      projectId: reopened.id, sequenceId, occurrenceId: second, shotId: IDS.shot, layerId: IDS.layerAsset,
      property: 'transform.offsetX', keyTimeMs: 792, targetTimeMs: 833, startMs: 375, endMs: 959, value: 341,
      protectedRanges: [{ startMs: 0, endMs: 330 }],
    } });
    expect(followUp).toMatchObject({ status: 'occurrence-key-proposed' });

    // 9. Continuing from a returned archive still works even when old comparison preview is unavailable (e.g. missing frozen media).
    editorProjectStore.clear();
    editorProjectStore.open(folder, structuredClone(liveWithExpr));
    sessionId = crypto.randomUUID();
    const unpreviewable = { ...saved, missingImageIds: [IDS.assetBg] };
    expect(run({ kind: 'resume', draftId: draft.id }, unpreviewable)).toMatchObject({
      status: 'occurrence-key-archive', previewAvailable: false,
      currentTarget: { layerName: '麻袋', sourceTimeMs: 708, value: 341 },
    });
    expect(run({ kind: 'resume', draftId: draft.id,
      occurrenceContinue: { sequenceId, occurrenceId: second, deltaFrames: 2 } }, unpreviewable))
      .toMatchObject({ status: 'occurrence-key-proposed', scope: { keyTimeMs: 708, targetTimeMs: 792, value: 341 } });
  } finally {
    editorProjectStore.clear();
    await rm(dir, { force: true, recursive: true });
  }
});
