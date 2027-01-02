import type { DragEvent, KeyboardEvent, ReactNode } from 'react';
import type { Project, Shot } from '../../../domain';
import { ShotListItem, type ShotInlineEditDraft } from './ShotListItem';
import type {
  ShotObjectCommand,
  ShotObjectEditorKind,
} from './shotObjectCommands';
import {
  resolveShotListDropTarget,
  SHOT_DRAG_TYPE,
  type ShotDragPreview,
  type ShotDropEdge,
  type ShotListRowBounds,
} from './shotReorder';

function measureShotListRows(listElement: HTMLOListElement): ShotListRowBounds[] {
  const rows: ShotListRowBounds[] = [];
  for (const element of listElement.querySelectorAll<HTMLLIElement>(
    ':scope > .shot-list-item[data-shot-id]',
  )) {
    const id = element.dataset.shotId;
    if (!id) continue;
    const rect = element.getBoundingClientRect();
    rows.push({ id, top: rect.top, bottom: rect.bottom });
  }
  return rows;
}

export function nextAvailableShotName(
  shots: readonly Pick<Shot, 'name'>[],
): string {
  const names = new Set(
    shots.map((shot) => shot.name.trim().toLocaleLowerCase()),
  );
  let suffix = shots.length + 1;
  while (names.has(`镜头 ${suffix}`.toLocaleLowerCase())) suffix += 1;
  return `镜头 ${suffix}`;
}

export interface ShotListProps {
  disabled?: boolean;
  /** False when the Shots tab or host panel is hidden, suppressing thumbnail work. */
  thumbnailsActive?: boolean;
  project?: Project | null;
  projectRoot?: string;
  selectedShotId: string | null;
  shots: readonly Shot[];
  onSelect: (shotId: string) => void;
  showHeading?: boolean;
  /** Docked list: gives every row its own target-bound object commands. */
  objectCommandsFor: (shot: Shot, index: number) => readonly ShotObjectCommand[];
  /** Docked list: compact inline creation draft row rendered at top of list. */
  inlineCreateSlot?: ReactNode;
  /** Docked list: active inline row edit state, owned by ShotManager. */
  inlineEdit?: (ShotInlineEditDraft & { readonly shotId: string }) | null;
  /** Docked list: local drag preview and lifecycle callbacks owned by ShotManager. */
  dragDisabled?: boolean;
  dragPreview?: ShotDragPreview | null;
  onDragStartShot?: (shotId: string) => boolean;
  onDragOverShot?: (targetId: string, edge: ShotDropEdge) => boolean;
  onDragLeaveList?: () => void;
  onDropShotEdge?: (
    targetId: string,
    edge: ShotDropEdge,
    transferredSourceId: string,
  ) => void;
  onDragEndShot?: () => void;
  onStartInlineEdit?: (shotId: string, kind: ShotObjectEditorKind) => void;
  onInlineEditDraftChange?: (
    shotId: string,
    patch: Partial<Pick<ShotInlineEditDraft, 'value' | 'touched' | 'error'>>,
  ) => void;
  onCommitInlineRename?: (shotId: string, name: string) => string | null;
  onCommitInlineDuration?: (shotId: string, durationMs: number) => string | null;
  onCancelInlineEdit?: (shotId: string) => void;
  onRowKeyDown?: (
    event: KeyboardEvent<HTMLElement>,
    shot: Shot,
    index: number,
  ) => void;
}

export function ShotList({
  disabled = false,
  thumbnailsActive = true,
  project,
  projectRoot,
  selectedShotId,
  shots,
  onSelect,
  showHeading = true,
  objectCommandsFor,
  inlineCreateSlot,
  inlineEdit = null,
  dragDisabled = false,
  dragPreview = null,
  onDragStartShot,
  onDragOverShot,
  onDragLeaveList,
  onDropShotEdge,
  onDragEndShot,
  onStartInlineEdit,
  onInlineEditDraftChange,
  onCommitInlineRename,
  onCommitInlineDuration,
  onCancelInlineEdit,
  onRowKeyDown,
}: ShotListProps): React.JSX.Element {

  const handleListDragOver = (event: DragEvent<HTMLOListElement>): void => {
    if (!onDragOverShot) return;
    const hit = resolveShotListDropTarget(
      event.clientY,
      measureShotListRows(event.currentTarget),
    );
    if (!hit) {
      onDragLeaveList?.();
      return;
    }
    if (!onDragOverShot(hit.targetId, hit.edge)) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  };

  const handleListDrop = (event: DragEvent<HTMLOListElement>): void => {
    if (!onDropShotEdge) return;
    const hit = resolveShotListDropTarget(
      event.clientY,
      measureShotListRows(event.currentTarget),
    );
    if (!hit) {
      onDragEndShot?.();
      return;
    }
    const transferredSourceId = event.dataTransfer.getData(SHOT_DRAG_TYPE);
    if (transferredSourceId) {
      event.preventDefault();
    }
    onDropShotEdge(hit.targetId, hit.edge, transferredSourceId);
  };

  return (
    <aside
      aria-label={showHeading ? undefined : '镜头列表'}
      className="shot-list"
      data-shot-list-keyboard-scope="true"
      data-testid="shot-list-view"
    >
      <div
        className={
          showHeading
            ? 'shot-list-heading'
            : 'shot-list-heading shot-list-heading-visually-hidden'
        }
      >
        <h3>镜头列表</h3>
        <span>{shots.length} 个镜头</span>
      </div>
      {inlineCreateSlot}
      {shots.length === 0 ? (
          <p
            className="shot-list-empty shot-list-empty-compact"
            data-testid="shot-list-empty"
          >
            暂无镜头，点击 + 新建
          </p>
      ) : (
        <ol
          onDragLeave={(event) => {
            if (!onDragLeaveList) return;
            const related = event.relatedTarget as Node | null;
            if (!related || !event.currentTarget.contains(related)) {
              onDragLeaveList();
            }
          }}
          onDragOver={onDragOverShot ? handleListDragOver : undefined}
          onDrop={onDropShotEdge ? handleListDrop : undefined}
        >
          {shots.map((shot, index) => (
            <ShotListItem
              disabled={disabled}
              dragDisabled={dragDisabled}
              dropEdge={
                dragPreview && dragPreview.targetId === shot.id
                  ? dragPreview.edge
                  : null
              }
              index={index}
              inlineEditDraft={
                inlineEdit?.shotId === shot.id ? inlineEdit : null
              }
              isDragging={dragPreview?.sourceId === shot.id}
              key={shot.id}
              onCancelInlineEdit={onCancelInlineEdit}
              onCommitInlineDuration={onCommitInlineDuration}
              onCommitInlineRename={onCommitInlineRename}
              onDragEndShot={onDragEndShot}
              onDragStartShot={onDragStartShot}
              onInlineEditDraftChange={onInlineEditDraftChange}
              onRowKeyDown={onRowKeyDown}
              onSelect={onSelect}
              onStartInlineEdit={onStartInlineEdit}
              selected={shot.id === selectedShotId}
              project={project}
              projectRoot={projectRoot}
              shot={shot}
              thumbnailActive={thumbnailsActive}
              objectCommands={objectCommandsFor(shot, index)}
            />
          ))}
        </ol>
      )}
    </aside>
  );
}
