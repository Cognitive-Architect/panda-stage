// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ExportOptionsDialog } from '../../src/renderer/shell/ExportOptionsDialog';
import { DEFAULT_EXPORT_PREFERENCES } from '../../src/domain/models/exportPreferences';
import { buildProject, IDS } from './domain/testProject';

vi.mock('../../src/renderer/shell/ProductPreviewOverlay', () => ({
  ProductPreviewOverlay: (props: { previewClip?: { startMs: number; endMs: number }; suppressAudio?: boolean;
    project: ReturnType<typeof buildProject>; previewGeometry?: { actorCrop?: { x: number; width: number } } }) => createElement('output', {
      'data-testid': 'actor-preview', 'data-range': JSON.stringify(props.previewClip), 'data-muted': String(props.suppressAudio),
      'data-layers': props.project.shots[0]?.layers.filter(row => row.visible).map(row => row.id).join(','),
      'data-crop': JSON.stringify(props.previewGeometry?.actorCrop),
    }),
}));

it('uses the actual export options to review both disjoint actor ranges and submit alpha delivery without mutating the project', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), shot = project.shots[0]!, original = JSON.stringify(project);
  const onExport = vi.fn();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(row => row.textContent === label)!;
  try {
    await act(() => root.render(createElement(ExportOptionsDialog, { project, shot, selectedLayerId: IDS.layerChar,
      initial: DEFAULT_EXPORT_PREFERENCES, playheadMs: 0, projectRoot: 'D:/scene', initialPreviewRange: 'shot', autoCameraEnabled: false,
      onCancel: () => undefined, onExport })));
    await act(() => button('另存选中角色的两段透明素材').click());
    const preview = () => host.querySelector('[data-testid="actor-preview"]')!;
    expect(preview().getAttribute('data-layers')).toBe(IDS.layerChar);
    expect(preview().getAttribute('data-range')).toContain('"startMs":0');
    const review = [...host.querySelectorAll<HTMLButtonElement>('button')].filter(el => el.textContent === '回看片段');
    await act(() => review[1]!.click());
    expect(preview().getAttribute('data-range')).toContain('"startMs":2250');
    const mute = [...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find(el => el.parentElement?.textContent?.includes('带此实例已绑定对白'))!;
    await act(() => mute.click());
    expect(preview().getAttribute('data-muted')).toBe('true');
    await act(() => button('另存两段并排队').click());
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(onExport.mock.calls[0]).toMatchObject([{ format: 'webm' }, undefined, { kind: 'shot', shotId: IDS.shot },
      { transparent: true, audio: false, fps: 24, width: 1920, height: 1080 },
      { actorBatch: { layerId: IDS.layerChar, ranges: [{ startMs: 0, endMs: 750 }, { startMs: 2250, endMs: 3000 }] } }]);
    expect(JSON.stringify(project)).toBe(original);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
