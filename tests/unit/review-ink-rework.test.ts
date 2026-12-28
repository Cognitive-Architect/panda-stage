// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { calculateViewportTransform, frameTimeMs, ProjectSchema } from '../../src/domain';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { LayerMotionService } from '../../src/domain/services/LayerMotionService';
import { editReviewMarks } from '../../src/domain/services/ReviewMarkService';
import { editArsenalNote } from '../../src/domain/services/ArsenalNotes';
import { ReviewInk } from '../../src/renderer/features/canvas/ReviewInk';
import { ArsenalNotesDialog } from '../../src/renderer/features/assets/ArsenalNotesDialog';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

it('cycles an annotation target to the occluded prop, previews 3-frame delay with no write on cancel, and applies once', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const bagAssetId = randomUUID();
  const soundAssetId = randomUUID();
  const bagId = randomUUID();
  const landingClipId = randomUUID();
  const shellCrackClipId = randomUUID();
  const landMs = frameTimeMs(12); // 500 ms
  const delayedMs = frameTimeMs(15); // 625 ms

  let project = ProjectSchema.parse({
    ...buildProject(),
    assets: [
      ...buildProject().assets,
      { id: bagAssetId, kind: 'image', name: '袋子', relativePath: 'bag.png', mimeType: 'image/png', width: 200, height: 200, usage: 'uncategorized', keywords: [] },
      { id: soundAssetId, kind: 'audio', name: '音效', relativePath: 'fx.wav', mimeType: 'audio/wav', durationMs: 2_000, usage: 'uncategorized', keywords: [] },
    ],
  });
  const baseShot = project.shots[0]!;
  project = ProjectSchema.parse({
    ...project,
    shots: [{
      ...baseShot,
      durationMs: 2_000,
      layers: [
        ...baseShot.layers,
        { id: bagId, name: '袋子', source: { kind: 'asset', assetId: bagAssetId }, anchor: 'center', x: 800, y: 500, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, locked: false, zIndex: 5 },
      ],
      audioClips: [
        { id: landingClipId, assetId: soundAssetId, name: '落地声', role: 'sfx', startMs: landMs, endMs: landMs + 120, offsetMs: 0, volume: 1 },
        { id: shellCrackClipId, assetId: soundAssetId, name: '开壳声', role: 'sfx', startMs: 900, endMs: 1_050, offsetMs: 0, volume: 1 },
      ],
    }],
  });
  project = new LayerMotionService().applyKeys(project, { shotId: IDS.shot, layerId: bagId, timeMs: landMs }, { 'transform.offsetX': 40, 'transform.offsetY': 80 });
  const marked = setEffectMarker(project, IDS.shot, { name: '袋子落地', timeMs: landMs });
  const bound = bindEffectCue(marked.project, IDS.shot, {
    name: '袋子落地节拍',
    driver: { kind: 'marker', id: marked.marker.id },
    sourceLayerId: bagId,
    layerIds: [bagId],
    eventIds: [],
    audioClipIds: [landingClipId],
  });
  let annotated = editReviewMarks(bound.project, IDS.shot, {
    action: 'add',
    tool: 'ellipse',
    points: [{ x: 760, y: 460 }, { x: 840, y: 540 }],
    timeMs: landMs,
    layerId: IDS.layerAsset,
  });
  const markId = annotated.shots[0]!.reviewMarks![0]!.id;
  annotated = editReviewMarks(annotated, IDS.shot, { action: 'text', id: markId, text: '袋子晚三帧落地' });
  const repairNote=editArsenalNote(annotated,IDS.shot,{kind:'add',category:'repair',text:'穿插待修',layerId:bagId,timeMs:landMs},'director');
  annotated=repairNote.project;

  const onPreviewRework = vi.fn();
  const transform = calculateViewportTransform({ width: 960, height: 540 }, 'fit');
  const render = async () => {
    const snap = editorProjectStore.getSnapshot()!;
    const shot = snap.project.shots[0]!;
    await act(async () => root.render(createElement(ReviewInk, {
      shot,
      snapshot: snap,
      instanceId: editorProjectStore.getProjectInstanceId()!,
      timeMs: landMs,
      camera: false,
      transform,
      hit: () => IDS.layerAsset,
      hitStack: () => [IDS.layerAsset, bagId],
      onPreviewRework,
      onCamera: () => undefined,
      onClose: () => undefined,
    })));
  };

  try {
    editorProjectStore.open('review-ink-rework.pandastage', annotated);
    shotStore.select(IDS.shot);
    timelineUiStore.seek(landMs, 2_000);
    await render();

    // First cycle the annotation target from frontmost layer to occluded bag.
    const cycleBtn = host.querySelector<HTMLButtonElement>('button[aria-label^="切换批注目标层"]')!;
    expect(cycleBtn).not.toBeNull();
    await act(async () => cycleBtn.click());
    await render();
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.reviewMarks![0]!.target?.layerId).toBe(bagId);
    expect(selectionStore.getSelectedLayerId()).toBe(bagId);

    // Open rework preview; verify moving + preserved + 125 ms shown.
    const reworkBtn = host.querySelector<HTMLButtonElement>('button[aria-label="按批注试演"]')!;
    await act(async () => reworkBtn.click());
    const panel = host.querySelector('[aria-label="批注改时试演"]')!;
    expect(panel.textContent).toContain('+125 ms');
    expect(panel.textContent).toContain('落地声');
    expect(panel.textContent).toContain('开壳声');
    const pickNote=async()=>{
      const select=host.querySelector<HTMLSelectElement>('select[aria-label="关联修复场记"]')!;
      await act(async()=>{select.value=repairNote.value;select.dispatchEvent(new Event('change',{bubbles:true}));});
    };
    await pickNote();

    // Preview audition callback fires with candidate draft; store remains untouched.
    const preCancelSnap = editorProjectStore.getSnapshot()!;
    const preCancelUndo = editorProjectStore.history.getSnapshot().undoCount;
    const previewBtn = [...panel.querySelectorAll('button')].find(b => b.textContent?.includes('试听预览'))!;
    await act(async () => previewBtn.click());
    expect(onPreviewRework).toHaveBeenCalledTimes(1);
    expect(editorProjectStore.getSnapshot()).toBe(preCancelSnap);

    // Cancel closes the panel with zero writes.
    const cancelBtn = [...panel.querySelectorAll('button')].find(b => b.textContent?.trim() === '取消')!;
    await act(async () => cancelBtn.click());
    expect(host.querySelector('[aria-label="批注改时试演"]')).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(preCancelSnap);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(preCancelUndo);

    // Reopen and apply: commits one single history entry, keeps shell crack sound unchanged.
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="按批注试演"]')!.click());
    await pickNote();
    const applyBtn = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="批注改时试演"] button')].find(b => b.textContent?.trim() === '采纳这一拍')!;
    await act(async () => applyBtn.click());
    const afterShot = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(afterShot.audioClips.find(c => c.id === landingClipId)?.startMs).toBe(delayedMs);
    expect(afterShot.audioClips.find(c => c.id === shellCrackClipId)?.startMs).toBe(900);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(preCancelUndo + 1);
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes![0]!.repairHistory).toMatchObject([{source:'director',outcome:'unverified',nativeRework:{fromMs:landMs,toMs:delayedMs,pictureEvidence:'locator-only'}}]);
    const onJump=vi.fn();
    await act(async()=>root.render(createElement(ArsenalNotesDialog,{onBack:vi.fn(),onJump})));
    const dialog=document.querySelector('dialog')!;
    expect(dialog.textContent).toContain('已采纳原生改时，未自动留图或验证改善');
    const find=(title:string)=>[...dialog.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent===title)!;
    await act(async()=>find('导演确认改善').click());
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes![0]!.repairHistory![0]).toMatchObject({
      outcome:'unverified', judgment:{source:'director',outcome:'director-confirmed'}});
    await act(async()=>find('回看修后时点').click());
    expect(onJump).toHaveBeenCalledOnce();
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(delayedMs);
    expect(selectionStore.getSelectedLayerId()).toBe(bagId);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    selectionStore.clear();
    vi.unstubAllGlobals();
  }
});

it('shows occurrence selector and plain Chinese conflict labels without internal command IDs', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const bagAssetId = randomUUID();
  const soundAssetId = randomUUID();
  const bagId = randomUUID();
  const landingClipId = randomUUID();
  const sequenceId = randomUUID();
  const occ1 = randomUUID();
  const occ2 = randomUUID();
  const landMs = frameTimeMs(12);

  let project = ProjectSchema.parse({
    ...buildProject(),
    assets: [
      ...buildProject().assets,
      { id: bagAssetId, kind: 'image', name: '袋子', relativePath: 'bag.png', mimeType: 'image/png', width: 200, height: 200, usage: 'uncategorized', keywords: [] },
      { id: soundAssetId, kind: 'audio', name: '音效', relativePath: 'fx.wav', mimeType: 'audio/wav', durationMs: 2_000, usage: 'uncategorized', keywords: [] },
    ],
  });
  const baseShot = project.shots[0]!;
  project = ProjectSchema.parse({
    ...project,
    activeEditorialSequenceId: sequenceId,
    editorialSequences: [{
      id: sequenceId,
      name: '双出场',
      occurrences: [
        { id: occ1, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1_500 },
        { id: occ2, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1_500 },
      ],
    }],
    shots: [{
      ...baseShot,
      durationMs: 1_500,
      layers: [
        ...baseShot.layers,
        { id: bagId, name: '袋子', source: { kind: 'asset', assetId: bagAssetId }, anchor: 'center', x: 800, y: 500, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, locked: false, zIndex: 5 },
      ],
      audioClips: [
        // Placed near end so +3 frames (125 ms) conflicts on the sound boundary while bag can still move.
        { id: landingClipId, assetId: soundAssetId, name: '落地声', role: 'sfx', startMs: 1_400, endMs: 1_480, offsetMs: 0, volume: 1 },
      ],
    }],
  });
  const marked = setEffectMarker(project, IDS.shot, { name: '袋子落地', timeMs: landMs });
  const bound = bindEffectCue(marked.project, IDS.shot, {
    name: '袋子落地节拍',
    driver: { kind: 'marker', id: marked.marker.id },
    sourceLayerId: bagId,
    layerIds: [bagId],
    eventIds: [],
    audioClipIds: [landingClipId],
  });
  let annotated = editReviewMarks(bound.project, IDS.shot, {
    action: 'add',
    tool: 'ellipse',
    points: [{ x: 760, y: 460 }, { x: 840, y: 540 }],
    timeMs: landMs,
    layerId: bagId,
    occurrence: { sequenceId, occurrenceId: occ2 },
  });
  const markId = annotated.shots[0]!.reviewMarks![0]!.id;
  annotated = editReviewMarks(annotated, IDS.shot, { action: 'text', id: markId, text: '袋子晚三帧落地' });

  const transform = calculateViewportTransform({ width: 960, height: 540 }, 'fit');
  const render = async () => {
    const snap = editorProjectStore.getSnapshot()!;
    await act(async () => root.render(createElement(ReviewInk, {
      shot: snap.project.shots[0]!,
      snapshot: snap,
      instanceId: editorProjectStore.getProjectInstanceId()!,
      timeMs: landMs,
      camera: false,
      transform,
      hit: () => bagId,
      onCamera: () => undefined,
      onClose: () => undefined,
    })));
  };

  try {
    editorProjectStore.open('review-ink-multi-occ.pandastage', annotated);
    shotStore.select(IDS.shot);
    timelineUiStore.seek(landMs, 1_500);
    await render();

    const select = host.querySelector<HTMLSelectElement>('select[aria-label="选择出场"]')!;
    expect(select).not.toBeNull();
    expect(select.options.length).toBe(2);
    await act(async () => {
      select.value = occ2;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await render();

    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="按批注试演"]')!.click());
    const panel = host.querySelector('[aria-label="批注改时试演"]')!;
    const alert = panel.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('出镜改时');
    expect(alert.textContent).not.toMatch(/editorial\.cue-retime|effects\.retime/);
    const body = panel.querySelector('.canvas-review-rework-body');
    const actions = panel.querySelector('.canvas-review-rework-actions');
    expect(body).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(body!.contains(alert)).toBe(true);
    expect(body!.contains(actions)).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    selectionStore.clear();
    vi.unstubAllGlobals();
  }
});


it('navigates past historical marks in another occurrence in both directions without mutating them', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const sequenceId = randomUUID(), oldSequenceId = randomUUID(), occurrenceId = randomUUID(), oldOccurrenceId = randomUUID();
  let project = ProjectSchema.parse({ ...buildProject(), activeEditorialSequenceId: sequenceId,
    editorialSequences: [
      { id: sequenceId, name: '当前序列', occurrences: [{ id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 }] },
      { id: oldSequenceId, name: '历史序列', occurrences: [{ id: oldOccurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 }] },
    ],
  });
  for (const [frame, text, occurrence] of [
    [1, 'A', { sequenceId, occurrenceId }],
    [2, 'B', { sequenceId: oldSequenceId, occurrenceId: oldOccurrenceId }],
    [3, 'C', { sequenceId, occurrenceId }],
  ] as const) {
    project = editReviewMarks(project, IDS.shot, { action: 'add', tool: 'ellipse',
      points: [{ x: 10, y: 20 }, { x: 30, y: 40 }], timeMs: frameTimeMs(frame), text, occurrence,
      layerId: IDS.layerAsset });
  }
  const transform = calculateViewportTransform({ width: 960, height: 540 }, 'fit');
  const render = async () => {
    const snap = editorProjectStore.getSnapshot()!;
    await act(async () => root.render(createElement(ReviewInk, {
      shot: snap.project.shots[0]!, snapshot: snap, instanceId: editorProjectStore.getProjectInstanceId()!,
      timeMs: timelineUiStore.getSnapshot().currentTimeMs, camera: false, transform, hit: () => IDS.layerAsset,
      onCamera: () => undefined, onClose: () => undefined,
    })));
  };
  try {
    editorProjectStore.open('review-ink-history.pandastage', project);
    shotStore.select(IDS.shot);
    timelineUiStore.seek(frameTimeMs(1), 3000);
    await render();
    expect(host.querySelector<HTMLInputElement>('[aria-label="批注内容"]')?.value).toBe('A');
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="下一条批注"]')!.click());
    await render();
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(frameTimeMs(3));
    expect(host.querySelector<HTMLInputElement>('[aria-label="批注内容"]')?.value).toBe('C');
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="上一条批注"]')!.click());
    await render();
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(frameTimeMs(1));
    expect(host.querySelector<HTMLInputElement>('[aria-label="批注内容"]')?.value).toBe('A');
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.reviewMarks).toEqual(project.shots[0]!.reviewMarks);
    expect(host.textContent).toContain('另有 1 条历史批注');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    selectionStore.clear();
    vi.unstubAllGlobals();
  }
});
