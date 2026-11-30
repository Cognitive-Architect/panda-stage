import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, X } from 'lucide-react';
import type {
  ProjectResourceImportOption,
  ProjectResourceImportPreviewResponse,
  ProjectResourceImportReuseChoice,
  ProjectResourceImportSelection,
} from '../../../shared/project-resource-import-api';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import {
  commitCrossProjectResourceImport,
  type CrossProjectResourceImportCommitResult,
} from './projectResourceImportFlow';
import './project-resource-import-dialog.css';

export interface ProjectResourceImportSessionState {
  sourceToken: string;
  sourceProjectName: string;
  items: readonly ProjectResourceImportOption[];
}

export interface ProjectResourceImportDialogProps {
  snapshot: EditorProjectSnapshot;
  session: ProjectResourceImportSessionState;
  onClose: () => void;
  onImported: (
    result: Extract<CrossProjectResourceImportCommitResult, { ok: true }>,
  ) => void;
}

type PreviewData = Extract<ProjectResourceImportPreviewResponse, { ok: true }>;

type PreviewState =
  | { status: 'idle' }
  | { status: 'pending'; key: string }
  | { status: 'ready'; key: string; preview: PreviewData }
  | { status: 'failed'; key: string; message: string };

function effectiveReuseKeys(
  preview: PreviewData | null,
): Set<string> {
  const keys = new Set<string>();
  for (const d of preview?.effectiveReusedDefinitions ?? []) {
    keys.add(`${d.kind}:${d.sourceId}`);
  }
  return keys;
}

function optionKey(option: { kind: string; id: string }): string {
  return `${option.kind}:${option.id}`;
}

/**
 * Identity of one preview request: source selection plus the target session
 * and the exact reuse configuration. A preview only authorizes Apply while its
 * key still equals the current request key.
 */
function buildPreviewRequestKey(input: {
  sourceToken: string;
  projectRoot: string;
  projectId: string;
  revision: number;
  resources: readonly ProjectResourceImportSelection[];
  reuseIdenticalAssets: boolean;
  reuseDefinitions: readonly ProjectResourceImportReuseChoice[];
}): string {
  return JSON.stringify({
    sourceToken: input.sourceToken,
    projectRoot: input.projectRoot,
    projectId: input.projectId,
    revision: input.revision,
    resources: input.resources.map((item) => `${item.kind}:${item.id}`),
    reuseIdenticalAssets: input.reuseIdenticalAssets,
    reuseDefinitions: input.reuseDefinitions
      .map((item) => `${item.kind}:${item.sourceId}->${item.targetId}`)
      .sort(),
  });
}

function optionTypeLabel(option: ProjectResourceImportOption): string {
  if (option.kind === 'character') {
    if (option.mode === 'adaptive-parts') return '分件角色';
    if (option.mode === 'composite') return '组合角色';
    return '单图角色';
  }
  if (option.kind === 'animation') {
    return option.animationKind === 'fla-graphic' ? 'Graphic' : '帧动画';
  }
  if (option.kind === 'shot-template') {
    const parts = ['镜头模板'];
    if (option.durationMs !== undefined) {
      parts.push(`${(option.durationMs / 1_000).toFixed(1)} 秒`);
    }
    if (option.layerCount !== undefined) {
      parts.push(`${option.layerCount} 图层`);
    }
    return parts.join(' · ');
  }
  return option.usage === 'background' ? '背景' : '道具';
}

function dependencyLabel(option: ProjectResourceImportOption): string {
  const parts: string[] = [];
  if (option.dependencyAnimationCount > 0) {
    parts.push(`${option.dependencyAnimationCount} 个 Graphic/动画`);
  }
  if (option.dependencyAssetCount > 0) {
    parts.push(`${option.dependencyAssetCount} 个素材`);
  }
  return parts.length > 0 ? `依赖：${parts.join('、')}` : '无额外文件依赖';
}

export function ProjectResourceImportDialog({
  snapshot,
  session,
  onClose,
  onImported,
}: ProjectResourceImportDialogProps): React.JSX.Element {
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [reuseIdenticalAssets, setReuseIdenticalAssets] = useState(false);
  const [reuseChoiceByKey, setReuseChoiceByKey] = useState<
    Record<string, ProjectResourceImportReuseChoice>
  >({});
  const [previewState, setPreviewState] = useState<PreviewState>({
    status: 'idle',
  });
  const [retryToken, setRetryToken] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const previewRequestId = useRef(0);

  const selectedResources = useMemo<ProjectResourceImportSelection[]>(() => {
    const out: ProjectResourceImportSelection[] = [];
    for (const item of session.items) {
      if (item.supported && selectedKeys.has(optionKey(item))) {
        out.push({ kind: item.kind, id: item.id });
      }
    }
    return out;
  }, [selectedKeys, session.items]);

  const activeReuseDefinitions = useMemo<ProjectResourceImportReuseChoice[]>(
    () => Object.values(reuseChoiceByKey),
    [reuseChoiceByKey],
  );

  const requestKey = useMemo(
    () =>
      buildPreviewRequestKey({
        sourceToken: session.sourceToken,
        projectRoot: snapshot.projectRoot,
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        resources: selectedResources,
        reuseIdenticalAssets,
        reuseDefinitions: activeReuseDefinitions,
      }),
    [
      activeReuseDefinitions,
      reuseIdenticalAssets,
      selectedResources,
      session.sourceToken,
      snapshot.project.id,
      snapshot.projectRoot,
      snapshot.revision,
    ],
  );

  const currentPreview =
    previewState.status === 'ready' && previewState.key === requestKey
      ? previewState.preview
      : null;
  const previewError =
    previewState.status === 'failed' && previewState.key === requestKey
      ? previewState.message
      : null;
  const previewPending =
    selectedResources.length > 0 &&
    currentPreview === null &&
    previewError === null;

  const grouped = useMemo(() => {
    const templates = session.items.filter((item) => item.kind === 'shot-template');
    const characters = session.items.filter((item) => item.kind === 'character');
    const animations = session.items.filter((item) => item.kind === 'animation');
    const images = session.items.filter((item) => item.kind === 'image');
    return [
      { key: 'templates', title: '镜头模板', items: templates },
      { key: 'characters', title: '角色', items: characters },
      { key: 'animations', title: 'Graphic 与动画', items: animations },
      { key: 'images', title: '背景与道具', items: images },
    ].filter((group) => group.items.length > 0);
  }, [session.items]);

  useEffect(() => {
    if (selectedResources.length === 0) {
      previewRequestId.current += 1;
      setPreviewState({ status: 'idle' });
      // Only clear when there is something to clear; a fresh {} would change
      // the reference, re-trigger this effect through activeReuseDefinitions,
      // and spin forever on an empty selection.
      setReuseChoiceByKey((previous) =>
        Object.keys(previous).length === 0 ? previous : {},
      );
      return;
    }
    const requestId = ++previewRequestId.current;
    const key = requestKey;
    setPreviewState({ status: 'pending', key });
    setError(null);
    let cancelled = false;
    void window.pandaStage.projectResourceImport
      .preview({
        projectRoot: snapshot.projectRoot,
        project: snapshot.project,
        baseRevision: snapshot.revision,
        sourceToken: session.sourceToken,
        resources: selectedResources,
        reuseIdenticalAssets,
        ...(activeReuseDefinitions.length > 0
          ? { reuseDefinitions: activeReuseDefinitions }
          : {}),
      })
      .then((response) => {
        // Ignore superseded responses: a later request may already be in
        // flight, and a selection/reuse change must not let an older preview
        // authorize Apply.
        if (cancelled || requestId !== previewRequestId.current) return;
        if (!response.ok) {
          setPreviewState({
            status: 'failed',
            key,
            message: response.error.message,
          });
          return;
        }
        setPreviewState({ status: 'ready', key, preview: response });
        const validKeys = new Set(
          (response.reusableDefinitions ?? []).map(
            (item) => `${item.kind}:${item.sourceId}`,
          ),
        );
        setReuseChoiceByKey((previous) => {
          const entries = Object.entries(previous).filter(([choiceKey]) =>
            validKeys.has(choiceKey),
          );
          if (entries.length === Object.keys(previous).length) return previous;
          return Object.fromEntries(entries);
        });
      })
      .catch((err: unknown) => {
        if (cancelled || requestId !== previewRequestId.current) return;
        setPreviewState({
          status: 'failed',
          key,
          message: err instanceof Error ? err.message : '预览依赖失败。',
        });
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeReuseDefinitions,
    requestKey,
    reuseIdenticalAssets,
    retryToken,
    selectedResources,
    session.sourceToken,
    snapshot.project,
    snapshot.projectRoot,
    snapshot.revision,
  ]);

  const toggleItem = (item: ProjectResourceImportOption): void => {
    if (!item.supported || committing) return;
    const key = optionKey(item);
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleConfirm = async (): Promise<void> => {
    // Apply is authorized only by the preview that matches the current
    // source/target session, selection and reuse configuration.
    if (
      selectedResources.length === 0 ||
      committing ||
      !currentPreview ||
      currentPreview.issues.length > 0
    ) {
      return;
    }
    setCommitting(true);
    setError(null);
    const result = await commitCrossProjectResourceImport({
      sourceToken: session.sourceToken,
      resources: selectedResources,
      reuseIdenticalAssets,
      reuseDefinitions: activeReuseDefinitions,
    });
    setCommitting(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    onImported(result);
  };

  const canConfirm =
    selectedResources.length > 0 &&
    !committing &&
    currentPreview !== null &&
    currentPreview.issues.length === 0;

  return createPortal(
    <div
      className="project-resource-import-backdrop"
      data-testid="project-resource-import-dialog"
      role="presentation"
    >
      <div
        aria-labelledby="project-resource-import-title"
        aria-modal="true"
        className="project-resource-import-dialog"
        role="dialog"
      >
        <header className="project-resource-import-header">
          <h2
            className="project-resource-import-title"
            id="project-resource-import-title"
          >
            从“{session.sourceProjectName}”导入
          </h2>
          <button
            aria-label="关闭跨项目导入"
            className="project-resource-import-close"
            disabled={committing}
            onClick={onClose}
            type="button"
          >
            <X aria-hidden="true" size={18} />
          </button>
        </header>

        <div className="project-resource-import-body">
          {grouped.length === 0 ? (
            <p className="project-resource-import-item-meta">
              来源工程中没有可导入的角色、Graphic、背景或道具。
            </p>
          ) : (
            grouped.map((group) => (
              <section key={group.key}>
                <h3 className="project-resource-import-group-title">
                  {group.title}
                </h3>
                <ul className="project-resource-import-list">
                  {group.items.map((item) => {
                    const key = optionKey(item);
                    const checked = selectedKeys.has(key);
                    return (
                      <li key={key}>
                        <label
                          className="project-resource-import-item"
                          data-disabled={!item.supported}
                        >
                          <input
                            checked={checked}
                            disabled={!item.supported || committing}
                            onChange={() => toggleItem(item)}
                            type="checkbox"
                          />
                          <div className="project-resource-import-item-main">
                            <div className="project-resource-import-item-row">
                              <span className="project-resource-import-item-name">
                                {item.name}
                              </span>
                              <span className="project-resource-import-badge">
                                {optionTypeLabel(item)}
                              </span>
                              {item.hasNameConflict ? (
                                <span className="project-resource-import-badge project-resource-import-badge-conflict">
                                  重名将自动编号
                                </span>
                              ) : null}
                            </div>
                            {item.supported ? (
                              <span className="project-resource-import-item-meta">
                                {dependencyLabel(item)}
                              </span>
                            ) : (
                              <span className="project-resource-import-item-reason">
                                {item.reason ?? '暂不支持导入'}
                              </span>
                            )}
                          </div>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))
          )}
        </div>

        <div className="project-resource-import-summary">
          {selectedResources.length === 0 ? (
            <div>勾选需要复用的角色、Graphic、背景或道具以预览依赖。</div>
          ) : previewPending ? (
            <div
              data-testid="project-resource-import-preview-pending"
              role="status"
            >
              正在预览当前选择…
            </div>
          ) : previewError ? (
            <div className="project-resource-import-error" role="alert">
              <AlertCircle aria-hidden="true" size={16} />
              <span>{previewError}</span>
              <button
                className="project-resource-import-preview-retry"
                data-testid="project-resource-import-preview-retry"
                disabled={committing}
                onClick={() => setRetryToken((value) => value + 1)}
                type="button"
              >
                重试预览
              </button>
            </div>
          ) : currentPreview ? (
            <>
              <div>
                已选 {currentPreview.selectedCount} 项 · 新增{' '}
                {currentPreview.characterCount} 个角色、
                {currentPreview.animationCount} 个 Graphic/动画、
                预计复制 {currentPreview.newFileCount} 个素材文件
                {(currentPreview.templateCount ?? 0) > 0
                  ? ` · 新建 ${currentPreview.templateCount} 个镜头`
                  : ''}
                {(currentPreview.reusedCharacterCount ?? 0) > 0 ||
                (currentPreview.reusedAnimationCount ?? 0) > 0
                  ? ` · 复用 ${currentPreview.reusedCharacterCount ?? 0} 个角色、${currentPreview.reusedAnimationCount ?? 0} 个 Graphic/动画`
                  : ''}
              </div>
              {(currentPreview.reusableDefinitions?.length ?? 0) > 0 ? (
                <div
                  className="project-resource-import-reuse-list"
                  data-testid="project-resource-import-reuse-list"
                >
                  {currentPreview.reusableDefinitions!.map((candidate) => {
                    const key = `${candidate.kind}:${candidate.sourceId}`;
                    const reusing = Boolean(reuseChoiceByKey[key]);
                    const effectiveKeys = effectiveReuseKeys(currentPreview);
                    const isEffective = effectiveKeys.has(key);
                    return (
                      <div
                        className={`project-resource-import-reuse-row${
                          reusing && !isEffective ? ' is-degraded' : ''
                        }`}
                        key={key}
                      >
                        <span className="project-resource-import-reuse-label">
                          {candidate.kind === 'character' ? '角色' : '动画'}“
                          {candidate.sourceName}” → 已有“{candidate.targetName}”
                          {reusing && !isEffective ? (
                            <span className="project-resource-import-reuse-degraded">
                              （依赖降级，实际复制）
                            </span>
                          ) : null}
                        </span>
                        <select
                          aria-label={`${candidate.sourceName} 导入方式`}
                          className="project-resource-import-reuse-select"
                          data-testid={`project-resource-reuse-select-${candidate.sourceId}`}
                          disabled={committing}
                          onChange={(event) => {
                            const mode = event.target.value;
                            setReuseChoiceByKey((previous) => {
                              const next = { ...previous };
                              if (mode === 'reuse') {
                                next[key] = {
                                  kind: candidate.kind,
                                  sourceId: candidate.sourceId,
                                  targetId: candidate.targetId,
                                };
                              } else {
                                delete next[key];
                              }
                              return next;
                            });
                          }}
                          value={reusing ? 'reuse' : 'copy'}
                        >
                          <option value="copy">复制独立定义</option>
                          <option value="reuse">复用已有</option>
                        </select>
                      </div>
                    );
                  })}
                </div>
              ) : null}
              {(currentPreview.reuseDiagnostics?.length ?? 0) > 0 ? (
                <div
                  className="project-resource-import-reuse-diagnostics"
                  data-testid="project-resource-import-reuse-diagnostics"
                >
                  {currentPreview.reuseDiagnostics!.slice(0, 3).map((diag) => (
                    <div key={`${diag.kind}:${diag.sourceId}`}>
                      {diag.sourceName}：{diag.reason}
                    </div>
                  ))}
                  {currentPreview.reuseDiagnostics!.length > 3
                    ? `等 ${currentPreview.reuseDiagnostics!.length} 项将复制为独立定义`
                    : null}
                </div>
              ) : null}
              {currentPreview.reusableAssetCount > 0 ? (
                <label className="project-resource-import-reuse-option">
                  <input
                    checked={reuseIdenticalAssets}
                    disabled={committing}
                    onChange={(event) =>
                      setReuseIdenticalAssets(event.target.checked)
                    }
                    type="checkbox"
                  />
                  <span>
                    复用目标工程中内容相同的已有素材（
                    {currentPreview.reusableAssetCount} 个候选）
                  </span>
                </label>
              ) : null}
              {currentPreview.nameConflicts.length > 0 ? (
                <div>
                  名称冲突自动编号：
                  {currentPreview.nameConflicts
                    .slice(0, 3)
                    .map((c) => `${c.sourceName} → ${c.resolvedName}`)
                    .join('；')}
                  {currentPreview.nameConflicts.length > 3
                    ? ` 等 ${currentPreview.nameConflicts.length} 项`
                    : ''}
                </div>
              ) : null}
              {currentPreview.issues.length > 0 ? (
                <div className="project-resource-import-error" role="alert">
                  <AlertCircle aria-hidden="true" size={16} />
                  <span>{currentPreview.issues[0]}</span>
                </div>
              ) : null}
            </>
          ) : null}
          {error ? (
            <div className="project-resource-import-error" role="alert">
              <AlertCircle aria-hidden="true" size={16} />
              <span>{error}</span>
            </div>
          ) : null}
        </div>

        <footer className="project-resource-import-footer">
          <button
            className="project-resource-import-cancel"
            disabled={committing}
            onClick={onClose}
            type="button"
          >
            取消
          </button>
          <button
            className="project-resource-import-confirm"
            data-testid="project-resource-import-confirm"
            disabled={!canConfirm}
            onClick={() => void handleConfirm()}
            type="button"
          >
            {committing ? '正在导入…' : '导入所选素材'}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
