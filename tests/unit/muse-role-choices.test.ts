// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MuseRoleChoices } from '../../src/renderer/features/shots/MuseRoleChoices';
import { museWatchFixture } from '../helpers/museWatchFixture';

it('keeps the selected evidence when two moments in a scene use the same clue', async () => {
  const { project, review } = museWatchFixture({ acting: true });
  const source = project.genesisScriptSources![0]!;
  const first = source.causalBindings![1]!;
  const later = structuredClone(first);
  later.request.operationId = crypto.randomUUID();
  later.request.binding.reason = '听到解释';
  later.request.binding.cueIndex = 3;
  later.atMs = 1575;
  source.causalBindings!.push(later);
  project.characters.push({ ...project.characters[0]!, id: crypto.randomUUID(), name: '店员' });
  const host = document.createElement('div');
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const choose = async (index: number, option: number) => {
    const select = host.querySelectorAll('select')[index]!;
    await act(() => {
      select.selectedIndex = option;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    return select;
  };
  try {
    await act(() => root.render(createElement(MuseRoleChoices, { project, source,
      request: { ...review, operation: 'merge-role' }, current: () => true, unknown: false, adopt: vi.fn() })));
    await choose(0, project.characters.length);
    await choose(1, 1);
    const cue = await choose(2, 2);
    expect(cue.selectedOptions[0]?.textContent).toBe('听到解释');
    const time = () => host.querySelector<HTMLInputElement>('input[type="number"]');
    expect(time()?.valueAsNumber).toBe(later.atMs);
    await choose(2, 1);
    expect(time()?.valueAsNumber).toBe(first.atMs);
    await choose(2, 0);
    expect(time()).toBeNull();
  } finally {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
