import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { ShotList } from '../../src/renderer/features/shots/ShotList';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

const noop = () => undefined;

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

function emptyProject() {
  return migrateProject({
    ...exampleProject,
    shots: [],
  });
}

describe('Docked Shot empty state and errors', () => {
  it('renders a compact empty state without decorative storyboard filler', () => {
    const project = emptyProject();
    const markup = renderToStaticMarkup(
      createElement(ShotList, {
        objectCommandsFor: () => [],
        onSelect: noop,
        selectedShotId: null,
        shots: project.shots,
      }),
    );

    expect(markup).toContain('data-testid="shot-list-empty"');
    expect(markup).toContain('暂无镜头，点击 + 新建');
    expect(markup).not.toContain('shot-empty-storyboard');
    expect(markup).not.toContain('先新建一个，我们从第一幕开始。');
  });

  it('keeps visible Shot success quiet without silencing errors or the empty state', () => {
    const manager = source('src/renderer/features/shots/ShotManager.tsx');
    const styles = source('src/renderer/styles.css');

    expect(manager).toMatch(
      /const mutate[\s\S]*?const next = action\(\);\s+setStatus\(''\);\s+return next;/u,
    );
    expect(manager).toContain(
      'error instanceof ShotServiceError || error instanceof Error',
    );
    expect(manager).toContain("const [status, setStatus] = useState('');");
    expect(manager).toContain('{status ? (');
    expect(manager).toContain('className="shot-manager-status"');
    expect(manager).not.toContain('项目尚未保存');
    expect(manager).not.toContain('镜头名称已更新');
    expect(manager).not.toContain('镜头顺序已写回项目');
    expect(manager).not.toContain('最后一个镜头已移除，请创建新镜头。');
    expect(styles).toContain(
      "@import './styles/features/shots/s18-01--compact-shot-list.css';",
    );
  });
});
