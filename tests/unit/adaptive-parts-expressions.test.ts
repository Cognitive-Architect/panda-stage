// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as measurement from '../../src/renderer/features/characters/faceBindingImageBounds';
import * as hitTesting from '../../src/renderer/features/characters/adaptivePartHitTesting';
import { CanvasImageResourceSession, EMPTY_CANVAS_IMAGE_STATE } from '../../src/renderer/features/canvas/canvasImageResources';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  evaluateShotAtTime,
  removeAdaptivePartFromDefinition,
  resolveLayerVisualParts,
  scanAssetReferences,
  upsertExpressionEventAtTime,
  upsertMouthCueEventAtTime,
  type AdaptivePartsCharacter,
  type ImageAsset,
  type Project,
} from '../../src/domain';
import { CharacterAssemblyWorkbench } from '../../src/renderer/features/characters/CharacterAssemblyWorkbench';
import { CharacterManager } from '../../src/renderer/features/characters/CharacterManager';
import { isAdaptivePartsAssemblySnapshot } from '../../src/renderer/features/characters/characterAssemblyPreview';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { characterAssemblySessionStore } from '../../src/renderer/stores/characterAssemblySessionStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { faceSource, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

const service = new CharacterService();
const PROJECT_ROOT = 'D:/acceptance/adaptive-expr.pandastage';

const BACK_HAIR_ASSET_ID = 'aa000000-0000-4000-8000-000000000001';
const BODY_ASSET_ID = 'aa000000-0000-4000-8000-000000000002';
const HEAD_ASSET_ID = 'aa000000-0000-4000-8000-000000000003';
const FACE_PART_ASSET_ID = 'aa000000-0000-4000-8000-000000000004';
const EYE_EXTRA_ASSET_ID = 'aa000000-0000-4000-8000-000000000005';
const FRONT_HAIR_ASSET_ID = 'aa000000-0000-4000-8000-000000000006';
const SMILE_PNG_ID = 'aa000000-0000-4000-8000-000000000007';
const ANGRY_PNG_ID = 'aa000000-0000-4000-8000-000000000008';

const PART_BACK_HAIR = 'bb000000-0000-4000-8000-000000000001';
const PART_BODY = 'bb000000-0000-4000-8000-000000000002';
const PART_HEAD = 'bb000000-0000-4000-8000-000000000003';
const PART_FACE = 'bb000000-0000-4000-8000-000000000004';
const PART_EYE_EXTRA = 'bb000000-0000-4000-8000-000000000005';
const PART_FRONT_HAIR = 'bb000000-0000-4000-8000-000000000006';

function imageAsset(id: string, name: string, width: number, height: number): ImageAsset {
  return {
    id,
    kind: 'image',
    name,
    relativePath: `assets/${name}.png`,
    mimeType: 'image/png',
    width,
    height,
    usage: 'character',
    keywords: [],
  };
}

function makePart(
  partId: string,
  assetId: string,
  width: number,
  height: number,
  drawOrder: number,
  tx: number,
  ty: number,
  displayName: string,
) {
  return {
    partId,
    source: { kind: 'manual' as const, sourceId: `manual-${partId}` },
    assetId,
    imageMapping: {
      sourceWidth: width,
      sourceHeight: height,
      crop: { x: 0, y: 0, width, height },
      exportScale: 1,
    },
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx, ty },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx, ty },
    drawOrder,
    visible: true,
    displayName,
  };
}

function buildAdaptiveExpressionProject(): { project: Project; characterId: string; layerId: string } {
  const base = graphicFaceProject(true);
  let project = ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      imageAsset(BACK_HAIR_ASSET_ID, '后发', 180, 260),
      imageAsset(BODY_ASSET_ID, '衣服身体', 220, 320),
      imageAsset(HEAD_ASSET_ID, '头', 150, 150),
      imageAsset(FACE_PART_ASSET_ID, '默认五官', 90, 60),
      imageAsset(EYE_EXTRA_ASSET_ID, '高光泪滴', 40, 30),
      imageAsset(FRONT_HAIR_ASSET_ID, '前发', 160, 140),
      imageAsset(SMILE_PNG_ID, '微笑PNG', 240, 180),
      imageAsset(ANGRY_PNG_ID, '生气PNG', 360, 220),
    ],
  });

  project = service.createAdaptiveParts(project, {
    name: '小师妹试装',
    parts: [
      makePart(PART_BACK_HAIR, BACK_HAIR_ASSET_ID, 180, 260, 0, -90, -200, '后发'),
      makePart(PART_BODY, BODY_ASSET_ID, 220, 320, 1, -110, -40, '衣服'),
      makePart(PART_HEAD, HEAD_ASSET_ID, 150, 150, 2, -75, -180, '头'),
      makePart(PART_FACE, FACE_PART_ASSET_ID, 90, 60, 3, -45, -120, '脸部表情'),
      makePart(PART_EYE_EXTRA, EYE_EXTRA_ASSET_ID, 40, 30, 4, -20, -110, '泪光'),
      makePart(PART_FRONT_HAIR, FRONT_HAIR_ASSET_ID, 160, 140, 5, -80, -190, '前发'),
    ],
  });
  const adaptive = project.characters.at(-1)!;
  const layerService = new LayerService();
  const createdLayer = layerService.createFromAdaptiveCharacter(
    project,
    IDS.shot,
    adaptive.id,
    { x: 960, y: 540 },
  );
  return {
    project: createdLayer.project,
    characterId: adaptive.id,
    layerId: createdLayer.layer.id,
  };
}

function LiveAdaptiveWorkbench() {
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribe,
    editorProjectStore.getSnapshot,
    editorProjectStore.getSnapshot,
  );
  const rawSession = useSyncExternalStore(
    characterAssemblySessionStore.subscribe,
    characterAssemblySessionStore.getSnapshot,
    characterAssemblySessionStore.getSnapshot,
  );
  if (!snapshot || !rawSession || !isAdaptivePartsAssemblySnapshot(rawSession)) {
    return null;
  }
  return createElement(CharacterAssemblyWorkbench, {
    projectSnapshot: snapshot,
    session: rawSession,
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.IntersectionObserver !== 'function') {
    globalThis.IntersectionObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof IntersectionObserver;
  }
  if (typeof globalThis.ResizeObserver !== 'function') {
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  Object.assign(window, {
    pandaStage: {
      assets: {
        readThumbnail: async () => ({
          ok: true,
          value: {
            kind: 'thumbnail',
            status: 'ready',
            dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          },
        }),
        readAssetUrl: async () => ({
          ok: true,
          value: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        }),
      },
    },
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()?.cancel();
  editorProjectStore.clear();
  Reflect.deleteProperty(window, 'pandaStage');
});

it('registers the first action from the character list and protects a pending assembly from action writes', async () => {
  const { project, characterId, layerId } = buildAdaptiveExpressionProject();
  editorProjectStore.open(PROJECT_ROOT, project);
  function Workspace() {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
    return createElement('div', null,
      createElement(CharacterManager, { snapshot, view: 'list' }),
      createElement(LiveAdaptiveWorkbench),
    );
  }
  const btn = (text: string, scope: ParentNode = container) => [...scope.querySelectorAll('button')]
    .find((button) => button.textContent?.trim() === text)!;
  await act(async () => root.render(createElement(Workspace)));
  const character = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('小师妹试装'))!;
  await act(async () => character.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  await act(async () => btn('动作').click());
  const library = container.querySelector('[data-testid="character-action-library"]')!;
  await act(async () => btn('新增', library).click());
  const name = library.querySelector<HTMLInputElement>('input:not([type])')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setValue.call(name, '挥手');
    name.dispatchEvent(new Event('input', { bubbles: true }));
    btn(project.animations[0]!.name, library).click();
  });
  await act(async () => btn('使用此动画', library).click());
  expect(btn('保存', library).disabled, library.textContent ?? '').toBe(false);
  await act(async () => library.querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  const saved = editorProjectStore.getSnapshot()!;
  expect(saved.project.characters.find((entry) => entry.id === characterId)?.actions?.[0]?.name, library.textContent ?? '').toBe('挥手');
  expect(saved.project.shots[0]!.layers.some((entry) => entry.id === layerId)).toBe(true);
  const item = library.querySelector<HTMLButtonElement>('.character-action-list li > button')!;
  await act(async () => item.click());
  const active = characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()!;
  const session = characterAssemblySessionStore.getSnapshot()!;
  if (!isAdaptivePartsAssemblySnapshot(session)) throw new Error('Expected adaptive assembly');
  await act(async () => active.setDraft({
    ...session.draft, parts: session.draft.parts.map((part, index) => index === 0 ? { ...part, visible: false } : part),
  }));
  const pending = characterAssemblySessionStore.getSnapshot();
  const history = editorProjectStore.history.getSnapshot();
  expect(library.textContent).toContain('请先应用或取消组装更改');
  expect(btn('保存', library).disabled).toBe(true);
  expect(btn('删除', library).disabled).toBe(true);
  await act(async () => {
    btn('删除', library).click();
    library.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(editorProjectStore.getSnapshot()).toBe(saved);
  expect(editorProjectStore.history.getSnapshot()).toEqual(history);
  expect(characterAssemblySessionStore.getSnapshot()).toBe(pending);
  await act(async () => characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()!.commit());
  expect(btn('删除', library).disabled).toBe(false);
  await act(async () => btn('删除', library).click());
  expect(editorProjectStore.getSnapshot()!.project.characters.find((entry) => entry.id === characterId)?.actions ?? []).toEqual([]);
  await act(async () => {
    editorProjectStore.undo();
    characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()?.cancel();
    shotStore.select(IDS.shot);
    selectionStore.select(layerId);
    timelineUiStore.seek(1_000, 3_000);
    root.render(createElement<RightInspectorProps>(RightInspector, {  }));
  });
  const inspectorAction = container.querySelector('[data-testid="character-action-at-time"]')!;
  expect(inspectorAction.querySelector('select')?.selectedOptions[0]?.textContent).toBe('挥手');
  await act(async () => btn('添加动作', inspectorAction).click());
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents)
    .toContainEqual(expect.objectContaining({ type: 'character-action', layerId, startMs: 1_000 }));
});

describe('Phase A: AdaptiveParts face binding & static expressions (#1211)', () => {
  it('does not overwrite a part draft made while a hidden face is being decoded', async () => {
    const { project, characterId } = buildAdaptiveExpressionProject();
    editorProjectStore.open(PROJECT_ROOT, project);
    characterAssemblySessionStore.beginAdaptiveParts(characterId);
    characterAssemblySessionStore.setAssemblyContinuityOwner(characterId);
    act(() => root.render(createElement(LiveAdaptiveWorkbench)));
    act(() => container.querySelector<HTMLButtonElement>(
      `[data-part-id="${PART_FACE}"] [data-testid="adaptive-parts-assembly-row-select"]`,
    )!.click());
    let finish!: () => void;
    const pending = new Promise<Map<string, never>>(resolve => { finish = () => resolve(new Map<string, never>()); });
    const measuring = vi.spyOn(measurement, 'measureFaceBindingImages').mockReturnValue(pending);
    try {
      act(() => container.querySelector<HTMLButtonElement>('[data-testid="adaptive-parts-set-face-button"]')!.click());
      const active = characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()!;
      const session = characterAssemblySessionStore.getSnapshot()!;
      if (!isAdaptivePartsAssemblySnapshot(session)) throw new Error('Expected adaptive assembly');
      act(() => {
        active.setDraft({ ...session.draft, parts: session.draft.parts.map((part, index) =>
          index === 0 ? { ...part, visible: false } : part) });
      });
      const draft = characterAssemblySessionStore.getSnapshot();
      const before = editorProjectStore.getSnapshot();
      await act(async () => finish());
      expect(measuring).toHaveBeenCalledOnce();
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(characterAssemblySessionStore.getSnapshot()).toBe(draft);
    } finally {
      measuring.mockRestore();
    }
  });

  it('unions rotated parts in face space only once', () => {
    const { project, characterId } = buildAdaptiveExpressionProject();
    const actor = project.characters.at(-1)! as AdaptivePartsCharacter;
    const a = Math.SQRT1_2;
    actor.sourceRootTransform = { a, b: a, c: -a, d: a, tx: 50, ty: -35 };
    const next = service.setAdaptivePartsFaceBinding(project, characterId, {
      targetPartId: PART_FACE, replacePartIds: [PART_EYE_EXTRA],
    });
    const { anchorRect } = (next.characters.at(-1)! as AdaptivePartsCharacter).faceBinding!;
    expect(anchorRect.width).toBeCloseTo(90);
    expect(anchorRect.height).toBeCloseTo(60);
  });

  it('fits only visible pixels in a padded portrait and keeps that anchor through later placement edits', () => {
    const { project, characterId } = buildAdaptiveExpressionProject();
    const actor = project.characters.at(-1)! as AdaptivePartsCharacter;
    const target = actor.parts.find(p => p.partId === PART_FACE)!;
    const asset = project.assets.find(row => row.id === FACE_PART_ASSET_ID)!;
    if (asset.kind !== 'image') throw new Error('image expected');
    asset.width = 698; asset.height = 949;
    target.imageMapping = { sourceWidth: 698, sourceHeight: 949, crop: { x: 0, y: 0, width: 698, height: 949 }, exportScale: 1 };
    const visible = { x: 149, y: 111, width: 237, height: 265 };
    const binding = { targetPartId: PART_FACE };
    const bind = (owner: Project, measured?: typeof visible) =>
      service.setAdaptivePartsFaceBinding(owner, characterId, { ...binding,
        ...(measured && { visibleBoundsByAssetId: new Map([[FACE_PART_ASSET_ID, measured]]) }) });
    const result = bind(project, visible);
    const face = (owner: Project) => (owner.characters.at(-1)! as AdaptivePartsCharacter).faceBinding!;
    expect(face(result).anchorRect).toEqual(visible);
    const moved = service.updateAdaptivePartsFacePlacement(result, characterId, { ...face(result).placement, offsetX: 21 });
    expect(face(moved).anchorRect).toEqual(visible);
    expect(face(moved).placement.offsetX).toBe(21);
    expect(face(bind(project)).anchorRect).toEqual(target.imageMapping.crop);
    expect(face(bind(bind(project), visible)).anchorRect).toEqual(target.imageMapping.crop);
  });

  it('maps cropped image pixels into the original source and accounts for each replacement part', () => {
    const { project, characterId } = buildAdaptiveExpressionProject();
    const actor = project.characters.at(-1)! as AdaptivePartsCharacter;
    const target = actor.parts.find(p => p.partId === PART_FACE)!;
    target.imageMapping = { sourceWidth: 80, sourceHeight: 90, crop: { x: 10, y: 8, width: 45, height: 30 }, exportScale: 2 };
    const visibleBoundsByAssetId = new Map([
      [FACE_PART_ASSET_ID, { x: 10, y: 4, width: 40, height: 20 }],
      [EYE_EXTRA_ASSET_ID, { x: 15, y: 10, width: 6, height: 10 }],
    ]);
    const bind = (replacePartIds: string[]) => service.setAdaptivePartsFaceBinding(project,
      characterId, { targetPartId: PART_FACE, replacePartIds, visibleBoundsByAssetId });
    const rect = (p: Project) => (p.characters.at(-1)! as AdaptivePartsCharacter).faceBinding!.anchorRect;
    expect(rect(bind([]))).toEqual({ x: 15, y: 10, width: 20, height: 10 });
    expect(rect(bind([PART_EYE_EXTRA]))).toEqual({ x: 15, y: 10, width: 31, height: 20 });
  });

  it('measures just the requested original images and uses the current decoded version', async () => {
    const { project } = buildAdaptiveExpressionProject();
    const image = project.assets.find(a => a.id === FACE_PART_ASSET_ID)!;
    const extra = project.assets.find(a => a.id === EYE_EXTRA_ASSET_ID)!;
    image.sha256 = 'a'.repeat(64);
    extra.sha256 = 'b'.repeat(64);
    editorProjectStore.open(PROJECT_ROOT, project);
    const map = hitTesting.createAdaptivePartAlphaHitMapFromRgba(
      new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 255]), 2, 1, 90, 60);
    const alpha = vi.spyOn(hitTesting, 'getAdaptivePartAlphaHitMap').mockReturnValue(map);
    const session = vi.spyOn(CanvasImageResourceSession.prototype, 'reconcile')
      .mockImplementation((input, listener) => {
        expect(input.assets.map(a => a.id)).toEqual([EYE_EXTRA_ASSET_ID]);
        listener({ ...EMPTY_CANVAS_IMAGE_STATE, missing: new Set([EYE_EXTRA_ASSET_ID]) });
      });
    const dispose = vi.spyOn(CanvasImageResourceSession.prototype, 'dispose');
    try {
      const ids = new Set([image.id, extra.id]);
      const loaded = document.createElement('img');
      const state = { ...EMPTY_CANVAS_IMAGE_STATE,
        images: new Map([[image.id, loaded], [extra.id, document.createElement('img')]]),
        sourceKeys: new Map([[image.id, image.sha256], [extra.id, 'stale']]) };
      const result = await measurement.measureFaceBindingImages(editorProjectStore.getSnapshot()!, ids, state);
      expect(session).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(alpha).toHaveBeenCalledWith(loaded);
      expect(result).toEqual(new Map([[image.id, { x: 45, y: 0, width: 45, height: 60 }]]));
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('keeps local nudges on one expression, fits its rotated bounds and honors explicit overflow', () => {
    const { project: seed, characterId, layerId } = buildAdaptiveExpressionProject();
    let project = service.setAdaptivePartsFaceBinding(seed, characterId, {
      targetPartId: PART_FACE, keepBase: true, placement: { scale: 0.5, offsetX: 2 },
    });
    project = service.addExpression(project, characterId, { name: '微笑', assetId: SMILE_PNG_ID });
    project = service.addExpression(project, characterId, { name: '怒', assetId: ANGRY_PNG_ID });
    const [smile, angry] = (project.characters.at(-1)! as AdaptivePartsCharacter).expressions!;
    const view = (p: Project, id: string, mouth = false) => {
      const shot = p.shots[0]!;
      const frame = evaluateShotAtTime(shot, 0, p).layers.find(l => l.id === layerId)!;
      return resolveLayerVisualParts(p, shot, {
        ...frame, currentExpressionId: id,
        mouthPose: mouth ? {
          id: IDS.expressionAngry, name: '开', source: { kind: 'image', assetId: ANGRY_PNG_ID },
          target: { kind: 'mouth', partId: PART_EYE_EXTRA },
        } : undefined,
      }).parts;
    };
    const adjust = (offsetX: number, offsetY: number, allowOverflow: boolean, rotationDeg = 0) => {
      const draft = service.getAdaptivePartsDefinition(project, characterId);
      draft.faceBinding!.placement.rotationDeg = rotationDeg;
      draft.faceBinding!.expressionPlacements = { [smile!.id]: { offsetX, offsetY, allowOverflow } };
      return ProjectSchema.parse(service.updateAdaptivePartsDefinition(project, characterId, draft));
    };
    const original = view(project, smile!.id);
    const nudged = adjust(5, -4, false);
    const shifted = view(nudged, smile!.id);
    expect(shifted[4]!.imageTransform!.tx - original[4]!.imageTransform!.tx).toBeCloseTo(5);
    expect(shifted[4]!.imageTransform!.ty - original[4]!.imageTransform!.ty).toBeCloseTo(-4);
    expect(shifted.filter((_, i) => i !== 4)).toEqual(original.filter((_, i) => i !== 4));
    expect(view(nudged, angry!.id)).toEqual(view(project, angry!.id));
    const withMouth = view(nudged, smile!.id, true);
    expect(withMouth[4]).toEqual(shifted[4]);
    expect(withMouth[5]!.assetId).toBe(ANGRY_PNG_ID);
    expect(withMouth[5]).toEqual(view(project, smile!.id, true)[5]);
    const base = original[3]!.imageTransform!;
    const fitted = view(adjust(30, 20, false, 45), smile!.id)[4]!.imageTransform!;
    const free = view(adjust(30, 20, true, 45), smile!.id)[4]!.imageTransform!;
    const bottom = (t: typeof fitted) => t.ty + 240 * Math.max(0, t.b) + 180 * Math.max(0, t.d);
    expect(bottom(fitted)).toBeLessThanOrEqual(base.ty + 60 + 1e-6);
    expect(bottom(free)).toBeGreaterThan(base.ty + 60);
    expect(free.tx + 120 * free.a + 90 * free.c).toBeCloseTo(base.tx + 45 + 2 + 30);
    const regrouped = service.setAdaptivePartsFaceBinding(nudged, characterId, {
      targetPartId: PART_FACE, replacePartIds: [PART_EYE_EXTRA],
    });
    expect(service.getAdaptivePartsDefinition(regrouped, characterId).faceBinding?.expressionPlacements)
      .toEqual({ [smile!.id]: { offsetX: 5, offsetY: -4, allowOverflow: false } });
    const rebound = service.setAdaptivePartsFaceBinding(regrouped, characterId, { targetPartId: PART_HEAD });
    expect(service.getAdaptivePartsDefinition(rebound, characterId).faceBinding?.expressionPlacements).toBeUndefined();
    const removed = service.removeExpression(nudged, characterId, smile!.id);
    expect((removed.characters.at(-1)! as AdaptivePartsCharacter).faceBinding?.expressionPlacements).toBeUndefined();
  });

  it('rejects expression authoring before faceBinding, switches PNG & Graphic SingleFrame expressions with fixed anchor and preserved drawOrder', () => {
    const { project: seed, characterId, layerId } = buildAdaptiveExpressionProject();
    expect(() =>
      service.addExpression(seed, characterId, { name: '微笑', assetId: SMILE_PNG_ID }),
    ).toThrow(/表情位置/u);

    let project = service.setAdaptivePartsFaceBinding(seed, characterId, {
      targetPartId: PART_FACE,
      replacePartIds: [PART_EYE_EXTRA],
    });
    project = service.addExpression(project, characterId, {
      name: '微笑',
      assetId: SMILE_PNG_ID,
    });
    project = service.addExpression(project, characterId, {
      name: '惊喜元件',
      visualSource: faceSource(2),
    });

    const adaptive = project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    const smileExpr = adaptive.expressions![0]!;
    const graphicExpr = adaptive.expressions![1]!;

    // Default uses original face (both PART_FACE and PART_EYE_EXTRA visible)
    const shot = project.shots[0]!;
    const layer = shot.layers.find((entry) => entry.id === layerId)!;
    const baseVisual = resolveLayerVisualParts(project, shot, {
      id: layer.id,
      assetId: '',
      currentExpressionId: null,
      mouthOverrideAssetId: null,
      anchor: 'center',
      x: layer.x,
      y: layer.y,
      scaleX: 1,
      scaleY: 1,
      flipX: false,
      rotationDeg: 0,
      opacity: 1,
      visible: true,
      zIndex: layer.zIndex,
    });
    expect(baseVisual.activeFace).toBeNull();
    expect(baseVisual.parts.map((p) => p.visible !== false)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ]);

    // Switch default expression to SMILE PNG (240x180)
    project = service.setDefaultExpression(project, characterId, smileExpr.id);
    const pngShot = project.shots[0]!;
    const pngFrame = (owner: typeof project) => resolveLayerVisualParts(owner, pngShot, {
      id: layer.id,
      assetId: '',
      currentExpressionId: smileExpr.id,
      mouthOverrideAssetId: null,
      anchor: 'center',
      x: layer.x,
      y: layer.y,
      scaleX: 1,
      scaleY: 1,
      flipX: false,
      rotationDeg: 0,
      opacity: 1,
      visible: true,
      zIndex: layer.zIndex,
    });
    const pngVisual = pngFrame(project);
    const layered = service.setAdaptivePartsFaceBinding(project, characterId, {
      targetPartId: PART_FACE, replacePartIds: [PART_EYE_EXTRA], keepBase: true,
    });
    const layeredFrame = pngFrame(ProjectSchema.parse(layered));
    expect(layeredFrame.parts.map(part => part.assetId)).toEqual([
      BACK_HAIR_ASSET_ID, BODY_ASSET_ID, HEAD_ASSET_ID, FACE_PART_ASSET_ID,
      SMILE_PNG_ID, EYE_EXTRA_ASSET_ID, FRONT_HAIR_ASSET_ID,
    ]);
    expect(layeredFrame.parts[5]?.visible).toBe(false);
    expect(layeredFrame.parts[4]?.imageTransform).toEqual(pngVisual.parts[3]?.imageTransform);
    expect(new Set(layeredFrame.parts.map(part => part.partId)).size).toBe(7);
    expect(layeredFrame.parts[3]?.imageTransform).toEqual(baseVisual.parts[3]?.imageTransform);
    const mirrored = pngFrame(service.setExpressionFlipX(project, characterId, smileExpr.id, true));
    const determinant = (visual: typeof pngVisual) => {
      const matrix = visual.parts[3]!.imageTransform!;
      return matrix.a * matrix.d - matrix.b * matrix.c;
    };
    expect(determinant(mirrored)).toBeCloseTo(-determinant(pngVisual), 6);
    expect(mirrored.parts.filter((_, i) => i !== 3)).toEqual(pngVisual.parts.filter((_, i) => i !== 3));
    expect(pngVisual.parts.map((p) => p.drawOrder)).toEqual([0, 1, 2, 3, 4, 5]);
    const backHairPng = pngVisual.parts[0]!;
    const frontHairPng = pngVisual.parts[5]!;
    const replacedFacePng = pngVisual.parts[3]!;
    const hiddenExtraPng = pngVisual.parts[4]!;
    expect(replacedFacePng.partId).toBe(`${layer.id}:${PART_FACE}`);
    expect(replacedFacePng.assetId).toBe(SMILE_PNG_ID);
    expect(replacedFacePng.visible).toBe(true);
    expect(hiddenExtraPng.visible).toBe(false);

    // Switch default expression to Graphic SingleFrame (firstFrame=2)
    project = service.setDefaultExpression(project, characterId, graphicExpr.id);
    const graphicShot = project.shots[0]!;
    const graphicVisual = resolveLayerVisualParts(project, graphicShot, {
      id: layer.id,
      assetId: '',
      currentExpressionId: graphicExpr.id,
      mouthOverrideAssetId: null,
      anchor: 'center',
      x: layer.x,
      y: layer.y,
      scaleX: 1,
      scaleY: 1,
      flipX: false,
      rotationDeg: 0,
      opacity: 1,
      visible: true,
      zIndex: layer.zIndex,
    });
    const replacedFaceGraphic = graphicVisual.parts[3]!;
    expect(replacedFaceGraphic.partId).toBe(`${layer.id}:${PART_FACE}`);
    expect(replacedFaceGraphic.drawOrder).toBe(3);
    expect(replacedFaceGraphic.flaGraphic?.frameOrdinal).toBe(2);
    expect(graphicVisual.parts[0]!.imageTransform).toStrictEqual(backHairPng.imageTransform);
    expect(graphicVisual.parts[5]!.imageTransform).toStrictEqual(frontHairPng.imageTransform);

    // Asset reference scanner finds both PNG and Graphic expression resources
    expect(
      scanAssetReferences(project, SMILE_PNG_ID).some(
        (ref) => ref.kind === 'character-expression',
      ),
    ).toBe(true);

    // Stage render model handles both PNG and Graphic SingleFrame expressions cleanly
    const assetUrls = Object.fromEntries(
      project.assets
        .filter((asset) => asset.kind === 'image')
        .map((asset) => [asset.id, `file:///assets/${asset.id}.png`]),
    );
    const model = buildStageRenderModel(
      project,
      {
        shotId: graphicShot.id,
        timeMs: 0,
        backgroundLayerId: null,
        layers: [
          {
            id: layer.id,
            assetId: '',
            currentExpressionId: graphicExpr.id,
            mouthOverrideAssetId: null,
            anchor: 'center',
            x: layer.x,
            y: layer.y,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            zIndex: layer.zIndex,
          },
        ],
      },
      assetUrls,
    );
    const renderedLayer = model.layers.find((entry) => entry.id === layer.id)!;
    expect(renderedLayer.parts[3]!.drawOrder).toBe(3);
    expect(renderedLayer.parts[4]!.render.visible).toBe(false);
    expect(renderedLayer.parts[3]!.flaGraphic?.frameOrdinal).toBe(2);
  });

  it('degrades only the broken face slot to the original part when an expression resource is missing, and prunes bindings when target parts are removed', () => {
    const { project: seed, characterId, layerId } = buildAdaptiveExpressionProject();
    let project = service.setAdaptivePartsFaceBinding(seed, characterId, {
      targetPartId: PART_FACE,
      replacePartIds: [PART_EYE_EXTRA],
    });
    project = service.addExpression(project, characterId, {
      name: '微笑',
      assetId: SMILE_PNG_ID,
    });
    const adaptive = project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    const smileId = adaptive.expressions![0]!.id;
    project = service.setDefaultExpression(project, characterId, smileId);
    project = service.setMouthOpenAsset(project, characterId, ANGRY_PNG_ID);
    project = upsertExpressionEventAtTime(project, IDS.shot, layerId, smileId, 320);
    project = upsertMouthCueEventAtTime(project, IDS.shot, layerId, 'open', 800);

    // Simulate broken expression asset at render time without deleting other parts
    const brokenProject: Project = {
      ...project,
      assets: project.assets.filter((asset) => asset.id !== SMILE_PNG_ID),
    };
    const shot = brokenProject.shots[0]!;
    const layer = shot.layers.find((entry) => entry.id === layerId)!;
    const degradedVisual = resolveLayerVisualParts(brokenProject, shot, {
      id: layer.id,
      assetId: '',
      currentExpressionId: smileId,
      mouthOverrideAssetId: null,
      anchor: 'center',
      x: layer.x,
      y: layer.y,
      scaleX: 1,
      scaleY: 1,
      flipX: false,
      rotationDeg: 0,
      opacity: 1,
      visible: true,
      zIndex: layer.zIndex,
    });
    expect(degradedVisual.parts).toHaveLength(6);
    expect(degradedVisual.parts[3]!.assetId).toBe(FACE_PART_ASSET_ID);
    expect(degradedVisual.parts[4]!.visible).toBe(true);
    expect(degradedVisual.activeFace).toBeNull();

    // Removing replacePartId prunes replacePartIds; removing targetPartId clears faceBinding
    const def0 = service.getAdaptivePartsDefinition(project, characterId);
    const defAfterExtraRemoved = removeAdaptivePartFromDefinition(def0, PART_EYE_EXTRA);
    expect(defAfterExtraRemoved.faceBinding?.replacePartIds).toEqual([]);
    const projectAfterExtraRemoved = service.applyAdaptivePartsDefinition(
      project,
      characterId,
      defAfterExtraRemoved,
    );
    const charAfterExtraRemoved = projectAfterExtraRemoved.characters.find(
      (c) => c.id === characterId,
    ) as AdaptivePartsCharacter;
    expect(charAfterExtraRemoved.faceBinding?.targetPartId).toBe(PART_FACE);
    expect(charAfterExtraRemoved.faceBinding?.replacePartIds).toEqual([]);

    const defAfterTargetRemoved = removeAdaptivePartFromDefinition(
      defAfterExtraRemoved,
      PART_FACE,
    );
    expect(defAfterTargetRemoved.faceBinding).toBeUndefined();
    editorProjectStore.open(PROJECT_ROOT, projectAfterExtraRemoved);
    const draft = characterAssemblySessionStore.beginAdaptiveParts(characterId);
    expect(draft.ok).toBe(true);
    if (!draft.ok) throw new Error(draft.error.message);
    expect(draft.session.setDraft(defAfterTargetRemoved).ok).toBe(true);
    expect(draft.session.commit().status).toBe('committed');
    const projectAfterTargetRemoved = editorProjectStore.getSnapshot()!.project;
    const charAfterTargetRemoved = projectAfterTargetRemoved.characters.find(
      (c) => c.id === characterId,
    ) as AdaptivePartsCharacter;
    expect(charAfterTargetRemoved.faceBinding).toBeUndefined();
    expect(charAfterTargetRemoved.parts).toEqual(defAfterTargetRemoved.parts);
    expect(projectAfterTargetRemoved.shots).toEqual(projectAfterExtraRemoved.shots);
    editorProjectStore.undo();
    expect(editorProjectStore.getSnapshot()!.project).toEqual(projectAfterExtraRemoved);
  });

  it('paints a layered face twice but exposes one keyboard target and one resize handle', async () => {
    const { project, characterId } = buildAdaptiveExpressionProject();
    const bound = service.setAdaptivePartsFaceBinding(project, characterId, { targetPartId: PART_FACE, keepBase: true });
    const withSmile = service.addExpression(bound, characterId, { name: '微笑', assetId: SMILE_PNG_ID });
    const actor = withSmile.characters.at(-1)! as AdaptivePartsCharacter;
    const ready = service.setDefaultExpression(withSmile, characterId, actor.expressions![0]!.id);
    const alpha = hitTesting.createAdaptivePartAlphaHitMapFromRgba(new Uint8ClampedArray([1, 1, 1, 255]), 1, 1, 1, 1);
    vi.spyOn(hitTesting, 'getAdaptivePartAlphaHitMap').mockReturnValue(alpha);
    const image = document.createElement('img');
    image.src = 'data:image/png;base64,AA==';
    const images = new Map(ready.assets.map(asset => [asset.id, image] as const));
    vi.spyOn(CanvasImageResourceSession.prototype, 'reconcile').mockImplementation((_input, listener) =>
      listener({ ...EMPTY_CANVAS_IMAGE_STATE, images }));
    try {
      editorProjectStore.open(PROJECT_ROOT, ready);
      expect(characterAssemblySessionStore.beginAdaptiveParts(characterId).ok).toBe(true);
      characterAssemblySessionStore.setAssemblyContinuityOwner(characterId);
      await act(async () => root.render(createElement(LiveAdaptiveWorkbench)));
      const face = `[data-part-id="${PART_FACE}"]`;
      act(() => container.querySelector<HTMLButtonElement>(face + ' [data-testid="adaptive-parts-assembly-row-select"]')!.click());
      const drawing = face + '[data-testid="adaptive-parts-assembly-canvas-part"]';
      expect(container.querySelectorAll(drawing + ' img')).toHaveLength(2);
      expect(container.querySelectorAll(drawing + '[role="button"][tabindex="0"]')).toHaveLength(1);
      expect(container.querySelectorAll(face + ' .adaptive-parts-assembly-scale-handle')).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('supports UI binding -> expression add/preview/default/placement -> History Undo/Redo inside AdaptivePartsAssemblyWorkbench', async () => {
    const { project, characterId } = buildAdaptiveExpressionProject();
    editorProjectStore.open(PROJECT_ROOT, project);
    const begin = characterAssemblySessionStore.beginAdaptiveParts(characterId);
    expect(begin.ok).toBe(true);
    characterAssemblySessionStore.setAssemblyContinuityOwner(characterId);

    act(() => {
      root.render(createElement(LiveAdaptiveWorkbench));
    });

    // Unbound state in 表情 tab shows guidance (no fake add button)
    const exprTabBtn = container.querySelector(
      '[data-testid="adaptive-parts-tab-expressions"]',
    ) as HTMLButtonElement;
    act(() => exprTabBtn.click());
    expect(
      container.querySelector('[data-testid="adaptive-parts-expression-unbound"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="expression-add-trigger"]'),
    ).toBeNull();

    // Go back to 部件 tab, select PART_FACE, click 设为表情位置
    const goBackBtn = container.querySelector(
      '[data-testid="adaptive-parts-go-to-parts"]',
    ) as HTMLButtonElement;
    act(() => goBackBtn.click());
    const faceRowSelect = container.querySelector(
      `[data-part-id="${PART_FACE}"] [data-testid="adaptive-parts-assembly-row-select"]`,
    ) as HTMLButtonElement;
    act(() => faceRowSelect.click());
    const setFaceBtn = container.querySelector(
      '[data-testid="adaptive-parts-set-face-button"]',
    ) as HTMLButtonElement;
    act(() => setFaceBtn.click());

    let liveChar = editorProjectStore
      .getSnapshot()!
      .project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    expect(liveChar.faceBinding?.targetPartId).toBe(PART_FACE);

    // Switch to 表情 tab and open Add form
    act(() => {
      (
        container.querySelector('[data-testid="adaptive-parts-tab-expressions"]') as HTMLButtonElement
      ).click();
    });
    const addTrigger = container.querySelector(
      '[data-testid="expression-add-trigger"]',
    ) as HTMLButtonElement;
    expect(addTrigger).not.toBeNull();
    act(() => addTrigger.click());

    const addForm = container.querySelector(
      '[data-testid="expression-add-form"]',
    ) as HTMLFormElement;
    const nameInput = addForm.querySelector('input') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(nameInput, '微笑');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      nameInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const submitBtn = addForm.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    act(() => {
      addForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    liveChar = editorProjectStore
      .getSnapshot()!
      .project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    expect(liveChar.expressions).toHaveLength(1);
    const addedExprId = liveChar.expressions![0]!.id;

    // Preview updates workbench canvas part without modifying persisted defaultExpressionId
    const previewBtn = container.querySelector(
      `[data-testid="expression-preview-${addedExprId}"]`,
    ) as HTMLButtonElement;
    act(() => previewBtn.click());
    expect(previewBtn.getAttribute('aria-pressed')).toBe('true');

    // Open face placement alignment inspector, nudge offsetX, apply draft
    const alignBtn = container.querySelector(
      '[data-testid="adaptive-parts-face-placement-button"]',
    ) as HTMLButtonElement;
    act(() => alignBtn.click());
    const keepBase = container.querySelector<HTMLInputElement>('[data-testid="adaptive-face-keep-base"]')!;
    expect(keepBase.checked).toBe(false);
    act(() => keepBase.click());
    expect(keepBase.checked).toBe(true);
    const offsetXInput = container.querySelector(
      '[data-testid="adaptive-face-offset-x"]',
    ) as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setter.call(offsetXInput, '12');
      offsetXInput.dispatchEvent(new Event('input', { bubbles: true }));
      offsetXInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const local = container.querySelector<HTMLInputElement>('[data-testid="adaptive-expression-offset-y"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(local, '4');
      local.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => container.querySelector<HTMLInputElement>('[data-testid="adaptive-expression-allow-overflow"]')!.click());
    const applyBtn = container.querySelector(
      '[data-testid="adaptive-parts-assembly-apply"]',
    ) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(false);
    act(() => applyBtn.click());

    liveChar = editorProjectStore
      .getSnapshot()!
      .project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    expect(liveChar.faceBinding?.placement.offsetX).toBe(12);
    expect(liveChar.faceBinding?.keepBase).toBe(true);
    expect(liveChar.faceBinding?.expressionPlacements?.[addedExprId]).toEqual({
      offsetX: 0, offsetY: 4, allowOverflow: true,
    });

    // Undo / Redo reverts and restores placement + expression cleanly
    act(() => {
      editorProjectStore.history.undo();
    });
    liveChar = editorProjectStore
      .getSnapshot()!
      .project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    expect(liveChar.faceBinding?.placement.offsetX).toBe(0);
    expect(liveChar.faceBinding?.keepBase).toBeFalsy();
    expect(liveChar.faceBinding?.expressionPlacements).toBeUndefined();

    act(() => {
      editorProjectStore.history.redo();
    });
    liveChar = editorProjectStore
      .getSnapshot()!
      .project.characters.find((c) => c.id === characterId) as AdaptivePartsCharacter;
    expect(liveChar.faceBinding?.placement.offsetX).toBe(12);

    const current = editorProjectStore.getSnapshot()!.project;
    const layerId = current.shots[0]!.layers.find(({ source }) =>
      source.kind === 'character' && source.characterId === characterId,
    )!.id;
    const withEvent = upsertExpressionEventAtTime(current, IDS.shot, layerId, addedExprId, 300);
    act(() => editorProjectStore.updateProject(withEvent));
    act(() => (container.querySelector('[data-testid="adaptive-parts-tab-parts"]') as HTMLButtonElement).click());
    act(() => (container.querySelector(
      `[data-part-id="${PART_FACE}"] [data-testid="adaptive-parts-assembly-row-select"]`,
    ) as HTMLButtonElement).click());
    const unbindButton = () => container.querySelector('[data-testid="adaptive-parts-set-face-button"]') as HTMLButtonElement;
    act(() => unbindButton().click());
    const dialog = document.body.querySelector<HTMLElement>('[data-testid="confirm-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('暂停播放');
    expect(editorProjectStore.getSnapshot()!.project).toEqual(withEvent);
    await act(async () => {
      dialog!.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!.click();
    });
    expect(editorProjectStore.getSnapshot()!.project).toEqual(withEvent);
    act(() => unbindButton().click());
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!.click();
    });
    const unbound = editorProjectStore.getSnapshot()!.project;
    expect((unbound.characters.find(({ id }) => id === characterId) as AdaptivePartsCharacter).faceBinding).toBeUndefined();
    expect(unbound.shots).toEqual(withEvent.shots);
  });
});
