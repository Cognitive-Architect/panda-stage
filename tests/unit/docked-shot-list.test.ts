// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject, ShotService } from '../../src/domain';
import { ResourceActivityDock } from '../../src/renderer/shell/ResourceActivityDock';
import { ShotManager } from '../../src/renderer/features/shots/ShotManager';
import { ShotThumbnailPlaceholder } from '../../src/renderer/features/shots/ShotThumbnailPlaceholder';
import * as thumbnail from '../../src/renderer/features/shots/shotThumbnail';

describe('#1554 actual docked Shot consumer', () => {
  it.each([false, true])('exposes the authored Shot list and actions through the resource tab (empty=%s)', async (empty) => {
    const demo = migrateProject(exampleProject);
    const project = empty ? { ...demo, shots: [] } : demo;
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      await act(async () => root.render(createElement(ResourceActivityDock, {
        snapshot: { project, projectRoot: 'D:/issue1554', dirty: false, revision: 0 },
      })));
      const tab = host.querySelector<HTMLButtonElement>('[data-activity="shots"]')!;
      expect(tab).not.toBeNull();
      await act(async () => tab.click());
      expect(host.querySelectorAll('[data-testid="shot-manager"]')).toHaveLength(1);
      expect(host.querySelector('[data-testid="resource-primary-action"]')?.getAttribute('aria-label')).toBe('新建镜头');
      expect(host.querySelector('[data-testid="resource-shot-from-template"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="resource-shot-auto-scene"]')).not.toBeNull();
      if (empty) {
        expect(host.querySelector('[data-testid="shot-list-empty"]')?.textContent).toBe('暂无镜头，点击 + 新建');
      } else {
        expect(host.querySelector('[aria-label="更多镜头操作"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="shot-inline-name-trigger"]')?.getAttribute('title')).toBe(project.shots[0]!.name);
        expect(host.querySelector('[data-testid="shot-inline-duration-trigger"]')?.textContent).toBe('3s');
        expect(host.querySelector('[data-thumbnail-compact="true"]')).not.toBeNull();
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it('waits until a shot row enters view before evaluating its composition', async () => {
    const project = migrateProject(exampleProject);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const setVisible = new Map<Element, (visible: boolean) => void>();
    const evaluate = vi.spyOn(thumbnail, 'shotThumbnailFingerprint');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly notify: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(row: Element) {
        setVisible.set(row, isIntersecting => this.notify([{ isIntersecting }]));
      }
      disconnect() {}
    });
    try {
      const render = (revision: number) => root.render(createElement(ShotManager, {
        snapshot: { project: { ...project }, projectRoot: 'D:/shot-row-visibility', dirty: false, revision },
      }));
      await act(async () => render(0));
      const row = host.querySelector('.shot-list-item')!;
      const visible = setVisible.get(row)!;
      expect(evaluate).not.toHaveBeenCalled();
      await act(async () => visible(true));
      expect(evaluate).toHaveBeenCalled();
      await act(async () => visible(false));
      evaluate.mockClear();
      await act(async () => render(1));
      expect(evaluate).not.toHaveBeenCalled();
      expect(row.querySelector('[data-shot-thumbnail]')?.getAttribute('aria-label')).toContain('等待显示');
      await act(async () => visible(true));
      expect(evaluate).toHaveBeenCalled();
    } finally {
      evaluate.mockRestore();
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it('keeps one row and reserved action slot per formal shot including a long name and an empty preview', () => {
    let project = migrateProject(exampleProject);
    const service = new ShotService();
    project = service.create(project, { name: '很长的镜头名称，需要省略但必须能取到全文', durationMs: 500 });
    const markup = renderToStaticMarkup(createElement(ShotManager, {
      hideHeading: true,
      snapshot: { project, projectRoot: 'D:\\issue1554', dirty: false, revision: 0 },
    }));
    expect(markup.match(/data-testid="shot-action-slot"/gu)).toHaveLength(project.shots.length);
    expect(markup.match(/class="shot-list-item-order"/gu)).toHaveLength(project.shots.length);
    for (const shot of project.shots) expect(markup).toContain(`data-shot-id="${shot.id}"`);
    expect(markup).toContain('title="很长的镜头名称，需要省略但必须能取到全文"');
    expect(markup).toContain('data-thumbnail-status="empty"');
  });

  it.each(['loading', 'empty', 'missing', 'error'] as const)('preserves %s feedback but suppresses only the compact preview index', status => {
    const props = { index: 6, name: 'Preview', status, message: `实际状态 ${status}` };
    const compact = renderToStaticMarkup(createElement(ShotThumbnailPlaceholder, { ...props, showIndex: false }));
    const otherConsumer = renderToStaticMarkup(createElement(ShotThumbnailPlaceholder, props));
    expect(compact).not.toContain('>07</span>');
    expect(otherConsumer).toContain('>07</span>');
    expect(compact).toContain('<svg');
    expect(compact).toContain(`title="实际状态 ${status}"`);
    expect(compact).toContain(`data-thumbnail-status="${status}"`);
    expect(compact).toContain(`实际状态 ${status}</span>`);
  });
});
