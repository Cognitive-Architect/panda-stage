// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SeriesAssemblyPanel } from '../../src/renderer/shell/SeriesAssemblyPanel';
import { WorkbenchPerformanceCommandSchema, type DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';
import { SeriesAssemblyRecordSchema } from '../../src/shared/series-assembly-api';
import { graphicFaceProject } from '../helpers/graphicFaceProject';

it('keeps saved locations and frames on the same assembly and alternative', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = graphicFaceProject();
  const episodeId = 'episode', seriesId = 'series', recordId = 'assembly', otherId = 'other-assembly';
  const selection = { shotId: project.shots[0]!.id, actorLayerId: 'actor', propLayerId: 'prop', eventId: 'event',
    dialogueId: 'dialogue', startMs: 0, contactMs: 250, endMs: 500 };
  const hash = '0'.repeat(64);
  const projection = { projectId: project.id, evidenceHash: hash, fitHash: hash,
    parts: ['actor', 'scene', 'prop', 'action', 'voice'].map(kind => ({ kind, id: kind, label: kind, version: hash, medium: [] })) };
  const assemblies = [recordId, otherId].map(id => SeriesAssemblyRecordSchema.parse({ selection, projection, id,
    director: '导演', reason: id, conditions: '本场保留', status: 'approved', episodeId,
    alternatives: [{ selection: { ...selection, contactMs: 300 }, projection, reason: '另一个动作' }],
  }));
  const chosenFrame = 'data:image/png;base64,YQ==', alternateFrame = 'data:image/png;base64,Yg==';
  type Observation = { ok: true; data: { png: string } };
  let complete!: (value: Observation) => void;
  const pending = new Promise<Observation>(resolve => { complete = resolve; });
  let releaseLocate!: () => void;
  const pendingLocate = new Promise<void>(resolve => { releaseLocate = resolve; });
  const calls = vi.fn(async ({ command }: { command: DesktopSeriesCommand }) => {
    WorkbenchPerformanceCommandSchema.parse(command);
    switch (command.action) {
      case 'list-assemblies': return { ok: true, data: { assemblies, episodeLabels: [{ episodeId, label: '番外篇' }] } };
      case 'locate-assembly':
        if (command.alternativeIndex === 0) await pendingLocate;
        return { ok: true, data: { episodeId, episodeLabel: '番外篇', locationStatus: 'located', evidenceStatus: 'matching',
        location: { shotName: command.alternativeIndex === undefined ? '原版镜头' : '备选镜头', timeMs: command.alternativeIndex === undefined ? 250 : 300 },
      }};
      case 'observe-assembly':
        if (command.recordId === otherId) return pending;
        return { ok: true, data: { png: command.alternativeIndex === undefined ? chosenFrame : alternateFrame } };
      default: return { ok: true, data: {} };
    }
  });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: calls } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = (revision: number) => act(async () => root.render(createElement(SeriesAssemblyPanel, {
    key: revision, project, shotId: selection.shotId, seriesId, episodeId, dirty: false,
    editor: { projectRoot: '/saved.pandastage', projectId: project.id, openInstanceId: 1, revision, episodeId },
  })));
  const choose = async (id: string) => {
    await act(async () => {
      const details = host.querySelector('details')!;
      if (!details.open) { details.open = true; details.dispatchEvent(new Event('toggle')); }
    });
    await act(async () => {
      const select = host.querySelector('select')!;
      expect([...select.options].map(row => row.value)).toContain(id);
      select.value = id; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  const click = (name: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find(row => row.textContent === name)!;
    expect(button.disabled).toBe(false); button.click();
  });
  const frame = () => host.querySelector('img')?.getAttribute('src');
  const point = () => host.querySelector('p[role=status]')?.textContent;
  try {
    await render(1);
    await choose(recordId);
    await click('回看保存的接触帧');
    expect(frame()).toBe(chosenFrame);
    await click('查看备选位置');
    expect(point()).toBeUndefined();
    expect(frame()).toBeUndefined();
    await act(async () => releaseLocate());
    expect(point()).toContain('番外篇 · 备选镜头');
    expect(point()).not.toContain(episodeId);
    await click('回看落选实演');
    expect(point()).toContain('备选镜头');
    expect(frame()).toBe(alternateFrame);
    await click('查看补拍位置');
    expect(point()).toContain('原版镜头');
    expect(frame()).toBeUndefined();
    await click('回看落选实演');
    expect(point()).toBeUndefined();
    expect(frame()).toBe(alternateFrame);
    await choose(otherId);
    expect(frame()).toBeUndefined();
    await click('回看保存的接触帧');
    await render(2);
    await choose(recordId);
    await click('回看保存的接触帧');
    await act(async () => complete({ ok: true, data: { png: alternateFrame } }));
    expect(frame()).toBe(chosenFrame);
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});
