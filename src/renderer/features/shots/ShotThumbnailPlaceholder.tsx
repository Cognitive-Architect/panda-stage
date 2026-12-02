import { Image, ImageOff, LoaderCircle, TriangleAlert } from 'lucide-react';

export interface ShotThumbnailPlaceholderProps {
  showIndex?: boolean;
  fingerprint?: string;
  index: number;
  message?: string;
  name: string;
  shotId?: string;
  status?: ShotThumbnailPlaceholderStatus;
}

export type ShotThumbnailPlaceholderStatus =
  | 'empty'
  | 'loading'
  | 'missing'
  | 'error';

export function ShotThumbnailPlaceholder({
  fingerprint,
  index,
  message,
  name,
  shotId,
  status,
  showIndex = true,
}: ShotThumbnailPlaceholderProps): React.JSX.Element {
  const StatusIcon = status === 'loading' ? LoaderCircle
    : status === 'error' ? TriangleAlert : status === 'missing' ? ImageOff : Image;
  return (
    <div
      className="shot-thumbnail-placeholder"
      aria-label={`${name} 缩略图占位${message ? `：${message}` : ''}`}
      title={message}
      data-thumbnail-compact={!showIndex || undefined}
      data-thumbnail-shot-id={shotId}
      data-shot-thumbnail="true"
      data-thumbnail-fingerprint={fingerprint}
      data-thumbnail-status={status}
      data-testid="shot-thumbnail"
    >
      {showIndex ? <span aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
        : <StatusIcon aria-hidden="true" size={16} />}
      {status ? (
        <span className="shot-thumbnail-message">{message}</span>
      ) : null}
    </div>
  );
}
