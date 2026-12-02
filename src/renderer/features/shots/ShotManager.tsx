import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  projectDurationMs,
  ShotServiceError,
  type DuplicateShotOptions,
  type Project,
  type Shot,
} from '../../../domain';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import {
  shotStore,
  type ShotDuplicateSelection,
} from '../../stores/shotStore';
import { ProjectResourceImportDialog, type ProjectResourceImportSessionState } from '../assets/ProjectResourceImportDialog';
import { describeCrossProjectImportResult } from '../assets/projectResourceImportFlow';
import { AutoScenePanel } from './AutoScenePanel';
import { ShotCreateForm } from './ShotCreateForm';
import { ShotEditor } from './ShotEditor';
import { nextAvailableShotName, ShotList } from './ShotList';
import { ShotObjectEditDialog } from './ShotObjectEditDialog';
import { ShotQuickActions } from './ShotQuickActions';
import {
  buildShotObjectCommands,
  type ShotObjectCommand,
  type ShotObjectEditorKind,
} from './shotObjectCommands';
import { validateShotSessionCommit } from './shotObjectEditing';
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
  /** Monotonic request token from the docked toolbar to open template creation. */
  templateCreateRequestToken?: number;
}

/** An open object editor, bound to the target and project it was opened on. */
interface ShotObjectEditSession {
  shotId: string;
  kind: ShotObjectEditorKind;
  projectInstanceId: number | null;
}

/** A template dialog request, bound to the project instance and optional target Shot. */
interface ShotTemplateRequest {
  mode: ShotTemplateDialogMode;
  shotId: string | null;
  projectInstanceId: number | null;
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
  templateCreateRequestToken = 0,
}: ShotManagerProps): React.JSX.Element {
  const selectedShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
    shotStore.getCurrentShotId,
  );
  const projectInstanceId = useSyncExternalStore(
    editorProjectStore.subscribe,
    editorProjectStore.getProjectInstanceId,
    editorProjectStore.getProjectInstanceId,
  );
  const [status, setStatus] = useState('');
  const [templateRequest, setTemplateRequest] =
    useState<ShotTemplateRequest | null>(null);
  const [objectEdit, setObjectEdit] = useState<ShotObjectEditSession | null>(
    null,
  );
  const [templateImportSession, setTemplateImportSession] =
    useState<ProjectResourceImportSessionState | null>(null);
  const lastTemplateCreateRequestRef = useRef(templateCreateRequestToken);
  const project = snapshot?.project ?? null;
  const compactList = presentation === 'landscape' || presentation === 'docked';
  const objectMenu = presentation === 'docked';
  const effectiveSelectedId =
    project?.shots.some((shot) => shot.id === selectedShotId)
      ? selectedShotId
      : project?.shots[0]?.id ?? null;
  const selectedIndex =
    project?.shots.findIndex((shot) => shot.id === effectiveSelectedId) ??
    -1;
  const selectedShot =
    selectedIndex >= 0 ? project?.shots[selectedIndex] ?? null : null;
  const shotById = (shotId: string | null | undefined): Shot | null =>
    (shotId && project?.shots.find((shot) => shot.id === shotId)) || null;
  const objectEditShot = objectEdit ? shotById(objectEdit.shotId) : null;
  const templateShot = templateRequest
    ? shotById(templateRequest.shotId)
    : null;

  // Target edit and template sessions never outlive their target or project instance.
  useEffect(() => {
    if (
      objectEdit &&
      (!objectEditShot || objectEdit.projectInstanceId !== projectInstanceId)
    ) {
      setObjectEdit(null);
    }
  }, [objectEdit, objectEditShot, projectInstanceId]);
  useEffect(() => {
    if (
      templateRequest &&
      (templateRequest.projectInstanceId !== projectInstanceId ||
        (templateRequest.mode === 'save' && !templateShot))
    ) {
      setTemplateRequest(null);
    }
  }, [templateRequest, templateShot, projectInstanceId]);
  useEffect(() => {
    if (templateCreateRequestToken === lastTemplateCreateRequestRef.current) {
      return;
    }
    lastTemplateCreateRequestRef.current = templateCreateRequestToken;
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    if (!editorProjectStore.getSnapshot() || liveInstanceId === null) {
      setStatus('请先打开项目。');
      return;
    }
    setStatus('');
    setTemplateRequest({
      mode: 'create',
      shotId: null,
      projectInstanceId: liveInstanceId,
    });
  }, [templateCreateRequestToken]);

  const shotHasPrivateActions = (shot: Shot | null): boolean =>
    Boolean(
      shot?.timelineEvents.some((event) => {
        if (event.type !== 'character-action') return false;
        const layer = shot.layers.find(({ id }) => id === event.layerId);
        if (layer?.source.kind !== 'character') return false;
        const characterId = layer.source.characterId;
        const action = project?.characters
          .find(({ id }) => id === characterId)
          ?.actions?.find(({ id }) => id === event.actionId);
        return (
          action &&
          'instanceScope' in action &&
          action.instanceScope !== undefined
        );
      }),
    );

  const shotMutationError = (error: unknown): string =>
    error instanceof ShotServiceError || error instanceof Error
      ? error.message
      : '镜头修改失败。';

  const mutate = (action: () => Project): Project | null => {
    try {
      const next = action();
      setStatus('');
      return next;
    } catch (error) {
      setStatus(shotMutationError(error));
      return null;
    }
  };

  const createShot = (name: string, durationMs: number): boolean => {
    const next = mutate(() => shotStore.create({ name, durationMs }));
    return next !== null;
  };

  const duplicateShot = (
    shotId: string,
    options: DuplicateShotOptions = {},
    selection: ShotDuplicateSelection = 'duplicate',
  ): void => {
    if (!shotById(shotId)) {
      setStatus('该镜头已不在当前项目中。');
      return;
    }
    mutate(() => shotStore.duplicate(shotId, options, selection));
  };

  const removeShot = (shotId: string): void => {
    const target = shotById(shotId);
    if (!target) {
      setStatus('该镜头已不在当前项目中。');
      return;
    }
    if (
      !window.confirm(
        `确认移除镜头“${target.name}”？项目素材和角色不会被删除。`,
      )
    ) {
      return;
    }
    mutate(() => shotStore.remove(shotId));
  };

  const renameShot = (shotId: string, name: string): boolean => {
    if (!shotById(shotId)) {
      setStatus('该镜头已不在当前项目中。');
      return false;
    }
    return mutate(() => shotStore.rename(shotId, name)) !== null;
  };

  const setShotDuration = (shotId: string, durationMs: number): boolean => {
    if (!shotById(shotId)) {
      setStatus('该镜头已不在当前项目中。');
      return false;
    }
    return mutate(() => shotStore.setDuration(shotId, durationMs)) !== null;
  };

  const commitObjectEdit = (
    session: ShotObjectEditSession,
    action: () => Project,
  ): string | null => {
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: session.projectInstanceId,
      shotId: session.shotId,
    });
    if (staleError !== null) {
      setObjectEdit(null);
      return staleError;
    }
    try {
      action();
      setStatus('');
      closeObjectEditor();
      return null;
    } catch (error) {
      return shotMutationError(error);
    }
  };

  const shotTemplateError = (error: unknown): string =>
    error instanceof Error && error.message
      ? error.message
      : '镜头模板操作失败。';

  const openTemplateRequest = (
    mode: ShotTemplateDialogMode,
    shotId: string | null,
  ): void => {
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    if (!liveSnapshot || liveInstanceId === null) {
      setStatus('请先打开项目。');
      return;
    }
    if (
      mode === 'save' &&
      (!shotId ||
        !liveSnapshot.project.shots.some((shot) => shot.id === shotId))
    ) {
      setStatus('该镜头已不在当前项目中。');
      return;
    }
    setStatus('');
    setTemplateRequest({
      mode,
      shotId: mode === 'save' ? shotId : null,
      projectInstanceId: liveInstanceId,
    });
  };

  const saveShotTemplate = (
    session: ShotTemplateRequest,
    name: string,
    includeNonDialogueAudio: boolean,
  ): string | null => {
    if (!session.shotId) {
      setTemplateRequest(null);
      return '该镜头已不在当前项目中。';
    }
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: session.projectInstanceId,
      shotId: session.shotId,
    });
    if (staleError !== null) {
      setTemplateRequest(null);
      return staleError;
    }
    try {
      shotStore.saveShotTemplate(session.shotId, name, includeNonDialogueAudio);
      setStatus('');
      return null;
    } catch (error) {
      return shotTemplateError(error);
    }
  };

  const createShotFromTemplate = (
    session: ShotTemplateRequest,
    templateId: string,
    name: string,
  ): string | null => {
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: session.projectInstanceId,
      shotId: null,
    });
    if (staleError !== null) {
      setTemplateRequest(null);
      return staleError;
    }
    try {
      shotStore.createFromTemplate(templateId, name);
      setStatus('');
      return null;
    } catch (error) {
      return shotTemplateError(error);
    }
  };

  const deleteShotTemplate = (
    session: ShotTemplateRequest,
    templateId: string,
  ): string | null => {
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: session.projectInstanceId,
      shotId: null,
    });
    if (staleError !== null) {
      setTemplateRequest(null);
      return staleError;
    }
    try {
      shotStore.deleteShotTemplate(templateId);
      return null;
    } catch (error) {
      return shotTemplateError(error);
    }
  };

  const focusRowObjectTrigger = (shotId: string): void => {
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(shotId)
        : shotId;
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLButtonElement>(
          `.shot-list-item[data-shot-id="${escaped}"] [data-testid="shot-quick-more"]`,
        )
        ?.focus();
    });
  };

  const openObjectEditor = (
    shotId: string,
    kind: ShotObjectEditorKind,
  ): void => {
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    if (
      !liveSnapshot ||
      liveInstanceId === null ||
      !liveSnapshot.project.shots.some((shot) => shot.id === shotId)
    ) {
      setStatus('该镜头已不在当前项目中。');
      return;
    }
    setStatus('');
    setObjectEdit({ shotId, kind, projectInstanceId: liveInstanceId });
  };

  const closeObjectEditor = (): void => {
    const shotId = objectEdit?.shotId;
    setObjectEdit(null);
    if (shotId) focusRowObjectTrigger(shotId);
  };

  const duplicateSelectedShot = (): void => {
    if (selectedShot) duplicateShot(selectedShot.id);
  };

  const duplicateSelectedShotStructure = (
    includeNonDialogueAudio = false,
  ): void => {
    if (!selectedShot) return;
    duplicateShot(selectedShot.id, {
      mode: 'structure-only',
      includeNonDialogueAudio,
    });
  };

  const removeSelectedShot = (): void => {
    if (selectedShot) removeShot(selectedShot.id);
  };

  const renameSelectedShot = (name: string): void => {
    if (selectedShot) renameShot(selectedShot.id, name);
  };

  const setSelectedShotDuration = (durationMs: number): void => {
    if (selectedShot) setShotDuration(selectedShot.id, durationMs);
  };

  /**
   * One command list per row. The same instance feeds the row's more menu and
   * its right-click menu, and every handler carries the real target Shot.
   * The docked list keeps the current Shot selected after a copy.
   */
  const objectCommandsFor = (shot: Shot): readonly ShotObjectCommand[] =>
    buildShotObjectCommands(shot, {
      onEdit: (kind) => openObjectEditor(shot.id, kind),
      onDuplicate: () => duplicateShot(shot.id, {}, 'preserve-current'),
      onDuplicateStructure: (includeNonDialogueAudio) =>
        duplicateShot(
          shot.id,
          { mode: 'structure-only', includeNonDialogueAudio },
          'preserve-current',
        ),
      onSaveTemplate: () => openTemplateRequest('save', shot.id),
      onRemove: () => removeShot(shot.id),
    });

  const openCrossProjectTemplateImport = async (
    expectedInstanceId: number | null,
  ): Promise<void> => {
    const staleError = validateShotSessionCommit(editorProjectStore, {
      projectInstanceId: expectedInstanceId,
      shotId: null,
    });
    if (staleError !== null) {
      setTemplateRequest(null);
      setStatus(staleError);
      return;
    }
    const current = editorProjectStore.getSnapshot();
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    if (!current || openInstanceId === null) {
      setStatus('请先打开项目。');
      return;
    }
    setTemplateRequest(null);
    try {
      const response = await window.pandaStage.projectResourceImport.chooseSource({
        projectRoot: current.projectRoot,
        project: current.project,
        baseRevision: current.revision,
        openInstanceId,
      });
      if (editorProjectStore.getProjectInstanceId() !== openInstanceId) {
        return;
      }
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
      if (editorProjectStore.getProjectInstanceId() !== openInstanceId) {
        return;
      }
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
            objectCommandsFor={objectMenu ? objectCommandsFor : undefined}
            project={project}
            projectRoot={snapshot?.projectRoot}
            selectedShotId={effectiveSelectedId}
            selectedActions={
              presentation === 'landscape' && selectedShot ? (
                <ShotQuickActions
                  disabled={!snapshot}
                  index={selectedIndex}
                  onDuplicate={duplicateSelectedShot}
                  onDuplicateStructure={duplicateSelectedShotStructure}
                  onCreateFromTemplate={() =>
                    openTemplateRequest('create', null)
                  }
                  onRemove={removeSelectedShot}
                  onRename={renameSelectedShot}
                  onSaveTemplate={() =>
                    openTemplateRequest('save', selectedShot.id)
                  }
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
              onCreateFromTemplate={() => openTemplateRequest('create', null)}
              onRemove={removeSelectedShot}
              onRename={renameSelectedShot}
              onSaveTemplate={() =>
                openTemplateRequest('save', selectedShot?.id ?? null)
              }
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
      {objectEdit &&
      objectEditShot &&
      objectEdit.projectInstanceId === projectInstanceId ? (
        <ShotObjectEditDialog
          disabled={!snapshot}
          key={`${objectEdit.kind}:${objectEdit.shotId}:${objectEdit.projectInstanceId ?? 'none'}`}
          kind={objectEdit.kind}
          onClose={closeObjectEditor}
          onRename={(name) =>
            commitObjectEdit(objectEdit, () =>
              shotStore.rename(objectEdit.shotId, name),
            )
          }
          onSetDuration={(durationMs) =>
            commitObjectEdit(objectEdit, () =>
              shotStore.setDuration(objectEdit.shotId, durationMs),
            )
          }
          shot={objectEditShot}
        />
      ) : null}
      {templateRequest &&
      templateRequest.projectInstanceId === projectInstanceId &&
      (templateRequest.mode === 'create' || templateShot) ? (
        <ShotTemplateDialog
          hasPrivateActions={
            templateRequest.mode === 'save' &&
            shotHasPrivateActions(templateShot)
          }
          key={`${templateRequest.mode}:${templateRequest.shotId ?? 'project'}:${templateRequest.projectInstanceId ?? 'none'}`}
          mode={templateRequest.mode}
          onClose={() => setTemplateRequest(null)}
          onCreate={(templateId, name) =>
            createShotFromTemplate(templateRequest, templateId, name)
          }
          onDelete={(templateId) =>
            deleteShotTemplate(templateRequest, templateId)
          }
          onOpenCrossProjectImport={() => {
            void openCrossProjectTemplateImport(
              templateRequest.projectInstanceId,
            );
          }}
          onSave={(name, includeNonDialogueAudio) =>
            saveShotTemplate(templateRequest, name, includeNonDialogueAudio)
          }
          shot={templateRequest.mode === 'save' ? templateShot : null}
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
