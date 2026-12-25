// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { FlaOmittedCatalogDetails } from '../../src/renderer/fla-import/FlaOmittedCatalogDetails';

const client = vi.hoisted(() => ({ catalog: vi.fn(), preview: vi.fn(), commit: vi.fn() }));
vi.mock('../../src/renderer/fla-import/fla-static-snapshot-render', () => ({ flaStaticSnapshotClient: client }));

describe('bounded catalog remainder', () => {
  it('loads only metadata on disclosure, displays exact name/frame/reason and never previews or imports the remainder', async () => {
    const sessionId = '00000000-0000-4000-8000-000000001107';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    client.catalog.mockImplementation(async (_id, options) => ({ ok: true, sessionId, entries: [], directory: {
      total: 66, hasMore: options.directoryFor.offset === 0,
      items: [{ target: { kind: 'graphic-symbol', renderTargetId: 'fla-render-target-unchecked01', userLabel: '角色姿势',
        selectedFrameIndex: options.directoryFor.offset === 0 ? 304 : 370, frameCount: 400 },
        sourceFrameLabels: ['后段表情'], omissionReason: options.directoryFor.offset === 0 ? 'graphic-cover' : 'catalog-limit' }],
    } }));
    try {
      await act(async () => root.render(createElement(FlaOmittedCatalogDetails, { count: 66, sessionId })));
      expect(client.catalog).not.toHaveBeenCalled();
      const details = host.querySelector('details')!;
      await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')); });
      expect(client.catalog).toHaveBeenCalledWith(sessionId, { includeAuthoredStates: true, directoryFor: { search: '', offset: 0, onlyOmitted: true } });
      expect(host.textContent).toContain('角色姿势 · 第 305 帧（后段表情） · 未检查：长元件按封面列出');
      const next = [...host.querySelectorAll('button')].find(button => button.textContent === '下一页')!;
      await act(async () => next.click());
      expect(client.catalog).toHaveBeenLastCalledWith(sessionId, { includeAuthoredStates: true, directoryFor: { search: '', offset: 64, onlyOmitted: true } });
      expect(host.textContent).toContain('第 371 帧（后段表情） · 未检查：超出本次检查数量上限');
      expect(client.preview).not.toHaveBeenCalled();
      expect(client.commit).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); host.remove(); }
  });
});
