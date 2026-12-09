// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AudioClipService,
  DialogueService,
  LayerMotionService,
  ProjectSchema,
  upsertCharacterActionEvent,
  type Project,
} from '../../../../src/domain';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import { selectionStore, type TimelineTimeSelectionRef } from '../../../../src/renderer/stores/selectionStore';
import { timelineUiStore } from '../../../../src/renderer/features/timeline/timelineUiStore';
import {
  applyMixedTimelineShift,
  planMixedTimelineShift,
} from '../../../../src/renderer/features/timeline/timelineMixedShift';
import { TimelineDock, type TimelineDockProps } from '../../../../src/renderer/features/timeline/TimelineDock';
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

    // Request +5000ms (past shot end 3000ms) -> clamped to ONE common delta (+1300ms, bounded by BGM end 1700 -> 3000).
    const plan = planMixedTimelineShift(fixture.project, IDS.shot, mixedItems, 5_000);
    expect(plan.clamped).toBe(true);
    expect(plan.effectiveDeltaMs).toBe(1_300);

    // Apply exact +250ms in ONE atomic History step.
    const applied = applyMixedTimelineShift(mixedItems, 250);
    expect(applied.effectiveDeltaMs).toBe(250);
    expect(applied.changed).toBe(true);

    const afterShot = editorProjectStore.getSnapshot()!.project.shots[0]!;
    const xTrack = afterShot.layers
      .find((l) => l.id === fixture.propLayerId)!
      .shotMotion!.tracks.find((t) => t.property === 'transform.offsetX')!;
    // Discrete key shifted by +250ms (snapped to 24fps frame grid: ~750ms).
    expect(xTrack.keys.some((k) => Math.abs(k.timeMs - 750) <= 25)).toBe(true);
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
          createElement(TimelineDock as ComponentType<TimelineDockProps>, {
            docked: true,
            presentation: 'desktop',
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
