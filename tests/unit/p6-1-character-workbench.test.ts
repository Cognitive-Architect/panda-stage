// @vitest-environment happy-dom
import { act, createElement, useState, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CharacterService,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type AnimationDefinition,
  type Project,
} from '../../src/domain';
import type { ThumbnailState } from '../../src/renderer/features/assets/AssetCard';
import { CharacterAssetClaimPanel } from '../../src/renderer/features/characters/CharacterAssetClaimPanel';
import { CharacterAssemblyWorkbench } from '../../src/renderer/features/characters/CharacterAssemblyWorkbench';
import { CharacterFloatHost } from '../../src/renderer/features/characters/characterFloatHost';
import { CharacterManager } from '../../src/renderer/features/characters/CharacterManager';
import { MouthPoseSetEditor } from '../../src/renderer/features/characters/MouthPoseSetEditor';
import { buildCharacterAssemblyPreviewVisual, buildAdaptivePartsAssemblyPreviewVisual } from '../../src/renderer/features/characters/characterAssemblyPreview';
import { characterAssemblySessionStore } from '../../src/renderer/stores/characterAssemblySessionStore';
import { characterStore } from '../../src/renderer/stores/characterStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS as BASE_IDS } from './domain/testProject';

const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);

const IDS = {
  project: '11111111-1111-4111-8111-111111111111',
  project2: '11111111-1111-4111-8111-111111111112',
  shot: BASE_IDS.shot,
  assetBody: BASE_IDS.assetBg,
  assetHead: BASE_IDS.assetChar2,
  assetFaceA: BASE_IDS.assetChar,
  assetFaceB: BASE_IDS.assetChar2,
  assetMouth: '44444444-4444-4444-8444-444444444445',
  animGeneral: '55555555-5555-4555-8555-555555555551',
  animDedicated: '55555555-5555-4555-8555-555555555552',
  singleChar: BASE_IDS.character,
  singleExpr1: BASE_IDS.expressionNormal,
  singleExpr2: BASE_IDS.expressionAngry,
  headedChar: '77777777-7777-4777-8777-777777777771',
  headedExpr1: '77777777-7777-4777-8777-777777777772',
  headedExpr2: '77777777-7777-4777-8777-777777777773',
  headlessChar: '77777777-7777-4777-8777-777777777781',
  adaptiveChar: '88888888-8888-4888-8888-888888888881',
  adaptivePartBody: '88888888-8888-4888-8888-888888888883',
  adaptivePartFace: '88888888-8888-4888-8888-888888888884',
  adaptiveExpr1: '88888888-8888-4888-8888-888888888885',
};

const service = new CharacterService();

function makeRasterAnimation(
  id: string,
  name: string,
  assets: readonly Project['assets'][number][],
  frameAssetIds: readonly string[],
): AnimationDefinition {
  const frameMs = 1000 / 24;
  const resolvedAssets = frameAssetIds.map((assetId) => {
    const found = assets.find((a) => a.id === assetId && a.kind === 'image');
    if (!found || found.kind !== 'image') throw new Error(`Missing image asset ${assetId}`);
    return found;
  });
  const canvasW = Math.max(...resolvedAssets.map((a) => a.width));
  const canvasH = Math.max(...resolvedAssets.map((a) => a.height));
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
      endFrameIndex: frameAssetIds.length - 1,
      sourceFps: 24,
      canvas: { width: canvasW, height: canvasH },
      anchor: { x: 0, y: 0 },
      documentCanvas: { width: 1920, height: 1080 },
    },
    durationMs: frameAssetIds.length * frameMs,
    frames: resolvedAssets.map((asset, ordinal) => ({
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

function buildRichProject(projectId = IDS.project): Project {
  const base = buildProject();
  const assets: Project['assets'] = [
    ...base.assets.map((asset, index) =>
      asset.kind === 'image' && !asset.sha256
        ? { ...asset, sha256: String(index + 3).repeat(64) }
        : asset,
    ),
    {
      id: IDS.assetMouth,
      kind: 'image',
      name: 'MouthOpen',
      relativePath: 'assets/mouth.png',
      mimeType: 'image/png',
      width: 400,
      height: 600,
      usage: 'character',
      keywords: [],
      sha256: SHA_2,
    },
  ];
  const withAssets: Project = ProjectSchema.parse({
    ...base,
    id: projectId,
    assets,
    animations: [
      makeRasterAnimation(IDS.animGeneral, '通用说话动画', assets, [IDS.assetFaceA, IDS.assetMouth, IDS.assetFaceB]),
      makeRasterAnimation(IDS.animDedicated, '生气专属说话', assets, [IDS.assetFaceB, IDS.assetMouth]),
    ],
    characters: base.characters.map((c) =>
      c.id === IDS.singleChar && c.mode === 'single-image'
        ? { ...c, name: '整图主角', mouthOpenAssetId: IDS.assetMouth }
        : c,
    ),
  });
  const withHeaded = service.createComposite(withAssets, {
    name: '带头组合主角',
    bodyAssetId: IDS.assetBody,
    head: {
      assetId: IDS.assetHead,
      placement: { offsetX: 0, offsetY: -40, scale: 1, rotationDeg: 0, flipX: false },
      pivot: { x: 0, y: -10 },
    },
    expressions: [
      { name: '普通', assetId: IDS.assetFaceA },
      { name: '生气', assetId: IDS.assetFaceB },
    ],
    mouthOpenAssetId: IDS.assetMouth,
    facePlacement: { offsetX: 0, offsetY: -40, scale: 1, rotationDeg: 0, flipX: false },
  });
  const createdHeaded = withHeaded.characters.find((c) => c.name === '带头组合主角')!;
  const withHeadless = service.createComposite(withHeaded, {
    name: '无头组合主角',
    bodyAssetId: IDS.assetBody,
    expressions: [
      { name: '普通', assetId: IDS.assetFaceA },
      { name: '生气', assetId: IDS.assetFaceB },
    ],
    facePlacement: { offsetX: 0, offsetY: -40, scale: 1, rotationDeg: 0, flipX: false },
  });
  const createdHeadless = withHeadless.characters.find((c) => c.name === '无头组合主角')!;
  const bodyImg = assets.find((a) => a.id === IDS.assetBody && a.kind === 'image')!;
  const faceImg = assets.find((a) => a.id === IDS.assetFaceA && a.kind === 'image')!;
  if (bodyImg.kind !== 'image' || faceImg.kind !== 'image') throw new Error('Expected image assets');
  const withAdaptive = service.createAdaptiveParts(withHeadless, {
    name: '散件主角',
    sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    parts: [
      {
        partId: IDS.adaptivePartBody,
        assetId: IDS.assetBody,
        displayName: '身体',
        drawOrder: 0,
        visible: true,
        source: { kind: 'manual', sourceId: 'manual-body' },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        imageMapping: { sourceWidth: bodyImg.width, sourceHeight: bodyImg.height, crop: { x: 0, y: 0, width: bodyImg.width, height: bodyImg.height }, exportScale: 1 },
      },
      {
        partId: IDS.adaptivePartFace,
        assetId: IDS.assetFaceA,
        displayName: '脸部',
        drawOrder: 1,
        visible: true,
        source: { kind: 'manual', sourceId: 'manual-face' },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: -40 },
        imageMapping: { sourceWidth: faceImg.width, sourceHeight: faceImg.height, crop: { x: 0, y: 0, width: faceImg.width, height: faceImg.height }, exportScale: 1 },
      },
    ],
  });
  const createdAdaptive = withAdaptive.characters.find((c) => c.name === '散件主角')!;

  // Stabilize IDs so tests can address each character deterministically
  const idMap = new Map<string, string>([
    [createdHeaded.id, IDS.headedChar],
    [createdHeadless.id, IDS.headlessChar],
    [createdAdaptive.id, IDS.adaptiveChar],
  ]);
  return ProjectSchema.parse({
    ...withAdaptive,
    characters: withAdaptive.characters.map((c) => {
      if (c.id === createdHeaded.id && c.mode === 'composite') {
        return {
          ...c,
          id: IDS.headedChar,
          defaultExpressionId: IDS.headedExpr1,
          expressions: [
            { ...c.expressions[0]!, id: IDS.headedExpr1 },
            { ...c.expressions[1]!, id: IDS.headedExpr2 },
          ],
        };
      }
      if (c.id === createdHeadless.id) {
        return { ...c, id: IDS.headlessChar };
      }
      if (c.id === createdAdaptive.id && c.mode === 'adaptive-parts') {
        return {
          ...c,
          id: IDS.adaptiveChar,
          faceBinding: {
            targetPartId: IDS.adaptivePartFace,
            anchorRect: { x: 0, y: 0, width: 120, height: 120 },
            placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false },
          },
          headMotionBinding: { partIds: [IDS.adaptivePartFace] },
          talkingHeadMotionIntensityPercent: 130,
          defaultExpressionId: IDS.adaptiveExpr1,
          expressions: [{ id: IDS.adaptiveExpr1, name: '普通', assetId: IDS.assetFaceA }],
          mouthOpenAssetId: IDS.assetMouth,
        };
      }
      return c;
    }),
    voiceProfiles: withAdaptive.voiceProfiles.map((vp) => ({
      ...vp,
      characterId: idMap.get(vp.characterId) ?? vp.characterId,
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
  window.pandaStage = {
    assets: {
      readThumbnail: vi.fn().mockResolvedValue({ ok: true, status: 'missing' }),
      readImageDataUrl: vi.fn().mockResolvedValue({ ok: true, status: 'missing' }),
    },
  } as unknown as typeof window.pandaStage;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.querySelectorAll('[data-p6-float-portal]').forEach((el) => el.remove());
  characterAssemblySessionStore.getActiveSessionHandle()?.cancel();
  editorProjectStore.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountFloatCharacterManager() {
  const portal = document.createElement('div');
  portal.setAttribute('data-p6-float-portal', '');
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

describe('P6.1 #1606 & #1607: batch bind, mouth poses, talking animations, and unified central preview', () => {
  it('explains batch bind scope, retires 认领 wording, and commits one History entry', () => {
    const project = buildRichProject();
    editorProjectStore.open('F:/tmp/p6-claim', project);
    const snapshot = editorProjectStore.getSnapshot()!;
    const character = snapshot.project.characters.find((c) => c.id === IDS.singleChar)!;
    const imageAssets = snapshot.project.assets.filter((a) => a.kind === 'image');

    act(() => {
      root.render(
        createElement(CharacterAssetClaimPanel, {
          character,
          snapshot,
          imageAssets,
          thumbnails: {},
          onThumbnailError: () => undefined,
        }),
      );
    });

    const openBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '批量绑定素材')!;
    expect(openBtn).toBeDefined();
    expect(container.textContent).not.toContain('认领');
    act(() => openBtn.click());
    expect(container.textContent).toContain('一次追加 3 个表情，并更新角色通用说话动画。');
    expect(container.textContent).not.toContain('认领');

    // Verify store history label retired 认领
    characterStore.claimCharacterAssets(
      IDS.singleChar,
      {
        expressions: [
          { name: '开心', source: { kind: 'image', assetId: IDS.assetBody } },
          { name: '惊讶', source: { kind: 'image', assetId: IDS.assetHead } },
          { name: '微笑', source: { kind: 'image', assetId: IDS.assetMouth } },
        ],
        talkingAnimationId: IDS.animGeneral,
        playback: { firstFrame: 0, lastFrame: 2, mode: 'loop' },
      },
      editorProjectStore.getSnapshot()!,
    );
    expect(editorProjectStore.history.getSnapshot().nextUndoLabel).toBe('批量绑定角色素材');
    expect(editorProjectStore.history.getSnapshot().nextUndoLabel).not.toContain('认领');
  });

  it('waits for each selected image before committing batch binding and leaves healthy alternatives usable', () => {
    editorProjectStore.open('F:/tmp/p6-claim-readiness', buildRichProject());
    const snapshot = editorProjectStore.getSnapshot()!;
    const character = snapshot.project.characters.find((c) => c.id === IDS.singleChar)!;
    const imageAssets = snapshot.project.assets.filter((a) => a.kind === 'image');
    // Happy DOM fires data-URL load synchronously (even for invalid image bytes).
    // Use opaque blob identities and control browser load/error at the DOM seam.
    const ready: ThumbnailState = { status: 'ready', dataUrl: 'blob:claim-fixture-v1' };
    const states: Record<string, ThumbnailState> = {
      [IDS.assetBody]: { status: 'loading' },
      [IDS.assetHead]: ready,
      [IDS.assetMouth]: { status: 'missing', reason: 'error' },
      [IDS.assetFaceA]: ready,
    };
    const onThumbnailError = (id: string) => {
      states[id] = { status: 'missing', reason: 'error', failureLayer: 'renderer-decode' };
      render();
    };
    const render = () => act(() => root.render(createElement(CharacterAssetClaimPanel, {
      snapshot, character, imageAssets, thumbnails: { ...states }, onThumbnailError,
    })));
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
    const pick = (index: number) => act(() => container.querySelector<HTMLButtonElement>(
      `[aria-label="选择表情 ${index} 素材"]`,
    )!.click());
    const card = (id: string) => document.querySelector<HTMLButtonElement>(
      `[data-testid="character-swap-candidate-image-${id}"]`,
    )!;
    const choose = () => document.querySelector<HTMLButtonElement>('[data-testid="character-swap-confirm"]')!;
    const load = (id: string) => act(() => card(id).querySelector('img')!.dispatchEvent(new Event('load')));
    const select = (id: string) => {
      act(() => card(id).click());
      expect(choose().disabled).toBe(false);
      act(() => choose().click());
    };

    render();
    act(() => button('批量绑定素材').click());
    for (const [index, name] of ['开心', '惊讶', '微笑'].entries()) {
      act(() => setInputValue(container.querySelector<HTMLInputElement>(`[aria-label="表情 ${index + 1} 名称"]`)!, name));
    }
    pick(1);
    expect(card(IDS.assetBody).disabled).toBe(true);
    expect(card(IDS.assetBody).textContent).toContain('加载');
    expect(card(IDS.assetMouth).disabled).toBe(true);
    expect(card(IDS.assetHead).disabled).toBe(true); // Main bytes are not successful browser decode.
    expect(choose().disabled).toBe(true);
    load(IDS.assetHead);
    load(IDS.assetFaceA);
    expect(card(IDS.assetHead).disabled).toBe(false);
    // Loading completes while the picker remains open.
    states[IDS.assetBody] = ready;
    render();
    expect(card(IDS.assetBody).disabled).toBe(true);
    load(IDS.assetBody);
    select(IDS.assetBody);
    pick(2);
    select(IDS.assetHead);
    pick(3);
    expect(card(IDS.assetMouth).disabled).toBe(true);
    states[IDS.assetMouth] = ready;
    render();
    expect(card(IDS.assetMouth).disabled).toBe(true);
    load(IDS.assetMouth);
    select(IDS.assetMouth);
    act(() => button('选择说话片段').click());
    act(() => setInputValue(container.querySelector('select')!, IDS.animGeneral));
    act(() => button('选用这段').click());
    expect(button('应用').disabled).toBe(false);

    // A selected image is reloaded: no stale ready result permits a write.
    states[IDS.assetBody] = { status: 'loading' };
    render();
    expect(button('应用').disabled).toBe(true);
    expect(container.textContent).toContain('请稍后确认');
    act(() => button('应用').click());
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    pick(1);
    expect(choose().disabled).toBe(true);
    expect(card(IDS.assetHead).disabled).toBe(false);
    states[IDS.assetBody] = ready;
    render();
    expect(button('应用').disabled).toBe(true);
    load(IDS.assetBody);
    act(() => document.querySelector<HTMLButtonElement>('[data-testid="character-swap-cancel"]')!.click());
    expect(button('应用').disabled).toBe(false);

    // No state yet and renderer decode failure also block already selected images.
    delete states[IDS.assetBody];
    render();
    expect(button('应用').disabled).toBe(true);
    states[IDS.assetBody] = ready;
    render();
    expect(button('应用').disabled).toBe(true);
    const obsoleteImage = container.querySelector('img[alt="开心"]')!;
    states[IDS.assetBody] = { status: 'ready', dataUrl: 'blob:claim-fixture-v2' };
    render();
    act(() => obsoleteImage.dispatchEvent(new Event('load')));
    expect(button('应用').disabled).toBe(true);
    act(() => obsoleteImage.dispatchEvent(new Event('error')));
    expect(states[IDS.assetBody]?.status).toBe('ready');
    act(() => container.querySelector('img[alt="开心"]')!.dispatchEvent(new Event('load')));
    expect(button('应用').disabled).toBe(false);
    act(() => obsoleteImage.dispatchEvent(new Event('error')));
    expect(button('应用').disabled).toBe(false);
    act(() => container.querySelector('img[alt="开心"]')!.dispatchEvent(new Event('error')));
    expect(button('应用').disabled).toBe(true);
    expect(container.textContent).toContain('请重新选择');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);

    pick(1);
    expect(card(IDS.assetBody).disabled).toBe(true);
    expect(card(IDS.assetHead).disabled).toBe(false);
    select(IDS.assetFaceA);
    expect(button('应用').disabled).toBe(false);
    act(() => button('应用').click());
    const next = editorProjectStore.getSnapshot()!;
    expect(next.project.characters.find((c) => c.id === IDS.singleChar)!.expressions).toHaveLength((character.expressions?.length ?? 0) + 3);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.characters).toEqual(snapshot.project.characters);
  });

  it('supports >5 custom mouth poses, 5 analyzer mappings, non-destructive mode switch, Enter/Esc rename, reference protection, and stale project guard', () => {
    const project = buildRichProject();
    editorProjectStore.open('F:/tmp/p6-mouth-a', project);
    const onPreviewPose = vi.fn();

    act(() => {
      root.render(
        createElement(MouthPoseSetEditor, {
          characterId: IDS.singleChar,
          defaultOpen: true,
          onPreviewPose,
        }),
      );
    });

    const findButton = (label: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;

    // Add 6 custom poses (not limited to 5)
    for (let i = 0; i < 6; i += 1) {
      act(() => findButton('添加姿态').click());
    }
    const charAfterAdd = editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)!;
    expect(charAfterAdd.mouthPoseSet?.poses).toHaveLength(6);

    // Map 5 analyzer categories to first 5 distinct poses
    const categoryLabels = ['静止映射', '张嘴映射', '咧嘴映射', '圆嘴映射', '闭嘴映射'];
    for (let i = 0; i < 5; i += 1) {
      const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${categoryLabels[i]}"]`)!;
      act(() => setInputValue(select, charAfterAdd.mouthPoseSet!.poses[i]!.id));
    }

    // 6th pose is unmapped -> removable; 1st pose is mapped -> protected
    const poseRows = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="口型姿态"] button')];
    expect(poseRows).toHaveLength(6);
    act(() => poseRows[0]!.click());
    expect(findButton('移除姿态').disabled).toBe(true);

    // Select 6th pose -> rename via Escape (reverts) then Enter (commits)
    act(() => poseRows[5]!.click());
    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="姿态名称"]')!;
    const revBeforeEsc = editorProjectStore.getSnapshot()!.revision;
    act(() => {
      setInputValue(nameInput, '临时草稿');
      nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(nameInput.value).toBe('姿态 6');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeEsc);

    act(() => {
      setInputValue(nameInput, '特殊嘟嘴');
      nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(
      editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)!.mouthPoseSet!.poses[5]!.name,
    ).toBe('特殊嘟嘴');

    // Switch driveMode to asset-loop and back -> preserves all 6 poses & mappings
    const modeSelect = [...container.querySelectorAll('select')].find((s) =>
      [...s.options].some((o) => o.value === 'asset-loop'),
    )!;
    act(() => setInputValue(modeSelect, 'asset-loop'));
    let liveChar = editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)!;
    expect(liveChar.mouthPoseSet?.driveMode).toBe('asset-loop');
    expect(liveChar.mouthPoseSet?.poses).toHaveLength(6);

    act(() => setInputValue(modeSelect, 'mouth-poses'));
    liveChar = editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)!;
    expect(liveChar.mouthPoseSet?.driveMode).toBe('mouth-poses');
    expect(liveChar.mouthPoseSet?.poses).toHaveLength(6);

    // Delete unmapped 6th pose while previewing -> clears preview
    act(() => {
      root.render(
        createElement(MouthPoseSetEditor, {
          characterId: IDS.singleChar,
          defaultOpen: true,
          previewPoseId: liveChar.mouthPoseSet!.poses[5]!.id,
          onPreviewPose,
        }),
      );
    });
    expect(findButton('移除姿态').disabled).toBe(false);
    onPreviewPose.mockClear();
    act(() => findButton('移除姿态').click());
    expect(onPreviewPose).toHaveBeenCalledWith(null);
    expect(
      editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)!.mouthPoseSet!.poses,
    ).toHaveLength(5);

    // Switching project resets preview & does not mutate new project
    const secondProject = buildRichProject(IDS.project2);
    onPreviewPose.mockClear();
    act(() => editorProjectStore.open('F:/tmp/p6-mouth-b', secondProject));
    expect(onPreviewPose).toHaveBeenCalledWith(null);
    expect(
      editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)!.mouthPoseSet,
    ).toBeUndefined();
  });

  it('binds/unbinds general and expression-specific talking animations and previews live on the central canvas without writing Project or History', () => {
    const project = buildRichProject();
    editorProjectStore.open('F:/tmp/p6-talking', project);
    shotStore.select(IDS.shot);
    const { portal, openCharacter } = mountFloatCharacterManager();

    // 1. Single-image: no head-nod control; mouth tab has talking animation controls & central preview
    openCharacter(IDS.singleChar);
    const nav = [...portal.querySelectorAll<HTMLButtonElement>('.character-float-left-nav button')];
    expect(nav.map((b) => b.textContent)).toEqual(['外观', '表情', '口型']);
    act(() => nav[2]!.click());

    expect(portal.querySelector('[data-testid="character-talking-head-settings"]')).toBeNull();
    const talkingSection = portal.querySelector('[data-testid="character-mouth-talking-section"]')!;
    expect(talkingSection).not.toBeNull();

    // Bind general talking animation
    const bindBtn = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '绑定说话动画')!;
    act(() => bindBtn.click());
    const generalSelect = talkingSection.querySelector<HTMLSelectElement>('select')!;
    act(() => setInputValue(generalSelect, IDS.animGeneral));
    const applyGeneral = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '应用')!;
    act(() => applyGeneral.click());
    expect(
      editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)?.talkingAnimationId,
    ).toBe(IDS.animGeneral);

    // Live talking preview toggles without modifying revision, history, or shots
    const beforePreview = editorProjectStore.getSnapshot()!;
    const historyBefore = editorProjectStore.history.getSnapshot().undoCount;
    const previewToggle = portal.querySelector<HTMLButtonElement>('[data-testid="character-talking-preview-toggle"]')!;
    expect(previewToggle.getAttribute('aria-pressed')).toBe('false');
    act(() => previewToggle.click());
    expect(previewToggle.getAttribute('aria-pressed')).toBe('true');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(beforePreview.revision);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyBefore);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(beforePreview.project.shots);

    // Switching tab stops live talking preview
    act(() => nav[0]!.click());
    act(() => nav[2]!.click());
    expect(portal.querySelector<HTMLButtonElement>('[data-testid="character-talking-preview-toggle"]')?.getAttribute('aria-pressed')).toBe('false');

    // Bind expression-specific talking animation, then restore general (恢复通用)
    const exprTalkingBtn = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '表情专属说话动画')!;
    act(() => exprTalkingBtn.click());
    const exprSelects = [...talkingSection.querySelectorAll<HTMLSelectElement>('select')];
    act(() => setInputValue(exprSelects[1]!, IDS.animDedicated));
    const applyExprTalking = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '应用')!;
    act(() => applyExprTalking.click());
    expect(
      editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)
        ?.expressionTalkingSources?.[IDS.singleExpr1]?.animationId,
    ).toBe(IDS.animDedicated);

    const restoreGeneralBtn = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '恢复通用')!;
    act(() => restoreGeneralBtn.click());
    expect(
      editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)
        ?.expressionTalkingSources,
    ).toBeUndefined();

    // Unbind general talking animation (解除绑定)
    const unbindGeneralBtn = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '解除绑定')!;
    act(() => unbindGeneralBtn.click());
    expect(
      editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)?.talkingAnimationId,
    ).toBeUndefined();
    expect(portal.querySelector('[data-testid="character-talking-preview-toggle"]')).toBeNull();

    // Non-default expression-specific talking animation previews even without a general talking animation,
    // and unbinding resets the picker draft cleanly so the select shows ""
    const exprSelectsAfterUnbind = [...talkingSection.querySelectorAll<HTMLSelectElement>('select')];
    act(() => setInputValue(exprSelectsAfterUnbind[0]!, IDS.singleExpr2));
    const freshAnimSelect = [...talkingSection.querySelectorAll<HTMLSelectElement>('select')][1]!;
    act(() => setInputValue(freshAnimSelect, IDS.animDedicated));
    const applySecondExpr = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '应用')!;
    act(() => applySecondExpr.click());
    expect(
      editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)
        ?.expressionTalkingSources?.[IDS.singleExpr2]?.animationId,
    ).toBe(IDS.animDedicated);
    expect(portal.querySelector('[data-testid="character-talking-preview-toggle"]')).not.toBeNull();

    const unbindDedicated = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '解除绑定')!;
    act(() => unbindDedicated.click());
    expect(
      editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.singleChar)
        ?.expressionTalkingSources,
    ).toBeUndefined();
    expect(talkingSection.querySelectorAll<HTMLSelectElement>('select')[1]!.value).toBe('');
  });

  it('drives headed composite nod preview in the central canvas only for headed composite characters and stops cleanly', async () => {
    const project = buildRichProject();
    editorProjectStore.open('F:/tmp/p6-nod', project);
    shotStore.select(IDS.shot);
    const { portal, openCharacter } = mountFloatCharacterManager();

    // Headless composite: NO head-nod controls
    openCharacter(IDS.headlessChar);
    await act(async () => vi.dynamicImportSettled());
    const headlessNav = [...portal.querySelectorAll<HTMLButtonElement>('.character-float-left-nav button')];
    act(() => headlessNav[2]!.click());
    expect(portal.querySelector('[data-testid="character-talking-head-settings"]')).toBeNull();

    // Back to list and open headed composite
    act(() => portal.querySelector<HTMLButtonElement>('[data-testid="character-detail-back"]')!.click());
    openCharacter(IDS.headedChar);
    await act(async () => vi.dynamicImportSettled());
    const headedNav = [...portal.querySelectorAll<HTMLButtonElement>('.character-float-left-nav button')];
    act(() => headedNav[2]!.click());

    // Nod controls appear in Mouth tab (unique edit location, NOT duplicated in right role properties)
    const nodSettings = portal.querySelector('[data-testid="character-talking-head-settings"]')!;
    expect(nodSettings).not.toBeNull();
    expect(portal.querySelectorAll('[data-testid="character-talking-head-settings"]')).toHaveLength(1);

    const revBefore = editorProjectStore.getSnapshot()!.revision;
    const previewBtn = portal.querySelector<HTMLButtonElement>('[data-testid="character-talking-head-preview-toggle"]')!;
    act(() => previewBtn.click());
    // Central canvas head group is running live nod preview, and NO mini preview box is rendered in float mode
    const centralHeadGroup = portal.querySelector('[data-testid="character-assembly-head-group"]')!;
    expect(centralHeadGroup.classList.contains('is-talking-head-motion-preview-running')).toBe(true);
    expect(portal.querySelector('[data-testid="character-talking-head-motion-preview"]')).toBeNull();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBefore);

    // Leaving Mouth tab stops central nod preview cleanly
    act(() => headedNav[0]!.click());
    expect(
      portal.querySelector('[data-testid="character-assembly-head-group"]')?.classList.contains('is-talking-head-motion-preview-running'),
    ).toBe(false);

    // Pending assembly edit disables nod slider to protect the unapplied draft
    const activeHandle = characterAssemblySessionStore.getActiveAssemblySessionHandle()!;
    const currentSnap = activeHandle.getSnapshot()!;
    act(() => {
      activeHandle.updateDraft({
        facePlacement: { ...currentSnap.draft.facePlacement, offsetX: currentSnap.draft.facePlacement.offsetX + 12 },
      });
    });
    act(() => headedNav[2]!.click());
    expect(
      portal.querySelector<HTMLInputElement>('[data-testid="character-talking-head-intensity"]')!.disabled,
    ).toBe(true);
  });

  it('exposes talking animation, central nod preview, restore-default, and close button in Adaptive Parts workbench', () => {
    const project = buildRichProject();
    editorProjectStore.open('F:/tmp/p6-adaptive', project);
    shotStore.select(IDS.shot);

    const begun = characterAssemblySessionStore.beginAdaptiveParts(IDS.adaptiveChar);
    if (!begun.ok) throw new Error(begun.error.message);
    characterAssemblySessionStore.setAssemblyContinuityOwner(IDS.adaptiveChar);

    function AdaptiveHarness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
      const session = useSyncExternalStore(
        characterAssemblySessionStore.subscribe,
        characterAssemblySessionStore.getSnapshot,
      );
      if (!snapshot || !session) return null;
      return createElement(CharacterAssemblyWorkbench, {
        projectSnapshot: snapshot,
        session,
      });
    }

    act(() => root.render(createElement(AdaptiveHarness)));

    // Header has unified close button
    expect(container.querySelector('[data-testid="adaptive-parts-close"]')).not.toBeNull();

    // Switch to Mouth tab -> talking animation section & head nod summary live here
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="adaptive-parts-tab-mouth"]')!.click());
    const talkingSection = container.querySelector('[data-testid="adaptive-mouth-talking-section"]')!;
    expect(talkingSection).not.toBeNull();
    expect(container.querySelector('[data-testid="adaptive-mouth-head-nod-summary"]')).not.toBeNull();

    // Bind general talking animation on Adaptive Parts and verify central preview toggle works
    const bindBtn = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '绑定说话动画')!;
    act(() => bindBtn.click());
    const animSelect = talkingSection.querySelector<HTMLSelectElement>('select')!;
    act(() => setInputValue(animSelect, IDS.animGeneral));
    const applyBtn = [...talkingSection.querySelectorAll('button')].find((b) => b.textContent === '应用')!;
    act(() => applyBtn.click());
    expect(
      editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.adaptiveChar)?.talkingAnimationId,
    ).toBe(IDS.animGeneral);

    const previewBtn = container.querySelector<HTMLButtonElement>('[data-testid="adaptive-talking-preview-toggle"]')!;
    const revBefore = editorProjectStore.getSnapshot()!.revision;
    act(() => previewBtn.click());
    expect(previewBtn.getAttribute('aria-pressed')).toBe('true');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBefore);

    // Open head nod settings via summary shortcut & restore default 100%
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="adaptive-mouth-head-settings-button"]')!.click());
    const restoreDefault = container.querySelector<HTMLButtonElement>('[data-testid="adaptive-talking-head-restore-default"]')!;
    expect(restoreDefault.disabled).toBe(false);
    act(() => restoreDefault.click());
    expect(
      (editorProjectStore.getSnapshot()!.project.characters.find((c) => c.id === IDS.adaptiveChar) as AdaptivePartsCharacter)
        .talkingHeadMotionIntensityPercent,
    ).toBe(100);

    // Verify talking preview visual builder evaluates talkingAnimationElapsedMs cleanly
    const liveSnap = editorProjectStore.getSnapshot()!;
    const activeAdaptive = characterAssemblySessionStore.getSnapshot()!;
    if (activeAdaptive.kind !== 'adaptive-parts') throw new Error('Expected active adaptive-parts session');
    const adaptiveVisual = buildAdaptivePartsAssemblyPreviewVisual(
      liveSnap.project,
      activeAdaptive,
      undefined,
      false,
      undefined,
      80,
    );
    expect(adaptiveVisual).not.toBeNull();

    // Verify composite talking preview visual builder evaluates talkingAnimationElapsedMs cleanly
    characterAssemblySessionStore.getActiveSessionHandle()?.cancel();
    characterStore.setTalkingAnimation(IDS.headedChar, IDS.animGeneral, { firstFrame: 0, lastFrame: 2, mode: 'loop' });
    const compSnap = editorProjectStore.getSnapshot()!;
    const compBegun = characterAssemblySessionStore.begin(IDS.headedChar);
    if (!compBegun.ok) throw new Error(compBegun.error.message);
    const compHandle = compBegun.session;
    const compVisual = buildCharacterAssemblyPreviewVisual(compSnap.project, compHandle.getSnapshot()!, {
      kind: 'talking',
      expressionId: IDS.headedExpr1,
      elapsedMs: 50,
    });
    expect(compVisual?.parts.find((p) => p.slot === 'face')?.assetId).toBe(IDS.assetMouth);
    compHandle.cancel();
  });
});
