// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema, setManualMouthPose } from '../../src/domain';
import { DialogueInspector } from '../../src/renderer/features/dialogue/DialogueInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import type { MouthPoseAnalysisRequest, MouthPoseAnalysisResponse } from '../../src/shared/mouth-pose-analysis-api';
import { buildProject, IDS } from './domain/testProject';

const AUDIO = '10000000-0000-4000-8000-000000000095';
const REST = '20000000-0000-4000-8000-000000000095';
const OPEN = '20000000-0000-4000-8000-000000000096';
const MANUAL = '80000000-0000-4000-8000-000000000095';

it('discards a late analysis after a same-file recrop and applies the new result once around the exact manual pose', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const replies: ((value: MouthPoseAnalysisResponse) => void)[] = [];
  const analyze = vi.fn<(input: MouthPoseAnalysisRequest) => Promise<MouthPoseAnalysisResponse>>()
    .mockImplementation(() => new Promise((resolve) => { replies.push(resolve); }));
  const cancel = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('pandaStage', {
    assets: {
      analyzeMouthPoses: analyze, cancelMouthPoseAnalysis: cancel,
      readThumbnail: vi.fn().mockResolvedValue({ ok: false, error: { code: 'ASSET_THUMBNAIL_SOURCE_MISSING' } }),
    },
  });
  const service = new DialogueService();
  const base = buildProject();
  base.characters[0]!.mouthPoseSet = {
    restPoseId: REST, driveMode: 'mouth-poses',
    poses: [
      { id: REST, name: '静止', source: { kind: 'image', assetId: IDS.assetChar }, target: { kind: 'face' } },
      { id: OPEN, name: '张嘴', source: { kind: 'image', assetId: IDS.assetChar2 }, target: { kind: 'face' } },
    ],
    analyzerMapping: { rest: REST, closed: REST, open: OPEN, round: OPEN, wide: OPEN },
  };
  base.assets.push({ id: AUDIO, kind: 'audio', name: 'voice.wav', relativePath: 'assets/voice.wav',
    mimeType: 'audio/wav', sha256: 'a'.repeat(64), durationMs: 2000 });
  const original = service.createManyTimedWithAudio(base, {
    shotId: IDS.shot, lines: [{ audioAssetId: AUDIO, characterId: IDS.character, text: '保留人工动作',
      startMs: 0, endMs: 1000, offsetMs: 250 }],
  }).project;
  const line = original.shots[0]!.dialogues[0]!;
  const withManual = setManualMouthPose(original, IDS.shot, IDS.layerChar, MANUAL,
    { startMs: 250, endMs: 500, poseId: REST, dialogueId: line.id });
  const manualPose = withManual.shots[0]!.timelineEvents.find(({ id }) => id === MANUAL);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const button = (text: string) => [...host.querySelectorAll('button')].find((element) => element.textContent === text);
  const response = [{ category: 'open' as const, startMs: 0, endMs: 1000 }];
  try {
    editorProjectStore.open('/tmp/p63-analysis-race.pandastage', ProjectSchema.parse(withManual));
    shotStore.select(IDS.shot);
    await act(async () => root.render(createElement(DialogueInspector, { dialogueId: line.id, presentation: 'properties' })));
    await act(async () => button('分析配音')!.click());
    expect(analyze.mock.calls[0]?.[0]).toMatchObject({ assetId: AUDIO, sourceStartMs: 250, durationMs: 1000 });
    await act(async () => {
      const snapshot = editorProjectStore.getSnapshot()!;
      const recrop = service.createManyTimedWithAudio(snapshot.project, {
        shotId: IDS.shot, lines: [{ existingDialogueId: line.id, audioAssetId: AUDIO,
          characterId: IDS.character, text: line.text, startMs: 0, endMs: 1000, offsetMs: 500 }],
      }).project;
      editorProjectStore.updateProject(recrop, '裁切配音');
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(cancel).toHaveBeenCalledOnce();
    await act(async () => replies[0]!(response));
    expect(button('应用草稿')).toBeUndefined();
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toContainEqual(manualPose);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    await act(async () => button('分析配音')!.click());
    expect(analyze.mock.calls[1]?.[0]).toMatchObject({ assetId: AUDIO, sourceStartMs: 500, durationMs: 1000 });
    await act(async () => replies[1]!(response));
    await act(async () => button('应用草稿')!.click());
    const applied = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(applied.timelineEvents.find(({ id }) => id === MANUAL)).toEqual(manualPose);
    expect(applied.timelineEvents.filter((event) => event.type === 'mouth-pose' && event.origin === 'generated'))
      .toMatchObject([{ startMs: 0, endMs: 250 }, { startMs: 500, endMs: 1000 }]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    await act(async () => { editorProjectStore.undo(); });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips[0]?.offsetMs).toBe(500);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toEqual(withManual.shots[0]!.timelineEvents);

    await act(async () => {
      const snapshot = editorProjectStore.getSnapshot()!;
      const manualTiming = service.update(snapshot.project, { shotId: IDS.shot, dialogueId: line.id, audioDurationMode: 'manual' });
      const moved = service.editBoundAudio(manualTiming, {
        shotId: IDS.shot, dialogueId: line.id, startMs: 1100, sourceStartMs: 600, sourceEndMs: 1050,
      });
      editorProjectStore.updateProject(moved, '独立移动配音');
    });
    expect(host.querySelector<HTMLInputElement>('input[aria-label="口型分析开始秒数"]')?.value).toBe('1.1');
    expect(host.querySelector<HTMLInputElement>('input[aria-label="口型分析结束秒数"]')?.value).toBe('1.55');
    await act(async () => button('分析配音')!.click());
    expect(analyze.mock.calls[2]?.[0]).toMatchObject({ assetId: AUDIO, sourceStartMs: 600, durationMs: 450 });
    await act(async () => replies[2]!([{ category: 'open', startMs: 0, endMs: 450 }]));
    await act(async () => button('应用草稿')!.click());
    const result = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(result.dialogues[0]).toMatchObject({ startMs: 0, endMs: 1000 });
    expect(result.timelineEvents).toContainEqual(manualPose);
    expect(result.timelineEvents.find((event) => event.type === 'mouth-pose' && event.origin === 'generated'))
      .toMatchObject({ startMs: 1100, endMs: 1550 });
    await act(async () => { editorProjectStore.undo(); });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toEqual([manualPose]);
    await act(async () => { editorProjectStore.redo(); });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toEqual(result.timelineEvents);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
