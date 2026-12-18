// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProductionFeedbackComparison } from '../../src/renderer/shell/ProductionFeedbackComparison';

const projectId = '9a1d4ac1-4071-4b84-8ee0-b6f2feba5aab';
const sessionId = '63b0703e-89f8-4354-82db-fe72807a86a2';
const earlier = 'cea0518c-40d2-4d9b-9706-37c59160f0d1';
const current = 'b03b980e-a4df-47a7-9059-ae76aa908a09';
const record = {
  status: 'completed', formal: { reportedUnitCount: 2, copyReceiptObservedMs: null,
    audioExportReceiptObservedMs: 2400, verifiedMediaCount: 1, exports: [{ renderedFrames: 0, encoderInputFrames: 24 }] },
  reported: { firstContinuousLookMs: null, manualMs: null, waitElapsedMs: null,
    externalRoundTrips: null, visibleTokens: null, directorNotes: null, cost: null },
};

it('queries only the formal two-operation feedback on the displayed project instance and clears stale results', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rootNode = document.createElement('div');
  document.body.append(rootNode);
  const root = createRoot(rootNode);
  let instanceId = 5;
  const send = vi.fn(async (input: { name: string }) => input.name === 'query'
    ? { ok: true, data: { session: { sessionId, projectId, instanceId } } }
    : { ok: true, data: { comparison: { earlier: record, current: record,
      steps: { onlyInEarlier: ['prep'], onlyInCurrent: [] } } } });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  try {
    await act(async () => root.render(createElement(ProductionFeedbackComparison, { projectId, instanceId: 5 })));
    const ui = [...rootNode.querySelectorAll<HTMLInputElement>('input')];
    const input = async (node: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
      node.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await input(ui[0]!, earlier);
    await input(ui[1]!, current);
    await act(async () => rootNode.querySelector('button')!.click());
    expect(send.mock.lastCall?.[0]).toMatchObject({
      name: 'production.status', view: 'feedback', session: { sessionId, projectId, instanceId: 5 },
      operationId: current, compare: { operationId: earlier },
    });
    expect(rootNode.textContent).toContain('2.40 秒');
    expect(rootNode.textContent).toContain('未知');
    expect(rootNode.textContent).toContain('只在上次：prep');
    instanceId = 6;
    await input(ui[1]!, 'e061b7f3-6a56-4af5-8d2c-84cde1d89543');
    expect(rootNode.textContent).not.toContain('只在上次：prep');
    await act(async () => rootNode.querySelector('button')!.click());
    expect(send.mock.calls.filter(([params]) => params.name === 'production.status')).toHaveLength(1);
    expect(rootNode.textContent).toContain('工程已切换');
  } finally {
    await act(async () => root.unmount());
    rootNode.remove();
    vi.unstubAllGlobals();
  }
});
