import { useState, type DragEvent, type ReactNode } from 'react';
import type { Project, Shot } from '../../../domain';
import { formatShotDuration, formatCompactShotDuration } from './ShotEditor';
import { ShotThumbnail } from './ShotThumbnailView';
import { GripVertical } from 'lucide-react';

const SHOT_DRAG_TYPE = 'application/x-panda-stage-shot';

export interface ShotListItemProps {
  disabled?: boolean;
  index: number;
  project?: Project | null;
  projectRoot?: string;
  selected: boolean;
  shot: Shot;
  onDropShot: (shotId: string, targetIndex: number) => void;
  onSelect: (shotId: string) => void;
  selectedActions?: ReactNode;
  compactDuration?: boolean;
}

export function ShotListItem({
  disabled = false,
  index,
  project,
  projectRoot,
  selected,
  shot,
  onDropShot,
  onSelect,
  selectedActions,
  compactDuration = false,
}: ShotListItemProps): React.JSX.Element {
  const [dragging, setDragging] = useState(false);
  const startDrag = (event: DragEvent<HTMLLIElement>): void => {
    setDragging(true);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(SHOT_DRAG_TYPE, shot.id);
  };
  const drop = (event: DragEvent<HTMLLIElement>): void => {
    event.preventDefault();
    setDragging(false);
    const sourceId = event.dataTransfer.getData(SHOT_DRAG_TYPE);
    if (sourceId) onDropShot(sourceId, index);
  };

  return (
    <li
      className={`${selected ? 'shot-list-item shot-list-item-selected' : 'shot-list-item'}${dragging ? ' shot-list-item-dragging' : ''}`}
      data-shot-id={shot.id}
      data-shot-dragging={dragging ? 'true' : undefined}
      draggable={!disabled}
      onDragOver={(event) => event.preventDefault()}
      onDragStart={startDrag}
      onDragEnd={() => setDragging(false)}
      onDrop={drop}
    >
      <button
        className="shot-list-item-main"
        aria-current={selected ? 'true' : undefined}
        disabled={disabled}
        onClick={() => onSelect(shot.id)}
        type="button"
      >
        <span className="shot-list-item-order" aria-label={`序号 ${index + 1}`}>
          {String(index + 1).padStart(2, '0')}
        </span>
        <ShotThumbnail
          showIndex={false}
          index={index}
          name={shot.name}
          project={project}
          projectRoot={projectRoot}
          shot={shot}
        />
        <span className="shot-list-item-details">
          <strong title={shot.name}>{shot.name}</strong>
        </span>
        <span
          className="shot-list-item-duration"
          title={compactDuration
            ? formatCompactShotDuration(shot.durationMs)
            : formatShotDuration(shot.durationMs)}
        >
          {compactDuration
            ? formatCompactShotDuration(shot.durationMs)
            : formatShotDuration(shot.durationMs)}
        </span>
      </button>
      <div className="shot-list-item-actions-slot" data-testid="shot-action-slot">
        <span className="shot-drag-handle" aria-label="拖拽排序">
          <GripVertical aria-hidden="true" className="ui-icon" focusable="false" size={18} />
        </span>
        {selected && selectedActions ? (
          <div className="shot-list-item-actions" data-testid="shot-selected-actions">
            {selectedActions}
          </div>
        ) : null}
      </div>
    </li>
  );
}
