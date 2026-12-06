import { Ellipsis, TriangleAlert, X } from 'lucide-react';
import type { RecoveryCandidate } from '../../shared/recovery-api';
import type { FormattedRecoveryError } from '../features/recovery/recoveryErrorMessages';
import { Button, DecorativeIcon, IconButton } from '../ui';

export interface RecoveryCandidateBannerProps {
  candidate: RecoveryCandidate;
  busy: boolean;
  error?: FormattedRecoveryError | null;
  notice?: string | null;
  onRestore(): Promise<void>;
  onIgnore(): Promise<void>;
  onRedetect?(): Promise<void>;
  onDismiss?(): void;
}

function formatClock(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(
    date.getMinutes(),
  ).padStart(2, '0')}`;
}

export function formatRecoveryTime(
  savedAtMs: number,
  now = new Date(),
): string {
  const savedAt = new Date(savedAtMs);
  const isToday =
    savedAt.getFullYear() === now.getFullYear() &&
    savedAt.getMonth() === now.getMonth() &&
    savedAt.getDate() === now.getDate();

  if (isToday) return `今天 ${formatClock(savedAt)}`;

  const shortDate = new Intl.DateTimeFormat('zh-CN', {
    day: 'numeric',
    month: 'numeric',
  }).format(savedAt);
  return `${shortDate} ${formatClock(savedAt)}`;
}

export function RecoveryCandidateBanner({
  candidate,
  busy,
  error = null,
  notice = null,
  onRestore,
  onIgnore,
  onRedetect,
  onDismiss,
}: RecoveryCandidateBannerProps): React.JSX.Element {
  const secondaryDisabled = busy;
  return (
    <div
      className="recovery-prompt"
      data-recovery-error={error?.code ?? (error ? 'UNKNOWN' : undefined)}
      data-testid="recovery-candidate-banner"
      role="alert"
    >
      <div className="recovery-prompt-content">
        <span aria-hidden="true" className="recovery-prompt-icon">
          <DecorativeIcon icon={TriangleAlert} size={16} />
        </span>
        <div className="recovery-prompt-summary">
          <strong>发现可恢复内容</strong>
          <span>{formatRecoveryTime(candidate.savedAtMs)}</span>
          {!error && notice ? (
            <span
              className="recovery-prompt-notice"
              data-testid="recovery-banner-notice"
            >
              {notice}
            </span>
          ) : null}
        </div>
      </div>
      <div className="recovery-prompt-actions">
        <Button
          data-task4-core="recovery-restore"
          disabled={busy}
          onClick={() => void onRestore()}
          type="button"
        >
          恢复
        </Button>
        {error && onRedetect ? (
          <Button
            data-testid="recovery-redetect"
            disabled={secondaryDisabled}
            onClick={() => void onRedetect()}
            type="button"
            variant="secondary"
          >
            重新检测
          </Button>
        ) : null}
        <Button
          data-task4-core="recovery-ignore"
          disabled={busy}
          onClick={() => void onIgnore()}
          type="button"
          variant="secondary"
        >
          忽略
        </Button>
        <details className="recovery-details">
          <summary
            aria-label="查看恢复详情"
            data-testid="recovery-details-toggle"
          >
            <DecorativeIcon icon={Ellipsis} size={16} />
          </summary>
          <div className="recovery-details-content">
            <span>项目：{candidate.project.name}</span>
            <code className="recovery-path">
              {candidate.recoveryFilePath}
            </code>
            {error?.details ? (
              <code
                className="recovery-error-details"
                data-testid="recovery-error-details"
              >
                {error.details}
              </code>
            ) : null}
          </div>
        </details>
        {onDismiss ? (
          <IconButton
            aria-label="关闭恢复提示"
            className="recovery-prompt-dismiss"
            data-testid="recovery-banner-close"
            disabled={secondaryDisabled}
            icon={<DecorativeIcon icon={X} size={14} />}
            onClick={onDismiss}
            title="关闭提示（不删除恢复文件）"
            variant="secondary"
          />
        ) : null}
      </div>
      {error ? (
        <p
          className="recovery-prompt-error"
          data-testid="recovery-error-message"
        >
          {error.message}
        </p>
      ) : null}
    </div>
  );
}
