import type { ReactNode } from 'react';
import type { Project, Shot } from '../../../domain';
import { ShotCreateForm } from './ShotCreateForm';
import { ShotListItem } from './ShotListItem';
import type { ShotObjectCommand } from './shotObjectCommands';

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
  project?: Project | null;
  projectRoot?: string;
  selectedShotId: string | null;
  shots: readonly Shot[];
  onCreate: (name: string, durationMs: number) => boolean;
  onMove: (shotId: string, targetIndex: number) => void;
  onSelect: (shotId: string) => void;
  onBack?: () => void;
  showCreateForm?: boolean;
  showHeading?: boolean;
  selectedActions?: ReactNode;
  compactDuration?: boolean;
  /** Docked list: gives every row its own target-bound object commands. */
  objectCommandsFor?: (shot: Shot, index: number) => readonly ShotObjectCommand[];
}

export function ShotList({
  disabled = false,
  project,
  projectRoot,
  selectedShotId,
  shots,
  onCreate,
  onMove,
  onSelect,
  onBack = () => undefined,
  showCreateForm = true,
  showHeading = true,
  selectedActions,
  compactDuration = false,
  objectCommandsFor,
}: ShotListProps): React.JSX.Element {
  const suggestedName = nextAvailableShotName(shots);

  return (
    <aside
      aria-label={showHeading ? undefined : '镜头列表'}
      className="shot-list"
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
      {shots.length === 0 ? (
        <div className="shot-list-empty">
          <strong>还没有镜头</strong>
          <p>先新建一个吧。</p>
        </div>
      ) : (
        <ol>
          {shots.map((shot, index) => (
            <ShotListItem
              disabled={disabled}
              index={index}
              key={shot.id}
              onDropShot={onMove}
              onSelect={onSelect}
              selected={shot.id === selectedShotId}
              project={project}
              projectRoot={projectRoot}
              selectedActions={
                shot.id === selectedShotId ? selectedActions : undefined
              }
              shot={shot}
              compactDuration={compactDuration}
              objectCommands={objectCommandsFor?.(shot, index)}
            />
          ))}
        </ol>
      )}
      {showCreateForm ? (
        <ShotCreateForm
          disabled={disabled}
          onBack={onBack}
          onCreate={onCreate}
          suggestedName={suggestedName}
        />
      ) : null}
    </aside>
  );
}
