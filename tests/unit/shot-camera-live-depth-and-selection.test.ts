// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { describe, expect, it } from 'vitest';
import demo from '../../demo-project/project-v1.example.json';
import { addShotCameraOverride, AUTO_FRAMING_PRESETS, evaluateShotAtTime, LayerService, migrateProject, prepareShotCamera, ProjectSchema, setShotCameraAutoFraming, setShotCameraKey, setShotCameraMode, ShotService, type Layer } from '../../src/domain';
import { ShotAutoFramingControls } from '../../src/renderer/features/canvas/ShotAutoFramingControls';
import { ShotCameraControls } from '../../src/renderer/features/canvas/ShotCameraControls';
import { LayerDepthControl } from '../../src/renderer/features/properties/LayerDepthControl';
import { ShotCameraLane } from '../../src/renderer/features/timeline/ShotCameraLane';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { depthPreviewStore, DepthPreviewStore } from '../../src/renderer/stores/depthPreviewStore';
import { EditorProjectStore, editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerSelectionStore, selectionStore } from '../../src/renderer/stores/selectionStore';
import { ShotStore, shotStore } from '../../src/renderer/stores/shotStore';
import { OVR_A, OVR_B, mountElement, registerRegressionCleanup } from './canvas-temporal-preview-fixtures';

registerRegressionCleanup();

describe("Live camera depth, override selection and framing controls", () => {
  describe('P2-02 (#1397/#1402): depth preview synchronized with Hybrid auto-camera & dynamic inherit input', () => {
    it('computes identical Hybrid auto-follow camera during DepthPreviewStore drag as after commit, while leaving manual overrides and HUD untouched', () => {
      const base = migrateProject(structuredClone(demo));
      const shot0 = base.shots[0]!;
      const charLayer = shot0.layers.find((l) => l.source.kind === 'character')!;
      const character = base.characters.find(
        (c) => charLayer.source.kind === 'character' && c.id === charLayer.source.characterId,
      )!;
      const asset = base.assets.find((a) => a.kind === 'image')!;
      const carrierId = randomUUID();
      const hudId = randomUUID();
      const carrierLayer: Layer = {
        id: carrierId,
        name: '父级载具',
        source: { kind: 'control' },
        anchor: 'center',
        x: 600,
        y: 540,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        visible: true,
        zIndex: 1,
        locked: false,
        flipX: false,
        depth: 0,
      };
      const hudLayer: Layer = {
        id: hudId,
        name: 'HUD',
        source: { kind: 'asset', assetId: asset.id },
        anchor: 'center',
        x: 960,
        y: 100,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        visible: true,
        zIndex: 20,
        locked: false,
        flipX: false,
        cameraSpace: 'screen',
      };

      let project = ProjectSchema.parse({
        ...base,
        shots: [
          {
            ...shot0,
            durationMs: 3_000,
            layers: [...shot0.layers, carrierLayer, hudLayer],
            dialogues: [
              {
                id: randomUUID(),
                characterId: character.id,
                voiceProfileId: character.defaultVoiceProfileId,
                text: '自动跟拍台词',
                startMs: 0,
                endMs: 2_500,
                subtitleStyleId: shot0.defaultSubtitleStyleId,
              },
            ],
          },
        ],
      });
      project = new LayerService().setParent(project, shot0.id, charLayer.id, carrierId, 0);
      project = setShotCameraMode(project, shot0.id, 'hybrid');
      project = setShotCameraAutoFraming(project, shot0.id, {
        zoom: 1.8,
        ...AUTO_FRAMING_PRESETS['left-third'],
      });
      project = setShotCameraKey(project, shot0.id, 1_500, {
        centerX: 1_100,
        centerY: 500,
        zoom: 1.25,
        rotationDeg: 8,
      });
      project = addShotCameraOverride(project, shot0.id, {
        id: OVR_A,
        startMs: 1_500,
        endMs: 2_500,
        blendInMs: 0,
        blendOutMs: 0,
      });

      const editor = new EditorProjectStore();
      editor.open('D:/p202-hybrid-depth.pandastage', project);
      const localShotStore = new ShotStore(editor, new ShotService());
      localShotStore.select(shot0.id);
      const localSelectionStore = new LayerSelectionStore(editor, localShotStore);
      localSelectionStore.select(carrierId);
      const previewStore = new DepthPreviewStore({
        editorStore: editor,
        shotSelection: localShotStore,
        layerSelection: localSelectionStore,
        timeline: { getSnapshot: () => ({ currentTimeMs: 500 }), subscribe: () => () => {} },
      });

      const beforeAutoCam = prepareShotCamera(project, project.shots[0]!, 'speaker-focus')(500)!;
      const beforeManualCam = prepareShotCamera(project, project.shots[0]!, 'speaker-focus')(1_800)!;

      // Drag parent carrier depth to 500 in preview without writing History
      const handle = previewStore.begin(carrierId, 0)!;
      expect(handle.setDepth(500)).toBe(true);
      expect(editor.history.getSnapshot().undoCount).toBe(0);

      const previewProject = previewStore.getSnapshot()!.previewProject;
      const previewShot = previewProject.shots[0]!;
      const previewAutoCam = prepareShotCamera(previewProject, previewShot, 'speaker-focus')(500)!;
      const previewManualCam = prepareShotCamera(previewProject, previewShot, 'speaker-focus')(1_800)!;
      const previewHud = evaluateShotAtTime(previewShot, 500, previewProject).layers.find((l) => l.id === hudId)!;

      // Auto-follow camera updates immediately with parent depth change, manual & HUD stay unchanged
      expect(previewAutoCam.centerX).not.toBeCloseTo(beforeAutoCam.centerX, 2);
      expect(previewManualCam).toEqual(beforeManualCam);
      expect(previewHud.effectiveCameraSpace).toBe('screen');

      // Commit on release (1 Undo) -> post-commit auto-follow camera matches live drag frame identically
      handle.finish((final) => {
        editor.updateProject(final.previewProject, '设置图层深度');
      });
      expect(editor.history.getSnapshot().undoCount).toBe(1);
      const committed = editor.getSnapshot()!.project;
      const committedAutoCam = prepareShotCamera(committed, committed.shots[0]!, 'speaker-focus')(500)!;
      expect(committedAutoCam).toEqual(previewAutoCam);

      previewStore.dispose();
      localSelectionStore.dispose();
      localShotStore.dispose();
    });

    it('keeps dynamic-inherit numeric input blank with inherited effective depth placeholder instead of leaking static base layer.depth', () => {
      const base = migrateProject(structuredClone(demo));
      const asset = base.assets.find((a) => a.kind === 'image')!;
      const parentId = randomUUID();
      const childId = randomUUID();
      const parentLayer: Layer = {
        id: parentId,
        name: '远景父层',
        source: { kind: 'asset', assetId: asset.id },
        anchor: 'center',
        x: 640,
        y: 420,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        visible: true,
        zIndex: 1,
        locked: false,
        flipX: false,
        depth: 120,
      };
      const childLayer: Layer = {
        ...parentLayer,
        id: childId,
        name: '动态交接子层',
        zIndex: 2,
        depth: 350, // Static base depth at t=0
      };
      let project = ProjectSchema.parse({
        ...base,
        shots: [
          {
            ...base.shots[0]!,
            durationMs: 2_000,
            dialogues: [],
            audioClips: [],
            timelineEvents: [],
            layers: [base.shots[0]!.layers[0]!, parentLayer, childLayer],
          },
        ],
      });
      // At t=500ms, dynamically attach child to parent with depthMode='inherit' (effective depth = 120)
      project = new LayerService().setParentKey(project, project.shots[0]!.id, childId, 500, parentId, {
        depthMode: 'inherit',
      });

      editorProjectStore.open('D:/p202-dyn-inherit.pandastage', project);
      shotStore.select(project.shots[0]!.id);
      selectionStore.select(childId);
      timelineUiStore.seek(500, 2_000);

      const snap = editorProjectStore.getSnapshot()!;
      const shot = snap.project.shots[0]!;
      const layer = shot.layers.find((l) => l.id === childId)!;
      const container = mountElement(createElement(LayerDepthControl, { layer, shot, snapshot: snap }));

      const input = container.querySelector<HTMLInputElement>(`#layer-depth-input-${childId}`)!;
      const slider = container.querySelector<HTMLInputElement>('[data-testid="layer-depth-slider"]')!;
      expect(input.value).toBe('');
      expect(input.placeholder).toBe('120');
      expect(Number(slider.value)).toBeGreaterThan(524); // depth 120 > 0 (zero tick ~524)

      // Committing a number on the dynamic-inherit segment updates ONLY that segment, leaving static layer.depth=350 untouched
      act(() => {
        input.focus();
        input.value = '260';
        input.blur();
      });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      const updatedLayer = editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === childId)!;
      expect(updatedLayer.depth).toBe(350);
      expect(updatedLayer.parentKeys?.[0]).toMatchObject({
        timeMs: 500,
        depthMode: 'preserve',
        depth: 260,
      });

      // Ensure DepthPreviewStore cancel leaves history clean
      act(() => {
        const handle = depthPreviewStore.begin(childId, 260);
        handle?.setDepth(400);
        handle?.cancel();
      });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    });
  });

  describe('P3-01 (#1395): synchronized override selection between ShotCameraControls and ShotCameraLane', () => {
    it('agrees on unselected outside overrides, playhead fallback inside overrides, and explicit selection without writing Project/History', () => {
      const base = migrateProject(structuredClone(demo));
      const shotId = base.shots[0]!.id;
      let project = setShotCameraMode(base, shotId, 'hybrid');
      project = addShotCameraOverride(project, shotId, { id: OVR_A, startMs: 500, endMs: 1_000, blendInMs: 0, blendOutMs: 0 });
      project = addShotCameraOverride(project, shotId, { id: OVR_B, startMs: 1_500, endMs: 2_000, blendInMs: 0, blendOutMs: 0 });

      editorProjectStore.open('D:/p301-override-sync.pandastage', project);
      shotStore.select(shotId);
      const snap = editorProjectStore.getSnapshot()!;
      const shot = snap.project.shots[0]!;

      const renderBoth = (timeMs: number) =>
        mountElement(
          createElement(
            'div',
            null,
            createElement(ShotCameraLane, {
              snapshot: snap,
              shot,
              currentTimeMs: timeMs,
              pixelsPerMs: 0.2,
              trackWidth: 1_000,
              disabled: false,
            }),
            createElement(ShotCameraControls, {
              shot,
              timeMs,
              throughCamera: true,
              cameraTool: false,
              onViewChange: () => {},
              onToolChange: () => {},
            }),
          ),
        );

      // 1) Playhead outside all overrides (1200ms) with no explicit selection => BOTH unselected
      let container = renderBoth(1_200);
      let bars = [...container.querySelectorAll<HTMLElement>('[data-testid="shot-camera-override"]')];
      let select = container.querySelector<HTMLSelectElement>('select[aria-label="接管段"]')!;
      let deleteBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent === '删除接管段',
      )!;
      expect(bars.every((bar) => bar.dataset.selected === 'false')).toBe(true);
      expect(select.value).toBe('');
      expect(deleteBtn.disabled).toBe(true);
      // Dropdown still lists both overrides so the author can pick one
      expect(select.options.length).toBe(3);

      // 2) Playhead inside OVR_A (750ms) with no explicit selection => BOTH select OVR_A
      container = renderBoth(750);
      bars = [...container.querySelectorAll<HTMLElement>('[data-testid="shot-camera-override"]')];
      select = container.querySelector<HTMLSelectElement>('select[aria-label="接管段"]')!;
      expect(bars.find((b) => b.dataset.overrideId === OVR_A)?.dataset.selected).toBe('true');
      expect(bars.find((b) => b.dataset.overrideId === OVR_B)?.dataset.selected).toBe('false');
      expect(select.value).toBe(OVR_A);

      // 3) Explicit selection OVR_B while playhead is outside (1200ms) => BOTH select OVR_B
      act(() => {
        shotStore.selectCameraOverride(OVR_B);
      });
      container = renderBoth(1_200);
      bars = [...container.querySelectorAll<HTMLElement>('[data-testid="shot-camera-override"]')];
      select = container.querySelector<HTMLSelectElement>('select[aria-label="接管段"]')!;
      deleteBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent === '删除接管段',
      )!;
      expect(bars.find((b) => b.dataset.overrideId === OVR_A)?.dataset.selected).toBe('false');
      expect(bars.find((b) => b.dataset.overrideId === OVR_B)?.dataset.selected).toBe('true');
      expect(select.value).toBe(OVR_B);
      expect(deleteBtn.disabled).toBe(false);

      container = mountElement(createElement(ShotCameraControls, { shot, timeMs: 1_200, embedded: true }));
      const identity = container.querySelector('[data-testid="camera-inspector-context"]')!;
      expect(identity.closest('details')?.dataset.cameraContext).toBe('override');
      expect(identity.textContent).toContain('相机接管段');
      expect(identity.textContent).toContain('00:01.500 – 00:02.000');
      expect(container.querySelector<HTMLSelectElement>('select[aria-label="接管段"]')!.value).toBe(OVR_B);
      expect(editorProjectStore.getSnapshot()).toBe(snap);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    });
  });

  describe('P3-02 (#1402): ShotAutoFramingControls no-op blur / Escape preserves exact 1/3 & 2/3 without writing History', () => {
    it('preserves exact 1/3 and 2/3 values and History count on focus/blur and Escape, while committing real edits once', () => {
      const base = migrateProject(structuredClone(demo));
      const shotId = base.shots[0]!.id;
      const store = new EditorProjectStore();
      store.open('D:/p302-auto-framing.pandastage', setShotCameraMode(base, shotId, 'speaker-focus'));
      const errors: string[] = [];

      const renderControls = () => {
        const shot = store.getSnapshot()!.project.shots[0]!;
        return mountElement(
          createElement(ShotAutoFramingControls, {
            shot,
            onEdit: (change, label) => {
              store.updateProject(change(store.getSnapshot()!.project), label);
              return true;
            },
            onError: (msg) => errors.push(msg),
          }),
        );
      };

      let container = renderControls();
      // Click Left Third -> sets exact 1/3 (revision 1, undoCount 1)
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-testid="auto-framing-preset-left-third"]')!.click();
      });
      expect(store.getSnapshot()!.revision).toBe(1);
      expect(store.history.getSnapshot().undoCount).toBe(1);
      expect(store.getSnapshot()!.project.shots[0]!.camera?.autoFraming?.targetU).toBe(1 / 3);

      // Re-render with updated shot (displays "0.333")
      container = renderControls();
      let inputU = container.querySelector<HTMLInputElement>('[data-testid="auto-framing-u"]')!;
      expect(inputU.value).toBe('0.333');

      // Focus + blur without modifying -> MUST NOT write 0.333 or bump revision/History
      act(() => {
        inputU.focus();
        inputU.blur();
      });
      expect(store.getSnapshot()!.revision).toBe(1);
      expect(store.history.getSnapshot().undoCount).toBe(1);
      expect(store.getSnapshot()!.project.shots[0]!.camera?.autoFraming?.targetU).toBe(1 / 3);

      // Type new text then press Escape (which blurs) -> MUST NOT write 0.333 or bump revision/History
      act(() => {
        inputU.focus();
        inputU.value = '0.45';
        inputU.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(inputU.value).toBe('0.333');
      expect(store.getSnapshot()!.revision).toBe(1);
      expect(store.history.getSnapshot().undoCount).toBe(1);
      expect(store.getSnapshot()!.project.shots[0]!.camera?.autoFraming?.targetU).toBe(1 / 3);

      // Same for Right Third (2/3 -> "0.667")
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-testid="auto-framing-preset-right-third"]')!.click();
      });
      expect(store.getSnapshot()!.revision).toBe(2);
      expect(store.getSnapshot()!.project.shots[0]!.camera?.autoFraming?.targetU).toBe(2 / 3);
      container = renderControls();
      inputU = container.querySelector<HTMLInputElement>('[data-testid="auto-framing-u"]')!;
      expect(inputU.value).toBe('0.667');
      act(() => {
        inputU.focus();
        inputU.blur();
      });
      expect(store.getSnapshot()!.revision).toBe(2);
      expect(store.getSnapshot()!.project.shots[0]!.camera?.autoFraming?.targetU).toBe(2 / 3);

      // Real valid edit commits once
      act(() => {
        inputU.focus();
        inputU.value = '0.42';
        inputU.blur();
      });
      expect(store.getSnapshot()!.revision).toBe(3);
      expect(store.history.getSnapshot().undoCount).toBe(3);
      expect(store.getSnapshot()!.project.shots[0]!.camera?.autoFraming?.targetU).toBe(0.42);

      // Invalid edit reverts & reports error without writing History
      container = renderControls();
      const inputZoom = container.querySelector<HTMLInputElement>('[data-testid="auto-framing-zoom"]')!;
      act(() => {
        inputZoom.focus();
        inputZoom.value = '0.5';
        inputZoom.blur();
      });
      expect(inputZoom.value).toBe('1.5');
      expect(errors.length).toBe(1);
      expect(store.getSnapshot()!.revision).toBe(3);
      expect(store.history.getSnapshot().undoCount).toBe(3);
    });
  });
});
