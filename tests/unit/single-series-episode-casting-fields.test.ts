// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SingleSeriesEpisodeFields, defaultSingleEpisodeDraft, type SingleEpisodeDraft } from '../../src/renderer/shell/SingleSeriesEpisodeFields';
import { ProjectCreateAtRequestSchema, type ProjectTemplateSummary } from '../../src/shared/project-api';
import { SeriesEpisodeOptionsSchema } from '../../src/domain/models/seriesTemplate';

it('renders recognized default separately from the same explicit old actor; ordinary resources and batch mode stay frozen', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const slotId = crypto.randomUUID(), actor = crypto.randomUUID(), bgSlot = crypto.randomUUID(), bg = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const template: ProjectTemplateSummary = { templateRoot: '/series.pandastage-template', name: '系列', shotCount: 0, assetCount: 2, characterCount: 1,
    series: { kind: 'template', source: { projectId: crypto.randomUUID(), projectName: '系列', updatedAt: '2026-12-23T00:00:00Z' },
      spec: { seriesId: crypto.randomUUID(), templateId: crypto.randomUUID(), versionId, version: 1,
        retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true },
        slots: [{ id: slotId, kind: 'actor', label: '演员', defaultId: actor, required: true },
          { id: bgSlot, kind: 'background', label: '背景', defaultId: bg, required: true }] } },
    seriesChoices: [{ slotId, values: [{ id: actor, name: '模板旧演员' }] }, { slotId: bgSlot, values: [{ id: bg, name: '原背景' }] }] };
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  let visible = defaultSingleEpisodeDraft();
  function Harness() {
    const [draft, setDraft] = useState<SingleEpisodeDraft>(defaultSingleEpisodeDraft);
    visible = draft;
    return createElement(SingleSeriesEpisodeFields, { template, draft, busy: false, onChange: setDraft });
  }
  const select = (label: string) => [...host.querySelectorAll('label')].find(row => row.firstChild?.textContent === label)!.querySelector('select')!;
  const change = async (label: string, value: string) => act(async () => { const control = select(label); control.value = value; control.dispatchEvent(new Event('change', { bubbles: true })); });
  const request = () => ProjectCreateAtRequestSchema.parse({ parentDirectory: '/episodes', projectName: '第一集', metadata: { name: '第一集' }, templateRoot: template.templateRoot,
    seriesEpisode: { ...visible, episodeId: crypto.randomUUID(), operationId: crypto.randomUUID(), templateVersionId: versionId } }).seriesEpisode!;
  try {
    await act(async () => root.render(createElement(Harness)));
    expect(select('资源方式').value).toBe('');
    expect(select('演员').value).toBe('');
    expect(select('背景').value).toBe(bg);
    expect(request().resourceMode).toBeUndefined();
    expect(SeriesEpisodeOptionsSchema.safeParse(request()).success).toBe(false);
    expect(SeriesEpisodeOptionsSchema.parse({ ...request(), resourceMode: 'frozen' }).resourceMode).toBe('frozen');
    await change('演员', actor);
    expect(select('演员').value).toBe(actor);
    expect(request().bindings).toEqual({ [slotId]: actor });
    await change('演员', '');
    expect(request().bindings).toEqual({});
    await change('资源方式', 'frozen');
    expect(request().resourceMode).toBe('frozen');
    expect(select('演员').value).toBe(actor);
    await change('资源方式', 'follow');
    expect(select('演员').value).toBe('');
    expect(request().resourceMode).toBe('follow');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
