import { Ellipsis, TriangleAlert, X } from 'lucide-react';
import type { RecoveryCandidate } from '../../shared/recovery-api';
import { STALE_RECOVERY_MESSAGE, type FormattedRecoveryError } from '../features/recovery/recoveryErrorMessages';
import { Button, DecorativeIcon, IconButton } from '../ui';
import { HistoricalNoteRecovery } from './HistoricalNoteRecovery';

export interface RecoveryCandidateBannerProps {
  candidate: RecoveryCandidate;
  busy: boolean;
  error?: FormattedRecoveryError | null;
  notice?: string | null;
  dirtyConflict?: boolean;
  confirmingDiscard?: boolean;
  onRestore(): Promise<void>;
  onCopyProtected?(version: NonNullable<RecoveryCandidate['protectedVersions']>[number]): void;
  onConfirmDirtyRestore?(): Promise<void>;
  onCancelDirtyRestore?(): void;
  onIgnore(): Promise<void>;
  onRequestDiscard?(): void;
  onCancelDiscard?(): void;
  onDiscard?(): Promise<void>;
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
  dirtyConflict = false,
  confirmingDiscard = false,
  onRestore,
  onCopyProtected,
  onConfirmDirtyRestore,
  onCancelDirtyRestore,
  onIgnore,
  onRequestDiscard,
  onCancelDiscard,
  onDiscard,
  onRedetect,
  onDismiss,
}: RecoveryCandidateBannerProps): React.JSX.Element {
  const secondaryDisabled = busy;
  const stale = Boolean(candidate.staleAgainstFormal);

  return (
    <div
      className="recovery-prompt"
      data-recovery-error={error?.code ?? (error ? 'UNKNOWN' : undefined)}
      data-recovery-stale={stale ? 'true' : undefined}
      data-testid="recovery-candidate-banner"
      role="alert"
    >
      <div className="recovery-prompt-content">
        <span aria-hidden="true" className="recovery-prompt-icon">
          <DecorativeIcon icon={TriangleAlert} size={16} />
        </span>
        <div className="recovery-prompt-summary">
          <strong>发现可恢复内容</strong>
          {candidate.skippedUnreadable && <span>另有 {candidate.skippedUnreadable} 份快照无法读取，已保留，可重新检测。</span>}
          <span>{formatRecoveryTime(candidate.savedAtMs)}</span>
          {stale ? (
            <span
              className="recovery-prompt-stale-badge"
              data-testid="recovery-stale-badge"
            >
              正式工程已更新
            </span>
          ) : null}
          {!error && !stale && notice ? (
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
          aria-disabled={stale || undefined}
          data-task4-core="recovery-restore"
          disabled={busy}
          onClick={() => void onRestore()}
          type="button"
        >
          恢复
        </Button>
        {(error || stale || candidate.skippedUnreadable) && onRedetect ? (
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
        {(stale || error) && !candidate.protectedVersion && onRequestDiscard && !confirmingDiscard ? (
          <Button
            data-testid="recovery-discard-request"
            disabled={secondaryDisabled}
            onClick={onRequestDiscard}
            type="button"
            variant="secondary"
          >
            放弃此历史快照
          </Button>
        ) : null}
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
            {candidate.snapshotSha256 && <HistoricalNoteRecovery
              key={candidate.recoveryFilePath + candidate.snapshotSha256} disabled={secondaryDisabled}
              target={{ projectRoot: candidate.projectRoot, projectId: candidate.projectId, recoveryFilePath: candidate.recoveryFilePath,
                savedAtMs: candidate.savedAtMs, snapshotSha256: candidate.snapshotSha256 }} />}
            {candidate.protectedVersions?.length ? (
              <div data-testid="recovery-protected-versions">
                <strong>已保留的重要恢复快照（{candidate.protectedVersions.length}）</strong>
                {candidate.protectedVersions.map(version => (
                  <div key={version.recoveryFilePath}>
                    <span>{formatRecoveryTime(version.savedAtMs)}{version.staleAgainstFormal ? ' · 历史，禁止覆盖当前正式工程' : ''}</span>
                    <code className="recovery-path">{version.recoveryFilePath}</code>
                    {version.snapshotSha256 && version.recoveryFilePath !== candidate.recoveryFilePath &&
                      <HistoricalNoteRecovery key={version.snapshotSha256} disabled={secondaryDisabled}
                        target={{ projectRoot: candidate.projectRoot, projectId: candidate.projectId, recoveryFilePath: version.recoveryFilePath,
                          savedAtMs: version.savedAtMs, snapshotSha256: version.snapshotSha256 }} />}
                    {version.snapshotSha256 && onCopyProtected ? (
                      <Button disabled={secondaryDisabled} onClick={() => onCopyProtected(version)} type="button" variant="secondary">
                        保存独立副本
                      </Button>
                    ) : null}
                  </div>
                ))}
                <span>只在历史素材原字节及快照均可验证时保存独立副本，不覆盖当前工程或替换素材。</span>
              </div>
            ) : null}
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
      {stale && !error ? (
        <p
          className="recovery-prompt-stale-message"
          data-testid="recovery-stale-message"
        >
          {STALE_RECOVERY_MESSAGE}
        </p>
      ) : null}
      {candidate.protectedVersion ? (
        <p className="recovery-prompt-stale-message">这份快照可能含有尚未保存的命名版本或定稿，暂不可清理。</p>
      ) : null}
      {dirtyConflict ? (
        <div
          className="recovery-prompt-confirm"
          data-testid="recovery-dirty-conflict"
        >
          <span>
            当前工程有未保存的编辑，恢复此历史快照将替换当前修改并清空撤销历史。
          </span>
          <div className="recovery-prompt-confirm-actions">
            {onConfirmDirtyRestore ? (
              <Button
                data-testid="recovery-conflict-confirm"
                disabled={secondaryDisabled}
                onClick={() => void onConfirmDirtyRestore()}
                type="button"
                variant="danger"
              >
                确认替换并恢复
              </Button>
            ) : null}
            {onCancelDirtyRestore ? (
              <Button
                data-testid="recovery-conflict-cancel"
                disabled={secondaryDisabled}
                onClick={onCancelDirtyRestore}
                type="button"
                variant="secondary"
              >
                取消
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {confirmingDiscard && !candidate.protectedVersion && onDiscard ? (
        <div
          className="recovery-prompt-confirm"
          data-testid="recovery-discard-confirm-row"
        >
          <span>确认删除此历史快照文件？仅清理当前选中快照，不影响正式工程。
            {candidate.artifactBytes === undefined ? '文件大小未知。' : `快照文件共 ${candidate.artifactBytes} 字节（非预计磁盘释放量）。`}
          </span>
          <div className="recovery-prompt-confirm-actions">
            <Button
              data-testid="recovery-discard-confirm"
              disabled={secondaryDisabled}
              onClick={() => void onDiscard()}
              type="button"
              variant="danger"
            >
              确认放弃
            </Button>
            {onCancelDiscard ? (
              <Button
                data-testid="recovery-discard-cancel"
                disabled={secondaryDisabled}
                onClick={onCancelDiscard}
                type="button"
                variant="secondary"
              >
                取消
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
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
