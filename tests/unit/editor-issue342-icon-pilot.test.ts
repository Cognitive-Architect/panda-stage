import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import {
  calculateViewportTransform,
  migrateProject,
} from '../../src/domain';
import { CanvasToolbar } from '../../src/renderer/features/canvas/CanvasToolbar';
import { ShotListItem } from '../../src/renderer/features/shots/ShotListItem';
import { readFileSync } from 'node:fs';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
}

const project = migrateProject(exampleProject);
const shot = project.shots[0]!;

describe('Issue #342 Lucide icon pilot', () => {
  it('keeps readable labels while adding decorative Lucide icons to shared chrome', () => {
    const bar = source('src/renderer/shell/WorkbenchCommandBar.tsx');

    for (const name of ['Play', 'Save', 'Download']) {
      expect(bar).toContain(name);
    }
    expect(bar).not.toContain('MoreHorizontal');
    expect(bar).toContain('<DecorativeIcon');
    expect(bar).not.toContain('⋯');
  });

  it('keeps Canvas zoom semantics and labels intact', () => {
    const markup = renderToStaticMarkup(
      createElement(CanvasToolbar, {
        mode: 'actual',
        point: null,
        transform: calculateViewportTransform(
          { width: 800, height: 600 },
          'actual',
        ),
      }),
    );
    const toolbar = source('src/renderer/features/canvas/CanvasToolbar.tsx');
    expect(markup).toContain('1:1 像素');
    expect(markup).toContain('100.0%');
    expect(markup).toContain('canvas-mode-feedback');
    expect(markup).toContain('canvas-pointer-coordinate');
    expect(toolbar).toContain('canvas-mode-feedback');
    expect(toolbar).toContain('canvas-mode-fit');
    expect(toolbar).toContain('canvas-mode-actual');
    expect(toolbar).toContain('DecorativeIcon');
  });

  it('keeps the Shot list sort and menu affordances accessible', () => {
    const shotItem = renderToStaticMarkup(
      createElement(ShotListItem, {
        index: 0,
        objectCommands: [],
        onSelect: () => undefined,
        selected: true,
        shot,
      }),
    );
    const dock = source('src/renderer/shell/ResourceActivityDock.tsx');
    const itemSource = source('src/renderer/features/shots/ShotListItem.tsx');

    expect(shotItem).toContain('拖拽排序');
    expect(shotItem).toContain('aria-hidden="true"');
    expect(shotItem).not.toContain('⋮⋮');
    expect(shotItem).toContain('aria-label="更多镜头操作"');
    expect(itemSource).toContain('GripVertical');
    expect(dock).toContain('CirclePlus');
    expect(dock).toContain("label: '新建镜头'");
  });

  it('defines shared command and tab icon sizes with separate hit targets', () => {
    const primitives = source('src/renderer/styles/primitives.css');
    const styles = source('src/renderer/styles.css');

    expect(primitives).toContain('.ui-icon-label');
    expect(primitives).toContain('width: 16px;');
    expect(primitives).toContain('.ui-icon-tab');
    expect(primitives).toContain('width: 20px;');
    expect(primitives).toContain('min-height: var(--ui-touch-icon);');
    expect(styles).toContain('.shot-drag-handle');
    expect(styles).toContain('min-height: 26px;');
  });
});
