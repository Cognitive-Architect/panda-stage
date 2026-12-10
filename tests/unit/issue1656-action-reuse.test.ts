// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyActionRecipe, deleteUserMotionPreset, evaluateShotAtTime, LayerMotionService, LayerService,
  migrateProject, motionPresetRecipeReferences, ProjectSchema, renameUserMotionPreset, saveActionRecipe,
  type AudioClip, type Project,
} from '../../src/domain';
import { ActionRecipeControls } from '../../src/renderer/features/actions/ActionRecipeControls';
import { AnimationSegmentControls } from '../../src/renderer/features/actions/AnimationSegmentControls';
import { AudioMotionControls } from '../../src/renderer/features/actions/AudioMotionControls';
import { UserMotionPresetControls } from '../../src/renderer/features/actions/UserMotionPresetControls';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import type { AssetPreviewAudioReadRequest } from '../../src/shared/asset-preview-audio-api';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { buildProject, IDS } from './domain/testProject';

const newId = (index: number) => '93000000-0000-4000-8000-' + String(index).padStart(12, '0');
const TARGET = { shotId: IDS.shot, layerId: IDS.layerAsset };
let container: HTMLDivElement;
let root: Root;

function open(project: Project, layerId: string = TARGET.layerId) {
  editorProjectStore.open('D:/s02-action-reuse.pandastage', project);
  shotStore.select(IDS.shot);
  selectionStore.select(layerId);
}

function projectNow() {
  return editorProjectStore.getSnapshot()!.project;
}

async function click(label: string) {
  const item = [...container.querySelectorAll('button')].find(({ textContent }) => textContent === label)!;
  expect(item, label).toBeDefined();
  expect(item.disabled, label).toBe(false);
  await act(async () => item.click());
}

async function edit(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  editorProjectStore.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('#1656 action reuse', () => {
  it.each(['dialogue', 'bgm', 'sfx'] as const)(
    'uses trimmed %s for real editor waveform, editable animation and preview/apply parity',
    async (role) => {
      const seed = buildProject();
      const clip: AudioClip = {
        id: newId(1), name: '录音', assetId: newId(2), role,
        startMs: 500, endMs: 1000, offsetMs: 250, volume: 1,
      };
      const line = {
        id: newId(3), text: '对白台词', characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
        subtitleStyleId: IDS.subtitle, startMs: 100, endMs: 400, audioClipId: clip.id,
      };
      const project = ProjectSchema.parse({ ...seed, assets: [...seed.assets, {
        id: clip.assetId, kind: 'audio', name: '录音', relativePath: 'assets/s02.wav',
        mimeType: 'audio/wav', sha256: 'a'.repeat(64), durationMs: 2000,
      }], shots: [{ ...seed.shots[0], durationMs: 3000, audioClips: [clip], dialogues: role === 'dialogue' ? [line] : [] }] });
      const pcm = new Float32Array(2000);
      for (let index = 330; index < 650; index++) pcm[index] = index % 2 ? 0.55 : -0.55;
      const readAudio = vi.fn(async (request: AssetPreviewAudioReadRequest) => ({
        ok: true, status: 'ready', assetId: request.assetId, mimeType: 'audio/wav',
        byteLength: 4, bytes: new Uint8Array([1, 2, 3, 4]),
      }));
      vi.stubGlobal('pandaStage', { assets: { readAudio } });
      vi.stubGlobal('AudioContext', class {
        state = 'running';
        sampleRate = 1000;
        close = async () => undefined;
        decodeAudioData = async () => ({
          length: 2000, duration: 2, sampleRate: 1000, numberOfChannels: 1,
          getChannelData: () => pcm,
        });
      });
      open(project);
      const onPreview = vi.fn();
      function Harness() {
        const current = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!.project;
        const shot = current.shots[0]!;
        return createElement(AudioMotionControls, {
          embedded: true, shot, layer: shot.layers.find(({ id }) => id === TARGET.layerId)!, onPreview,
        });
      }
      await act(async () => root.render(createElement(Harness)));
      const choice = container.querySelector('select')!;
      expect(choice.options[1]?.textContent).toContain({ dialogue: '对白', bgm: 'BGM', sfx: '音效' }[role]);
      await act(async () => {
        choice.value = clip.id;
        choice.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await vi.waitFor(() => expect(container.querySelector('svg[aria-label="音源波形与所选时间范围"] path')).not.toBeNull());
      const snapshot = editorProjectStore.getSnapshot()!;
      const undo = editorProjectStore.history.getSnapshot().undoCount;
      if (role !== 'bgm') {
        await click('预览动作');
        expect(onPreview).toHaveBeenCalledExactlyOnceWith(expect.anything(), 500);
        expect(editorProjectStore.getSnapshot()).toBe(snapshot);
      }
      await click('应用动作');
      expect(readAudio).toHaveBeenCalledWith(expect.objectContaining({ assetId: clip.assetId }));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undo + 1);
      const result = projectNow();
      if (role !== 'bgm') expect(result).toEqual(onPreview.mock.calls[0]![0]);
      const validated = migrateProject(JSON.parse(JSON.stringify(result)));
      const evaluatedAt = (time: number) => evaluateShotAtTime(validated.shots[0]!, time, validated).layers
        .find(({ id }) => id === TARGET.layerId)!.y;
      expect(evaluatedAt(667)).toBeLessThan(evaluatedAt(500));
      expect(evaluatedAt(1000)).toBe(evaluatedAt(500));
      expect(validated.shots[0]?.audioClips).toEqual(project.shots[0]?.audioClips);
      await act(async () => { editorProjectStore.undo(); });
      expect(projectNow()).toEqual(snapshot.project);
      await act(async () => { editorProjectStore.redo(); });
      expect(projectNow()).toEqual(result);
    },
  );

  it('captures the actual selected root-key span and renames without overwriting saved motion', async () => {
    const source = new LayerService().createFromAnimation(graphicFaceProject(), IDS.shot, {
      animationId: FACE_GRAPHIC_ID, position: { x: 400, y: 400 }, startTimeMs: 0,
    });
    const motion = new LayerMotionService();
    const target = { shotId: IDS.shot, layerId: source.layer.id };
    const withKeys = [500, 1000, 1500].reduce((project, timeMs, index) =>
      motion.applyKeys(project, { ...target, timeMs }, { 'transform.offsetX': (index + 1) * 10 }),
    source.project);
    open(withKeys, source.layer.id);
    selectionStore.selectRootKeys([500, 1000]);
    function Harness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
      const shot = snapshot.project.shots[0]!;
      return createElement(UserMotionPresetControls, {
        embedded: true, snapshot, shot, layer: shot.layers.find(({ id }) => id === source.layer.id)!,
      });
    }
    await act(async () => root.render(createElement(Harness)));
    expect([...container.querySelectorAll('select')].map(({ value }) => value)).toEqual(['500', '1000']);
    await edit(container.querySelector('input')!, '动作一');
    await click('保存新预设');
    const preset = projectNow().userMotionPresets![0]!;
    expect(preset.durationFrames).toBe(12);
    await edit(container.querySelector('input')!, '改名不改轨道');
    await click('重命名');
    expect(projectNow().userMotionPresets![0]).toEqual({ ...preset, name: '改名不改轨道' });
  });

  it('shows real dependent recipes before detach and keeps all baked animation intact', async () => {
    const service = new LayerService();
    const source = service.createFromAnimation(graphicFaceProject(), IDS.shot, {
      animationId: FACE_GRAPHIC_ID, position: { x: 500, y: 400 }, startTimeMs: 0,
    });
    const motion = new LayerMotionService();
    const target = { shotId: IDS.shot, layerId: source.layer.id };
    const animated = motion.applyKeys(source.project, { ...target, timeMs: 500 }, { 'transform.offsetX': 50 });
    const saved = motion.saveUserMotionPreset(animated, { ...target, name: '滑行', startMs: 0, endMs: 500 });
    const preset = saved.userMotionPresets![0]!;
    const used = { id: newId(10), kind: 'motion' as const, presetId: preset.id, offsetMs: 0 };
    const other = { id: newId(11), kind: 'preset' as const, presetId: 'fade-in' as const, offsetMs: 800, durationMs: 200 };
    const composed = saveActionRecipe(saveActionRecipe(saved, { name: '混合配方', steps: [used, other] }),
      { name: '只有滑行', steps: [used] });
    const named = renameUserMotionPreset(composed, preset.id, '滑行改名');
    expect(named.actionRecipes).toEqual(composed.actionRecipes);
    expect(() => deleteUserMotionPreset(named, preset.id)).toThrow('仍被配方引用');
    const baked = applyActionRecipe(named, named.actionRecipes![0]!.id, { ...TARGET, startMs: 500 }, {});
    expect(motionPresetRecipeReferences(baked, preset.id).map(({ name, emptyAfter }) => [name, emptyAfter]))
      .toEqual([['混合配方', false], ['只有滑行', true]]);
    open(baked, source.layer.id);
    function Harness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
      return createElement(UserMotionPresetControls, {
        embedded: true, catalogSelectionId: preset.id, snapshot, shot: snapshot.project.shots[0]!, layer: null,
      });
    }
    await act(async () => root.render(createElement(Harness)));
    const baseline = projectNow();
    await click('删除预设');
    expect(container.querySelector('[aria-label="确认删除运动预设"]')?.textContent).toContain('只有滑行 · 删除空配方');
    await click('取消');
    expect(projectNow()).toBe(baseline);
    await click('删除预设');
    await click('解除引用并删除');
    expect(projectNow().userMotionPresets).toEqual([]);
    expect(projectNow().actionRecipes).toEqual([{ ...baked.actionRecipes![0], steps: [other] }]);
    expect(projectNow().shots).toEqual(baseline.shots);
    await act(async () => { editorProjectStore.undo(); });
    expect(projectNow()).toEqual(baseline);
  });

  it('applies a saved motion to valid selected objects only with one undo even when the primary is locked', async () => {
    const engine = new LayerService();
    const built = engine.createFromAnimation(graphicFaceProject(), IDS.shot, {
      animationId: FACE_GRAPHIC_ID, position: { x: 500, y: 400 }, startTimeMs: 0,
    });
    const source = { shotId: IDS.shot, layerId: built.layer.id };
    const motion = new LayerMotionService();
    const animated = motion.applyKeys(built.project, { ...source, timeMs: 500 }, { 'transform.offsetX': 50 });
    const saved = motion.saveUserMotionPreset(animated, { ...source, name: '移动', startMs: 0, endMs: 500 });
    const added = engine.createFromAsset(saved, IDS.shot, {
      version: 2, type: 'asset-image', assetId: IDS.assetBg, position: { x: 850, y: 400 },
    });
    const project = engine.setLocked(added.project, IDS.shot, added.layer.id, true);
    open(project);
    selectionStore.toggleLayerSelection(added.layer.id);
    timelineUiStore.seek(750, 3000);
    const id = project.userMotionPresets![0]!.id;
    function Harness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
      const shot = snapshot.project.shots[0]!;
      return createElement(UserMotionPresetControls, {
        embedded: true, snapshot, shot, catalogSelectionId: id, layer: shot.layers.find(({ id }) => id === added.layer.id)!,
      });
    }
    await act(async () => root.render(createElement(Harness)));
    const undoCount = editorProjectStore.history.getSnapshot().undoCount;
    await click('应用运动 · 2 个对象');
    expect(container.querySelector('[role="status"]')?.textContent).toContain('已锁定');
    const after = projectNow();
    expect(after.shots[0]!.layers.find(({ id }) => id === added.layer.id))
      .toEqual(project.shots[0]!.layers.find(({ id }) => id === added.layer.id));
    const xAt = (time: number) => evaluateShotAtTime(after.shots[0]!, time, after).layers.find(({ id }) => id === TARGET.layerId)!.x;
    expect(xAt(1250)).toBe(xAt(750) + 50);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount + 1);
  });

  it('reorders a selected recipe by drag without altering explicit step times', async () => {
    const first = { id: newId(8), kind: 'preset' as const, presetId: 'enter-left' as const, offsetMs: 100, durationMs: 300 };
    const second = { id: newId(9), kind: 'expression' as const, offsetMs: 500, durationMs: 200 };
    const project = saveActionRecipe(buildProject(), { name: '排序', steps: [first, second] });
    open(project);
    const recipe = project.actionRecipes![0]!;
    function Harness() {
      const current = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!.project;
      const shot = current.shots[0]!;
      return createElement(ActionRecipeControls, { embedded: true, catalogSelectionId: recipe.id, project: current, shot, layer: null });
    }
    await act(async () => root.render(createElement(Harness)));
    await click('编辑配方');
    const handle = container.querySelector<HTMLButtonElement>('button[draggable="true"]')!;
    const to = container.querySelectorAll('li')[1]!;
    const transfer = new DataTransfer();
    // Happy DOM aliases DragEvent to Event and ignores dataTransfer in its
    // constructor. Attach the one drag store shared across the browser events.
    const dispatchDrag = (target: HTMLElement, type: 'dragstart' | 'dragover' | 'drop') => {
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { dataTransfer: transfer });
      target.dispatchEvent(event);
      return event;
    };
    await act(async () => {
      dispatchDrag(handle, 'dragstart');
      expect(transfer.effectAllowed).toBe('move');
      expect(transfer.getData('application/x-panda-recipe-step')).toBe(first.id);
      expect(dispatchDrag(to, 'dragover').defaultPrevented).toBe(true);
      expect(transfer.dropEffect).toBe('move');
      expect(dispatchDrag(to, 'drop').defaultPrevented).toBe(true);
    });
    await click('保存配方');
    expect(projectNow().actionRecipes?.[0]).toEqual({ ...recipe, steps: [second, first] });
  });

  it('keeps source frames independent from captured shot placement and creates a new editable instance', async () => {
    const engine = new LayerService();
    const project = engine.saveAnimationSegment(graphicFaceProject(), {
      name: '两帧素材', animationId: FACE_GRAPHIC_ID, range: { firstFrame: 1, lastFrame: 2 },
      playback: { mode: 'loop', endBehavior: 'hold' }, position: { x: 600, y: 330 },
    });
    open(project);
    timelineUiStore.seek(500, 3000);
    const id = project.animationSegments![0]!.id;
    const onPreview = vi.fn();
    function Harness() {
      const current = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!.project;
      return createElement(AnimationSegmentControls, {
        embedded: true, catalogSelectionId: id, project: current, shot: current.shots[0]!, layer: null, onPreview,
      });
    }
    await act(async () => root.render(createElement(Harness)));
    await act(async () => timelineUiStore.seek(1500, 3000));
    await click('预览片段');
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(expect.anything(), 500);
    expect(projectNow()).toEqual(project);
    expect(onPreview.mock.calls[0]![0].shots[0].layers.at(-1)).toMatchObject({
      startTimeMs: 500, animationSourceRange: { firstFrame: 1, lastFrame: 2 },
    });
    await click('作为新图层添加');
    const baked = migrateProject(JSON.parse(JSON.stringify(projectNow())));
    expect(baked.shots[0]!.layers.at(-1)).toMatchObject({
      startTimeMs: 500, animationSourceRange: { firstFrame: 1, lastFrame: 2 },
      animationPlayback: { mode: 'loop', endBehavior: 'hold' },
      source: { kind: 'animation', animationId: FACE_GRAPHIC_ID },
    });
    expect(baked.animations).toEqual(project.animations);
    expect(baked.shots[0]!.layers).toHaveLength(project.shots[0]!.layers.length + 1);
  });
});
