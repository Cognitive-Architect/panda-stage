// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { ProjectSchema } from '../../src/domain/models/project';
import { planPropHandoff } from '../../src/domain/services/PropHandoffService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { PropHandoffControl } from '../../src/renderer/features/properties/PropHandoffControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { handoffFixture } from '../helpers/propHandoffFixture';

it.each([false, true])('keeps F4 ownership while rearranging releases after project round-trip (legacy ledger: %s)', async (legacy) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const { project, shotId, input } = handoffFixture();
    const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID();
    const duration = project.shots.find(row => row.id === shotId)!.durationMs;
    const plan = planPropHandoff({ ...project, activeEditorialSequenceId: sequenceId, editorialSequences: [{
      id: sequenceId, name: '先争抢后接续', occurrences: [{ id: occurrenceId, shotId, sourceInMs: 0, sourceOutMs: duration }],
    }] }, shotId, { ...input, editorialCut: { sequenceId, occurrenceId, frame: 8 } });
    const stored = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project, (key, value) =>
      legacy && key === 'handoffTiming' ? undefined : value)));
    editor.open('/workbench-test.pandastage', stored);
    shotStore.select(shotId);
    selectionStore.setSelectedLayerIds([input.propId], input.propId);
    timelineUiStore.seek(frameTimeMs(5), duration);
    const snapshot = editor.getEditingSnapshot()!;
    const shot = snapshot.project.shots.find(row => row.id === shotId)!;
    const prop = shot.layers.find(row => row.id === input.propId)!;
    await act(async () => root.render(createElement(PropHandoffControl, { snapshot, shot, layer: prop, suspended: false })));
    container.querySelector('details')!.open = true;
    const button = (label: string) => [...container.querySelectorAll('button')].find(row => row.textContent === label)!;
    const first = container.querySelector<HTMLInputElement>('input[aria-label="起手者松手间隔帧"]')!;
    const second = container.querySelector<HTMLInputElement>('input[aria-label="接手者松手间隔帧"]')!;
    expect([first.value, second.value]).toEqual(['6', '9']);
    const replace = async (field: HTMLInputElement, value: string) => {
      await act(async () => field.focus());
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    };
    await replace(first, '9');
    await replace(second, '6');
    await act(async () => button('从播放头检查握持与脱手').click());
    expect(container.querySelector('output')?.textContent).toContain('4 帧');
    expect(editor.getEditingSnapshot()).toBe(snapshot);
    await act(async () => button('采纳交接').click());
    const updated = editor.getEditingSnapshot()!.project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.propId)!;
    const actorAt = (frame: number) => resolveLayerParentBindingAtTime(updated, frameTimeMs(frame)).parentLayerId;
    expect([actorAt(3), actorAt(4), actorAt(7)]).toEqual([input.first.actorId, input.second.actorId, input.first.actorId]);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  } finally {
    await act(async () => root.unmount());
    editor.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
