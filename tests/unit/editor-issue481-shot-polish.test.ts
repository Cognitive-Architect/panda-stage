import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { ShotCreateForm } from '../../src/renderer/features/shots/ShotCreateForm';
import { ShotList } from '../../src/renderer/features/shots/ShotList';

const noop = () => undefined;

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #481 Shot polish', () => {
  it('keeps the empty state compact and free of storyboard filler', () => {
    const project = migrateProject({
      ...exampleProject,
      shots: [],
    });
    const markup = renderToStaticMarkup(
      createElement(ShotList, {
        onCreate: () => false,
        onMove: noop,
        onSelect: noop,
        selectedShotId: null,
        shots: project.shots,
        showCreateForm: false,
      }),
    );
    const styles = source(
      'src/renderer/styles/features/shots/s18-01--compact-shot-list.css',
    );

    expect(markup).toContain('class="shot-list-empty"');
    expect(markup).toContain('<strong>还没有镜头</strong>');
    expect(markup).not.toContain('shot-empty-storyboard');
    expect(styles).toContain('.shot-list-item-main');
    expect(styles).toContain('aspect-ratio: 16 / 9;');
  });

  it('removes only the landscape Shot create resource heading and keeps direct labeling and compact actions', () => {
    const dock = source('src/renderer/shell/ResourceActivityDock.tsx');

    expect(dock).toContain(
      "const useDirectLandscapeShotWorkspaceLabel =\n    landscapePresentation &&\n    activeActivity === 'shots';",
    );
    expect(dock).toContain("'shot-create-landscape'");
    expect(dock).toContain(
      'useDirectLandscapeShotWorkspaceLabel ||\n            useDirectCharacterWorkspaceLabel ? null : (',
    );
    expect(dock).toContain('data-testid="resource-primary-action"');
    expect(dock).toContain('data-testid="resource-activity-close"');
    expect(dock).toContain('? activeLabel');
  });

  it('removes the visible landscape form heading while preserving an accessible form name', () => {
    const markup = renderToStaticMarkup(
      createElement(ShotCreateForm, {
        onBack: noop,
        onCreate: () => true,
        presentation: 'landscape',
        suggestedName: '镜头 1',
      }),
    );

    expect(markup).toContain('aria-label="新建镜头"');
    expect(markup).not.toContain(
      '<h3 id="shot-create-heading">新建镜头</h3>',
    );
    expect(markup).not.toContain('shot-create-heading-landscape');
    expect(markup).toContain('data-testid="shot-create-name"');
    expect(markup).toContain('data-testid="shot-create-submit"');
  });
});
