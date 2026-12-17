import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, vi } from 'vitest';
import { evaluateShotAtTime, FlaGraphicDefinitionSchema, ProjectSchema, type Layer, type Project } from '../../src/domain';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProjectWithAnimation, IDS } from './domain/testProject';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ACTION_ID = '83000000-0000-4000-8000-000000000001';

const ACTION_EVENT_1 = '83000000-0000-4000-8000-000000000011';

const FRAME_ASSET_0 = '13000000-0000-4000-8000-000000000100';

const FRAME_ASSET_1 = '13000000-0000-4000-8000-000000000101';

const FRAME_ASSET_2 = '13000000-0000-4000-8000-000000000102';

const FRAME_ASSET_3 = '13000000-0000-4000-8000-000000000103';

const FRAME_SHA = 'c'.repeat(64);

const OVR_A = '23000000-0000-4000-8000-000000000001';

const OVR_B = '23000000-0000-4000-8000-000000000002';

let mountedRoot: Root | null = null;

let mountedContainer: HTMLDivElement | null = null;

function mountElement(element: React.JSX.Element): HTMLDivElement {
  unmountElement();
  mountedContainer = document.createElement('div');
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => {
    mountedRoot!.render(element);
  });
  return mountedContainer;
}

function unmountElement(): void {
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
}

function makeFrameAsset(id: string, name: string, flaGraphicOrdinal?: number) {
  return {
    id,
    kind: 'image' as const,
    name,
    relativePath: flaGraphicOrdinal !== undefined ? `assets/${name}.svg` : `assets/${name}.png`,
    mimeType: flaGraphicOrdinal !== undefined ? 'image/svg+xml' : 'image/png',
    sha256: FRAME_SHA,
    width: 256,
    height: 256,
    usage: 'uncategorized' as const,
    keywords: [],
    ...(flaGraphicOrdinal !== undefined
      ? {
          flaGraphicFrame: {
            definitionId: IDS.animation,
            ordinal: flaGraphicOrdinal,
          },
        }
      : {}),
  };
}

function build24FpsOffsetProject(options?: {
  flaGraphic?: boolean;
  shotDurationMs?: number;
  event?: { startMs: number; endMs: number };
  extraEvents?: Project['shots'][number]['timelineEvents'];
  playback?: Layer['animationPlayback'];
}): Project {
  const base = buildProjectWithAnimation();
  const frameAssets = [
    makeFrameAsset(FRAME_ASSET_0, 'f0', options?.flaGraphic ? 0 : undefined),
    makeFrameAsset(FRAME_ASSET_1, 'f1', options?.flaGraphic ? 1 : undefined),
    makeFrameAsset(FRAME_ASSET_2, 'f2', options?.flaGraphic ? 2 : undefined),
    makeFrameAsset(FRAME_ASSET_3, 'f3', options?.flaGraphic ? 3 : undefined),
  ];
  const frameDurationMs = 1_000 / 24;
  const frames = frameAssets.map((asset, ordinal) => ({
    ordinal,
    sourceFrameIndex: ordinal,
    assetId: asset.id,
    sha256: FRAME_SHA,
    offset: { x: 0, y: 0 },
    sourceViewport: { x: 0, y: 0, width: 256, height: 256 },
    startMs: ordinal * frameDurationMs,
    durationMs: frameDurationMs,
    createdBySequenceImport: !options?.flaGraphic,
  }));
  const totalDurationMs = frames.length * frameDurationMs;
  const baseSource = {
    ...base.animations[0]!.source,
    sourceFps: 24,
    startFrameIndex: 0,
    endFrameIndex: 3,
    canvas: { width: 256, height: 256 },
    documentCanvas: { width: 256, height: 256 },
    anchor: { x: 0, y: 0 },
  };
  const animation = options?.flaGraphic
    ? FlaGraphicDefinitionSchema.parse({
        id: IDS.animation,
        kind: 'fla-graphic',
        name: '24fps剑光',
        durationMs: totalDurationMs,
        source: baseSource,
        frames,
      })
    : {
        ...base.animations[0]!,
        id: IDS.animation,
        name: '24fps序列',
        durationMs: totalDurationMs,
        source: baseSource,
        frames,
      };

  const baseShot = base.shots[0]!;
  const baseCharacter = base.characters[0]!;
  const animationLayer: Layer = {
    id: IDS.animationLayer,
    name: '附属动画',
    source: { kind: 'animation', animationId: IDS.animation },
    anchor: 'center',
    x: 960,
    y: 540,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    visible: true,
    zIndex: 3,
    locked: false,
    flipX: false,
    startTimeMs: 0,
    animationPlayback: options?.playback ?? { mode: 'once', endBehavior: 'hold' },
  };

  return ProjectSchema.parse({
    ...base,
    assets: [...base.assets, ...frameAssets],
    animations: [animation],
    characters: [
      {
        ...baseCharacter,
        actions: [
          {
            id: ACTION_ID,
            name: '挥拳',
            animationId: IDS.animation,
            placement: { offsetX: 0, offsetY: 0, scale: 1 },
          },
        ],
      },
    ],
    shots: [
      {
        ...baseShot,
        durationMs: options?.shotDurationMs ?? 2_000,
        layers: [...baseShot.layers, animationLayer],
        timelineEvents: [
          {
            id: ACTION_EVENT_1,
            layerId: IDS.layerChar,
            type: 'character-action',
            actionId: ACTION_ID,
            startMs: options?.event?.startMs ?? 42,
            endMs: options?.event?.endMs ?? 1_000,
          },
          ...(options?.extraEvents ?? []),
        ],
      },
    ],
  });
}

function evalAnim(project: Project, timeMs: number) {
  return evaluateShotAtTime(project.shots[0]!, timeMs, project).layers.find(
    (layer) => layer.id === IDS.animationLayer,
  )!;
}

export function registerRegressionCleanup(): void {
  afterEach(() => {
    unmountElement();
    shotStore.selectCameraOverride(null);
    timelineUiStore.seek(0, 10_000);
    vi.restoreAllMocks();
  });
}

export { ACTION_EVENT_1, FRAME_ASSET_0, FRAME_ASSET_1, FRAME_ASSET_2, FRAME_ASSET_3, OVR_A, OVR_B, build24FpsOffsetProject, evalAnim, mountElement };
