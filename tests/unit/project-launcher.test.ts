import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';
import {
  NewProjectDialog,
  type NewProjectDialogProps,
} from '../../src/renderer/shell/NewProjectDialog';
import { ProjectCenterScreen } from '../../src/renderer/shell/ProjectCenterScreen';

function renderStartScreen(
  currentProject: {
    projectRoot: string;
    project: { name: string };
    dirty: boolean;
  } | null = null,
  newProjectDialogOpen = false,
): string {
  return renderToStaticMarkup(
    createElement(ProjectCenterScreen, {
      busy: false,
      currentProject,
      newProjectDialogOpen,
      onOpenProjectFromChooser: vi.fn(async () => undefined),
      onOpenRecentProject: vi.fn(async () => ({ status: 'opened' as const })),
      onRequestNewProject: vi.fn(),
      onReturnToEditor: vi.fn(),
      recentRefreshToken: 0,
      status: '',
    }),
  );
}

function renderNewProjectDialog(
  overrides: Partial<NewProjectDialogProps> = {},
): string {
  return renderToStaticMarkup(
    createElement(NewProjectDialog, {
      busy: false,
      onCancel: vi.fn(),
      onChooseParentDirectory: vi.fn(async () => undefined),
      onCreateProject: vi.fn(async () => undefined),
      onParentDirectoryChange: vi.fn(),
      onProjectNameChange: vi.fn(),
      parentDirectory: '',
      projectName: '',
      status: '',
      ...overrides,
    }),
  );
}

describe('Issue #414 Project Launcher visual refinement presentation', () => {
  it('isolates the Project Center while the sibling project dialog is open', () => {
    expect(renderStartScreen(null, true)).toMatch(/<section[^>]+data-testid="project-center-screen"[^>]+\binert=""/u);
    expect(renderStartScreen()).not.toContain('inert=""');
  });

  it('makes Continue Creating the focal action for an open clean project', () => {
    const markup = renderStartScreen({
      projectRoot: 'D:\\projects\\story.pandastage',
      project: { name: 'Story Project' },
      dirty: false,
    });

    expect(markup).toContain('data-project-launcher-state="current-project"');
    expect(markup).toContain('id="recovery-heading"');
    expect(markup).not.toContain('<h1');
    expect(markup).not.toContain('>项目</h1>');
    expect(markup).toContain('欢迎回来');
    expect(markup).toContain('继续你的创作');
    expect(markup).toContain('Story Project');
    expect(markup).toContain('class="clean-state"');
    expect(markup).toContain('launcher-save-state-icon');
    expect(markup).toContain('class="launcher-current-project-glyph"');
    expect(markup).toContain('D:\\projects\\story.pandastage');
    expect(markup).toContain('class="launcher-continue-button task4-hit-target"');
    expect(markup).toContain('继续创作');
    expect(markup).not.toContain('返回编辑器');
    expect(markup).not.toContain('当前项目仍保持打开');
    expect(markup).not.toContain('project-launcher-welcome');
  });

  it('keeps a dirty state truthful while retaining the same launcher hierarchy', () => {
    const markup = renderStartScreen({
      projectRoot: 'D:\\projects\\story.pandastage',
      project: { name: 'Story Project' },
      dirty: true,
    });

    expect(markup).toContain('有未保存更改');
    expect(markup).toContain('继续创作');
    expect(markup).toContain('class="dirty-state"');
  });

  it('keeps the no-project actions inside the compact two-column launcher', () => {
    const markup = renderStartScreen();

    expect(markup).toContain('data-project-launcher-state="no-project"');
    expect(markup).toContain('id="recovery-heading"');
    expect(markup).not.toContain('<h1');
    expect(markup).not.toContain('>项目</h1>');
    expect(markup).toContain('开始创作');
    expect(markup).toContain('新建一个项目，或继续最近的工作');
    expect(markup).toContain('data-testid="project-launcher-columns"');
    expect(markup).toContain('class="launcher-recent"');
    expect(markup).toContain('class="recovery-panel launcher-primary"');
    expect(markup).not.toContain('project-launcher-banner');
    expect(markup).not.toContain('data-testid="project-center-current-project"');
    expect(markup).not.toContain('继续创作');
    expect(markup).not.toContain('当前项目仍保持打开');
    expect(markup).not.toContain('project-launcher-welcome');
    expect(markup).toContain('data-testid="open-project"');
    expect(markup).toContain('data-testid="new-project-button"');
    expect(markup).toContain('从一个空白项目开始');
    expect(markup).toContain('打开已有 Panda Stage 项目');
    expect(markup).not.toContain('更多打开方式');
    expect(markup).not.toContain('从这里开始你的新项目');
    expect(markup).not.toContain('<details open=""');
  });

  it('keeps native chooser opening in the shell and preserves lifecycle contracts off-surface', () => {
    const shell = readFileSync(
      'src/renderer/shell/EditorShell.tsx',
      'utf8',
    );
    const entry = readFileSync(
      'src/renderer/shell/NewProjectEntry.tsx',
      'utf8',
    );

    expect(shell).toContain('onOpenProjectFromChooser={openProjectFromChooser}');
    expect(shell).toContain('await switchToProject(response.projectRoot);');
    expect(shell).not.toContain('项目中心已打开，当前项目与编辑状态保持不变。');
    expect(shell).not.toContain('已取消选择，当前项目与编辑状态保持不变。');
    expect(entry).toContain('data-testid="open-project"');
    expect(entry).toContain('onClick={() => void onOpenProjectFromChooser()}');
    expect(entry).not.toContain('launcher-legacy-open-compat');
    expect(entry).not.toContain('data-testid="open-project-path"');
    expect(entry).not.toContain('<details');
    expect(entry).not.toContain('更多打开方式');
    expect(entry).not.toContain('window.pandaStage');
  });

  it('uses one launcher presentation of Recent Projects while preserving the existing owner', () => {
    const recent = readFileSync(
      'src/renderer/features/welcome/RecentProjectsPanel.tsx',
      'utf8',
    );

    expect(recent).toContain('data-presentation="launcher"');
    expect(recent).not.toContain("'compact'");
    expect(recent).not.toContain("'default'");
    expect(recent).toContain('找不到项目');
    expect(recent).toContain('项目身份不匹配');
    expect(recent).toContain('项目文件无效');
    expect(recent).toContain('从最近项目移除，不会删除磁盘上的项目。');
    expect(recent).toContain('recent-project-launcher-glyph');
    expect(recent).toContain('recent-project-launcher-path');
    expect(recent).toContain('data-task4-core="recent-relocate"');
    expect(recent).not.toContain('recent-project-launcher-legacy-state');
    expect(recent).not.toContain('hidden\n');
  });
});

describe('Issue #415 Project Launcher copy cleanup', () => {
  it('does not render the passive no-project status instruction by default', () => {
    const markup = renderStartScreen();

    expect(markup).not.toContain('请选择一个 .pandastage 项目文件夹。');
    expect(markup).not.toContain('project-launcher-status">请选择');
  });

  it('keeps the initial New Project dialog quiet while naming the directory field accessibly', () => {
    const markup = renderNewProjectDialog();

    expect(markup).toContain('role="group"');
    expect(markup).toContain('id="new-project-parent-field-label"');
    expect(markup).toContain(
      '<span class="sr-only" id="new-project-parent-field-label">存放文件夹</span>',
    );
    expect(markup).toContain('aria-labelledby="new-project-parent-field-label"');
    expect(markup).not.toContain('<div class="new-project-field">存放文件夹');
    expect(markup).not.toContain('请先选择新项目的存放文件夹。');
    expect(markup).not.toContain('请输入项目名称。');
    expect(markup).not.toContain('请选择存放文件夹并填写项目名称。');
    expect(markup).not.toContain('new-project-hint');
    expect(markup).toMatch(
      /data-testid="new-project-confirm"[^>]*disabled=""/u,
    );
  });

  it('keeps Cancel enabled during cancellable legacy upgrade publication only', () => {
    const normal = renderNewProjectDialog({ mode: 'save-copy', busy: true });
    const upgrade = renderNewProjectDialog({ mode: 'upgrade', busy: true, cancellableBusy: true });
    expect(normal).toMatch(/data-testid="new-project-cancel"[^>]*disabled/u);
    expect(upgrade).not.toMatch(/data-testid="new-project-cancel"[^>]*disabled/u);
    expect(upgrade).toMatch(/data-testid="new-project-confirm"[^>]*disabled/u);
  });

  it('presents the save-copy dialog with copy-specific copy and validation', () => {
    const markup = renderNewProjectDialog({
      mode: 'save-copy',
      parentDirectory: 'D:\\projects',
      projectName: '副本 工程',
    });

    expect(markup).toContain('保存工程副本');
    expect(markup).toContain('副本名称');
    expect(markup).toContain('保存副本');
    expect(markup).toContain('选择或输入工程副本的存放文件夹');
    expect(markup).not.toMatch(/data-testid="new-project-confirm"[^>]*disabled/u);
    const savedTemplateMarkup = renderNewProjectDialog({
      mode: 'from-template',
      templateSummary: {
        templateRoot: 'D:\\templates\\Series.pandastage-template',
        name: 'Series',
        shotCount: 2,
        assetCount: 5,
        characterCount: 1,
      },
    });
    expect(savedTemplateMarkup).toContain('data-testid="new-project-template-summary"');
    expect(savedTemplateMarkup).toContain('Series');
    expect(savedTemplateMarkup).toContain('2 个镜头 · 5 个素材 · 1 个角色');
    expect(savedTemplateMarkup).toContain('D:\\templates\\Series.pandastage-template');
    expect(renderNewProjectDialog()).not.toContain('new-project-template-summary');
    const commands = readFileSync(
      'src/renderer/shell/WorkbenchCommandBar.tsx',
      'utf8',
    );
    expect(commands).toContain('data-testid="quick-action-save-copy"');
    expect(commands).toContain('保存工程副本…');
  });

  it('retains invalid gating and actionable runtime status presentation', () => {
    const invalidMarkup = renderNewProjectDialog({
      parentDirectory: 'D:\\作品',
      projectName: '短片?',
    });
    const runtimeError = renderNewProjectDialog({
      status: '该文件夹中已存在同名项目，请换一个项目名称。',
    });

    expect(invalidMarkup).toMatch(
      /data-testid="new-project-confirm"[^>]*disabled=""/u,
    );
    expect(runtimeError).toContain('该文件夹中已存在同名项目，请换一个项目名称。');
  });
});

describe('Issue #417 live-machine polish', () => {
  it('keeps the no-project recent empty state tight and visually balanced', () => {
    const styles = readOrderedStylesheetSource();
    const emptyStateRule = styles.match(
      /\.project-center-screen\s+\.recent-projects-panel\[data-presentation='launcher'\]\s+\.recent-projects-empty-state\s*\{[^}]*\}/u,
    )?.[0];

    expect(emptyStateRule).toEqual(expect.any(String));
    expect(emptyStateRule).toContain('display: grid;');
    expect(emptyStateRule).toContain('padding: 16px;');
    expect(emptyStateRule).toContain('align-content: center;');
    expect(emptyStateRule).toContain('gap: 6px;');
    expect(styles).toMatch(
      /\.project-center-screen\s+\.recent-projects-panel\[data-presentation='launcher'\]\s+\.recent-projects-empty\s*\{[^}]*margin:\s*0;/u,
    );
    expect(styles).toMatch(
      /\.project-center-screen\s+\.recent-projects-panel\[data-presentation='launcher'\]\s+\.recent-projects-empty-description\s*\{[^}]*margin:\s*0;/u,
    );
  });
});
