import { BatchTimeEditPanel } from '../../../../src/renderer/features/timeline/BatchTimeEditPanel';
// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AudioClipService,
  applyClipGroupMove,
  DialogueService,
  LayerMotionService,
  ProjectSchema,
  planClipGroupMove,
  upsertCharacterActionEvent,
  type Project,
} from '../../../../src/domain';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { audioClipSelectionStore } from '../../../../src/renderer/stores/audioClipSelectionStore';
import { dialogueSelectionStore } from '../../../../src/renderer/stores/dialogueSelectionStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import { selectionStore, type TimelineTimeSelectionRef } from '../../../../src/renderer/stores/selectionStore';
import { timelineUiStore } from '../../../../src/renderer/features/timeline/timelineUiStore';
import {
  applyMixedTimelineShift,
  planMixedTimelineShift,
  previewMiddleBeat,
} from '../../../../src/renderer/features/timeline/timelineMixedShift';
import { TimelineDock } from '../../../../src/renderer/features/timeline/TimelineDock';
import { PendingDialoguePlacementProvider } from '../../../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineKeyframeInspector } from '../../../../src/renderer/features/properties/TimelineKeyframeInspector';
import { buildProjectWithAnimation, IDS } from '../../domain/testProject';

vi.mock('../../../../src/renderer/shell/productPreviewAudio', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../../../src/renderer/shell/productPreviewAudio')
  >();
  return {
    ...actual,
    PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS: 100,
    useProductPreviewAudio: () => ({
      warning: null,
      prepareForPlayback: async () => ({ ready: true, reason: 'ready', waitedMs: 0 }),
      cancelPlaybackImmediately: vi.fn(),
      syncImmediately: vi.fn(),
    }),
  };
});

const AUDIO_ASSET_ID = '10000000-0000-4000-8000-000000000602';
const ACTION_ID = '20000000-0000-4000-8000-000000000602';

function buildMixedProject(): {
  project: Project;
  dialogueId: string;
  actionEventId: string;
  bgmClipId: string;
  propLayerId: string;
} {
  const base = buildProjectWithAnimation();
  const baseShot = base.shots[0]!;
  const propLayer = baseShot.layers.find((l) => l.id === IDS.layerAsset)!;
  propLayer.cameraSpace = 'screen';

  let project = ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      {
        id: AUDIO_ASSET_ID,
        name: '背景配乐.wav',
        kind: 'audio',
        relativePath: 'bgm.wav',
        mimeType: 'audio/wav',
        durationMs: 4_000,
        usage: 'uncategorized',
        keywords: [],
      },
    ],
    characters: base.characters.map((c) =>
      c.id !== IDS.character
        ? c
        : {
            ...c,
            actions: [
              {
                id: ACTION_ID,
                name: '挥手',
                animationId: base.animations[0]!.id,
                placement: { offsetX: 0, offsetY: 0, scale: 1 },
              },
            ],
          },
    ),
  });

  // 1. Discrete property keys on propLayer: offsetX=100 at 0ms, offsetX=300 at 500ms, offsetX=500 at 1000ms.
  const motionService = new LayerMotionService();
  project = motionService.applyKeys(
    project,
    { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 0 },
    { 'transform.offsetX': 100 },
  );
  project = motionService.applyKeys(
    project,
    { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500 },
    { 'transform.offsetX': 300 },
  );
  project = motionService.applyKeys(
    project,
    { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 1_000 },
    { 'transform.offsetX': 500 },
  );

  // 2. Character action event [400, 1100].
  project = upsertCharacterActionEvent(project, IDS.shot, IDS.layerChar, {
    actionId: ACTION_ID,
    startMs: 400,
    endMs: 1_100,
  });
  const actionEventId = project.shots[0]!.timelineEvents.find(
    (e) => e.type === 'character-action',
  )!.id;

  // 3. Timed dialogue [600, 1400].
  const dialogueService = new DialogueService();
  project = dialogueService.create(project, {
    shotId: IDS.shot,
    characterId: IDS.character,
    text: '混合移动测试对白',
    pointTimeMs: 600,
  });
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  project = dialogueService.setTiming(project, {
    shotId: IDS.shot,
    dialogueId,
    startMs: 600,
    endMs: 1_400,
  });

  // 4. Standalone BGM clip [700, 1700].
  const audioService = new AudioClipService();
  project = audioService.create(project, {
    shotId: IDS.shot,
    assetId: AUDIO_ASSET_ID,
    role: 'bgm',
    startMs: 700,
    endMs: 1_700,
    offsetMs: 0,
  });
  const bgmClipId = project.shots[0]!.audioClips.find((c) => c.role === 'bgm')!.id;

  return {
    project,
    dialogueId,
    actionEventId,
    bgmClipId,
    propLayerId: IDS.layerAsset,
  };
}

function buildSharedVoiceProject() {
  const fixture = buildMixedProject();
  const baseShot = fixture.project.shots[0]!;
  const voiceId = '30000000-0000-4000-8000-000000000602';
  const secondId = '40000000-0000-4000-8000-000000000602';
  const line = { ...baseShot.dialogues[0]!, audioClipId: voiceId };
  const project = ProjectSchema.parse({
    ...fixture.project,
    shots: [{
      ...baseShot,
      dialogues: [line, { ...line, id: secondId, startMs: 1_600, endMs: 2_200 }],
      audioClips: [...baseShot.audioClips, {
        ...baseShot.audioClips[0]!, id: voiceId, role: 'dialogue', startMs: 300, endMs: 2_200,
      }],
    }],
  });
  return { fixture, project, voiceId, line, secondId };
}

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
  selectionStore.clearTimeSelection();
  selectionStore.clear();
  timelineUiStore.seek(0, 3_000);
  editorProjectStore.clear();
});

describe('P5-S06 Mixed-type direct shift (#1602)', () => {
  it('keeps a sub-frame request net-zero and applies one exact bounded delta to keys and clips', () => {
    const fixture = buildMixedProject();
    editorProjectStore.open('F:/tmp/p5-s06-mixed-grid', fixture.project);
    shotStore.select(IDS.shot);
    const items: TimelineTimeSelectionRef[] = [
      {
        kind: 'property-key', layerId: fixture.propLayerId,
        target: { kind: 'layer', layerId: fixture.propLayerId },
        property: 'transform.offsetX', timeMs: 500,
      },
      { kind: 'clip', clipKind: 'bgm', clipId: fixture.bgmClipId },
    ];
    const before = editorProjectStore.getSnapshot()!;
    expect(applyMixedTimelineShift(items, 20)).toMatchObject({ changed: false, effectiveDeltaMs: 0 });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.undo()).toBe(false);

    expect(applyMixedTimelineShift(items, 5_000)).toMatchObject({
      changed: true, clamped: true, effectiveDeltaMs: 1_292,
    });
    const after = editorProjectStore.getSnapshot()!.project.shots[0]!;
    const track = after.layers.find((layer) => layer.id === fixture.propLayerId)!
      .shotMotion!.tracks.find((item) => item.property === 'transform.offsetX')!;
    expect(track.keys.find((key) => key.timeMs === 1_792)?.value).toBe(300);
    expect(after.audioClips.find((clip) => clip.id === fixture.bgmClipId)).toMatchObject({
      startMs: 1_992, endMs: 2_992,
    });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.undo()).toBe(false);
    expect(editorProjectStore.redo()).toBe(true);
  });

  it('uses an exact common offset across different rounded frame phases', () => {
    const fixture = buildMixedProject();
    const service = new LayerMotionService();
    let project = fixture.project;
    for (const timeMs of [542, 583]) {
      project = service.applyKeys(
        project,
        { shotId: IDS.shot, layerId: fixture.propLayerId, timeMs },
        { 'transform.offsetX': timeMs },
      );
    }
    const refs: TimelineTimeSelectionRef[] = [500, 542, 583].map((timeMs) => ({
      kind: 'property-key', layerId: fixture.propLayerId,
      target: { kind: 'layer', layerId: fixture.propLayerId },
      property: 'transform.offsetX', timeMs,
    }));
    refs.push({ kind: 'clip', clipKind: 'bgm', clipId: fixture.bgmClipId });
    expect(planMixedTimelineShift(project, IDS.shot, refs, 60).effectiveDeltaMs).toBe(0);
    const plan = planMixedTimelineShift(project, IDS.shot, refs, 100);
    expect(plan.effectiveDeltaMs).toBe(125);
    expect(plan.discreteKeyPlan?.moves.map((move) => move.toTimeMs - move.key.timeMs)).toEqual([125, 125, 125]);
  });

  it('keeps an audio-only millisecond move and refuses stale gestures from a reopened instance', () => {
    const fixture = buildMixedProject();
    editorProjectStore.open('F:/tmp/p5-s06-audio-grid', fixture.project);
    shotStore.select(IDS.shot);
    const items: TimelineTimeSelectionRef[] = [
      { kind: 'clip', clipKind: 'bgm', clipId: fixture.bgmClipId },
    ];
    const expectedSession = {
      snapshot: editorProjectStore.getSnapshot()!,
      instanceId: editorProjectStore.getProjectInstanceId(),
      shotId: IDS.shot,
    };
    editorProjectStore.open('F:/tmp/p5-s06-audio-grid', fixture.project);
    shotStore.select(IDS.shot);
    const reopened = editorProjectStore.getSnapshot()!;
    expect(() => applyMixedTimelineShift(items, 20, { expectedSession })).toThrow('已失效');
    expect(editorProjectStore.getSnapshot()).toBe(reopened);
    expect(editorProjectStore.undo()).toBe(false);
    expect(applyMixedTimelineShift(items, 20).effectiveDeltaMs).toBe(20);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips
      .find((clip) => clip.id === fixture.bgmClipId)!.startMs).toBe(720);
  });

  it('moves an explicitly selected shared voice clip once with each bound dialogue', () => {
    const { fixture, project, voiceId, line } = buildSharedVoiceProject();
    editorProjectStore.open('F:/tmp/p5-s06-linked-audio', project);
    shotStore.select(IDS.shot);
    const items: TimelineTimeSelectionRef[] = [
      {
        kind: 'property-key', layerId: fixture.propLayerId,
        target: { kind: 'layer', layerId: fixture.propLayerId },
        property: 'transform.offsetX', timeMs: 500,
      },
      { kind: 'clip', clipKind: 'dialogue-audio', clipId: voiceId },
      { kind: 'clip', clipKind: 'dialogue', clipId: line.id },
    ];
    expect(applyMixedTimelineShift(items, 250).effectiveDeltaMs).toBe(250);
    const moved = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(moved.dialogues.map(({ startMs, endMs, audioClipId }) => [startMs, endMs, audioClipId]))
      .toEqual([[850, 1_650, voiceId], [1_850, 2_450, voiceId]]);
    expect(moved.audioClips).toHaveLength(2);
    expect(moved.audioClips.find((clip) => clip.id === voiceId)).toMatchObject({
      startMs: 550, endMs: 2_450,
    });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.undo()).toBe(false);
  });

  it('clamps clip-only travel to the bound voice and to adjacent unselected dialogue', () => {
    const { project, voiceId, line, secondId } = buildSharedVoiceProject();
    const clips = [{ kind: 'dialogue' as const, clipId: line.id }];
    const voiceBound = planClipGroupMove(project, { shotId: IDS.shot, clips, requestedDeltaMs: -500 });
    expect(voiceBound).toMatchObject({ effectiveDeltaMs: -300, clamped: true });
    const moved = applyClipGroupMove(project, voiceBound).shots[0]!;
    const movedLine = moved.dialogues.find((dialogue) => dialogue.id === line.id)!;
    expect(movedLine.startMs).toBe(300);
    expect(movedLine.audioClipId).not.toBe(voiceId);
    expect(moved.audioClips.find((clip) => clip.id === movedLine.audioClipId)?.startMs).toBe(0);
    expect(moved.dialogues.find((dialogue) => dialogue.id === secondId)?.startMs).toBe(1_600);
    expect(moved.audioClips.find((clip) => clip.id === voiceId)?.startMs).toBe(300);

    const neighborBound = planClipGroupMove(project, { shotId: IDS.shot, clips, requestedDeltaMs: 700 });
    expect(neighborBound).toMatchObject({ effectiveDeltaMs: 200, clamped: true });
    const adjacent = applyClipGroupMove(project, neighborBound).shots[0]!.dialogues;
    expect(adjacent.find((dialogue) => dialogue.id === line.id)?.endMs).toBe(1_600);
    expect(adjacent.find((dialogue) => dialogue.id === secondId)?.startMs).toBe(1_600);
  });

  it('shifts discrete property key + character action + dialogue + BGM together by ONE common feasible delta in 1 History commit', () => {
    const fixture = buildMixedProject();
    editorProjectStore.open('F:/tmp/p5-s06-mixed', fixture.project);
    shotStore.select(IDS.shot);

    const mixedItems: TimelineTimeSelectionRef[] = [
      {
        kind: 'property-key',
        layerId: fixture.propLayerId,
        target: { kind: 'layer', layerId: fixture.propLayerId },
        property: 'transform.offsetX',
        timeMs: 500,
      },
      { kind: 'clip', clipKind: 'character-action', clipId: fixture.actionEventId, layerId: IDS.layerChar },
      { kind: 'clip', clipKind: 'dialogue', clipId: fixture.dialogueId },
      { kind: 'clip', clipKind: 'bgm', clipId: fixture.bgmClipId },
    ];

    // Request +5000ms (past shot end 3000ms) -> clamped to the last common grid offset (+1292ms, bounded by BGM’s end).
    const plan = planMixedTimelineShift(fixture.project, IDS.shot, mixedItems, 5_000);
    expect(plan.clamped).toBe(true);
    expect(plan.effectiveDeltaMs).toBe(1_292);

    // Apply exact +250ms in ONE atomic History step.
    const applied = applyMixedTimelineShift(mixedItems, 250);
    expect(applied.effectiveDeltaMs).toBe(250);
    expect(applied.changed).toBe(true);

    const afterShot = editorProjectStore.getSnapshot()!.project.shots[0]!;
    const xTrack = afterShot.layers
      .find((l) => l.id === fixture.propLayerId)!
      .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!;
    expect(xTrack.keys.find((key) => key.timeMs === 750)?.value).toBe(300);
    const afterAction = afterShot.timelineEvents.find((e) => e.id === fixture.actionEventId)!;
    expect('startMs' in afterAction && afterAction.startMs).toBe(650);
    const afterDialogue = afterShot.dialogues.find((d) => d.id === fixture.dialogueId)!;
    expect(afterDialogue.startMs).toBe(850);
    const afterBgm = afterShot.audioClips.find((c) => c.id === fixture.bgmClipId)!;
    expect(afterBgm.startMs).toBe(950);

    // Single Undo restores ALL 4 object types together!
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.undo()).toBe(false);
    const undoneShot = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(undoneShot.dialogues.find((d) => d.id === fixture.dialogueId)!.startMs).toBe(600);
    expect(undoneShot.audioClips.find((c) => c.id === fixture.bgmClipId)!.startMs).toBe(700);
    expect(
      undoneShot.layers
        .find((l) => l.id === fixture.propLayerId)!
        .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!
        .keys.some((k) => k.timeMs === 500),
    ).toBe(true);
  });
});

describe('#1636 mounted timeline group gestures', () => {
  function mountMixed(fixture: ReturnType<typeof buildMixedProject>) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1060);
    editorProjectStore.open('F:/tmp/p5-review-direct-manipulation', fixture.project);
    shotStore.select(IDS.shot);
    timelineUiStore.setViewMode('dopesheet');
    timelineUiStore.setTrackFilter('all');
    timelineUiStore.setExpanded(true);
    timelineUiStore.setSnapEnabled(false);
    timelineUiStore.setZoom(1, 0);

    const container = document.createElement('div');
    mountedContainer = container;
    document.body.appendChild(container);
    mountedRoot = createRoot(container);
    act(() => mountedRoot!.render(createElement(PendingDialoguePlacementProvider, null,
      createElement(TimelineDock))));
    width.mockRestore();
    const stack = container.querySelector<HTMLDivElement>('[data-timeline-layer="track-stack"]')!;
    expect(stack).not.toBeNull();
    Object.assign(stack, {
      setPointerCapture: vi.fn(), releasePointerCapture: vi.fn(), hasPointerCapture: () => true,
    });
    const scale = Number(container.querySelector<HTMLElement>('[data-testid="timeline-ruler-scroll"]')?.dataset.pixelsPerMs);
    expect(scale).toBeGreaterThan(0);
    return { container, stack, scale };
  }

  function pointer(element: Element, type: string, x: number, y = 0, ctrlKey = false) {
    act(() => element.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 51,
      isPrimary: true, button: 0, ctrlKey,
    })));
  }

  function positions(fixture: ReturnType<typeof buildMixedProject>) {
    const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
    return [
      shot.layers.find(({ id }) => id === fixture.propLayerId)?.shotMotion?.tracks
        .find(({ property }) => property === 'transform.offsetX')?.keys.find(({ value }) => value === 300)?.timeMs,
      shot.timelineEvents.find(({ id }) => id === fixture.actionEventId)?.startMs,
      shot.dialogues.find(({ id }) => id === fixture.dialogueId)?.startMs,
      shot.audioClips.find(({ id }) => id === fixture.bgmClipId)?.startMs,
    ];
  }

  it('drags a real selected key, action, subtitle and BGM, preserving spacing and one undo/redo', () => {
    const fixture = buildMixedProject();
    const { stack, scale } = mountMixed(fixture);
    const key = stack.querySelector<HTMLButtonElement>(
      `[data-testid="timeline-summary-key"][data-layer-id="${fixture.propLayerId}"][data-time-ms="500"]`,
    )!;
    const action = stack.querySelector<HTMLElement>(`[data-action-id="${fixture.actionEventId}"] button`)!;
    const dialogue = stack.querySelector<HTMLElement>(`[data-dialogue-id="${fixture.dialogueId}"]`)!;
    const bgm = stack.querySelector<HTMLElement>(`[data-timeline-clip-id="${fixture.bgmClipId}"]`)!;
    expect([key, action, dialogue, bgm].every(Boolean)).toBe(true);
    act(() => key.click());
    for (const clip of [action, dialogue, bgm]) {
      pointer(clip, 'pointerdown', 100, 1, true);
      pointer(clip, 'pointerup', 100, 1, true);
    }
    expect(selectionStore.getSelectedTimeItems().map(({ kind }) => kind)).toEqual([
      'property-key', 'clip', 'clip', 'clip',
    ]);
    const before = editorProjectStore.getSnapshot()!;
    const initial = [500, 400, 600, 700];
    expect(positions(fixture)).toEqual(initial);

    // Visible but off-grid movement: 20 ms is closer to no common frame shift.
    pointer(bgm, 'pointerdown', 100);
    pointer(stack, 'pointermove', 100 + 20 * scale);
    pointer(stack, 'pointerup', 100 + 20 * scale);
    expect(editorProjectStore.getSnapshot()).toBe(before);

    // Boundary-limited drag previews 1,292 ms together but cancel does not write.
    pointer(key, 'pointerdown', 100);
    pointer(stack, 'pointermove', 100 + 5_000 * scale);
    expect(stack.querySelector('[data-testid="timeline-group-preview"]')?.getAttribute('data-delta-ms')).toBe('1292');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    pointer(stack, 'pointercancel', 100 + 5_000 * scale);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(stack.querySelector('[data-testid="timeline-group-preview"]')).toBeNull();

    // A new selection in a second panel also invalidates the still-captured gesture.
    pointer(key, 'pointerdown', 100);
    pointer(stack, 'pointermove', 100 + 250 * scale);
    const captured = selectionStore.getSelectedTimeItems();
    act(() => selectionStore.selectTimeItems(captured.slice(0, 1)));
    pointer(stack, 'pointerup', 100 + 250 * scale);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(selectionStore.getSelectedTimeItems()).toHaveLength(1);
    act(() => selectionStore.selectTimeItems(captured));

    // Anchor the same group on a clip this time; completing it commits only once.
    pointer(action, 'pointerdown', 100);
    pointer(stack, 'pointermove', 100 + 250 * scale);
    expect(stack.querySelector('[data-testid="timeline-group-preview"]')?.getAttribute('data-delta-ms')).toBe('250');
    expect(positions(fixture)).toEqual(initial);
    pointer(stack, 'pointerup', 100 + 250 * scale);
    expect(positions(fixture)).toEqual(initial.map((time) => time + 250));
    expect(editorProjectStore.getSnapshot()!.revision).toBe(before.revision + 1);
    expect(selectionStore.getSelectedPropertyKeys()[0]?.timeMs).toBe(750);
    expect(selectionStore.getSelectedClips()).toHaveLength(3);
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.undo()).toBe(false);
    });
    expect(positions(fixture)).toEqual(initial);
    act(() => expect(editorProjectStore.redo()).toBe(true));
    expect(positions(fixture)).toEqual(initial.map((time) => time + 250));
  });

  it('box-selects actual clips, reuses that selection in Batch Time, and drags clips without a key', () => {
    const fixture = buildMixedProject();
    const { stack, scale, container } = mountMixed(fixture);
    const action = stack.querySelector<HTMLElement>(`[data-action-id="${fixture.actionEventId}"]`)!;
    const dialogue = stack.querySelector<HTMLElement>(`[data-dialogue-id="${fixture.dialogueId}"]`)!;
    const bgm = stack.querySelector<HTMLElement>(`[data-timeline-clip-id="${fixture.bgmClipId}"]`)!;
    vi.spyOn(action, 'getBoundingClientRect').mockReturnValue(new DOMRect(150, 110, 90, 12));
    vi.spyOn(dialogue, 'getBoundingClientRect').mockReturnValue(new DOMRect(160, 130, 90, 12));
    vi.spyOn(bgm, 'getBoundingClientRect').mockReturnValue(new DOMRect(170, 150, 90, 12));

    pointer(stack, 'pointerdown', 100, 100);
    pointer(stack, 'pointermove', 300, 180);
    pointer(stack, 'pointerup', 300, 180);
    // The synthesized click after releasing a box must not erase its result.
    act(() => stack.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })));
    expect(selectionStore.getSelectedClips().map((item) => item.clipKind).sort()).toEqual([
      'bgm', 'character-action', 'dialogue',
    ]);

    act(() => container.querySelector<HTMLButtonElement>('[data-testid="timeline-batch-time-toggle"]')!.click());
    expect(container.textContent).toContain('使用时间轴已选 3 项');
    expect(container.querySelector('[data-testid="batch-time-dialogue-list"]')).toBeNull();
    const apply = container.querySelector<HTMLButtonElement>('[data-testid="batch-time-apply"]')!;
    expect(apply.disabled).toBe(false);
    act(() => apply.click());
    expect(positions(fixture)).toEqual([500, 900, 1_100, 1_200]);
    act(() => { expect(editorProjectStore.undo()).toBe(true); });
    expect(positions(fixture)).toEqual([500, 400, 600, 700]);

    const before = editorProjectStore.getSnapshot()!;
    pointer(bgm, 'pointerdown', 100);
    pointer(stack, 'pointermove', 100 + 221 * scale);
    expect(stack.querySelector('[data-testid="timeline-group-preview"]')?.getAttribute('data-delta-ms')).toBe('221');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    pointer(stack, 'pointerup', 100 + 221 * scale);
    expect(positions(fixture)).toEqual([500, 621, 821, 921]);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(before.revision + 1);
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.undo()).toBe(false);
    });
    expect(positions(fixture)).toEqual([500, 400, 600, 700]);
  });

  it('keeps a hidden action out of Batch Time and cancels direct drag if selected-only layer membership changes', () => {
    const fixture = buildMixedProject();
    const { container, stack, scale } = mountMixed(fixture);
    const bgm = stack.querySelector<HTMLElement>(`[data-timeline-clip-id="${fixture.bgmClipId}"]`)!;
    const action = stack.querySelector<HTMLElement>(`[data-action-id="${fixture.actionEventId}"] button`)!;
    pointer(action, 'pointerdown', 100, 1, true);
    pointer(bgm, 'pointerdown', 100, 1, true);
    act(() => {
      selectionStore.select(IDS.layerChar);
      timelineUiStore.setTrackFilter('selected');
    });
    const before = editorProjectStore.getSnapshot()!;
    pointer(bgm, 'pointerdown', 100);
    pointer(stack, 'pointermove', 100 + 250 * scale);
    expect(stack.querySelector('[data-testid="timeline-group-preview"]')).not.toBeNull();
    act(() => selectionStore.select(IDS.layerAsset));
    pointer(stack, 'pointerup', 100 + 250 * scale);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(stack.querySelector('[data-testid="timeline-group-preview"]')).toBeNull();

    act(() => selectionStore.selectTimeItems(selectionStore.getSelectedClips().filter((item) => item.clipKind === 'character-action')));
    expect(selectionStore.getSelectedClips()).toHaveLength(1);
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="timeline-batch-time-toggle"]')!.click());
    expect(container.querySelector<HTMLInputElement>(
      `[data-testid="batch-time-action-list"] input:checked`,
    )).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-testid="batch-time-apply"]')?.disabled).toBe(true);
  });

  it('keeps native dialogue-only multi-selection and moves bound voice when dragging an actual mixed clip group', () => {
    const { fixture, project, voiceId, line, secondId } = buildSharedVoiceProject();
    const { stack, scale } = mountMixed({ ...fixture, project });
    const subtitle = stack.querySelector<HTMLElement>(`[data-dialogue-id="${line.id}"]`)!;
    const second = stack.querySelector<HTMLElement>(`[data-dialogue-id="${secondId}"]`)!;
    const voice = stack.querySelector<HTMLElement>(`[data-timeline-clip-id="${voiceId}"]`)!;
    const bgm = stack.querySelector<HTMLElement>(`[data-timeline-clip-id="${fixture.bgmClipId}"]`)!;
    pointer(subtitle, 'pointerdown', 100, 1, true);
    pointer(second, 'pointerdown', 100, 1, true);
    expect(dialogueSelectionStore.getSelectedDialogueIds()).toEqual([line.id, secondId]);
    pointer(voice, 'pointerdown', 100, 1, true);
    pointer(bgm, 'pointerdown', 100, 1, true);

    // A plain click on a grouped clip focuses its existing inspector without
    // turning the timeline's group into a single selection.
    pointer(bgm, 'pointerdown', 100);
    pointer(stack, 'pointerup', 100);
    expect(audioClipSelectionStore.getSelectedAudioClipId()).toBe(fixture.bgmClipId);
    expect(selectionStore.getSelectedClips()).toHaveLength(4);
    pointer(bgm, 'pointerdown', 100, 1, true);
    expect(audioClipSelectionStore.getSelectedAudioClipId()).toBeNull();
    expect(bgm.getAttribute('aria-pressed')).toBe('false');
    pointer(bgm, 'pointerdown', 100, 1, true);

    const before = editorProjectStore.getSnapshot()!;
    pointer(voice, 'pointerdown', 100);
    pointer(stack, 'pointermove', 100 + 200 * scale);
    expect(stack.querySelector('[data-testid="timeline-group-preview"]')?.getAttribute('data-delta-ms')).toBe('200');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    pointer(stack, 'pointerup', 100 + 200 * scale);
    const after = editorProjectStore.getSnapshot()!;
    const moved = after.project.shots[0]!;
    expect(after.revision).toBe(before.revision + 1);
    expect(moved.dialogues.map((entry) => [entry.startMs, entry.audioClipId])).toEqual([
      [800, voiceId], [1_800, voiceId],
    ]);
    expect(moved.audioClips.find(({ id }) => id === voiceId)?.startMs).toBe(500);
    expect(moved.audioClips.find(({ id }) => id === fixture.bgmClipId)?.startMs).toBe(900);
  });
});

describe('P5-S06 Visual Spacer tool inside TimelineDock (#1602)', () => {
  it('opens Spacer bar, previews participating items, applies gap in 1 History commit, and exposes real unsupported diagnostics', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const fixture = buildMixedProject();
    editorProjectStore.open('F:/tmp/p5-s06-spacer', fixture.project);
    shotStore.select(IDS.shot);
    timelineUiStore.seek(300, 3_000);
    timelineUiStore.setExpanded(true);

    mountedContainer = document.createElement('div');
    document.body.appendChild(mountedContainer);
    mountedRoot = createRoot(mountedContainer);

    act(() => {
      mountedRoot!.render(
        createElement(
          PendingDialoguePlacementProvider,
          null,
          createElement(TimelineDock, {
            panelVisible: true,
          }),
        ),
      );
    });

    const spacerToggle = mountedContainer.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-spacer-toggle"]',
    );
    expect(spacerToggle).not.toBeNull();
    act(() => {
      spacerToggle!.click();
    });

    const spacerBar = mountedContainer.querySelector('[data-testid="timeline-spacer-bar"]');
    expect(spacerBar).not.toBeNull();
    expect(mountedContainer.querySelector('[data-testid="spacer-plan-summary"]')?.textContent).toContain(
      '顺移 1 条对白',
    );
    // Standalone BGM clip is genuinely unsupported by InsertGap -> reported honestly!
    expect(mountedContainer.querySelector('[data-testid="spacer-unsupported-diagnostic"]')).not.toBeNull();

    // Apply default +500ms gap at 300ms (whole shot) -> 1 History step.
    const applyBtn = mountedContainer.querySelector<HTMLButtonElement>('[data-testid="spacer-apply"]');
    expect(applyBtn?.disabled).toBe(false);
    act(() => {
      applyBtn!.click();
    });

    const afterShot = editorProjectStore.getSnapshot()!.project.shots[0]!;
    expect(afterShot.dialogues.find((d) => d.id === fixture.dialogueId)!.startMs).toBe(1_100);
    const afterAction = afterShot.timelineEvents.find((e) => e.id === fixture.actionEventId)!;
    expect('startMs' in afterAction && afterAction.startMs).toBe(900);

    // Single Undo restores original positions cleanly.
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.undo()).toBe(false);
    });
    expect(
      editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues.find(
        (d) => d.id === fixture.dialogueId,
      )!.startMs,
    ).toBe(600);
  });
});

describe('P5-S06 Cross-panel TimelineKeyframeInspector (#1602)', () => {
  it('edits authored keyframe value without confusing with playhead evaluation, and only locates Timeline on explicit click', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const fixture = buildMixedProject();
    editorProjectStore.open('F:/tmp/p5-s06-inspector', fixture.project);
    shotStore.select(IDS.shot);
    // Playhead sits at 0ms (evaluated offsetX=100), while selected keyframe is at 500ms (authored offsetX=300).
    timelineUiStore.seek(0, 3_000);
    selectionStore.selectTimeItems([
      {
        kind: 'property-key',
        layerId: fixture.propLayerId,
        target: { kind: 'layer', layerId: fixture.propLayerId },
        property: 'transform.offsetX',
        timeMs: 500,
      },
    ]);

    mountedContainer = document.createElement('div');
    document.body.appendChild(mountedContainer);
    mountedRoot = createRoot(mountedContainer);

    act(() => {
      mountedRoot!.render(
        createElement(TimelineKeyframeInspector, {
          project: editorProjectStore.getSnapshot()!.project,
          shotId: IDS.shot,
        }),
      );
    });

    // Passive selection NEVER moved the playhead from 0ms!
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);

    // Displays AUTHORED value (300), NOT playhead evaluated value (100).
    const valueInput = mountedContainer.querySelector<HTMLInputElement>(
      '[data-testid="keyframe-inspector-value"]',
    );
    expect(valueInput).not.toBeNull();
    expect(Number(valueInput!.value)).toBe(300);

    // Editing authored value writes to formal track at 500ms in 1 History step.
    act(() => {
      valueInput!.value = '420';
      valueInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const updatedKey = editorProjectStore
      .getSnapshot()!
      .project.shots[0]!.layers.find((l) => l.id === fixture.propLayerId)!
      .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!
      .keys.find((k) => k.timeMs === 500)!;
    expect(updatedKey.value).toBe(420);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);

    // Explicit click on "定位到时间轴" seeks playhead to 500ms.
    const locateBtn = mountedContainer.querySelector<HTMLButtonElement>(
      '[data-testid="inspector-locate-keyframe"]',
    );
    act(() => {
      locateBtn!.click();
    });
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(500);
  });
});

it('previews a middle pose with a real SFX placement, fixes the neighboring keys, and adopts once', () => {
  const fixture = buildMixedProject();
  const sound = new AudioClipService().create(fixture.project, { shotId: IDS.shot, assetId: AUDIO_ASSET_ID,
    role: 'sfx', startMs: 475, endMs: 560, offsetMs: 0 });
  const clip = sound.shots[0]!.audioClips.find(row => row.role === 'sfx')!;
  const items: TimelineTimeSelectionRef[] = [
    { kind: 'property-key', layerId: fixture.propLayerId, target: { kind: 'layer', layerId: fixture.propLayerId },
      property: 'transform.offsetX', timeMs: 500 },
    { kind: 'clip', clipKind: 'sfx', clipId: clip.id },
  ];
  editorProjectStore.open('F:/tmp/middle-beat', sound);
  shotStore.select(IDS.shot);
  const before = editorProjectStore.getSnapshot()!;
  const preview = previewMiddleBeat(before.project, IDS.shot, items, 125);
  const track = (p: Project) => p.shots[0]!.layers.find(row => row.id === fixture.propLayerId)!
    .shotMotion!.tracks.find(row => row.property === 'transform.offsetX')!;
  expect(preview.fixed.map(row => row.atMs)).toEqual([0, 1000]);
  expect(preview).toMatchObject({ impactStartMs: 0, impactEndMs: 1000 });
  expect(preview.sound[0]).toMatchObject({ fromMs: 475, toMs: 600, endMs: 685, overlaps: ['混合移动测试对白'] });
  expect(track(preview.project).keys).toEqual(track(before.project).keys.map(row =>
    row.timeMs === 500 ? { ...row, timeMs: 625 } : row));
  expect(preview.project.shots[0]!.dialogues).toEqual(before.project.shots[0]!.dialogues);
  expect(preview.project.shots[0]!.audioClips.find(row => row.id === fixture.bgmClipId)).toEqual(
    before.project.shots[0]!.audioClips.find(row => row.id === fixture.bgmClipId));
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(() => previewMiddleBeat(before.project, IDS.shot, items, 750)).toThrow('越过固定关键帧');
  // Ordinary group movements remain available, even when crossing a neighbor was intentional.
  expect(planMixedTimelineShift(before.project, IDS.shot, items, 750).changed).toBe(true);
  expect(applyMixedTimelineShift(items, 125, { preserveMiddleBeat: true }).changed).toBe(true);
  const adopted = editorProjectStore.getSnapshot()!.project;
  expect(adopted.shots).toEqual(preview.project.shots);
  expect(ProjectSchema.parse(JSON.parse(JSON.stringify(adopted))).shots).toEqual(adopted.shots);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(before.project.shots);
  expect(editorProjectStore.undo()).toBe(false);
  expect(editorProjectStore.redo()).toBe(true);
});

it('reports increased existing dialogue overlap, not just newly intersecting clips', () => {
  const fixture = buildMixedProject();
  const project = new AudioClipService().create(fixture.project, { shotId: IDS.shot, assetId: AUDIO_ASSET_ID,
    role: 'sfx', startMs: 550, endMs: 610, offsetMs: 0 });
  const clip = project.shots[0]!.audioClips.find(row => row.role === 'sfx')!;
  const items: TimelineTimeSelectionRef[] = [
    { kind: 'property-key', layerId: fixture.propLayerId, target: { kind: 'layer', layerId: fixture.propLayerId },
      property: 'transform.offsetX', timeMs: 500 },
    { kind: 'clip', clipKind: 'sfx', clipId: clip.id },
  ];
  expect(previewMiddleBeat(project, IDS.shot, items, 125).sound[0]?.overlaps).toEqual(['混合移动测试对白']);
});

it('labels fixed middle poses by layer, localized property and authored time', () => {
  const fixture = buildMixedProject();
  const motion = new LayerMotionService();
  let project = fixture.project;
  for (const [timeMs, value] of [[0, 1], [500, 2], [1000, 3]] as const) {
    project = motion.applyKeys(project, { shotId: IDS.shot, layerId: fixture.propLayerId, timeMs },
      { 'transform.scaleX': value });
  }
  const layer = project.shots[0]!.layers.find(row => row.id === fixture.propLayerId)!;
  const items: TimelineTimeSelectionRef[] = (['transform.offsetX', 'transform.scaleX'] as const).map(property => ({
    kind: 'property-key', layerId: layer.id, target: { kind: 'layer', layerId: layer.id }, property, timeMs: 500,
  }));
  const preview = previewMiddleBeat(project, IDS.shot, items, 125);
  expect(preview.fixed).toHaveLength(4);
  expect(preview.fixed).toEqual(expect.arrayContaining([
    { label: layer.name + ' · 水平位置', atMs: 0 },
    { label: layer.name + ' · 水平位置', atMs: 1000 },
    { label: layer.name + ' · 水平缩放', atMs: 0 },
    { label: layer.name + ' · 水平缩放', atMs: 1000 },
  ]));
});


it('scrubs the actual candidate SFX window, including trim and the fixed-pose clock; cancelling stops sound without Project writes', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fixture = buildMixedProject();
  const project = new AudioClipService().create(fixture.project, { shotId: IDS.shot, assetId: AUDIO_ASSET_ID,
    role: 'sfx', startMs: 475, endMs: 1075, offsetMs: 100 });
  const clip = project.shots[0]!.audioClips.find(row => row.role === 'sfx')!;
  const items: TimelineTimeSelectionRef[] = [
    { kind: 'property-key', layerId: fixture.propLayerId, target: { kind: 'layer', layerId: fixture.propLayerId },
      property: 'transform.offsetX', timeMs: 500 },
    { kind: 'clip', clipKind: 'sfx', clipId: clip.id },
  ];
  editorProjectStore.open('F:/tmp/middle-beat-audio', project); shotStore.select(IDS.shot);
  const before = editorProjectStore.getSnapshot()!;
  const play = vi.fn<(window: NonNullable<ReturnType<typeof previewMiddleBeat>['soundWindow']>) => boolean>(() => true), stop = vi.fn();
  mountedContainer = document.createElement('div'); document.body.append(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => mountedRoot!.render(createElement(BatchTimeEditPanel, {
    project: before.project, shot: before.project.shots[0]!, timeSelection: items, onClose: () => undefined,
    auditionMiddleSound: play, stopMiddleSound: stop,
  })));
  const mode = [...mountedContainer.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find(el =>
    el.parentElement?.textContent?.includes('固定前后关键姿势，只改中间一拍'))!;
  act(() => mode.click());
  const scrub = mountedContainer.querySelector<HTMLButtonElement>('button[aria-label="偏移（秒）拖动调值"]')!;
  Object.assign(scrub, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn(), hasPointerCapture: () => true });
  const pointer = (type: string, x: number) => act(() => scrub.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, clientX: x, pointerId: 54, isPrimary: true, button: 0,
  })));
  pointer('pointerdown', 100);
  pointer('pointermove', 92); // .50 - .40 => candidate +0.10s, snapped at the formal grid.
  expect(play).toHaveBeenCalledTimes(1);
  expect(play.mock.calls[0]![0]).toMatchObject({ startMs: 0, clips: [{ id: clip.id, startMs: 558, endMs: 1158, offsetMs: 100 }] });
  pointer('pointermove', 95); // another candidate with same fixed anchor and later audio.
  expect(play).toHaveBeenCalledTimes(2);
  const window = play.mock.calls[1]![0] as ReturnType<typeof previewMiddleBeat>['soundWindow'];
  expect(window?.startMs).toBe(0);
  expect(window?.clips[0]?.startMs).toBeGreaterThan(558);
  const stopCount = stop.mock.calls.length;
  // Releasing before the scheduled clap starts must leave the bounded pass alive.
  vi.spyOn(scrub, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  pointer('pointerup', 95);
  expect(stop.mock.calls.length).toBe(stopCount);
  act(() => globalThis.window.dispatchEvent(new Event('blur')));
  expect(stop.mock.calls.length).toBeGreaterThan(stopCount);
  pointer('pointerdown', 100);
  pointer('pointermove', 97);
  const cancelCount = stop.mock.calls.length;
  pointer('pointercancel', 97);
  expect(stop.mock.calls.length).toBeGreaterThan(cancelCount);
  expect(editorProjectStore.getSnapshot()).toBe(before);
});

it('keeps a single original-clock audition reference when fixed poses are distant, and refuses a candidate outside it', () => {
  const fixture = buildMixedProject();
  let project = ProjectSchema.parse({ ...fixture.project,
    shots: fixture.project.shots.map(shot => ({ ...shot, durationMs: 5000 })) });
  const motion = new LayerMotionService();
  for (const timeMs of [0, 2000, 3000]) {
    project = motion.applyKeys(project, { shotId: IDS.shot, layerId: fixture.propLayerId, timeMs },
      { 'transform.offsetY': timeMs / 10 });
  }
  project = new AudioClipService().create(project, { shotId: IDS.shot, assetId: AUDIO_ASSET_ID,
    role: 'sfx', startMs: 2000, endMs: 3200, offsetMs: 100 });
  const clip = project.shots[0]!.audioClips.find(row => row.role === 'sfx')!;
  const items: TimelineTimeSelectionRef[] = [
    { kind: 'property-key', layerId: fixture.propLayerId, target: { kind: 'layer', layerId: fixture.propLayerId },
      property: 'transform.offsetY', timeMs: 2000 },
    { kind: 'clip', clipKind: 'sfx', clipId: clip.id },
  ];
  const early = previewMiddleBeat(project, IDS.shot, items, -250);
  const late = previewMiddleBeat(project, IDS.shot, items, 125);
  expect(early.soundWindow).toMatchObject({ startMs: 1250, endMs: 3050,
    clips: [{ startMs: 1750, endMs: 2950, offsetMs: 100 }] });
  expect(late.soundWindow).toMatchObject({ startMs: 1250, endMs: 3050,
    clips: [{ startMs: 2125, endMs: 3325, offsetMs: 100 }] });
  // The lead-in is included but the unrelated tail may be clipped by the mixer.
  expect(late.soundWindow!.clips[0]!.startMs + 200).toBe(2325);
  expect(late.soundWindow!.clips[0]!.startMs + 200).toBeLessThan(late.soundWindow!.endMs);
  expect(previewMiddleBeat(project, IDS.shot, items, -1000).soundWindow).toBeUndefined();
});
