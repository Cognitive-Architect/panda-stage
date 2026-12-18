// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { DesktopDirectorCommandSchema } from '../../src/shared/desktop-automation-director-api';
import type { DesktopAutomationResult } from '../../src/shared/desktop-automation-api';
import { createDirectorReceiptChecks } from '../../src/renderer/shell/directorReceiptChecks';
import { DirectorSelectionHistory } from '../../src/renderer/shell/DirectorSelectionHistory';

type Command = z.infer<typeof DesktopDirectorCommandSchema>;

it('drops a previous confirmation on failed record switch, page change and a late preview of another Shot scope', async () => {
  const shotId = crypto.randomUUID();
  const secondShotId = crypto.randomUUID();
  const a = crypto.randomUUID(), b = crypto.randomUUID();
  const session = { projectId: crypto.randomUUID(), sessionId: crypto.randomUUID(), instanceId: 2 };
  const rows = [{ reviewId: a, title: '记录甲' }, { reviewId: b, title: '记录乙' }].map(review =>
    ({ ...review, shotIds: [shotId, secondShotId], status: 'recorded' }));
  const preview = (reviewId: string): DesktopAutomationResult => ({ ok: true, data: {
    status: 'preview', revision: 4, reviewId, selections: [], conflicts: [], wouldChange: true,
  } });
  let settleLate: ((result: DesktopAutomationResult) => void) | undefined;
  let late = false;
  const send = vi.fn(async ({ action }: Command): Promise<DesktopAutomationResult> => {
    if (action.kind === 'list') {
      if (action.afterReviewId) return { ok: false, code: 'UNAVAILABLE', message: '翻页失败' };
      return { ok: true, data: { reviews: rows, nextReviewId: b } };
    }
    if (action.kind !== 'reverse' || !action.preview) throw new Error('Unexpected edit');
    if (late) return new Promise(resolve => { settleLate = resolve; });
    return action.reviewId === a ? preview(a) : { ok: false, code: 'UNAVAILABLE', message: '乙预览失败' };
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  const receiptChecks = createDirectorReceiptChecks(session.instanceId);
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (active = shotId) => root.render(createElement(DirectorSelectionHistory, { session, receiptChecks, revision: 4, shotId: active, blocked: false }));
  const buttons = (text: string) => [...host.querySelectorAll('button')].filter(button => button.textContent === text);
  const click = async (label: string, index = 0) => { await act(async () => buttons(label)[index]!.click()); };
  try {
    await act(async () => render());
    await click('采纳历史');
    await click('预览撤回');
    expect(buttons('确认撤回')).toHaveLength(1);
    await click('预览撤回', 1);
    expect(host.textContent).toContain('乙预览失败');
    expect(buttons('确认撤回')).toHaveLength(0);

    await click('预览撤回');
    expect(buttons('确认撤回')).toHaveLength(1);
    await click('下一页');
    expect(host.textContent).toContain('翻页失败');
    expect(buttons('确认撤回')).toHaveLength(0);

    await click('首页');
    late = true;
    await click('预览撤回');
    expect(settleLate).toBeDefined();
    await act(async () => render(secondShotId));
    await act(async () => render());
    await act(async () => settleLate!(preview(a)));
    expect(buttons('确认撤回')).toHaveLength(0);
    expect(send.mock.calls.every(([command]) => command.action.kind === 'list' ||
      (command.action.kind === 'reverse' && command.action.preview))).toBe(true);
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});

it.each([
  { result: { ok: false, code: 'NOT_FOUND', message: 'No receipt' } as const, notice: '请重新预览' },
  { result: { ok: true, data: { status: 'reversed', changed: false } } as const, notice: '没有生成回执' },
  { result: { ok: true, data: { status: 'reversed', changed: false, directorReviewStatus: 'recorded' } } as const,
    notice: '已找到本次操作的回执' },
])('rechecks an uncertain write with the original operation ID in receipt-only mode ($notice)', async ({ result, notice }) => {
  const shotId = crypto.randomUUID(), reviewId = crypto.randomUUID();
  const session = { projectId: crypto.randomUUID(), sessionId: crypto.randomUUID(), instanceId: 3 };
  const send = vi.fn(async ({ action, expectedRevision }: Command): Promise<DesktopAutomationResult> => {
    if (action.kind === 'list') return { ok: true, data: { reviews: [{ reviewId, shotIds: [shotId], status: 'recorded' }] } };
    if (action.kind === 'reverse' && action.preview) return { ok: true, data: {
      status: 'preview', revision: expectedRevision, reviewId, selections: [], conflicts: [], wouldChange: true,
    } };
    if (action.kind === 'reverse' && action.receiptOnly) return result;
    return { ok: false, code: 'UNAVAILABLE', message: '连接未能建立' };
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  const receiptChecks = createDirectorReceiptChecks(session.instanceId);
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (revision: number) => root.render(createElement(DirectorSelectionHistory, { session, receiptChecks, revision, shotId, blocked: false }));
  const click = async (label: string) => {
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === label)!.click());
  };
  try {
    await act(async () => render(4));
    await click('采纳历史');
    await click('预览撤回');
    await click('确认撤回');
    const original = send.mock.lastCall![0];
    expect(original.action).toMatchObject({ operationId: expect.any(String), preview: false });
    await act(async () => render(5));
    await click('补查本次回执');
    expect(send.mock.calls.map(([command]) => command).filter(command =>
      command.action.kind === 'reverse' && !command.action.preview)).toEqual([
      original, { ...original, action: { ...original.action, receiptOnly: true } },
    ]);
    expect(host.textContent).toContain(notice);
    expect(host.textContent).not.toContain('确认撤回');
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});
