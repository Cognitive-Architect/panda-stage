import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

const snapshot = readFileSync(
  'src/renderer/fla-import/FlaStaticSnapshotReview.tsx',
  'utf8',
);
const workbench = readFileSync(
  'src/renderer/fla-import/FlaUnifiedWorkbench.tsx',
  'utf8',
);
const session = readFileSync(
  'src/renderer/fla-import/FlaCompatibilityReviewSession.tsx',
  'utf8',
);
const styles = readOrderedStylesheetSource();
const verifier = readFileSync('scripts/verify-fla-snapshot-workbench.cjs', 'utf8');

describe('Issue #775 C03 preserves the Stage D render runners in one workbench', () => {
  it('replaces persistent route tabs while keeping the shared snapshot and sequence previews', () => {
    expect(workbench).toContain('fla-c03-workbench');
    expect(session).toContain('FLA 导入工作台');
    expect(session).toContain('<FlaUnifiedWorkbench');
    expect(session).toContain('<FlaStaticSnapshotReview');
    expect(session).toContain('<FlaFrameSequenceReview');
    expect(session).toContain('presentation="unified-preview"');
    expect(session).not.toContain('<FlaRenderWorkbench');
    expect(session).not.toContain('data-testid="fla-workbench-tab-compositions"');
    expect(session).not.toContain('data-testid="fla-workbench-tab-source-assets"');
    expect(session).not.toContain('fla-render-mode-tabs');
    expect(session).not.toContain('fla-review-zero-raster-summary');
    expect(snapshot).toContain('data-testid="fla-snapshot-target-search"');
    expect(snapshot).toContain('data-testid="fla-snapshot-target-count"');
    expect(snapshot).not.toContain('data-testid="fla-snapshot-zero-raster"');
    expect(snapshot).not.toContain('data-testid="fla-snapshot-readonly-note"');
    expect(snapshot).not.toContain('data-testid="fla-snapshot-fidelity"');
    expect(snapshot).not.toContain('<dt>来源</dt>');
    expect(snapshot).toContain('data-testid="fla-snapshot-compatibility-details"');
    expect(snapshot).toContain('visibleGroups');
    expect(snapshot).toContain('target.frameCount} 帧');
    expect(snapshot).toContain('来源详情');
    expect(snapshot).toContain('fla-snapshot-action-state');
    expect(snapshot).not.toContain('data-testid="fla-snapshot-action-guidance"');
  });

  it('places the added route tabs in the header and expands the short-wide desktop session', () => {
    expect(session).toContain('<nav className="fla-c03-route-tabs"');
    expect(session).toMatch(/<header className="fla-c03-header"[\s\S]*?<nav className="fla-c03-route-tabs"/u);
    expect(styles).toMatch(/\.fla-c03-session\s*\{[\s\S]*?grid-template-rows:\s*auto minmax\(0, 1fr\);/u);
    expect(styles).toMatch(
      /@media \(min-width:\s*901px\) and \(max-height:\s*600px\)[\s\S]*?\.fla-review-portal \.fla-c03-session\s*\{[^}]*height:\s*calc\(100dvh - 24px\);/u,
    );
    expect(styles).toMatch(
      /@media \(min-width:\s*901px\) and \(max-height:\s*600px\)[\s\S]*?\.fla-c03-sequence-preview-slot\s*\{[^}]*grid-template-rows:\s*minmax\(120px, 1fr\) auto auto;/u,
    );
    expect(styles).toMatch(
      /@media \(min-width:\s*901px\) and \(max-height:\s*600px\)[\s\S]*?\.fla-frame-sequence-review-unified-preview \.fla-frame-sequence-preview-stage\s*\{[^}]*min-height:\s*120px;/u,
    );
    expect(verifier).toContain('sequenceShortWideReachable');
  });

  it('keeps the playback hit target and compact import footer', () => {
    expect(styles).toMatch(
      /\.fla-frame-sequence-review-unified-preview \.fla-c03-sequence-actions \.fla-frame-sequence-playback-button\s*\{[^}]*width:\s*var\(--ui-touch-icon\);[^}]*min-width:\s*var\(--ui-touch-icon\);[^}]*min-height:\s*var\(--ui-touch-regular\);/u,
    );
    expect(styles).toMatch(
      /\.fla-c03-footer-actions \.fla-c03-import-primary\s*\{[^}]*min-height:\s*var\(--ui-touch-regular\);/u,
    );
    expect(styles).toContain('min-height: 112px;');
    expect(styles).toContain("'inputs summary'\n      'actions actions'\n      'error error'");
  });
});
