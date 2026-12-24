import { useId, useLayoutEffect, useRef, type KeyboardEventHandler, type ReactNode } from 'react';
import { ArrowLeft, Link2, LockKeyhole, LogIn, Maximize2, MessageSquareText, ScanLine } from 'lucide-react';
import type {
  CanvasViewportMode,
  Point,
  ViewportTransform,
  VisualLocalRect,
} from '../../../domain';
import { DecorativeIcon, IconButton } from '../../ui';
import type { FlaGraphicEditMode } from './flaGraphicEditScope';

export interface CanvasToolbarProps {
  mode: CanvasViewportMode;
  point: Point | null;
  transform: ViewportTransform;
  showStatus?: boolean;
  selectionLocationLabel?: string;
  cameraControl?: ReactNode;
  review?: { open: boolean; count: number; toggle: () => void };
  parentControl?: ReactNode;
  flaGraphicEditAvailable?: boolean;
  flaGraphicSharedEditAvailable?: boolean;
  flaGraphicEditActive?: boolean;
  flaGraphicEditMode?: FlaGraphicEditMode;
  canEnterSelected?: boolean;
  readOnlySelected?: boolean;
  onToggleFlaGraphicEdit?: () => void;
  onToggleFlaGraphicSharedEdit?: () => void;
  onEnterSelected?: () => void;
  onReturn?: () => void;
  onFlaGraphicEditKeyDownCapture?: KeyboardEventHandler<HTMLDivElement>;
  onViewModeChange?: (mode: CanvasViewportMode) => void;
  navigationCustomized?: boolean;
  onControlBoundsChange?: (bounds: readonly VisualLocalRect[]) => void;
}

/**
 * Lightweight viewport chrome for status and the selected Structured FLA
 * instance's hierarchical edit actions.
 */
export function CanvasToolbar({
  mode,
  point,
  transform,
  showStatus = true,
  selectionLocationLabel,
  cameraControl,
  review,
  parentControl,
  flaGraphicEditAvailable = false,
  flaGraphicSharedEditAvailable = true,
  flaGraphicEditActive = false,
  flaGraphicEditMode = 'instance',
  canEnterSelected = false,
  readOnlySelected = false,
  onToggleFlaGraphicEdit = () => undefined,
  onToggleFlaGraphicSharedEdit = () => undefined,
  onEnterSelected = () => undefined,
  onReturn = () => undefined,
  onFlaGraphicEditKeyDownCapture,
  onViewModeChange,
  navigationCustomized = false,
  onControlBoundsChange,
}: CanvasToolbarProps): React.JSX.Element {
  const returnTooltipId = `fla-group-edit-return-${useId()}`;
  const enterTooltipId = `fla-group-edit-enter-${useId()}`;
  const readOnlyTooltipId = `fla-group-edit-readonly-${useId()}`;
  const sharedTooltipId = `fla-group-edit-shared-${useId()}`;

  const chrome = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = chrome.current;
    const viewport = root?.parentElement;
    if (!root || !viewport || !onControlBoundsChange) return;

    let controls: Element[] = [];
    let previous = '';
    const measure = () => {
      const frame = viewport.getBoundingClientRect();
      const x = frame.left + viewport.clientLeft;
      const y = frame.top + viewport.clientTop;
      const bounds = controls.flatMap(control => {
        if (control.closest('details:not([open])') && !control.matches('details')) return [];
        const box = control.getBoundingClientRect();
        const left = Math.max(0, box.left - x);
        const top = Math.max(0, box.top - y);
        const right = Math.min(viewport.clientWidth, box.right - x);
        const bottom = Math.min(viewport.clientHeight, box.bottom - y);
        return right > left && bottom > top ? [{ x: left, y: top, width: right - left, height: bottom - top }] : [];
      });
      const current = JSON.stringify(bounds);
      if (current === previous) return;
      previous = current;
      onControlBoundsChange(bounds);
    };
    const resize = new ResizeObserver(measure);
    const synchronize = () => {
      resize.disconnect();
      resize.observe(viewport);
      controls = [...root.querySelectorAll('[data-canvas-interactive-chrome="true"]')];
      controls.forEach(control => resize.observe(control));
      measure();
    };
    const mutations = new MutationObserver(synchronize);
    mutations.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'hidden'] });
    synchronize();
    return () => { resize.disconnect(); mutations.disconnect(); };
  }, [onControlBoundsChange]);

  return (
    <div
      ref={chrome}
      className="canvas-toolbar canvas-viewport-chrome"
      data-testid="canvas-toolbar-feedback"
      aria-label="画布状态"
    >
      {onViewModeChange ? (
        <div className="canvas-viewport-navigation" role="group" aria-label="画布视口" data-canvas-interactive-chrome="true">
          <IconButton variant="secondary" aria-label="适应窗口" title="适应窗口"
            aria-pressed={mode === 'fit' && !navigationCustomized} data-testid="canvas-mode-fit"
            icon={<DecorativeIcon icon={Maximize2} size={15} />} onClick={() => onViewModeChange('fit')} />
          <IconButton variant="secondary" aria-label="1:1 像素" title="1:1 像素"
            aria-pressed={mode === 'actual' && !navigationCustomized} data-testid="canvas-mode-actual"
            icon={<DecorativeIcon icon={ScanLine} size={15} />} onClick={() => onViewModeChange('actual')} />
          <output data-testid="canvas-mode-feedback" aria-label="画布显示倍率">{(transform.scale * 100).toFixed(1)}%</output>
          {selectionLocationLabel && <output className="canvas-selection-location" data-testid="canvas-selection-location"
            title={selectionLocationLabel}>{selectionLocationLabel}</output>}
          {review && <IconButton variant="secondary" aria-label="导演批注" data-testid="review-toggle"
            title={review.count ? `导演批注（${review.count}）` : '导演批注'}
            aria-pressed={review.open} data-has-marks={review.count > 0}
            icon={<DecorativeIcon icon={MessageSquareText} size={15} />} onClick={review.toggle} />}
        </div>
      ) : null}
      {showStatus ? (
        <>
          {!onViewModeChange && <output
            className="canvas-mode-feedback"
            data-testid="canvas-mode-feedback"
          >
            {mode === 'fit' ? '适应窗口' : '1:1 像素 · 可滚动查看'}
            {' · '}
            {(transform.scale * 100).toFixed(1)}%
          </output>}
          <output
            data-testid="canvas-pointer-coordinate"
            hidden={!point}
          >
            {point ? `x ${point.x.toFixed(1)} · y ${point.y.toFixed(1)}` : null}
          </output>
        </>
      ) : null}
      {parentControl}
      {cameraControl}
      {flaGraphicEditAvailable ? (
        <div
          className="canvas-group-edit-control"
          data-canvas-interactive-chrome="true"
          data-testid="fla-group-edit-control"
          onKeyDownCapture={onFlaGraphicEditKeyDownCapture}
        >
          {flaGraphicEditActive ? (
            <>
              <span className="canvas-group-edit-tooltip-anchor">
                <button
                  aria-describedby={returnTooltipId}
                  aria-label="返回上级"
                  className="canvas-group-edit-icon"
                  data-ui-button
                  data-ui-size="icon"
                  data-ui-variant="secondary"
                  onClick={onReturn}
                  title="返回上级"
                  type="button"
                >
                  <ArrowLeft aria-hidden="true" focusable="false" size={16} />
                </button>
                <span className="canvas-group-edit-tooltip" id={returnTooltipId} role="tooltip">
                  返回上级
                </span>
              </span>
              {canEnterSelected ? (
                <span className="canvas-group-edit-tooltip-anchor">
                  <button
                    aria-describedby={enterTooltipId}
                    aria-label="进入子元件"
                    className="canvas-group-edit-icon"
                    data-ui-button
                    data-ui-size="icon"
                    data-ui-variant="secondary"
                    onClick={onEnterSelected}
                    title="进入"
                    type="button"
                  >
                    <LogIn aria-hidden="true" focusable="false" size={16} />
                  </button>
                  <span className="canvas-group-edit-tooltip" id={enterTooltipId} role="tooltip">
                    进入
                  </span>
                </span>
              ) : null}
              {readOnlySelected ? (
                <span
                  aria-describedby={readOnlyTooltipId}
                  aria-label="当前对象只读"
                  className="canvas-group-edit-tooltip-anchor canvas-group-edit-readonly"
                  role="img"
                  tabIndex={0}
                  title="当前对象只读"
                >
                  <LockKeyhole aria-hidden="true" focusable="false" size={16} />
                  <span className="canvas-group-edit-tooltip" id={readOnlyTooltipId} role="tooltip">
                    当前对象只读
                  </span>
                </span>
              ) : null}
              {flaGraphicEditMode === 'definition' ? (
                <span
                  aria-describedby={sharedTooltipId}
                  className="canvas-group-edit-tooltip-anchor canvas-group-edit-shared-badge"
                  data-testid="fla-shared-definition-badge"
                  tabIndex={0}
                  title="编辑共享元件：修改将同步到所有未单独覆盖的实例"
                >
                  <Link2 aria-hidden="true" focusable="false" size={14} />
                  <span>共享</span>
                  <span className="canvas-group-edit-tooltip" id={sharedTooltipId} role="tooltip">
                    编辑共享元件：修改将同步到所有未单独覆盖的实例
                  </span>
                </span>
              ) : null}
            </>
          ) : (
            <>
              <button
                aria-controls="project-canvas-stage"
                aria-pressed={false}
                className="canvas-group-edit-toggle"
                data-testid="fla-group-edit-toggle"
                data-ui-button
                data-ui-variant="secondary"
                onClick={onToggleFlaGraphicEdit}
                type="button"
              >
                编辑元件
              </button>
              {flaGraphicSharedEditAvailable ? (
                <button
                aria-controls="project-canvas-stage"
                aria-pressed={false}
                className="canvas-group-edit-toggle"
                data-testid="fla-shared-definition-edit-toggle"
                data-ui-button
                data-ui-variant="secondary"
                onClick={onToggleFlaGraphicSharedEdit}
                title="编辑共享元件定义（同步到所有未单独覆盖的实例）"
                type="button"
              >
                编辑共享元件
              </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
