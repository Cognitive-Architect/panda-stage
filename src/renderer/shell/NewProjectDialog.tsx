import type { ProjectTemplateSummary } from '../../shared/project-api';
import { useEffect, useRef } from 'react';
import { Button } from '../ui';
import { isTopmostModalElement, trapDialogTabKey } from '../ui/dialogFocus';
import { validateNewProjectInput } from './projectCreateFlow';

export interface NewProjectDialogProps {
  parentDirectory: string;
  projectName: string;
  status: string;
  busy: boolean;
  opener?: HTMLElement | null;
  mode?: 'project' | 'from-template' | 'save-template' | 'save-copy' | 'save-recovery-copy' | 'upgrade';
  onDiscardAndSwitch?: () => void;
  onContinueUpgrade?: () => void;
  onIndependentCopy?: () => void;
  recheckingCopy?: boolean;
  parentDirectoryTouched?: boolean;
  projectNameTouched?: boolean;
  templateSummary?: ProjectTemplateSummary | null;
  seriesFields?: React.ReactNode;
  onParentDirectoryChange(value: string): void;
  onParentDirectoryBlur?(): void;
  onProjectNameChange(value: string): void;
  onProjectNameBlur?(): void;
  onChooseParentDirectory(): Promise<void>;
  onCreateProject(): Promise<void>;
  onCancel(): void;
  cancellableBusy?: boolean;
}

/**
 * Presentational new-project form.
 *
 * The component owns no project, session, or IPC state: it renders the two
 * submitted fields (parent directory + bare project name) and delegates every
 * action to the shell. It never assembles the final project root.
 */
export function NewProjectDialog({
  parentDirectory,
  projectName,
  status,
  busy,
  opener,
  mode = 'project',
  onDiscardAndSwitch, onContinueUpgrade, onIndependentCopy, recheckingCopy = false,
  parentDirectoryTouched = false,
  projectNameTouched = false,
  templateSummary = null,
  seriesFields,
  onParentDirectoryChange,
  onParentDirectoryBlur,
  onProjectNameChange,
  onProjectNameBlur,
  onChooseParentDirectory,
  onCreateProject,
  onCancel,
  cancellableBusy = false,
}: NewProjectDialogProps): React.JSX.Element {
  const validation = validateNewProjectInput(parentDirectory, projectName);
  const dialogRef = useRef<HTMLDivElement>(null);
  // Capture the invoking control before autofocus moves into the dialog so an
  // Escape or cancel returns keyboard focus to the launcher entry.
  const returnFocusRef = useRef<HTMLElement | null>(
    opener ?? (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null),
  );
  useEffect(() => {
    const target = returnFocusRef.current;
    return () => {
      if (target?.isConnected) target.focus();
    };
  }, []);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (!isTopmostModalElement(dialogRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy || cancellableBusy) onCancel();
    };
    // Consume Escape before background tools and subtitle editors see it.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [busy, cancellableBusy, onCancel]);
  const savingTemplate = mode === 'save-template';
  const historical = mode === 'save-recovery-copy';
  const savingCopy = mode === 'save-copy' || historical;
  const upgrade = mode === 'upgrade';
  const heading = upgrade ? '保留原稿并升级' : savingTemplate
    ? '存为模板'
    : savingCopy
      ? historical ? '保存历史独立副本' : '保存工程副本'
      : mode === 'from-template'
        ? '从模板创建工程'
        : '新建项目';
  const parentDirectoryPlaceholder = savingTemplate
    ? '选择或输入模板的存放文件夹'
    : savingCopy
      ? '选择或输入工程副本的存放文件夹'
      : '选择或输入新项目的存放文件夹';
  const nameLabel = savingTemplate ? '模板名称' : savingCopy ? '副本名称' : '项目名称';
  const namePlaceholder = savingTemplate ? '输入模板名称' : savingCopy ? '输入副本名称，无需填写后缀' : '输入项目名称，无需填写后缀';
  const confirmLabel = onDiscardAndSwitch ? '保存新版并切换' : upgrade ? '保存并继续新版' : recheckingCopy ? '核对原副本' : savingTemplate ? '保存模板' : savingCopy ? '保存副本' : '创建项目';
  const showParentDirectoryValidation =
    parentDirectoryTouched && !validation.parentDirectory.valid;
  const showProjectNameValidation =
    projectNameTouched && !validation.projectName.valid;

  return (
    <div
      ref={dialogRef}
      aria-labelledby="new-project-heading"
      aria-modal="true"
      className="new-project-dialog"
      data-testid="new-project-dialog"
      onKeyDown={(event) => trapDialogTabKey(dialogRef.current, event.nativeEvent)}
      role="dialog"
    >
      <div className="new-project-dialog-body">
        <h3 id="new-project-heading">{heading}</h3>
        {upgrade && <p>将当前编辑保存到新版，旧软件仍可打开原稿。取消可继续试改。</p>}
        {upgrade && onDiscardAndSwitch && <Button disabled={busy} type="button" onClick={onDiscardAndSwitch}>放弃试改并切换</Button>}
        {upgrade && onContinueUpgrade && <Button disabled={busy} type="button" onClick={onContinueUpgrade}>继续已有新版</Button>}
        {upgrade && onIndependentCopy && <Button disabled={busy} type="button" onClick={onIndependentCopy}>另存独立副本</Button>}
        {savingCopy && <p>{historical ? '只复制旧稿和核对无误的原素材。当前工程与旧稿保持不变，素材授权范围不变。' : '可编辑工程副本：复制当前修订和必要素材，不是审片视频，不改变源工程或授予额外素材许可。'}</p>}
        {mode === 'from-template' && templateSummary ? (
          <p
            className="new-project-template-summary"
            data-testid="new-project-template-summary"
          >
            <strong>{templateSummary.name}</strong>
            <span>
              {templateSummary.shotCount} 个镜头 · {templateSummary.assetCount} 个素材 · {templateSummary.characterCount} 个角色
            </span>
            <code title={templateSummary.templateRoot}>{templateSummary.templateRoot}</code>
          </p>
        ) : null}
        <div
          aria-labelledby="new-project-parent-field-label"
          className="new-project-field"
          role="group"
        >
          <span className="sr-only" id="new-project-parent-field-label">
            存放文件夹
          </span>
          <span className="new-project-field-row">
            <input
              aria-invalid={showParentDirectoryValidation || undefined}
              aria-describedby={
                showParentDirectoryValidation
                  ? 'new-project-parent-directory-error'
                  : undefined
              }
              aria-labelledby="new-project-parent-field-label"
              data-testid="new-project-parent-directory"
              disabled={busy || recheckingCopy}
              onBlur={onParentDirectoryBlur}
              onChange={(event) => onParentDirectoryChange(event.target.value)}
              placeholder={parentDirectoryPlaceholder}
              value={parentDirectory}
            />
            <Button
              variant="secondary"
              className="task4-hit-target"
              data-task4-core="new-project-choose-directory"
              data-testid="new-project-choose-directory"
              disabled={busy || recheckingCopy}
              onClick={() => void onChooseParentDirectory()}
              type="button"
            >
              浏览…
            </Button>
          </span>
          {showParentDirectoryValidation ? (
            <small
              className="new-project-hint"
              id="new-project-parent-directory-error"
              role="alert"
            >
              {validation.parentDirectory.message}
            </small>
          ) : null}
        </div>
        <label className="new-project-field">
          <span>{nameLabel}</span>
          <input
            aria-invalid={showProjectNameValidation || undefined}
            aria-describedby={
              showProjectNameValidation ? 'new-project-name-error' : undefined
            }
            autoFocus
            data-testid="new-project-name"
            disabled={busy || recheckingCopy}
            onBlur={onProjectNameBlur}
            onChange={(event) => onProjectNameChange(event.target.value)}
            placeholder={namePlaceholder}
            value={projectName}
          />
          {showProjectNameValidation ? (
            <small
              className="new-project-hint"
              id="new-project-name-error"
              role="alert"
            >
              {validation.projectName.message}
            </small>
          ) : null}
        </label>
        {seriesFields}
        <output aria-live="polite" className="new-project-status">
          {status}
        </output>
        <div className="new-project-actions">
          <Button
            className="task4-hit-target"
            data-task4-core="new-project-confirm"
            data-testid="new-project-confirm"
            disabled={busy || !validation.valid}
            onClick={() => void onCreateProject()}
            type="button"
          >
            {confirmLabel}
          </Button>
          <Button
            variant="secondary"
            className="task4-hit-target"
            data-task4-core="new-project-cancel"
            data-testid="new-project-cancel"
            disabled={busy && !cancellableBusy}
            onClick={onCancel}
            type="button"
          >
            取消
          </Button>
        </div>
      </div>
    </div>
  );
}
