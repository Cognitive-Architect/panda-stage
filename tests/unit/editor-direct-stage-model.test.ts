import { editLayerEffectStack } from '../../src/domain/services/LayerEffectStackService';
import { describe, expect, it, vi } from 'vitest';
import {
  buildEditorStageRenderModel,
  evaluateShotAtTime,
  ProjectSchema,
  type Project,
  type Shot,
} from '../../src/domain';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { buildEditorDirectStagePlan, editorPlaybackFrame, sameEditorPlaybackFrame } from '../../src/renderer/features/canvas/editorDirectStageModel';
import { canvasImageResourceKey } from '../../src/renderer/features/canvas/canvasImageResources';
import { DirectStagePainter } from '../../src/renderer/stage/direct-painter/DirectStagePainter';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { buildProject } from './domain/testProject';

function playbackPlans(project: Project, shot: Shot) {
  const images = new Map(project.assets.filter(row => row.kind === 'image').map(row => [row.id, {} as HTMLImageElement]));
  return (time: number) => {
    const evaluatedShot = evaluateShotAtTime(shot, time, project);
    const plan = buildEditorDirectStagePlan({
      project, evaluatedShot, stageModel: buildEditorStageRenderModel(project, shot, evaluatedShot),
      stageWidth: project.width, stageHeight: project.height,
      currentReadyImages: images, imagesByResourceKey: new Map(), hasCoverageMasks: false, hasOcclusionSplits: false,
    });
    if (!plan.supported) throw Error(plan.reason);
    return plan;
  };
}

describe('Phase D4: Editor playback/scrub DirectStagePainter adapter & scrubbing store', () => {
  it('retains only identical painted poses, including the camera, caption and exact decoded part', () => {
    const project = buildProject(), shot = project.shots[0]!;
    const frame = playbackPlans(project, shot);
    const first = frame(0);
    const hold = { ...first, model: { ...structuredClone(first.model), timeMs: 42 } };
    hold.model.layers.at(-1)!.talkingAnimationElapsedMs = 42;
    const options = { pixelRatio: 1, camera: { centerX: 960, centerY: 540, zoom: 1 }, captions: [{ id: '1', text: '听' }] };
    const prior = editorPlaybackFrame(first, options);
    expect(sameEditorPlaybackFrame(prior, editorPlaybackFrame(hold, options))).toBe(true);
    for (const change of [{ pixelRatio: 0.5 }, { camera: { ...options.camera, zoom: 1.01 } },
      { captions: [{ id: '1', text: '看' }] }, { captions: [] }]) {
      expect(sameEditorPlaybackFrame(prior, editorPlaybackFrame(hold, { ...options, ...change }))).toBe(false);
    }
    const replaced = new Map(first.borrowedImages);
    const layer = hold.model.layers.at(-1)!;
    replaced.set(layer.parts[0]!.asset.id, {} as HTMLImageElement);
    expect(sameEditorPlaybackFrame(prior, editorPlaybackFrame({ ...hold, borrowedImages: replaced }, options))).toBe(false);
    layer.render.opacity = 0.37;
    expect(sameEditorPlaybackFrame(prior, editorPlaybackFrame(hold, options))).toBe(false);
  });

  it('reuses an evaluated hold without serializing its action but redraws the next pose', () => {
    const base = buildBoneFixture();
    const action = {
      id: crypto.randomUUID(), name: 'hold then move', kind: 'layered',
      tracks: [{ partId: base.partIds[0], property: 'transform.offsetX',
        keys: [0, 125, 250].map(timeMs => ({ timeMs, value: timeMs === 250 ? 12 : 0, interpolationToNext: 'linear' })) }],
    };
    const cast = ProjectSchema.parse({ ...base.project, characters: base.project.characters.map(
      c => c.id === base.characterId ? { ...c, actions: [action] } : c) });
    const project = upsertCharacterActionEvent(cast, base.shotId, base.layerId, { actionId: action.id, startMs: 0, endMs: 1200 });
    const shot = project.shots.find(s => s.id === base.shotId)!;
    const planAt = playbackPlans(project, shot);
    const frame = (time: number) => {
      const plan = planAt(time);
      expect(plan.model.layers.some(l => l.layeredCharacterAction?.action.id === action.id)).toBe(true);
      return editorPlaybackFrame(plan, { pixelRatio: 1 });
    };
    const first = frame(42);
    expect(first?.drawing).not.toContain(action.name);
    expect(sameEditorPlaybackFrame(first, frame(83))).toBe(true);
    expect(sameEditorPlaybackFrame(first, frame(250))).toBe(false);
  });

  it('adapts EditorStageRenderModel to StageRenderModel reusing decoded images and continuity resource keys', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    shot.layers[1]!.visualEffects = {
      blend: 'normal',
      blur: 2,
      feather: 0,
      glow: { radius: 6, color: '#66ccff' },
      outline: { radius: 2, color: '#111111' },
    };
    const evaluatedShot = evaluateShotAtTime(shot, 0, project);
    const stageModel = buildEditorStageRenderModel(project, shot, evaluatedShot);

    const currentReadyImages = new Map<string, HTMLImageElement>();
    const imagesByResourceKey = new Map<string, HTMLImageElement>();
    const visualSourceKeysByLayer = new Map<string, ReadonlyMap<string, string>>();
    for (const asset of project.assets) {
      if (asset.kind !== 'image') continue;
      currentReadyImages.set(asset.id, { width: asset.width, height: asset.height } as HTMLImageElement);
    }
    // Simulate a retained continuity image version for layer 1
    const layer1AssetId = stageModel.layers[1]!.visual.parts[0]!.assetId!;
    const retainedImg = { width: 128, height: 128 } as HTMLImageElement;
    imagesByResourceKey.set(canvasImageResourceKey(layer1AssetId, 'retained-sha'), retainedImg);
    visualSourceKeysByLayer.set(stageModel.layers[1]!.layer.id, new Map([[layer1AssetId, 'retained-sha']]));

    const plan = buildEditorDirectStagePlan({
      project,
      stageModel,
      evaluatedShot,
      stageWidth: project.width,
      stageHeight: project.height,
      currentReadyImages,
      imagesByResourceKey,
      visualSourceKeysByLayer,
      hasCoverageMasks: false,
      hasOcclusionSplits: false,
    });

    expect(plan.supported).toBe(true);
    if (!plan.supported) return;
    expect(plan.model.layers.length).toBe(stageModel.layers.length);
    const layer1Adapted = plan.model.layers.find((l) => l.id === stageModel.layers[1]!.layer.id)!;
    expect(layer1Adapted.visualEffects?.blur).toBe(2);
    expect(plan.borrowedImages.get(layer1Adapted.parts[0]!.asset.id)).toBe(retainedImg);

    // Smoke-paint through DirectStagePainter with editor backgroundColor & DPR
    const drawImage = vi.fn();
    const fillRect = vi.fn();
    const ctx = {
      fillStyle: '',
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'low',
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      fillRect,
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      transform: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      drawImage,
    };
    const target = { width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
    const painter = new DirectStagePainter();
    painter.syncBorrowedAssets(plan.borrowedImages);
    // Strip visualEffects just for node-env smoke (no OffscreenCanvas in node)
    const plainModel = {
      ...plan.model,
      layers: plan.model.layers.map((l) => ({ ...l, visualEffects: undefined })),
    };
    painter.paintFrame(target, plainModel, { pixelRatio: 1.5, backgroundColor: '#111914' });
    expect(target.width).toBe(Math.round(project.width * 1.5));
    expect(fillRect).toHaveBeenCalledWith(0, 0, project.width, project.height);
    expect(drawImage).toHaveBeenCalled();
    painter.dispose();
  });

  it('rejects missing decoded images, coverage masks, occlusion splits, or unsupported effect stacks cleanly', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    const evaluatedShot = evaluateShotAtTime(shot, 0, project);
    const stageModel = buildEditorStageRenderModel(project, shot, evaluatedShot);
    const currentReadyImages = new Map<string, HTMLImageElement>();
    for (const asset of project.assets) {
      if (asset.kind !== 'image') continue;
      currentReadyImages.set(asset.id, { width: asset.width, height: asset.height } as HTMLImageElement);
    }

    // Missing image falls back to Konva
    expect(
      buildEditorDirectStagePlan({
        project,
        stageModel,
        evaluatedShot,
        stageWidth: project.width,
        stageHeight: project.height,
        currentReadyImages: new Map(),
        imagesByResourceKey: new Map(),
        hasCoverageMasks: false,
        hasOcclusionSplits: false,
      }).supported,
    ).toBe(false);

    // Coverage mask falls back to Konva
    expect(
      buildEditorDirectStagePlan({
        project,
        stageModel,
        evaluatedShot,
        stageWidth: project.width,
        stageHeight: project.height,
        currentReadyImages,
        imagesByResourceKey: new Map(),
        hasCoverageMasks: true,
        hasOcclusionSplits: false,
      }).supported,
    ).toBe(false);

    // Occlusion splits are directly supported by DirectStagePainter (#2730)
    expect(
      buildEditorDirectStagePlan({
        project,
        stageModel,
        evaluatedShot,
        stageWidth: project.width,
        stageHeight: project.height,
        currentReadyImages,
        imagesByResourceKey: new Map(),
        hasCoverageMasks: false,
        hasOcclusionSplits: true,
      }).supported,
    ).toBe(true);
  });

  it('tracks session-only timeline scrubbing state and resets on shot change', () => {
    timelineUiStore.setScrubbing(false);
    expect(timelineUiStore.getSnapshot().scrubbing).toBe(false);

    timelineUiStore.setScrubbing(true);
    expect(timelineUiStore.getSnapshot().scrubbing).toBe(true);

    timelineUiStore.resetForShot();
    expect(timelineUiStore.getSnapshot().scrubbing).toBe(false);
  });
});

it('pins direct afterimages to the same decoded editor version without crossing a split', () => {
  const base = buildProject(), shot = base.shots[0]!;
  const project = editLayerEffectStack(base, shot.id, [shot.layers[1]!.id], { kind: 'add', settings: {
    kind: 'afterimage', count: 2, offsetMs: 200, intervalMs: 200, strength: 0.8, decay: 0.5, tint: true, color: '#11bbff',
  } });
  const evaluatedShot = evaluateShotAtTime(project.shots[0]!, 1000, project);
  const stageModel = buildEditorStageRenderModel(project, project.shots[0]!, evaluatedShot);
  const images = new Map(project.assets.filter(a => a.kind === 'image').map(a => [a.id, {} as HTMLImageElement]));
  const keys = new Map([...images.keys()].map(id => [id, 'version']));
  const input = { project, stageModel, evaluatedShot, stageWidth: project.width, stageHeight: project.height,
    currentReadyImages: images, visualSourceKeysByLayer: new Map([[shot.layers[1]!.id, keys]]),
    imagesByResourceKey: new Map([...images].map(([id, image]) => [canvasImageResourceKey(id, 'version'), image])),
    hasCoverageMasks: false };
  const plan = buildEditorDirectStagePlan(input);
  if (!plan.supported) throw Error(plan.reason);
  const owner = plan.model.layers.find(l => l.id === shot.layers[1]!.id)!;
  expect(owner.historyGroups).toHaveLength(2);
  expect(owner.historyGroups![0]!.parts[0]!.asset).toEqual(owner.parts[0]!.asset);
  expect(buildEditorDirectStagePlan({ ...input, hasOcclusionSplits: true }).supported).toBe(false);
});
