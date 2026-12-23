// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DirectorIntentControls } from '../../src/renderer/shell/DirectorIntentControls';
import { ProjectSchema } from '../../src/domain';
import { buildProject } from './domain/testProject';

it('uses the selected saved rule value rather than hand-entered inheritance, without exposing a candidate name before blind review', async () => {
  const base = buildProject(), shot = base.shots[0]!;
  const project = ProjectSchema.parse({ ...base,
    directorStyles: [{ id: 'author', name: '作者规则', pace: 1, spacing: 1, cameraZoom: 1.2, reactionMs: 150,
      intensity: 0.6, tailMs: 200, composition: 'wide' }],
    shots: [{ ...shot, camera: { mode: 'manual', keys: [0, 500, 1000].map(timeMs => ({ timeMs, centerX: 960, centerY: 540, zoom: 1,
      rotationDeg: 0, interpolationToNext: 'linear' })) } }, ...base.shots.slice(1)],
  });
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  type Run = Parameters<Parameters<Parameters<typeof DirectorIntentControls>[0]['dispatch']>[0]>[0];
  const run: Run = vi.fn(async () => ({
    setId: 'group', candidates: [{ id: 'first', label: '盲看 1', changed: 0 }],
  }));
  let pending: Promise<void> | undefined;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(() => root.render(createElement(DirectorIntentControls, { shot: project.shots[0]!, characters: project.characters,
      assets: project.assets, directorStyles: project.directorStyles, revision: 8, blocked: false, dispatch: task => { pending = task(run); } })));
    const label = (text: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(text))!;
    const select = (name: string, value: string) => { const node = label(name).querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
    const fill = (name: string, value: string) => { const node = label(name).querySelector('input')!;
      act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); }); };
    select('排练', 'style-camera'); select('手动机位关键帧', '500'); fill('继承倍率', '1.3');
    select('继承依据', 'author'); fill('破例倍率', '1.45');
    expect(host.textContent).toContain('仅借已保存规则的倍率 1.2');
    const submit = [...host.querySelectorAll('button')].find(row => row.textContent === '生成机位盲比')!;
    expect(submit.disabled).toBe(false);
    await act(async () => { submit.click(); await pending; });
    expect(run).toHaveBeenCalledWith({ kind: 'style-camera-start', expectedRevision: 8, shotId: shot.id, timeMs: 500,
      inheritedZoom: 1.2, inheritedStyleId: 'author', exceptionZoom: 1.45 });
    expect(host.textContent).toContain('盲看 1');
    expect(host.textContent).not.toContain('作者规则');
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
