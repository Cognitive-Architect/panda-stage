import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ZodError } from 'zod';
import { ArrowLeft, ChevronRight, Ellipsis, Film, Play } from 'lucide-react';
import {
  isFlaGraphicDefinition,
  isNativeFlaGraphicDefinition,
  scanAnimationDefinitionReferences,
  type AnimationDefinitionAuthorMetadata,
  type ImageAssetUsage,
  type Project,
  type ProjectAnimationDefinition,
} from '../../../domain';
import { DecorativeIcon, IconButton, useConfirmDialog } from '../../ui';
import { formatAssetDuration } from './AssetCard';
import { ANIMATION_USAGE_OPTIONS } from './assetUsage';
import { AnimationPreviewDialog, useAnimationCover } from './AnimationLibraryPanel';

export interface AnimationDefinitionDetailsProps {
  animation: ProjectAnimationDefinition;
  project: Project;
  projectRoot: string;
  projectInstanceId?: number | null;
  previewAvailable: boolean;
  onClose(): void;
  onPreview?(): void;
  onBeforeOpenPreview?(): void;
  onDraftChange?(definitionId: string, dirty: boolean): void;
  onSaveMetadata?(
    definitionId: string,
    metadata: AnimationDefinitionAuthorMetadata,
  ): { metadata: AnimationDefinitionAuthorMetadata; changed: boolean } | void;
  onDuplicateNative?(definitionId: string): void;
  onDeleteNative?(definitionId: string): { ok: boolean; message?: string } | void;
}

type FieldKey = 'name' | 'usage' | 'keywords';
type FieldErrors = Partial<Record<FieldKey, string>>;

interface Baseline {
  definitionId: string;
  values: AnimationDefinitionAuthorMetadata;
}

function formatDimension(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function readMetadata(animation: ProjectAnimationDefinition): AnimationDefinitionAuthorMetadata {
  return {
    name: animation.name,
    usage: animation.usage ?? 'uncategorized',
    keywords: animation.keywords ?? [],
  };
}

export function AnimationDefinitionDetails({
  animation,
  project,
  projectRoot,
  projectInstanceId,
  previewAvailable,
  onClose,
  onPreview,
  onBeforeOpenPreview,
  onDraftChange,
  onSaveMetadata,
  onDuplicateNative,
  onDeleteNative,
}: AnimationDefinitionDetailsProps): React.JSX.Element {
  const initial = readMetadata(animation);
  const [nameDraft, setNameDraft] = useState(initial.name);
  const [usageDraft, setUsageDraft] = useState<ImageAssetUsage>(initial.usage);
  const [keywordsDraft, setKeywordsDraft] = useState(initial.keywords.join(', '));
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState('');
  const [savedFeedback, setSavedFeedback] = useState(false);
  const [metadataConflict, setMetadataConflict] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [referencesExpanded, setReferencesExpanded] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const referencesListId = useId();
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const latestIdentityRef = useRef({ projectRoot, projectId: project.id, projectInstanceId, animationId: animation.id });
  latestIdentityRef.current = { projectRoot, projectId: project.id, projectInstanceId, animationId: animation.id };
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const baselineRef = useRef<Baseline>({
    definitionId: animation.id,
    values: initial,
  });

  // Reuse WP01 F007 precise cover dependency & independent URL lifecycle (never borrowing a card URL)
  const { cover } = useAnimationCover({
    animation,
    project,
    projectRoot,
    projectInstanceId,
    lazy: false,
  });

  const native = isNativeFlaGraphicDefinition(animation);
  const typeLabel = native
    ? '原生 Graphic'
    : isFlaGraphicDefinition(animation)
      ? '导入 Graphic'
      : '动画';
  const { canvas, sourceFps, basename } = animation.source;
  const references = useMemo(
    () => scanAnimationDefinitionReferences(project, animation.id),
    [project, animation.id],
  );
  const isEditable = Boolean(onSaveMetadata);
  const currentValues = readMetadata(animation);
  const draftIsDirty =
    nameDraft !== currentValues.name ||
    usageDraft !== currentValues.usage ||
    keywordsDraft !== currentValues.keywords.join(', ');

  useEffect(() => {
    if (!savedFeedback) return;
    const timer = window.setTimeout(() => setSavedFeedback(false), 3000);
    return () => window.clearTimeout(timer);
  }, [savedFeedback]);

  useEffect(() => {
    const next = readMetadata(animation);
    setNameDraft(next.name);
    setUsageDraft(next.usage);
    setKeywordsDraft(next.keywords.join(', '));
    baselineRef.current = { definitionId: animation.id, values: next };
    setFieldErrors({});
    setFormError('');
    setMetadataConflict(false);
    setMoreOpen(false);
    setReferencesExpanded(false);
    setPreviewOpen(false);
  }, [animation.id]);

  useEffect(() => {
    if (!previewAvailable) setPreviewOpen(false);
  }, [previewAvailable]);

  useEffect(() => {
    const previous = baselineRef.current;
    if (previous.definitionId !== animation.id) {
      baselineRef.current = { definitionId: animation.id, values: currentValues };
      return;
    }
    const changed =
      previous.values.name !== currentValues.name ||
      previous.values.usage !== currentValues.usage ||
      previous.values.keywords.join('\u0000') !== currentValues.keywords.join('\u0000');
    if (!changed) return;

    const draftMatchesPrevious =
      nameDraft === previous.values.name &&
      usageDraft === previous.values.usage &&
      keywordsDraft === previous.values.keywords.join(', ');
    baselineRef.current = { definitionId: animation.id, values: currentValues };

    if (draftMatchesPrevious) {
      setNameDraft(currentValues.name);
      setUsageDraft(currentValues.usage);
      setKeywordsDraft(currentValues.keywords.join(', '));
      setMetadataConflict(false);
    } else {
      setMetadataConflict(true);
    }
  }, [
    animation.id,
    currentValues.name,
    currentValues.usage,
    currentValues.keywords,
    nameDraft,
    usageDraft,
    keywordsDraft,
  ]);

  useEffect(() => {
    if (metadataConflict && !draftIsDirty) setMetadataConflict(false);
  }, [draftIsDirty, metadataConflict]);

  useEffect(() => {
    onDraftChange?.(animation.id, draftIsDirty);
  }, [animation.id, draftIsDirty, onDraftChange]);

  const openPreview = (): void => {
    if (!previewAvailable) return;
    onBeforeOpenPreview?.();
    if (onPreview) {
      onPreview();
      return;
    }
    setPreviewOpen(true);
  };

  const updateField = (field: FieldKey, value: string): void => {
    setSavedFeedback(false);
    if (field === 'name') setNameDraft(value);
    if (field === 'usage') setUsageDraft(value as ImageAssetUsage);
    if (field === 'keywords') setKeywordsDraft(value);
    setFieldErrors((current) => {
      if (!(field in current)) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
    setFormError('');
  };

  const handleSave = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!onSaveMetadata) return;
    setFieldErrors({});
    setFormError('');
    setSavedFeedback(false);
    try {
      const result = onSaveMetadata(animation.id, {
        name: nameDraft,
        usage: usageDraft,
        keywords: keywordsDraft.split(/[,，\n]/u),
      });
      if (result) {
        const { metadata: saved, changed } = result;
        setSavedFeedback(changed);
        baselineRef.current = { definitionId: animation.id, values: saved };
        setNameDraft(saved.name);
        setUsageDraft(saved.usage);
        setKeywordsDraft(saved.keywords.join(', '));
        setMetadataConflict(false);
      }
    } catch (error) {
      if (error instanceof ZodError) {
        const nextErrors: FieldErrors = {};
        for (const issue of error.issues) {
          const field = issue.path[0];
          if (field === 'name') nextErrors.name = '名称须为 1 到 200 个字符。';
          else if (field === 'keywords') nextErrors.keywords = '关键词最多 8 个，每个不超过 32 个字符。';
          else if (field === 'usage') nextErrors.usage = '请选择有效用途。';
        }
        setFieldErrors(nextErrors);
        if (Object.keys(nextErrors).length === 0) {
          setFormError('动画属性无效，请检查后重试。');
        }
        return;
      }
      setFormError(error instanceof Error ? error.message : '动画属性更新失败。');
    }
  };

  const handleCancel = (): void => {
    const baseline = readMetadata(animation);
    setNameDraft(baseline.name);
    setUsageDraft(baseline.usage);
    setKeywordsDraft(baseline.keywords.join(', '));
    baselineRef.current = { definitionId: animation.id, values: baseline };
    setMetadataConflict(false);
    setFieldErrors({});
    setFormError('');
    onDraftChange?.(animation.id, false);
    onClose();
  };

  const handleBack = async (): Promise<void> => {
    const target = { projectRoot, projectId: project.id, projectInstanceId, animationId: animation.id };
    if (draftIsDirty) {
      const confirmed = await requestConfirm({
        title: '放弃未保存的动画更改',
        description: '放弃尚未保存的动画更改？',
        confirmLabel: '放弃更改',
        danger: true,
      });
      if (!confirmed) return;
      const latest = latestIdentityRef.current;
      if (latest.projectRoot !== target.projectRoot || latest.projectId !== target.projectId ||
        latest.projectInstanceId !== target.projectInstanceId || latest.animationId !== target.animationId) return;
    }
    onDraftChange?.(animation.id, false);
    onClose();
  };

  const handleDeleteNative = async (): Promise<void> => {
    if (!native || !onDeleteNative) return;
    const target = { projectRoot, projectId: project.id, projectInstanceId, animationId: animation.id };
    setMoreOpen(false);
    if (draftIsDirty) {
      const confirmed = await requestConfirm({
        title: '删除原生元件',
        description: '当前有未保存的动画更改，确认放弃更改并删除此原生元件？',
        confirmLabel: '放弃并删除',
        danger: true,
      });
      if (!confirmed) return;
      const latest = latestIdentityRef.current;
      if (latest.projectRoot !== target.projectRoot || latest.projectId !== target.projectId ||
        latest.projectInstanceId !== target.projectInstanceId || latest.animationId !== target.animationId) return;
    }
    setFormError('');
    const result = onDeleteNative(animation.id);
    if (result && !result.ok) {
      setFormError(result.message ?? '删除原生元件失败。');
    }
  };

  const inlinePreviewOpen = !onPreview && previewOpen && previewAvailable;

  return (
    <section
      className="asset-details-view asset-details-view-compact asset-definition-details"
      aria-label="动画定义详情"
      data-testid="animation-definition-details"
      data-definition-id={animation.id}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || inlinePreviewOpen) return;
        event.preventDefault();
        event.stopPropagation();
        void handleBack();
      }}
    >
      <aside
        className="asset-details asset-details-compact"
        data-testid="asset-details"
        data-docked-media="true"
        data-detail-asset-kind="animation"
      >
        <header className="asset-details-header">
          <IconButton
            data-testid="asset-details-back"
            aria-label="返回素材库"
            title="返回素材库"
            variant="secondary"
            icon={<DecorativeIcon icon={ArrowLeft} size={16} />}
            onClick={() => { void handleBack(); }}
          />
          <h2
            id="asset-details-title"
            className={isEditable ? 'asset-library-heading-visually-hidden' : undefined}
            title={animation.name}
          >
            {isEditable ? '动画详情' : animation.name}
          </h2>
          <div className="asset-details-header-actions">
            <details
              className="asset-details-more"
              onToggle={(event) => setMoreOpen(event.currentTarget.open)}
              open={moreOpen}
            >
              <summary aria-label="更多动画操作" title="更多动画操作">
                <DecorativeIcon icon={Ellipsis} size={20} />
              </summary>
              <div className="asset-details-more-menu">
                <button
                  disabled={!previewAvailable}
                  onClick={() => {
                    setMoreOpen(false);
                    openPreview();
                  }}
                  title={previewAvailable ? undefined : '请先停止舞台播放'}
                  type="button"
                >
                  预览动画
                </button>
                {native && onDuplicateNative ? (
                  <button
                    onClick={() => {
                      setMoreOpen(false);
                      onDuplicateNative(animation.id);
                    }}
                    type="button"
                  >
                    创建独立副本
                  </button>
                ) : null}
                {native && onDeleteNative ? (
                  <button
                    className="asset-details-delete-action"
                    data-testid="animation-details-delete-native"
                    onClick={() => { void handleDeleteNative(); }}
                    type="button"
                  >
                    删除原生元件
                  </button>
                ) : null}
              </div>
            </details>
          </div>
        </header>

        <div className="asset-details-summary">
          <div className="asset-details-preview">
            {cover.url ? (
              <button
                aria-haspopup="dialog"
                aria-label="预览动画"
                className="asset-details-thumbnail-button"
                data-testid="animation-definition-preview"
                disabled={!previewAvailable}
                onClick={openPreview}
                ref={previewTriggerRef}
                title={previewAvailable ? '点击预览动画' : '请先停止舞台播放'}
                type="button"
              >
                <img alt="" src={cover.url} />
              </button>
            ) : (
              <button
                aria-haspopup="dialog"
                aria-label="预览动画"
                className="asset-details-preview-placeholder"
                data-testid="animation-definition-preview"
                disabled={!previewAvailable}
                onClick={openPreview}
                ref={previewTriggerRef}
                title={previewAvailable ? '点击预览动画' : '请先停止舞台播放'}
                type="button"
              >
                <DecorativeIcon className="asset-details-preview-icon" icon={Film} size={24} />
                <span>{cover.loading ? '正在加载…' : '预览'}</span>
              </button>
            )}
          </div>
          <div className="asset-details-summary-copy">
            <span>{typeLabel}</span>
            <span>
              {formatDimension(canvas.width)} × {formatDimension(canvas.height)} px
            </span>
            <span>
              {animation.frames.length} 帧 · {formatAssetDuration(animation.durationMs)} · {sourceFps} fps
            </span>
            <button
              disabled={!previewAvailable}
              onClick={openPreview}
              title={previewAvailable ? undefined : '请先停止舞台播放'}
              type="button"
            >
              <DecorativeIcon icon={Play} size={13} />
              预览
            </button>
            {!native && basename ? (
              <details className="asset-details-disclosure">
                <summary>
                  <span>来源文件</span>
                  <DecorativeIcon className="asset-details-disclosure-chevron" icon={ChevronRight} size={16} />
                </summary>
                <span>{basename}</span>
              </details>
            ) : null}
            {references.length > 0 ? (
              <details
                className="asset-details-disclosure"
                onToggle={(event) => setReferencesExpanded(event.currentTarget.open)}
                open={referencesExpanded}
              >
                <summary aria-controls={referencesListId} aria-expanded={referencesExpanded}>
                  <span>被 {references.length} 处使用</span>
                  <DecorativeIcon className="asset-details-disclosure-chevron" icon={ChevronRight} size={16} />
                </summary>
                <ul className="asset-details-reference-list" id={referencesListId}>
                  {references.map((reference) => (
                    <li key={reference.path}>
                      <span>{reference.label}</span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>
        </div>

        {isEditable ? (
          <form
            className="asset-author-metadata-form"
            data-testid="asset-author-metadata-form"
            noValidate
            onSubmit={handleSave}
          >
            <label data-testid="asset-author-name">
              名称
              <input
                autoFocus
                aria-invalid={Boolean(fieldErrors.name)}
                aria-describedby={fieldErrors.name ? 'animation-name-error' : undefined}
                maxLength={200}
                onChange={(event) => updateField('name', event.target.value)}
                required
                value={nameDraft}
              />
              {fieldErrors.name ? (
                <small className="asset-metadata-field-error" id="animation-name-error" role="alert">
                  {fieldErrors.name}
                </small>
              ) : null}
            </label>
            <label data-testid="asset-author-usage">
              用途
              <select
                aria-invalid={Boolean(fieldErrors.usage)}
                aria-describedby={fieldErrors.usage ? 'animation-usage-error' : undefined}
                onChange={(event) => updateField('usage', event.target.value)}
                value={usageDraft}
              >
                {ANIMATION_USAGE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              {fieldErrors.usage ? (
                <small className="asset-metadata-field-error" id="animation-usage-error" role="alert">
                  {fieldErrors.usage}
                </small>
              ) : null}
            </label>
            <label data-testid="asset-author-keywords">
              关键词
              <input
                aria-invalid={Boolean(fieldErrors.keywords)}
                aria-describedby={fieldErrors.keywords ? 'animation-keywords-error' : undefined}
                onChange={(event) => updateField('keywords', event.target.value)}
                placeholder="添加关键词"
                value={keywordsDraft}
              />
              {fieldErrors.keywords ? (
                <small className="asset-metadata-field-error" id="animation-keywords-error" role="alert">
                  {fieldErrors.keywords}
                </small>
              ) : null}
            </label>
            {formError ? (
              <p className="asset-metadata-form-error" role="alert">
                {formError}
              </p>
            ) : null}
            {metadataConflict ? (
              <p className="asset-metadata-form-error" data-testid="asset-metadata-conflict" role="alert">
                工程中的动画信息已改变。未保存的输入已保留；再次保存会覆盖当前值。
              </p>
            ) : null}
            <div className="asset-author-metadata-actions">
              <button className="asset-metadata-cancel" onClick={handleCancel} type="button">
                取消
              </button>
              <button className="asset-metadata-save" type="submit">
                {savedFeedback ? '已保存属性' : '保存'}
              </button>
              <span className="asset-library-heading-visually-hidden" role="status">
                {savedFeedback ? '动画属性已保存' : ''}
              </span>
            </div>
          </form>
        ) : null}
      </aside>

      <AnimationPreviewDialog
        animation={animation}
        onClose={() => setPreviewOpen(false)}
        open={inlinePreviewOpen}
        previewAvailable={previewAvailable}
        project={project}
        projectRoot={projectRoot}
        returnFocusRef={previewTriggerRef}
      />
      {confirmDialog}
    </section>
  );
}
