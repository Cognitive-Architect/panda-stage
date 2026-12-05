import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref, type UIEventHandler } from 'react';
import { ArrowLeftToLine, ArrowRightToLine, Eye, EyeOff, Move, ScanFace, Vibrate, ZoomIn } from 'lucide-react';
import {
  ACTION_PRESETS,
  type ActionPresetId,
  type CreatePresetEventsParams,
  type Project,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { DecorativeIcon } from '../../ui';
import { AssetObjectMenu } from '../assets/AssetObjectMenu';
import { assetSelectionMode, useAssetBrowserSelection } from '../assets/useAssetBrowserSelection';
import { actionPresetStore } from './actionPresetStore';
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
  onPreview?: (project: Project) => void;
  compact?: boolean;
  query?: string;
  nameDescending?: boolean;
  contentRef?: Ref<HTMLDivElement>;
  onScroll?: UIEventHandler<HTMLDivElement>;
}): React.JSX.Element {
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribe,
    editorProjectStore.getSnapshot,
    editorProjectStore.getSnapshot,
  );
  const selectedLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
    selectionStore.getSelectedLayerId,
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

  const runPreset = (id: ActionPresetId, params: CreatePresetEventsParams, preview = false): void => {
    if (!targetIsCurrent() || formTarget !== target || activePresetId !== id) {
      setStatus('目标已变更，请重新打开动作参数。');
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
    const reason = blockedReason(id);
    if (reason) {
      setStatus(reason);
      return false;
    }
    openPreset(id);
    if (activePresetId === id && formTarget === target) form.current?.focus({ preventScroll: true });
    return true;
  };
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
      {presets.length === 0 && <span>没有匹配的动作</span>}
      <div className="action-preset-content" ref={contentRef} onScroll={onScroll}
        onClick={compact ? event => {
          if ((event.target as Element).matches('.action-preset-content, .action-preset-grid')) browserSelection.clear();
        } : undefined}>
        <div className="action-preset-grid" onKeyDown={compact ? browserSelection.onKeyDown : undefined}>
          {presets.map((preset) => compact ? (
            <AssetObjectMenu key={`${projectIdentity}:${preset.id}`} itemId={preset.id} label={preset.label}
              onTarget={() => browserSelection.select(preset.id, 'context')}
              commands={[{ id: 'apply-preset', label: '应用动作…',
                reason: blockedReason(preset.id),
                run: () => openBrowserPreset(preset.id) }]}>
              <button type="button" className="workbench-preset-row" data-testid={`preset-${preset.id}`}
                data-asset-browser-target aria-pressed={browserSelection.selectedIds.has(preset.id)}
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
        </div>
        {activePreset ? (
          <div ref={form} tabIndex={compact ? -1 : undefined}>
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
        {snapshot && shot && layer && isSupportedLayerMotionLayer(snapshot.project, shot, layer) ? (
          <UserMotionPresetControls key={JSON.stringify([editorProjectStore.getProjectInstanceId(), shot.id, layer.id])}
            snapshot={snapshot} shot={shot} layer={layer} onPreview={onPreview} />
        ) : null}
        {project && shot && (project.animations.length || project.animationSegments?.length) ? (
          <AnimationSegmentControls key={JSON.stringify([editorProjectStore.getProjectInstanceId(), shot.id])}
            project={project} shot={shot} layer={layer} onPreview={onPreview} />
        ) : null}
        {project && shot ? <ActionRecipeControls key={editorProjectStore.getProjectInstanceId()}
          project={project} shot={shot} layer={layer} onPreview={onPreview} /> : null}
        {project && shot && layer && isSupportedLayerMotionLayer(project, shot, layer) &&
          shot.audioClips.some(({ role }) => role === 'dialogue') ? (
            <AudioMotionControls key={JSON.stringify([editorProjectStore.getProjectInstanceId(), shot.id, layer.id])}
              shot={shot} layer={layer} onPreview={onPreview} />
          ) : null}
        <output data-testid="action-preset-status">{compact && status === '选择图层后应用动作预设。' ? '' : status}</output>
      </div>
    </section>
  );
}
