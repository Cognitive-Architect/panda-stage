// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalActorTrials } from '../../src/renderer/features/assets/ArsenalActorTrials';
import type { FlaLibraryOperation, FlaLibraryResult } from '../../src/shared/fla-library-api';

it('separates native trial and old-version failure, records explicit feedback for the current symbol only', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const candidate = { relativePath: 'actor.fla', libraryItemName: 'Actor/Back', sourceVersion: 'v2', code: 'ABCDE123' };
  const source = { relativePath: candidate.relativePath, libraryItemName: candidate.libraryItemName, sourceVersion: candidate.sourceVersion };
  type Report = Extract<FlaLibraryResult, { kind: 'actor-trials' }>;
  const current: Report['items'][number] = { id: '00000000-0000-4000-8000-000000000001', jobId: '00000000-0000-4000-8000-000000000002',
    previewId: '00000000-0000-4000-8000-000000000003', sequenceId: '00000000-0000-4000-8000-000000000004',
    source, sourceDigest: 'a'.repeat(64), range: { startFrameIndex: 0, endFrameIndex: 2 }, recordedAt: 1,
    outcome: 'rendered', version: 'current', fps: 24, feedback: [] };
  const old = { ...current, id: '00000000-0000-4000-8000-000000000005', source: { ...source, sourceVersion: 'v1' },
    outcome: 'render-failed' as const, version: 'needs-recheck' as const };
  const invoke = vi.fn(async (operation: FlaLibraryOperation): Promise<FlaLibraryResult> => {
    if (operation.kind === 'shelf' && operation.action.type === 'actor-trial-feedback') current.feedback.push({
      note: operation.action.note, enteredBy: 'director', recordedAt: 2,
    });
    return { kind: 'actor-trials', items: [current, old], next: null };
  });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ArsenalActorTrials, { candidate, invoke, busy: false })));
    expect(host.textContent).toContain('当前版本 · 逐帧试播生成成功（未验收演出）');
    expect(host.textContent).toContain('旧版本 · 需复验 · 原生逐帧任务未通过');
    expect(host.querySelectorAll('form')).toHaveLength(1);
    host.querySelector<HTMLInputElement>('input[name=note]')!.value = '袖口仍需导演核对';
    await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'actor-trial-feedback',
      anchor: { ...source, archiveEntry: undefined }, id: current.id, note: '袖口仍需导演核对' } });
    expect(host.textContent).toContain('导演反馈（人工记录）：袖口仍需导演核对');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
