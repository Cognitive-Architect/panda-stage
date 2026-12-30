import { ChevronDown, FileWarning, X } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import type { FlaInspectionResponse } from '../../shared/fla-import-api';
import type { FlaRenderableTargetCatalogEntry } from '../../shared/fla-static-snapshot-api';
import { IconButton } from '../ui';

/**
 * F2 contract presentation for a catalog candidate that cannot be safely
 * previewed. It keeps that truth local and never exposes the raw developer
 * reason as beginner-facing copy.
 */
export function FlaStageF2UnavailableDetails({
  entry,
}: {
  entry: FlaRenderableTargetCatalogEntry;
}): React.JSX.Element {
  return (
    <div
      className="fla-stage-f2-unavailable-details"
      data-preview-supported="false"
      data-stage-f-severity="target-unavailable"
      data-testid="fla-stage-f2-unavailable-details"
      role="note"
    >
      <span className="fla-stage-f2-unavailable-badge">暂不可预览</span>
      <h3 title={entry.target.userLabel}>{entry.target.userLabel}</h3>
      <p>这个目标使用了 Panda 当前还不能安全渲染的内容。</p>
      <p>其他可用目标不受影响。</p>
      <details data-testid="fla-stage-f2-more-details">
        <summary>更多说明</summary>
        <p>源帧：第 {(entry.target.selectedFrameIndex ?? 0) + 1} 帧</p>
        <p>{boundedUnsupportedReason(entry.unsupportedReason)}</p>
      </details>
    </div>
  );
}

/**
 * Convert a producer-facing reason into bounded user copy. Exact developer
 * detail remains in existing diagnostic channels, not in the primary UI.
 */
export function boundedUnsupportedReason(reason: string | undefined): string {
  const normalized = reason?.toLocaleLowerCase() ?? '';
  // The source builder already decides whether this paint can be rendered.
  // Only translate its known reasons and bounded style index, never raw XML or
  // arbitrary source names. This lets the artist locate and repair the stroke.
  const stroke = normalized.match(/^shape .+? strokestyle (\d{1,9}) (.+)/u);
  if (stroke) {
    const label = `渐变描边（样式 ${stroke[1]}）`;
    const detail = stroke[2] ?? '';
    if (detail.startsWith('has unsupported linear-gradient solidstroke semantics with unproven defaults or paint properties')) {
      return `${label}尚不能确认默认值或绘制属性，请保留原元件。`;
    }
    if (detail === 'has an invalid or out-of-order gradient stop ratio') {
      return `${label}的色标位置无效或顺序错误。`;
    }
    if (detail.startsWith('has an invalid gradient stop color') || detail.startsWith('has an invalid gradient stop alpha')) {
      return `${label}的色标颜色或透明度无效。`;
    }
    if (/^has (?:a malformed(?: or missing)?|an invalid) gradient matrix/u.test(detail)) {
      return `${label}的渐变矩阵缺失或无效。`;
    }
  }
  if (normalized.includes('shape') || normalized.includes('vector')) {
    return '该目标包含当前还不能安全渲染的矢量内容。';
  }
  if (normalized.includes('video')) {
    return '该目标包含当前还不能安全渲染的视频内容。';
  }
  if (normalized.includes('text')) {
    return '该目标包含当前还不能安全渲染的文本内容。';
  }
  if (normalized.includes('timeline') || normalized.includes('frame')) {
    return '该目标的时间轴内容当前无法安全确认。';
  }
  return 'Panda 当前无法安全确认该目标的渲染结果。';
}

/**
 * F3: the existing blocked inspection route gets a dedicated Workbench
 * composition. No render, target, mode, preview, generate, or import control
 * is rendered here; the single exit action is owned by this state.
 */
export function FlaStageF3Blocked({
  response,
  onClose,
}: {
  response: FlaInspectionResponse | null;
  onClose: () => void;
}): React.JSX.Element {
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const handleEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', handleEscape, true);
    return () => document.removeEventListener('keydown', handleEscape, true);
  }, [onClose]);

  return (
    <section
      ref={dialogRef}
      tabIndex={-1}
      aria-labelledby={titleId}
      aria-modal="true"
      className="fla-review-session fla-compact-status fla-stage-f3-blocked"
      data-stage-f-severity="blocked"
      data-testid="fla-stage-f3-blocked"
      data-workbench-route="blocked"
      role="dialog"
    >
      <div className="fla-compact-status-message" role="alert">
        <FileWarning aria-hidden="true" className="fla-stage-f3-icon" size={18} />
        <h1 id={titleId}>无法读取素材</h1>
      </div>
      <IconButton
        aria-label="关闭并返回素材库"
        className="fla-compact-status-close"
        data-testid="fla-stage-f3-return"
        icon={<X size={18} />}
        onClick={onClose}
        type="button"
        variant="secondary"
      />
      <details data-testid="fla-stage-f3-details">
        <summary>
          <ChevronDown aria-hidden="true" size={14} />
          查看详情
        </summary>
        <pre>{blockedDiagnosticDetails(response)}</pre>
      </details>
    </section>
  );
}

function blockedDiagnosticDetails(response: FlaInspectionResponse | null): string {
  const missingReason = '未返回更具体原因';
  if (!response || response.ok) return missingReason;
  const { code, message } = response.error;
  const reason = message.trim();
  const withCode = reason.startsWith(code + ':') ? reason : code + ': ' + reason;
  const primary = !reason || reason === code || reason === code + ':'
    ? code + ': ' + missingReason
    : withCode;
  const lines = [primary];
  const supplementary = [
    ...(response.diagnostics ?? []).map((entry) => entry.developerNote),
    ...(response.trace?.classifierReasonCodes ?? []),
  ];
  for (const item of supplementary) {
    const detail = item?.trim();
    if (detail && !lines.some((line) => line.includes(detail))) lines.push(detail);
  }

  return lines.join('\n').replace(
    /(\bAuthorization\s*:\s*(?:Bearer|Basic)\s+)[^\s,;]+/giu,
    '$1[已隐藏]',
  );
}
