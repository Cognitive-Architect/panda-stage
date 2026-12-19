// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { LocalPropControls } from '../../src/renderer/features/properties/LocalPropControls';
import { externalPropReview } from '../../src/domain/services/LocalPropService';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { GenesisVisualEditSchema } from '../../src/shared/genesis-visual-api';
import { buildProject, IDS } from './domain/testProject';

vi.mock('../../src/renderer/features/assets/AssetVideoReference', () => ({
  AssetReferenceRegionPicker: ({ onPickRegion }: { onPickRegion(region: { x: number; y: number; width: number; height: number }): void }) =>
    createElement('div', {},
      createElement('button', { onClick: () => onPickRegion({ x: .25, y: .25, width: .125, height: .125 }) }, '圈选小块'),
      createElement('button', { onClick: () => onPickRegion({ x: .25, y: .25, width: .25, height: .25 }) }, '扩大圈选')),
}));

it('freezes the approved quote separately from a later request, keeping local work available', async () => {
  const seed = buildProject();
  const sha256 = '6'.repeat(64);
  const project = recordPartSourceEvidence({ ...seed, assets: seed.assets.map(asset => asset.id === IDS.assetBg ? { ...asset, sha256 } : asset) },
    IDS.assetBg, sha256, { use: 'external-distribution', decision: 'allowed', basis: '测试限定局部' });
  const layer = project.shots[0]!.layers.find(row => row.id === IDS.layerBg)!;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const preview = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const click = async (label: string) => act(async () =>
    [...container.querySelectorAll('button')].find(button => button.textContent === label)!.click());
  const review = () => {
    const edit = GenesisVisualEditSchema.parse(preview.mock.calls.at(-1)?.[0]);
    if (edit.kind !== 'prop-external-review') throw Error('Expected external preflight.');
    return externalPropReview(project, edit);
  };
  try {
    await act(async () => root.render(createElement(LocalPropControls,
      { project, projectRoot: '/fixture', shotId: IDS.shot, layer, busy: false, preview, invalidate() {} })));
    await act(async () => { const details = container.querySelector('details')!;
      details.open = true; details.dispatchEvent(new Event('toggle'));
    });
    await click('圈选小块');
    await act(async () => container.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await click('核对，不发送');
    expect(review()).toMatchObject({ status: 'unavailable', called: false, limits: { maxAttempts: 1 } });
    const attempts = [...container.querySelectorAll('label')].find(node => node.textContent?.startsWith('最多次数'))!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(attempts, '2');
      attempts.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('核对，不发送');
    expect(review()).toMatchObject({ status: 'scope-exceeded', called: false });
    expect(preview.mock.calls.at(-1)?.[0]).toMatchObject({ bounds: { maxAttempts: 1 }, requested: { attempts: 2 } });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(attempts, '1');
      attempts.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('扩大圈选');
    await click('核对，不发送');
    expect(review()).toMatchObject({ status: 'scope-exceeded', called: false });
    await click('预演独立道具');
    expect(preview.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'prop-cutout' });
  } finally {
    await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals();
  }
});
