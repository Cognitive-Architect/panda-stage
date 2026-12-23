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

it('sends explicit notes for each selected run and keeps a cleared field unknown', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const session = { sessionId, projectId, instanceId: 5 };
  const send = vi.fn(async (input: { name: string }) => input.name === 'query'
    ? { ok: true, data: { session } }
    : { ok: true, data: { comparison: { earlier: record, current: record, steps: null } } });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  const field = (scope: ParentNode, title: string) => [...scope.querySelectorAll('label')]
    .find(item => item.textContent?.startsWith(title))!.querySelector('input,select')!;
  const write = async (control: Element, value: string) => act(async () => {
    if (control instanceof HTMLSelectElement) {
      control.value = value;
      control.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(control, value);
      control.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  try {
    await act(async () => root.render(createElement(ProductionFeedbackComparison, { projectId, instanceId: 5 })));
    await write(field(host, '上次操作编号'), earlier);
    await write(field(host, '这次操作编号'), current);
    const [previous, next] = [...host.querySelectorAll('fieldset')];
    await write(field(previous!, '等待区间'), '6–2');
    await act(async () => host.querySelector('button')!.click());
    expect(host.querySelector('[role=alert]')?.textContent).toBe('上次补记：等待结束时间须晚于起点。');
    expect((field(previous!, '等待区间') as HTMLInputElement).value).toBe('6–2');
    expect(send).not.toHaveBeenCalled();
    await write(field(previous!, '等待区间'), '；;');
    await write(field(next!, '费用金额'), '1.25');
    await write(field(next!, '费用币种'), 'CN');
    await act(async () => host.querySelector('button')!.click());
    expect(host.querySelector('[role=alert]')?.textContent).toBe('这次补记：费用币种须为三个字母，例如 CNY。');
    expect((field(next!, '费用币种') as HTMLInputElement).value).toBe('CN');
    expect(send).not.toHaveBeenCalled();
    await write(field(next!, '费用币种'), 'CNY');
    await write(field(previous!, '人工用时'), '0');
    await act(async () => host.querySelector('button')!.click());
    expect(send.mock.lastCall?.[0]).toMatchObject({ compare: { earlierNotes: { manualMs: 0 } } });
    expect(send.mock.lastCall?.[0]).not.toHaveProperty(['compare', 'earlierNotes', 'waiting']);
    await write(field(next!, '费用金额'), '');
    await write(field(next!, '费用币种'), '');
    await write(field(previous!, '首次连续看片'), '3.5');
    await write(field(previous!, '人工用时'), '0');
    await write(field(previous!, '等待区间'), '2–6；4-8');
    await write(field(previous!, '外部往返次数'), '2');
    await write(field(previous!, '可见 Token'), '98');
    await write(field(previous!, '费用金额'), '1.25');
    await write(field(previous!, '费用币种'), 'cny');
    await write(field(previous!, '费用依据'), 'recorded');
    await write(field(next!, '导演意见'), '保留收势');
    await act(async () => host.querySelector('button')!.click());
    expect(send.mock.lastCall?.[0]).toMatchObject({ name: 'production.status', compare: {
      operationId: earlier, earlierNotes: { firstContinuousLookMs: 3500, manualMs: 0,
        waiting: [{ startMs: 2000, endMs: 6000 }, { startMs: 4000, endMs: 8000 }],
        externalRoundTrips: 2, visibleTokens: 98, cost: { amount: 1.25, currency: 'CNY', basis: 'recorded' } },
      currentNotes: { directorNotes: '保留收势' },
    } });
    expect(host.textContent).toContain('提交后收到有音轨交付回执');
    await write(field(host, '上次操作编号'), 'e061b7f3-6a56-4af5-8d2c-84cde1d89543');
    await act(async () => host.querySelector('button')!.click());
    expect(send.mock.lastCall?.[0]).toMatchObject({ compare: { currentNotes: { directorNotes: '保留收势' } } });
    expect(send.mock.lastCall?.[0]).not.toHaveProperty(['compare', 'earlierNotes']);
    await write(field(previous!, '人工用时'), '30');
    const batch = 'ac44d27f-ccde-4596-a011-479c65941402';
    await write(field(host, '批次编号'), batch);
    await act(async () => host.querySelector('button')!.click());
    expect(send.mock.lastCall?.[0]).toMatchObject({ generation: batch });
    expect(send.mock.lastCall?.[0]).not.toHaveProperty(['compare', 'earlierNotes']);
    expect(send.mock.lastCall?.[0]).not.toHaveProperty(['compare', 'currentNotes']);
    expect((field(previous!, '人工用时') as HTMLInputElement).value).toBe('');
    expect((field(next!, '导演意见') as HTMLInputElement).value).toBe('');
    await write(field(next!, '导演意见'), '本批手修');
    await write(field(host, '批次编号'), batch + ' ');
    await act(async () => host.querySelector('button')!.click());
    expect(send.mock.lastCall?.[0]).toMatchObject({ generation: batch, compare: { currentNotes: { directorNotes: '本批手修' } } });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('ranks two explicitly saved private drafts without turning an unknown value into zero', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const session = { sessionId, projectId, instanceId: 5 };
  const source = { appVersion: '1.0.0', submittedRevision: 12, unitCount: 1, succeededUnitCount: 1 };
  let delayRank = false, releaseRank: (() => void) | undefined;
  const send = vi.fn(async (input: { name: string }) => {
    if (input.name === 'query') return { ok: true, data: { session } };
    if (delayRank) await new Promise<void>(resolve => { releaseRank = resolve; });
    return { ok: true, data: { ranking: {
      mechanical: [{ operationId: current, version: 1, source, cause: 'defect', outcome: 'still-observed',
        observed: '缺件', remaining: '核实', metrics: { repeatCount: 1, activeMinutes: null, errorCostMinutes: 25, potentialSavedMinutes: 20 },
        entry: { name: 'production.status', registered: true } }],
      creative: [{ operationId: earlier, version: 1, source, cause: 'creative-choice', outcome: 'unverified', observed: '审美', remaining: '' }],
      rankings: { repeatCount: { known: [current], unknown: [] }, activeMinutes: { known: [], unknown: [current] },
        errorCostMinutes: { known: [current], unknown: [] }, potentialSavedMinutes: { known: [current], unknown: [] } },
    } } };
  });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: send } });
  const write = async (index: number, value: string) => act(async () => {
    const control = host.querySelectorAll('input')[index]!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(control, value);
    control.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(ProductionFeedbackComparison, { projectId, instanceId: 5 })));
    await write(0, earlier); await write(1, current);
    await act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === '比较两份绕路私稿')!.click());
    expect(send.mock.lastCall?.[0]).toMatchObject({ name: 'production.feedback-draft', session, operationId: current,
      action: { kind: 'rank', otherOperationId: earlier } });
    const ranking = host.querySelector('[aria-label="绕路优先级"]')!;
    expect(ranking.textContent).toContain('未知：这次');
    expect(ranking.textContent).toContain('这次 25 分钟');
    expect(ranking.textContent).toContain('主动审美选择不计入机械负担：上次');
    expect(ranking.textContent).toContain('已登记，当前可用性需核对');
    await write(0, 'e061b7f3-6a56-4af5-8d2c-84cde1d89543');
    expect(host.querySelector('[aria-label="绕路优先级"]')).toBeNull();
    delayRank = true;
    await act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === '比较两份绕路私稿')!.click());
    const field = host.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '已纠正归因');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => releaseRank?.());
    expect(host.querySelector('[aria-label="绕路优先级"]')).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
