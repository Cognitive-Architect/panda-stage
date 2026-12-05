import type {
  Asset,
  AssetDropPayload,
} from '../../../domain';
import type {
  AssetLibraryCategory,
} from '../../stores/assetLibrarySelectors';
import type { AssetThumbnailReadResponse } from '../../../shared/asset-thumbnail-api';
import type { AssetCanvasImageReadResponse } from '../../../shared/asset-canvas-image-api';
import { Film, Image, ImageOff, LoaderCircle, Music2, RotateCw } from 'lucide-react';
import { DecorativeIcon, IconButton } from '../../ui';
import { writeAssetDropPayload } from './AssetDropPayload';
import {
  audioMetadataError,
  audioMetadataState,
} from './assetMetadataState';
import { imageAssetUsageLabel } from './assetUsage';

export type ThumbnailMissingReason = 'cache' | 'source' | 'error';
type BackendThumbnailErrorCode = Extract<AssetThumbnailReadResponse | AssetCanvasImageReadResponse, { ok: false }>['error']['code'];

export type ThumbnailState =
  | { status: 'loading' }
  | {
      status: 'missing';
      reason?: ThumbnailMissingReason;
      errorCode?: BackendThumbnailErrorCode | 'RENDERER_THUMBNAIL_DECODE_FAILED';
      failureLayer?: 'backend' | 'renderer-decode';
      message?: string;
      relativePath?: string;
    }
  | { status: 'ready'; dataUrl: string };

const draggedCards = new WeakSet<HTMLElement>();
const cardsWithControlPointer = new WeakSet<HTMLElement>();

export function formatAssetDuration(durationMs: number | undefined): string {
  if (durationMs === undefined) return '时长未知';
  if (durationMs < 60_000) {
    return `${(durationMs / 1_000).toFixed(2)} 秒`;
  }
  const totalSeconds = Math.round(durationMs / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export function thumbnailStateFromResponse(
  response: AssetThumbnailReadResponse,
): ThumbnailState {
  if (response.ok && response.status === 'ready') {
    return { status: 'ready', dataUrl: response.dataUrl };
  }
  if (response.ok) {
    return { status: 'missing', reason: 'cache' };
  }
  return {
    status: 'missing',
    reason:
      response.error.code === 'ASSET_THUMBNAIL_SOURCE_MISSING'
        ? 'source'
        : 'error',
    message: response.error.message,
    errorCode: response.error.code,
    failureLayer: 'backend',
    ...(response.error.relativePath
      ? { relativePath: response.error.relativePath }
      : {}),
  };
}

/** An img error is only a decode failure after Main supplied ready image bytes. */
export function thumbnailStateAfterDecodeError(
  current: ThumbnailState,
  relativePath?: string,
): ThumbnailState {
  if (current.status !== 'ready') return current;
  return {
    status: 'missing',
    reason: 'error',
    failureLayer: 'renderer-decode',
    errorCode: 'RENDERER_THUMBNAIL_DECODE_FAILED',
    message: 'Main returned a ready thumbnail, but Renderer <img> could not decode it.',
    ...(relativePath ? { relativePath } : {}),
  };
}

export function thumbnailStatusLabel(thumbnail: ThumbnailState): string | null {
  if (thumbnail.status === 'ready') return null;
  if (thumbnail.status === 'loading') return '加载缩略图';
  if (thumbnail.reason === 'source') return '源文件缺失';
  if (thumbnail.failureLayer === 'renderer-decode') return '缩略图无法显示';
  if (thumbnail.reason === 'error') return '缩略图读取失败';
  return '缩略图缺失';
}

export function thumbnailDiagnosticTitle(thumbnail?: ThumbnailState): string | undefined {
  if (thumbnail?.status !== 'missing') return undefined;
  return [thumbnail.failureLayer, thumbnail.errorCode, thumbnail.message, thumbnail.relativePath]
    .filter(Boolean).join('\n') || undefined;
}

export interface AssetCardProps {
  asset: Asset;
  category: AssetLibraryCategory;
  contextLabel: string;
  contextName?: string;
  dropPayload: AssetDropPayload;
  selected: boolean;
  dragging: boolean;
  thumbnail: ThumbnailState;
  onSelect: (assetId: string, event?: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => void;
  onActivate?: () => void;
  onDragStart: (assetId: string) => void;
  onBrowserDragStart?: (transfer: DataTransfer) => boolean;
  onDragEnd: () => void;
  onRebuildThumbnail: (assetId: string) => void;
  onThumbnailError: (assetId: string, attempted: ThumbnailState) => void;
  metadataError?: string;
  compact?: boolean;
  rebuilding?: boolean;
}

export function AssetCard({
  asset,
  category,
  contextLabel,
  contextName,
  dropPayload,
  selected,
  dragging,
  thumbnail,
  onSelect,
  onActivate,
  onDragStart,
  onBrowserDragStart,
  onDragEnd,
  onRebuildThumbnail,
  onThumbnailError,
  metadataError,
  compact = false,
  rebuilding = false,
}: AssetCardProps): React.JSX.Element {
  const image = asset.kind === 'image';
  const audioState = audioMetadataState(asset, metadataError);
  const audioError = audioMetadataError(asset, metadataError);
  const sourceMissing =
    image && thumbnail.status === 'missing' && thumbnail.reason === 'source';
  const sourceStatus = sourceMissing
    ? 'missing'
    : thumbnail.status === 'ready' ||
        (thumbnail.status === 'missing' && thumbnail.reason === 'cache')
      ? 'present'
      : 'unknown';
  const typeLabel = onActivate && asset.kind === 'video' ? '视频'
    : onActivate && image && category !== 'character' ? '图片'
    : category === 'character'
      ? '角色'
      : category === 'background'
        ? '未绑定角色'
        : '音频';
  const metadata = image
    ? `${asset.width} × ${asset.height} px`
    : asset.durationMs === undefined
      ? '时长未知'
      : formatAssetDuration(asset.durationMs);
  const compactStatus = rebuilding ? '正在重建缩略图…'
    : image ? thumbnailStatusLabel(thumbnail)
    : audioState === 'error' ? '音频读取失败'
      : audioState === 'pending' ? '正在准备…' : null;
  const recoveryLabel = rebuilding ? '正在重建缩略图'
    : image && thumbnail.status === 'missing' && !sourceMissing ? '重建缩略图'
      : audioState === 'error' ? '重试' : null;
  return (
    <article
      className={[
        'asset-card',
        selected ? 'asset-card-selected' : '',
        dragging ? 'asset-card-dragging' : '',
      ].filter(Boolean).join(' ')}
      data-asset-id={asset.id}
      data-asset-browser-target={compact || undefined}
      data-category={category}
      data-asset-kind={asset.kind}
      title={[contextName ?? asset.name, compact && compactStatus].filter(Boolean).join(' · ')}
      aria-label={contextName}
      aria-description={compact && image ? compactStatus ?? undefined : undefined}
      draggable
      onPointerDownCapture={event => {
        if ((event.target as Element).closest('button, input, textarea, select, a')) cardsWithControlPointer.add(event.currentTarget);
        else cardsWithControlPointer.delete(event.currentTarget);
      }}
      onDoubleClick={event => { if (!(event.target as Element).closest('button, input, textarea, select, a')) onActivate?.(); }}
      onClick={(event) => {
        if (draggedCards.has(event.currentTarget)) {
          draggedCards.delete(event.currentTarget);
          return;
        }
        if (!(event.target as Element).closest('button, input, textarea, select, a')) onSelect(asset.id, event);
      }}
      onDragEnd={(event) => {
        const card = event.currentTarget;
        onDragEnd();
        if (typeof window === 'undefined') {
          draggedCards.delete(card);
          return;
        }
        window.setTimeout(() => {
          draggedCards.delete(card);
        }, 0);
      }}
      onDragStart={(event) => {
        if (cardsWithControlPointer.has(event.currentTarget) || (event.target as Element).closest('button, input, textarea, select, a') ||
          onBrowserDragStart?.(event.dataTransfer) === false) { event.preventDefault(); return; }
        draggedCards.add(event.currentTarget);
        writeAssetDropPayload(event.dataTransfer, dropPayload);
        onDragStart(asset.id);
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(asset.id);
        }
      }}
      aria-pressed={selected}
      role="button"
      tabIndex={0}
    >
      <div
        className="asset-card-preview"
        data-media-kind={asset.kind}
        data-thumbnail-state={image ? rebuilding ? 'rebuilding' : thumbnail.status : undefined}
      >
        {image && thumbnail.status === 'ready' ? (
          <img
            alt=""
            decoding="async"
            loading="lazy"
            onError={() => onThumbnailError(asset.id, thumbnail)}
            src={thumbnail.dataUrl}
          />
        ) : compact ? (
          <DecorativeIcon className="asset-card-compact-icon" icon={image ? thumbnail.status === 'missing' ? ImageOff : Image : asset.kind === 'video' ? Film : Music2} size={18} />
        ) : image ? (
          <div
            className="asset-thumbnail-placeholder"
            data-thumbnail-status={thumbnail.status}
            data-thumbnail-source-status={sourceStatus}
          >
            <DecorativeIcon
              className="asset-thumbnail-icon"
              icon={thumbnail.status === 'missing' ? ImageOff : Image}
              size={24}
            />
            <small>
              {sourceMissing ? '源文件缺失，无法重建缩略图' : thumbnailStatusLabel(thumbnail)}
            </small>
            {thumbnail.status === 'missing' && !sourceMissing ? (
              <button
                onClick={(event) => {
                  event.stopPropagation();
                  onRebuildThumbnail(asset.id);
                }}
                type="button"
              >
                重建
              </button>
            ) : null}
          </div>
        ) : (
          <div
            className="asset-card-audio-placeholder"
            data-audio-metadata-status={audioState ?? undefined}
          >
            <DecorativeIcon
              className="asset-card-audio-icon"
              icon={Music2}
              size={30}
            />
            <span>音频素材</span>
            <small data-testid="asset-audio-metadata-state">
              {audioState === 'ready'
                ? '可用'
                : audioState === 'error'
                  ? '无法读取配音'
                  : '正在准备…'}
            </small>
            {audioError ? (
              <small role="alert" title={audioError}>
                {audioError}
              </small>
            ) : null}
            {audioState === 'error' ? (
              <button
                onClick={(event) => {
                  event.stopPropagation();
                  onRebuildThumbnail(asset.id);
                }}
                type="button"
              >
                重试
              </button>
            ) : null}
          </div>
        )}
        {compact && compactStatus && (
          <div className="asset-card-recovery">
            <span className="asset-library-heading-visually-hidden" role={rebuilding ? 'status' : undefined}>{compactStatus}</span>
            {recoveryLabel && (
              <IconButton variant="secondary" disabled={rebuilding}
                aria-label={recoveryLabel}
                aria-description={image && !rebuilding ? compactStatus ?? undefined : undefined}
                title={rebuilding ? compactStatus : image ? `${compactStatus}，可重建缩略图` : `${recoveryLabel} · ${audioError ?? compactStatus}`}
                icon={<DecorativeIcon icon={rebuilding ? LoaderCircle : RotateCw} size={13} />}
                onDoubleClick={event => event.stopPropagation()}
                onClick={event => { event.stopPropagation(); onRebuildThumbnail(asset.id); }} />
            )}
          </div>
        )}
      </div>
      <span
        className={`asset-card-type-badge asset-card-type-badge-${category}`}
        data-asset-type={category}
      >
        {typeLabel}
      </span>
      <div className="asset-card-copy">
        <strong className="asset-card-name" title={asset.name}>
          {asset.name}
        </strong>
        {(!compact || contextName || contextLabel !== typeLabel) &&
          <span className="asset-card-context" data-shared-image-context={contextName ? true : undefined}>{contextLabel}</span>}
        {image && !compact ? (
          <span
            className="asset-card-usage"
            data-asset-usage={asset.usage}
          >
            用途：{imageAssetUsageLabel(asset.usage)}
          </span>
        ) : null}
        <span className="asset-card-metadata">{metadata}</span>
      </div>
    </article>
  );
}
