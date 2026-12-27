import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Film, Grid2X2, Image, List, Music2, SquarePlay, UserRound, X } from 'lucide-react';
import type {
  ProjectResourceImportOption,
  ProjectResourceImportPreviewResponse,
  ProjectResourceImportReuseChoice,
  ProjectResourceImportSelection,
} from '../../../shared/project-resource-import-api';
import { resolveDefaultPriority } from '../../../domain';
import { operationPreferences } from '../../shell/operationPreferences';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import {
  commitCrossProjectResourceImport,
  describeCrossProjectImportResult,
  type CrossProjectResourceImportCommitResult,
} from './projectResourceImportFlow';
import { useProjectResourceThumbnails } from './useProjectResourceThumbnails';
import { ResourceBrowserDivider } from './ResourceBrowserDivider';
import './project-resource-import-dialog.css';

export interface ProjectResourceImportSessionState {
  sourceToken: string;
  sourceProjectName: string;
  items: readonly ProjectResourceImportOption[];
  recommendedResource?: ProjectResourceImportSelection;
  preferVerifiedAssetReuse?: true;
}

export interface ProjectResourceImportDialogProps {
  snapshot: EditorProjectSnapshot;
  session: ProjectResourceImportSessionState;
  onlyTemplates?: boolean;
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
  openInstanceId: number | null;
  resources: readonly ProjectResourceImportSelection[];
  reuseIdenticalAssets: boolean;
  reuseDefinitions: readonly ProjectResourceImportReuseChoice[];
}): string {
  return JSON.stringify({
    sourceToken: input.sourceToken,
    projectRoot: input.projectRoot,
    projectId: input.projectId,
    revision: input.revision,
    openInstanceId: input.openInstanceId,
    resources: input.resources,
    reuseIdenticalAssets: input.reuseIdenticalAssets,
    reuseDefinitions: input.reuseDefinitions
      .map((item) => `${item.kind}:${item.sourceId}->${item.targetId}`)
      .sort(),
  });
}

const usesActorBinding = (kind: ProjectResourceImportOption['kind']) =>
  kind === 'character-action' || kind === 'character-pose' || kind === 'character-skin';

function optionTypeLabel(option: ProjectResourceImportOption): string {
  if (option.kind === 'character') {
    if (option.mode === 'adaptive-parts') return '分件角色';
    if (option.mode === 'composite') return '组合角色';
    return '单图角色';
  }
  if (option.kind === 'shared-scene') return '共享布景';
  if (option.kind === 'composition') return '可编辑合成';
  if (option.kind === 'whole-shot') return '完整镜头';
  if (option.kind === 'universal-motion') return '通用动作';
  if (option.kind === 'character-pose') return '身体姿态';
  if (option.kind === 'character-skin') return '角色皮肤';
  if (option.kind === 'character-action') return '角色动作';
  if (option.kind === 'audio') return '声音';
  if (option.kind === 'animation-segment') return '动画片段';
  if (option.kind === 'motion-preset') return '运动预设';
  if (option.kind === 'action-recipe') return '表演配方';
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
  if (option.dependencyMotionPresetCount) parts.push(`${option.dependencyMotionPresetCount} 个运动预设`);
  const dependency = parts.length > 0 ? `依赖：${parts.join('、')}` : '无额外文件依赖';
  return option.requiredTargetBindingCount ? `${dependency} · 应用时选择 ${option.requiredTargetBindingCount} 个角色绑定` : dependency;
}

const resourceCategories = [
  ['all', '全部'], ['character', '角色'], ['animation', '元件与动画'],
  ['performance', '预设与配方'], ['background', '背景'], ['prop', '道具'], ['audio', '声音'], ['shot-template', '镜头模板'], ['composition', '合成'], ['shared-scene', '共享布景'],
] as const;
type ResourceCategory = (typeof resourceCategories)[number][0];
function inCategory(item: ProjectResourceImportOption, category: ResourceCategory): boolean {
  if (category === 'all') return true;
  if (category === 'background' || category === 'prop') {
    return item.kind === 'image' && (category === 'background' ? item.usage === 'background' : item.usage !== 'background');
  }
  if (category === 'performance') return item.kind === 'motion-preset' || item.kind === 'action-recipe' || item.kind === 'universal-motion' || usesActorBinding(item.kind);
  return item.kind === category || (category === 'animation' && item.kind === 'animation-segment');
}

function resourceIcon(item: ProjectResourceImportOption) {
  switch (item.kind) {
    case 'character': return UserRound;
    case 'audio': return Music2;
    case 'animation':
    case 'animation-segment': return Film;
    case 'motion-preset':
    case 'action-recipe':
    case 'character-pose':
    case 'character-skin':
    case 'character-action':
    case 'universal-motion':
    case 'shared-scene':
    case 'composition':
    case 'whole-shot':
    case 'shot-template': return SquarePlay;
    default: return Image;
  }
}

export function ProjectResourceImportDialog({
  snapshot,
  session: initialSession,
  onlyTemplates = false,
  onClose,
  onImported,
}: ProjectResourceImportDialogProps): React.JSX.Element {
  const [browserWidth, setBrowserWidth] = useState(43);
  const [session, setSession] = useState(initialSession);
  const [category, setCategory] = useState<ResourceCategory>('all');
  const [browse, setBrowse] = useState<Partial<Record<ResourceCategory, { search?: string; layout?: 'grid' | 'list'; focus?: string }>>>({});
  const currentBrowse = browse[category];
  const grid = useRef<HTMLUListElement | null>(null);
  const previewPanel = useRef<HTMLElement | null>(null);
  const [detailsFocused, setDetailsFocused] = useState(false);
  const scroll = useRef<Partial<Record<ResourceCategory, number>>>({});
  const rangeAnchor = useRef<string | null>(null);
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(
    () => new Set(initialSession.recommendedResource ? [optionKey(initialSession.recommendedResource)] : []),
  );

  const [actionBindings, setActionBindings] = useState<Record<string, NonNullable<ProjectResourceImportSelection['actionTarget']>>>(
    () => initialSession.recommendedResource?.actionTarget ? { [initialSession.recommendedResource.id]: initialSession.recommendedResource.actionTarget } : {},
  );
  const [motionOnly, setMotionOnly] = useState<Record<string, boolean>>({});
  const [choosing, setChoosing] = useState(false);
  const [cannotContinue, setCannotContinue] = useState(false);
  const [recovery, setRecovery] = useState<Extract<CrossProjectResourceImportCommitResult, { ok: false }>['recovery']>();
  const outcomeUnknown = recovery !== undefined;
  const confirmPending = useRef(false);
  const [processed, setProcessed] = useState<Set<string>>(() => new Set());
  const [receipt, setReceipt] = useState('');
  const [visual, setVisual] = useState<{ key: string; url?: string; dependency?: boolean; message?: string } | null>(null);
  const listed = useMemo(() => session.items.filter((item) => (!onlyTemplates || item.kind === 'shot-template') &&
    inCategory(item, category) &&
    item.name.toLocaleLowerCase().includes((currentBrowse?.search ?? '').trim().toLocaleLowerCase())),
  [category, currentBrowse?.search, onlyTemplates, session.items]);
  const focus = session.items.find((item) => optionKey(item) === currentBrowse?.focus && (!onlyTemplates || item.kind === 'shot-template') && inCategory(item, category));
  const focusKey = focus ? optionKey(focus) : null;
  const openInstanceId = editorProjectStore.getProjectInstanceId();
  const visualKey = focusKey ? JSON.stringify([session.sourceToken, focusKey, snapshot.revision, openInstanceId]) : null;
  const currentVisual = visual && visual.key === visualKey ? visual : null;
  const displayedItems = useMemo(() => selectedOnly
    ? session.items.filter(item => selectedKeys.has(optionKey(item))) : listed,
  [listed, selectedKeys, selectedOnly, session.items]);
  const thumbnails = useProjectResourceThumbnails({
    grid, items: displayedItems, projectRoot: snapshot.projectRoot,
    scope: JSON.stringify([session.sourceToken, snapshot.projectRoot, snapshot.revision, openInstanceId, cannotContinue]),
    sourceToken: session.sourceToken, enabled: !cannotContinue,
  });

  useLayoutEffect(() => {
    if (grid.current) grid.current.scrollTop = scroll.current[category] ?? 0;
  }, [category]);

  useEffect(() => {
    if (!focus || !visualKey || cannotContinue || !window.pandaStage.projectResourceImport.readVisual) return;
    let disposed = false;
    let url: string | undefined;
    void window.pandaStage.projectResourceImport.readVisual({
      projectRoot: snapshot.projectRoot, sourceToken: session.sourceToken,
      resource: { id: focus.id, kind: focus.kind },
    }).then((response) => {
      if (disposed) return;
      if (!response.ok) {
        setVisual({ key: visualKey, message: response.message });
        return;
      }
      url = URL.createObjectURL(new Blob([new Uint8Array(response.bytes)], { type: response.mimeType }));
      setVisual({ key: visualKey, url, dependency: response.visual === 'dependency' });
    }).catch(() => {
      if (!disposed) setVisual({ key: visualKey, message: '无法显示当前来源预览。' });
    });
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [cannotContinue, focus, session.sourceToken, snapshot.projectRoot, visualKey]);

  const [reuseIdenticalAssets, setReuseIdenticalAssets] = useState(
    () => initialSession.preferVerifiedAssetReuse ??
      resolveDefaultPriority({
        projectDefault: snapshot.project.projectDefaults?.importReuseIdenticalAssets,
        userPreference: operationPreferences.read().importReuseIdenticalAssets,
        productDefault: false,
      }).value,
  );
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

  const selectedOptions = useMemo(() => {
    const checked = session.items.filter(item => item.supported && selectedKeys.has(optionKey(item)));
    return !checked.length && selectedKeys.size === 0 && focus?.supported ? [focus] : checked;
  }, [focus, selectedKeys, session.items]);
  const selectedResources = useMemo<ProjectResourceImportSelection[]>(() => {
    const out: ProjectResourceImportSelection[] = [];
    for (const item of selectedOptions) {
      if (usesActorBinding(item.kind)) {
        const actionTarget = actionBindings[item.id];
        if (!actionTarget?.characterId || !(item.requiredPartIds ?? []).every(id => actionTarget.partMap[id]) ||
            !(item.requiredBoneIds ?? []).every(id => actionTarget.boneMap?.[id])) return [];
        out.push({ kind: item.kind, id: item.id, actionTarget,
          ...(item.kind === 'character-action' && motionOnly[item.id] ? { motionOnly: true } : {}) });
      } else out.push({ kind: item.kind, id: item.id });
    }
    return out;
  }, [actionBindings, motionOnly, selectedOptions]);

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
        openInstanceId,
        resources: selectedResources,
        reuseIdenticalAssets,
        reuseDefinitions: activeReuseDefinitions,
      }),
    [
      activeReuseDefinitions,
      openInstanceId,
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

  useEffect(() => {
    if (selectedResources.length === 0 || cannotContinue || outcomeUnknown) {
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
        ...(openInstanceId !== null ? { openInstanceId } : {}),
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
    cannotContinue,
    openInstanceId,
    outcomeUnknown,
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
    if (!item.supported || committing || cannotContinue || outcomeUnknown) return;
    const key = optionKey(item);
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else if (next.size < 100) next.add(key);
      return next;
    });
  };

  const addRange = (items: readonly ProjectResourceImportOption[]): void => {
    const next = new Set([...selectedKeys, ...items.filter((item) => item.supported).map(optionKey)]);
    if (next.size > 100) {
      setError('一次最多导入 100 项，请缩小选集。');
      return;
    }
    setSelectedKeys(next);
  };
  const chooseAgain = async (): Promise<void> => {
    if (choosing || committing || outcomeUnknown || openInstanceId === null) return;
    setChoosing(true);
    try {
      const result = await window.pandaStage.projectResourceImport.chooseSource({
        projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision, openInstanceId,
      });
      if (!result.ok) return setError(result.error.message);
      if (result.status !== 'selected') return;
      setSession(result);
      setCannotContinue(false);
      setBrowse({});
      setCategory('all');
      setSelectedOnly(false);
      setSelectedKeys(new Set());
      setActionBindings({});
      setMotionOnly({});
      setReuseChoiceByKey({});
      setProcessed(new Set());
      setVisual(null);
      setError(null);
      scroll.current = {};
      rangeAnchor.current = null;
    } catch {
      setError('无法重新选择来源工程。');
    } finally {
      setChoosing(false);
    }
  };

  const handleConfirm = async (): Promise<void> => {
    // Apply is authorized only by the preview that matches the current
    // source/target session, selection and reuse configuration.
    if (
      selectedResources.length === 0 ||
      committing || confirmPending.current || cannotContinue || outcomeUnknown ||
      !currentPreview ||
      currentPreview.issues.length > 0
    ) {
      return;
    }
    confirmPending.current = true;
    setCommitting(true);
    setError(null);
    const result = await commitCrossProjectResourceImport({
      sourceToken: session.sourceToken,
      continueSource: true,
      resources: selectedResources,
      reuseIdenticalAssets,
      reuseDefinitions: activeReuseDefinitions,
    });
    setCommitting(false);
    if (!result.ok) {
      setError(result.message);
      setRecovery(result.recovery);
      if (!result.recovery) confirmPending.current = false;
      return;
    }
    operationPreferences.writePatch({ importReuseIdenticalAssets: reuseIdenticalAssets });
    setReceipt(describeCrossProjectImportResult(result));
    setProcessed((previous) => new Set([...previous, ...selectedResources.map(optionKey)]));
    setSelectedKeys((previous) => new Set([...previous].filter((key) => !selectedResources.some((item) => optionKey(item) === key))));
    setReuseChoiceByKey({});
    setSelectedOnly(false);
    setPreviewState({ status: 'idle' });
    if (result.continuation) {
      setSession({ ...result.continuation, items: onlyTemplates
        ? result.continuation.items.filter((item) => item.kind === 'shot-template') : result.continuation.items });
    } else {
      setCannotContinue(true);
    }
    confirmPending.current = false;
    onImported(result);
  };

  const canConfirm =
    selectedResources.length > 0 &&
    !committing && !cannotContinue && !outcomeUnknown &&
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

        <nav aria-label="资源分类" className="project-import-categories">
          {resourceCategories.filter(([key]) => key === 'all' || session.items.some((item) =>
            (!onlyTemplates || item.kind === 'shot-template') && inCategory(item, key))).map(([key, label]) => (
            <button type="button" key={key} disabled={committing} aria-pressed={category === key} onClick={() => {
              if (grid.current) scroll.current[category] = grid.current.scrollTop;
              rangeAnchor.current = null;
              setCategory(key);
            }}>{label}</button>
          ))}
        </nav>
        <div className="project-resource-import-body project-import-browser"
          style={{ '--fla-browser-percent': `${browserWidth}%` } as CSSProperties} onKeyDown={(event) => {
          if (event.key !== 'Escape' || committing) return;
          if (detailsFocused) {
            event.preventDefault();
            event.stopPropagation();
            setDetailsFocused(false);
            grid.current?.querySelector<HTMLButtonElement>('[data-focused="true"] .project-import-card-focus')?.focus();
          } else if (selectedOnly) { event.stopPropagation(); setSelectedOnly(false); }
          else onClose();
        }}>
          <section className="project-import-library" aria-label="来源资源">
            <div className="project-import-tools">
              <input type="search" aria-label="搜索来源资源" placeholder="搜索资源" value={currentBrowse?.search ?? ''}
                onChange={(event) => {
                  const search = event.currentTarget.value;
                  setBrowse((value) => ({ ...value, [category]: { ...value[category], search } }));
                }} />
              <button type="button" aria-label={currentBrowse?.layout === 'list' ? '切换为网格' : '切换为列表'}
                onClick={() => setBrowse((value) => ({ ...value, [category]: { ...value[category],
                  layout: value[category]?.layout === 'list' ? 'grid' : 'list' } }))}>
                {currentBrowse?.layout === 'list' ? <Grid2X2 aria-hidden="true" size={16} /> : <List aria-hidden="true" size={16} />}
              </button>
              <button type="button" aria-pressed={selectedOnly} disabled={committing}
                onClick={() => setSelectedOnly((value) => !value)}>{selectedOnly ? '返回浏览' : `已选 ${selectedKeys.size}`}</button>
              <button type="button" disabled={!selectedKeys.size || committing} onClick={() => setSelectedKeys(new Set())}>清空</button>
            </div>
            <ul ref={grid} className="project-resource-import-list project-import-grid" data-layout={currentBrowse?.layout ?? 'grid'}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey &&
                    event.key.toLocaleLowerCase() === 'a' && !selectedOnly && !committing && !cannotContinue && !outcomeUnknown) {
                  event.preventDefault();
                  addRange(listed);
                }
              }}>
              {displayedItems.map((item) => {
                const key = optionKey(item);
                const Icon = resourceIcon(item);
                const thumbnail = thumbnails.get(key);
                return (
                  <li className="project-resource-import-item project-import-card" data-focused={focusKey === key} data-resource-thumbnail={key} key={key}>
                    <button type="button" className="project-import-card-focus" aria-pressed={focusKey === key}
                      onDoubleClick={(event) => {
                        if (committing || event.ctrlKey || event.shiftKey || event.metaKey) return;
                        setDetailsFocused(true);
                        previewPanel.current?.focus();
                      }}
                      onClick={(event) => {
                        if (committing) return;
                        if (!cannotContinue && !outcomeUnknown) {
                          if (event.shiftKey && !selectedOnly) {
                            const end = listed.findIndex((entry) => optionKey(entry) === key);
                            const anchor = listed.findIndex((entry) => optionKey(entry) === rangeAnchor.current);
                            if (end >= 0) addRange(listed.slice(Math.min(anchor < 0 ? end : anchor, end), Math.max(anchor, end) + 1));
                          } else if (event.ctrlKey || event.metaKey) toggleItem(item);
                        }
                        if (!event.shiftKey || !rangeAnchor.current) rangeAnchor.current = key;
                        setBrowse((value) => ({ ...value, [category]: { ...value[category], focus: key } }));
                      }}>
                      {thumbnail ? <img src={thumbnail.url} alt={thumbnail.dependency ? '来源依赖图' : ''}
                        title={thumbnail.dependency ? '依赖图，不是组合预览' : undefined} decoding="async" />
                        : <Icon aria-hidden="true" size={20} />}
                      <span className="project-resource-import-item-main">
                        <strong className="project-resource-import-item-name" title={item.name}>{item.name}</strong>
                        <small>{optionTypeLabel(item)}{processed.has(key) ? ' · 已处理' : ''}</small>
                      </span>
                    </button>
                    <input type="checkbox" aria-label={`选择 ${item.name}`} checked={selectedKeys.has(key)}
                      disabled={!item.supported || committing || cannotContinue || outcomeUnknown} onChange={() => toggleItem(item)} />
                  </li>
                );
              })}
            </ul>
          </section>
          <ResourceBrowserDivider value={browserWidth} onChange={setBrowserWidth} />
          <section ref={previewPanel} tabIndex={-1} className="project-import-visual" aria-label="来源预览">
            {focus ? <>
              <h3>{focus.name}</h3>
              {currentVisual?.url ? <img src={currentVisual.url} alt={currentVisual.dependency ? '来源依赖图像' : focus.name} /> : null}
              {currentVisual?.dependency ? <p>来源依赖图像，非组合预览。</p> : null}
              {currentVisual?.message ? <p>{currentVisual.message}</p> : null}
              {!currentVisual && !cannotContinue ? <p role="status">正在读取来源预览…</p> : null}
              <p>{focus.supported ? dependencyLabel(focus) : focus.reason ?? '暂不支持导入'}</p>
              {usesActorBinding(focus.kind) && focus.supported && (() => {
                const binding = actionBindings[focus.id];
                const target = snapshot.project.characters.find(actor => actor.id === binding?.characterId);
                const parts = target?.mode === 'adaptive-parts' ? target.parts : [];
                const bones = target?.mode === 'adaptive-parts' ? target.bones ?? [] : [];
                const options = focus.mode ? snapshot.project.characters.filter(actor => actor.mode === focus.mode)
                  : (focus.requiredPartIds?.length || focus.requiredBoneIds?.length)
                    ? snapshot.project.characters.filter(actor => actor.mode === 'adaptive-parts') : snapshot.project.characters;
                return <fieldset disabled={committing || cannotContinue || outcomeUnknown}>
                  <legend>目标角色与对应关系</legend>
                  <label>目标角色<select value={binding?.characterId ?? ''} onChange={event => {
                    const id = event.target.value;
                    setActionBindings(previous => ({ ...previous, [focus.id]: { characterId: id, partMap: {}, boneMap: {} } }));
                  }}>
                    <option value="">选择角色</option>
                    {options.map(actor => <option key={actor.id} value={actor.id}>{actor.name}</option>)}
                  </select></label>
                  {focus.kind === 'character-action' && !focus.dependencyAnimationCount && !focus.dependencyAssetCount && (
                    <label title="新增动作和步点用通用名，保留来源编号。已借入的动作沿用本地名称。">
                      <input type="checkbox" checked={!!motionOnly[focus.id]} onChange={event => {
                        const checked = event.target.checked;
                        setMotionOnly(previous => ({ ...previous, [focus.id]: checked }));
                      }} />
                      只借动作，去掉原名
                    </label>
                  )}
                  {binding?.characterId && (focus.requiredPartIds ?? []).map((id, index) => <label key={id}>
                    {focus.sourcePartNames?.[id] ?? `来源部件 ${index + 1}`}<select value={binding.partMap[id] ?? ''}
                      onChange={event => {
                        const value = event.target.value;
                        setActionBindings(previous => ({ ...previous, [focus.id]: { ...binding, partMap: { ...binding.partMap, [id]: value } } }));
                      }}>
                      <option value="">对应部件</option>
                      {parts.map(part => <option key={part.partId} value={part.partId}>{part.displayName ?? part.source.sourceId}</option>)}
                    </select></label>)}
                  {binding?.characterId && (focus.requiredBoneIds ?? []).map((id, index) => <label key={id}>
                    {focus.sourceBoneNames?.[id] ?? `来源骨骼 ${index + 1}`}<select value={binding.boneMap?.[id] ?? ''}
                      onChange={event => {
                        const value = event.target.value;
                        setActionBindings(previous => ({ ...previous, [focus.id]: { ...binding, boneMap: { ...binding.boneMap, [id]: value } } }));
                      }}>
                      <option value="">对应骨骼</option>
                      {bones.map(bone => <option key={bone.id} value={bone.id}>{bone.name}</option>)}
                    </select></label>)}
                </fieldset>;
              })()}
            </> : <p>选择资源查看来源预览。</p>}
          </section>
        </div>

        <div className="project-resource-import-summary">
          {receipt ? <p role="status">{receipt}</p> : null}
          {cannotContinue ? (
            <div>
              <span>导入已完成；重新选择来源可继续。</span>
              <button type="button" onClick={() => void chooseAgain()} disabled={choosing}>重新选择来源</button>
            </div>
          ) : outcomeUnknown ? (
            <div>
              <p>{recovery?.reason === 'rollback' ? '清理未完成。请先核对目标工程及残留文件。' : '请先检查目标工程和已保存结果。'}此会话已停止提交。</p>
              {recovery?.residualPaths?.length ? <details><summary>查看残留文件</summary><ul>
                {recovery.residualPaths.map((path) => <li key={path}>{path}</li>)}
              </ul></details> : null}
            </div>
          ) : selectedResources.length === 0 ? (
            <div>{selectedOptions.some(item => usesActorBinding(item.kind)) ? '请为已选资源指定目标角色与对应关系。' : '勾选需要复用的资源以预览依赖。'}</div>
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
                {(currentPreview.motionPresetCount ?? 0) > 0 ? ` · 保存 ${currentPreview.motionPresetCount} 个运动预设` : ''}
                {(currentPreview.actionRecipeCount ?? 0) > 0 ? ` · 保存 ${currentPreview.actionRecipeCount} 个表演配方` : ''}
                {(currentPreview.animationSegmentCount ?? 0) > 0
                  ? ` · 保存 ${currentPreview.animationSegmentCount} 个动画片段`
                  : ''}
                {(currentPreview.retainedTemplateCount ?? 0) > 0
                  ? ` · 保存 ${currentPreview.retainedTemplateCount} 个模板`
                  : ''}
                {(currentPreview.instantiatedShotCount ?? currentPreview.templateCount ?? 0) > 0
                  ? ` · 新建 ${currentPreview.instantiatedShotCount ?? currentPreview.templateCount} 个镜头`
                  : ''}
                {(currentPreview.reusedCharacterCount ?? 0) > 0 ||
                (currentPreview.reusedAnimationCount ?? 0) > 0
                  ? ` · 复用 ${currentPreview.reusedCharacterCount ?? 0} 个角色、${currentPreview.reusedAnimationCount ?? 0} 个 Graphic/动画`
                  : ''}
              </div>
              {currentPreview.actionPlans?.some(plan => plan.reusedActionId) && (
                <div>{currentPreview.actionPlans.filter(plan => plan.reusedActionId).map(plan => (
                  <div key={plan.sourceId}>已借入「{plan.name}」，可在目标角色的时间轴放置，无需再次复制。</div>
                ))}</div>
              )}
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
