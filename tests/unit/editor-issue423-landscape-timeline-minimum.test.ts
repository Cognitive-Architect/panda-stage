import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  TIMELINE_BOTTOM_WORKSPACE_BORDER_HEIGHT,
  TIMELINE_EXPANDED_CORE_MIN_HEIGHT,
  TIMELINE_EXPANDED_DEFAULT_HEIGHT,
  TIMELINE_EXPANDED_MIN_HEIGHT,
  TIMELINE_RULER_SCROLL_HEIGHT,
  TIMELINE_TOOLBAR_HEIGHT,
} from '../../src/renderer/features/timeline/timelineUiStore';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function source(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #423 Cloud Touch landscape Timeline minimum composition', () => {
  it('keeps the fixed core while Issue #431 removes the compact tray contribution', () => {
    expect(TIMELINE_EXPANDED_CORE_MIN_HEIGHT).toBe(
      TIMELINE_TOOLBAR_HEIGHT + TIMELINE_RULER_SCROLL_HEIGHT,
    );
    expect(TIMELINE_EXPANDED_MIN_HEIGHT).toBe(
      TIMELINE_EXPANDED_CORE_MIN_HEIGHT +
        TIMELINE_BOTTOM_WORKSPACE_BORDER_HEIGHT,
    );
    expect(TIMELINE_EXPANDED_MIN_HEIGHT).toBe(162);
    expect(TIMELINE_EXPANDED_MIN_HEIGHT).toBeLessThan(240);
    expect(TIMELINE_EXPANDED_DEFAULT_HEIGHT).toBeGreaterThan(
      TIMELINE_EXPANDED_MIN_HEIGHT,
    );
  });

  it('retires the inherited R1 height owner instead of keeping a dead resize state', () => {
    // R07-C (#1513): the old BottomWorkspace (and its height owner) is gone;
    // Dockview now owns the Timeline panel geometry.
    expect(() =>
      source('src/renderer/shell/BottomWorkspace.tsx'),
    ).toThrow();
  });

  it('does not retain the obsolete landscape Task Tray CSS reservation', () => {
    const styles = readOrderedStylesheetSource();

    expect(styles.lastIndexOf('/* Issue #423:')).toBe(-1);
    expect(styles).toContain('/* Issue #431 P-04:');
  });
});
