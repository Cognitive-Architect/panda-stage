import { afterEach, expect, it } from 'vitest';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { ProjectSchema } from '../../src/domain';
import { editReviewMarks, reviewPosition, intentionalOcclusionStatus, recordRetainedOcclusionPicture, locateRetainedReviewPicture, matchingIntentionalOcclusion } from '../../src/domain/services/ReviewMarkService';
import { queryDesktopProject } from '../../src/renderer/shell/desktopAutomationQuery';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

const drawing = { action: 'add' as const, timeMs: 125, layerId: IDS.layerAsset, tool: 'ellipse' as const,
  points: [{ x: 420, y: 480 }, { x: 560, y: 670 }] };
afterEach(() => editorProjectStore.clear());

it('recalls the original landing after an artist moves the prop and never adopts a lookalike', () => {
  const original = buildProject();
  const annotated = editReviewMarks(original, IDS.shot, drawing);
  const shot = annotated.shots[0]!;
  const mark = shot.reviewMarks![0]!;
  expect(mark.target).toMatchObject({ layerId: IDS.layerAsset, position: { x: 500, y: 600 } });
  expect(original.shots[0]!.reviewMarks).toBeUndefined();
  const after = ProjectSchema.parse(JSON.parse(JSON.stringify(annotated)));
  const bag = after.shots[0]!.layers.find(l => l.id === IDS.layerAsset)!;
  bag.x += 36;
  bag.name = '改过的麻袋';
  const current = editReviewMarks(after, IDS.shot, { action: 'text', id: mark.id, text: '  别动落点  ' });
  editorProjectStore.open('D:/example/test.pandastage', current);
  const target = { kind: 'review-marks' as const, shotId: IDS.shot, fromMs: 125, toMs: 167 };
  DesktopAutomationSocketCommandSchema.parse({ name: 'query', target });
  expect(queryDesktopProject(crypto.randomUUID(), target)).toMatchObject({ ok: true, data: {
    total: 1, items: [{ text: '别动落点', frame: 3, points: drawing.points, current: { x: 536, y: 600 }, moved: true }],
  } });
  expect(queryDesktopProject(crypto.randomUUID(), { ...target, fromMs: 167, toMs: 240 })).toMatchObject({ data: { total: 0 } });
  bag.id = crypto.randomUUID();
  bag.name = mark.target!.name;
  expect(reviewPosition(after, after.shots[0]!, mark)).toMatchObject({ current: null, status: 'missing' });
  const cleaned = editReviewMarks(current, IDS.shot, { action: 'remove', id: mark.id });
  expect(cleaned.shots[0]!.reviewMarks).toBeUndefined();
  editorProjectStore.updateProject(cleaned, '移除批注');
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.reviewMarks![0]!.text).toBe('别动落点');
});

it('attaches a range without moving its reference frame and ignores a click or stale edit', () => {
  const project = buildProject();
  expect(editReviewMarks(project, IDS.shot, { ...drawing, points: [drawing.points[0]!, drawing.points[0]!] })).toBe(project);
  const marked = editReviewMarks(project, IDS.shot, { ...drawing, tool: 'arrow', range: { startMs: 0, endMs: 500 } });
  const mark = marked.shots[0]!.reviewMarks![0]!;
  expect(mark).toMatchObject({ timeMs: 125, range: { startMs: 0, endMs: 500 } });
  expect(editReviewMarks(marked, IDS.shot, { action: 'remove', id: crypto.randomUUID() })).toBe(marked);
  expect(editReviewMarks(marked, IDS.shot, { action: 'text', id: mark.id, text: ' ' })).toBe(marked);
});


it('keeps occurrence-specific intentional notes as historical authored registrations and rechecks changed frames', () => {
  const base = buildProject();
  const sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...base,
    assets: base.assets.map(asset => ({ ...asset, sha256: 'b'.repeat(64) })),
    shots: base.shots.map(shot => ({ ...shot, layers: shot.layers.filter(layer => layer.id !== IDS.layerChar) })),
    editorialSequences: [{ id: sequenceId, name: '重复出场', occurrences: [first, second].map(id =>
      ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })) }], activeEditorialSequenceId: sequenceId,
  });
  const ref = { ...drawing, occurrence: { sequenceId, occurrenceId: second }, range: { startMs: 83, endMs: 168 } };
  const marked = editReviewMarks(project, IDS.shot, ref);
  const markId = marked.shots[0]!.reviewMarks![0]!.id;
  editorProjectStore.open('D:/intent-note.pandastage', marked);
  const sessionId = crypto.randomUUID(), revision = editorProjectStore.getSnapshot()!.revision;
  const command = { name: 'review.mark.occlusion-note', shotId: IDS.shot, markId, confirm: true,
    session: { sessionId, projectId: marked.id, instanceId: editorProjectStore.getProjectInstanceId() }, expectedRevision: revision };
  const call = () => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    appVersion: 'test', requestId: crypto.randomUUID(), deadlineMs: Date.now() + 5000, sessionId, command,
  }), () => false);
  expect(call()).toMatchObject({ ok: true, data: { markId } });
  expect(call()).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  const noted = editorProjectStore.getSnapshot()!.project;
  expect(queryDesktopProject(sessionId,{kind:'review-marks',shotId:IDS.shot})).toMatchObject({
    ok:true,data:{items:[{id:markId,occlusionIntentStatus:[{frame:2,status:'registration-unchanged'},
      {frame:3,status:'registration-unchanged'},{frame:4,status:'registration-unchanged'}]}]},
  });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.reviewMarks![0]!.intentionalOcclusion).toBeUndefined();
  const loaded = ProjectSchema.parse(JSON.parse(JSON.stringify(noted)));
  const shot = loaded.shots[0]!, mark = shot.reviewMarks![0]!;
  expect(mark.occurrence?.occurrenceId).toBe(second);
  expect(shot.layers).toEqual(marked.shots[0]!.layers);
  expect(intentionalOcclusionStatus(loaded, shot, mark)).toEqual([2,3,4].map(frame => ({frame,pixelEvidence:'unknown',status:'registration-unchanged'})));
  const unrelated = ProjectSchema.parse({ ...loaded, editorialSequences: loaded.editorialSequences!.map(sequence =>
    ({ ...sequence, occurrences: sequence.occurrences.map(row => row.id === first ? { ...row, sourceOutMs: 900 } : row) })) });
  expect(intentionalOcclusionStatus(unrelated, unrelated.shots[0]!, mark)).toEqual(intentionalOcclusionStatus(loaded, shot, mark));
  const localChange = ProjectSchema.parse({ ...loaded, shots: loaded.shots.map(row => ({ ...row, timelineEvents: [
    { id: crypto.randomUUID(), layerId: IDS.layerAsset, type: 'move', startMs: 125, endMs: 167, from: { x: 0, y: 0 }, to: { x: 8, y: 0 }, easing: 'linear' },
  ] })) });
  expect(intentionalOcclusionStatus(localChange, localChange.shots[0]!, mark)).toEqual([
    {frame:2,pixelEvidence:'unknown',status:'registration-unchanged'},{frame:3,pixelEvidence:'unknown',status:'needs-review'},{frame:4,pixelEvidence:'unknown',status:'needs-review'},
  ]);
  const changed = ProjectSchema.parse({ ...loaded, shots: loaded.shots.map(row => ({ ...row,
    layers: row.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: layer.x + 8 } : layer) })) });
  expect(intentionalOcclusionStatus(changed, changed.shots[0]!, mark)?.every(row => row.status === 'needs-review')).toBe(true);
  expect(changed.shots[0]!.reviewMarks![0]!.intentionalOcclusion).toEqual(mark.intentionalOcclusion);
  expect(mark.intentionalOcclusion?.[0]).toMatchObject({ pixelEvidence: 'unknown', authoring: {
    occurrence: { sequenceId, occurrenceId: second, sourceInMs: 0, sourceOutMs: 1000 },
    target: { layerId: IDS.layerAsset }, points: drawing.points, range: ref.range,
  } });
  const offGrid = editReviewMarks(project, IDS.shot, { ...drawing, timeMs: 120, occurrence: ref.occurrence });
  const offMark = offGrid.shots[0]!.reviewMarks![0]!;
  const offNote = editReviewMarks(offGrid, IDS.shot, { action: 'recognize-occlusion', id: offMark.id });
  expect(offNote.shots[0]!.reviewMarks![0]!.intentionalOcclusion?.[0]?.frames.map(row => row.frame)).toEqual([3]);
  const longer = ProjectSchema.parse({ ...project,
    editorialSequences: project.editorialSequences!.map(sequence => ({ ...sequence,
      occurrences: sequence.occurrences.map(row => ({ ...row, sourceOutMs: 1040 })) })) });
  const fullRange = editReviewMarks(longer, IDS.shot, { ...drawing, range: { startMs: 1, endMs: 1001 }, occurrence: ref.occurrence });
  const fullMark = fullRange.shots[0]!.reviewMarks![0]!;
  const fullNote = editReviewMarks(fullRange, IDS.shot, { action: 'recognize-occlusion', id: fullMark.id });
  expect(fullNote.shots[0]!.reviewMarks![0]!.intentionalOcclusion?.[0]?.frames.length).toBe(24);
  const retargeted = editReviewMarks(loaded, IDS.shot, { action: 'target', id: mark.id, layerId: IDS.layerBg });
  const retargetMark = retargeted.shots[0]!.reviewMarks![0]!;
  expect(retargetMark.target?.layerId).toBe(IDS.layerBg);
  expect(retargetMark.intentionalOcclusion?.[0]?.authoring.target.layerId).toBe(IDS.layerAsset);
  expect(intentionalOcclusionStatus(retargeted, retargeted.shots[0]!, retargetMark)?.every(row => row.status === 'needs-review')).toBe(true);
  const notedAgain = editReviewMarks(retargeted, IDS.shot, { action: 'recognize-occlusion', id: mark.id });
  expect(notedAgain.shots[0]!.reviewMarks![0]!.intentionalOcclusion?.map(row => row.authoring.target.layerId)).toEqual([IDS.layerAsset, IDS.layerBg]);
  const unsupported = ProjectSchema.parse({ ...loaded, assets: loaded.assets.map(asset => ({ ...asset, sha256: undefined })) });
  expect(intentionalOcclusionStatus(unsupported, unsupported.shots[0]!, mark)?.every(row => row.status === 'unknown')).toBe(true);
});

it('associates retained output ROI with exact current source appearance; keeps unrelated remote layer edits but not entering ROI', () => {
  const base = buildProject();
  const sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const extraLayer = crypto.randomUUID();
  const fixture = ProjectSchema.parse({ ...base, assets: base.assets.map(asset => asset.kind === 'image'
    ? { ...asset, sha256: 'b'.repeat(64), width: 4, height: 4 } : asset),
    shots: [{ ...base.shots[0]!, backgroundLayerId: null, timelineEvents: [], dialogues: [], layers: [
      ...base.shots[0]!.layers.slice(0, 2).map(layer => ({ ...layer, x: 102, y: 102 })),
      { ...base.shots[0]!.layers[1]!, id: extraLayer, x: 1000, y: 1000 },
    ] }],
    editorialSequences: [{ id: sequenceId, name: '重复出镜', occurrences: [first, second].map(id =>
      ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })) }], activeEditorialSequenceId: sequenceId,
  });
  const picture = { jobId: crypto.randomUUID(), projectId: fixture.id, shotId: IDS.shot, sequenceId, occurrenceId: second,
    candidateId: crypto.randomUUID(), candidateVersion: 1, revision: 3, frame: 27, timeMs: 1125, sourceTimeMs: 125,
    subjectLayerId: IDS.layerBg, occluderLayerId: IDS.layerAsset, region: { x: 100, y: 100, width: 4, height: 4 },
    pngSha256: 'a'.repeat(64), coveredPixels: 13, exposedPixels: 1, unknownPixels: 2 };
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(recordRetainedOcclusionPicture(fixture, picture))));
  const mark = saved.shots[0]!.reviewMarks![0]!;
  expect(mark.intentionalOcclusion?.[0]).toMatchObject({ pixelEvidence: 'unknown', retainedPicture: picture });
  const read = (project: typeof saved) => intentionalOcclusionStatus(project, project.shots[0]!, mark);
  expect(read(saved)).toEqual([{ frame: 3, pixelEvidence: 'unknown', status: 'registration-unchanged', historicalPicture: picture }]);
  const move = (project: typeof saved, layerId: string, x: number) => ProjectSchema.parse({ ...project, shots: project.shots.map(shot =>
    ({ ...shot, layers: shot.layers.map(layer => layer.id === layerId ? { ...layer, x } : layer) })) });
  expect(read(move(saved, extraLayer, 1200))).toEqual(read(saved));
  const caption = { id: crypto.randomUUID(), text: '遮挡眼睛', startMs: 1125, endMs: 1167, anchorY: 0.1 };
  const withSubtitle = (startMs: number, endMs: number) => ProjectSchema.parse({ ...saved,
    editorialSequences: saved.editorialSequences!.map(sequence => ({ ...sequence,
      subtitleCues: [{ ...caption, startMs, endMs }] })) });
  const unverified = [{ frame: 3, pixelEvidence: 'unknown', status: 'unknown', historicalPicture: picture }];
  expect(read(withSubtitle(1125, 1167))).toEqual(unverified);
  expect(read(withSubtitle(125, 167))).toEqual(read(saved)); // another appearance of the same shot
  expect(read(withSubtitle(1167, 1208))).toEqual(read(saved));
  const line = { id: crypto.randomUUID(), text: '遮挡眼睛', speakerType: 'narrator',
    subtitleStyleId: IDS.subtitle, subtitleAnchorY: 0.1, startMs: 125, endMs: 167 };
  const withDialogue = (startMs: number, endMs: number) => ProjectSchema.parse({ ...saved,
    shots: saved.shots.map(shot => ({ ...shot, dialogues: [{ ...line, startMs, endMs }] })) });
  expect(read(withDialogue(125, 167))).toEqual(unverified);
  expect(read(withDialogue(167, 208))).toEqual(read(saved));
  const withShake = (startMs: number, endMs: number, layerId: string = IDS.layerAsset, amplitude = 4) => ProjectSchema.parse({ ...saved,
    shots: saved.shots.map(shot => ({ ...shot, timelineEvents: [{ id: crypto.randomUUID(), layerId,
      type: 'shake', startMs, endMs, amplitudeX: amplitude, amplitudeY: amplitude, frequencyHz: 1 }] })) });
  expect(read(withShake(125, 167))).toEqual(unverified);
  expect(read(withShake(167, 208))).toEqual(read(saved));
  expect(read(withShake(125, 167, extraLayer))).toEqual(read(saved));
  expect(read(withShake(125, 167, extraLayer, 1000))).toEqual(unverified);
  expect(withSubtitle(1125, 1167).shots[0]!.reviewMarks![0]!.intentionalOcclusion).toEqual(mark.intentionalOcclusion);

  const overlapping = ProjectSchema.parse({ ...saved, shots: saved.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === extraLayer ? { ...layer, x: 102, y: 102 } : layer) })) });
  expect(read(overlapping)?.[0]?.status).toBe('needs-review');
  expect(read(move(saved, IDS.layerAsset, 106))?.[0]?.status).toBe('needs-review');
  expect(() => recordRetainedOcclusionPicture(fixture, { ...picture, occurrenceId: first })).toThrow();
  expect(fixture.shots[0]!.reviewMarks).toBeUndefined();
  const fork = editShotTake(fixture, IDS.shot, { kind: 'fork', name: '另一演法' });
  const takeSet = fork.shotTakes!.find(row => row.shotId === IDS.shot)!;
  const inactive = takeSet.takes.find(row => row.id !== takeSet.activeId)!;
  const pinned = ProjectSchema.parse({ ...fork, editorialSequences: fork.editorialSequences!.map(sequence => ({ ...sequence,
    occurrences: sequence.occurrences.map(occurrence => occurrence.id === second ? { ...occurrence, takeId: inactive.id } : occurrence) })) });
  const alternate = recordRetainedOcclusionPicture(pinned, { ...picture, takeId: inactive.id });
  expect(alternate.shots[0]!.reviewMarks?.[0]?.intentionalOcclusion?.[0]?.retainedPicture?.takeId).toBe(inactive.id);
  expect(() => recordRetainedOcclusionPicture(pinned, { ...picture, takeId: takeSet.activeId })).toThrow();
});

it('links the real problem frame without accepting it and recognizes only the identical later occlusion evidence', () => {
  const base = buildProject();
  const sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...base, assets: base.assets.map(asset => asset.kind === 'image'
    ? { ...asset, sha256: 'b'.repeat(64), width: 4, height: 4 } : asset),
    shots: [{ ...base.shots[0]!, backgroundLayerId: null, timelineEvents: [], dialogues: [], layers: base.shots[0]!.layers.slice(0, 2)
      .map(layer => ({ ...layer, x: 102, y: 102 })) }],
    editorialSequences: [{ id: sequenceId, name: '重复出场', occurrences: [first, second].map(id =>
      ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })) }], activeEditorialSequenceId: sequenceId,
  });
  const picture = { jobId: crypto.randomUUID(), projectId: project.id, shotId: IDS.shot, sequenceId, occurrenceId: second,
    candidateId: crypto.randomUUID(), candidateVersion: 1, revision: 3, frame: 27, timeMs: 1125, sourceTimeMs: 125,
    subjectLayerId: IDS.layerBg, occluderLayerId: IDS.layerAsset, regionKind: 'eye' as const,
    region: { x: 100, y: 100, width: 4, height: 4 }, pngSha256: 'a'.repeat(64), coveredPixels: 16, exposedPixels: 0, unknownPixels: 0 };
  const problem = recordRetainedOcclusionPicture(project, picture, 'problem');
  const mark = problem.shots[0]!.reviewMarks![0]!;
  expect(mark.retainedProblem?.retainedPicture).toEqual(picture);
  expect(mark.intentionalOcclusion).toBeUndefined();
  expect(locateRetainedReviewPicture(problem, picture)).toMatchObject({ sourceTimeMs: 125, occurrenceId: second,
    frame: 27, sourceEditable: false, targets: [{ layerId: IDS.layerBg }, { layerId: IDS.layerAsset }] });
  expect(matchingIntentionalOcclusion(problem, picture)).toBeUndefined();
  const accepted = recordRetainedOcclusionPicture(problem, picture);
  expect(accepted.shots[0]!.reviewMarks).toHaveLength(1);
  const again = { ...picture, candidateId: crypto.randomUUID(), candidateVersion: 2, revision: 8, jobId: crypto.randomUUID() };
  expect(matchingIntentionalOcclusion(accepted, again)).toBe(mark.id);
  for (const mismatch of [{ occurrenceId: first }, { frame: 28, timeMs: 1167, sourceTimeMs: 167 },
    { region: { ...picture.region, x: 101 } }, { occluderLayerId: IDS.layerBg, subjectLayerId: IDS.layerAsset },
    { pngSha256: 'c'.repeat(64) }, { unknownPixels: 1, coveredPixels: 15 }]) {
    expect(matchingIntentionalOcclusion(accepted, { ...again, ...mismatch })).toBeUndefined();
  }
  const changed = ProjectSchema.parse({ ...accepted, shots: accepted.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 104 } : layer) })) });
  expect(matchingIntentionalOcclusion(changed, again)).toBeUndefined();
  // Explicit interval is half-open. A fresh, fully measured frame in it
  // need not have identical PNG bytes to the anchor; outside the range and
  // changed native inputs can never inherit the author's intention.
  const ranged = editReviewMarks(project, IDS.shot, { action: 'add', timeMs: 125, range: { startMs: 125, endMs: 251 },
    tool: 'box', points: [{ x: 100, y: 100 }, { x: 104, y: 104 }], layerId: IDS.layerBg, camera: true,
    occurrence: { sequenceId, occurrenceId: second } });
  const rangedNote = recordRetainedOcclusionPicture(ranged, picture);
  const otherFrame = { ...again, frame: 30, timeMs: 1250, sourceTimeMs: 250, pngSha256: 'e'.repeat(64), coveredPixels: 15, exposedPixels: 1 };
  expect(matchingIntentionalOcclusion(rangedNote, otherFrame)).toBe(rangedNote.shots[0]!.reviewMarks![0]!.id);
  expect(matchingIntentionalOcclusion(rangedNote, { ...otherFrame, frame: 33, timeMs: 1375, sourceTimeMs: 375 })).toBeUndefined();
  expect(accepted.shots[0]!.layers).toEqual(project.shots[0]!.layers);
  expect(project.shots[0]!.reviewMarks).toBeUndefined();
});
