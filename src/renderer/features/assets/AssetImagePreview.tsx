import type { ActionReferenceRegion } from '../../../domain/models/actionReference';
import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { ImageAsset } from '../../../domain';
import { DecorativeIcon } from '../../ui';

export function AssetImagePreview({ asset, projectRoot, fallbackUrl, onClose, onPickRegion }: {
  asset: ImageAsset;
  projectRoot?: string;
  fallbackUrl?: string;
  onClose(): void;
  onPickRegion?(region: ActionReferenceRegion): void;
}): React.JSX.Element {
  const [image, setImage] = useState<{ url?: string; error?: string }>({});
  const pointerOrigin = useRef<{ x: number; y: number; id: number } | undefined>(undefined);
  const relative = (node: HTMLImageElement, x: number, y: number) => {
    const rect = node.getBoundingClientRect();
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    return { x: clamp((x - rect.left) / rect.width), y: clamp((y - rect.top) / rect.height) };
  };
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const { id: assetId, sha256 } = asset;

  useLayoutEffect(() => {
    closeButtonRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    setImage({});
    if (!projectRoot || !sha256) return;
    let active = true;
    let url: string | undefined;
    void window.pandaStage.assets.readCanvasImage({ projectRoot, assetId, sha256 })
      .then(response => {
        if (!active) return;
        if (!response.ok) { setImage({ error: '无法读取原图，请检查源文件是否存在。' }); return; }
        url = URL.createObjectURL(new Blob([new Uint8Array(response.bytes)], { type: response.mimeType }));
        setImage({ url });
      }).catch(() => { if (active) setImage({ error: '无法读取原图，请重试。' }); });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [assetId, sha256, projectRoot]);

  return createPortal(
    <div
      className="asset-thumbnail-preview-overlay"
      data-testid="asset-thumbnail-preview-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else if (event.key === 'Tab') {
          event.preventDefault();
          closeButtonRef.current?.focus();
        }
      }}
      role="presentation"
    >
      <div
        aria-label="图片预览"
        aria-modal="true"
        className="asset-thumbnail-preview-dialog"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
      >
        <button
          aria-label="关闭图片预览"
          className="asset-thumbnail-preview-close"
          onClick={onClose}
          ref={closeButtonRef}
          type="button"
        >
          <DecorativeIcon icon={X} size={18} />
        </button>
        {projectRoot ? image.error ? <p role="alert">{image.error}</p>
          : image.url ? <img alt={asset.name} src={image.url} draggable={!onPickRegion}
            onPointerDown={event => {
              if (!onPickRegion || event.button !== 0) return;
              pointerOrigin.current = { ...relative(event.currentTarget, event.clientX, event.clientY), id: event.pointerId };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerCancel={() => { pointerOrigin.current = undefined; }}
            onPointerUp={event => {
              const original = pointerOrigin.current;
              pointerOrigin.current = undefined;
              if (!original || original.id !== event.pointerId || !onPickRegion) return;
              const last = relative(event.currentTarget, event.clientX, event.clientY);
              const width = Math.abs(last.x - original.x), height = Math.abs(last.y - original.y);
              if (width && height) onPickRegion({ x: Math.min(original.x, last.x), y: Math.min(original.y, last.y), width, height });
            }}
            onError={() => setImage({ error: '无法显示原图。' })} /> : <p role="status">正在读取原图…</p>
          : fallbackUrl && <img alt={asset.name} src={fallbackUrl} />}
      </div>
    </div>, document.body,
  );
}
