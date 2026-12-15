import { FolderOpen, Plus } from 'lucide-react';
import { Button, DecorativeIcon } from '../ui';

export interface NewProjectEntryProps {
  busy: boolean;
  hasCurrentProject?: boolean;
  newProjectDialogOpen: boolean;
  onOpenProjectFromChooser(): Promise<void>;
  onRequestNewProject(): void;
}

export function NewProjectEntry({
  busy,
  hasCurrentProject = false,
  newProjectDialogOpen,
  onOpenProjectFromChooser,
  onRequestNewProject,
}: NewProjectEntryProps): React.JSX.Element {
  return (
    <div
      aria-label="项目操作"
      className="project-launcher-actions"
      data-testid="project-launcher-actions"
    >
      <Button
        className={`launcher-action-tile launcher-action-new new-project-button task4-hit-target${
          !hasCurrentProject ? ' launcher-action-primary' : ''
        }`}
        variant={hasCurrentProject ? 'secondary' : 'primary'}
        data-task4-core="new-project"
        data-testid="new-project-button"
        disabled={busy || newProjectDialogOpen}
        onClick={onRequestNewProject}
        type="button"
      >
        <span aria-hidden="true" className="launcher-action-icon">
          <DecorativeIcon icon={Plus} />
        </span>
        <span className="launcher-action-copy">
          <strong>新建项目</strong>
          <small>从一个空白项目开始</small>
        </span>
      </Button>
      <Button
        className="launcher-action-tile launcher-action-open launcher-open-project-button task4-hit-target"
        variant="secondary"
        data-task4-core="open-project"
        data-testid="open-project"
        disabled={busy}
        onClick={() => void onOpenProjectFromChooser()}
        type="button"
      >
        <span aria-hidden="true" className="launcher-action-icon">
          <DecorativeIcon icon={FolderOpen} />
        </span>
        <span className="launcher-action-copy">
          <strong>打开项目</strong>
          <small>打开已有 Panda Stage 项目</small>
        </span>
      </Button>
    </div>
  );
}
