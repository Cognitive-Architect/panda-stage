// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AudioClipService,
  DialogueService,
  ProjectSchema,
  applyClipGroupMove,
  planClipGroupMove,
  upsertCharacterActionEvent,
  type Project,
  type TimelineClipRef,
} from '../../../../src/domain';
import { serializeAssetDropPayload } from '../../../../src/renderer/features/assets/AssetDropPayload';
import { StandaloneAudioClip } from '../../../../src/renderer/features/timeline/StandaloneAudioClip';
import { standaloneAudioDrop } from '../../../../src/renderer/features/timeline/StandaloneAudioLane';
import { commitClipGroupMove } from '../../../../src/renderer/features/timeline/timelineClipActions';
import { timelineUiStore } from '../../../../src/renderer/features/timeline/timelineUiStore';
import { audioClipSelectionStore } from '../../../../src/renderer/stores/audioClipSelectionStore';
import { audioClipStore } from '../../../../src/renderer/stores/audioClipStore';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../../../src/renderer/stores/selectionStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import { buildProjectWithAnimation, IDS } from '../../domain/testProject';

const AUDIO_ASSET_ID = '10000000-0000-4000-8000-0000000000a1';
const ACTION_ID = '00000000-0000-4000-8000-000000000604';

function buildMediaRichProject(): Project {
  const base = buildProjectWithAnimation();
  const withAssetsAndAction = ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      {
        id: AUDIO_ASSET_ID,
        kind: 'audio',
        name: '背景音乐.wav',
        relativePath: 'bgm.wav',
        mimeType: 'audio/wav',
        durationMs: 2_000,
        usage: 'uncategorized',
        keywords: [],
      },
    ],
    characters: base.characters.map((character) =>
      character.id !== IDS.character
        ? character
        : {
            ...character,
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
  let project = upsertCharacterActionEvent(withAssetsAndAction, IDS.shot, IDS.layerChar, {
    actionId: ACTION_ID,
    startMs: 400,
    endMs: 1_200,
  });
  const dialogueService = new DialogueService();
  project = dialogueService.create(project, {
    shotId: IDS.shot,
    characterId: IDS.character,
    text: '你好，欢迎来到熊猫舞台！',
    pointTimeMs: 500,
  });
  const createdDialogue = project.shots[0]!.dialogues[0]!;
  project = dialogueService.setTiming(project, {
    shotId: IDS.shot,
    dialogueId: createdDialogue.id,
    startMs: 500,
    endMs: 1_500,
  });
  const audioService = new AudioClipService();
  project = audioService.create(project, {
    shotId: IDS.shot,
    assetId: AUDIO_ASSET_ID,
    role: 'bgm',
    startMs: 600,
    endMs: 1_800,
    offsetMs: 200,
  });
  return project;
}

afterEach(() => {
  selectionStore.clearTimeSelection();
  selectionStore.clear();
  audioClipSelectionStore.clear();
  timelineUiStore.resetForShot();
  timelineUiStore.setSnapEnabled(true);
  editorProjectStore.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('P5-S04 AudioClipService standalone clip operations (#1600)', () => {
  it('supports split, duplicate, rename, and resetTrim with continuous source offsets and 1-History undo', () => {
    const project = buildMediaRichProject();
    editorProjectStore.open('D:/p5-s04-audio.pandastage', project);
    shotStore.select(IDS.shot);
    const clip = editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips[0]!;

    // Split at 1100ms (500ms into clip -> right half offsetMs = 200 + 500 = 700ms)
    audioClipStore.split(clip.id, 1_100);
    let clips = editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips;
    expect(clips).toHaveLength(2);
    expect(clips[0]!.startMs).toBe(600);
    expect(clips[0]!.endMs).toBe(1_100);
    expect(clips[0]!.offsetMs).toBe(200);
    expect(clips[1]!.startMs).toBe(1_100);
    expect(clips[1]!.endMs).toBe(1_800);
    expect(clips[1]!.offsetMs).toBe(700);
    expect(clips[1]!.id).not.toBe(clip.id);

    // Rename left clip
    audioClipStore.rename(clip.id, '开场配乐');
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips[0]!.name).toBe('开场配乐');

    // Reset trim on left clip restores source range cleanly
    audioClipStore.resetTrim(clip.id);
    const resetClip = editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips[0]!;
    expect(resetClip.startMs).toBe(400);
    expect(resetClip.offsetMs).toBe(0);
    expect(resetClip.endMs).toBe(2_400);

    // Duplicate creates a new clip with distinct ID
    const dupId = audioClipStore.duplicate(clip.id, 200);
    clips = editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips;
    expect(clips).toHaveLength(3);
    expect(clips.some((c) => c.id === dupId && c.startMs === 200)).toBe(true);

    // Undo all 4 operations restores original single clip
    editorProjectStore.undo();
    editorProjectStore.undo();
    editorProjectStore.undo();
    editorProjectStore.undo();
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips).toHaveLength(1);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips[0]!.id).toBe(clip.id);
  });
});

describe('P5-S04 TimelineClipGroupService unified group move (#1600)', () => {
  it('moves action + dialogue + BGM together by ONE common feasible delta preserving relative spacing without per-clip clamping', () => {
    const project = buildMediaRichProject();
    const shot = project.shots[0]!;
    const action = shot.timelineEvents.find((e) => e.type === 'character-action')!;
    const dialogue = shot.dialogues[0]!;
    const bgm = shot.audioClips[0]!;
    const clips: TimelineClipRef[] = [
      { kind: 'character-action', clipId: action.id, layerId: IDS.layerChar },
      { kind: 'dialogue', clipId: dialogue.id },
      { kind: 'bgm', clipId: bgm.id },
    ];

    // Request +5000ms -> BGM ends at 1800ms in a 3000ms shot, so common max delta is 1200ms!
    // ALL three clips must shift by exactly +1200ms (no per-clip clamping!).
    const plan = planClipGroupMove(project, {
      shotId: IDS.shot,
      clips,
      requestedDeltaMs: 5_000,
    });
    expect(plan.clamped).toBe(true);
    expect(plan.effectiveDeltaMs).toBe(1_200);
    const next = applyClipGroupMove(project, plan);
    const nextShot = next.shots[0]!;
    const nextAction = nextShot.timelineEvents.find((e) => e.id === action.id)!;
    const nextDialogue = nextShot.dialogues.find((d) => d.id === dialogue.id)!;
    const nextBgm = nextShot.audioClips.find((c) => c.id === bgm.id)!;

    expect(nextAction.startMs).toBe(1_600);
    expect(nextAction.endMs).toBe(2_400);
    expect(nextDialogue.startMs).toBe(1_700);
    expect(nextDialogue.endMs).toBe(2_700);
    expect(nextBgm.startMs).toBe(1_800);
    expect(nextBgm.endMs).toBe(3_000);
    // Relative offsets preserved identically!
    expect(nextDialogue.startMs - nextAction.startMs).toBe(dialogue.startMs - action.startMs);
    expect(nextBgm.startMs - nextDialogue.startMs).toBe(bgm.startMs - dialogue.startMs);

    // Committing via commitClipGroupMove produces exactly 1 History entry
    editorProjectStore.open('D:/p5-s04-group.pandastage', project);
    shotStore.select(IDS.shot);
    const snap = editorProjectStore.getSnapshot()!;
    const res = commitClipGroupMove(snap, editorProjectStore.getProjectInstanceId(), IDS.shot, clips, 300);
    expect(res.committed).toBe(true);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    editorProjectStore.undo();
    expect(editorProjectStore.getSnapshot()!.project).toEqual(snap.project);
  });
});

describe('P5-S04 asset drop snapping and StandaloneAudioClip multi-select (#1600)', () => {
  it('snaps dropped audio assets to playhead/clip edges when enabled and ignores invalid payloads', () => {
    const project = buildMediaRichProject();
    timelineUiStore.seek(1_000, project.shots[0]!.durationMs);
    const payload = serializeAssetDropPayload({
      version: 2,
      type: 'audio',
      assetId: AUDIO_ASSET_ID,
    });
    // Raw drop at 996ms (4px away from playhead 1000ms at 1px/ms) snaps cleanly to 1000ms
    const snapped = standaloneAudioDrop(payload, 996, 0, 1, 3_000, {
      project,
      shotId: IDS.shot,
      snapEnabled: true,
    });
    expect(snapped.startMs).toBe(1_000);
    expect(snapped.guideTimeMs).toBe(1_000);

    // With Alt bypass, lands at exact 996ms without snap guide
    const bypassed = standaloneAudioDrop(payload, 996, 0, 1, 3_000, {
      project,
      shotId: IDS.shot,
      snapEnabled: true,
      bypassAuxSnap: true,
    });
    expect(bypassed.startMs).toBe(996);
    expect(bypassed.guideTimeMs).toBeNull();

    // Non-audio payload rejected without writing project
    const imagePayload = serializeAssetDropPayload({
      version: 2,
      type: 'asset-image',
      assetId: IDS.assetChar,
    });
    expect(() => standaloneAudioDrop(imagePayload, 500, 0, 1, 3_000)).toThrow(/音频素材/);
  });

  it('registers Ctrl+click multi-select in formal selectionStore and opens inspector on double-click', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const project = buildMediaRichProject();
    editorProjectStore.open('D:/p5-s04-clip-ui.pandastage', project);
    shotStore.select(IDS.shot);
    const clip = editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips[0]!;
    const onOpenInspector = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(StandaloneAudioClip, {
            clip,
            displayName: '背景音乐.wav',
            shotId: IDS.shot,
            pixelsPerMs: 0.5,
            selected: false,
            onOpenInspector,
          }),
        );
      });
      const el = container.querySelector<HTMLElement>('[data-testid="standalone-audio-clip"]')!;
      expect(el).not.toBeNull();

      await act(async () => {
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: true, isPrimary: true }));
      });
      expect(selectionStore.getSelectedClips()).toEqual([
        { kind: 'clip', clipKind: 'bgm', clipId: clip.id },
      ]);

      await act(async () => {
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      });
      expect(onOpenInspector).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
