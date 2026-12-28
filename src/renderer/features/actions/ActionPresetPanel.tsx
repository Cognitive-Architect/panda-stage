import { EnsembleRecipeControls } from './EnsembleRecipeControls';
import { CreativeIntentEditor } from '../timeline/CreativeIntentEditor';
import { useTimelineCurrentTime } from '../timeline/timelineUiStore';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref, type UIEventHandler } from 'react';
import { ArrowLeftToLine, ArrowRightToLine, Eye, EyeOff, Move, ScanFace, Vibrate, ZoomIn } from 'lucide-react';
import {
  ACTION_PRESETS,
  resolveDefaultPriority,
  type ActionPresetId,
  type CreatePresetEventsParams,
  type Project,
} from '../../../domain';
import { operationPreferences } from '../../shell/operationPreferences';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { repeatCommandStore } from '../../stores/repeatCommandStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { DecorativeIcon } from '../../ui';
import { AssetObjectMenu } from '../assets/AssetObjectMenu';
import { assetSelectionMode, useAssetBrowserSelection } from '../assets/useAssetBrowserSelection';
import { actionPresetStore } from './actionPresetStore';
import { useActionWorkbench, writeActionPresetDrag } from './actionWorkbench';
import { isSupportedLayerMotionLayer } from '../properties/layerTransformTemporalGuard';
import { UserMotionPresetControls } from './UserMotionPresetControls';
import { AnimationSegmentControls } from './AnimationSegmentControls';
import { ActionRecipeControls } from './ActionRecipeControls';
import { AudioMotionControls } from './AudioMotionControls';
import {
  PresetParameterForm,
  type ExpressionOption,
} from './PresetParameterForm';

function presetById(id: ActionPresetId) {
  return ACTION_PRESETS.find((preset) => preset.id === id)!;
}

const presetIcons = {
  'enter-left': ArrowRightToLine,
  'enter-right': ArrowLeftToLine,
  'move-to': Move,
  'scale-emphasis': ZoomIn,
  shake: Vibrate,
  'expression-switch': ScanFace,
  'fade-in': Eye,
  'fade-out': EyeOff,
} satisfies Record<ActionPresetId, typeof Eye>;

export function ActionPresetPanel({ onPreview, compact = false, query = '', nameDescending = false, contentRef, onScroll }: {
  onPreview?: (project: Project, startMs?: number, fullProject?: boolean) => void;
  compact?: boolean;
  query?: string;
  nameDescending?: boolean;
  contentRef?: Ref<HTMLDivElement>;
  onScroll?: UIEventHandler<HTMLDivElement>;
}): React.JSX.Element {
  const workbench = useActionWorkbench();
  const [intentTarget, setIntentTarget] = useState<string | null>(null);
  const currentTimeMs = useTimelineCurrentTime();
  const [catalogSelectionId, setCatalogSelectionId] = useState('');
  const [resourceKind, setResourceKind] = useState<'built-in'|'motion'|'segment'|'recipe'>('built-in');
  const [staggerMsInput, setStaggerMsInput] = useState<string | null>(null);
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getSnapshot,
    editorProjectStore.getSnapshot,
  );
  const selectedLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
    selectionStore.getSelectedLayerId,
  );
  const selectedLayerIds = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerIds,
    selectionStore.getSelectedLayerIds,
  );
  const shotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
    shotStore.getCurrentShotId,
  );

  const project = snapshot?.project ?? null;
  const shot = project?.shots.find((candidate) => candidate.id === shotId) ?? null;
  const layer = shot?.layers.find((candidate) => candidate.id === selectedLayerId) ?? null;

  const [activePresetId, setActivePresetId] = useState<ActionPresetId | null>(
    null,
  );
  const [formTarget, setFormTarget] = useState('');
  const form = useRef<HTMLDivElement>(null);
  const instanceId = editorProjectStore.getProjectInstanceId();
  const projectIdentity = JSON.stringify([snapshot?.projectRoot, project?.id, instanceId]);
  const target = JSON.stringify([projectIdentity, shotId, selectedLayerId]);
  const targetIsCurrent = () => editorProjectStore.getProjectInstanceId() === instanceId &&
    shotStore.getCurrentShotId() === shotId && selectionStore.getSelectedLayerId() === selectedLayerId;
  const openPreset = (id: ActionPresetId) => {
    if (!targetIsCurrent()) return;
    setStatus('');
    setFormTarget(target);
    setActivePresetId(id);
  };
  const [status, setStatus] = useState('选择图层后应用动作预设。');

  const isBackground = Boolean(
    layer && shot && shot.backgroundLayerId === layer.id,
  );
  const isLocked = Boolean(layer?.locked);
  const isCharacter = layer?.source.kind === 'character';

  const characterExpressions: readonly ExpressionOption[] = (() => {
    if (layer?.source.kind !== 'character' || !project) {
      return [];
    }
    const characterId = layer.source.characterId;
    const character = project.characters.find(
      (candidate) => candidate.id === characterId,
    );
    if (!character || (character.mode === 'adaptive-parts' && !character.faceBinding)) {
      return [];
    }
    return (character.expressions ?? []).map((expression) => ({
          id: expression.id,
          name: expression.name,
        }));
  })();

  const presetDisabled = (id: ActionPresetId): boolean => {
    if (!layer || isBackground || isLocked) {
      return true;
    }
    const preset = presetById(id);
    if (preset.requiresCharacter && !isCharacter) {
      return true;
    }
    if (id === 'expression-switch' && characterExpressions.length === 0) {
      return true;
    }
    return false;
  };

  const blockedReason = (id: ActionPresetId): string | undefined => {
    if (!layer) return '请先选择图层。';
    if (isBackground) return '背景图层不能应用动作预设。';
    if (isLocked) return '图层已锁定。';
    if (presetDisabled(id)) return '此动作需要带有可用表情的角色。';
    return undefined;
  };

  const resolvedDefaultStaggerMs = resolveDefaultPriority<number>({
    projectDefault: snapshot?.project.projectDefaults?.actionDefaultStaggerMs,
    userPreference: operationPreferences.read().actionDefaultStaggerMs,
    productDefault: 0,
  }).value;
  const effectiveStaggerMs = (() => {
    if (staggerMsInput === null) return resolvedDefaultStaggerMs;
    const parsed = Number(staggerMsInput);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : resolvedDefaultStaggerMs;
  })();

  const runPreset = (id: ActionPresetId, params: CreatePresetEventsParams, preview = false): void => {
    if (!targetIsCurrent() || formTarget !== target || activePresetId !== id) {
      setStatus('目标已变更，请重新打开动作参数。');
      return;
    }
    // Q20: When multiple layers are selected in the unified selection, consume
    // the formal batch action service directly without requiring a second picker.
    if (shotId && selectedLayerIds.length > 1) {
      const batchRequest = {
        shotId,
        projectInstanceId: instanceId ?? undefined,
        layerIds: selectedLayerIds,
        presetId: id,
        params,
        staggerMs: effectiveStaggerMs > 0 ? effectiveStaggerMs : undefined,
      };
      if (preview) {
        const draft = actionPresetStore.previewBatch(batchRequest);
        if (draft.ok && draft.project) {
          setStatus('');
          onPreview?.(draft.project);
        } else {
          setStatus(draft.ok ? '' : (draft.errors?.join('；') ?? '无法预览此批量动作。'));
        }
        return;
      }
      const batchResult = actionPresetStore.applyBatch(batchRequest);
      if (batchResult.ok) {
        if (staggerMsInput !== null) {
          operationPreferences.writePatch({ actionDefaultStaggerMs: effectiveStaggerMs });
        }
        repeatCommandStore.record({
          kind: 'action-preset',
          label: `应用动作预设：${presetById(id).label}`,
          presetId: id,
          params,
          staggerMs: effectiveStaggerMs > 0 ? effectiveStaggerMs : undefined,
        });
        const skippedNote = batchResult.skipped.length > 0 ? `（跳过 ${batchResult.skipped.length} 项）` : '';
        setStatus(compact ? '' : `已批量应用：${presetById(id).label}（${batchResult.appliedLayerIds.length} 项${skippedNote}）`);
        setActivePresetId(null);
      } else {
        setStatus(batchResult.errors?.join('；') ?? '批量应用失败。');
      }
      return;
    }
    if (preview) {
      const draft = actionPresetStore.preview(id, params);
      if (draft.ok) {
        setStatus('');
        onPreview?.(draft.project);
      } else {
        setStatus(draft.errors?.join('；') ?? '无法预览此动作。');
      }
      return;
    }
    const result = actionPresetStore.apply(id, params);
    if (result.ok) {
      repeatCommandStore.record({
        kind: 'action-preset',
        label: `应用动作预设：${presetById(id).label}`,
        presetId: id,
        params,
      });
      setStatus(compact ? '' : `已应用：${presetById(id).label}`);
      setActivePresetId(null);
    } else {
      setStatus(result.errors?.join('；') ?? '应用失败。');
    }
  };

  const activePreset = activePresetId && formTarget === target && !presetDisabled(activePresetId)
    ? presetById(activePresetId)
    : null;
  useEffect(() => {
    if (activePresetId && !activePreset) setActivePresetId(null);
  }, [activePreset, activePresetId]);

  useEffect(() => {
    if (compact && activePreset) {
      form.current?.focus({ preventScroll: true });
      form.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [activePreset, compact]);
  const normalizedQuery = query.trim().toLowerCase();
  const presets = useMemo(() => {
    const filtered = ACTION_PRESETS.filter(preset => preset.label.toLowerCase().includes(normalizedQuery));
    if (compact) {
      const direction = nameDescending ? -1 : 1;
      filtered.sort((left, right) => direction * left.label.localeCompare(right.label, 'zh-CN'));
    }
    return filtered;
  }, [compact, nameDescending, normalizedQuery]);
  const orderedIds = useMemo(() => presets.map(preset => preset.id), [presets]);
  const browserSelection = useAssetBrowserSelection(projectIdentity, orderedIds);
  const openBrowserPreset = (id: ActionPresetId) => {
    if (!targetIsCurrent() || !orderedIds.includes(id)) return false;
    if (workbench) {
      const opened = workbench.openPreset(id);
      setStatus(opened ? '' : '请先选择适用的图层。');
      return opened;
    }
    const reason = blockedReason(id);
    if (reason) {
      setStatus(reason);
      return false;
    }
    openPreset(id);
    if (activePresetId === id && formTarget === target) form.current?.focus({ preventScroll: true });
    return true;
  };
  const previewResource = (id: ActionPresetId) => setStatus(workbench?.previewPreset(id) ?? '');
  const canQuickApply = (id: ActionPresetId) => id === 'enter-left' || id === 'enter-right' || id === 'fade-in' || id === 'fade-out';
  const quickApplyResource = (id: ActionPresetId) => setStatus(workbench?.quickApply(id) ?? '');
  const inactiveReason = !layer || isBackground ? '选择一个可编辑图层' : isLocked ? '图层已锁定' : undefined;

  return (
    <section
      className="action-preset-panel"
      data-display="list"
      data-compact={compact || undefined}
      data-testid="action-preset-panel"
      data-has-selection={String(Boolean(layer) && !isBackground)}
    >
      {!compact && <div>
        <p className="eyebrow">动作预设</p>
        <h3>动作预设</h3>
      </div>}
      {compact && <div className="action-library-types" role="group" aria-label="动作资源">
        {([['built-in', '内置动作'], ['motion', '我的运动预设'], ['segment', '动画片段'], ['recipe', '动作配方']] as const).map(([id, label]) =>
          <button type="button" key={id} aria-pressed={resourceKind === id} onClick={() => { setResourceKind(id); setCatalogSelectionId(''); }}>{label}</button>)}
      </div>}
      {isCharacter && !isLocked ? <button type="button" onClick={() => setIntentTarget(intentTarget === target ? null : target)}>
        安排待绑定动作
      </button> : null}
      {intentTarget === target && shot && layer?.source.kind === 'character' && snapshot ? (
        <CreativeIntentEditor key={target} snapshot={snapshot} shot={shot}
          target={{ kind: 'action', layerId: layer.id }} initialStartMs={currentTimeMs}
          onClose={() => setIntentTarget(null)} onPreview={onPreview} />
      ) : null}
      {resourceKind === 'built-in' && presets.length === 0 && <span>没有匹配的动作</span>}
      <div className="action-preset-content" ref={contentRef} onScroll={onScroll}
        onClick={compact ? event => {
          if ((event.target as Element).matches('.action-preset-content, .action-preset-grid')) browserSelection.clear();
        } : undefined}>
        {resourceKind === 'built-in' && <div className="action-preset-grid" onKeyDown={compact ? browserSelection.onKeyDown : undefined}>
          {presets.map((preset) => compact ? (
            <AssetObjectMenu key={`${projectIdentity}:${preset.id}`} itemId={preset.id} label={preset.label}
              onTarget={() => browserSelection.select(preset.id, 'context')}
              commands={[{ id: 'apply-preset', label: '应用动作…',
                reason: workbench ? undefined : blockedReason(preset.id),
                run: () => openBrowserPreset(preset.id) },
              ...(workbench ? [{ id: 'preview-preset', label: '预览动作', run: () => previewResource(preset.id) },
                ...(canQuickApply(preset.id) ? [{ id: 'quick-apply-preset', label: '快捷应用', run: () => quickApplyResource(preset.id) }] : [])] : [])]}>
              <button type="button" className="workbench-preset-row" data-testid={`preset-${preset.id}`}
                data-asset-browser-target aria-pressed={browserSelection.selectedIds.has(preset.id)}
                draggable={Boolean(workbench)}
                onDragStart={workbench ? event => writeActionPresetDrag(event.dataTransfer, preset.id) : undefined}
                title={preset.description} aria-description={preset.description}
                onClick={event => { browserSelection.select(preset.id, assetSelectionMode(event)); setStatus(''); }}
                onDoubleClick={() => openBrowserPreset(preset.id)}>
                <DecorativeIcon icon={presetIcons[preset.id]} size={16} />
                <span>{preset.label}</span>
              </button>
            </AssetObjectMenu>
          ) : (
            <button
              key={preset.id}
              type="button"
              data-preset-id={preset.id}
              data-testid={`preset-${preset.id}`}
              disabled={presetDisabled(preset.id)}
              title={inactiveReason ?? preset.description}
              onClick={() => openPreset(preset.id)}
            >
              {preset.label}
            </button>
          ))}
        </div>}
        {compact && workbench && resourceKind === 'built-in' && browserSelection.selectedIds.size === 1 && (() => {
          const selected = presets.find(({ id }) => browserSelection.selectedIds.has(id));
          return selected && <div className="action-library-actions">
            <button type="button" onClick={() => previewResource(selected.id)}>预览</button>
            <button type="button" onClick={() => openBrowserPreset(selected.id)}>配置</button>
            {canQuickApply(selected.id) && <button type="button" onClick={() => quickApplyResource(selected.id)}>快捷应用</button>}
          </div>;
        })()}
        {activePreset && !workbench ? (
          <div ref={form} tabIndex={compact ? -1 : undefined}>
            {selectedLayerIds.length > 1 ? (
              <label className="action-preset-stagger" data-testid="action-preset-stagger-row">
                <span>错峰间隔 (ms)</span>
                <input
                  type="number"
                  min={0}
                  step={50}
                  data-testid="action-preset-stagger-ms"
                  value={staggerMsInput ?? String(resolvedDefaultStaggerMs)}
                  onChange={(event) => setStaggerMsInput(event.target.value)}
                />
              </label>
            ) : null}
            <PresetParameterForm
              key={activePreset.id}
              characterExpressions={characterExpressions}
              onApply={(params) => runPreset(activePreset.id, params)}
              onPreview={compact && onPreview ? (params) => runPreset(activePreset.id, params, true) : undefined}
              onCancel={() => setActivePresetId(null)}
              preset={activePreset}
            />
          </div>
        ) : null}
        {compact && resourceKind !== 'built-in' && project && (() => {
          const entries = resourceKind === 'motion' ? project.userMotionPresets ?? [] :
            resourceKind === 'segment' ? project.animationSegments ?? [] : project.actionRecipes ?? [];
          const direction = nameDescending ? -1 : 1;
          const visible = entries.filter(({ name }) => name.toLowerCase().includes(normalizedQuery))
            .sort((a, b) => direction * a.name.localeCompare(b.name, 'zh-CN'));
          return <div className="action-preset-grid" aria-label="可复用动作">
            {visible.map(({ id, name }) => <button className="workbench-preset-row" key={id} type="button"
              aria-pressed={catalogSelectionId === id} onClick={() => setCatalogSelectionId(id)}>{name}</button>)}
            {!visible.length && normalizedQuery && <span>没有匹配的动作</span>}
            {catalogSelectionId && <button type="button" onClick={() => setCatalogSelectionId('')}>新建</button>}
          </div>;
        })()}
        {(!compact || resourceKind === 'motion') && snapshot && shot && (!compact ? layer &&
          isSupportedLayerMotionLayer(snapshot.project, shot, layer) : true) ? (
          <UserMotionPresetControls key={JSON.stringify([instanceId, shot.id, layer?.id, catalogSelectionId])}
            snapshot={snapshot} shot={shot} layer={layer?.id === shot.backgroundLayerId ? null : layer}
            onPreview={onPreview} embedded={compact} catalogSelectionId={compact ? catalogSelectionId : undefined} />
        ) : null}
        {(!compact || resourceKind === 'segment') && project && shot && (project.animations.length || project.animationSegments?.length) ? (
          <AnimationSegmentControls key={JSON.stringify([instanceId, shot.id, catalogSelectionId])}
            project={project} shot={shot} layer={layer} onPreview={onPreview} embedded={compact}
            catalogSelectionId={compact ? catalogSelectionId : undefined} />
        ) : null}
        {(!compact || resourceKind === 'recipe') && project && shot ? <ActionRecipeControls
          key={JSON.stringify([instanceId, shot.id, catalogSelectionId])}
          project={project} shot={shot} layer={layer} onPreview={onPreview} embedded={compact}
          catalogSelectionId={compact ? catalogSelectionId : undefined} /> : null}
        {(!compact || resourceKind === 'recipe') && project && shot ? <EnsembleRecipeControls
          key={JSON.stringify([instanceId, shot.id, catalogSelectionId])} project={project} shot={shot}
          onPreview={onPreview} initialRecipeId={catalogSelectionId} /> : null}
        {!compact && project && shot && layer && isSupportedLayerMotionLayer(project, shot, layer) &&
          shot.audioClips.length ? (
            <AudioMotionControls key={JSON.stringify([editorProjectStore.getProjectInstanceId(), shot.id, layer.id])}
              shot={shot} layer={layer} onPreview={onPreview} />
          ) : null}
        {compact && resourceKind === 'motion' && !layer && <p>选中要捕获或应用运动的图层。</p>}
        {compact && resourceKind === 'segment' && project && !project.animations.length && !project.animationSegments?.length && <p>暂无动画片段。</p>}
        <output data-testid="action-preset-status">{compact && status === '选择图层后应用动作预设。' ? '' : status}</output>
      </div>
    </section>
  );
}
