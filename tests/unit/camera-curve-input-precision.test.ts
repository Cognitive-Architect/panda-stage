// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { describe, expect, it } from 'vitest';
import demo from '../../demo-project/project-v1.example.json';
import { migrateProject, setShotCameraKey, setShotCameraMode, sliceAnimationCurve } from '../../src/domain';
import { ShotCameraControls } from '../../src/renderer/features/canvas/ShotCameraControls';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { mountElement, openDetails, registerRegressionCleanup, rerenderElement } from './camera-authoring-control-fixtures';

registerRegressionCleanup();

describe("Camera curve input precision and focus lifecycle", () => {
  describe('P2-01 (#1398): curve control-point numeric inputs ignore no-op blur/Enter/Escape and preserve exact values & curve.window', () => {
    it('preserves high-precision cubic bezier (1/3) and equivalent curve.window on focus/blur, Enter, and Escape, and commits real edits once', () => {
      const base = migrateProject(structuredClone(demo));
      const shotId = base.shots[0]!.id;
      let project = setShotCameraMode(base, shotId, 'manual');
      const exactBezier = { x1: 1 / 3, y1: 0, x2: 2 / 3, y2: 1 };
      project = setShotCameraKey(project, shotId, 0, {
        centerX: 960,
        centerY: 540,
        zoom: 1,
        rotationDeg: 0,
        curveToNext: { bezier: exactBezier },
      });
      project = setShotCameraKey(project, shotId, 1_000, {
        centerX: 800,
        centerY: 500,
        zoom: 1.5,
        rotationDeg: 15,
      });

      editorProjectStore.open('D:/p201-curve-cubic.pandastage', project);
      shotStore.select(shotId);

      const renderControls = () =>
        createElement(ShotCameraControls, {
          shot: editorProjectStore.getSnapshot()!.project.shots[0]!,
          timeMs: 0,
          throughCamera: true,
          cameraTool: false,
          onViewChange: () => {},
          onToolChange: () => {},
        });

      const container = mountElement(renderControls());
      openDetails(container.querySelector<HTMLDetailsElement>('.shot-camera-control')!);
      const x1Input = container.querySelector<HTMLInputElement>('[aria-label="X1"]')!;
      openDetails(x1Input.closest('details')!);
      expect(x1Input.value).toBe('0.3333');

      // 1) Focus + blur without edit => no revision/History, exact 1/3 preserved
      act(() => {
        x1Input.focus();
        x1Input.blur();
      });
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.camera!.keys[0]!.curveToNext?.bezier?.x1).toBe(1 / 3);

      // 2) Focus + unmodified Enter => no revision/History
      act(() => {
        x1Input.focus();
        x1Input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

      // 3) Modify then Escape => reverts display and writes zero History
      act(() => {
        x1Input.focus();
        x1Input.value = '0.5';
        x1Input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(x1Input.value).toBe('0.3333');
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.camera!.keys[0]!.curveToNext?.bezier?.x1).toBe(1 / 3);

      // 4) Equivalent windowed curve: focus/blur and Escape MUST preserve curve.window untouched!
      const windowedCurve = sliceAnimationCurve({ bezier: exactBezier }, 0, 0.5);
      const windowedProject = setShotCameraKey(project, shotId, 0, {
        curveToNext: windowedCurve,
      });
      editorProjectStore.open('D:/p201-curve-window.pandastage', windowedProject);
      shotStore.select(shotId);
      rerenderElement(renderControls());

      const winX1Input = container.querySelector<HTMLInputElement>('[aria-label="X1"]')!;
      openDetails(winX1Input.closest('details')!);
      const initialFormatted = winX1Input.value;

      act(() => {
        winX1Input.focus();
        winX1Input.blur();
      });
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.camera!.keys[0]!.curveToNext?.window).toEqual(
        windowedCurve.window,
      );

      act(() => {
        winX1Input.focus();
        winX1Input.value = '0.45';
        winX1Input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(winX1Input.value).toBe(initialFormatted);
      expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.camera!.keys[0]!.curveToNext?.window).toEqual(
        windowedCurve.window,
      );

      // 5) Real valid numeric edit commits ONCE, converts to plain bezier, and is Undoable
      act(() => {
        winX1Input.focus();
        winX1Input.value = '0.25';
        winX1Input.blur();
      });
      expect(editorProjectStore.getSnapshot()!.revision).toBe(1);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      const editedCurve = editorProjectStore.getSnapshot()!.project.shots[0]!.camera!.keys[0]!.curveToNext;
      expect(editedCurve?.window).toBeUndefined();
      expect(editedCurve?.bezier?.x1).toBe(0.25);

      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.camera!.keys[0]!.curveToNext?.window).toEqual(
        windowedCurve.window,
      );
      expect(editorProjectStore.redo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.camera!.keys[0]!.curveToNext?.bezier?.x1).toBe(0.25);

      // 6) Invalid edit (X1 > X2) reverts without writing History
      rerenderElement(renderControls());
      const afterEditX1 = container.querySelector<HTMLInputElement>('[aria-label="X1"]')!;
      act(() => {
        afterEditX1.focus();
        afterEditX1.value = '0.99';
        afterEditX1.blur();
      });
      expect(afterEditX1.value).toBe('0.25');
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    });
  });
});
