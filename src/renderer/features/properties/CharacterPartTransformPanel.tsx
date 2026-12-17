import { NumericField } from '../../ui/NumericField';
import { SetCanvasPropertyPreviewContext, type CanvasPropertyPreview } from './CanvasPropertyPreview';
import { useEffect, useLayoutEffect, useContext, useRef, useState, useSyncExternalStore } from 'react';
import { RotateCcw } from 'lucide-react';
import {
  CHARACTER_NODE_MOTION_CAPABILITIES,
  CHARACTER_PART_MAX_SCALE,
  CHARACTER_PART_MIN_SCALE,
  NEUTRAL_CHARACTER_MOTION,
  STALE_CHARACTER_ACTION_EDIT_MESSAGE,
  isValidFrameTime,
  type CharacterMotionValues,
  type CharacterNodeTransformCapabilities,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button, DecorativeIcon } from '../../ui';
import {
  CharacterMotionGesture,
  isCharacterNodeMotionInput,
  type CharacterMotionGestureInput,
} from '../canvas/characterMotionGesture';
import { timelineUiStore } from '../timeline/timelineUiStore';

type FieldKey = 'x' | 'y' | 'scale' | 'rotation';
type Draft = Record<FieldKey, string>;

function draftFromValues(values: CharacterMotionValues): Draft {
  return {
    x: String(values['transform.offsetX']),
    y: String(values['transform.offsetY']),
    scale: String(Number((values['transform.scaleX'] * 100).toFixed(3))),
    rotation: String(values['transform.rotationDeg']),
  };
}

function formatScalePercent(scale: number): string {
  const pct = Number((scale * 100).toFixed(3));
  return String(pct);
}

/** UI drafts only; Stage and every Inspector action share the same gesture/facade. */
export function CharacterPartTransformPanel({
  input,
  capabilities = CHARACTER_NODE_MOTION_CAPABILITIES,
  locked,
  suspended = false,
  revision,
}: {
  input: CharacterMotionGestureInput;
  capabilities?: CharacterNodeTransformCapabilities;
  locked: boolean;
  suspended?: boolean;
  revision: number;
}) {
  const instance = editorProjectStore.getProjectInstanceId();
  const selectedActionTarget = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterPartActionTarget);
  const targetId = isCharacterNodeMotionInput(input) ? input.nodeId : input.partId;
  const isCurrent = () =>
    selectionStore.getSelectedLayerId() === input.layerId &&
    selectionStore.getCharacterPartActionTarget() === selectedActionTarget &&
    shotStore.getCurrentShotId() === input.shotId &&
    timelineUiStore.getSnapshot().currentTimeMs === input.timeMs &&
    timelineUiStore.getSnapshot().characterMotionAutoKey === input.autoKey &&
    (isCharacterNodeMotionInput(input)
      ? selectionStore.getSelectedCharacterNodeId() === input.nodeId
      : selectionStore.getSelectedCharacterPartId() === input.partId);
  const readContext = () => {
    try {
      const session = new CharacterMotionGesture(editorProjectStore, input, isCurrent);
      return {
        values: session.values,
        minScale: session.minScale,
        maxScale: session.maxScale,
        resetValues: session.resetValues,
        error: '',
      };
    } catch (cause) {
      return {
        values: null,
        minScale: CHARACTER_PART_MIN_SCALE,
        maxScale: CHARACTER_PART_MAX_SCALE,
        resetValues: NEUTRAL_CHARACTER_MOTION,
        error: cause instanceof Error && cause.message === STALE_CHARACTER_ACTION_EDIT_MESSAGE ? cause.message
          : isCharacterNodeMotionInput(input) ? '无法读取当前节点变换。'
            : '默认姿势中已没有此部件，请开启自动关键帧编辑已有动画。',
      };
    }
  };
  const setCanvasPreview = useContext(SetCanvasPropertyPreviewContext);
  const ownedPreview = useRef<CanvasPropertyPreview | null>(null);
  useLayoutEffect(() => () => {
    const previous = ownedPreview.current;
    ownedPreview.current = null;
    if (previous) setCanvasPreview?.(current => current === previous ? null : current);
  }, [setCanvasPreview, selectedActionTarget]);
  const [context, setContext] = useState(readContext);
  const committed = draftFromValues(context.values ?? NEUTRAL_CHARACTER_MOTION);
  const gesture = useRef<CharacterMotionGesture | null>(null);
  const seenRevision = useRef(revision);
  const [resetEpoch, setResetEpoch] = useState(0);
  const [error, setError] = useState(context.error);
  const disabled = locked || suspended || !isValidFrameTime(input.timeMs) || !context.values;
  useEffect(() => {
    if (!suspended) return;
    setCanvasPreview?.(null);
    gesture.current = null;
  }, [setCanvasPreview, suspended]);
  useLayoutEffect(() => {
    if (seenRevision.current === revision) return;
    seenRevision.current = revision;
    const next = readContext();
    gesture.current = null;
    setContext(next);
    setError(next.error);
  }, [revision]);

  const commitField = (key: FieldKey, value: number) => {
    if (disabled || !isCurrent() || editorProjectStore.getProjectInstanceId() !== instance ||
      editorProjectStore.getSnapshot()?.revision !== revision) return;
    if (!Number.isFinite(value)) {
      setError('请输入有效的变换数值。');
      return;
    }
    try {
      const session = gesture.current ?? new CharacterMotionGesture(editorProjectStore, input, isCurrent);
      gesture.current = null;
      const minPercent = session.minScale * 100;
      const maxPercent = session.maxScale * 100;
      if (key === 'scale' && (value < minPercent - 1e-6 || value > maxPercent + 1e-6)) {
        throw new Error(`缩放范围为 ${formatScalePercent(session.minScale)}%～${formatScalePercent(session.maxScale)}%。`);
      }
      const changes = key === 'scale'
        ? {
            'transform.scaleX': value / 100,
            'transform.scaleY': session.values['transform.scaleY'] * (value / 100 / session.values['transform.scaleX']),
          }
        : {
            [key === 'x' ? 'transform.offsetX' : key === 'y' ? 'transform.offsetY' : 'transform.rotationDeg']: value,
          };
      session.commit(changes);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '部件编辑失败。');
    }
  };

  const commitReset = () => {
    if (disabled || !isCurrent() || editorProjectStore.getProjectInstanceId() !== instance ||
      editorProjectStore.getSnapshot()?.revision !== revision) return;
    try {
      const session = gesture.current ?? new CharacterMotionGesture(editorProjectStore, input, isCurrent);
      gesture.current = null;
      setCanvasPreview?.(null);
      session.commit(session.resetValues);
      setResetEpoch((count) => count + 1);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '部件编辑失败。');
    }
  };

  const scope = JSON.stringify([instance, revision, input.shotId, input.layerId, targetId, input.timeMs, input.autoKey, suspended, resetEpoch]);
  const preview = (key: FieldKey, value: number) => {
    if (!isCurrent()) return;
    try {
      const session = gesture.current ??= new CharacterMotionGesture(editorProjectStore, input, isCurrent);
      const ratio = value / 100 / session.values['transform.scaleX'];
      const changes = key === 'scale'
        ? { 'transform.scaleX': value / 100, 'transform.scaleY': session.values['transform.scaleY'] * ratio }
        : { [key === 'x' ? 'transform.offsetX' : key === 'y' ? 'transform.offsetY' : 'transform.rotationDeg']: value };
      const draft = { project: session.preview(changes), instance, revision, shotId: input.shotId,
        layerId: input.layerId, timeMs: input.timeMs };
      ownedPreview.current = draft;
      setCanvasPreview?.(draft);
    } catch (cause) { setError(cause instanceof Error ? cause.message : '部件预览失败。'); }
  };
  const cancel = () => {
    setCanvasPreview?.(null);
    gesture.current = null;
    setError('');
  };
  const scrubStartFor = (key: FieldKey): number | undefined => {
    if (!context.values) return undefined;
    switch (key) {
      case 'x': return context.values['transform.offsetX'];
      case 'y': return context.values['transform.offsetY'];
      case 'scale': return context.values['transform.scaleX'] * 100;
      case 'rotation': return context.values['transform.rotationDeg'];
    }
  };
  const field = (key: FieldKey, label: string, unit: string, fieldDisabled = false) => (
    <NumericField
      label={label}
      scrubLabel={unit}
      disabled={disabled || fieldDisabled}
      value={committed[key]}
      committedValue={committed[key]}
      scrubStartValue={scrubStartFor(key)}
      scope={scope}
      step={1}
      min={key === 'scale' ? context.minScale * 100 : undefined}
      max={key === 'scale' ? context.maxScale * 100 : undefined}
      onPreview={value => preview(key, value)}
      onCancel={cancel}
      onCommit={value => { setCanvasPreview?.(null); commitField(key, value); }}
    />
  );
  const actionPointerDown = (event: React.PointerEvent) => event.preventDefault();
  return <section className="layer-transform-panel character-part-transform" data-compact="true" data-testid="character-part-transform-panel" data-part-id={targetId}>
    <form onSubmit={event => event.preventDefault()}>
      <div className="layer-transform-control-row layer-transform-position-row">
        <span className="layer-transform-control-label">位置</span>
        {field('x', '位置 X', 'X', !capabilities.position)}{field('y', '位置 Y', 'Y', !capabilities.position)}
      </div>
      {([
        ['scale', '缩放', '缩放 %', '%', !capabilities.uniformScale],
        ['rotation', '旋转', '旋转 °', '°', !capabilities.rotation],
      ] as const).map(([key, label, fieldLabel, unit, rowDisabled]) =>
        <div key={key} className="layer-transform-control-row layer-transform-stepper-row">
          <span className="layer-transform-control-label">{label}</span>
          {field(key, fieldLabel, unit, rowDisabled)}
        </div>)}
      <div className="layer-transform-action-row" style={{ borderTop: 0, paddingTop: 0 }}>
        <Button type="button" data-character-motion-action variant="secondary" disabled={disabled} onPointerDown={actionPointerDown} onClick={commitReset}>
          <span className="ui-icon-label"><DecorativeIcon icon={RotateCcw} size={16} /><span>重置变换</span></span>
        </Button>
      </div>
    </form>
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}
