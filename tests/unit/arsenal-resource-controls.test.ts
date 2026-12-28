// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalShelfTransfer } from '../../src/renderer/features/assets/ArsenalShelfTransfer';
import type { ResourceLibraryNativeRequest, ResourceLibraryNativeResponse } from '../../src/shared/resource-library-api';

it('shows resource pressure and changes only the requested visual workload through the cache settings entry', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const response: Extract<ResourceLibraryNativeResponse, { status: 'arsenal-cache' }> = {
    status: 'arsenal-cache', cacheDirectory: 'D:/cache', activeDirectory: 'D:/cache', knowledgeDirectory: 'D:/profile',
    budgetMiB: 64, activeBudgetMiB: 64, existingBytes: 0, overBudget: false, unavailable: false, restartRequired: false,
    clearPending: false, resultDirectory: 'D:/source', diskPressure: 'low', diskAvailableBytes: 1, visualWorkload: 'normal', visualFileLimit: 0, visualDevice: 'cpu',
  };
  const library = vi.fn(async (request: ResourceLibraryNativeRequest) =>
    request.kind === 'arsenal-cache' && request.visualWorkload ? { ...response, visualWorkload: request.visualWorkload }
      : request.kind === 'arsenal-cache' && request.visualDevicePreference ? { ...response, visualDevicePreference: request.visualDevicePreference }
      : request.kind === 'arsenal-cache' && request.action === 'choose-results' ? { ...response, resultPending: 'E:/target' }
      : response);
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ArsenalShelfTransfer, { libraryToken: 'token', offline: false,
      onClose: vi.fn(), onRestore: vi.fn() })));
    const open = Array.from(host.querySelectorAll('button')).find(button => button.textContent === '资料存放与缓存')!;
    await act(async () => open.click());
    expect(host.textContent).toContain('使用 CPU');
    expect(host.textContent).toContain('名称查找仍可用');
    const select = Array.from(host.querySelectorAll('select')).find(item => item.querySelector('option[value="paused"]'))!;
    await act(async () => {
      select.value = 'paused';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(library).toHaveBeenLastCalledWith({ kind: 'arsenal-cache', action: 'configure',
      budgetMiB: undefined, visualWorkload: 'paused', libraryToken: 'token' });
    expect(select.value).toBe('paused');
    const device = Array.from(host.querySelectorAll('select')).find(item => item.querySelector('option[value="gpu-preferred"]'))!;
    await act(async () => {
      device.value = 'gpu-preferred';
      device.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(library).toHaveBeenLastCalledWith({ kind: 'arsenal-cache', action: 'configure',
      budgetMiB: undefined, visualDevicePreference: 'gpu-preferred', libraryToken: 'token' });
    expect(host.textContent).toContain('不可用时回退 CPU');
    const button = Array.from(host.querySelectorAll('button')).find(item => item.textContent === '选择成果位置')!;
    await act(async () => button.click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'arsenal-cache', action: 'choose-results', budgetMiB: undefined, libraryToken: 'token' });
    expect(host.textContent).toContain('待搬迁：E:/target');
    expect(host.textContent).toContain('本库制作成果：D:/source');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
