import type { MouseEvent } from 'react';
import type { AffineMatrix2D } from '../../../shared/affine-matrix';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';

export interface HandGripAnchors {
  readonly original: { readonly x: number; readonly y: number };
  readonly replacement: { readonly x: number; readonly y: number };
}

export interface HandAnchorBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface HandSurfaceSpec {
  readonly label: string;
  readonly prefix: '原手型握点' | '新手型握点';
  readonly bounds: HandAnchorBounds;
  readonly src: string | null;
  readonly disabled?: boolean;
  readonly point: { readonly x: number; readonly y: number };
  readonly onPoint: (point: { readonly x: number; readonly y: number }) => void;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

function pickPixelPoint(event: MouseEvent<HTMLDivElement>, bounds: HandAnchorBounds) {
  const media = event.currentTarget.querySelector('.hand-grip-image-frame');
  const mediaRect = media?.getBoundingClientRect();
  const rect = mediaRect && mediaRect.width > 0 && mediaRect.height > 0
    ? mediaRect
    : event.currentTarget.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const rx = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  const ry = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
  return {
    x: round1(bounds.x + rx * bounds.width),
    y: round1(bounds.y + ry * bounds.height),
  };
}

function HandAnchorSurface({ label, prefix, bounds, src, disabled = false, point, onPoint }: HandSurfaceSpec) {
  const minX = bounds.x;
  const maxX = bounds.x + bounds.width;
  const minY = bounds.y;
  const maxY = bounds.y + bounds.height;
  const pctX = bounds.width > 0 ? ((point.x - bounds.x) / bounds.width) * 100 : 50;
  const pctY = bounds.height > 0 ? ((point.y - bounds.y) / bounds.height) * 100 : 50;
  return (
    <div className="hand-grip-surface">
      <div className="hand-grip-surface-label">
        <span>{label}</span>
        <span>{bounds.width}×{bounds.height}</span>
      </div>
      <div
        className="hand-grip-canvas"
        role="button"
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : 0}
        aria-label={`在${label}上点击设置握点`}
        data-testid={`hand-grip-pick-${prefix === '原手型握点' ? 'original' : 'replacement'}`}
        onClick={(event) => {
          if (disabled) return;
          const picked = pickPixelPoint(event, bounds);
          if (picked) onPoint(picked);
        }}
        onKeyDown={(event) => {
          if (disabled) return;
          if (event.key === 'ArrowLeft') { event.preventDefault(); onPoint({ x: Math.max(minX, round1(point.x - 1)), y: point.y }); }
          if (event.key === 'ArrowRight') { event.preventDefault(); onPoint({ x: Math.min(maxX, round1(point.x + 1)), y: point.y }); }
          if (event.key === 'ArrowUp') { event.preventDefault(); onPoint({ x: point.x, y: Math.max(minY, round1(point.y - 1)) }); }
          if (event.key === 'ArrowDown') { event.preventDefault(); onPoint({ x: point.x, y: Math.min(maxY, round1(point.y + 1)) }); }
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
        <NumericField
          label={`${prefix} X`}
          scrubLabel="X"
          value={String(point.x)}
          step={0.5}
          disabled={disabled}
          scope={prefix}
          onEmptyCommit={() => {}}
          onCommit={(x) => onPoint({ x, y: point.y })}
        />
        <NumericField
          label={`${prefix} Y`}
          scrubLabel="Y"
          value={String(point.y)}
          step={0.5}
          disabled={disabled}
          scope={prefix}
          onEmptyCommit={() => {}}
          onCommit={(y) => onPoint({ x: point.x, y })}
        />
      </div>
    </div>
  );
}

export function HandGripAnchorEditor({
  originalLabel,
  originalSrc,
  originalBounds,
  replacementLabel,
  replacementSrc,
  replacementBounds,
  anchors,
  alignment,
  previewError,
  disabled = false,
  onChange,
  onReset,
}: {
  originalLabel: string;
  originalSrc: string | null;
  originalBounds: HandAnchorBounds;
  replacementLabel: string;
  replacementSrc: string | null;
  replacementBounds: HandAnchorBounds;
  anchors: HandGripAnchors;
  alignment: AffineMatrix2D | null;
  previewError?: string;
  disabled?: boolean;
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
  const previewScale = Math.min(1, 120 / Math.max(1, originalBounds.width, originalBounds.height));
  const origPctX = originalBounds.width > 0 ? ((anchors.original.x - originalBounds.x) / originalBounds.width) * 100 : 50;
  const origPctY = originalBounds.height > 0 ? ((anchors.original.y - originalBounds.y) / originalBounds.height) * 100 : 50;
  const repTx = alignment
    ? (alignment.a * replacementBounds.x + alignment.c * replacementBounds.y + alignment.tx - originalBounds.x) * previewScale
    : 0;
  const repTy = alignment
    ? (alignment.b * replacementBounds.x + alignment.d * replacementBounds.y + alignment.ty - originalBounds.y) * previewScale
    : 0;

  return (
    <details className="hand-grip-anchor-editor" data-testid="hand-grip-anchor-editor" open>
      <summary>握点对齐</summary>
      <div className="hand-grip-grid">
        <HandAnchorSurface
          label={originalLabel}
          prefix="原手型握点"
          bounds={originalBounds}
          src={originalSrc}
          disabled={disabled}
          point={anchors.original}
          onPoint={(original) => onChange({ ...anchors, original })}
        />
        <HandAnchorSurface
          label={replacementLabel}
          prefix="新手型握点"
          bounds={replacementBounds}
          src={replacementSrc}
          disabled={disabled}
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
                width: Math.max(1, originalBounds.width * previewScale),
                height: Math.max(1, originalBounds.height * previewScale),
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
                    width: replacementBounds.width * previewScale,
                    height: replacementBounds.height * previewScale,
                    transformOrigin: '0 0',
                    transform: `matrix(${alignment.a}, ${alignment.b}, ${alignment.c}, ${alignment.d}, ${repTx}, ${repTy})`,
                  }}
                />
              )}
              <span
                className="hand-grip-crosshair"
                style={{ left: `${origPctX}%`, top: `${origPctY}%` }}
                aria-hidden="true"
              />
            </div>
          </div>
          <Button type="button" variant="secondary" disabled={disabled} onClick={onReset}>重置握点</Button>
        </div>
      </div>
      {previewError && <p role="alert" className="hand-grip-error">{previewError}</p>}
    </details>
  );
}
