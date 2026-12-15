import { useEffect, useRef, useState } from 'react';
import { Check, LayoutTemplate, Trash2, X } from 'lucide-react';
import type { Shot, ShotTemplate } from '../../../domain';
import { Button, Field, IconButton, useConfirmDialog } from '../../ui';

export type ShotTemplateDialogMode = 'save' | 'create';

export interface ShotTemplateDialogProps {
  mode: ShotTemplateDialogMode;
  hasPrivateActions?: boolean;
  shot: Shot | null;
  templates: readonly ShotTemplate[];
  onClose: () => void;
  /** Returns an error message, or null after a successful save. */
  onSave: (name: string, includeNonDialogueAudio: boolean) => string | null;
  /** Returns an error message, or null after a successful instantiation. */
  onCreate: (templateId: string, name: string) => string | null;
  onDelete: (templateId: string) => string | null;
  /** Opens the cross-project import flow for templates saved in another project. */
  onOpenCrossProjectImport?: () => void;
}

export function defaultShotTemplateName(shot: Pick<Shot, 'name'>): string {
  return `${shot.name} 模板`;
}

export function defaultShotNameFromTemplate(
  template: Pick<ShotTemplate, 'name'>,
): string {
  return `${template.name} 镜头`;
}

function templateSummary(template: ShotTemplate): string {
  const { snapshot } = template;
  return [
    `${snapshot.layers.length} 图层`,
    `${snapshot.timelineEvents.length} 事件`,
    `${snapshot.audioClips.length} 音频`,
    template.includeNonDialogueAudio ? '含 BGM/音效' : '不含音频',
  ].join(' · ');
}

/**
 * Compact two-mode dialog for named Shot templates: save the selected Shot as a
 * template, or instantiate a new Shot from one of the project's templates.
 * Template deletion (with confirmation) lives beside the template list.
 */
export function ShotTemplateDialog({
  mode,
  hasPrivateActions,
  shot,
  templates,
  onClose,
  onSave,
  onCreate,
  onDelete,
  onOpenCrossProjectImport,
}: ShotTemplateDialogProps): React.JSX.Element {
  const saving = mode === 'save';
  const [name, setName] = useState(
    saving && shot
      ? defaultShotTemplateName(shot)
      : templates[0]
        ? defaultShotNameFromTemplate(templates[0])
        : '',
  );
  const [includeNonDialogueAudio, setIncludeNonDialogueAudio] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(
    templates[0]?.id ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const templatesRef = useRef(templates);
  templatesRef.current = templates;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const hasNonDialogueAudio = Boolean(
    shot?.audioClips.some((clip) => clip.role !== 'dialogue'),
  );

  const selectTemplate = (template: ShotTemplate): void => {
    setSelectedTemplateId(template.id);
    setName(defaultShotNameFromTemplate(template));
    setError(null);
  };

  const deleteTemplate = async (templateId: string): Promise<void> => {
    const template = templatesRef.current.find((candidate) => candidate.id === templateId);
    if (!template) return;
    const confirmed = await requestConfirm({
      title: '删除镜头模板',
      description: `删除镜头模板“${template.name}”？已用它创建的镜头不受影响。`,
      confirmLabel: '删除模板',
      danger: true,
    });
    if (!confirmed) return;
    const current = templatesRef.current.find((candidate) => candidate.id === templateId);
    if (!current) {
      setError('模板列表已变更，请重新选择。');
      return;
    }
    const failure = onDelete(templateId);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setError(null);
    const remaining = templatesRef.current.filter((candidate) => candidate.id !== templateId);
    const next = remaining[0];
    setSelectedTemplateId(next?.id ?? null);
    setName(next ? defaultShotNameFromTemplate(next) : '');
  };

  const submit = (): void => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(saving ? '请输入模板名称。' : '请输入新镜头名称。');
      return;
    }
    const failure = saving
      ? onSave(trimmedName, includeNonDialogueAudio)
      : selectedTemplateId
        ? onCreate(selectedTemplateId, trimmedName)
        : '请选择一个镜头模板。';
    if (failure === null) {
      onClose();
      return;
    }
    setError(failure);
  };

  return (
    <div className="shot-template-dialog-backdrop" data-testid="shot-template-dialog">
      <div
        aria-labelledby="shot-template-dialog-heading"
        aria-modal="true"
        className="shot-template-dialog"
        role="dialog"
      >
        <header className="shot-template-dialog-heading">
          <h3 id="shot-template-dialog-heading">
            {saving ? '保存为镜头模板' : '从镜头模板新建'}
          </h3>
          <IconButton
            aria-label="关闭镜头模板对话框"
            data-testid="shot-template-dialog-close"
            icon={<X size={16} />}
            onClick={onClose}
            variant="secondary"
          />
        </header>

        {!saving && onOpenCrossProjectImport ? (
          <button
            className="shot-template-dialog-cross-project"
            data-testid="shot-template-import-cross-project"
            onClick={onOpenCrossProjectImport}
            type="button"
          >
            从其他工程导入模板…
          </button>
        ) : null}

        {saving && hasPrivateActions ? (
          <p role="status">模板会改用共享动作，实例专属的动作修改只保留在原镜头。</p>
        ) : null}
        {saving ? (
          <>
            <p className="shot-template-dialog-hint">
              保留布景、角色、相机、父子结构和动作；不包含对白、口型与对白音频。
            </p>
            <Field label="模板名称">
              <input
                autoFocus
                data-testid="shot-template-name-input"
                disabled={!shot}
                maxLength={200}
                onChange={(event) => {
                  setName(event.target.value);
                  setError(null);
                }}
                value={name}
              />
            </Field>
            {hasNonDialogueAudio ? (
              <label className="shot-template-dialog-checkbox">
                <input
                  checked={includeNonDialogueAudio}
                  data-testid="shot-template-keep-audio"
                  onChange={(event) =>
                    setIncludeNonDialogueAudio(event.target.checked)
                  }
                  type="checkbox"
                />
                <span>保留 BGM/音效（对白音频始终去除）</span>
              </label>
            ) : null}
          </>
        ) : templates.length === 0 ? (
          <p className="shot-template-dialog-empty">
            当前工程还没有镜头模板。先在镜头操作里“保存为镜头模板”，再从这里新建。
          </p>
        ) : (
          <>
            <ul aria-label="镜头模板列表" className="shot-template-list">
              {templates.map((template) => {
                const selected = template.id === selectedTemplateId;
                return (
                  <li
                    className="shot-template-list-item"
                    data-selected={selected ? 'true' : 'false'}
                    key={template.id}
                  >
                    <button
                      aria-pressed={selected}
                      className="shot-template-list-select"
                      data-testid={`shot-template-option-${template.id}`}
                      onClick={() => selectTemplate(template)}
                      type="button"
                    >
                      <LayoutTemplate
                        aria-hidden="true"
                        className="ui-icon"
                        focusable="false"
                        size={16}
                      />
                      <span className="shot-template-list-name">{template.name}</span>
                      <span className="shot-template-list-summary">
                        {templateSummary(template)}
                      </span>
                    </button>
                    <IconButton
                      aria-label={`删除镜头模板 ${template.name}`}
                      className="shot-template-delete"
                      data-testid={`shot-template-delete-${template.id}`}
                      icon={<Trash2 size={14} />}
                      onClick={() => void deleteTemplate(template.id)}
                      variant="secondary"
                    />
                  </li>
                );
              })}
            </ul>
            <Field label="新镜头名称">
              <input
                autoFocus
                data-testid="shot-template-new-shot-name"
                maxLength={200}
                onChange={(event) => {
                  setName(event.target.value);
                  setError(null);
                }}
                value={name}
              />
            </Field>
          </>
        )}

        {error ? (
          <p
            className="shot-template-dialog-error"
            data-testid="shot-template-dialog-error"
            role="alert"
          >
            {error}
          </p>
        ) : null}

        <div className="shot-template-dialog-actions">
          <Button onClick={onClose} variant="secondary">
            取消
          </Button>
          {!saving && templates.length === 0 ? null : (
            <Button
              data-testid={
                saving
                  ? 'shot-template-save-submit'
                  : 'shot-template-create-submit'
              }
              disabled={!name.trim() || (!saving && !selectedTemplateId)}
              onClick={submit}
            >
              <Check aria-hidden="true" className="ui-icon" focusable="false" size={16} />
              {saving ? '保存模板' : '创建镜头'}
            </Button>
          )}
        </div>
      </div>
      {confirmDialog}
    </div>
  );
}
