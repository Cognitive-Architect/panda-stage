import { useState, useSyncExternalStore } from 'react';
import {
  projectDurationMs,
  ShotServiceError,
  type Project,
} from '../../../domain';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { ProjectResourceImportDialog, type ProjectResourceImportSessionState } from '../assets/ProjectResourceImportDialog';
import { describeCrossProjectImportResult } from '../assets/projectResourceImportFlow';
import { AutoScenePanel } from './AutoScenePanel';
import { ShotCreateForm } from './ShotCreateForm';
import { ShotEditor } from './ShotEditor';
import { nextAvailableShotName, ShotList } from './ShotList';
import { ShotQuickActions } from './ShotQuickActions';
import {
  ShotTemplateDialog,
  type ShotTemplateDialogMode,
} from './ShotTemplateDialog';

export type ShotWorkspaceView = 'list' | 'create' | 'auto-scene';
export type ShotManagerPresentation = 'default' | 'landscape' | 'docked';
export type ShotEditorPresentation = 'default' | 'portrait';

export interface ShotManagerProps {
  snapshot: EditorProjectSnapshot | null;
  view?: ShotWorkspaceView;
  onViewChange?: (view: ShotWorkspaceView) => void;
  /** Portrait shell keeps the dock's concise 镜头 heading as the visible identity. */
  hideHeading?: boolean;
  /** Compact list in the desktop dock; legacy presentations retain their consumers. */
  presentation?: ShotManagerPresentation;
  /** Presentation-only seam for the selected Shot detail surface. */
  shotEditorPresentation?: ShotEditorPresentation;
  /** The Shot activity is the visible resource activity. */
  active?: boolean;
  /** The hosting workbench panel is visible (not closed or folded). */
  panelVisible?: boolean;
  /** The formal editor playback owner is preparing or playing. */
  playbackActive?: boolean;
}

export function ShotManager({
  snapshot,
  view = 'list',
  onViewChange = () => undefined,
  hideHeading = false,
  presentation = 'default',
  shotEditorPresentation = 'default',
  active = true,
  panelVisible = true,
  playbackActive = false,
}: ShotManagerProps): React.JSX.Element {
  const selectedShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
    shotStore.getCurrentShotId,
  );
  const [status, setStatus] = useState('');
  const [templateDialog, setTemplateDialog] =
    useState<ShotTemplateDialogMode | null>(null);
  const [templateImportSession, setTemplateImportSession] =
    useState<ProjectResourceImportSessionState | null>(null);
  const project = snapshot?.project ?? null;
  const compactList = presentation === 'landscape' || presentation === 'docked';
  const effectiveSelectedId =
    project?.shots.some((shot) => shot.id === selectedShotId)
      ? selectedShotId
      : project?.shots[0]?.id ?? null;
  const selectedIndex =
    project?.shots.findIndex((shot) => shot.id === effectiveSelectedId) ??
    -1;
  const selectedShot =
    selectedIndex >= 0 ? project?.shots[selectedIndex] ?? null : null;
  const hasPrivateActions = templateDialog === 'save' && selectedShot?.timelineEvents.some((event) => {
    if (event.type !== 'character-action') return false;
    const layer = selectedShot.layers.find(({ id }) => id === event.layerId);
    if (layer?.source.kind !== 'character') return false;
    const characterId = layer.source.characterId;
    const action = project?.characters.find(({ id }) => id === characterId)
      ?.actions?.find(({ id }) => id === event.actionId);
    return action && 'instanceScope' in action && action.instanceScope !== undefined;
  });

  const mutate = (action: () => Project): Project | null => {
    try {
      const next = action();
      setStatus('');
      return next;
    } catch (error) {
      setStatus(
        error instanceof ShotServiceError || error instanceof Error
          ? error.message
          : '镜头修改失败。',
      );
      return null;
    }
  };

  const createShot = (name: string, durationMs: number): boolean => {
    const next = mutate(() => shotStore.create({ name, durationMs }));
    return next !== null;
  };

  const duplicateSelectedShot = (): void => {
    if (!selectedShot) return;
    mutate(() => shotStore.duplicate(selectedShot.id));
  };

  const duplicateSelectedShotStructure = (
    includeNonDialogueAudio = false,
  ): void => {
    if (!selectedShot) return;
    mutate(() =>
      shotStore.duplicate(selectedShot.id, {
        mode: 'structure-only',
        includeNonDialogueAudio,
      }),
    );
  };

  const removeSelectedShot = (): void => {
    if (
      !selectedShot ||
      !window.confirm(
        `确认移除镜头“${selectedShot.name}”？项目素材和角色不会被删除。`,
      )
    ) {
      return;
    }
    mutate(() => shotStore.remove(selectedShot.id));
  };

  const renameSelectedShot = (name: string): void => {
    if (!selectedShot) return;
    mutate(() => shotStore.rename(selectedShot.id, name));
  };

  const setSelectedShotDuration = (durationMs: number): void => {
    if (!selectedShot) return;
    mutate(() => shotStore.setDuration(selectedShot.id, durationMs));
  };

  const shotTemplateError = (error: unknown): string =>
    error instanceof Error && error.message
      ? error.message
      : '镜头模板操作失败。';

  const saveSelectedShotTemplate = (
    name: string,
    includeNonDialogueAudio: boolean,
  ): string | null => {
    if (!selectedShot) return '请先选择镜头。';
    try {
      shotStore.saveShotTemplate(
        selectedShot.id,
        name,
        includeNonDialogueAudio,
      );
      return null;
    } catch (error) {
      return shotTemplateError(error);
    }
  };

  const createShotFromTemplate = (
    templateId: string,
    name: string,
  ): string | null => {
    try {
      shotStore.createFromTemplate(templateId, name);
      return null;
    } catch (error) {
      return shotTemplateError(error);
    }
  };

  const deleteShotTemplate = (templateId: string): string | null => {
    try {
      shotStore.deleteShotTemplate(templateId);
      return null;
    } catch (error) {
      return shotTemplateError(error);
    }
  };

  const openCrossProjectTemplateImport = async (): Promise<void> => {
    const current = editorProjectStore.getSnapshot();
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    if (!current || openInstanceId === null) {
      setStatus('请先打开项目。');
      return;
    }
    setTemplateDialog(null);
    try {
      const response = await window.pandaStage.projectResourceImport.chooseSource({
        projectRoot: current.projectRoot,
        project: current.project,
        baseRevision: current.revision,
        openInstanceId,
      });
      if (!response.ok) {
        setStatus(response.error.message);
        return;
      }
      if (response.status === 'cancelled') return;
      const templateItems = response.items.filter(
        (item) => item.kind === 'shot-template',
      );
      if (templateItems.length === 0) {
        setStatus('来源工程中没有可导入的镜头模板。');
        return;
      }
      setStatus('');
      setTemplateImportSession({
        sourceToken: response.sourceToken,
        sourceProjectName: response.sourceProjectName,
        items: response.items,
      });
    } catch (error) {
      setStatus(
        error instanceof Error && error.message
          ? error.message
          : '无法打开跨工程模板导入。',
      );
    }
  };

  return (
    <section
      className="shot-manager"
      aria-label={hideHeading ? '镜头' : undefined}
      aria-labelledby={hideHeading ? undefined : 'shot-manager-heading'}
      data-shot-editor-presentation={shotEditorPresentation}
      data-shot-presentation={presentation}
      data-testid="shot-manager"
    >
      <div
        className={
          hideHeading
            ? 'shot-manager-heading shot-manager-heading-visually-hidden'
            : 'shot-manager-heading'
        }
      >
        <div>
          <p className="eyebrow">镜头编排</p>
          <h2 id="shot-manager-heading">镜头管理</h2>
        </div>
        <div>
          <span
            data-project-duration-ms={project ? projectDurationMs(project) : 0}
            data-project-revision={snapshot?.revision ?? 0}
          >
            {project?.shots.length ?? 0} 个镜头 · 总时长{' '}
            {project ? projectDurationMs(project) : 0}ms
          </span>
        </div>
      </div>
      {view === 'create' ? (
        <ShotCreateForm
          disabled={!snapshot}
          onBack={() => onViewChange('list')}
          onCreate={createShot}
          presentation={presentation === 'docked' ? 'default' : presentation}
          suggestedName={nextAvailableShotName(project?.shots ?? [])}
        />
      ) : view === 'auto-scene' ? (
        <AutoScenePanel
          active={active}
          onBack={() => onViewChange('list')}
          panelVisible={panelVisible}
          playbackActive={playbackActive}
          snapshot={snapshot}
        />
      ) : (
        <div className="shot-workspace">
          <ShotList
            disabled={!snapshot}
            key={project?.id ?? 'no-project'}
            onCreate={createShot}
            onMove={(shotId, targetIndex) => {
              mutate(() => shotStore.move(shotId, targetIndex));
            }}
            onSelect={(shotId) => shotStore.select(shotId)}
            project={project}
            projectRoot={snapshot?.projectRoot}
            selectedShotId={effectiveSelectedId}
            selectedActions={
              compactList && selectedShot ? (
                <ShotQuickActions
                  compact={presentation === 'docked'}
                  disabled={!snapshot}
                  index={selectedIndex}
                  onDuplicate={duplicateSelectedShot}
                  onDuplicateStructure={duplicateSelectedShotStructure}
                  onCreateFromTemplate={() => setTemplateDialog('create')}
                  onRemove={removeSelectedShot}
                  onRename={renameSelectedShot}
                  onSaveTemplate={() => setTemplateDialog('save')}
                  onSetDuration={setSelectedShotDuration}
                  shot={selectedShot}
                />
              ) : undefined
            }
            compactDuration={compactList}
            showHeading={!hideHeading}
            showCreateForm={false}
            shots={project?.shots ?? []}
          />
          {compactList ? null : (
            <ShotEditor
              disabled={!snapshot}
              index={selectedIndex}
              key={selectedShot?.id ?? 'empty'}
              onDuplicate={duplicateSelectedShot}
              onDuplicateStructure={duplicateSelectedShotStructure}
              onCreateFromTemplate={() => setTemplateDialog('create')}
              onRemove={removeSelectedShot}
              onRename={renameSelectedShot}
              onSaveTemplate={() => setTemplateDialog('save')}
              onSetDuration={setSelectedShotDuration}
              project={project}
              projectRoot={snapshot?.projectRoot}
              shot={selectedShot}
            />
          )}
        </div>
      )}
      {status ? (
        <output aria-live="polite" className="shot-manager-status">
          {status}
        </output>
      ) : null}
      {templateDialog ? (
        <ShotTemplateDialog
          hasPrivateActions={Boolean(hasPrivateActions)}
          mode={templateDialog}
          onClose={() => setTemplateDialog(null)}
          onCreate={createShotFromTemplate}
          onDelete={deleteShotTemplate}
          onOpenCrossProjectImport={() => {
            void openCrossProjectTemplateImport();
          }}
          onSave={saveSelectedShotTemplate}
          shot={selectedShot}
          templates={project?.shotTemplates ?? []}
        />
      ) : null}
      {snapshot && templateImportSession ? (
        <ProjectResourceImportDialog
          onClose={() => setTemplateImportSession(null)}
          onImported={(result) => {
            setTemplateImportSession(null);
            const createdShotId = result.createdShotIds[0];
            if (createdShotId) shotStore.select(createdShotId);
            setStatus(describeCrossProjectImportResult(result));
          }}
          session={templateImportSession}
          snapshot={snapshot}
        />
      ) : null}
    </section>
  );
}
