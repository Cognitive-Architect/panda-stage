// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import {
  evaluateShotAtTime,
  migrateProject,
  ProjectSchema,
  resolveLayerVisualParts,
  collectShotVisualCandidateAssetIds,
  type AudioClip,
  type Project,
} from '../../src/domain';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import {
  buildProductPreviewImagePlan,
  gateProductPreviewImagePrewarm,
  sampleAnimationFrameTimeMs,
  stepProductPreviewFrame,
  stepProjectPreviewFrame,
} from '../../src/renderer/shell/productPreviewModel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { useTimelineAudio } from '../../src/renderer/features/timeline/useTimelineAudio';
import { ProductPreviewAudioTransport } from '../../src/renderer/shell/productPreviewAudio';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IDS = {
  bodyAsset: '00000000-0000-4000-8000-000000000101',
  faceCalmAsset: '00000000-0000-4000-8000-000000000102',
  faceHappyAsset: '00000000-0000-4000-8000-000000000103',
  mouthOpenAsset: '00000000-0000-4000-8000-000000000104',
  audioAsset1: '00000000-0000-4000-8000-000000000105',
  character: '00000000-0000-4000-8000-000000000201',
  voiceProfile: '00000000-0000-4000-8000-000000000209',
  bodyPart: '00000000-0000-4000-8000-000000000211',
  facePart: '00000000-0000-4000-8000-000000000212',
  exprCalm: '00000000-0000-4000-8000-000000000301',
  exprHappy: '00000000-0000-4000-8000-000000000302',
  shot1: '00000000-0000-4000-8000-000000000401',
  shot2: '00000000-0000-4000-8000-000000000402',
  layer1: '00000000-0000-4000-8000-000000000501',
  clip1: '00000000-0000-4000-8000-000000000601',
  clip2: '00000000-0000-4000-8000-000000000602',
};

const sha = (digit: string) => digit.repeat(64);

function createAdaptiveCharacterProject(overrides?: {
  projectId?: string;
  projectName?: string;
  faceCalmSha?: string;
  audioSha1?: string;
}): Project {
  const base = migrateProject(exampleProject);
  const faceCalmSha = overrides?.faceCalmSha ?? sha('2');
  const audioSha1 = overrides?.audioSha1 ?? sha('5');
  const audioClip1: AudioClip = {
    id: IDS.clip1,
    name: '台词 1',
    assetId: IDS.audioAsset1,
    role: 'dialogue',
    startMs: 0,
    endMs: 1200,
    offsetMs: 0,
    volume: 1,
  };
  const audioClip2: AudioClip = {
    id: IDS.clip2,
    name: '台词 2',
    assetId: IDS.audioAsset1,
    role: 'dialogue',
    startMs: 0,
    endMs: 1000,
    offsetMs: 0,
    volume: 1,
  };
  return ProjectSchema.parse({
    ...base,
    id: overrides?.projectId ?? base.id,
    name: overrides?.projectName ?? 'Demo Episode',
    fps: 24,
    assets: [
      ...base.assets,
      {
        id: IDS.bodyAsset,
        kind: 'image',
        name: 'body.png',
        relativePath: 'assets/body.png',
        mimeType: 'image/png',
        width: 200,
        height: 400,
        sha256: sha('1'),
        usage: 'character',
        keywords: [],
      },
      {
        id: IDS.faceCalmAsset,
        kind: 'image',
        name: 'face-calm.png',
        relativePath: 'assets/face-calm.png',
        mimeType: 'image/png',
        width: 120,
        height: 120,
        sha256: faceCalmSha,
        usage: 'character',
        keywords: [],
      },
      {
        id: IDS.faceHappyAsset,
        kind: 'image',
        name: 'face-happy.png',
        relativePath: 'assets/face-happy.png',
        mimeType: 'image/png',
        width: 120,
        height: 120,
        sha256: sha('3'),
        usage: 'character',
        keywords: [],
      },
      {
        id: IDS.mouthOpenAsset,
        kind: 'image',
        name: 'mouth-open.png',
        relativePath: 'assets/mouth-open.png',
        mimeType: 'image/png',
        width: 120,
        height: 120,
        sha256: sha('4'),
        usage: 'character',
        keywords: [],
      },
      {
        id: IDS.audioAsset1,
        kind: 'audio',
        name: 'line1.wav',
        relativePath: 'assets/line1.wav',
        mimeType: 'audio/wav',
        durationMs: 1500,
        sha256: audioSha1,
        usage: 'dialogue',
        keywords: [],
      },
    ],
    voiceProfiles: [
      ...base.voiceProfiles,
      {
        ...base.voiceProfiles[0]!,
        id: IDS.voiceProfile,
        characterId: IDS.character,
      },
    ],
    characters: [
      ...base.characters,
      {
        id: IDS.character,
        name: '小满',
        mode: 'adaptive-parts',
        defaultVoiceProfileId: IDS.voiceProfile,
        defaultScale: 1,
        defaultFlipX: false,
        sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        parts: [
          {
            partId: IDS.bodyPart,
            displayName: '身体',
            source: { kind: 'manual', sourceId: 'body' },
            visualSource: {
              kind: 'image',
              assetId: IDS.bodyAsset,
              imageMapping: { sourceWidth: 200, sourceHeight: 400, exportScale: 1, crop: { x: 0, y: 0, width: 200, height: 400 } },
            },
            restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
            visible: true,
            drawOrder: 0,
          },
          {
            partId: IDS.facePart,
            displayName: '脸部',
            source: { kind: 'manual', sourceId: 'face' },
            visualSource: {
              kind: 'image',
              assetId: IDS.faceCalmAsset,
              imageMapping: { sourceWidth: 120, sourceHeight: 120, exportScale: 1, crop: { x: 0, y: 0, width: 120, height: 120 } },
            },
            restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 40, ty: 20 },
            visible: true,
            drawOrder: 1,
          },
        ],
        faceBinding: {
          targetPartId: IDS.facePart,
          replacePartIds: [],
          anchorRect: { x: 0, y: 0, width: 120, height: 120 },
        },
        mouthOpenAssetId: IDS.mouthOpenAsset,
        defaultExpressionId: IDS.exprCalm,
        expressions: [
          { id: IDS.exprCalm, name: '平静', assetId: IDS.faceCalmAsset },
          { id: IDS.exprHappy, name: '开心', assetId: IDS.faceHappyAsset },
        ],
      },
    ],
    shots: [
      {
        id: IDS.shot1,
        name: '镜头 1',
        durationMs: 2000,
        defaultSubtitleStyleId: base.shots[0]!.defaultSubtitleStyleId,
        backgroundLayerId: null,
        layers: [
          {
            id: IDS.layer1,
            name: '小满',
            source: { kind: 'character', characterId: IDS.character, expressionId: IDS.exprCalm },
            anchor: 'center',
            x: 960,
            y: 540,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            locked: false,
            zIndex: 0,
          },
        ],
        dialogues: [],
        audioClips: [audioClip1],
        timelineEvents: [],
      },
      {
        id: IDS.shot2,
        name: '镜头 2',
        durationMs: 1500,
        defaultSubtitleStyleId: base.shots[0]!.defaultSubtitleStyleId,
        backgroundLayerId: null,
        layers: [
          {
            id: IDS.layer1,
            name: '小满',
            source: { kind: 'character', characterId: IDS.character, expressionId: IDS.exprHappy },
            anchor: 'center',
            x: 960,
            y: 540,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            locked: false,
            zIndex: 0,
          },
        ],
        dialogues: [],
        audioClips: [audioClip2],
        timelineEvents: [],
      },
    ],
  });
}

describe('W0-2b (#2745): shared frame evaluation, next-shot prefetch, fps sampling & project audio retention', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
    editorProjectStore.clear();
  });

  it('memoizes adaptive-parts character visuals across repeated same-frame evaluations and updates accurately on mouth/missing-image/asset-version changes', () => {
    const project = createAdaptiveCharacterProject();
    const shot = project.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 0, project);
    const layerEval = evaluated.layers[0]!;

    // 1. Same frame repeated calls return the exact same cached parts array reference.
    const first = resolveLayerVisualParts(project, shot, layerEval, 0, undefined, { collectCandidates: false });
    const second = resolveLayerVisualParts(project, shot, layerEval, 0, undefined, { collectCandidates: false });
    expect(second.parts).toBe(first.parts);
    const opening = resolveLayerVisualParts(project, shot, { ...layerEval, mouthHeight: 1.35 }, 42, undefined, { collectCandidates: false });
    const stressed = resolveLayerVisualParts(project, shot, { ...layerEval, mouthHeight: 1.8 }, 83, undefined, { collectCandidates: false });
    expect(stressed.parts).not.toBe(opening.parts);
    expect(stepProductPreviewFrame(60, 2000, -1)).toBe(0);
    const offGrid = { ...project, shots: [{ ...shot, durationMs: 1010 }, project.shots[1]!] };
    expect(stepProjectPreviewFrame(offGrid, 1055, -1)).toBe(1010);
    expect(stepProjectPreviewFrame(offGrid, 1010, -1)).toBe(1000);
    expect(first.resources.candidates).toEqual([]);

    // 2. Separate candidate prefetch returns alternate expression & mouth assets and caches per project/shot.
    const candidates1 = collectShotVisualCandidateAssetIds(project, shot);
    const candidates2 = collectShotVisualCandidateAssetIds(project, shot);
    expect(candidates2).toBe(candidates1);
    expect(candidates1).toContain(IDS.faceHappyAsset);
    expect(candidates1).toContain(IDS.mouthOpenAsset);

    // 3. Changing mouth updates immediately and matches full evaluation.
    const mouthEvaluated = { ...layerEval, mouthOpen: true, mouthOverrideAssetId: IDS.mouthOpenAsset };
    const mouthVisual = resolveLayerVisualParts(project, shot, mouthEvaluated, 0, undefined, { collectCandidates: false });
    const mouthFull = resolveLayerVisualParts(project, shot, mouthEvaluated, 0, undefined, { collectCandidates: true });
    expect(mouthVisual.activeFace?.source).toBe('mouth');
    expect(mouthVisual.activeFace?.assetId).toBe(IDS.mouthOpenAsset);
    expect(mouthVisual.parts).toEqual(mouthFull.parts);

    // 4. Missing expression image falls back to original parts, matching full evaluation.
    const happyEvaluated = { ...layerEval, currentExpressionId: IDS.exprHappy };
    const missingFn = (assetId: string) => assetId === IDS.faceHappyAsset;
    const degradedVisual = resolveLayerVisualParts(project, shot, happyEvaluated, 0, missingFn, { collectCandidates: false });
    const degradedFull = resolveLayerVisualParts(project, shot, happyEvaluated, 0, missingFn, { collectCandidates: true });
    expect(degradedVisual.parts).toEqual(degradedFull.parts);
    expect(degradedVisual.parts).not.toBe(first.parts);

    // 5. Asset version update (new sha256) invalidates cache cleanly.
    const projectV2 = createAdaptiveCharacterProject({ faceCalmSha: sha('9') });
    const shotV2 = projectV2.shots[0]!;
    const evalV2 = evaluateShotAtTime(shotV2, 0, projectV2);
    const v2Visual = resolveLayerVisualParts(projectV2, shotV2, evalV2.layers[0]!, 0, undefined, { collectCandidates: false });
    expect(v2Visual.parts).not.toBe(first.parts);
  });

  it('passes precomputed visuals directly from buildProductPreviewImagePlan into buildStageRenderModel without duplicate resolution, preserving prefetch off/on parity', () => {
    const project = createAdaptiveCharacterProject();
    const shot = project.shots[0]!;
    const evaluatedShot = evaluateShotAtTime(shot, 0, project);
    const assetUrls = {
      [IDS.bodyAsset]: 'blob:body',
      [IDS.faceCalmAsset]: 'blob:face-calm',
      [IDS.faceHappyAsset]: 'blob:face-happy',
      [IDS.mouthOpenAsset]: 'blob:mouth-open',
    };

    const plan = buildProductPreviewImagePlan(project, shot, evaluatedShot);
    expect(plan.resolvedVisualsByLayer?.get(IDS.layer1)).toBeDefined();
    expect(plan.candidateAssetIds).toContain(IDS.faceHappyAsset);
    expect(plan.candidateAssetIds).toContain(IDS.mouthOpenAsset);

    // Prefetch off vs on keeps exact required/fallback/mouthFallbacks parity.
    const prefetchOff = gateProductPreviewImagePrewarm(plan, false);
    expect(prefetchOff.requiredAssetIds).toEqual(plan.requiredAssetIds);
    expect(prefetchOff.fallbackAssetIds).toEqual(plan.fallbackAssetIds);
    expect(prefetchOff.mouthFallbacks).toEqual(plan.mouthFallbacks);
    expect(prefetchOff.candidateAssetIds).toEqual([]);

    // Stage reuses the exact precomputed LayerVisualParts object!
    const stageWithPrecomputed = buildStageRenderModel(project, evaluatedShot, assetUrls, undefined, {
      collectCandidates: false,
      precomputedVisuals: plan.resolvedVisualsByLayer,
    });
    const stageFull = buildStageRenderModel(project, evaluatedShot, assetUrls, undefined, {
      collectCandidates: true,
    });
    expect(stageWithPrecomputed.layers[0]!.visual).toBe(plan.resolvedVisualsByLayer!.get(IDS.layer1));
    expect(stageWithPrecomputed.layers[0]!.parts).toEqual(stageFull.layers[0]!.parts);
    expect(stageWithPrecomputed.layers[0]!.render).toEqual(stageFull.layers[0]!.render);

    // If a required asset is missing/failed in assetUrls, Stage safely re-evaluates fallback rather than trusting stale precomputed visual!
    const happyEval = {
      ...evaluatedShot,
      layers: evaluatedShot.layers.map((l) => ({ ...l, currentExpressionId: IDS.exprHappy })),
    };
    const happyPlan = buildProductPreviewImagePlan(project, shot, happyEval);
    const partialUrls = { [IDS.bodyAsset]: 'blob:body', [IDS.faceCalmAsset]: 'blob:face-calm' };
    const stageFallback = buildStageRenderModel(project, happyEval, partialUrls, new Set([IDS.faceHappyAsset]), {
      collectCandidates: false,
      precomputedVisuals: happyPlan.resolvedVisualsByLayer,
    });
    const stageFallbackFull = buildStageRenderModel(project, happyEval, partialUrls, new Set([IDS.faceHappyAsset]), {
      collectCandidates: false,
    });
    expect(stageFallback.layers[0]!.parts).toEqual(stageFallbackFull.layers[0]!.parts);
  });

  it('snaps animation sampling to project.fps while preserving paused/step-frame/playback parity', () => {
    // At 24fps, frame 0 = 0ms, frame 1 = 42ms, frame 2 = 83ms, frame 12 = 500ms.
    expect(sampleAnimationFrameTimeMs(0, 2000, 24)).toBe(0);
    expect(sampleAnimationFrameTimeMs(16, 2000, 24)).toBe(0);
    expect(sampleAnimationFrameTimeMs(33, 2000, 24)).toBe(0);
    expect(sampleAnimationFrameTimeMs(42, 2000, 24)).toBe(42);
    expect(sampleAnimationFrameTimeMs(60, 2000, 24)).toBe(42);
    expect(sampleAnimationFrameTimeMs(84, 2000, 24)).toBe(83);
    expect(sampleAnimationFrameTimeMs(500, 2000, 24)).toBe(500);
    expect(sampleAnimationFrameTimeMs(2000, 2000, 24)).toBe(2000);

    // Stepping frame-by-frame produces times that sampleAnimationFrameTimeMs maps to themselves (exact parity).
    let t = 0;
    for (let i = 0; i < 6; i += 1) {
      t = stepProductPreviewFrame(t, 2000, 1);
      expect(sampleAnimationFrameTimeMs(t, 2000, 24)).toBe(t);
    }
  });

  it('retains audio transport cache across shot switches while stopping old dialogue, and disposes on same-name project switch', async () => {
    const projectA = createAdaptiveCharacterProject({ projectId: '00000000-0000-4000-8000-000000000901', projectName: 'SameName' });
    editorProjectStore.open('D:\\same-name-a', projectA);
    shotStore.select(IDS.shot1);

    const stopSpies: ReturnType<typeof vi.fn>[] = [];
    const readSpy = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip').mockImplementation(
      async (_input, _clip, signal) => {
        const stop = vi.fn();
        stopSpies.push(stop);
        signal.addEventListener('abort', () => stop(), { once: true });
        return {
          buffer: { duration: 1.5, length: 66150, numberOfChannels: 1, sampleRate: 44100 } as AudioBuffer,
          sourceStartMs: 0,
          audition: vi.fn(async () => undefined),
          stop,
        };
      },
    );
    const disposeSpy = vi.spyOn(ProductPreviewAudioTransport.prototype, 'dispose');

    function AudioProbe({ shotId, clip }: { shotId: string; clip: AudioClip }) {
      useTimelineAudio(shotId, clip, true, [clip]);
      return createElement('div', { 'data-shot': shotId });
    }

    // 1. Mount shot 1 -> reads audio clip 1.
    await act(async () => {
      root!.render(createElement(AudioProbe, { shotId: IDS.shot1, clip: projectA.shots[0]!.audioClips[0]! }));
      await Promise.resolve();
    });
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(disposeSpy).not.toHaveBeenCalled();

    // 2. Switch to shot 2 in the SAME open project -> stops old shot 1 dialogue lease, does NOT dispose transport!
    await act(async () => {
      shotStore.select(IDS.shot2);
      root!.render(createElement(AudioProbe, { shotId: IDS.shot2, clip: projectA.shots[1]!.audioClips[0]! }));
      await Promise.resolve();
    });
    expect(stopSpies[0]).toHaveBeenCalled();
    expect(disposeSpy).not.toHaveBeenCalled();

    // 3. Switch to ANOTHER same-name project -> MUST dispose previous project's audio transport!
    const projectB = createAdaptiveCharacterProject({ projectId: '00000000-0000-4000-8000-000000000902', projectName: 'SameName' });
    await act(async () => {
      editorProjectStore.open('D:\\same-name-b', projectB);
      shotStore.select(IDS.shot1);
      root!.render(createElement(AudioProbe, { shotId: IDS.shot1, clip: projectB.shots[0]!.audioClips[0]! }));
      await Promise.resolve();
    });
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('uses collectCandidates: false on temporalVisualContinuity hot frame path and forwards precomputedVisuals from ProductPreviewOverlay to StageRenderer', () => {
    const continuity = readFileSync('src/renderer/features/canvas/temporalVisualContinuity.ts', 'utf8');
    const overlay = readFileSync('src/renderer/shell/ProductPreviewOverlay.tsx', 'utf8');
    const stageRenderer = readFileSync('src/renderer/stage/StageRenderer.tsx', 'utf8');

    expect(continuity).toContain('collectCandidates: false');
    expect(overlay).toContain('precomputedVisuals');
    expect(overlay).toContain('sampleAnimationFrameTimeMs');
    expect(stageRenderer).toContain('precomputedVisuals');
  });
});
