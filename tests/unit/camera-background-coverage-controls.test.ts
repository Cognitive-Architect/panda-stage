// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { buildProject, IDS } from './domain/testProject';
import { ShotCameraControls } from '../../src/renderer/features/canvas/ShotCameraControls';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { mountElement, registerRegressionCleanup, rerenderElement } from './camera-authoring-control-fixtures';

registerRegressionCleanup();

describe('camera coverage inspection controls', () => {
  it('labels exact output evidence separately from the nearby authoring seek on rounding boundaries', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    shot.durationMs = 1000;
    shot.camera = { mode: 'manual', keys: [
      { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
      { timeMs: 958, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 180, interpolationToNext: 'linear' },
    ] };
    editorProjectStore.open('/tmp/coverage-ui.pandastage', project);
    shotStore.select(IDS.shot);
    const before = editorProjectStore.getSnapshot()!;
    const container = mountElement(createElement(ShotCameraControls, { shot: before.project.shots[0]!, timeMs: 0, embedded: true }));
    const clickButton = (text: string) => act(() => {
      Array.from(container.querySelectorAll('button')).find(button => button.textContent?.includes(text))!.click();
    });
    clickButton('检查整段露边');
    const result = container.querySelector('[role="status"]')!;
    expect(result.textContent).toContain('输出帧 F1（从 0 计），采样 41ms');
    expect(result.textContent).toContain('跳至附近编辑帧 42ms');
    expect(result.textContent).toContain('编辑画面可能因帧取整或运镜设置与上述输出样本不同');
    clickButton('跳至附近编辑帧 42ms');
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(42);
    expect(editorProjectStore.getSnapshot()).toBe(before);
  });

  it('inherits the current default playback camera and invalidates a stale result when it changes', () => {
    const project = buildProject();
    editorProjectStore.open('/tmp/coverage-default.pandastage', project);
    shotStore.select(IDS.shot);
    const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
    const view = (legacyCameraMode: 'static' | 'speaker-focus') => createElement(ShotCameraControls,
      { shot, timeMs: 0, embedded: true, legacyCameraMode });
    const container = mountElement(view('speaker-focus'));
    const choice = container.querySelector<HTMLSelectElement>('[aria-label="检查默认运镜"]')!;
    expect(choice.selectedOptions[0]!.textContent).toContain('跟随当前播放设置（自动运镜）');
    const click = () => act(() => {
      Array.from(container.querySelectorAll('button')).find(button => button.textContent === '检查整段露边')!.click();
    });
    click();
    expect(container.querySelector('[role="status"]')!.textContent).toContain('检查采用自动运镜作为默认输出相机');
    rerenderElement(view('static'));
    expect(container.querySelector('[role="status"]')).toBeNull();
    click();
    expect(container.querySelector('[role="status"]')!.textContent).toContain('检查采用固定作为默认输出相机');
  });
});
