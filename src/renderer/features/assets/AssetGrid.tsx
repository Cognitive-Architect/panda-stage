import type {
  AssetLibraryItem,
} from '../../stores/assetLibrarySelectors';
import type { Project } from '../../../domain';
import {
  AssetCard,
  type ThumbnailState,
} from './AssetCard';
import { AnimationLibraryCard } from './AnimationLibraryPanel';
import { AssetObjectMenu, type AssetObjectCommand } from './AssetObjectMenu';
import { assetSelectionMode } from './useAssetBrowserSelection';
import { memo, type ReactNode } from 'react';

export interface AssetGridProps {
  items: readonly AssetLibraryItem[];
  project: Project;
  projectRoot: string;
  selectedAssetId: string | null;
  draggingAssetId: string | null;
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  rebuildingThumbnails?: ReadonlySet<string>;
  onSelect: (assetId: string) => void;
  onDragStart: (assetId: string) => void;
  onDragEnd: () => void;
  onRebuildThumbnail: (assetId: string) => void;
  onThumbnailError: (assetId: string, attempted: ThumbnailState) => void;
  emptyMessage?: string;
  emptyDescription?: string;
  metadataErrors?: Readonly<Record<string, string>>;
  display?: 'grid' | 'list';
  sharedImageIds?: ReadonlySet<string>;
  canDragAsset?(assetId: string): boolean;
  selectedItemIds?: ReadonlySet<string>;
  onItemSelect?(item: AssetLibraryItem, mode?: ReturnType<typeof assetSelectionMode> | 'context'): void;
  onItemActivate?(item: AssetLibraryItem): void;
  onItemDragStart?(item: AssetLibraryItem, dataTransfer: DataTransfer): boolean;
  itemCommands?(item: AssetLibraryItem): readonly AssetObjectCommand[];
  itemEditor?(item: AssetLibraryItem): ReactNode;
  animationPreviewItemId?: string | null;
  previewAvailable?: boolean;
  onCloseAnimationPreview?(): void;
  commandsKey?: string;
}

function AssetGridImpl({
  items,
  project,
  projectRoot,
  selectedAssetId,
  draggingAssetId,
  thumbnails,
  rebuildingThumbnails,
  onSelect,
  onDragStart,
  onDragEnd,
  onRebuildThumbnail,
  onThumbnailError,
  emptyMessage,
  emptyDescription,
  metadataErrors,
  display,
  sharedImageIds,
  canDragAsset,
  selectedItemIds,
  onItemSelect,
  onItemActivate,
  onItemDragStart,
  itemCommands,
  itemEditor,
  animationPreviewItemId,
  previewAvailable,
  onCloseAnimationPreview,
}: AssetGridProps): React.JSX.Element {
  if (items.length === 0) {
    return (
      <div className="asset-library-empty">
        {display ? <strong>{emptyMessage ?? '没有素材'}</strong> : <>

        <span aria-hidden="true">＋</span>
        <strong>{emptyMessage ?? '这个分类还没有素材'}</strong>
        <p>
          {emptyDescription ??
            (emptyMessage
              ? '清除搜索或换一个分类试试。'
              : '使用上方导入入口选择文件，或直接拖入 PNG、JPG、MP3、WAV。')}
        </p>
        </>}
      </div>
    );
  }
  return (
    <div
      aria-label={display === 'list' ? '素材列表' : '素材缩略图网格'}
      className="asset-grid"
      data-display={display}
      data-grid-count={items.length}
    >
      {items.map((item) => {
        const select = onItemSelect
          ? (event?: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => onItemSelect(item, event ? assetSelectionMode(event) : 'single')
          : undefined;
        const selected = selectedItemIds?.has(item.id) ?? false;
        const showContext = Boolean(display && item.kind === 'asset' && sharedImageIds?.has(item.entry.asset.id));
        const label = item.kind === 'animation' ? item.animation.name
          : showContext ? `${item.entry.asset.name}（${item.entry.contextLabel}）` : item.entry.asset.name;
        const card = item.kind === 'animation' ? (
        <AnimationLibraryCard
          animation={item.animation}
          key={item.id}
          project={project}
          projectRoot={projectRoot}
          selected={selected}
          onSelect={select}
          onActivate={onItemActivate ? () => onItemActivate(item) : undefined}
          onBrowserDragStart={onItemDragStart ? transfer => onItemDragStart(item, transfer) : undefined}
          previewOpen={onCloseAnimationPreview ? animationPreviewItemId === item.id : undefined}
          previewAvailable={previewAvailable}
          onClosePreview={onCloseAnimationPreview}
        />
      ) : (
        <AssetCard
          asset={item.entry.asset}
          category={item.entry.category}
          contextLabel={item.entry.contextLabel}
          contextName={showContext ? label : undefined}
          compact={Boolean(display)}
          rebuilding={rebuildingThumbnails?.has(item.entry.asset.id)}
          dragging={draggingAssetId === item.entry.asset.id}
          dropPayload={item.entry.dropPayload}
          key={item.id}
          onDragEnd={onDragEnd}
          onDragStart={onDragStart}
          onBrowserDragStart={transfer =>
            canDragAsset?.(item.entry.asset.id) !== false && onItemDragStart?.(item, transfer) !== false}
          onRebuildThumbnail={onRebuildThumbnail}
          onSelect={select ? (_assetId, event) => select(event) : (assetId) => onSelect(assetId)}
          onActivate={onItemActivate ? () => onItemActivate(item) : undefined}
          onThumbnailError={onThumbnailError}
          metadataError={metadataErrors?.[item.entry.asset.id]}
          selected={onItemSelect ? selected : selectedAssetId === item.entry.asset.id}
          thumbnail={thumbnails[item.entry.asset.id] ?? { status: 'loading' }}
        />
        );
        if (!itemCommands) return card;
        return <AssetObjectMenu key={item.id} itemId={item.id} commands={itemCommands(item)}
          label={label}
          onTarget={() => onItemSelect?.(item, 'context')}>
          {card}
          {itemEditor?.(item)}
        </AssetObjectMenu>;
      })}
    </div>
  );
}

export const AssetGrid = memo(AssetGridImpl, (prev, next) =>
  prev.items === next.items &&
  prev.projectRoot === next.projectRoot &&
  prev.project.assets === next.project.assets &&
  prev.project.animations === next.project.animations &&
  prev.project.characters === next.project.characters &&
  prev.selectedAssetId === next.selectedAssetId &&
  prev.selectedItemIds === next.selectedItemIds &&
  prev.draggingAssetId === next.draggingAssetId &&
  prev.thumbnails === next.thumbnails &&
  prev.rebuildingThumbnails === next.rebuildingThumbnails &&
  prev.display === next.display &&
  prev.sharedImageIds === next.sharedImageIds &&
  prev.metadataErrors === next.metadataErrors &&
  prev.animationPreviewItemId === next.animationPreviewItemId &&
  prev.previewAvailable === next.previewAvailable &&
  prev.commandsKey === next.commandsKey &&
  prev.emptyMessage === next.emptyMessage &&
  prev.emptyDescription === next.emptyDescription &&
  prev.itemEditor === next.itemEditor &&
  Boolean(prev.itemCommands) === Boolean(next.itemCommands) &&
  Boolean(prev.onItemSelect) === Boolean(next.onItemSelect) &&
  Boolean(prev.onItemActivate) === Boolean(next.onItemActivate) &&
  Boolean(prev.onItemDragStart) === Boolean(next.onItemDragStart),
);
