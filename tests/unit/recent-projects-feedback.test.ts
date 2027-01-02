// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RecentProjectsPanel,
  type RecentProjectOpenResult,
} from '../../src/renderer/features/welcome/RecentProjectsPanel';

let container: HTMLDivElement;
let root: Root;

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const entries = [
  {
    projectId: '11111111-1111-4111-8111-111111111111',
    projectName: 'Episode',
    projectRoot: 'D:/projects/Episode.pandastage',
    lastOpenedAt: '2026-12-15T04:00:00.000Z',
    status: 'available' as const,
  },
];

async function mount(
  onOpenProject: (root: string, id: string) => Promise<Record<string, unknown>>,
  list: () => Promise<unknown> = vi.fn(async () => ({ ok: true, entries })),
  cleanup?: ReturnType<typeof vi.fn>,
) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('pandaStage', {
    recentProjects: {
      list, cleanup,
      remove: vi.fn(async () => ({ ok: true, entries: [] })),
      relocate: vi.fn(async () => ({ ok: true, status: 'cancelled' })),
    },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(RecentProjectsPanel, {
      onOpenProject: onOpenProject as (root: string, id: string) => Promise<RecentProjectOpenResult>,
      refreshToken: 0,
    }));
  });
}

function openButton(): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>('[data-task4-core="recent-open"]')!;
}

function statusText(): string {
  return document.querySelector('[data-testid="recent-projects-status"]')?.textContent ?? '';
}

describe('RecentProjectsPanel truthful feedback and menu entry', () => {
  it('reports cancelled and blocked opens without pretending success', async () => {
    const results: RecentProjectOpenResult[] = [
      { status: 'cancelled' },
      { status: 'blocked', message: '正在导出视频，完成或取消后再打开项目。' },
      { status: 'opened' },
    ];
    const onOpen = vi.fn(async () => {
      const next = results.shift()!;
      return next as unknown as Record<string, unknown>;
    });
    await mount(onOpen);

    await act(async () => { openButton().click(); });
    expect(statusText()).toBe('已取消打开“Episode”。');

    await act(async () => { openButton().click(); });
    expect(statusText()).toBe('正在导出视频，完成或取消后再打开项目。');

    await act(async () => { openButton().click(); });
    expect(statusText()).toBe('已打开“Episode”。');
  });

  it('keeps failures as failures and uses the shared Radix dropdown for maintenance', async () => {
    await mount(async () => {
      throw new Error('项目文件损坏');
    });
    await act(async () => { openButton().click(); });
    expect(statusText()).toContain('项目文件损坏');

    const source = readFileSync(
      'src/renderer/features/welcome/RecentProjectsPanel.tsx',
      'utf8',
    );
    expect(source).toContain("import * as DropdownMenu from '@radix-ui/react-dropdown-menu'");
    expect(source).toContain('<DropdownMenu.Portal>');
    expect(source).toContain('<DropdownMenu.Content');
    expect(source).not.toContain('role="menu"');
    expect(source).not.toContain('openMenuRoot');
  });
});

it('shows known records first and probes only visible cards without waiting for offline siblings', async () => {
  let deliver!: (rows: { target: Element; isIntersecting: boolean }[]) => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof deliver) { deliver = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const known = [entries[0]!, { ...entries[0]!, projectRoot: 'D:/offline.pandastage' }];
  const list = vi.fn(async (request?: { scope: 'known' | { projectRoot: string } }) => {
    if (request?.scope === 'known') return { ok: true, entries: known.map(item => ({ ...item, status: 'checking' })) };
    if (request?.scope.projectRoot === known[1]!.projectRoot) return new Promise<never>(() => {});
    return { ok: true, entries };
  });
  await mount(vi.fn(), list);
  const cards = container.querySelectorAll('.recent-project-card');
  expect(list).toHaveBeenCalledTimes(1);
  expect(cards[1]!.textContent).toContain('D:/offline.pandastage');
  await act(async () => deliver([{ target: cards[1]!, isIntersecting: true }, { target: cards[0]!, isIntersecting: false }]));
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => deliver([{ target: cards[0]!, isIntersecting: true }]));
  expect(cards[0]!.getAttribute('data-project-status')).toBe('available');
  expect(cards[1]!.getAttribute('data-project-status')).toBe('checking');
});

it('opens shared confirmation and applies only the original cleanup plan on acceptance', async () => {
  const approval = '11111111-1111-4111-8111-111111111112';
  const cleanup = vi.fn().mockResolvedValue({ removed: 0, plan: { count: 1, approval } });
  await mount(vi.fn(), undefined, cleanup);
  const launch = async () => {
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="recent-project-more"]')!;
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })); });
    const item = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(row => row.textContent?.includes('整理旧结构'));
    await act(async () => { item!.click(); });
    expect(document.body.textContent).toContain('将永久删除 1 个');
  };
  const choose = async (label: string) => {
    const button = [...document.querySelectorAll('button')].find(row => row.textContent === label)!;
    await act(async () => { button.click(); });
  };
  await launch();
  await choose('取消');
  expect(cleanup).toHaveBeenCalledTimes(1);
  await launch();
  cleanup.mockResolvedValue({ removed: 1 });
  await choose('永久删除');
  expect(cleanup).toHaveBeenLastCalledWith({ approval, projectRoot: entries[0]!.projectRoot, expectedProjectId: entries[0]!.projectId });
  expect(statusText()).toContain('已整理 1 个');
});

it('lets an invalid recent card request recovery with its remembered identity', async () => {
  const onOpen = vi.fn(async () => ({ status: 'cancelled' }));
  const entry = { ...entries[0]!, status: 'invalid' };
  await mount(onOpen, async () => ({ ok: true, entries: [entry] }));
  expect(openButton()?.textContent).toBe('查找恢复稿');
  await act(async () => openButton().click());
  expect(onOpen).toHaveBeenCalledWith(entry.projectRoot, entry.projectId, expect.objectContaining({ signal: expect.anything() }));
  expect(statusText()).toBe('已取消打开“Episode”。');
});

it('cancels a slow read and ignores its late result after retry', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const onOpen = vi.fn().mockImplementationOnce(async () => {
    await waiting;
    return { status: 'blocked', message: 'stale' };
  }).mockResolvedValue({ status: 'opened' });
  await mount(onOpen);
  await act(async () => openButton().click());
  expect(openButton().textContent).toBe('取消打开');
  await act(async () => openButton().click());
  expect(onOpen.mock.calls[0]![2].signal.aborted).toBe(true);
  await act(async () => openButton().click());
  await act(async () => release());
  expect(statusText()).toBe('已打开“Episode”。');
});
