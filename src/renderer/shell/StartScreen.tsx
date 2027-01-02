import type { RecentRead } from '../features/recovery/ProjectSessionController';
import type { ReactNode } from 'react';
import { ArrowRight, Box, Check, X } from 'lucide-react';
import { RecentProjectsPanel, type RecentProjectOpenResult } from '../features/welcome/RecentProjectsPanel';
import { Button, DecorativeIcon, IconButton } from '../ui';
import { NewProjectEntry } from './NewProjectEntry';

export interface ProjectCenterCurrentProject {
  projectRoot: string;
  project: {
    name: string;
  };
  dirty: boolean;
}

export interface StartScreenProps {
  status: string;
  onDismissStatus?(): void;
  busy: boolean;
  recentRefreshToken: number;
  newProjectDialogOpen: boolean;
  onExportQueue?(): void;
  onOpenProjectFromChooser(): Promise<void>;
  onOpenRecentProject(
    projectRoot: string,
    expectedProjectId: string,
    read?: RecentRead,
  ): Promise<RecentProjectOpenResult>;
  onRequestNewProject(): void;
  onCreateFromTemplate?(): Promise<void>;
  onRequestSaveTemplate?(): void;
  onProjectHandoff?(): void;
  currentProject?: ProjectCenterCurrentProject | null;
  onReturnToEditor?(): void;
  recoveryBanner?: ReactNode;
}

export function StartScreen({
  status,
  onDismissStatus,
  busy,
  recentRefreshToken,
  newProjectDialogOpen,
  onOpenProjectFromChooser,
  onExportQueue,
  onOpenRecentProject,
  onRequestNewProject,
  onCreateFromTemplate,
  onRequestSaveTemplate,
  onProjectHandoff,
  currentProject = null,
  onReturnToEditor,
  recoveryBanner,
}: StartScreenProps): React.JSX.Element {
  return (
    <div className="launcher-columns" data-testid="project-launcher-columns">
      <section
        aria-labelledby="recovery-heading"
        className="recovery-panel launcher-primary"
        data-project-launcher-panel="true"
        data-project-launcher-state={
          currentProject ? 'current-project' : 'no-project'
        }
      >
        <header className="project-launcher-header">
          <div className="project-launcher-identity">
            <p className="eyebrow">PANDA STAGE</p>
            <p className="project-launcher-lede" id="recovery-heading">
              <span className="project-launcher-state-copy">
                {currentProject ? '欢迎回来，' : '开始创作，'}
              </span>
              <span>
                {currentProject
                  ? '继续你的创作'
                  : '新建一个项目，或继续最近的工作'}
              </span>
            </p>
          </div>
        </header>

        {recoveryBanner}

        {currentProject ? (
          <section
            aria-labelledby="project-center-current-heading"
            className="project-center-current-project launcher-current-project"
            data-testid="project-center-current-project"
          >
            <div className="launcher-current-project-copy">
              <p className="eyebrow launcher-current-project-label">
                <span
                  aria-hidden="true"
                  className="launcher-current-project-glyph"
                >
                  <DecorativeIcon icon={Box} size={14} strokeWidth={1.9} />
                </span>
                <span>当前项目</span>
              </p>
              <h3 id="project-center-current-heading">
                {currentProject.project.name}
              </h3>
              <div className="launcher-current-project-meta">
                {currentProject.dirty ? (
                  <span
                    className="dirty-state"
                    data-testid="project-center-save-state"
                  >
                    有未保存更改
                  </span>
                ) : (
                  <span
                    className="clean-state"
                    data-testid="project-center-save-state"
                  >
                    <DecorativeIcon
                      className="launcher-save-state-icon"
                      icon={Check}
                      size={13}
                      strokeWidth={2.5}
                    />
                    <span>已保存</span>
                  </span>
                )}
                <code
                  className="project-center-current-path"
                  title={currentProject.projectRoot}
                >
                  {currentProject.projectRoot}
                </code>
              </div>
            </div>
            <Button
              className="launcher-continue-button task4-hit-target"
              data-task4-core="return-to-editor"
              data-testid="return-to-editor"
              disabled={!onReturnToEditor}
              onClick={onReturnToEditor}
              type="button"
            >
              <span>继续创作</span>
              <DecorativeIcon icon={ArrowRight} size={19} strokeWidth={2.2} />
            </Button>
          </section>
        ) : null}

        <NewProjectEntry
          busy={busy}
          hasCurrentProject={Boolean(currentProject)}
          newProjectDialogOpen={newProjectDialogOpen}
          onOpenProjectFromChooser={onOpenProjectFromChooser}
          onRequestNewProject={onRequestNewProject}
        />
        {onExportQueue || onProjectHandoff || onCreateFromTemplate || (currentProject && onRequestSaveTemplate) ? (
          <div className="project-launcher-template-actions">
            {onProjectHandoff && <Button variant="secondary" disabled={busy || newProjectDialogOpen} onClick={onProjectHandoff}>工程封存与接收</Button>}
            {onExportQueue && <Button variant="secondary" disabled={newProjectDialogOpen} onClick={onExportQueue}>导出队列</Button>}
            {onCreateFromTemplate ? <Button variant="secondary" disabled={busy || newProjectDialogOpen}
              onClick={() => void onCreateFromTemplate()}>从模板创建工程</Button> : null}
            {currentProject && onRequestSaveTemplate ? <Button variant="secondary" disabled={busy || newProjectDialogOpen}
              onClick={onRequestSaveTemplate}>存为模板</Button> : null}
          </div>
        ) : null}
        {status.trim() && onDismissStatus ? (
          <div
            className="project-launcher-status-row"
            data-testid="project-launcher-status-row"
          >
            <output
              aria-live="polite"
              className="project-launcher-status"
              data-testid="project-launcher-status"
            >
              {status}
            </output>
            <IconButton
              aria-label="关闭提示"
              className="project-launcher-status-dismiss"
              data-testid="dismiss-launcher-status"
              icon={<DecorativeIcon icon={X} size={14} />}
              onClick={onDismissStatus}
              title="关闭提示"
              variant="secondary"
            />
          </div>
        ) : (
          <output
            aria-live="polite"
            className="project-launcher-status"
            data-testid="project-launcher-status"
          >
            {status}
          </output>
        )}
      </section>
      <div className="launcher-recent">
        <RecentProjectsPanel
          onOpenProject={onOpenRecentProject}
          refreshToken={recentRefreshToken}
        />
      </div>
    </div>
  );
}
