import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CharacterMotionService,
  CharacterService,
  LayerService,
  ProjectSchema,
  characterCompositeKeyEasing,
  characterCompositeKeyTimes,
  characterMotionValues,
  evaluateShotAtTime,
  projectShotDialogueVisual,
  resolveLayerVisualParts,
  duplicateCharacterActionForInstance, upsertCharacterActionEvent, frameTimeMs, suggestCharacterMotionMapping,
  applyCharacterActionEventSourceMapping, calibrateCharacterActionInstancePivot,
  type LayeredCharacterAction, type FlaGraphicDefinition,
} from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { ProjectService } from '../../src/main/services/ProjectService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { CharacterMotionGesture } from '../../src/renderer/features/canvas/characterMotionGesture';
import { buildEditorTemporalCanvasModel } from '../../src/renderer/features/canvas/editorTemporalCanvasModel';
import { buildProductPreviewImagePlan } from '../../src/renderer/shell/productPreviewModel';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from '../unit/domain/testProject';
import { adaptiveCharacterOf, buildBoneFixture } from '../helpers/boneTreeFixtures';
import { prepareMotionMapping } from '../../src/renderer/shell/desktopAutomationPartMotion';
import { editShotTake, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { editorialClock, editorialView } from '../../src/domain/selectors/editorialClock';
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';

describe('Character Motion authoring integration', () => {
  it('keeps shared Definition playback and the second instance intact through author/Undo/Redo', () => {
    const fixture = characterPartAnimationFixture();
    const placed = new LayerService().createFromAdaptiveCharacter(fixture.project, IDS.shot, fixture.characterId, { x: 400, y: 400 });
    const editor = new EditorProjectStore(); editor.open('D:/test-motion-integration', placed.project);
    const before = editor.getSnapshot()!.project;
    const visual = (layerId: string, timeMs: number) => {
      const project = editor.getSnapshot()!.project, shot = project.shots[0]!;
      return resolveLayerVisualParts(project, shot, evaluateShotAtTime(shot, timeMs, project).layers.find(l => l.id === layerId)!, timeMs);
    };
    const secondVisual = visual(placed.layer.id, 500);
    new CharacterMotionGesture(editor, { shotId: IDS.shot, layerId: fixture.layerId, partId: fixture.graphicPartId, timeMs: 500, autoKey: true }, () => true).commit({ 'transform.rotationDeg': 90 });
    const after = editor.getSnapshot()!.project;
    expect(after.animations).toEqual(before.animations);
    expect(after.characters).toEqual(before.characters);
    expect(after.shots[0]!.layers.find(l => l.id === placed.layer.id)).toEqual(before.shots[0]!.layers.find(l => l.id === placed.layer.id));
    expect(visual(placed.layer.id, 500)).toEqual(secondVisual);
    expect([0, 250, 500].map(time => visual(fixture.layerId, time).parts[1]!.flaGraphic!.frameOrdinal)).toEqual([0, 1, 2]);
    const authoredVisual = visual(fixture.layerId, 500);
    expect(authoredVisual.parts[1]!.imageTransform!.a).toBeCloseTo(0);
    editor.undo(); expect(editor.getSnapshot()!.project).toEqual(before);
    editor.redo(); expect(editor.getSnapshot()!.project).toEqual(after);
    expect(visual(fixture.layerId, 500)).toEqual(authoredVisual);
  });

  it('completes 3-Part ~3s UAT authoring flow (multi-key batch shift, copy/paste, easing, Undo/Redo, Save/Reopen, Stage/Preview/Export agreement) (#1131)', async () => {
    const initial = graphicFaceProject();
    const definition = initial.animations[0] as FlaGraphicDefinition;
    definition.source.sourceFps = 4;
    definition.durationMs = 1000;
    definition.frames = definition.frames.map((frame, index) => ({ ...frame, startMs: index * 250, durationMs: 250 }));
    const baseParts = adaptivePartsFixture(IDS.assetChar);
    const parts = [
      { ...baseParts[0]!, displayName: '右手' },
      {
        ...baseParts[1]!,
        displayName: '头',
        assetId: undefined,
        imageMapping: undefined,
        visualSource: { kind: 'fla-graphic' as const, animationId: FACE_GRAPHIC_ID },
      },
      { ...baseParts[2]!, displayName: '左手' },
    ];
    const withChar = new CharacterService().createAdaptiveParts(ProjectSchema.parse(initial), {
      name: 'V1 Three Part Character',
      sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      parts,
    });
    const characterId = withChar.characters.at(-1)!.id;
    const firstLayer = new LayerService().createFromAdaptiveCharacter(withChar, IDS.shot, characterId, { x: 800, y: 500 });
    const secondLayer = new LayerService().createFromAdaptiveCharacter(firstLayer.project, IDS.shot, characterId, { x: 1300, y: 500 });
    const [rightHandId, headId, leftHandId] = parts.map((p) => p.partId) as [string, string, string];

    const editor = new EditorProjectStore();
    editor.open('D:/test-v1-uat-3s', secondLayer.project);
    const motion = new CharacterMotionService();
    const layerId = firstLayer.layer.id;
    const layerOf = (project = editor.getSnapshot()!.project, targetLayerId = layerId) =>
      project.shots[0]!.layers.find((l) => l.id === targetLayerId)!;

    // 1. Auto-key 500ms pose on Right Hand + Head + Left Hand; copy/paste hold at 1500ms; return at 2500ms; stray key at 2000ms.
    new CharacterMotionGesture(editor, { shotId: IDS.shot, layerId, partId: rightHandId, timeMs: 500, autoKey: true }, () => true)
      .commit({ 'transform.offsetX': 25, 'transform.offsetY': -40, 'transform.rotationDeg': -45 });
    new CharacterMotionGesture(editor, { shotId: IDS.shot, layerId, partId: headId, timeMs: 500, autoKey: true }, () => true)
      .commit({ 'transform.rotationDeg': 18 });
    new CharacterMotionGesture(editor, { shotId: IDS.shot, layerId, partId: leftHandId, timeMs: 500, autoKey: true }, () => true)
      .commit({ 'transform.offsetY': 12 });

    const pose500 = characterMotionValues(editor.getSnapshot()!.project, { shotId: IDS.shot, layerId, partId: rightHandId, timeMs: 500, autoKey: true });
    editor.updateProject(motion.pasteCompositePose(editor.getSnapshot()!.project, { shotId: IDS.shot, layerId, partId: rightHandId, targetTimeMs: 1500, pose: pose500 }), 'Paste hold');
    editor.updateProject(motion.apply(editor.getSnapshot()!.project, { shotId: IDS.shot, layerId, partId: rightHandId, timeMs: 2500, autoKey: true }, { 'transform.offsetX': 0, 'transform.offsetY': 0, 'transform.rotationDeg': 0 }), 'Return hand');
    editor.updateProject(motion.apply(editor.getSnapshot()!.project, { shotId: IDS.shot, layerId, partId: rightHandId, timeMs: 2000, autoKey: true }, { 'transform.offsetX': 99 }), 'Mistake key');
    editor.updateProject(motion.deleteCompositeKey(editor.getSnapshot()!.project, { shotId: IDS.shot, layerId, partId: rightHandId, timeMs: 2000 }), 'Delete mistake');

    // 2. Batch shift [500, 1500] by +250ms -> [750, 1750] as ONE History command, then tune easing.
    const beforeBatch = editor.getSnapshot()!.project;
    editor.updateProject(motion.retimeCompositeKeys(beforeBatch, { shotId: IDS.shot, layerId, partId: rightHandId, fromTimesMs: [500, 1500], deltaMs: 250 }), 'Batch shift');
    expect(characterCompositeKeyTimes(layerOf(), rightHandId)).toEqual([0, 750, 1750, 2500]);
    editor.updateProject(motion.setCompositeKeyEasing(editor.getSnapshot()!.project, { shotId: IDS.shot, layerId, partId: rightHandId, timeMs: 750, interpolationToNext: 'ease-in-out' }), 'Set easing');
    expect(characterCompositeKeyEasing(layerOf(), rightHandId, 750)).toBe('ease-in-out');

    // Undo / Redo easing + batch shift.
    const afterAll = editor.getSnapshot()!.project;
    editor.undo();
    editor.undo();
    expect(editor.getSnapshot()!.project).toEqual(beforeBatch);
    editor.redo();
    editor.redo();
    expect(editor.getSnapshot()!.project).toEqual(afterAll);
    expect(layerOf(afterAll, secondLayer.layer.id)).toEqual(secondLayer.layer);

    // 3. Minimal Save / Reopen / Editor Stage / Product Preview / Export agreement.
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'panda-v103-uat-'));
    try {
      const root = path.join(tempDir, 'uat.pandastage');
      await mkdir(root);
      await writeFile(path.join(root, 'project.json'), JSON.stringify(secondLayer.project));
      await new ProjectService().save(root, afterAll, 1);
      const reopened = (await new ProjectService().open(root)).project;
      expect(reopened).toEqual(afterAll);

      const shot = reopened.shots[0]!;
      const readyAssets = new Set(reopened.assets.map((asset) => asset.id));
      const assetUrls = Object.fromEntries(reopened.assets.map((asset) => [asset.id, `test:${asset.id}`]));
      for (const sampleTimeMs of [0, 500, 750, 1250, 1750, 2500]) {
        const editorModel = buildEditorTemporalCanvasModel({
          project: reopened,
          shot,
          currentTimeMs: sampleTimeMs,
          readyAssetIds: readyAssets,
          previousVisuals: new Map(),
        });
        const previewShot = projectShotDialogueVisual(reopened, shot, evaluateShotAtTime(shot, sampleTimeMs, reopened), null);
        expect(() => buildProductPreviewImagePlan(reopened, shot, previewShot)).not.toThrow();
        const previewModel = buildStageRenderModel(reopened, previewShot, assetUrls);
        const exportModel = buildStageRenderModel(reopened, evaluateExportShotAtTime(reopened, shot, sampleTimeMs), assetUrls);
        expect(previewModel.layers.map((l) => l.visual)).toEqual(editorModel.stageModel.layers.map((l) => l.visual));
        expect(exportModel.layers.map((l) => l.visual)).toEqual(previewModel.layers.map((l) => l.visual));
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

it('borrows selected gait frames and a separately edited stop occurrence without changing the originals across Save/Reopen', async () => {
  const f = buildBoneFixture(3);
  const [foot, cuff, missing] = f.partIds;
  const track = (partId: string, property: 'transform.offsetX' | 'transform.rotationDeg', value: number) => ({
    partId, property, keys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
      { timeMs: frameTimeMs(10), value, interpolationToNext: 'linear' as const },
      { timeMs: frameTimeMs(partId === missing ? 20 : 14), value, interpolationToNext: 'step' as const },
    ],
  });
  const walk: LayeredCharacterAction = {
    id: crypto.randomUUID(), name: 'Walk 20F', kind: 'layered',
    tracks: [track(foot!, 'transform.offsetX', 20), track(cuff!, 'transform.rotationDeg', 10),
      track(missing!, 'transform.offsetX', 5)],
  };
  const sourceProject = ProjectSchema.parse({ ...f.project, characters: f.project.characters.map(c =>
    c.id === f.characterId ? { ...c, actions: [walk] } : c) });
  const first = upsertCharacterActionEvent(sourceProject, f.shotId, f.layerId,
    { actionId: walk.id, startMs: 0, endMs: frameTimeMs(20) });
  const second = upsertCharacterActionEvent(first, f.shotId, f.layerId,
    { actionId: walk.id, startMs: frameTimeMs(24), endMs: frameTimeMs(44) });
  const address = { shotId: f.shotId, layerId: f.layerId, eventId: second.shots[0]!.timelineEvents.at(-1)!.id };
  const copied = duplicateCharacterActionForInstance(second, address);
  const source = adaptiveCharacterOf(copied.project, f.characterId);
  const stop = ProjectSchema.parse({ ...copied.project, characters: copied.project.characters.map(c => c.id === source.id ? {
    ...source, actions: source.actions!.map(action => action.id !== copied.actionId || !('kind' in action) ? action : {
      ...action, tracks: [track(foot!, 'transform.offsetX', 7), ...action.tracks.slice(1)],
    }),
  } : c) });
  const stopAuthored = applyCharacterActionEventSourceMapping(
    calibrateCharacterActionInstancePivot(stop, address, cuff!, { x: 12, y: -4 }), address,
    { sourceStartMs: frameTimeMs(12), sourceEndMs: frameTimeMs(20) });
  const targetFoot = crypto.randomUUID(), targetCuff = crypto.randomUUID();
  const target = new CharacterService().createAdaptiveParts(stopAuthored, {
    name: 'Taller', parts: [0, 1].map((index) => ({
      ...source.parts[index]!, partId: index === 0 ? targetFoot : targetCuff,
    })),
  });
  const targetId = target.characters.at(-1)!.id;
  const placed = new LayerService().createFromAdaptiveCharacter(target, f.shotId, targetId, { x: 100, y: 100 });
  const common = {
    name: 'motion.mapping.apply', session: { sessionId: crypto.randomUUID(), projectId: placed.project.id, instanceId: 1 },
    expectedRevision: 0, shotId: f.shotId, layerId: placed.layer.id, startMs: 0,
    sourceCharacterId: f.characterId, sourceActionId: walk.id, allowPartial: true,
  } as const;
  const sourceRange = { startMs: frameTimeMs(4), endMs: frameTimeMs(18) };
  const parse = (value: unknown) => {
    const command = DesktopAutomationCommandSchema.parse(value);
    if (command.name !== 'motion.mapping.apply') throw new Error('Unexpected command');
    return command;
  };
  const suggested = suggestCharacterMotionMapping(source, walk, adaptiveCharacterOf(placed.project, targetId));
  const rules = suggested.map(rule => rule.sourcePartId === foot ? { ...rule, translationScale: 1.5 }
    : rule.sourcePartId === cuff ? { ...rule, pivotOffset: { x: 2, y: 3 } } : rule);
  expect(() => prepareMotionMapping(placed.project, parse({
    ...common, sourceRange: { startMs: 1, endMs: frameTimeMs(18) }, rules,
  }))).toThrow(/起止帧/);
  // #2024/02: editing one repeated editorial appearance is not editing the
  // native source Shot or every occurrence that follows its current take.
  const sequenceId=crypto.randomUUID(), occurrenceA=crypto.randomUUID(), occurrenceB=crypto.randomUUID();
  const repeated=ProjectSchema.parse({...placed.project,activeEditorialSequenceId:sequenceId,editorialSequences:[{
    id:sequenceId,name:'反复出现',occurrences:[occurrenceA,occurrenceB].map(id=>({id,shotId:f.shotId,sourceInMs:0,sourceOutMs:frameTimeMs(20)}))}]});
  const counts=(project:typeof repeated)=>editorialClock(editorialView(project,sequenceId)).spans.map(span=>
    span.shot.timelineEvents.filter(event=>event.type==='character-action' && event.layerId===placed.layer.id).length);
  expect(counts(repeated)).toEqual([0,0]);
  expect(()=>prepareMotionMapping(repeated,parse({...common,sourceRange,rules}))).toThrow(/出场/);
  const isolated=prepareMotionMapping(repeated,parse({...common,sourceRange,rules,placementScope:{kind:'occurrence',sequenceId,occurrenceId:occurrenceA}}));
  expect(counts(isolated.project)).toEqual([1,0]);
  expect(isolated.project.shots).toEqual(repeated.shots);
  expect(adaptiveCharacterOf(isolated.project,f.characterId)).toEqual(adaptiveCharacterOf(repeated,f.characterId));
  expect(isolated.project.editorialSequences?.[0]?.occurrences[1]).toEqual(repeated.editorialSequences?.[0]?.occurrences[1]);
  const isolatedEditor=new EditorProjectStore(),isolatedDir=await mkdtemp(path.join(os.tmpdir(),'panda-gait-isolated-'));
  try{
    const root=path.join(isolatedDir,'isolated.pandastage');
    await mkdir(root);await writeFile(path.join(root,'project.json'),JSON.stringify(repeated));
    isolatedEditor.open(root,repeated);
    isolatedEditor.updateProject(isolated.project,'试装独立出场');
    expect(counts(isolatedEditor.getSnapshot()!.project)).toEqual([1,0]);
    expect(isolatedEditor.undo()).toBe(true);
    expect(counts(isolatedEditor.getSnapshot()!.project)).toEqual([0,0]);
    expect(isolatedEditor.redo()).toBe(true);
    await new ProjectService().save(root,isolatedEditor.getSnapshot()!.project,2);
    const saved=(await new ProjectService().open(root)).project;
    expect(counts(saved)).toEqual([1,0]);
    const [first,second]=editorialClock(editorialView(saved,sequenceId)).spans;
    const formal=(span:NonNullable<typeof first>)=>evaluateExportShotAtTime(saved,span.shot,frameTimeMs(6)).layers.find(row=>row.id===placed.layer.id)?.layeredCharacterAction;
    expect(formal(first!)).toMatchObject({action:{id:isolated.actionId},sourceFrameTimeMs:frameTimeMs(10)});
    expect(formal(second!)).toBeUndefined();
  }finally{await rm(isolatedDir,{recursive:true,force:true});}
  const forked=editShotTake(repeated,f.shotId,{kind:'fork',name:'另一版'});
  const originalTake=forked.shotTakes![0]!.takes.find(row=>row.id!==forked.shotTakes![0]!.activeId)!;
  const shifted=preserveShotTakes(forked,ProjectSchema.parse({...forked,shots:forked.shots.map(row=>row.id!==f.shotId?row:{
    ...row,layers:row.layers.map(item=>item.id===placed.layer.id?{...item,x:item.x+90}:item)})}));
  const pinned=ProjectSchema.parse({...shifted,editorialSequences:shifted.editorialSequences?.map(sequence=>({...sequence,
    occurrences:sequence.occurrences.map(row=>row.id===occurrenceA?{...row,takeId:originalTake.id}:row)}))});
  const pinnedTrial=prepareMotionMapping(pinned,parse({...common,sourceRange,rules,placementScope:{kind:'occurrence',sequenceId,occurrenceId:occurrenceA}}));
  expect(counts(pinnedTrial.project)).toEqual([1,0]);
  expect(pinnedTrial.project.shots).toEqual(pinned.shots);
  expect(pinnedTrial.project.shotTakes?.[0]?.activeId).toEqual(pinned.shotTakes?.[0]?.activeId);
  expect(editorialClock(editorialView(pinnedTrial.project,sequenceId)).spans.map(span=>span.shot.layers.find(row=>row.id===placed.layer.id)?.x))
    .toEqual([100,190]);
  expect(()=>prepareMotionMapping(repeated,parse({...common,startMs:frameTimeMs(10),sourceRange,rules,
    placementScope:{kind:'occurrence',sequenceId,occurrenceId:occurrenceA}}))).toThrow(/裁切范围/);
  expect(()=>prepareMotionMapping(repeated,parse({...common,sourceRange,rules,
    placementScope:{kind:'occurrence',sequenceId,occurrenceId:crypto.randomUUID()}}))).toThrow(/确切出场/);
  const both=prepareMotionMapping(repeated,parse({...common,sourceRange,rules,placementScope:{kind:'source-shot'}}));
  expect(counts(both.project)).toEqual([1,1]);
  const trial = prepareMotionMapping(placed.project, parse({ ...common, sourceRange, rules }));
  expect(trial.receipt.missingSourcePartIds).toEqual([missing]);
  const walkEvent = trial.project.shots[0]!.timelineEvents.at(-1)!;
  expect(walkEvent).toMatchObject({ actionId: trial.actionId, startMs: 0,
    endMs: frameTimeMs(14), sourceStartMs: sourceRange.startMs, sourceEndMs: sourceRange.endMs });
  const mappedWalk = adaptiveCharacterOf(trial.project, targetId).actions!.find(a => a.id === trial.actionId)!;
  expect(mappedWalk).toMatchObject({
    tracks: [expect.objectContaining({ partId: targetFoot, keys: expect.arrayContaining([expect.objectContaining({ value: 30, timeMs: frameTimeMs(18) })]) }),
      expect.objectContaining({ partId: targetCuff })],
    partPivotOffsets: [{ partId: targetCuff, offset: { x: 2, y: 3 } }],
  });
  const stopCommand = { ...common, sourceActionId: copied.actionId, startMs: frameTimeMs(24), rules };
  expect(() => prepareMotionMapping(trial.project, parse(stopCommand))).toThrow(/出场/);
  expect(() => prepareMotionMapping(trial.project, parse({ ...stopCommand, sourceOccurrence: { ...address, eventId: crypto.randomUUID() } }))).toThrow(/出场/);
  expect(() => prepareMotionMapping(trial.project, parse({ ...stopCommand, sourceOccurrence: address,
    sourceRange: { startMs: 0, endMs: frameTimeMs(20) }, confirmRecalibratedPivot: true }))).toThrow(/出场/);
  expect(() => prepareMotionMapping(trial.project, parse({ ...stopCommand, sourceOccurrence: address }))).toThrow(/支点/);
  const fast = applyCharacterActionEventSourceMapping(trial.project, address, { playbackRate: 2 });
  expect(() => prepareMotionMapping(fast, parse({ ...stopCommand, sourceOccurrence: address,
    confirmRecalibratedPivot: true }))).toThrow(/变速/);
  const mirrored = ProjectSchema.parse({ ...trial.project, shots: trial.project.shots.map(shot => shot.id !== address.shotId ? shot : {
    ...shot, timelineEvents: shot.timelineEvents.map(event => event.id === address.eventId && event.type === 'character-action'
      ? { ...event, directionSign: -1 } : event),
  }) });
  expect(() => prepareMotionMapping(mirrored, parse({ ...stopCommand, sourceOccurrence: address,
    confirmRecalibratedPivot: true }))).toThrow(/运动方向/);
  const stopped = prepareMotionMapping(trial.project, parse({
    ...stopCommand, sourceOccurrence: address, confirmRecalibratedPivot: true,
  }));
  expect(stopped.receipt.sourcePivotRecalibrations).toEqual([{
    sourcePartId: cuff, targetPartId: targetCuff, sourceOffset: { x: 12, y: -4 }, targetOffset: { x: 2, y: 3 },
  }]);
  const mappedStop = adaptiveCharacterOf(stopped.project, targetId).actions!.find(a => a.id === stopped.actionId)!;
  expect(mappedStop).toMatchObject({ tracks: [expect.objectContaining({ partId: targetFoot,
    keys: expect.arrayContaining([expect.objectContaining({ value: 10.5 })]) }), expect.objectContaining({ partId: targetCuff })] });
  expect(stopped.actionId).not.toBe(trial.actionId);
  expect(mappedStop).not.toHaveProperty('instanceScope');
  expect(stopped.project.shots[0]!.timelineEvents.at(-1)).toMatchObject({
    actionId: stopped.actionId, startMs: frameTimeMs(24), endMs: frameTimeMs(44),
    sourceStartMs: frameTimeMs(12), sourceEndMs: frameTimeMs(20),
  });
  const editor = new EditorProjectStore();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'panda-gait-borrow-'));
  let reopened: typeof stopped.project;
  try {
    const root = path.join(tempDir, 'gait.pandastage');
    await mkdir(root);
    await writeFile(path.join(root, 'project.json'), JSON.stringify(placed.project));
    editor.open(root, placed.project);
    editor.updateProject(trial.project, 'Borrow gait');
    editor.updateProject(stopped.project, 'Borrow stop');
    editor.undo();
    expect(editor.getSnapshot()!.project).toEqual(trial.project);
    editor.redo();
    expect(editor.getSnapshot()!.project).toEqual(stopped.project);
    await new ProjectService().save(root, editor.getSnapshot()!.project, 2);
    reopened = (await new ProjectService().open(root)).project;
    expect(reopened).toEqual(stopped.project);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
  const evaluation = (timeMs: number) => evaluateShotAtTime(reopened.shots[0]!, timeMs, reopened)
    .layers.find(row => row.id === placed.layer.id)?.layeredCharacterAction;
  expect(evaluation(0)).toMatchObject({ action: { id: trial.actionId }, localTimeMs: frameTimeMs(4) });
  expect(evaluation(frameTimeMs(6))).toMatchObject({ action: { id: trial.actionId }, sourceFrameTimeMs: frameTimeMs(10) });
  expect(evaluation(frameTimeMs(24))).toMatchObject({ action: { id: stopped.actionId }, sourceFrameTimeMs: frameTimeMs(12) });
  expect(evaluation(frameTimeMs(34))).toMatchObject({ action: { id: stopped.actionId }, sourceFrameTimeMs: frameTimeMs(20), holding: true });
  const savedPlan = DesktopAutomationCommandSchema.parse({
    name: 'motion.mapping.plan', session: common.session, expectedRevision: 0, shotId: common.shotId,
    layerId: common.layerId, startMs: stopCommand.startMs, sourceCharacterId: common.sourceCharacterId,
    sourceActionId: stopCommand.sourceActionId, sourceOccurrence: address,
  });
  if (savedPlan.name !== 'motion.mapping.plan') throw new Error('Unexpected plan');
  const savedRules = prepareMotionMapping(reopened, savedPlan).receipt.rules;
  expect(savedRules).toEqual(rules);
  const repeat = prepareMotionMapping(reopened, parse({ ...stopCommand, rules: savedRules, sourceOccurrence: address, confirmRecalibratedPivot: true }));
  expect(repeat.actionId).toBe(stopped.actionId);
  expect(adaptiveCharacterOf(repeat.project, targetId).actions).toHaveLength(2);
  expect(adaptiveCharacterOf(repeat.project, f.characterId)).toEqual(adaptiveCharacterOf(placed.project, f.characterId));
  expect(repeat.project.shots[0]!.timelineEvents.slice(0, 2)).toEqual(placed.project.shots[0]!.timelineEvents);
});
