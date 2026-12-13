import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const component = readFileSync(
  'src/renderer/fla-import/FlaCompatibilityReviewSession.tsx',
  'utf8',
);
const workbench = readFileSync('src/renderer/fla-import/FlaUnifiedWorkbench.tsx', 'utf8');
const selection = readFileSync('src/renderer/fla-import/fla-unified-workbench-selection.ts', 'utf8');

describe('Issue #775 C03 keeps the full raster catalog in the unified workbench', () => {
  it('searches the whole candidate catalog and keeps checked items global to the current view', () => {
    expect(workbench).toContain('filterFlaUnifiedCandidates(candidates, searchText, selectedOnly)');
    expect(workbench).toContain("testId('search', 'fla-c03-search')");
    expect(workbench).toContain('data-testid="fla-c03-selected-view"');
    expect(selection).toContain('newSelectableFlaUnifiedCandidates');
    expect(selection).toContain('!candidate.selectable || candidate.checked');
    expect(selection).toContain('const seen = new Set<string>()');
    expect(component).toContain('newSelectableFlaUnifiedCandidates(unifiedCandidates, searchText)');
    expect(component).toContain('const checkUnifiedCandidates = useCallback');
    expect(component).toContain('for (const item of items) next.set(item.key, item);');
    expect(component).not.toContain('rasterPageSize');
    expect(component).not.toContain('pagedReviewItems');
  });

  it('keeps one common import action and preserves the existing Main commit boundary', () => {
    expect(workbench).toContain('data-testid="fla-unified-import"');
    expect(workbench).toContain('data-testid="fla-unified-import-counts"');
    expect(workbench).toContain('data-testid="fla-unified-import-items"');
    expect(workbench).toContain('导入所选 {selectedCount} 项');
    expect(component).toContain('runFlaUnifiedImport({');
    expect(component).toContain('window.pandaStage.fla.commitSelected');
    expect(component).toContain('confirmed: true');
    expect(component).not.toContain('data-testid="fla-review-confirm"');
    expect(component).not.toContain('updateProject');
    expect(component).not.toContain('window.pandaStage.assets');
  });
});
