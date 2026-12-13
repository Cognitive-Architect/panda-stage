import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const session = readFileSync('src/renderer/fla-import/FlaCompatibilityReviewSession.tsx', 'utf8');
const unified = readFileSync('src/renderer/fla-import/FlaUnifiedWorkbench.tsx', 'utf8');
const importFlow = readFileSync('src/renderer/fla-import/fla-unified-import.ts', 'utf8');

describe('Issue #390 raster candidates in the Issue #775 unified workbench', () => {
  it('uses the existing import boundary and does not mutate the renderer project directly', () => {
    expect(session).toContain('runFlaUnifiedImport({');
    expect(session).toContain('window.pandaStage.fla.commitSelected({');
    expect(session).toContain('confirmed: true');
    expect(importFlow).toContain("item.status === 'duplicate'");
    expect(importFlow).toContain('status: \'not-attempted\'');
    expect(session).not.toContain('updateProject');
    expect(session).not.toContain('window.pandaStage.assets');
    expect(unified).not.toContain('data-testid="fla-review-confirm"');
  });
});
