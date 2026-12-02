import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject, ShotService } from '../../src/domain';
import { ResourceActivityDock } from '../../src/renderer/shell/ResourceActivityDock';
import { ShotManager } from '../../src/renderer/features/shots/ShotManager';
import { ShotThumbnailPlaceholder } from '../../src/renderer/features/shots/ShotThumbnailPlaceholder';

describe('#1554 actual docked Shot consumer', () => {
  it('renders the docked list from the resource host without impersonating landscape or mounting ShotEditor', () => {
    const project = migrateProject(exampleProject);
    const markup = renderToStaticMarkup(createElement(ResourceActivityDock, {
      docked: true, activeActivity: 'shots',
      snapshot: { project, projectRoot: 'D:\\issue1554', dirty: false, revision: 0 },
    }));
    expect(markup).toContain('data-resource-presentation="default"');
    expect(markup).toContain('data-resource-docked="true"');
    expect(markup).toContain('data-shot-presentation="docked"');
    expect(markup.match(/data-testid="shot-manager"/gu)).toHaveLength(1);
    expect(markup).not.toContain('data-testid="shot-editor"');
    expect(markup).not.toContain('resource-activity-dock-landscape');
    expect(markup).toContain('data-testid="resource-primary-action"');
    expect(markup).toContain('data-testid="resource-shot-auto-scene"');
    expect(markup).toContain('aria-label="更多镜头操作"');
    expect(markup).toContain('shot-manager-heading-visually-hidden');
    expect(markup).toContain('shot-list-heading-visually-hidden');
    expect(markup).toContain(`title="${project.shots[0]!.name}"`);
    expect(markup).toContain('3.0 秒');
    expect(markup).toContain('data-thumbnail-compact="true"');
  });

  it('keeps one row and reserved action slot per formal shot including a long name and an empty preview', () => {
    let project = migrateProject(exampleProject);
    const service = new ShotService();
    project = service.create(project, { name: '很长的镜头名称，需要省略但必须能取到全文', durationMs: 500 });
    const markup = renderToStaticMarkup(createElement(ShotManager, {
      presentation: 'docked', hideHeading: true,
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
