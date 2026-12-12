import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

// Issue #195 review-follow-up contracts. These are source/CSS-level locks that
// pin the confirmed fixes from the verification matrix. Behavioral interaction
// (click/scroll/focus) is exercised at the Phase D real-Electron checkpoint.
function readSource(path: string): string {
  return readFileSync(path, 'utf8');
}

describe('Day 26 review follow-up #195 contracts', () => {
  const styles = readOrderedStylesheetSource();
  const timelineDock = readSource(
    'src/renderer/features/timeline/TimelineDock.tsx',
  );

  it('V-193-02: Timeline collapse keeps the reopen affordance (header) visible', () => {
    // Collapsing must NOT hide the whole dock; only the ruler body is hidden,
    // so the header "expand timeline" button stays reachable.
    expect(styles).not.toMatch(
      /\.timeline-dock\[data-expanded='false'\]\s*\{\s*display:\s*none;/u,
    );
    expect(styles).toMatch(
      /\.timeline-dock\[data-expanded='false'\][\s\S]*?\.timeline-ruler-scroll[\s\S]*?display:\s*none;/u,
    );
    expect(timelineDock).toContain('data-testid="timeline-collapse"');
  });

  it('V-193-03: TimelineDock resets DOM scroll on shot switch', () => {
    // resetForShot() zeroes scrollPx; the shared DOM mirror observes both
    // shot switches and scroll changes, keeping the 0ms playhead visible.
    expect(timelineDock).toContain('return bindTimelineRulerScroll(scrollRef.current);');
    expect(timelineDock).toContain('[currentShotId, hasShot, ui.expanded]');
    expect(timelineDock).toContain('rulerScroll.scrollLeft = scrollPx;');
  });


});
