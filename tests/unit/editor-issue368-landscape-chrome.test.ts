import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { renderWorkbenchCommands } from '../helpers/render-workbench-commands';
import type { EditorProjectSnapshot } from '../../src/renderer/stores/EditorProjectStore';

function source(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
}

const project = migrateProject(exampleProject);
const snapshot: EditorProjectSnapshot = {
  projectRoot: 'D:\\PandaStage-Acceptance\\issue-368.pandastage',
  project,
  dirty: false,
  revision: 0,
};

function renderBar(
  status = 'Ready',
  saveState: 'saved' | 'dirty' | 'saving' | 'failed' = 'saved',
): string {
  return renderWorkbenchCommands({ ...snapshot, dirty: saveState !== 'saved' }, { saveState, status });
}

describe('Issue #368 landscape editor chrome', () => {
  it('keeps the top drawer compact, ordered, and free of persistent project chrome', () => {
    const markup = renderBar();

    expect(markup).toContain('data-testid="workbench-command-bar"');
    expect(markup).toContain('data-testid="workbench-file-menu"');
    expect(markup).toContain('data-testid="history-controls"');
    expect(markup).not.toContain('active-project-path');
    expect(markup).not.toContain('compact-project-name');
    expect(markup).not.toContain(snapshot.projectRoot);
    expect(markup).not.toContain('data-testid="editor-action-status"');
    expect(markup).not.toContain('data-testid="project-save-state"');
    expect(markup).not.toContain('data-testid="project-save-state"');

    const actionIds = ['workbench-file-menu', 'history-controls', 'quick-action-play', 'quick-action-save', 'quick-action-export'];
    let previousIndex = -1;
    for (const id of actionIds) {
      const index = markup.indexOf(`data-testid="${id}"`);
      expect(index).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }

    const bar = source('src/renderer/shell/WorkbenchCommandBar.tsx');
    expect(bar).toContain('useHistoryCommands(blocked)');
    expect(bar).toContain('data-testid="quick-action-home"');
    expect(bar).not.toContain('MoreHorizontal');
  });

  it('keeps actionable feedback while suppressing ordinary success copy', () => {
    const quietMarkup = renderBar('Ready');
    const dirtyMarkup = renderBar('Ready', 'dirty');
    const savingMarkup = renderBar('Ready', 'saving');
    const actionableMarkup = renderBar('Actionable save failure', 'failed');

    expect(quietMarkup).not.toContain('data-testid="editor-action-status"');
    expect(dirtyMarkup).not.toContain('data-testid="project-save-state"');
    expect(dirtyMarkup).toContain('aria-label="保存项目（有未保存更改）"');
    expect(savingMarkup).toContain('data-save-state="saving"');
    expect(savingMarkup).toContain('保存中');
    expect(actionableMarkup).toContain('data-testid="editor-action-status"');
    expect(actionableMarkup).toContain('data-save-state="failed"');
    expect(actionableMarkup).toContain('保存失败');
    expect(actionableMarkup).toContain('Actionable save failure');
  });

  it('uses the top project bar as the workbench History owner', () => {
    const shell = source('src/renderer/shell/EditorShell.tsx');

    expect(shell).toContain('showHeading={false}');
    expect(shell).toContain('<WorkbenchCommandBar');
    expect(shell).not.toContain('<BottomWorkspace');
    expect(shell).not.toContain('showHistoryControls={!isPortrait}');
  });
});
