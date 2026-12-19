// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PerformanceNotesDialog } from '../../src/renderer/shell/PerformanceNotesDialog';
import { WorkbenchPerformanceCommandSchema, type DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';
import { graphicFaceProject, FACE_GRAPHIC_ID } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

it('keeps a legacy receipt and records a replacement Action separately at the same occurrence and range', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = graphicFaceProject();
  const actor = project.characters[0]!;
  const action = { id: 'action-a', name: 'A', animationId: FACE_GRAPHIC_ID,
    placement: { offsetX: 0, offsetY: 0, scale: 1 } };
  const selection = { shotId: IDS.shot, layerId: IDS.layerChar, eventId: 'same-event', startMs: 0, endMs: 500 };
  const legacy = { kind: 'character-action', id: 'same-event:0:500', episodeId: 'e1', resourceId: 'action-a', selection,
    approvalHistory: [{ director: 'Director', note: '保留 A 的场记', scope: { kind: 'series' }, outcome: 'source-replaced' }] };
  const calls = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    if (command.action === 'performance-context') {
      return { ok: true, data: { links: [{ seriesId: 'series', episodeId: 'e1', label: 'E1' }] } };
    }
    WorkbenchPerformanceCommandSchema.parse(command);
    if (command.action === 'query') return { ok: true, data: {
      resources: command.resourceRecordId === legacy.id ? [legacy] : [], recommendations: [], counterexamples: [], excludedRecommendations: [],
    } };
    return { ok: true, data: {} };
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: calls } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = async (actionId: string, revision: number) => {
    const source = { ...project,
      characters: [{ ...actor, actions: [action, { ...action, id: 'action-b', name: 'B' }] }, ...project.characters.slice(1)],
      shots: project.shots.map(shot => ({ ...shot, timelineEvents: [{ type: 'character-action' as const,
        actionId, id: selection.eventId, layerId: selection.layerId, startMs: selection.startMs, endMs: selection.endMs }] })),
    };
    await act(async () => root.render(createElement(PerformanceNotesDialog, {
      snapshot: { project: source, projectRoot: '/saved.pandastage', dirty: false, revision },
      shotId: IDS.shot, openInstanceId: 1, onClose: vi.fn(),
    })));
  };
  try {
    await render('action-a', 1);
    await act(async () => {
      const actionLabel = [...host.querySelectorAll('label')].find(label =>
        [...label.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim() === '动作'));
      const select = actionLabel?.querySelector('select');
      expect(select).toBeDefined();
      if (!select) throw new Error('找不到动作选择器');
      select.value = selection.eventId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.textContent).toContain('保留 A 的场记');
    await render('action-b', 2);
    expect(host.textContent).not.toContain('保留 A 的场记');
    await act(async () => {
      const input = [...host.querySelectorAll('label')].find(item => item.textContent === '记录人')!.querySelector('input')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'Director');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === '记录本镜选用')!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    const saved = calls.mock.calls.map(([request]) => request.command).find(command => command.action === 'save-resource');
    expect(saved).toMatchObject({ action: 'save-resource', resource: {
      id: expect.stringMatching(/^performance:[a-f0-9]{64}$/u), episodeId: 'e1', resourceId: 'action-b', selection,
    } });
    expect(calls.mock.calls.map(([request]) => request.command)).toContainEqual(expect.objectContaining({
      action: 'record-resource-use', resourceRecordId: saved?.resource.id,
    }));
    await render('action-a', 3);
    expect(host.textContent).toContain('保留 A 的场记');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
