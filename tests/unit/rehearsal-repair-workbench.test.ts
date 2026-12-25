// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { RehearsalWorkbench } from '../../src/renderer/shell/RehearsalWorkbench';
import { createDirectorReceiptChecks } from '../../src/renderer/shell/directorReceiptChecks';
import type { FootContactRehearsalControls } from '../../src/renderer/shell/FootContactRehearsalControls';
import { buildProject, IDS } from './domain/testProject';

// Exercise the previously authorized non-durable continuous-repair UI route
// without removing the current durable budget default from the native picker.
vi.mock('../../src/renderer/shell/FootContactRehearsalControls', () => ({
  FootContactRehearsalControls: ({ shot, startRepair }: Parameters<typeof FootContactRehearsalControls>[0]) =>
    createElement('button', { onClick: () => {
      const markerId = crypto.randomUUID(), sourceEventId = crypto.randomUUID(), footBoneId = crypto.randomUUID();
      startRepair({ shotId: shot.id, layerId: IDS.layerChar, markerId, sourceEventId, footBoneId,
        range: { startFrame: 5, endFrame: 15 }, tier: 'continuous', maxAttempts: 4, maxElapsedMs: 60_000, maxCostMinor: 0,
        alternate: { layerId: IDS.layerBg, markId: crypto.randomUUID() } },
      { name: 'foot-contact.rehearse', shotId: shot.id, markerId, sourceEventId, footBoneId, delayFrames: 0, heelLiftDeg: 10 });
    } }, '开启已有连续复查'),
}));

it.each(['first-fails', 'last-fails', 'response-lost'] as const)('keeps each cause and its confirmed cumulative count (%s)', async scenario => {
  const lastFails = scenario === 'last-fails';
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject(), setId = crypto.randomUUID();
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: 1 };
  const original = { id: crypto.randomUUID(), label: '原版', changed: 0, version: 1 };
  const success = { id: crypto.randomUUID(), label: lastFails ? '校地面' : '换支点', changed: 1, version: 1 };
  const error = { ok: false, code: 'INVALID_REQUEST', message: '此次支点无法试修' };
  const good = { ok: true, data: { status: 'repair-candidate', attempts: 1, candidate: success } };
  const rehearsal = vi.fn(async (command: { name: string; action?: Record<string, unknown> }) => {
    if (command.name === 'query') return { ok: true, data: { session } };
    const action = command.action;
    if (action?.kind === 'list-drafts') return { ok: true, data: { summaries: [], total: 0 } };
    if (action?.kind === 'repair-start') return { ok: true, data: { setId, candidates: [original], attempts: 0 } };
    if (action?.kind === 'repair-batch' && scenario === 'response-lost') throw Error('连接中断');
    if (action?.kind === 'compare') return { ok: true, data: { baseRevision: 1, currentRevision: 1,
      repairStatus: { attempts: 1, candidates: [original, success] } } };
    if (action?.kind === 'repair-batch' && Array.isArray(action.items) && action.items.length === 1) {
      const item = action.items[0] as { setId: string; attempt: { cause: string } };
      return { ok: true, data: { status: 'repair-batch', items: [
        { setId: item.setId, cause: item.attempt.cause, attempts: 1,
          result: { ok: false, code: 'INVALID_REQUEST', message: '仍不可试修' } },
      ] } };
    }
    if (action?.kind === 'repair-batch') return { ok: true, data: { status: 'repair-batch', items: [
      { setId, cause: 'ground', attempts: lastFails ? 1 : 0, result: lastFails ? good : error },
      { setId, cause: 'alternate-support', attempts: 1, result: lastFails ? error : good },
    ] } };
    throw Error('Unexpected request');
  });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal } });
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
  const click = (label: string) => act(async () => { expect(button(label)?.disabled).toBe(false); button(label).click(); });
  try {
    await act(async () => root.render(createElement(RehearsalWorkbench, {
      projectId: project.id, shot: project.shots[0]!, shots: project.shots, assets: project.assets, characters: project.characters,
      visible: true, revision: 1, onClose: vi.fn(), receiptChecks: createDirectorReceiptChecks(session.instanceId),
    })));
    await click('开启已有连续复查'); await click('同时试修两种原因');
    const repair = host.querySelector('[aria-label="单次脚部复查"]')!;
    if (scenario === 'response-lost') {
      expect(repair.textContent).toContain('至少 0/4 次本地试修（最新计次待核对）');
      expect(repair.textContent).toContain('连接中断');
      expect(button('同时试修两种原因')).toBeUndefined();
      await click('核对当前计次与候选');
      expect(repair.textContent).toContain('1/4 次本地试修');
      expect(host.querySelector('[aria-label="当前候选"]')?.textContent).toContain(success.label);
      expect(button('同时试修两种原因')).toBeUndefined();
      expect(button('试校地面').disabled).toBe(true);
      expect(button('试换支点').disabled).toBe(true);
      expect(rehearsal.mock.calls.filter(([call]) => call.action?.kind === 'repair-batch')).toHaveLength(1);
      return;
    }
    expect(repair.textContent).toContain('1/4 次本地试修');
    expect(repair.textContent).toContain(lastFails ? '试换支点：此次支点无法试修' : '试校地面：此次支点无法试修');
    expect(host.querySelector('[aria-label="当前候选"]')?.textContent).toContain(success.label);
    expect(host.querySelector('[aria-label="当前候选"]')?.textContent).toContain(original.label);
    expect(button(lastFails ? '试校地面' : '试换支点').disabled).toBe(true);
    await click('仅重试未完成原因');
    expect(rehearsal.mock.calls.filter(([call]) => call.action?.kind === 'repair-batch')).toHaveLength(2);
    expect(rehearsal).toHaveBeenCalledWith(expect.objectContaining({ action: expect.objectContaining({
      kind: 'repair-batch', items: [{ setId, attempt: expect.objectContaining({ cause: lastFails ? 'alternate-support' : 'ground' }) }],
    }) }));
    expect(repair.textContent).toContain('1/4 次本地试修');
    expect(repair.textContent).toContain(lastFails ? '试换支点：仍不可试修' : '试校地面：仍不可试修');
    expect(repair.textContent).not.toContain('结果未知');
    if (lastFails) {
      const input = repair.querySelector<HTMLInputElement>('input[type=number]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '3');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(button('试校地面').disabled).toBe(false);
      await click('试校地面');
      expect(rehearsal).toHaveBeenCalledWith(expect.objectContaining({ action: expect.objectContaining({
        kind: 'repair-batch', items: [{ setId, attempt: expect.objectContaining({ cause: 'ground', groundLocalYOffset: 3 }) }],
      }) }));
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '0');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(button('试校地面').disabled).toBe(true);
    }
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
