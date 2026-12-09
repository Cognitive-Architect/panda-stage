// @vitest-environment happy-dom
import { act, createElement, Fragment, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CharacterService,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type AnimationDefinition,
  type Project,
} from '../../src/domain';
import { CharacterAssemblyWorkbench } from '../../src/renderer/features/characters/CharacterAssemblyWorkbench';
import { CharacterFloatHost } from '../../src/renderer/features/characters/characterFloatHost';
import { CharacterAvatar } from '../../src/renderer/features/characters/CharacterIdentity';
import { CharacterList } from '../../src/renderer/features/characters/CharacterList';
import { CharacterManager, type AdaptivePartsAssemblyActionsRef } from '../../src/renderer/features/characters/CharacterManager';
import { ResourceActivityDock } from '../../src/renderer/shell/ResourceActivityDock';
import { characterAssemblySessionStore } from '../../src/renderer/stores/characterAssemblySessionStore';
import { characterStore } from '../../src/renderer/stores/characterStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import type { AssetCanvasImageReadResponse } from '../../src/shared/asset-canvas-image-api';
import { FACE_GRAPHIC_ID, faceSource, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS as BASE_IDS } from './domain/testProject';

const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);
const DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const IDS = {
  project2: '99999999-9999-4999-8999-999999999992',
  animRaster: '55555555-5555-4555-8555-555555555561',
  singleGraphicChar: '66666666-6666-4666-8666-666666666671',
  singleGraphicExpr1: '66666666-6666-4666-8666-666666666672',
  singleGraphicExpr2: '66666666-6666-4666-8666-666666666673',
  compositeChar: '77777777-7777-4777-8777-777777777791',
  adaptiveGraphicChar: '88888888-8888-4888-8888-888888888891',
  adaptiveGraphicPart: '88888888-8888-4888-8888-888888888892',
  adaptiveImageChar: '88888888-8888-4888-8888-888888888893',
  adaptiveImagePart: '88888888-8888-4888-8888-888888888894',
  adaptiveDefaultExprChar: '88888888-8888-4888-8888-888888888895',
  adaptiveDefaultExprPart: '88888888-8888-4888-8888-888888888896',
  adaptiveDefaultExprId: '88888888-8888-4888-8888-888888888897',
  missingGraphicId: '91000000-0000-4000-8000-000000009999',
};

const service = new CharacterService();

function makeRasterAnimation(id: string, name: string, assets: readonly Project['assets'][number][]): AnimationDefinition {
  const frameMs = 1000 / 24;
  const frameAssets = [BASE_IDS.assetChar, BASE_IDS.assetChar2].map((assetId) => {
    const found = assets.find((asset) => asset.id === assetId && asset.kind === 'image');
    if (!found || found.kind !== 'image') throw new Error(`Missing image ${assetId}`);
    return found;
  });
  const width = Math.max(...frameAssets.map((a) => a.width));
  const height = Math.max(...frameAssets.map((a) => a.height));
  return {
    id,
    name,
    source: {
      basename: `${name}.fla`,
      sha256: SHA_1,
      renderTargetId: id,
      targetKind: 'graphic-symbol',
      targetName: name,
      startFrameIndex: 0,
      endFrameIndex: frameAssets.length - 1,
      sourceFps: 24,
      canvas: { width, height },
      anchor: { x: 0, y: 0 },
      documentCanvas: { width: 1920, height: 1080 },
    },
    durationMs: frameAssets.length * frameMs,
    frames: frameAssets.map((asset, ordinal) => ({
      ordinal,
      sourceFrameIndex: ordinal,
      assetId: asset.id,
      sha256: asset.sha256 ?? SHA_2,
      sourceViewport: { x: 0, y: 0, width: asset.width, height: asset.height },
      offset: { x: 0, y: 0 },
      startMs: ordinal * frameMs,
      durationMs: frameMs,
      createdBySequenceImport: false,
    })),
  };
}

function buildReviewProject(projectId?: string): Project {
  const base = graphicFaceProject(true);
  const assets: Project['assets'] = base.assets.map((asset, index) =>
    asset.kind === 'image' && !asset.sha256
      ? { ...asset, sha256: String((index % 9) + 1).repeat(64) }
      : asset,
  );
  const rasterAnim = makeRasterAnimation(IDS.animRaster, '位图说话序列', assets);
  let project: Project = ProjectSchema.parse({
    ...base,
    ...(projectId ? { id: projectId } : {}),
    assets,
    animations: [...base.animations, rasterAnim],
  });

  // Add a single-image character whose default expression is a Graphic, and general talking is bitmap sequence
  const baseChar = project.characters[0]!;
  const singleGraphicVoice = '66666666-6666-4666-8666-666666666679';
  project = ProjectSchema.parse({
    ...project,
    characters: [
      {
        ...baseChar,
        name: '位图默认角色',
        talkingAnimationId: FACE_GRAPHIC_ID,
        talkingAnimationPlayback: { firstFrame: 0, lastFrame: 3, mode: 'loop' },
      },
      {
        id: IDS.singleGraphicChar,
        name: '元件默认角色',
        mode: 'single-image',
        defaultVoiceProfileId: singleGraphicVoice,
        defaultScale: 1,
        defaultFlipX: false,
        defaultExpressionId: IDS.singleGraphicExpr1,
        talkingAnimationId: IDS.animRaster,
        talkingAnimationPlayback: { firstFrame: 0, lastFrame: 1, mode: 'loop' },
        expressions: [
          { id: IDS.singleGraphicExpr1, name: '普通', visualSource: faceSource(0) },
          { id: IDS.singleGraphicExpr2, name: '生气', assetId: BASE_IDS.assetChar2 },
        ],
      },
    ],
    voiceProfiles: [
      ...project.voiceProfiles,
      { id: singleGraphicVoice, name: '默认', characterId: IDS.singleGraphicChar, locale: 'zh-CN', rate: 1, pitch: 0 },
    ],
  });

  // Add a composite character
  project = service.createComposite(project, {
    name: '组合测试角色',
    bodyAssetId: BASE_IDS.assetBg,
    expressions: [
      { name: '普通', assetId: BASE_IDS.assetChar },
      { name: '生气', assetId: BASE_IDS.assetChar2 },
    ],
    facePlacement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false },
  });
  const createdComposite = project.characters.find((c) => c.name === '组合测试角色')!;

  // Add pure-Graphic Adaptive Parts character
  project = service.createAdaptiveParts(project, {
    name: '纯元件散件角色',
    sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    parts: [
      {
        partId: IDS.adaptiveGraphicPart,
        displayName: '主体元件',
        drawOrder: 0,
        visible: true,
        source: { kind: 'manual', sourceId: 'manual-graphic' },
        visualSource: { kind: 'fla-graphic', animationId: FACE_GRAPHIC_ID, poseFrameOrdinal: 1 },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      },
    ],
  });
  const createdAdaptiveGraphic = project.characters.find((c) => c.name === '纯元件散件角色')!;

  // Add image-part Adaptive Parts character
  const charImg = assets.find((a) => a.id === BASE_IDS.assetChar && a.kind === 'image')!;
  if (charImg.kind !== 'image') throw new Error('Expected image asset');
  project = service.createAdaptiveParts(project, {
    name: '图片散件角色',
    sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    parts: [
      {
        partId: IDS.adaptiveImagePart,
        assetId: BASE_IDS.assetChar,
        displayName: '身体图',
        drawOrder: 0,
        visible: true,
        source: { kind: 'manual', sourceId: 'manual-img' },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        imageMapping: {
          sourceWidth: charImg.width,
          sourceHeight: charImg.height,
          crop: { x: 0, y: 0, width: charImg.width, height: charImg.height },
          exportScale: 1,
        },
      },
    ],
  });
  const createdAdaptiveImage = project.characters.find((c) => c.name === '图片散件角色')!;

  // Add Adaptive Parts character WITH default expression (image) alongside Graphic part
  project = service.createAdaptiveParts(project, {
    name: '带默认表情散件角色',
    sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    parts: [
      {
        partId: IDS.adaptiveDefaultExprPart,
        displayName: '脸元件',
        drawOrder: 0,
        visible: true,
        source: { kind: 'manual', sourceId: 'manual-graphic-default-expr' },
        visualSource: { kind: 'fla-graphic', animationId: FACE_GRAPHIC_ID, poseFrameOrdinal: 0 },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      },
    ],
  });
  const createdAdaptiveDefaultExpr = project.characters.find((c) => c.name === '带默认表情散件角色')!;

  const remap = new Map<string, string>([
    [createdComposite.id, IDS.compositeChar],
    [createdAdaptiveGraphic.id, IDS.adaptiveGraphicChar],
    [createdAdaptiveImage.id, IDS.adaptiveImageChar],
    [createdAdaptiveDefaultExpr.id, IDS.adaptiveDefaultExprChar],
  ]);

  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map((c) => {
      if (c.id === createdComposite.id) return { ...c, id: IDS.compositeChar };
      if (c.id === createdAdaptiveGraphic.id && c.mode === 'adaptive-parts') {
        return {
          ...c,
          id: IDS.adaptiveGraphicChar,
          faceBinding: {
            targetPartId: IDS.adaptiveGraphicPart,
            anchorRect: { x: 0, y: 0, width: 120, height: 120 },
            placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false },
          },
          expressions: [{ id: IDS.adaptiveDefaultExprId, name: '默认', assetId: BASE_IDS.assetChar }],
        };
      }
      if (c.id === createdAdaptiveImage.id) return { ...c, id: IDS.adaptiveImageChar };
      if (c.id === createdAdaptiveDefaultExpr.id && c.mode === 'adaptive-parts') {
        return {
          ...c,
          id: IDS.adaptiveDefaultExprChar,
          faceBinding: {
            targetPartId: IDS.adaptiveDefaultExprPart,
            anchorRect: { x: 0, y: 0, width: 120, height: 120 },
            placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false },
          },
          defaultExpressionId: IDS.adaptiveDefaultExprId,
          expressions: [{ id: IDS.adaptiveDefaultExprId, name: '普通', assetId: BASE_IDS.assetChar2 }],
        };
      }
      return c;
    }),
    voiceProfiles: project.voiceProfiles.map((vp) => ({
      ...vp,
      characterId: remap.get(vp.characterId) ?? vp.characterId,
    })),
  });
}

let container: HTMLDivElement;
let root: Root;

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof ResizeObserver === 'undefined') {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
  }
  if (typeof IntersectionObserver === 'undefined') {
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
  }
  if (!URL.createObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: () => 'blob:mock-frame' });
  } else {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-frame');
  }
  if (!URL.revokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => undefined });
  } else {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  }
  window.pandaStage = {
    assets: {
      readThumbnail: vi.fn().mockResolvedValue({ ok: true, status: 'ready', dataUrl: DATA_URL }),
      readCanvasImage: vi.fn().mockResolvedValue({ ok: true, bytes: PNG_BYTES, mimeType: 'image/png' }),
      readImageDataUrl: vi.fn().mockResolvedValue({ ok: true, status: 'ready', dataUrl: DATA_URL }),
    },
  } as unknown as typeof window.pandaStage;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.querySelectorAll('[data-r01-portal]').forEach((el) => el.remove());
  characterAssemblySessionStore.getActiveSessionHandle()?.cancel();
  editorProjectStore.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountFloatManager() {
  const portal = document.createElement('div');
  portal.setAttribute('data-r01-portal', '');
  document.body.appendChild(portal);

  function Harness() {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
    const [view, setView] = useState<'list' | 'detail' | 'create' | 'expression'>('list');
    return createElement(
      CharacterFloatHost.Provider,
      { value: { target: portal, setMode: vi.fn() } },
      createElement(CharacterManager, {
        snapshot,
        view,
        onViewChange: (next) => {
          if (next !== 'legacy') setView(next);
        },
        presentation: 'landscape',
        floatEnabled: true,
        onCloseDrawer: () => setView('list'),
      }),
    );
  }

  act(() => root.render(createElement(Harness)));

  const openCharacter = (characterId: string) => {
    const row = container.querySelector<HTMLButtonElement>(`[data-character-id="${characterId}"]`)!;
    act(() => {
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
  };

  return { portal, openCharacter };
}

describe('#1609 R01–R05 regression coverage', () => {
  it('R01: renders bitmap talking frames over a Graphic default expression, reverse Graphic talking over bitmap default, and restores cleanly without writing Project/History', async () => {
    const project = buildReviewProject();
    editorProjectStore.open('F:/tmp/r01', project);
    shotStore.select(BASE_IDS.shot);
    const { portal, openCharacter } = mountFloatManager();

    // Wait for async thumbnails to settle
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Graphic default expression + bitmap talking animation
    openCharacter(IDS.singleGraphicChar);
    const canvasHost = () => portal.querySelector('[data-testid="character-float-canvas"]')!;
    expect(canvasHost().querySelector('canvas')).not.toBeNull();
    expect(canvasHost().querySelector('img')).toBeNull();

    const nav = [...portal.querySelectorAll<HTMLButtonElement>('.character-float-left-nav button')];
    act(() => nav[2]!.click()); // 口型

    const revBefore = editorProjectStore.getSnapshot()!.revision;
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const shotsBefore = editorProjectStore.getSnapshot()!.project.shots;

    const previewBtn = portal.querySelector<HTMLButtonElement>('[data-testid="character-talking-preview-toggle"]')!;
    act(() => previewBtn.click());
    // Must render bitmap <img> (NOT preempted by Graphic <canvas>!)
    expect(canvasHost().querySelector('img')).not.toBeNull();
    expect(canvasHost().querySelector('canvas')).toBeNull();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBefore);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(shotsBefore);

    // Stop talking preview -> restores original Graphic <canvas>
    act(() => previewBtn.click());
    expect(canvasHost().querySelector('canvas')).not.toBeNull();
    expect(canvasHost().querySelector('img')).toBeNull();

    // 2. Reverse: bitmap default expression + Graphic talking animation
    act(() => portal.querySelector<HTMLButtonElement>('[data-testid="character-detail-back"]')!.click());
    openCharacter(BASE_IDS.character);
    expect(canvasHost().querySelector('img')).not.toBeNull();
    expect(canvasHost().querySelector('canvas')).toBeNull();

    const nav2 = [...portal.querySelectorAll<HTMLButtonElement>('.character-float-left-nav button')];
    act(() => nav2[2]!.click());
    const previewBtn2 = portal.querySelector<HTMLButtonElement>('[data-testid="character-talking-preview-toggle"]')!;
    act(() => previewBtn2.click());
    expect(canvasHost().querySelector('canvas')).not.toBeNull();
    expect(canvasHost().querySelector('img')).toBeNull();

    act(() => previewBtn2.click());
    expect(canvasHost().querySelector('img')).not.toBeNull();
    expect(canvasHost().querySelector('canvas')).toBeNull();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBefore);
  });

  it('R02: stops embedded AnimationPreview playback and cancels rAF when leaving Mouth or Expressions tabs while preserving drafts across single-image and Adaptive Parts', async () => {
    const project = buildReviewProject();
    editorProjectStore.open('F:/tmp/r02', project);
    shotStore.select(BASE_IDS.shot);

    const activeRafs = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++;
      activeRafs.set(id, cb);
      return id;
    });
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      activeRafs.delete(id);
    });

    const { portal, openCharacter } = mountFloatManager();
    openCharacter(BASE_IDS.character);

    const nav = [...portal.querySelectorAll<HTMLButtonElement>('.character-float-left-nav button')];
    act(() => nav[2]!.click()); // 口型

    // Open TalkingAnimationPicker and pick raster animation
    const talkingSection = portal.querySelector('[data-testid="character-mouth-talking-section"]')!;
    const bindBtn = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '绑定说话动画')!;
    act(() => bindBtn.click());
    const animSelect = talkingSection.querySelector<HTMLSelectElement>('select')!;
    act(() => setInputValue(animSelect, IDS.animRaster));

    // Wait for initial frame load inside AnimationPreview
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Customize start frame draft and start playing embedded AnimationPreview
    const startFrameInput = talkingSection.querySelector<HTMLInputElement>('input[type="number"]')!;
    act(() => setInputValue(startFrameInput, '2'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const playBtn = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '播放')!;
    act(() => playBtn.click());
    expect(activeRafs.size).toBeGreaterThan(0);
    expect([...talkingSection.querySelectorAll('button')].some((b) => b.textContent === '暂停')).toBe(true);

    // Leave Mouth tab while playing -> rAF MUST be cancelled and playback stopped
    const cancelCountBefore = cancelSpy.mock.calls.length;
    act(() => nav[0]!.click()); // 外观
    expect(cancelSpy.mock.calls.length).toBeGreaterThan(cancelCountBefore);
    expect(activeRafs.size).toBe(0);

    // Return to Mouth tab -> picker stays open with custom draft, playback does NOT auto-resume
    const rafCountAfterStop = rafSpy.mock.calls.length;
    act(() => nav[2]!.click());
    expect(activeRafs.size).toBe(0);
    expect(rafSpy.mock.calls.length).toBe(rafCountAfterStop);
    expect(talkingSection.querySelector<HTMLSelectElement>('select')?.value).toBe(IDS.animRaster);
    expect(talkingSection.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('2');
    expect([...talkingSection.querySelectorAll('button')].some((b) => b.textContent === '播放')).toBe(true);

    // Also verify a deferred in-flight frame read triggered right before leaving Mouth tab is discarded when it resolves after hiding
    let resolveDeferredRead!: (res: { ok: true; bytes: Uint8Array; mimeType: string }) => void;
    const readCanvasSpy = vi.mocked(window.pandaStage.assets.readCanvasImage);
    readCanvasSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDeferredRead = resolve as typeof resolveDeferredRead;
        }),
    );
    const replayBtn = talkingSection.querySelector<HTMLButtonElement>('[data-testid="animation-preview-replay"]')!;
    act(() => replayBtn.click());
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL');
    const urlCallsBeforeHide = createUrlSpy.mock.calls.length;
    act(() => nav[0]!.click()); // leave Mouth while replay read is still in flight
    await act(async () => {
      resolveDeferredRead({ ok: true, bytes: PNG_BYTES, mimeType: 'image/png' });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createUrlSpy.mock.calls.length).toBe(urlCallsBeforeHide);
    expect(activeRafs.size).toBe(0);

    // Also verify Expressions tab (CharacterAssetClaimPanel) stops embedded AnimationPreview when leaving Expressions tab while preserving draft
    act(() => nav[1]!.click()); // 表情
    const openBatchBindBtn = [...portal.querySelectorAll('button')].find((b) => b.textContent === '批量绑定素材')!;
    act(() => openBatchBindBtn.click());
    const claimSection = portal.querySelector('section[aria-label="批量绑定素材"]')!;
    const claimBindBtn = [...claimSection.querySelectorAll('button')].find((b) => b.textContent === '选择说话片段')!;
    act(() => claimBindBtn.click());
    const claimSelect = claimSection.querySelector<HTMLSelectElement>('select')!;
    act(() => setInputValue(claimSelect, IDS.animRaster));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const claimPlay = [...claimSection.querySelectorAll('button')].find((b) => b.textContent === '播放')!;
    act(() => claimPlay.click());
    expect(activeRafs.size).toBeGreaterThan(0);
    act(() => nav[0]!.click()); // leave 表情 -> 外观
    expect(activeRafs.size).toBe(0);
    act(() => nav[1]!.click()); // return to 表情 -> batch bind draft preserved, does not auto-resume
    expect(portal.querySelector('section[aria-label="批量绑定素材"]')).not.toBeNull();
    expect(activeRafs.size).toBe(0);

    // Also verify Adaptive Parts Mouth tab stops embedded AnimationPreview when switching away
    act(() => portal.querySelector<HTMLButtonElement>('[data-testid="character-detail-back"]')!.click());
    const begun = characterAssemblySessionStore.beginAdaptiveParts(IDS.adaptiveGraphicChar);
    if (!begun.ok) throw new Error(begun.error.message);
    characterAssemblySessionStore.setAssemblyContinuityOwner(IDS.adaptiveGraphicChar);

    function AdaptiveHarness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
      const session = useSyncExternalStore(characterAssemblySessionStore.subscribe, characterAssemblySessionStore.getSnapshot);
      if (!snapshot || !session) return null;
      return createElement(CharacterAssemblyWorkbench, { projectSnapshot: snapshot, session });
    }
    act(() => root.render(createElement(AdaptiveHarness)));
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="adaptive-parts-tab-mouth"]')!.click());
    const adaptiveSection = container.querySelector('[data-testid="adaptive-mouth-talking-section"]')!;
    const adaptiveBind = [...adaptiveSection.querySelectorAll('button')].find((b) => b.textContent === '绑定说话动画')!;
    act(() => adaptiveBind.click());
    act(() => setInputValue(adaptiveSection.querySelector<HTMLSelectElement>('select')!, IDS.animRaster));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const adaptivePlay = [...adaptiveSection.querySelectorAll('button')].find((b) => b.textContent === '播放')!;
    act(() => adaptivePlay.click());
    expect(activeRafs.size).toBeGreaterThan(0);
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="adaptive-parts-tab-parts"]')!.click());
    expect(activeRafs.size).toBe(0);
  });

  it.each([
    { surface: 'drawer', mode: 'single-image', characterId: IDS.singleGraphicChar, docked: false },
    { surface: 'drawer', mode: 'composite', characterId: IDS.compositeChar, docked: false },
    { surface: 'docked', mode: 'single-image', characterId: IDS.singleGraphicChar, docked: true },
  ])('R02-A: closing the mounted $surface stops $mode talking preview without writing', async ({ mode, characterId, docked }) => {
    const base = buildReviewProject();
    const project = ProjectSchema.parse({
      ...base,
      characters: base.characters.map(character => character.id === characterId ? {
        ...character,
        talkingAnimationId: IDS.animRaster,
        talkingAnimationPlayback: { firstFrame: 0, lastFrame: 1, mode: 'loop' },
      } : character),
    });
    editorProjectStore.open('F:/tmp/r02-close', project);
    shotStore.select(BASE_IDS.shot);
    const portal = document.createElement('div');
    portal.setAttribute('data-r01-portal', '');
    document.body.appendChild(portal);
    const setMode = vi.fn();
    const onDrawerOpenChange = vi.fn();
    function ResourceHarness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
      return createElement(CharacterFloatHost.Provider, { value: { target: portal, setMode } },
        createElement(ResourceActivityDock, {
          snapshot, activeActivity: 'characters', compact: false, presentation: 'landscape',
          ...(docked ? { docked: true, drawerOpen: true, onDrawerOpenChange } : {}),
        }),
      );
    }
    const activeRafs = new Map<number, FrameRequestCallback>();
    let nextId = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      activeRafs.set(++nextId, callback);
      return nextId;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { activeRafs.delete(id); });
    await act(async () => root.render(createElement(ResourceHarness)));

    const manager = container.querySelector('[data-testid="character-manager"]');
    const openCharacter = async () => {
      const row = container.querySelector<HTMLButtonElement>(`[data-character-id="${characterId}"]`)!;
      await act(async () => { row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    };
    await openCharacter();
    const preview = () => portal.querySelector<HTMLButtonElement>('[data-testid="character-talking-preview-toggle"]')!;
    const close = () => portal.querySelector<HTMLButtonElement>('[data-testid="character-float-close"]')!;
    const canvas = () => portal.querySelector('[data-testid="character-float-canvas"]');
    const before = editorProjectStore.getSnapshot();
    const historyBefore = editorProjectStore.history.getSnapshot().undoCount;
    act(() => portal.querySelectorAll<HTMLButtonElement>('.character-float-left-nav button')[2]!.click());
    expect(activeRafs.size).toBe(0);
    act(() => preview().click());
    expect(activeRafs.size).toBe(1);
    const [id, callback] = [...activeRafs][0]!;
    activeRafs.delete(id);
    act(() => callback(performance.now() + 60));
    expect(activeRafs.size).toBe(1);
    if (mode === 'single-image') expect(canvas()?.querySelector('img')).not.toBeNull();

    if (mode === 'composite') {
      const handle = characterAssemblySessionStore.getActiveAssemblySessionHandle()!;
      const draft = handle.getSnapshot()!.draft;
      await act(async () => {
        expect(handle.updateDraft({ facePlacement: { ...draft.facePlacement, offsetX: draft.facePlacement.offsetX + 10 } }).ok).toBe(true);
      });
      const pending = handle.getSnapshot();
      const confirm = vi.fn(() => false);
      vi.stubGlobal('confirm', confirm);
      act(() => close().click());
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(handle.getSnapshot()).toBe(pending);
      expect(preview().getAttribute('aria-pressed')).toBe('true');
      expect(activeRafs.size).toBe(1);
      confirm.mockReturnValue(true);
    }

    const stale = [...activeRafs.values()][0]!;
    await act(async () => close().click());
    expect(canvas()).toBeNull();
    expect(container.querySelector('[data-testid="character-manager"]')).toBe(manager);
    expect(container.querySelector('[data-testid="resource-activity-dock"]')?.getAttribute('data-resource-drawer-open')).toBe(String(docked));
    expect(onDrawerOpenChange).not.toHaveBeenCalled();
    expect(activeRafs.size).toBe(0);
    act(() => stale(performance.now() + 500));
    expect(activeRafs.size).toBe(0);

    if (docked) {
      // The character workbench closes, but the docked Resources panel must
      // stay open and offer the character list again.
      const row = container.querySelector<HTMLButtonElement>(`[data-testid="character-list-view"] [data-character-id="${characterId}"]`);
      expect(row).not.toBeNull();
      expect(row?.closest('[hidden], [inert]')).toBeNull();
      await openCharacter();
      act(() => portal.querySelectorAll<HTMLButtonElement>('.character-float-left-nav button')[2]!.click());
    } else {
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="resource-activity-rail-characters"]')!.click());
    }
    expect(canvas()).not.toBeNull();
    expect(activeRafs.size).toBe(0);
    expect(preview().getAttribute('aria-pressed')).toBe('false');
    if (mode === 'single-image') expect(canvas()?.querySelector('canvas')).not.toBeNull();
    await act(async () => preview().click());
    expect(activeRafs.size).toBe(1);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBefore);
  });

  it('R02-A: Adaptive Parts close releases both mouth and head preview lifecycles', async () => {
    const base = buildReviewProject();
    const project = ProjectSchema.parse({
      ...base,
      characters: base.characters.map(character => character.id === IDS.adaptiveGraphicChar ? {
        ...character,
        talkingAnimationId: IDS.animRaster,
        talkingAnimationPlayback: { firstFrame: 0, lastFrame: 1, mode: 'loop' },
        headMotionBinding: { partIds: [IDS.adaptiveGraphicPart] },
      } : character),
    });
    editorProjectStore.open('F:/tmp/r02-adaptive-close', project);
    shotStore.select(BASE_IDS.shot);
    function ResourceHarness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
      const session = useSyncExternalStore(characterAssemblySessionStore.subscribe, characterAssemblySessionStore.getSnapshot);
      const actions = useRef<AdaptivePartsAssemblyActionsRef['current']>(null);
      return createElement(Fragment, null,
        createElement(ResourceActivityDock, { snapshot, activeActivity: 'characters', compact: false, adaptivePartsActionsRef: actions, presentation: 'landscape' }),
        session && createElement(CharacterAssemblyWorkbench, { projectSnapshot: snapshot, session, adaptivePartsActionsRef: actions }),
      );
    }
    const activeRafs = new Set<number>();
    let nextId = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => {
      activeRafs.add(++nextId);
      return nextId;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { activeRafs.delete(id); });
    await act(async () => root.render(createElement(ResourceHarness)));
    const open = async () => {
      const row = container.querySelector<HTMLButtonElement>(`[data-character-id="${IDS.adaptiveGraphicChar}"]`)!;
      await act(async () => { row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    };
    const click = (testId: string) => act(() => container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click());
    await open();
    const before = editorProjectStore.getSnapshot();
    const historyBefore = editorProjectStore.history.getSnapshot().undoCount;
    click('adaptive-parts-tab-mouth');
    click('adaptive-talking-preview-toggle');
    click('adaptive-mouth-head-preview-toggle');
    expect(activeRafs.size).toBe(2);
    click('adaptive-parts-close');
    expect(characterAssemblySessionStore.getSnapshot()).toBeNull();
    expect(container.querySelector('[data-testid="adaptive-parts-close"]')).toBeNull();
    expect(activeRafs.size).toBe(0);
    await open();
    click('adaptive-parts-tab-mouth');
    expect(activeRafs.size).toBe(0);
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBefore);
  });

  it('R03: preserves expression add form draft on failure for both image and Graphic sources across single-image and composite characters, then succeeds after fix', () => {
    const project = buildReviewProject();
    editorProjectStore.open('F:/tmp/r03', project);
    shotStore.select(BASE_IDS.shot);
    const { portal, openCharacter } = mountFloatManager();

    // 1. Single-image character: duplicate name fails & keeps draft
    openCharacter(BASE_IDS.character);
    const nav = [...portal.querySelectorAll<HTMLButtonElement>('.character-float-left-nav button')];
    act(() => nav[1]!.click()); // 表情

    const openAdd = () => portal.querySelector<HTMLButtonElement>('.character-float-expression-add')!;
    act(() => openAdd().click());
    const form = () => portal.querySelector<HTMLFormElement>('[data-testid="expression-add-form"]');
    expect(form()).not.toBeNull();

    const revBefore = editorProjectStore.getSnapshot()!.revision;
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const nameInput = form()!.querySelector<HTMLInputElement>('input')!;
    const existingName = project.characters[0]!.mode !== 'adaptive-parts' ? project.characters[0]!.expressions[0]!.name : '普通';
    act(() => setInputValue(nameInput, existingName));
    act(() => form()!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));

    // Draft MUST stay open with typed name intact and error reported, zero project/history writes
    expect(form()).not.toBeNull();
    expect(form()!.querySelector<HTMLInputElement>('input')!.value).toBe(existingName);
    expect(portal.querySelector('.character-float-status')?.textContent).toBeTruthy();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBefore);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);

    // Fix name -> succeeds and closes form
    act(() => setInputValue(form()!.querySelector<HTMLInputElement>('input')!, '大笑'));
    act(() => form()!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(form()).toBeNull();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBefore + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);

    // 2. Composite character: Graphic expression duplicate name fails & keeps Graphic candidate + name, then succeeds
    act(() => portal.querySelector<HTMLButtonElement>('[data-testid="character-detail-back"]')!.click());
    openCharacter(IDS.compositeChar);
    const compNav = [...portal.querySelectorAll<HTMLButtonElement>('.character-float-left-nav button')];
    act(() => compNav[1]!.click());
    act(() => openAdd().click());

    // Pick Graphic frame via CharacterResourceSwapDialog (portaled to document.body)
    const swapTrigger = form()!.querySelector<HTMLButtonElement>('[data-testid="expression-add-asset-picker-change-action"], [data-testid="expression-add-asset-picker-selected"]')!;
    act(() => swapTrigger.click());
    const dialog = document.querySelector('[data-testid="character-resource-swap-dialog"]')!;
    const graphicTab = dialog.querySelector<HTMLButtonElement>('[data-testid="character-swap-tab-graphic"]')!;
    act(() => graphicTab.click());
    const graphicCandidate = dialog.querySelector<HTMLButtonElement>('.character-swap-grid button')!;
    act(() => graphicCandidate.click());
    const frameBtn = dialog.querySelector<HTMLButtonElement>('[data-testid="character-swap-frame-0"]')!;
    act(() => frameBtn.click());
    const confirmSwap = dialog.querySelector<HTMLButtonElement>('[data-testid="character-swap-confirm"]')!;
    act(() => confirmSwap.click());

    const compRevBefore = editorProjectStore.getSnapshot()!.revision;
    act(() => setInputValue(form()!.querySelector<HTMLInputElement>('input')!, '普通'));
    act(() => form()!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(form()).not.toBeNull();
    expect(form()!.querySelector<HTMLInputElement>('input')!.value).toBe('普通');
    expect(form()!.textContent).toContain('Four faces');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(compRevBefore);

    act(() => setInputValue(form()!.querySelector<HTMLInputElement>('input')!, '元件惊叹'));
    act(() => form()!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(form()).toBeNull();
    const updatedComp = editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.compositeChar)!;
    expect(updatedComp.mode === 'composite' && updatedComp.expressions.some((e) => e.name === '元件惊叹' && e.visualSource?.animationId === FACE_GRAPHIC_ID)).toBe(true);
  });

  it('R04: preserves selected character, scrollTop, search query, and rename draft across ResourceActivityDock tab switches, and resets on project switch or reopen', () => {
    let project = buildReviewProject();
    // Create enough characters for a scrollable list (12 total)
    for (let i = 1; i <= 8; i += 1) {
      project = service.create(project, {
        name: `列表角色 ${String(i).padStart(2, '0')}`,
        expressions: [
          { name: '普通', assetId: BASE_IDS.assetChar },
          { name: '生气', assetId: BASE_IDS.assetChar2 },
        ],
      });
    }
    editorProjectStore.open('F:/tmp/r04-a', project);
    shotStore.select(BASE_IDS.shot);

    function DockHarness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
      if (!snapshot) return null;
      return createElement(ResourceActivityDock, {
        snapshot,
        docked: true,
        drawerOpen: true,
      });
    }

    act(() => root.render(createElement(DockHarness)));

    // Switch to characters tab
    const tab = (activity: string) => container.querySelector<HTMLButtonElement>(`[data-activity="${activity}"]`)!;
    act(() => tab('characters').click());

    const targetChar = project.characters[8]!;
    const scrollBody = container.querySelector<HTMLDivElement>('.resource-activity-body')!;
    scrollBody.scrollTop = 240;
    act(() => {
      scrollBody.dispatchEvent(new Event('scroll'));
    });

    // Select non-first character, enter search filter & F2 rename draft
    const targetRow = container.querySelector<HTMLButtonElement>(`[data-character-id="${targetChar.id}"]`)!;
    act(() => targetRow.click());
    expect(targetRow.getAttribute('aria-pressed')).toBe('true');

    act(() => {
      targetRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
    });
    const renameInput = container.querySelector<HTMLInputElement>('.asset-inline-rename input')!;
    act(() => setInputValue(renameInput, '改名草稿中'));

    const searchInput = container.querySelector<HTMLInputElement>('.character-library-search')!;
    act(() => setInputValue(searchInput, '列表角色'));

    // Switch away to assets and reset scrollBody.scrollTop to 0
    act(() => tab('assets').click());
    scrollBody.scrollTop = 0;

    // Return to characters tab -> selection, scrollTop, search, and rename draft MUST restore without entering detail
    act(() => tab('characters').click());
    expect(container.querySelector('[data-testid="character-list-view"]')).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>(`[data-character-id="${targetChar.id}"]`)?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector<HTMLInputElement>('.character-library-search')?.value).toBe('列表角色');
    expect(container.querySelector<HTMLInputElement>('.asset-inline-rename input')?.value).toBe('改名草稿中');
    expect(scrollBody.scrollTop).toBe(240);

    // Simulate Chromium layout clamp: when list hides (entering create view), host.scrollTop collapses to 0 before layout cleanup runs; returning must still restore 240
    const listAside = container.querySelector<HTMLElement>('.character-library-list')!;
    const origSetAttr = listAside.setAttribute.bind(listAside);
    listAside.setAttribute = (name: string, value: string) => {
      origSetAttr(name, value);
      if (name === 'hidden') scrollBody.scrollTop = 0;
    };
    const createBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('新建角色'))!;
    act(() => createBtn.click());
    expect(listAside.hidden).toBe(true);
    expect(scrollBody.scrollTop).toBe(0);
    // Return from create to list -> scrollTop MUST restore 240, not 0
    const backBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('返回角色列表'))!;
    act(() => backBtn.click());
    expect(listAside.hidden).toBe(false);
    expect(scrollBody.scrollTop).toBe(240);

    // Deleting the selected character cleanly falls back to another character and drops stale rename draft
    act(() => {
      characterStore.deleteCharacter(targetChar.id);
    });
    expect(container.querySelector(`[data-character-id="${targetChar.id}"]`)).toBeNull();
    expect(container.querySelector('.asset-inline-rename')).toBeNull();
    act(() => setInputValue(container.querySelector<HTMLInputElement>('.character-library-search')!, ''));
    expect(container.querySelector<HTMLButtonElement>(`[data-character-id="${project.characters[0]!.id}"]`)?.getAttribute('aria-pressed')).toBe('true');

    // Reopen the SAME project (new projectInstanceId) -> must reset stale selection, draft, query, and scroll
    act(() => editorProjectStore.open('F:/tmp/r04-a', project));
    expect(container.querySelector<HTMLButtonElement>(`[data-character-id="${project.characters[0]!.id}"]`)?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector<HTMLInputElement>('.character-library-search')?.value).toBe('');
    expect(container.querySelector('.asset-inline-rename')).toBeNull();
    expect(scrollBody.scrollTop).toBe(0);

    // Switch to a different project while away on assets tab -> returning to characters falls back cleanly
    const secondProject = buildReviewProject(IDS.project2);
    act(() => tab('assets').click());
    act(() => editorProjectStore.open('F:/tmp/r04-b', secondProject));
    act(() => tab('characters').click());
    expect(container.querySelector<HTMLButtonElement>(`[data-character-id="${secondProject.characters[0]!.id}"]`)?.getAttribute('aria-pressed')).toBe('true');
    expect(scrollBody.scrollTop).toBe(0);
  });

  it('R05: renders real Graphic preview avatar for pure-Graphic Adaptive Parts, keeps default expression and image priorities, and degrades cleanly on missing Graphic source', () => {
    const project = buildReviewProject();
    editorProjectStore.open('F:/tmp/r05', project);

    const pureGraphicChar = project.characters.find(
      (c): c is AdaptivePartsCharacter => c.id === IDS.adaptiveGraphicChar && c.mode === 'adaptive-parts',
    )!;
    const imagePartChar = project.characters.find(
      (c): c is AdaptivePartsCharacter => c.id === IDS.adaptiveImageChar && c.mode === 'adaptive-parts',
    )!;
    const defaultExprChar = project.characters.find(
      (c): c is AdaptivePartsCharacter => c.id === IDS.adaptiveDefaultExprChar && c.mode === 'adaptive-parts',
    )!;

    // 1. Pure-Graphic Adaptive Parts -> renders real <canvas> via GraphicFacePreview at poseFrameOrdinal (1)
    act(() => root.render(createElement(CharacterAvatar, { character: pureGraphicChar })));
    const graphicCanvas = container.querySelector<HTMLCanvasElement>('canvas');
    expect(graphicCanvas).not.toBeNull();
    expect(graphicCanvas?.dataset.firstFrame).toBe('1');
    expect(container.querySelector('[data-character-avatar]')?.getAttribute('data-thumbnail-status')).not.toBe('missing');

    // 2. Adaptive Parts WITH default expression -> default expression image takes priority over Graphic part
    act(() =>
      root.render(
        createElement(CharacterAvatar, {
          character: defaultExprChar,
          thumbnail: { status: 'ready', dataUrl: DATA_URL },
        }),
      ),
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(DATA_URL);
    expect(container.querySelector('canvas')).toBeNull();

    // 3. Adaptive Parts with image part -> image part thumbnail still works directly and via CharacterList consumer
    act(() =>
      root.render(
        createElement(CharacterAvatar, {
          character: imagePartChar,
          fallbackAssetId: BASE_IDS.assetChar,
          thumbnail: { status: 'ready', dataUrl: DATA_URL },
        }),
      ),
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(DATA_URL);
    expect(container.querySelector('canvas')).toBeNull();

    act(() =>
      root.render(
        createElement(CharacterList, {
          characters: [imagePartChar, pureGraphicChar],
          imageAssets: project.assets.filter((a) => a.kind === 'image'),
          selectedCharacterId: imagePartChar.id,
          onCreate: () => undefined,
          onSelect: () => undefined,
          thumbnails: { [BASE_IDS.assetChar]: { status: 'ready', dataUrl: DATA_URL } },
        }),
      ),
    );
    const listImageAvatar = container.querySelector(`[data-character-id="${imagePartChar.id}"] [data-character-avatar]`);
    expect(listImageAvatar?.getAttribute('data-thumbnail-status')).toBe('ready');
    expect(listImageAvatar?.querySelector('img')?.getAttribute('src')).toBe(DATA_URL);

    // 4. Pure-Graphic Adaptive Parts whose Graphic definition is missing -> degrades to missing fallback icon
    const brokenGraphicChar: AdaptivePartsCharacter = {
      ...pureGraphicChar,
      parts: [
        {
          ...pureGraphicChar.parts[0]!,
          visualSource: { kind: 'fla-graphic', animationId: IDS.missingGraphicId, poseFrameOrdinal: 0 },
        },
      ],
    };
    act(() => root.render(createElement(CharacterAvatar, { character: brokenGraphicChar })));
    expect(container.querySelector('canvas')).toBeNull();
    expect(container.querySelector('[data-character-avatar]')?.getAttribute('data-thumbnail-status')).toBe('missing');
    expect(container.querySelector('[data-thumbnail-fallback="missing"]')).not.toBeNull();

    // 5. Pure-Graphic Adaptive Parts whose Graphic preview fails asynchronously (e.g. canvas 2d unavailable after intersection) -> degrades to missing fallback
    let ioCallback: IntersectionObserverCallback | null = null;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    act(() => root.render(createElement(CharacterAvatar, { character: pureGraphicChar })));
    act(() => {
      ioCallback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(container.querySelector('canvas')).toBeNull();
    expect(container.querySelector('[data-character-avatar]')?.getAttribute('data-thumbnail-status')).toBe('missing');
    expect(container.querySelector('[data-thumbnail-fallback="missing"]')).not.toBeNull();
  });

  it('R05-A: restores a failed Graphic avatar in place and ignores retired preview replies', async () => {
    const base = buildReviewProject();
    // This bitmap is a Graphic dependency, not a baked sequence frame whose
    // separately pinned hash would prevent refreshing its metadata.
    const project = ProjectSchema.parse({
      ...base,
      animations: base.animations.filter(animation => animation.id !== IDS.animRaster),
      characters: base.characters.map(character => character.talkingAnimationId === IDS.animRaster
        ? { ...character, talkingAnimationId: undefined, talkingAnimationPlayback: undefined }
        : character),
    });
    const character = project.characters.find(candidate => candidate.id === IDS.adaptiveGraphicChar)!;
    const assetId = BASE_IDS.assetChar2; // the bound Graphic's same frame-1 bitmap
    const projectPath = 'F:/tmp/r05-avatar';
    editorProjectStore.open(projectPath, project);
    const missing: AssetCanvasImageReadResponse = {
      ok: false,
      error: { code: 'ASSET_CANVAS_IMAGE_SOURCE_MISSING', message: 'Missing image', assetId },
    };
    const ready: AssetCanvasImageReadResponse = {
      ok: true, status: 'ready', assetId, bytes: PNG_BYTES, byteLength: PNG_BYTES.length,
      mimeType: 'image/png', width: 16, height: 16,
    };
    const read = vi.mocked(window.pandaStage.assets.readCanvasImage);
    read.mockResolvedValue(missing);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(), drawImage, save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.stubGlobal('Image', class {
      naturalWidth = 16;
      naturalHeight = 16;
      onload: (() => void) | null = null;
      set src(value: string) {
        if (value) queueMicrotask(() => this.onload?.());
      }
    });
    let observe: IntersectionObserverCallback | undefined;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { observe = callback; }
      observe() {}
      disconnect() {}
    });
    const visible = async () => {
      await act(async () => observe?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver));
    };
    const avatar = () => container.querySelector('[data-character-avatar]');
    const status = () => avatar()?.getAttribute('data-thumbnail-status');
    await act(async () => root.render(createElement(CharacterAvatar, { character })));
    expect(container.querySelector('canvas')?.dataset.firstFrame).toBe('1');
    await visible();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ assetId, projectRoot: projectPath }));
    expect(status()).toBe('missing');

    const changeShot = () => {
      const current = editorProjectStore.getSnapshot()!.project;
      editorProjectStore.updateProject({
        ...current, shots: current.shots.map(shot => ({ ...shot, name: '无关改动' })),
      });
    };
    await act(async () => changeShot());
    expect(status()).toBe('missing');
    expect(container.querySelector('canvas')).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);

    // An existing focus-driven retry can recover a file restored with the same
    // identity. While it remains missing this makes one attempt, not a loop.
    await act(async () => window.dispatchEvent(new Event('focus')));
    await visible();
    expect(read).toHaveBeenCalledTimes(2);
    expect(status()).toBe('missing');

    // The normal metadata refresh path changes only this frame's dependency
    // version; no focus, navigation or character/source change is necessary.
    const current = editorProjectStore.getSnapshot()!;
    const asset = current.project.assets.find(entry => entry.id === assetId)!;
    const refreshedAsset = { ...asset, sha256: SHA_2 };
    read.mockResolvedValue(ready);
    await act(async () => editorProjectStore.applyAssetMetadata({
      ...current.project, assets: current.project.assets.map(entry => entry.id === assetId ? refreshedAsset : entry),
    }, refreshedAsset, current.revision, current.revision + 1));
    expect(status()).toBe('loading');
    expect(container.querySelector('canvas')?.dataset.firstFrame).toBe('1');
    await visible();
    expect(read).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ assetId, sha256: SHA_2 }));
    expect(status()).toBe('ready');
    expect(drawImage).toHaveBeenCalled();

    // Reopening the same Project/path creates a new project instance; unresolved
    // canvas work from it must not alter a later instance with the same source.
    const refreshedProject = editorProjectStore.getSnapshot()!.project;
    let completeOld: ((response: AssetCanvasImageReadResponse) => void) | undefined;
    read.mockImplementationOnce(() => new Promise(resolve => { completeOld = resolve; }));
    await act(async () => editorProjectStore.open(projectPath, refreshedProject));
    await visible();
    expect(read).toHaveBeenCalledTimes(4);
    expect(status()).toBe('loading');
    await act(async () => editorProjectStore.open(projectPath, refreshedProject));
    await visible();
    expect(read).toHaveBeenCalledTimes(5);
    expect(status()).toBe('ready');
    await act(async () => completeOld?.(missing));
    expect(status()).toBe('ready');
    expect(container.querySelector('canvas')?.dataset.firstFrame).toBe('1');
    expect(read).toHaveBeenCalledTimes(5);
  });
});
