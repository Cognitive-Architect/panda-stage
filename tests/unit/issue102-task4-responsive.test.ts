import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(path: string): string {
  return readFileSync(path, 'utf8');
}

describe('Issue 102 Task 4 responsive contract', () => {
  it('marks every Task 4 primary path surface as a measurable hit target', () => {
    const sources = [
      readSource('src/renderer/shell/NewProjectEntry.tsx'),
      readSource('src/renderer/shell/StartScreen.tsx'),
      readSource('src/renderer/features/welcome/RecentProjectsPanel.tsx'),
      readSource('src/renderer/shell/RecoveryCandidateBanner.tsx'),
      readSource('src/renderer/shell/WorkbenchCommandBar.tsx'),
      readSource('src/renderer/shell/NewProjectDialog.tsx'),
      readSource('src/renderer/shell/CloseConfirmDialog.tsx'),
      readSource('src/renderer/shell/ProductPreviewOverlay.tsx'),
    ].join('\n');

    for (const target of [
      'new-project',
      'open-project',
      'recent-open',
      'recovery-restore',
      'project-center',
      'save-project',
      'product-preview',
      'close-project',
      'close-save',
    ]) {
      expect(sources).toContain(`data-task4-core="${target}"`);
    }
  });
});
