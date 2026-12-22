// @vitest-environment happy-dom
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LayerService,
  frameTimeMs,
  duplicateCharacterActionForInstance,
  upsertCharacterActionEvent,
  applyCharacterActionEventSourceMapping,
  calibrateCharacterActionInstancePivot,
  ProjectSchema,
  resolveCharacterArmAssemblyParts,
  setGraphicFrameAtTime,
  type AdaptivePartsCharacter,
} from '../../src/domain';
import { CharacterArmToolProvider, useCharacterArmAssembly, useCharacterArmTool } from '../../src/renderer/features/canvas/CharacterArmTool';
import { GraphicFrameTargetProvider } from '../../src/renderer/features/properties/GraphicFrameAtTimeControl';
import { AnimationCurveDraftDispatch } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../helpers/boneTreeFixtures';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

function reactProps(node: Element): Record<string, (...args: unknown[]) => void> {
  const key = Object.getOwnPropertyNames(node).find((name) => name.startsWith('__reactProps$'))!;
  return (node as unknown as Record<string, Record<string, (...args: unknown[]) => void>>)[key]!;
}

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.setCharacterMotionAutoKey(false);
  vi.restoreAllMocks();
});

describe('issue #1591 R02/R03 and professional task routing', () => {
  it('R02: releases cross-character motion preview and arm-chain assembly on returning or suspending while preserving drafts', async () => {
    const fixture = buildLegPairFixture();
    const targetChar = fixture.project.characters.find(
      (candidate): candidate is AdaptivePartsCharacter => candidate.id === fixture.characterId && candidate.mode === 'adaptive-parts',
    )!;
    const sourceCharId = '99000000-0000-4000-8000-000000000001';
    const sourceActionId = '99000000-0000-4000-8000-000000000002';
    const sourceVoiceId = '99000000-0000-4000-8000-000000000003';
    const sourceVoice = {
      ...structuredClone(fixture.project.voiceProfiles[0]!),
      id: sourceVoiceId,
      characterId: sourceCharId,
    };
    const sourceChar: AdaptivePartsCharacter = {
      ...structuredClone(targetChar),
      id: sourceCharId,
      name: '源角色',
      defaultVoiceProfileId: sourceVoiceId,
      actions: [
        {
          id: sourceActionId,
          kind: 'layered',
          name: '举手',
          tracks: [
            {
              partId: fixture.partIds[0]!,
              property: 'transform.rotationDeg',
              keys: [
                { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                { timeMs: 500, value: 35, interpolationToNext: 'linear' },
              ],
            },
          ],
        },
      ],
    };
    const project = ProjectSchema.parse({
      ...fixture.project,
      voiceProfiles: [...fixture.project.voiceProfiles, sourceVoice],
      characters: [...fixture.project.characters, sourceChar],
    });

    editorProjectStore.open('D:/issue1591-r02', project);
    shotStore.select(fixture.shotId);
    timelineUiStore.seek(0, project.shots[0]!.durationMs);
    selectionStore.select(fixture.layerId);

    const onPreview = vi.fn();
    let observedAssembly: unknown = undefined;

    function ArmAssemblyBridge() {
      const tool = useCharacterArmTool({
        projectInstanceId: editorProjectStore.getProjectInstanceId(),
        shotId: fixture.shotId,
        layerId: fixture.layerId,
      });
      observedAssembly = useCharacterArmAssembly();
      useEffect(() => {
        if (!tool.readAssemblyParts) return;
        tool.readAssemblyParts.current = () => {
          const map: ReturnType<typeof resolveCharacterArmAssemblyParts> = new Map(
            fixture.partIds.slice(0, 3).map((partId, idx) => [
              partId,
              {
                partId,
                pivot: { x: idx * 20, y: 0 },
                stagePivot: { x: 100 + idx * 20, y: 100 },
                rotationDeg: 0,
                toStage: (point: { x: number; y: number }) => ({ x: point.x + 100, y: point.y + 100 }),
                toPart: (point: { x: number; y: number }) => ({ x: point.x - 100, y: point.y - 100 }),
              },
            ]),
          );
          return map;
        };
      }, [tool.readAssemblyParts]);
      return null;
    }

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = (editingSuspended = false) =>
      root.render(
        createElement(
          AnimationCurveDraftDispatch.Provider,
          { value: onPreview },
          createElement(
            CharacterArmToolProvider,
            null,
            createElement(ArmAssemblyBridge),
            createElement<RightInspectorProps>(RightInspector, {


              editingSuspended,
            }),
          ),
        ),
      );

    try {
      await act(async () => render(false));
      const tools = host.querySelector<HTMLElement>('[data-testid="character-professional-tools"]')!;
      expect(tools.getAttribute('data-active-task')).toBe('');

      // 1) Cross-character motion mapping: enter task -> select source -> preview -> return -> preview cleared, draft kept
      const openMapping = host.querySelector<HTMLButtonElement>('[data-testid="character-tool-open-motion-mapping"]')!;
      await act(async () => openMapping.click());
      expect(tools.getAttribute('data-active-task')).toBe('motion-mapping');
      const mappingHost = host.querySelector<HTMLElement>('[data-testid="character-motion-mapping"]')!;
      const sourceSelect = mappingHost.querySelector<HTMLSelectElement>('select')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sourceSelect, `${sourceCharId}:${sourceActionId}`);
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const previewBtn = [...mappingHost.querySelectorAll('button')].find((b) => b.textContent === '预览映射')!;
      await act(async () => previewBtn.click());
      expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ layerId: fixture.layerId }));

      // Return to character properties: preview MUST clear while draft selection survives
      const backBtn = host.querySelector<HTMLButtonElement>('button[aria-label="返回角色属性"]')!;
      await act(async () => backBtn.click());
      expect(tools.getAttribute('data-active-task')).toBe('');
      expect(onPreview).toHaveBeenLastCalledWith(null);

      // Re-enter mapping: source draft is preserved, preview does NOT auto-resurrect
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="character-tool-open-motion-mapping"]')!.click());
      expect(host.querySelector<HTMLSelectElement>('[data-testid="character-motion-mapping"] select')!.value)
        .toBe(`${sourceCharId}:${sourceActionId}`);
      expect(onPreview).toHaveBeenLastCalledWith(null);

      // Preview again, then suspend dock -> preview MUST clear
      const previewBtn2 = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="character-motion-mapping"] button')].find(
        (b) => b.textContent === '预览映射',
      )!;
      await act(async () => previewBtn2.click());
      expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ layerId: fixture.layerId }));
      await act(async () => render(true));
      expect(onPreview).toHaveBeenLastCalledWith(null);
      await act(async () => render(false));
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="返回角色属性"]')!.click());

      // 2) Arm chain assembly: enter arm-chain -> create chain -> start canvas assembly -> return -> assembly cleared
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="character-tool-open-arm-chain"]')!.click());
      const armHost = host.querySelector<HTMLElement>('[data-testid="character-arm-chain"]')!;
      const newChainBtn = [...armHost.querySelectorAll('button')].find((b) => b.textContent === '新建骨链')!;
      await act(async () => newChainBtn.click());
      const nameInput = armHost.querySelector<HTMLInputElement>('input')!;
      await act(async () => {
        reactProps(nameInput).onChange!({ target: { value: '测试左臂' } });
      });
      const createBtn = [...armHost.querySelectorAll('button')].find((b) => b.textContent === '创建骨链')!;
      await act(async () => createBtn.click());
      const startAsmBtn = [...armHost.querySelectorAll('button')].find((b) => b.textContent === '在画布装配')!;
      await act(async () => startAsmBtn.click());
      expect(observedAssembly).toBeDefined();

      // Returning from arm-chain task MUST clear active canvas assembly
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="返回角色属性"]')!.click());
      expect(observedAssembly).toBeUndefined();
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('R03: resets Graphic backward-sync draft when seeking to another playhead time and prevents cross-time writes', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect() {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(), drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    Object.defineProperty(window, 'pandaStage', {
      configurable: true,
      value: {
        assets: {
          readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })),
          readCanvasImage: vi.fn(async () => ({ ok: true, status: 'ready', bytes: new Uint8Array(1), mimeType: 'image/png' })),
        },
      },
    });

    const service = new LayerService();
    const placed = service.createFromAnimation(graphicFaceProject(true), IDS.shot, {
      animationId: FACE_GRAPHIC_ID,
      startTimeMs: 0,
      position: { x: 200, y: 100 },
    });
    // Create two distinct frame switch points: t=0 and t=1000ms
    const withKeyA = setGraphicFrameAtTime(placed.project, IDS.shot, placed.layer.id, FACE_GRAPHIC_ID, 7, 0);
    const withKeyB = setGraphicFrameAtTime(withKeyA, IDS.shot, placed.layer.id, FACE_GRAPHIC_ID, 9, 1000);

    editorProjectStore.open('D:/issue1591-r03', withKeyB);
    shotStore.select(IDS.shot);
    selectionStore.select(placed.layer.id);
    timelineUiStore.seek(0, 3000);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          createElement(GraphicFrameTargetProvider, {
            children: createElement<RightInspectorProps>(RightInspector, {  }),
          }),
        ),
      );
      const control = () => host.querySelector<HTMLElement>('[data-testid="graphic-frame-at-time"]')!;
      const openPicker = [...control().querySelectorAll('button')].find((b) => b.textContent === '帧选择器')!;
      await act(async () => openPicker.click());
      const syncDetails = control().querySelector<HTMLDetailsElement>('[data-testid="graphic-playback-sync"]')!;
      await act(async () => {
        syncDetails.open = true;
        syncDetails.dispatchEvent(new Event('toggle'));
      });

      // Edit sync draft at playhead A (0ms): change end time to 0.5s and playback mode to loop
      const endInput = () => syncDetails.querySelector<HTMLInputElement>('input[step="0.001"]')!;
      const modeSelect = () => syncDetails.querySelector<HTMLSelectElement>('select')!;
      const setSelect = (el: HTMLSelectElement, val: string) => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, val);
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      await act(async () => {
        reactProps(endInput()).onChange!({ target: { value: '0.5' } });
      });
      await act(async () => {
        setSelect(modeSelect(), 'loop');
      });
      expect(endInput().value).toBe('0.5');
      expect(modeSelect().value).toBe('loop');
      const revBeforeSeek = editorProjectStore.getSnapshot()!.revision;

      // Seek to playhead B (1000ms): stale draft from A MUST reset with status notice and NOT leak onto B
      await act(async () => {
        timelineUiStore.seek(1000, 3000);
      });
      expect(syncDetails.querySelector('[role="status"]')?.textContent).toContain('播放头已切换');
      expect(endInput().value).not.toBe('0.5');
      expect(modeSelect().value).toBe('once-hold');
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeSeek);

      // Edit draft at B and click Cancel -> clears draft with 0 project changes
      await act(async () => {
        setSelect(modeSelect(), 'loop');
      });
      const cancelBtn = [...syncDetails.querySelectorAll('button')].find((b) => b.textContent === '取消')!;
      await act(async () => cancelBtn.click());
      expect(modeSelect().value).toBe('once-hold');
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeSeek);

      // Valid commit at B -> 1 History entry & Undo restores
      await act(async () => {
        reactProps(endInput()).onChange!({ target: { value: '2' } });
      });
      await act(async () => {
        setSelect(modeSelect(), 'loop');
      });
      const commitBtn = [...syncDetails.querySelectorAll('button')].find((b) => b.textContent === '同步到结束时间')!;
      await act(async () => commitBtn.click());
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeSeek + 1);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      const eventsAfterCommit = editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents;
      expect(eventsAfterCommit.some((e) => e.type === 'graphic-playback' && e.startMs === 1000 && e.endMs === 2000)).toBe(true);

      await act(async () => {
        editorProjectStore.undo();
      });
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents.some((e) => e.type === 'graphic-playback')).toBe(false);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('F024 (#1591): Graphic instance collapses docked preview by default (opens in internal scope), supports direct NumericField editing and real UI root-motion keyframes', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect() {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(), drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    Object.defineProperty(window, 'pandaStage', {
      configurable: true,
      value: {
        assets: {
          readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })),
          readCanvasImage: vi.fn(async () => ({ ok: true, status: 'ready', bytes: new Uint8Array(1), mimeType: 'image/png' })),
        },
      },
    });

    const service = new LayerService();
    const placed = service.createFromAnimation(graphicFaceProject(true), IDS.shot, {
      animationId: FACE_GRAPHIC_ID,
      startTimeMs: 0,
      position: { x: 200, y: 100 },
    });
    editorProjectStore.open('D:/issue1591-f024-graphic', placed.project);
    shotStore.select(IDS.shot);
    selectionStore.select(placed.layer.id);
    timelineUiStore.seek(0, 3000);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const getGraphicLayer = () =>
      editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === placed.layer.id)!;

    try {
      await act(async () =>
        root.render(
          createElement(GraphicFrameTargetProvider, {
            children: createElement<RightInspectorProps>(RightInspector, {


              layerListDocked: true,
            }),
          }),
        ),
      );

      // 1) Docked Graphic instance shows compact identity + object menu, collapses BOTH preview AND structure tree by default,
      // and places common Transform/Frame properties BEFORE structure tree in DOM order (F024-B)
      expect(host.querySelector('[data-testid="right-inspector-object-menu-trigger"]')).not.toBeNull();
      const previewSection = () => host.querySelector<HTMLDetailsElement>('[data-testid="right-inspector-graphic-preview-section"]')!;
      const structureSection = () => host.querySelector<HTMLDetailsElement>('[data-testid="fla-structure-inspector"]')!;
      const graphicBody = () => host.querySelector<HTMLElement>('[data-testid="right-inspector-graphic-body"]')!;
      expect(previewSection()).not.toBeNull();
      expect(previewSection().open).toBe(false);
      expect(structureSection()).not.toBeNull();
      expect(structureSection().open).toBe(false);
      expect(graphicBody().getAttribute('data-graphic-editing-scope')).toBe('instance');
      const transformSection = host.querySelector<HTMLElement>('[data-testid="right-inspector-transform-section"]')!;
      expect(Boolean(transformSection.compareDocumentPosition(structureSection()) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

      // 2) Direct NumericField edit works in 1 History + Undo
      const xInput = () => host.querySelector<HTMLInputElement>('[data-testid="layer-transform-x"]')!;
      expect(xInput()).not.toBeNull();
      await act(async () => {
        xInput().focus();
        xInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      });
      expect(getGraphicLayer().x).toBe(201);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      await act(async () => editorProjectStore.undo());
      expect(getGraphicLayer().x).toBe(200);

      // 3) Real UI keyframe menu adds root-motion keys on Graphic instance at 0ms & 1000ms -> evaluated at 500ms -> deletes key + Undo
      const keySection = () => host.querySelector<HTMLElement>('[data-testid="inspector-image-keyframes"]')!;
      const trigger = () => host.querySelector<HTMLButtonElement>('[data-testid="inspector-image-keyframe-menu-trigger"]')!;
      expect(trigger()).not.toBeNull();
      await act(async () => {
        trigger().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, pointerType: 'mouse' }));
      });
      const add0 = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent?.trim() === '添加变换关键帧',
      );
      expect(add0).toBeDefined();
      await act(async () => add0!.click());
      expect(keySection().dataset.keyState).toBe('key');
      expect(keySection().textContent).not.toContain('当前有键');
      expect(trigger().title).toBe('当前有键');
      expect(host.querySelector<HTMLElement>('.image-property-animation-status')?.dataset.animationState).toBe('key');

      await act(async () => timelineUiStore.seek(1000, 3000));
      await act(async () => {
        trigger().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, pointerType: 'mouse' }));
      });
      const add1000 = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent?.trim() === '添加变换关键帧',
      );
      await act(async () => add1000!.click());

      await act(async () => timelineUiStore.seek(500, 3000));
      expect(keySection().dataset.keyState).toBe('evaluated');
      expect(host.querySelector<HTMLElement>('.image-property-animation-status')?.dataset.animationState).toBe('evaluated');

      // 4) Expanding structure tree on demand & clicking a child node enters internal scope:
      // both preview & structure auto-open, scope flips to 'internal', DOM instance stays mounted (no draft loss),
      // and Back returns cleanly without mutating Project
      const revBeforeScope = editorProjectStore.getSnapshot()!.revision;
      const structureElBeforeScope = structureSection();
      await act(async () => {
        structureSection().open = true;
        structureSection().dispatchEvent(new Event('toggle'));
      });
      expect(structureSection().open).toBe(true);
      const nodeRow = host.querySelector<HTMLElement>('[data-testid="fla-structure-inspector"] [role="treeitem"][aria-level="2"]')!;
      expect(nodeRow).not.toBeNull();
      await act(async () => nodeRow.click());
      expect(graphicBody().getAttribute('data-graphic-editing-scope')).toBe('internal');
      expect(structureSection()).toBe(structureElBeforeScope);
      expect(previewSection().open).toBe(true);
      expect(structureSection().open).toBe(true);
      expect(host.querySelector('[data-testid="graphic-structure-context"]')).not.toBeNull();

      const backToInstanceBtn = host.querySelector<HTMLButtonElement>('[data-testid="graphic-structure-context"] button')!;
      await act(async () => backToInstanceBtn.click());
      expect(graphicBody().getAttribute('data-graphic-editing-scope')).toBe('instance');
      expect(structureSection()).toBe(structureElBeforeScope);
      expect(host.querySelector('[data-testid="graphic-structure-context"]')).toBeNull();
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeScope);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('R11 (#1604): preserves pinned Graphic frame picker and backward-sync draft when switching to an ordinary image and back, committing only to pinned Graphic A', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect() {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(), drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    Object.defineProperty(window, 'pandaStage', {
      configurable: true,
      value: {
        assets: {
          readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })),
          readCanvasImage: vi.fn(async () => ({ ok: true, status: 'ready', bytes: new Uint8Array(1), mimeType: 'image/png' })),
        },
      },
    });

    const service = new LayerService();
    const placed = service.createFromAnimation(graphicFaceProject(true), IDS.shot, {
      animationId: FACE_GRAPHIC_ID,
      startTimeMs: 0,
      position: { x: 200, y: 100 },
    });
    const withKeys = setGraphicFrameAtTime(
      setGraphicFrameAtTime(placed.project, IDS.shot, placed.layer.id, FACE_GRAPHIC_ID, 7, 0),
      IDS.shot,
      placed.layer.id,
      FACE_GRAPHIC_ID,
      9,
      1000,
    );
    const ordinaryImageId = IDS.layerAsset;

    editorProjectStore.open('D:/issue1604-r11', withKeys);
    shotStore.select(IDS.shot);
    selectionStore.select(placed.layer.id);
    timelineUiStore.seek(0, 3000);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const setSelect = (el: HTMLSelectElement, val: string) => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, val);
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    try {
      await act(async () =>
        root.render(
          createElement(GraphicFrameTargetProvider, {
            children: createElement<RightInspectorProps>(RightInspector, {


              layerListDocked: true,
            }),
          }),
        ),
      );

      const control = () => host.querySelector<HTMLElement>('[data-testid="graphic-frame-at-time"]')!;
      const openPickerBtn = [...control().querySelectorAll('button')].find((b) => b.textContent === '帧选择器')!;
      await act(async () => openPickerBtn.click());

      // Pin Graphic A
      const pinBtn = control().querySelector<HTMLButtonElement>('[data-testid="graphic-frame-target-pin"]')!;
      expect(pinBtn).toBeDefined();
      await act(async () => pinBtn.click());

      // Expand backward-sync and edit draft (end=0.5s, mode=loop)
      const syncDetails = () => control().querySelector<HTMLDetailsElement>('[data-testid="graphic-playback-sync"]')!;
      await act(async () => {
        syncDetails().open = true;
        syncDetails().dispatchEvent(new Event('toggle'));
      });
      const endInput = () => syncDetails().querySelector<HTMLInputElement>('input[step="0.001"]')!;
      const modeSelect = () => syncDetails().querySelector<HTMLSelectElement>('select')!;
      await act(async () => {
        reactProps(endInput()).onChange!({ target: { value: '0.5' } });
      });
      await act(async () => setSelect(modeSelect(), 'loop'));
      expect(endInput().value).toBe('0.5');
      expect(modeSelect().value).toBe('loop');

      // Switch selection to Ordinary Image B (same shot, same time 0ms) -> pinned A picker & draft MUST stay open and intact!
      const controlElBeforeSwitch = control();
      const imageBefore = structuredClone(
        editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === ordinaryImageId)!,
      );
      await act(async () => selectionStore.select(ordinaryImageId));
      expect(control()).toBe(controlElBeforeSwitch);
      expect(syncDetails()).not.toBeNull();
      expect(syncDetails().open).toBe(true);
      expect(endInput().value).toBe('0.5');
      expect(modeSelect().value).toBe('loop');

      // Switch back to Graphic A -> draft STILL intact; commit writes ONLY to Graphic A and never touches Ordinary Image B
      await act(async () => selectionStore.select(placed.layer.id));
      expect(control()).toBe(controlElBeforeSwitch);
      expect(endInput().value).toBe('0.5');
      expect(modeSelect().value).toBe('loop');

      const revBeforeCommit = editorProjectStore.getSnapshot()!.revision;
      const commitBtn = [...syncDetails().querySelectorAll('button')].find((b) => b.textContent === '同步到结束时间')!;
      await act(async () => commitBtn.click());
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeCommit + 1);
      const events = editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents;
      expect(events.some((e) => e.type === 'graphic-playback' && e.layerId === placed.layer.id && e.endMs === 500)).toBe(true);
      const imageAfter = editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === ordinaryImageId)!;
      expect(imageAfter).toEqual(imageBefore);

      await act(async () => editorProjectStore.undo());
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents.some((e) => e.type === 'graphic-playback')).toBe(false);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('R05 (#1595): releases arm-chain canvas assembly when selecting a same-character Part or Bone unmounts professional tools and never auto-resurrects', async () => {
    const fixture = buildLegPairFixture();
    editorProjectStore.open('D:/issue1595-r05', fixture.project);
    shotStore.select(fixture.shotId);
    timelineUiStore.seek(0, fixture.project.shots[0]!.durationMs);
    selectionStore.select(fixture.layerId);

    let observedAssembly: unknown = undefined;
    let setAssemblyFn: ((next: unknown) => void) | undefined;

    function ArmBridge() {
      const tool = useCharacterArmTool({
        projectInstanceId: editorProjectStore.getProjectInstanceId(),
        shotId: fixture.shotId,
        layerId: fixture.layerId,
      });
      observedAssembly = useCharacterArmAssembly();
      setAssemblyFn = tool.setAssembly as ((next: unknown) => void) | undefined;
      useEffect(() => {
        if (!tool.readAssemblyParts) return;
        tool.readAssemblyParts.current = () =>
          new Map(
            fixture.partIds.slice(0, 3).map((partId, idx) => [
              partId,
              {
                partId,
                pivot: { x: idx * 20, y: 0 },
                stagePivot: { x: 100 + idx * 20, y: 100 },
                rotationDeg: 0,
                toStage: (point: { x: number; y: number }) => ({ x: point.x + 100, y: point.y + 100 }),
                toPart: (point: { x: number; y: number }) => ({ x: point.x - 100, y: point.y - 100 }),
              },
            ]),
          );
      }, [tool.readAssemblyParts]);
      return null;
    }

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    const startArmAssembly = async (name: string) => {
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="character-tool-open-arm-chain"]')!.click());
      const armHost = host.querySelector<HTMLElement>('[data-testid="character-arm-chain"]')!;
      const newChainBtn = [...armHost.querySelectorAll('button')].find((b) => b.textContent === '新建骨链');
      if (newChainBtn) {
        await act(async () => newChainBtn.click());
        const nameInput = armHost.querySelector<HTMLInputElement>('input')!;
        await act(async () => {
          reactProps(nameInput).onChange!({ target: { value: name } });
        });
        const createBtn = [...armHost.querySelectorAll('button')].find((b) => b.textContent === '创建骨链')!;
        await act(async () => createBtn.click());
      }
      const startAsmBtn = [...armHost.querySelectorAll('button')].find(
        (b) => b.textContent === '在画布装配' || b.textContent === '在画布校准',
      )!;
      await act(async () => startAsmBtn.click());
    };

    try {
      await act(async () =>
        root.render(
          createElement(
            CharacterArmToolProvider,
            null,
            createElement(ArmBridge),
            createElement<RightInspectorProps>(RightInspector, {


            }),
          ),
        ),
      );

      // 1) Start arm assembly -> select same-character Part -> tools unmount -> assembly MUST clear
      await startArmAssembly('测试右臂');
      expect(observedAssembly).toBeDefined();
      await act(async () => selectionStore.selectCharacterPart(fixture.partIds[2]!));
      expect(host.querySelector('[data-testid="character-professional-tools"]')).toBeNull();
      expect(observedAssembly).toBeUndefined();

      // Returning to character root MUST NOT auto-resurrect the old assembly overlay
      await act(async () => selectionStore.selectCharacterNode(null));
      expect(host.querySelector('[data-testid="character-professional-tools"]')).not.toBeNull();
      expect(observedAssembly).toBeUndefined();

      // 2) Start arm assembly again -> select same-character Bone -> tools unmount -> assembly MUST clear
      await startArmAssembly('测试左臂');
      expect(observedAssembly).toBeDefined();
      await act(async () => selectionStore.selectBone(LEG_PAIR_BONE_IDS.leftFoot));
      expect(host.querySelector('[data-testid="character-professional-tools"]')).toBeNull();
      expect(observedAssembly).toBeUndefined();
      await act(async () => selectionStore.selectBone(null));
      expect(observedAssembly).toBeUndefined();

      // 3) Identity guard: if a newer assembly replaces the old one before unmount, old unmount must NOT clear the newer one
      await startArmAssembly('测试新链');
      const firstAsm = observedAssembly;
      expect(firstAsm).toBeDefined();
      const newerAsm = { ...(firstAsm as Record<string, unknown>), nextPoint: 1 };
      await act(async () => {
        setAssemblyFn?.(newerAsm);
        selectionStore.selectBone(LEG_PAIR_BONE_IDS.leftFoot);
      });
      expect(observedAssembly).toBe(newerAsm);

      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('R06 (#1595): invalidates motion-mapping preview & apply confirmation across A->B->A seek while preserving rules for explicit re-preview and 1-History apply', async () => {
    const fixture = buildLegPairFixture();
    const targetChar = fixture.project.characters.find(
      (candidate): candidate is AdaptivePartsCharacter =>
        candidate.id === fixture.characterId && candidate.mode === 'adaptive-parts',
    )!;
    const sourceCharId = '99000000-0000-4000-8000-000000000011';
    const sourceActionId = '99000000-0000-4000-8000-000000000012';
    const sourceVoiceId = '99000000-0000-4000-8000-000000000013';
    const sourceVoice = {
      ...structuredClone(fixture.project.voiceProfiles[0]!),
      id: sourceVoiceId,
      characterId: sourceCharId,
    };
    const sourceChar: AdaptivePartsCharacter = {
      ...structuredClone(targetChar),
      id: sourceCharId,
      name: 'R06源角色',
      defaultVoiceProfileId: sourceVoiceId,
      actions: [
        {
          id: sourceActionId,
          kind: 'layered',
          name: '挥手动作',
          tracks: [
            {
              partId: fixture.partIds[0]!,
              property: 'transform.rotationDeg',
              keys: [
                { timeMs: 0, value: 0, interpolationToNext: 'linear' },
                { timeMs: 500, value: 40, interpolationToNext: 'linear' },
              ],
            },
          ],
        },
      ],
    };
    const sourceProject = ProjectSchema.parse({
      ...fixture.project,
      voiceProfiles: [...fixture.project.voiceProfiles, sourceVoice],
      characters: [...fixture.project.characters, sourceChar],
    });

    const sourcePlacement = new LayerService().createFromAdaptiveCharacter(sourceProject, fixture.shotId, sourceCharId, { x: 400, y: 400 });
    const sourceWithEvent = upsertCharacterActionEvent(sourcePlacement.project, fixture.shotId, sourcePlacement.layer.id,
      { actionId: sourceActionId, startMs: 1000, endMs: 1500 });
    const address = { shotId: fixture.shotId, layerId: sourcePlacement.layer.id,
      eventId: sourceWithEvent.shots[0]!.timelineEvents.at(-1)!.id };
    const privateCopy = duplicateCharacterActionForInstance(sourceWithEvent, address);
    const project = applyCharacterActionEventSourceMapping(
      calibrateCharacterActionInstancePivot(privateCopy.project, address, fixture.partIds[0]!, { x: 10, y: 5 }),
      address, { sourceStartMs: frameTimeMs(4), sourceEndMs: frameTimeMs(12) });
    editorProjectStore.open('D:/issue1595-r06', project);
    shotStore.select(fixture.shotId);
    timelineUiStore.seek(0, project.shots[0]!.durationMs);
    selectionStore.select(fixture.layerId);

    const onPreview = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    const mappingHost = () => host.querySelector<HTMLElement>('[data-testid="character-motion-mapping"]')!;
    const findMappingButton = (label: string) =>
      [...mappingHost().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label);

    try {
      await act(async () =>
        root.render(
          createElement(
            AnimationCurveDraftDispatch.Provider,
            { value: onPreview },
            createElement<RightInspectorProps>(RightInspector, {


            }),
          ),
        ),
      );

      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="character-tool-open-motion-mapping"]')!.click());
      const sourceSelect = mappingHost().querySelector<HTMLSelectElement>('select')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sourceSelect, `${sourceCharId}:${sourceActionId}`);
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });

      // Edit a mapping rule (mirror direction) so we also verify legitimate rule drafts survive seek
      const mirrorCheckbox = () => [...mappingHost().querySelectorAll('label')]
        .find(label => label.textContent === '镜像方向')!.querySelector<HTMLInputElement>('input')!;
      await act(async () => {
        mirrorCheckbox().click();
      });
      expect(mirrorCheckbox().checked).toBe(true);
      const rangeCheckbox = [...mappingHost().querySelectorAll('label')]
        .find(label => label.textContent === '仅借用指定帧段')!.querySelector<HTMLInputElement>('input')!;
      await act(async () => rangeCheckbox.click());
      const rangeStartInput = [...mappingHost().querySelectorAll('label')]
        .find(label => label.textContent === '起始源帧')!.querySelector<HTMLInputElement>('input')!;
      await act(async () => reactProps(rangeStartInput).onChange!({ target: { valueAsNumber: 4 } }));

      // Time A (0ms): preview mapping -> canvas preview active & apply button shown
      await act(async () => findMappingButton('预览映射')!.click());
      expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ layerId: fixture.layerId }));
      expect(findMappingButton('应用到当前实例')).toBeDefined();

      // Seek to Time B (500ms): preview cleared & apply confirmation removed
      await act(async () => timelineUiStore.seek(500, project.shots[0]!.durationMs));
      expect(onPreview).toHaveBeenLastCalledWith(null);
      expect(findMappingButton('应用到当前实例')).toBeUndefined();

      // Seek back to Time A (0ms, same revision): old confirmation MUST NOT resurrect; rules remain intact
      await act(async () => timelineUiStore.seek(0, project.shots[0]!.durationMs));
      expect(onPreview).toHaveBeenLastCalledWith(null);
      expect(findMappingButton('应用到当前实例')).toBeUndefined();
      expect(findMappingButton('预览映射')).toBeDefined();
      expect(mirrorCheckbox().checked).toBe(true);
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);

      // Re-preview explicitly at Time A and apply -> exactly 1 History entry & Undo restores
      await act(async () => findMappingButton('预览映射')!.click());
      expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ layerId: fixture.layerId }));
      const applyBtn = findMappingButton('应用到当前实例')!;
      expect(applyBtn).toBeDefined();
      await act(async () => applyBtn.click());
      expect(editorProjectStore.getSnapshot()!.revision).toBe(1);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents.at(-1)).toMatchObject({
        sourceStartMs: frameTimeMs(4), sourceEndMs: frameTimeMs(12), endMs: frameTimeMs(8),
      });
      expect(onPreview).toHaveBeenLastCalledWith(null);
      expect(findMappingButton('应用到当前实例')).toBeUndefined();

      await act(async () => {
        editorProjectStore.undo();
      });
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);

      // The separately edited occurrence is selectable by its exact source identity.
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sourceSelect,
          `${sourceCharId}:${privateCopy.actionId}:${address.shotId}:${address.eventId}`);
        sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(mappingHost().textContent).toContain('当前出场 F4–F12');
      await act(async () => findMappingButton('预览映射')!.click());
      expect(findMappingButton('应用到当前实例')!.disabled).toBe(true);
      expect(mappingHost().textContent).toContain('源动作的手调支点未自动迁移');
      const pivotCheckbox = [...mappingHost().querySelectorAll('label')]
        .find(label => label.textContent === '已核对上述目标支点')!.querySelector<HTMLInputElement>('input')!;
      await act(async () => pivotCheckbox.click());
      expect(findMappingButton('应用到当前实例')!.disabled).toBe(false);
      await act(async () => findMappingButton('取消预览')!.click());
      await act(async () => findMappingButton('预览映射')!.click());
      expect(findMappingButton('应用到当前实例')!.disabled).toBe(true);
      const recheck = [...mappingHost().querySelectorAll('label')]
        .find(label => label.textContent === '已核对上述目标支点')!.querySelector<HTMLInputElement>('input')!;
      await act(async () => recheck.click());
      await act(async () => findMappingButton('应用到当前实例')!.click());
      const after = editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents;
      expect(after.slice(0, -1)).toEqual(project.shots[0]!.timelineEvents);
      expect(after.at(-1)).toMatchObject({
        sourceStartMs: frameTimeMs(4), sourceEndMs: frameTimeMs(12), endMs: 500,
      });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
