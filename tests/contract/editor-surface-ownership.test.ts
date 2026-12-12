import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));

describe('Active editor surface ownership', () => {
  it('keeps selected audio trim handles visible and draggable', () => {
    const timelineStore = readFileSync(resolve(root, 'src/renderer/features/timeline/timelineUiStore.ts'), 'utf8');
    const audioCss = readFileSync(resolve(root, 'src/renderer/styles/features/timeline/s14-04--audio-trim-447.css'), 'utf8');
    const audioPolishCss = readFileSync(resolve(root, 'src/renderer/styles/features/timeline/s14-09--audio-trim-448b.css'), 'utf8');

    expect(timelineStore).toContain('setExpanded(');
    expect(timelineStore).not.toContain('setHeightMax');
    expect(timelineStore).not.toContain('TIMELINE_EXPANDED_MIN_HEIGHT');
    expect(audioCss).toContain('.timeline-audio-clip.selected');
    expect(audioPolishCss).toMatch(/\.timeline-audio-clip\.selected \{[\s\S]*?overflow: visible;/u);
    expect(audioPolishCss).toContain('touch-action: none;');
  });

  it('keeps the resource activity rail geometry', () => {
    const rail = readFileSync(
      resolve(root, 'src/renderer/styles/shell/resources/s07-12--landscape-resource-rail.css'),
      'utf8',
    );
    const railPolish = readFileSync(
      resolve(root, 'src/renderer/styles/shell/resources/s10-05--landscape-rail-polish.css'),
      'utf8',
    );

    expect(rail).toContain('.resource-activity-rail');
    expect(rail).toContain('min-height: 72px;');
    expect(rail).toContain('gap: 8px;');
    expect(railPolish).toContain('.resource-activity-rail');
    expect(railPolish).toContain('min-height: 72px;');
  });

  it('keeps the current Inspector host and rail', () => {
    const rightWorkspace = readFileSync(
      resolve(root, 'src/renderer/styles/shell/right-workspace/s02-03--right-workspace.css'),
      'utf8',
    );
    const inspectorHost = readFileSync(
      resolve(root, 'src/renderer/styles/shell/layout/s06-12--adaptive-shell.css'),
      'utf8',
    );

    expect(rightWorkspace).toContain('.right-workspace');
    expect(inspectorHost).toContain('.inspector-rail-handle');
  });

  it('keeps the active command, history, tools and timeline owners', () => {
    const compact = readFileSync(resolve(root, 'src/renderer/shell/WorkbenchCommandBar.tsx'), 'utf8');
    const shortcuts = readFileSync(resolve(root, 'src/renderer/features/editor/useHistoryShortcuts.ts'), 'utf8');
    const tools = readFileSync(resolve(root, 'src/renderer/shell/ProjectToolsDrawer.tsx'), 'utf8');
    const right = readFileSync(resolve(root, 'src/renderer/shell/RightWorkspace.tsx'), 'utf8');
    const action = readFileSync(resolve(root, 'src/renderer/features/actions/ActionPresetPanel.tsx'), 'utf8');
    const editorShell = readFileSync(resolve(root, 'src/renderer/shell/EditorShell.tsx'), 'utf8');
    const timelineUi = readFileSync(resolve(root, 'src/renderer/features/timeline/timelineUiStore.ts'), 'utf8');

    expect(compact).toContain('useHistoryCommands(blocked)');
    expect(compact).toContain('data-save-state={saveState}');
    expect(compact).toContain('testId="workbench-file-menu"');
    expect(compact).toContain('data-testid="history-controls"');
    expect(shortcuts).toContain("key === 'z'");
    expect(shortcuts).toContain("key === 'y'");

    expect(right).toContain('<ProjectToolsDrawer');
    expect(tools).toContain('data-testid="project-tools-drawer"');
    expect(tools).toContain('data-testid="project-tools-action-presets"');
    expect(tools).toContain('data-testid="project-tools-back"');
    expect(tools).not.toContain("project-tools-view-mode-card");
    expect(tools).not.toContain('HistoryControls');
    expect(tools).not.toContain('updateProject');
    expect(tools).toContain('<ActionPresetPanel');
    expect(action).toContain('actionPresetStore.apply');

    expect(editorShell).toContain('data-testid="editor-body"');
    // The retired BottomWorkspace no longer hosts Timeline/History; the
    // Dockview timeline panel remains the single production owner.
    expect(timelineUi).toContain('setExpanded(');
    expect(editorShell).toContain('timeline: <div className="workbench-timeline"');
    expect(editorShell.match(/<TimelineDock\b/gu)).toHaveLength(1);
    // #653 adds a session-only Camera mode to this shell. Keep the historical
    // Quick/History/Tools ownership checks above, not a whole-file freeze.
    expect(editorShell).toContain('<WorkbenchCommandBar');
    expect(editorShell).toContain('<RightWorkspace');
    expect(editorShell).toContain('<TimelineDock');
    expect(editorShell).not.toContain('<BottomWorkspace');
  });

  it('keeps the current Dialogue, Audio and FLA hosts', () => {
    const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
    const dialogueSheet = read('src/renderer/features/dialogue/DialogueSheet.tsx');
    const dialogueInspector = read('src/renderer/features/dialogue/DialogueInspector.tsx');
    const audioClip = read('src/renderer/features/timeline/AudioClip.tsx');
    const flaSession = read('src/renderer/fla-import/FlaCompatibilityReviewSession.tsx');
    const flaSnapshot = read('src/renderer/fla-import/FlaStaticSnapshotReview.tsx');
    const editorShell = read('src/renderer/shell/EditorShell.tsx');
    const timelineDock = read('src/renderer/features/timeline/TimelineDock.tsx');

    expect(dialogueSheet).toContain('dialogue-sheet-timeline');
    expect(dialogueInspector).toContain('dialogue-inspector-audio-section');
    expect(audioClip).toContain('timeline-audio-clip-error');
    expect(flaSession).toContain('<FlaUnifiedWorkbench');
    expect(flaSession).toContain('<FlaStaticSnapshotReview');
    expect(flaSession).toContain('<FlaFrameSequenceReview');
    expect(flaSession).not.toContain('<FlaRenderWorkbench');
    expect(flaSnapshot).toContain('fla-snapshot-review');
    expect(editorShell).toContain('data-testid="editor-body"');
    expect(timelineDock).not.toContain('timeline-task-tray');
  });
});
