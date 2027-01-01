// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SupplementOrdersPanel } from '../../src/renderer/features/properties/SupplementOrdersPanel';
import { simulationAccount } from '../../src/main/services/supplement-quota';
import type { SupplementOrders } from '../../src/shared/supplement-order-api';
import { buildProject, IDS } from './domain/testProject';

it('requires a new explicit approval when the same preview switches service or price', async () => {
  const offered = simulationAccount().offers[1]!;
  const brief = { first:0,last:5,shotId:IDS.shot,purpose:'prop' as const,target:{kind:'new' as const},
    must:'白瓷碗',free:'',protect:[],references:[] };
  const reviewId = 'e'.repeat(64), grantId = crypto.randomUUID();
  const limits = { requests:1,images:1,minor:4 };
  const orders:SupplementOrders = {
    offers:[{ ...offered, provider:'images' }], account:{giftOnly:true,availableMicros:200000,pendingMicros:0,
      expiresAt:'2099-01-01T00:00:00.000Z',concurrentMicros:0}, jobs:[],
    grants:[{grantId,version:1,offer:offered,batchId:crypto.randomUUID(),brief,reviewId,limits,
      expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}],balances:[{grantId,available:limits}],
  };
  const submit = vi.fn<typeof window.pandaStage.assets.supplementShelf>(async () =>
    ({ ok: true as const, candidates: [], orders: structuredClone(orders) }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.stubGlobal('pandaStage',{assets:{supplementShelf:submit}});
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const refresh = async () => act(async () => {
    [...host.querySelectorAll('button')].find(node => node.textContent === '刷新原单')!.click();
  });
  let active = true;
  try {
    await act(async () => root.render(createElement(SupplementOrdersPanel,{
      shotId:IDS.shot,scope:{project:buildProject(),projectRoot:'test',openInstanceId:1,baseRevision:0},
      active:()=>active,restore:vi.fn(),current:{brief,data:{called:false,reviewId,prompt:'白瓷碗',images:[],additions:[],alternatives:[]}},
    })));
    await refresh();
    expect(host.textContent).toContain('确认授权此图文');
    expect(host.textContent).not.toContain('确认制作');
    expect(submit.mock.calls.at(-1)?.[0].action).toEqual({ kind: 'order', command: { kind: 'history' } });
    const approve = () => act(async () => {
      [...host.querySelectorAll('button')].find(node => node.textContent === '确认授权此图文')!.click();
    });
    const answer = (label: string) => act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(node => node.textContent === label)!.click();
    });
    await approve();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('白瓷碗');
    await answer('取消');
    expect(submit).toHaveBeenCalledTimes(1);
    await approve();
    active = false;
    await answer('确认实发授权');
    expect(submit).toHaveBeenCalledTimes(1);
    active = true;
    await approve();
    await answer('确认实发授权');
    expect(submit.mock.calls.at(-1)?.[0].action).toMatchObject({ kind: 'order', desktopApproval: true, command: { kind: 'authorize' } });
    orders.grants[0]!.offer = orders.offers[0]!;
    orders.balances[0]!.available = { requests: 0, images: 0, minor: 1 };
    await refresh();
    expect(host.textContent).toContain('余 0 次 · 0 张 · 1 美分');
    expect(host.textContent).toContain('确认授权此图文');
    expect(host.textContent).not.toContain('确认制作');
    await approve();
    const dialog = document.querySelector('[role="dialog"]')?.textContent;
    expect(dialog).toContain(orders.grants[0]!.batchId);
    expect(dialog).toContain('同批其他授权');
    expect(dialog).toContain('1 次 · 1 张 · 4 美分');
    await answer('取消');
    expect(submit.mock.calls.at(-1)?.[0].action).toEqual({ kind: 'order', command: { kind: 'history' } });
    await approve();
    await answer('确认实发授权');
    expect(submit.mock.calls.at(-1)?.[0].action).toMatchObject({ kind: 'order', desktopApproval: true, command: { kind: 'revise', grantId } });
    orders.grants[0]!.desktopApproved = true;
    orders.balances[0]!.available = limits;
    await refresh();
    expect(host.textContent).toContain('确认制作');
    orders.offers[0] = {...orders.offers[0]!,perImageMicros:42000};
    orders.account.giftOnly = false;
    await refresh();
    expect(host.textContent).toContain('确认授权此图文');
    expect(host.textContent).not.toContain('确认制作');
    await approve();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('尚未确认仅扣赠额，核实后才能制作');
    await answer('取消');
    orders.offers = [];
    await refresh();
    expect(host.textContent).toContain('撤回授权');
    expect(host.textContent).not.toContain('确认制作');
    expect(submit).toHaveBeenCalledTimes(7);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
