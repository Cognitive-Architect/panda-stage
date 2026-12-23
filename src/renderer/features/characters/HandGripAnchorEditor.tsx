import type { MouseEvent } from 'react';
import type { AffineMatrix2D } from '../../../shared/affine-matrix';
import { Button } from '../../ui';

export interface HandGripAnchors {
  readonly original: { readonly x: number; readonly y: number };
  readonly replacement: { readonly x: number; readonly y: number };
}

interface HandSurfaceSpec {
  readonly label: string;
  readonly prefix: '原手型握点' | '新手型握点';
  readonly width: number;
  readonly height: number;
  readonly src: string | null;
  readonly point: { readonly x: number; readonly y: number };
  readonly onPoint: (point: { readonly x: number; readonly y: number }) => void;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

function pickPixelPoint(event: MouseEvent<HTMLDivElement>, width: number, height: number) {
  const media = event.currentTarget.querySelector('.hand-grip-image-frame');
  const mediaRect = media?.getBoundingClientRect();
  const rect = mediaRect && mediaRect.width > 0 && mediaRect.height > 0
    ? mediaRect
    : event.currentTarget.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const x = Math.max(0, Math.min(width, ((event.clientX - rect.left) / rect.width) * width));
  const y = Math.max(0, Math.min(height, ((event.clientY - rect.top) / rect.height) * height));
  return { x: round1(x), y: round1(y) };
}

function HandAnchorSurface({ label, prefix, width, height, src, point, onPoint }: HandSurfaceSpec) {
  const pctX = width > 0 ? (point.x / width) * 100 : 50;
  const pctY = height > 0 ? (point.y / height) * 100 : 50;
  return (
    <div className="hand-grip-surface">
      <div className="hand-grip-surface-label">
        <span>{label}</span>
        <span>{width}×{height}</span>
      </div>
      <div
        className="hand-grip-canvas"
        role="button"
        tabIndex={0}
        aria-label={`在${label}上点击设置握点`}
        data-testid={`hand-grip-pick-${prefix === '原手型握点' ? 'original' : 'replacement'}`}
        onClick={(event) => {
          const picked = pickPixelPoint(event, width, height);
          if (picked) onPoint(picked);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') { event.preventDefault(); onPoint({ x: Math.max(0, round1(point.x - 1)), y: point.y }); }
          if (event.key === 'ArrowRight') { event.preventDefault(); onPoint({ x: Math.min(width, round1(point.x + 1)), y: point.y }); }
          if (event.key === 'ArrowUp') { event.preventDefault(); onPoint({ x: point.x, y: Math.max(0, round1(point.y - 1)) }); }
          if (event.key === 'ArrowDown') { event.preventDefault(); onPoint({ x: point.x, y: Math.min(height, round1(point.y + 1)) }); }
        }}
      >
        <div className="hand-grip-image-frame">
          {src ? <img alt={label} draggable={false} src={src} /> : <span className="hand-grip-empty">无缩略图</span>}
          <span
            className="hand-grip-crosshair"
            style={{ left: `${pctX}%`, top: `${pctY}%` }}
            aria-hidden="true"
          />
        </div>
      </div>
      <div className="hand-grip-coords">
        <label>
          X
          <input
            aria-label={`${prefix} X`}
            type="number"
            step="0.5"
            value={point.x}
            onChange={(event) => {
              const value = Number(event.currentTarget.value);
              if (Number.isFinite(value)) onPoint({ x: value, y: point.y });
            }}
          />
        </label>
        <label>
          Y
          <input
            aria-label={`${prefix} Y`}
            type="number"
            step="0.5"
            value={point.y}
            onChange={(event) => {
              const value = Number(event.currentTarget.value);
              if (Number.isFinite(value)) onPoint({ x: point.x, y: value });
            }}
          />
        </label>
      </div>
    </div>
  );
}

export function HandGripAnchorEditor({
  originalLabel,
  originalSrc,
  originalWidth,
  originalHeight,
  replacementLabel,
  replacementSrc,
  replacementWidth,
  replacementHeight,
  anchors,
  alignment,
  previewError,
  onChange,
  onReset,
}: {
  originalLabel: string;
  originalSrc: string | null;
  originalWidth: number;
  originalHeight: number;
  replacementLabel: string;
  replacementSrc: string | null;
  replacementWidth: number;
  replacementHeight: number;
  anchors: HandGripAnchors;
  alignment: AffineMatrix2D | null;
  previewError?: string;
  onChange: (next: HandGripAnchors) => void;
  onReset: () => void;
}) {
  const mappedReplacement = alignment
    ? {
        x: alignment.a * anchors.replacement.x + alignment.c * anchors.replacement.y + alignment.tx,
        y: alignment.b * anchors.replacement.x + alignment.d * anchors.replacement.y + alignment.ty,
      }
    : null;
  const gapPx = mappedReplacement
    ? Math.hypot(mappedReplacement.x - anchors.original.x, mappedReplacement.y - anchors.original.y)
    : null;
  const previewScale = Math.min(1, 120 / Math.max(1, originalWidth, originalHeight));

  return (
    <details className="hand-grip-anchor-editor" data-testid="hand-grip-anchor-editor" open>
      <summary>握点对齐</summary>
      <div className="hand-grip-grid">
        <HandAnchorSurface
          label={originalLabel}
          prefix="原手型握点"
          width={originalWidth}
          height={originalHeight}
          src={originalSrc}
          point={anchors.original}
          onPoint={(original) => onChange({ ...anchors, original })}
        />
        <HandAnchorSurface
          label={replacementLabel}
          prefix="新手型握点"
          width={replacementWidth}
          height={replacementHeight}
          src={replacementSrc}
          point={anchors.replacement}
          onPoint={(replacement) => onChange({ ...anchors, replacement })}
        />
        <div className="hand-grip-surface">
          <div className="hand-grip-surface-label">
            <span>对齐预览</span>
            <span>{gapPx !== null ? `偏差 ${gapPx.toFixed(1)} px` : '—'}</span>
          </div>
          <div
            className="hand-grip-preview"
            data-testid="hand-grip-anchor-preview"
            data-gap-px={gapPx !== null ? gapPx.toFixed(3) : ''}
          >
            <div
              className="hand-grip-preview-stage"
              style={{
                width: Math.max(1, originalWidth * previewScale),
                height: Math.max(1, originalHeight * previewScale),
              }}
            >
              {originalSrc && (
                <img
                  alt=""
                  aria-hidden="true"
                  className="hand-grip-preview-original"
                  draggable={false}
                  src={originalSrc}
                  style={{ width: '100%', height: '100%' }}
                />
              )}
              {replacementSrc && alignment && (
                <img
                  alt=""
                  aria-hidden="true"
                  className="hand-grip-preview-replacement"
                  draggable={false}
                  src={replacementSrc}
                  style={{
                    width: replacementWidth * previewScale,
                    height: replacementHeight * previewScale,
                    transformOrigin: '0 0',
                    transform: `matrix(${alignment.a}, ${alignment.b}, ${alignment.c}, ${alignment.d}, ${alignment.tx * previewScale}, ${alignment.ty * previewScale})`,
                  }}
                />
              )}
              <span
                className="hand-grip-crosshair"
                style={{
                  left: `${originalWidth > 0 ? (anchors.original.x / originalWidth) * 100 : 50}%`,
                  top: `${originalHeight > 0 ? (anchors.original.y / originalHeight) * 100 : 50}%`,
                }}
                aria-hidden="true"
              />
            </div>
          </div>
          <Button type="button" variant="secondary" onClick={onReset}>重置握点</Button>
        </div>
      </div>
      {previewError && <p role="alert" className="hand-grip-error">{previewError}</p>}
    </details>
  );
}
