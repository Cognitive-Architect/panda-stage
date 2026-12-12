import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

// Issue #197: collapsing the Timeline releases vertical space for Canvas.
// R07-C (#1513) retired the fixed BottomWorkspace shell, so the former
// min-height/max-height budget no longer exists. Keep the live contract:
// Dockview fold/reopen controls remain reachable, and Timeline UI does not write Project.
describe('Issue 197 Timeline collapse releases vertical space to Canvas', () => {
  const styles = readOrderedStylesheetSource();

  it('retires the fixed BottomWorkspace budget instead of a second height owner', () => {
    expect(styles).not.toContain('.bottom-workspace');
    expect(styles).not.toContain('timeline-resize-handle');
  });

  it('keeps fold and reopen on the Dockview panel header, not inside the Timeline', () => {
    const workbench = readFileSync('src/renderer/shell/EditorWorkbench.tsx', 'utf8');
    const timelineDock = readFileSync('src/renderer/features/timeline/TimelineDock.tsx', 'utf8');
    expect(workbench).toContain('hidden={params.folded === true}');
    expect(workbench).toContain('aria-expanded={!fold.folded}');
    expect(workbench).toContain('folded: !fold.folded');
    expect(workbench).toContain('panel.api.updateParameters({ folded: false');
    expect(timelineDock).not.toContain('data-testid="timeline-collapse"');
    expect(timelineDock).toContain('data-testid="timeline-timecode"');
  });

  it('keeps collapse state outside Project, dirty, revision and History', () => {
    const timelineUi = readFileSync(
      'src/renderer/features/timeline/timelineUiStore.ts',
      'utf8',
    );
    for (const forbidden of [
      'editorProjectStore',
      'updateProject',
      'historyStore',
      'markDirty',
    ]) {
      expect(timelineUi).not.toContain(forbidden);
    }
  });
});
