import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import {
  nextAvailableShotName,
  ShotList,
} from '../../src/renderer/features/shots/ShotList';
import { ShotManager } from '../../src/renderer/features/shots/ShotManager';

const noop = () => undefined;

describe('shot management components', () => {
  it('renders selection, drag ordering, duration, total duration, and save actions', () => {
    const project = migrateProject(exampleProject);
    const markup = renderToStaticMarkup(
      createElement(ShotManager, {
        snapshot: {
          projectRoot: 'D:\\镜头 项目.pandastage',
          project,
          dirty: true,
          revision: 3,
        },
      }),
    );

    expect(markup).toContain('镜头管理');
    expect(markup).toContain('拖拽排序');
    expect(markup).toContain('总时长 3000ms');
    expect(markup).not.toMatch(/<button[^>]*>保存整个项目/u);
    expect(markup).toContain('aria-label="更多镜头操作"');
    expect(markup).not.toContain('画布预览将在后续版本提供');
    expect(markup).not.toContain('时间轴编辑器');
  });

  it('renders an explicit empty-project creation path', () => {
    const project = migrateProject({
      ...exampleProject,
      shots: [],
    });
    const markup = renderToStaticMarkup(
      createElement(ShotList, {
        selectedShotId: null,
        shots: project.shots,
        objectCommandsFor: () => [],
        onSelect: noop,
      }),
    );

    expect(markup).toContain('暂无镜头，点击 + 新建');
    expect(markup).not.toContain('先新建一个，我们从第一幕开始。');
    expect(markup).toContain('0 个镜头');
    expect(markup).not.toContain('/5 验收样例');
  });

  it('derives an available default name from each current project', () => {
    expect(nextAvailableShotName([])).toBe('镜头 1');
    expect(
      nextAvailableShotName([
        { name: 'Opening' },
        { name: '镜头 3' },
      ]),
    ).toBe('镜头 4');
    expect(
      nextAvailableShotName([
        { name: '镜头 2' },
        { name: '镜头 3' },
      ]),
    ).toBe('镜头 4');
  });
});
