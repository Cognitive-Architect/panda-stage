import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #327 portrait shell and Shot header cleanup', () => {
  it('keeps the local Shot tabs out of the portrait Canvas Shot surface', () => {
    const dock = source('src/renderer/shell/ResourceActivityDock.tsx');
    const shotManager = source(
      'src/renderer/features/shots/ShotManager.tsx',
    );

    expect(dock).toContain('const hideLocalActivityTabs =');
    expect(dock).toContain("activeActivity === 'shots'");
    expect(dock).toContain('{hideLocalActivityTabs ? null : (');
    expect(dock).toContain('data-active-activity={activeActivity}');
    expect(dock).toContain('hideHeading={hideLocalActivityTabs}');
    expect(shotManager).toContain('hideHeading?: boolean');
    expect(shotManager).toContain('showHeading={!hideHeading}');
  });

  it('preserves the Shot primary action and accessible list semantics', () => {
    const dock = source('src/renderer/shell/ResourceActivityDock.tsx');
    const list = source('src/renderer/features/shots/ShotList.tsx');

    expect(dock).toContain('data-testid="resource-primary-action"');
    expect(dock).toContain("label: '新建镜头'");
    expect(list).toContain('showHeading?: boolean');
    expect(list).toContain("aria-label={showHeading ? undefined : '镜头列表'}");
  });

});
