import { describe, expect, it, vi } from 'vitest';
import {
  DialogueService, ProjectSchema, evaluateShotAtTime, projectShotDialogueVisual,
  applyMouthPoseDraft, selectMouthPoseGeneration, setManualMouthPose,
} from '../../src/domain';
import * as evaluator from '../../src/domain/evaluate-shot-at-time';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { evaluateEditorCanvasShot } from '../../src/renderer/features/canvas/editorTemporalCanvasModel';
import { projectProductPreviewDialogue } from '../../src/renderer/shell/productPreviewModel';
import { buildDialogueSubtitleCues } from '../../src/shared/preview/dialogue-subtitle';
import { layoutSubtitleStack, subtitleStackNeedsRoom } from '../../src/shared/preview/subtitle-layout';
import { buildProject, IDS } from './domain/testProject';

const LONG = '10000000-0000-4000-8000-000000000221';
const SHORT = '10000000-0000-4000-8000-000000000222';
const B = '60000000-0000-4000-8000-000000000220';
const REST = '20000000-0000-4000-8000-000000000221';
const OPEN = '20000000-0000-4000-8000-000000000222';
function setup(mode: 'one' | 'two' = 'one') {
  const project = buildProject();
  project.assets.push(...[
    { id: LONG, durationMs: 2200, name: '长句' }, { id: SHORT, durationMs: 500, name: '短句' },
  ].map(asset => ({ ...asset, kind: 'audio' as const, relativePath: `assets/${asset.id}.wav`,
    mimeType: 'audio/wav' as const, sha256: 'b'.repeat(64) })));
  project.characters[0]!.mouthPoseSet = {
    driveMode: 'mouth-poses', restPoseId: REST,
    poses: [
      { id: REST, name: '静止', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: OPEN, name: '张嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } },
    ],
    analyzerMapping: { rest: REST, closed: REST, open: OPEN, round: OPEN, wide: OPEN },
  };
  if (mode === 'two') {
    const shot = project.shots[0]!;
    shot.layers.push({ ...shot.layers.find(({ id }) => id === IDS.layerChar)!, id: B, zIndex: 7, name: 'B' });
  }
  const service = new DialogueService();
  return { project: service.createManyTimedWithAudio(project, {
    shotId: IDS.shot, lines: [{ text: '测试', characterId: IDS.character, audioAssetId: LONG, startMs: 0, endMs: 1500 }],
  }).project, service };
}

describe('#1653 dialogue protection', () => {
  it('keeps the exact manual performance when auto duration contracts on replacing the recording', () => {
    const { project, service } = setup();
    const line = project.shots[0]!.dialogues[0]!;
    const id = crypto.randomUUID();
    const authored = setManualMouthPose(project, IDS.shot, IDS.layerChar, id, {
      dialogueId: line.id, poseId: OPEN, startMs: 700, endMs: 1200,
    });
    const generated = applyMouthPoseDraft(authored, {
      shotId: IDS.shot, dialogueId: line.id, layerId: IDS.layerChar, startMs: 0, endMs: 1500,
    }, [{ startMs: 0, endMs: 1500, category: 'rest' }], () => crypto.randomUUID());
    const replaced = service.bindAudio(generated, { shotId: IDS.shot, dialogueId: line.id, assetId: SHORT });
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(replaced)));
    expect(saved.shots[0]!.dialogues[0]).toMatchObject({ startMs: 0, endMs: 500 });
    expect(saved.shots[0]!.timelineEvents).toEqual([{
      id, type: 'mouth-pose', origin: 'manual', layerId: IDS.layerChar, poseId: OPEN, startMs: 700, endMs: 1200,
    }]);
  });

  it('requires one persistent occurrence, ignores legacy generated poses on a sibling, and clears stale auto events on rebind', () => {
    const { project, service } = setup('two');
    const shot = project.shots[0]!;
    const line = shot.dialogues[0]!;
    const fromA = { shotId: shot.id, dialogueId: line.id, layerId: IDS.layerChar, startMs: 0, endMs: 1000 };
    const segments = [{ startMs: 0, endMs: 1000, category: 'open' as const }];
    expect(() => applyMouthPoseDraft(project, fromA, segments, () => crypto.randomUUID())).toThrow(/绑定具体/u);
    const bound = service.update(project, { shotId: shot.id, dialogueId: line.id, speakerLayerId: IDS.layerChar });
    const generated = applyMouthPoseDraft(bound, fromA, segments, () => crypto.randomUUID());
    const generatedShot = generated.shots[0]!;
    const stale = ProjectSchema.parse({
      ...generated, shots: [{ ...generatedShot, timelineEvents: [
        ...generatedShot.timelineEvents, { ...generatedShot.timelineEvents[0]!, layerId: B, id: crypto.randomUUID() },
      ] }],
    });
    const staged = stale.shots[0]!;
    const layers = projectShotDialogueVisual(stale, staged, evaluateShotAtTime(staged, 400, stale)).layers;
    expect(layers.find(({ id }) => id === IDS.layerChar)?.mouthPose?.id).toBe(OPEN);
    expect(layers.find(({ id }) => id === B)?.mouthPose?.id).toBe(REST);
    const changed = service.update(generated, { shotId: shot.id, dialogueId: line.id, speakerLayerId: B });
    expect(changed.shots[0]!.timelineEvents).toHaveLength(0);
  });

  it('never hands off a line between same-character instances that alternate visibility', () => {
    const { project, service } = setup('two');
    const shot = project.shots[0]!;
    const line = shot.dialogues[0]!;
    const visibility = (layerId: string, startMs: number, visible: boolean) => ({
      type: 'visibility' as const, id: crypto.randomUUID(), layerId, startMs, endMs: startMs, visible,
    });
    const selection = { shotId: shot.id, dialogueId: line.id, layerId: IDS.layerChar, startMs: 0, endMs: 1500 };
    let bound = service.update(project, { shotId: shot.id, dialogueId: line.id, speakerLayerId: IDS.layerChar });
    bound = applyMouthPoseDraft(bound, selection, [{ startMs: 0, endMs: 1500, category: 'open' }], () => crypto.randomUUID());
    const boundShot = bound.shots[0]!;
    const legacy = ProjectSchema.parse({ ...bound, shots: [{ ...boundShot, dialogues: [line], timelineEvents: [
      ...boundShot.timelineEvents, { ...boundShot.timelineEvents[0]!, layerId: B, id: crypto.randomUUID() },
      visibility(B, 0, false), visibility(B, 500, true),
      visibility(IDS.layerChar, 500, false), visibility(IDS.layerChar, 1000, true),
    ] }] });
    function openLayers(input: typeof project, time: number) {
      const activeShot = input.shots[0]!;
      return projectShotDialogueVisual(input, activeShot, evaluateShotAtTime(activeShot, time, input))
        .layers.filter(({ mouthPose }) => mouthPose?.id === OPEN).map(({ id }) => id);
    }
    expect(openLayers(legacy, 200)).toEqual([]);
    expect(openLayers(legacy, 700)).toEqual([]);
    const a = service.update(legacy, { shotId: shot.id, dialogueId: line.id, speakerLayerId: IDS.layerChar });
    expect(openLayers(a, 200)).toEqual([IDS.layerChar]);
    expect(openLayers(a, 700)).toEqual([]);
    expect(openLayers(a, 1200)).toEqual([IDS.layerChar]);
    const overlapping = service.createManyTimedWithAudio(a, { shotId: shot.id, lines: [{
      text: '第二个实例', characterId: IDS.character, speakerLayerId: B,
      audioAssetId: LONG, startMs: 1000, endMs: 1500,
    }] }).project;
    const secondId = overlapping.shots[0]!.dialogues[1]!.id;
    const both = applyMouthPoseDraft(overlapping, { ...selection,
      dialogueId: secondId, layerId: B, startMs: 1000,
    }, [{ startMs: 1000, endMs: 1500, category: 'open' }], () => crypto.randomUUID());
    expect(openLayers(both, 1200).sort()).toEqual([IDS.layerChar, B].sort());
  });

  it('generates, persists and renders mouth poses on relocated voice without retiming subtitles or manual poses', () => {
    const { project, service } = setup();
    const shot = project.shots[0]!;
    const line = shot.dialogues[0]!;
    const manualId = crypto.randomUUID();
    const timed = service.setTiming(project, { shotId: shot.id, dialogueId: line.id, startMs: 200, endMs: 900 });
    const withManual = setManualMouthPose(timed, shot.id, IDS.layerChar, manualId,
      { dialogueId: line.id, poseId: OPEN, startMs: 400, endMs: 500 });
    const edit = (current: typeof project, startMs: number, sourceStartMs: number, sourceEndMs: number) =>
      service.editBoundAudio(current, { shotId: shot.id, dialogueId: line.id, startMs, sourceStartMs, sourceEndMs });
    const relocated = edit(withManual, 1100, 300, 750);
    const selection = { shotId: shot.id, dialogueId: line.id, layerId: IDS.layerChar, startMs: 1100, endMs: 1550 };
    expect(selectMouthPoseGeneration(relocated, selection)).toMatchObject({
      audio: { startMs: 1100, endMs: 1550 }, sourceStartMs: 300,
    });
    const generated = applyMouthPoseDraft(relocated, selection,
      [{ startMs: 1100, endMs: 1550, category: 'open' }], () => crypto.randomUUID());
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(generated)));
    expect(saved.shots[0]!.dialogues[0]).toMatchObject({ startMs: 200, endMs: 900 });
    expect(saved.shots[0]!.timelineEvents.find(({ id }) => id === manualId)).toMatchObject({ startMs: 400, endMs: 500 });
    const at = (input: typeof project, time: number) => {
      const s = input.shots[0]!;
      const poses = (frame: ReturnType<typeof evaluateShotAtTime>) => frame.layers
        .find(({ id }) => id === IDS.layerChar)?.mouthPose?.id;
      const exported = evaluateFormalExportFrame(input, s, time, buildDialogueSubtitleCues(s.dialogues));
      expect(exported.subtitle?.id ?? null).toBe(time >= 200 && time < 900 ? line.id : null);
      const stage = poses(evaluateEditorCanvasShot(input, s, time));
      expect(poses(projectProductPreviewDialogue(input, s, evaluateShotAtTime(s, time, input)))).toBe(stage);
      expect(poses(exported.evaluatedShot)).toBe(stage);
      return stage;
    };
    expect([at(saved, 450), at(saved, 800), at(saved, 1300), at(saved, 1550)]).toEqual([OPEN, REST, OPEN, REST]);
    const trimmed = edit(saved, 1600, 400, 600);
    expect([at(trimmed, 1300), at(trimmed, 1700), at(trimmed, 1800)]).toEqual([REST, OPEN, REST]);
    const off = service.update(trimmed, { shotId: shot.id, dialogueId: line.id, autoSpeechDisabled: true });
    expect([at(off, 450), at(off, 1700)]).toEqual([OPEN, REST]);
    const unbound = service.unbindAudio(off, shot.id, line.id);
    expect(unbound.shots[0]!.timelineEvents).toEqual([saved.shots[0]!.timelineEvents.find(({ id }) => id === manualId)]);
  });

  it('preflights the newly audible pose after a higher-priority overlapping voice ends', () => {
    const { project, service } = setup();
    const shot = project.shots[0]!;
    const line = shot.dialogues[0]!;
    const manual = service.setTiming(project, { shotId: shot.id, dialogueId: line.id, startMs: 200, endMs: 900 });
    const shifted = service.editBoundAudio(manual, {
      shotId: shot.id, dialogueId: line.id, startMs: 1100, sourceStartMs: 300, sourceEndMs: 750,
    });
    const overlap = service.createManyTimedWithAudio(shifted, { shotId: shot.id, lines: [{
      text: '先结束的对白', characterId: IDS.character, audioAssetId: SHORT, startMs: 1000, endMs: 1200,
    }] }).project;
    const selection = { shotId: shot.id, dialogueId: line.id, layerId: IDS.layerChar, startMs: 1100, endMs: 1550 };
    const generated = applyMouthPoseDraft(overlap, selection,
      [{ startMs: 1100, endMs: 1550, category: 'open' }], () => crypto.randomUUID());
    const s = generated.shots[0]!;
    const at = (time: number) => evaluateFormalExportFrame(generated, s, time, []).evaluatedShot.layers
      .find(({ id }) => id === IDS.layerChar)?.mouthPose?.id;
    expect(at(1100)).toBe(REST);
    expect(at(1200)).toBe(OPEN);
    expect(collectExportPreparationMedia(generated, IDS.layerChar).some(({ asset }) => asset.id === IDS.assetChar2)).toBe(true);
  });

  it('edits a shared recording by copy-on-write with independent subtitle and playback/source times', () => {
    const { project, service } = setup();
    const shot = project.shots[0]!;
    const original = shot.dialogues[0]!;
    const sibling = { ...original, id: crypto.randomUUID() };
    const prepared = ProjectSchema.parse({ ...project, shots: [{ ...shot, dialogues: [
      { ...original, audioDurationMode: 'manual', subtitleWindow: { startMs: 200, endMs: 1800 } },
      sibling,
    ] }] });
    const edited = service.editBoundAudio(prepared, {
      shotId: shot.id, dialogueId: original.id, startMs: 850, sourceStartMs: 500, sourceEndMs: 1000,
    });
    const [a, b] = edited.shots[0]!.dialogues;
    expect(a).toMatchObject({ startMs: 0, endMs: 1500, subtitleWindow: { startMs: 200, endMs: 1800 } });
    expect(a!.audioClipId).not.toBe(b!.audioClipId);
    expect(edited.shots[0]!.audioClips[0]).toEqual(shot.audioClips[0]);
    expect(edited.shots[0]!.audioClips[1]).toMatchObject({ assetId: LONG, startMs: 850, endMs: 1350, offsetMs: 500 });
    expect(b).toEqual(sibling);
    expect(() => service.editBoundAudio(edited, {
      shotId: shot.id, dialogueId: original.id, startMs: 2700, sourceStartMs: 500, sourceEndMs: 1000,
    })).toThrow(/超出镜头/u);
    expect(service.editBoundAudio(edited, {
      shotId: shot.id, dialogueId: original.id, startMs: 850, sourceStartMs: 500, sourceEndMs: 1000,
    })).toBe(edited);
  });

  it('reserves explicit caption positions, avoids them automatically, and reports collisions without dropping text', () => {
    const lines = [{ id: 'auto', text: '自动避让' }, { id: 'pin', text: '手动底部', anchorY: 1 }];
    const [pinned, free] = layoutSubtitleStack(lines, 1080);
    expect(pinned?.id).toBe('pin');
    expect(pinned!.y + pinned!.height).toBe(1040);
    expect(free!.y + free!.height).toBeLessThan(pinned!.y);
    const conflict = [...lines, { id: 'pin2', text: '保留内容', anchorY: 1 }];
    expect(subtitleStackNeedsRoom(conflict, 1080)).toBe(true);
    expect(layoutSubtitleStack(conflict, 1080).map(({ text }) => text)).toEqual(['手动底部', '保留内容', '自动避让']);
  });
});


it('reuses one formal zero-time evaluation for authoring, the talking face, and parenting', () => {
  const { project } = setup();
  const draft = project.shots[0]!;
  const shot = { ...draft, layers: draft.layers.map(layer => layer.id === IDS.layerAsset
    ? { ...layer, parentLayerId: IDS.layerChar } : layer) };
  const evaluate = vi.spyOn(evaluator, 'evaluatePreparedShotAtTime');
  try {
    const actual = evaluateEditorCanvasShot(project, shot, 0);
    expect(actual.layers.find(layer => layer.id === IDS.layerChar)?.mouthPose?.id).toBe(REST);
    expect(actual.layers.find(layer => layer.id === IDS.layerAsset)?.parentSpace).toBeDefined();
    expect(evaluate).toHaveBeenCalledTimes(1);
  } finally {
    evaluate.mockRestore();
  }
});
