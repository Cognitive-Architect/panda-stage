import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { ImageAsset } from '../../../domain';
import { DecorativeIcon } from '../../ui';

export function AssetImagePreview({ asset, projectRoot, fallbackUrl, onClose }: {
  asset: ImageAsset;
  projectRoot?: string;
  fallbackUrl?: string;
  onClose(): void;
}): React.JSX.Element {
  const [image, setImage] = useState<{ url?: string; error?: string }>({});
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
          : image.url ? <img alt={asset.name} src={image.url}
            onError={() => setImage({ error: '无法显示原图。' })} /> : <p role="status">正在读取原图…</p>
          : fallbackUrl && <img alt={asset.name} src={fallbackUrl} />}
      </div>
    </div>, document.body,
  );
}
