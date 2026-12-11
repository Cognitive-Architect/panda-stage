// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addShotCameraOverride, CharacterBoneService, setShotCameraMode, type AdaptivePartsCharacter } from '../../src/domain';
import { ShotCameraControls } from '../../src/renderer/features/canvas/ShotCameraControls';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../helpers/boneTreeFixtures';
import { buildProject, IDS } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.setCharacterMotionAutoKey(false);
  vi.restoreAllMocks();
});

describe('issue #1590 docked character, part, bone, and background context isolation', () => {
  it('isolates docked character part and bone contexts, suspends edits during playback, and returns cleanly to character root', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const fixture = buildLegPairFixture();
    editorProjectStore.open('D:/issue1590-part-bone', fixture.project);
    shotStore.select(fixture.shotId);
    timelineUiStore.seek(0, fixture.project.shots[0]!.durationMs);
    selectionStore.select(fixture.layerId);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = (editingSuspended = false) =>
      root.render(
        createElement<RightInspectorProps>(RightInspector, {
          embedded: true,
          shellMode: 'landscape',
          layerListDocked: true,
          editingSuspended,
        }),
      );

    try {
      await act(async () => render(false));
      // Character root context shows root transform and professional tools
      expect(host.querySelector('[data-testid="right-inspector-drawer"]')?.getAttribute('data-compact-inspector')).toBe('character');
      expect(host.querySelector('[data-testid="layer-transform-panel"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="character-professional-tools"]')).not.toBeNull();

      // Selecting a Part isolates part identity + part transform and hides unrelated full-character tools
      await act(async () => selectionStore.selectCharacterPart(fixture.partIds[2]!));
      expect(host.querySelector('[data-testid="right-inspector-part-context"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="character-part-transform-panel"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="character-professional-tools"]')).toBeNull();
      expect(host.querySelector('[data-testid="layer-transform-panel"]')).toBeNull();

      // Suspended playback disables part transform inputs cleanly
      await act(async () => render(true));
      const partInputs = [...host.querySelectorAll<HTMLInputElement>('[data-testid="character-part-transform-panel"] input')];
      expect(partInputs.length).toBeGreaterThan(0);
      expect(partInputs.every((input) => input.disabled)).toBe(true);
      await act(async () => render(false));

      // Selecting a Bone shows bone identity + bone controls, and suspended disables bone controls
      await act(async () => selectionStore.selectBone(LEG_PAIR_BONE_IDS.leftFoot));
      expect(host.querySelector('[data-testid="right-inspector-bone-context"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="character-bone"]')).not.toBeNull();
      await act(async () => render(true));
      expect(host.querySelector<HTMLSelectElement>('[data-testid="character-bone"] select')!.disabled).toBe(true);
      await act(async () => render(false));

      // Back button returns cleanly to character root with full character tools restored
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="right-inspector-bone-context"] button')!.click());
      expect(selectionStore.getSelectedBoneId()).toBeNull();
      expect(host.querySelector('[data-testid="character-professional-tools"]')).not.toBeNull();
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('remembers per-context group expansion and scroll position for character, background, and ordinary image without writing Project', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const project = buildProject();
    editorProjectStore.open('D:/issue1590-memory', project);
    shotStore.select(IDS.shot);
    timelineUiStore.seek(0, 3000);
    selectionStore.selectBackground();

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          createElement<RightInspectorProps>(RightInspector, {
            embedded: true,
            shellMode: 'landscape',
            layerListDocked: true,
          }),
        ),
      );
      const drawer = () => host.querySelector<HTMLDivElement>('[data-testid="right-inspector-drawer"]')!;
      // A protected background starts with both low-frequency choices folded.
      expect(drawer().getAttribute('data-compact-inspector')).toBe('background');
      const bgTransform = host.querySelector<HTMLDetailsElement>('[data-testid="right-inspector-transform-section"]')!;
      const bgAppearance = host.querySelector<HTMLDetailsElement>('[data-testid="right-inspector-appearance-section"]')!;
      expect(bgAppearance.open).toBe(false);
      expect(bgTransform.open).toBe(false);

      // Expand background transform and scroll to 42
      await act(async () => {
        bgTransform.open = true;
        bgTransform.dispatchEvent(new Event('toggle'));
        drawer().scrollTop = 42;
        drawer().dispatchEvent(new Event('scroll'));
      });

      // Switch to ordinary image: transform open, no animation group, scroll 0.
      await act(async () => selectionStore.select(IDS.layerAsset));
      expect(drawer().getAttribute('data-compact-inspector')).toBe('image');
      expect(host.querySelector<HTMLDetailsElement>('[data-testid="right-inspector-transform-section"]')!.open).toBe(true);
      expect(host.querySelector('[data-testid="right-inspector-playback-section"]')).toBeNull();
      expect(drawer().scrollTop).toBe(0);
      await act(async () => {
        drawer().scrollTop = 18;
        drawer().dispatchEvent(new Event('scroll'));
      });

      // Switch back to background: background remembers its expanded transform group and scrollTop=42!
      await act(async () => selectionStore.selectBackground());
      expect(host.querySelector<HTMLDetailsElement>('[data-testid="right-inspector-transform-section"]')!.open).toBe(true);
      expect(drawer().scrollTop).toBe(42);
      // Zero Project mutations
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('F024: promotes S01/S02 NumericField, keyframe menu, and object menu to Character root, Bone settings/pose, and Camera override/pose controls', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const fixture = buildLegPairFixture();
    editorProjectStore.open('D:/issue1590-f024', fixture.project);
    shotStore.select(fixture.shotId);
    timelineUiStore.seek(500, fixture.project.shots[0]!.durationMs);
    selectionStore.select(fixture.layerId);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          createElement<RightInspectorProps>(RightInspector, {
            embedded: true,
            shellMode: 'landscape',
            layerListDocked: true,
          }),
        ),
      );

      // 1) Character root gets compact object menu, NumericField transform, and real non-zero keyframe menu
      expect(host.querySelector('[data-testid="right-inspector-object-menu-trigger"]')).not.toBeNull();
      const xInput = host.querySelector<HTMLInputElement>('[data-testid="layer-transform-x"]')!;
      expect(xInput).not.toBeNull();
      const keyTrigger = host.querySelector<HTMLButtonElement>('[data-testid="inspector-image-keyframe-menu-trigger"]')!;
      expect(keyTrigger).not.toBeNull();
      await act(async () => {
        keyTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, pointerType: 'mouse' }));
      });
      const addPosItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent?.trim() === '添加位置关键帧',
      );
      expect(addPosItem).toBeDefined();
      await act(async () => addPosItem!.click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      await act(async () => editorProjectStore.undo());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

      // 2) Bone context uses shared NumericField for settings/pose while preserving explicit Save confirmation
      await act(async () => selectionStore.selectBone(LEG_PAIR_BONE_IDS.leftFoot));
      const boneDetails = host.querySelector<HTMLDetailsElement>('[data-testid="character-bone"]')!;
      await act(async () => {
        boneDetails.open = true;
        boneDetails.dispatchEvent(new Event('toggle'));
        const definition = boneDetails.querySelector<HTMLDetailsElement>('[data-testid="character-bone-definition"]');
        if (definition) definition.open = true;
      });
      const restXInput = boneDetails.querySelector<HTMLInputElement>('input[aria-label="静止位置 X"]')!;
      expect(restXInput).not.toBeNull();
      expect(restXInput.closest('.ui-numeric-field')).not.toBeNull();
      const initialRestX = Number(restXInput.value);
      const revBeforeBoneDraft = editorProjectStore.getSnapshot()!.revision;
      await act(async () => {
        restXInput.focus();
        restXInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      });
      // Draft updated locally, formal Project untouched until explicit "保存骨骼设置"
      expect(Number(restXInput.value)).toBeCloseTo(initialRestX + 1, 3);
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeBoneDraft);

      const saveBoneBtn = [...boneDetails.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent?.trim() === '保存骨骼设置',
      )!;
      await act(async () => saveBoneBtn.click());
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeBoneDraft + 1);
      await act(async () => editorProjectStore.undo());
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeBoneDraft + 2);

      // 3) Camera override time fields & pose fields use NumericField and obey readOnly suspension
      const baseProject = buildProject();
      const hybrid = setShotCameraMode(baseProject, IDS.shot, 'hybrid');
      const withOverride = addShotCameraOverride(hybrid, IDS.shot, {
        id: '11111111-1111-4111-8111-111111111111',
        startMs: 500,
        endMs: 1500,
      });
      editorProjectStore.open('D:/issue1590-camera-f024', withOverride);
      shotStore.select(IDS.shot);
      shotStore.selectCameraOverride('11111111-1111-4111-8111-111111111111');
      const renderCamera = (readOnly: boolean) =>
        root.render(
          createElement(ShotCameraControls, {
            shot: editorProjectStore.getSnapshot()!.project.shots[0]!,
            timeMs: 500,
            embedded: true,
            readOnly,
          }),
        );
      await act(async () => renderCamera(false));
      const startMsInput = host.querySelector<HTMLInputElement>('input[aria-label="开始 ms"]')!;
      const endMsInput = host.querySelector<HTMLInputElement>('input[aria-label="结束 ms"]')!;
      expect(startMsInput).not.toBeNull();
      expect(startMsInput.closest('.ui-numeric-field')).not.toBeNull();
      expect(endMsInput).not.toBeNull();
      expect(endMsInput.closest('.ui-numeric-field')).not.toBeNull();
      await act(async () => {
        endMsInput.focus();
        endMsInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      });
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.camera?.overrides?.[0]?.endMs).toBe(1501);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      await act(async () => editorProjectStore.undo());
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.camera?.overrides?.[0]?.endMs).toBe(1500);

      await act(async () => renderCamera(true));
      expect(host.querySelector<HTMLInputElement>('input[aria-label="开始 ms"]')!.disabled).toBe(true);
      expect(host.querySelector<HTMLInputElement>('input[aria-label="结束 ms"]')!.disabled).toBe(true);
      expect(host.querySelector<HTMLInputElement>('input[aria-label="中心 X"]')!.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('R07 + R08 (#1604): preserves existing bone constraints on invalid non-empty input, allows explicit empty clear, and restores formal current-frame bone pose on Escape', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const fixture = buildLegPairFixture();
    const boneService = new CharacterBoneService();
    const configured = boneService.updateBone(fixture.project, fixture.characterId, LEG_PAIR_BONE_IDS.leftFoot, {
      length: 80,
      minDeg: -45,
      maxDeg: 45,
    });
    editorProjectStore.open('D:/issue1604-r07-r08', configured);
    shotStore.select(fixture.shotId);
    timelineUiStore.seek(0, configured.shots[0]!.durationMs);
    selectionStore.select(fixture.layerId);
    selectionStore.selectBone(LEG_PAIR_BONE_IDS.leftFoot);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const setInput = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const getLeftFootBone = () => {
      const char = editorProjectStore.getSnapshot()!.project.characters.find(
        (c): c is AdaptivePartsCharacter => c.id === fixture.characterId && c.mode === 'adaptive-parts',
      )!;
      return char.bones!.find((b) => b.id === LEG_PAIR_BONE_IDS.leftFoot)!;
    };

    try {
      await act(async () =>
        root.render(
          createElement<RightInspectorProps>(RightInspector, {
            embedded: true,
            shellMode: 'landscape',
            layerListDocked: true,
          }),
        ),
      );
      const boneDetails = host.querySelector<HTMLDetailsElement>('[data-testid="character-bone"]')!;
      await act(async () => {
        boneDetails.open = true;
        boneDetails.dispatchEvent(new Event('toggle'));
        const definition = boneDetails.querySelector<HTMLDetailsElement>('[data-testid="character-bone-definition"]');
        if (definition) definition.open = true;
      });
      const minDegInput = () => boneDetails.querySelector<HTMLInputElement>('input[aria-label="最小角 °"]')!;
      const maxDegInput = () => boneDetails.querySelector<HTMLInputElement>('input[aria-label="最大角 °"]')!;
      const lengthInput = () => boneDetails.querySelector<HTMLInputElement>('input[aria-label="骨骼长度"]')!;
      const saveBtn = () => [...boneDetails.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '保存骨骼设置')!;

      expect(minDegInput().value).toBe('-45');
      expect(maxDegInput().value).toBe('45');
      expect(lengthInput().value).toBe('80');

      // R07-1: Non-empty invalid text on optional minDeg MUST NOT clear -45 or create History
      const rev0 = editorProjectStore.getSnapshot()!.revision;
      await act(async () => setInput(minDegInput(), 'abc'));
      await act(async () => saveBtn().click());
      expect(getLeftFootBone().minDeg).toBe(-45);
      expect(getLeftFootBone().maxDeg).toBe(45);
      expect(getLeftFootBone().length).toBe(80);
      expect(editorProjectStore.getSnapshot()!.revision).toBe(rev0);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(boneDetails.querySelector('[role="alert"]')?.textContent).toContain('最小角');

      // R07-2: Non-empty invalid text on length ("Infinity") MUST NOT clear 80 or create History
      await act(async () => {
        setInput(minDegInput(), '-45');
        setInput(lengthInput(), 'Infinity');
      });
      await act(async () => saveBtn().click());
      expect(getLeftFootBone().length).toBe(80);
      expect(editorProjectStore.getSnapshot()!.revision).toBe(rev0);
      expect(boneDetails.querySelector('[role="alert"]')?.textContent).toContain('骨骼长度');

      // R07-3: Domain rejection (minDeg > maxDeg) still blocks save with alert and 0 History
      await act(async () => {
        setInput(lengthInput(), '80');
        setInput(minDegInput(), '60');
        setInput(maxDegInput(), '30');
      });
      await act(async () => saveBtn().click());
      expect(getLeftFootBone().minDeg).toBe(-45);
      expect(editorProjectStore.getSnapshot()!.revision).toBe(rev0);
      expect(boneDetails.querySelector('[role="alert"]')?.textContent).toBeTruthy();

      // R07-4: Intentional empty string clears minDeg cleanly in 1 History + Undo restores -45
      await act(async () => {
        setInput(minDegInput(), '');
        setInput(maxDegInput(), '45');
      });
      await act(async () => saveBtn().click());
      expect(getLeftFootBone().minDeg).toBeUndefined();
      expect(getLeftFootBone().maxDeg).toBe(45);
      expect(getLeftFootBone().length).toBe(80);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      await act(async () => editorProjectStore.undo());
      expect(getLeftFootBone().minDeg).toBe(-45);

      // R08: Current-frame bone pose Escape restores formal pose without mutating Project or discarding other valid pose drafts
      const revBeforePose = editorProjectStore.getSnapshot()!.revision;
      const undoBeforePose = editorProjectStore.history.getSnapshot().undoCount;
      const poseX = () => boneDetails.querySelector<HTMLInputElement>('input[aria-label="位移 X"]')!;
      const poseY = () => boneDetails.querySelector<HTMLInputElement>('input[aria-label="位移 Y"]')!;
      expect(poseX().value).toBe('0');
      expect(poseY().value).toBe('0');

      await act(async () => {
        setInput(poseX(), '25');
        setInput(poseY(), '88');
      });
      expect(poseX().value).toBe('25');
      expect(poseY().value).toBe('88');

      await act(async () => {
        poseY().focus();
        poseY().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      // Y restored to formal 0, X keeps valid draft 25, 0 Project mutations
      expect(poseY().value).toBe('0');
      expect(poseX().value).toBe('25');
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforePose);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBeforePose);

      // Explicit "记录姿态" commits X=25 in 1 History, Undo restores 0
      const recordBtn = [...boneDetails.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '记录姿态')!;
      await act(async () => recordBtn.click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBeforePose + 1);
      await act(async () => editorProjectStore.undo());
      expect(poseX().value).toBe('0');

      // F024-A: Character Part direct NumericField editing (Tab/blur commit once, Enter+blur no duplicate, Escape cancels, no Apply button)
      await act(async () => selectionStore.selectCharacterPart(fixture.partIds[2]!));
      const partPanel = () => host.querySelector<HTMLElement>('[data-testid="character-part-transform-panel"]')!;
      expect(partPanel()).not.toBeNull();
      expect(partPanel().querySelector<HTMLInputElement>('input[aria-label="位置 X"]')!.disabled).toBe(true);
      // Instance-off-key edits require the explicit Stage instance scope, not a shared definition write.
      await act(async () => {
        selectionStore.enterCharacterInstanceEdit(fixture.layerId);
        selectionStore.selectCharacterInstanceItem('part', fixture.partIds[2]!);
      });
      expect([...partPanel().querySelectorAll('button')].some((b) => b.textContent?.includes('应用变换'))).toBe(false);

      const partX = () => partPanel().querySelector<HTMLInputElement>('input[aria-label="位置 X"]')!;
      const partY = () => partPanel().querySelector<HTMLInputElement>('input[aria-label="位置 Y"]')!;
      const undoBeforePart = editorProjectStore.history.getSnapshot().undoCount;

      // Tab / focus move from X to Y commits X immediately (without leaving the whole form!)
      await act(async () => {
        partX().focus();
        setInput(partX(), '18');
      });
      await act(async () => {
        partY().focus();
      });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBeforePart + 1);
      expect(partX().value).toBe('18');

      // Enter then blur on Y commits once (no duplicate History)
      await act(async () => {
        partY().focus();
        setInput(partY(), '32');
      });
      await act(async () => {
        partY().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      await act(async () => partY().blur());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBeforePart + 2);
      expect(partY().value).toBe('32');

      // Escape cancels typed draft with 0 History and restores committed value
      await act(async () => {
        partX().focus();
        setInput(partX(), '999');
      });
      await act(async () => {
        partX().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(partX().value).toBe('18');
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBeforePart + 2);

      // Undo restores previous X/Y cleanly
      await act(async () => editorProjectStore.undo());
      expect(partY().value).toBe('0');
      await act(async () => editorProjectStore.undo());
      expect(partX().value).toBe('0');

      // R09 (#1604): Net-zero reset when Part is ALREADY at default pose (X=0) MUST clear uncommitted text draft (80)
      // so subsequent blur/focus switch never commits 80, with 0 revision/History mutations
      const revBeforeNetZeroReset = editorProjectStore.getSnapshot()!.revision;
      const undoBeforeNetZeroReset = editorProjectStore.history.getSnapshot().undoCount;
      await act(async () => {
        partX().focus();
        setInput(partX(), '80');
      });
      expect(partX().value).toBe('80');
      const resetPartBtn = [...partPanel().querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent?.includes('重置变换'),
      )!;
      await act(async () => {
        resetPartBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
        resetPartBtn.click();
      });
      expect(partX().value).toBe('0');
      await act(async () => partY().focus());
      expect(partX().value).toBe('0');
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeNetZeroReset);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBeforeNetZeroReset);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('R10 (#1604): bone explicit-confirmation NumericFields continue scrubbing from current valid draft while keeping full-precision formal start and Escape restore', async () => {
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    });
    const fixture = buildLegPairFixture();
    const boneService = new CharacterBoneService();
    const configured = boneService.updateBone(fixture.project, fixture.characterId, LEG_PAIR_BONE_IDS.leftFoot, {
      restLocal: { x: 10.125, y: 20, rotationDeg: 0 },
      length: 80,
      minDeg: -45,
      maxDeg: 45,
    });
    editorProjectStore.open('D:/issue1604-r10', configured);
    shotStore.select(fixture.shotId);
    timelineUiStore.seek(0, configured.shots[0]!.durationMs);
    selectionStore.select(fixture.layerId);
    selectionStore.selectBone(LEG_PAIR_BONE_IDS.leftFoot);

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const setInput = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const scrubBy = async (label: string, dxPx: number, cancel = false) => {
      const btn = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}拖动调值"]`)!;
      expect(btn).not.toBeNull();
      btn.setPointerCapture = vi.fn();
      btn.hasPointerCapture = vi.fn(() => true);
      btn.releasePointerCapture = vi.fn();
      btn.getClientRects = () => [new DOMRect(0, 0, 20, 20)] as unknown as DOMRectList;
      await act(async () => {
        btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 1, clientX: 100 }));
      });
      await act(async () => {
        btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 1, clientX: 100 + dxPx }));
      });
      if (cancel) {
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
      } else {
        await act(async () => {
          btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 1, clientX: 100 + dxPx }));
        });
      }
    };

    try {
      await act(async () =>
        root.render(
          createElement<RightInspectorProps>(RightInspector, {
            embedded: true,
            shellMode: 'landscape',
            layerListDocked: true,
          }),
        ),
      );
      const boneDetails = host.querySelector<HTMLDetailsElement>('[data-testid="character-bone"]')!;
      await act(async () => {
        boneDetails.open = true;
        boneDetails.dispatchEvent(new Event('toggle'));
        const definition = boneDetails.querySelector<HTMLDetailsElement>('[data-testid="character-bone-definition"]');
        if (definition) definition.open = true;
      });
      const poseX = () => boneDetails.querySelector<HTMLInputElement>('input[aria-label="位移 X"]')!;
      const restX = () => boneDetails.querySelector<HTMLInputElement>('input[aria-label="静止位置 X"]')!;
      const rev0 = editorProjectStore.getSnapshot()!.revision;

      // 1) Pose X: formal 0 -> draft 25 -> drag +5 (dx=10px since step=1, dx*step/2=5) -> 30!
      await act(async () => setInput(poseX(), '25'));
      expect(poseX().value).toBe('25');
      await scrubBy('位移 X', 10);
      expect(poseX().value).toBe('30');

      // 2) Second consecutive drag +4 (dx=8px) -> 34!
      await scrubBy('位移 X', 8);
      expect(poseX().value).toBe('34');

      // 3) Cancel drag with Escape -> keeps valid draft 34, 0 Project mutations
      await scrubBy('位移 X', 20, true);
      expect(poseX().value).toBe('34');
      expect(editorProjectStore.getSnapshot()!.revision).toBe(rev0);

      // 4) Text Escape still restores formal 0 (independent committedValue preserved)
      await act(async () => {
        poseX().focus();
        poseX().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(poseX().value).toBe('0');

      // 5) Bone setting Rest X: starts from full precision 10.125 -> drag +2 (dx=4px) -> 12.125 -> drag +3 (dx=6px) -> 15.125
      await scrubBy('静止位置 X', 4);
      expect(restX().value).toBe('12.125');
      await scrubBy('静止位置 X', 6);
      expect(restX().value).toBe('15.125');
      expect(editorProjectStore.getSnapshot()!.revision).toBe(rev0);

      // Explicit Save commits once + Undo restores 10.125
      const saveBtn = [...boneDetails.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '保存骨骼设置')!;
      await act(async () => saveBtn.click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      await act(async () => editorProjectStore.undo());
      expect(restX().value).toBe('10.125');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
