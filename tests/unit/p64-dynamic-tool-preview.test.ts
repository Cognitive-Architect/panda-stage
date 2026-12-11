// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateShotAtTime, frameTimeMs, type Project } from '../../src/domain';
import { AfterimagePanel } from '../../src/renderer/features/tools/AfterimagePanel';
import { GraphicBakePanel } from '../../src/renderer/features/tools/GraphicBakePanel';
import { RadialBurstPanel } from '../../src/renderer/features/tools/RadialBurstPanel';
import type { DynamicToolGuide } from '../../src/renderer/features/canvas/DynamicToolStageGuide';
import type { DynamicToolDraftProps } from '../../src/renderer/features/tools/dynamicToolDraft';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

let host: HTMLDivElement;
let root: Root;
let initial: Project;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  initial = buildProject();
  const layer = initial.shots[0]!.layers.find(({ id }) => id === IDS.layerAsset)!;
  layer.shotMotion = { tracks: [{
    target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
    keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, {
      timeMs: frameTimeMs(36), value: 360, interpolationToNext: 'linear',
    }],
  }] };
  editorProjectStore.open('/tmp/p64-effects.pandastage', initial);
  shotStore.select(IDS.shot);
  selectionStore.select(IDS.layerAsset);
  timelineUiStore.seek(0, 3000);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  selectionStore.clear();
  vi.unstubAllGlobals();
});

function button(label: string) {
  return [...host.querySelectorAll('button')].find(({ textContent }) => textContent?.trim() === label)!;
}

async function submit(label: string) {
  await act(async () => {
    const submitter = button(label);
    expect(submitter.disabled).toBe(false);
    submitter.form!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter }));
  });
}

const modes = [
  ['位置残影', (props: DynamicToolDraftProps) => createElement(AfterimagePanel, props), '生成残影'],
  ['径向爆炸', (props: DynamicToolDraftProps) => createElement(RadialBurstPanel, props), '生成爆炸'],
  ['环绕飞行', (props: DynamicToolDraftProps) => createElement(GraphicBakePanel, { ...props, mode: 'orbit-flight' }), '生成'],
  ['万剑归宗', (props: DynamicToolDraftProps) => createElement(GraphicBakePanel, { ...props, mode: 'converging-flight' }), '生成'],
  ['扩散虚影', (props: DynamicToolDraftProps) => createElement(GraphicBakePanel, { ...props, mode: 'diffusion-ghost' }), '生成'],
] as const satisfies readonly (readonly [string, (props: DynamicToolDraftProps) => ReactElement, string])[];

describe('#1658 all five dynamic panels', () => {
  it.each(modes)('%s previews the same evaluated geometry and never writes until Apply',
    async (name, render, applyLabel) => {
      const shown = vi.fn<(project: Project, time: number) => void>();
      const applied = vi.fn();
      const invalidated = vi.fn();
      const guides = vi.fn<(guide: DynamicToolGuide | undefined) => void>();
      let acceptPick: Parameters<NonNullable<DynamicToolDraftProps['onPickStage']>>[1] | undefined;
      const onPickStage: DynamicToolDraftProps['onPickStage'] = (_, apply) => { acceptPick = apply; };
      await act(async () => root.render(render({ targetLayerId: IDS.layerAsset, initialTimeMs: frameTimeMs(12),
        onPreview: shown, onApplied: applied, onInvalidatePreview: invalidated, onDynamicGuideChange: guides, onPickStage, onCancel: vi.fn() })));
      await act(async () => {
        timelineUiStore.seek(frameTimeMs(30), 3000);
        selectionStore.select(IDS.layerChar);
      });
      if (name === '环绕飞行' || name === '径向爆炸' || name === '万剑归宗') {
        const pick = name === '环绕飞行' ? '拾取参考图层' : name === '径向爆炸' ? '拾取中心' : '拾取汇聚点';
        await act(async () => button(pick).click());
        await act(async () => acceptPick!({ point: { x: 470, y: 340 }, layerId: IDS.layerChar }));
        expect(invalidated).toHaveBeenCalled();
        const draft = guides.mock.lastCall?.[0];
        expect(draft).toBeDefined();
        await act(async () => draft!.move('center', { x: 510, y: 340 }));
        expect(guides.mock.lastCall?.[0]?.center).toEqual({ x: 510, y: 340 });
      }
      const snapshot = editorProjectStore.getSnapshot()!;
      await submit('预览');
      expect(shown).toHaveBeenCalledOnce();
      const [preview, previewTime] = shown.mock.calls[0]!;
      expect(previewTime).toBe(frameTimeMs(12));
      expect(editorProjectStore.getSnapshot()).toBe(snapshot);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await submit(applyLabel);
      expect(applied).toHaveBeenCalledOnce();
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      const committed = editorProjectStore.getSnapshot()!.project;
      const originalIds = new Set(initial.shots[0]!.layers.map(({ id }) => id));
      const visibleAt = (project: Project, frame: number) => evaluateShotAtTime(project.shots[0]!, frameTimeMs(frame), project)
        .layers.filter(({ id }) => !originalIds.has(id)).map(({ zIndex, x, y, scaleX, rotationDeg, visible, opacity }) =>
          [zIndex, x, y, scaleX, rotationDeg, visible, opacity]);
      for (const frame of [12, 16, 24, 40, 55]) {
        expect(visibleAt(preview, frame)).toEqual(visibleAt(committed, frame));
      }
      expect(visibleAt(committed, 24).length).toBeGreaterThan(0);
      await act(async () => { editorProjectStore.undo(); });
      expect(editorProjectStore.getSnapshot()!.project).toEqual(snapshot.project);
      await act(async () => { editorProjectStore.redo(); });
      expect(editorProjectStore.getSnapshot()!.project).toEqual(committed);
    },
  );
});
