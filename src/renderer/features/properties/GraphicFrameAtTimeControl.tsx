import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { clearGraphicFrameAtTime, findGraphicFrameKey, getGraphicPlaybackSyncContext, isFlaGraphicDefinition, setGraphicFrameAtTime,
  syncGraphicPlaybackForward, supportsAnimationFrameSwitch, type AnimationPlayback, type FlaGraphicDefinition, type ProjectAnimationDefinition, type Layer, type Project, type Shot } from '../../../domain';
import { findGraphicPlaybackAtTime } from '../../../domain/evaluate-shot-at-time';
import { resolveFlaGraphicPreviewTimeline } from '../../../domain/selectors/animationSourceTimeline';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Pin, PinOff } from 'lucide-react';
import { Button, DecorativeIcon, IconButton } from '../../ui';
import { AnimationPreview } from '../assets/AnimationLibraryPanel';
import { GraphicFrameChoices } from '../characters/GraphicFacePicker';
import { timelineUiStore, useTimelineCommittedTime } from '../timeline/timelineUiStore';
import { formatTimecode } from '../timeline/timeGeometry';
import { parseAnimationStartTime } from './AnimationPlaybackControls';

type GraphicTarget = { layerId: string; animationId: string };

const GraphicTargetContext = createContext<{
  fixed?: GraphicTarget;
  setFixed: (target?: GraphicTarget) => void;
  getFixedVersion: () => number;
}>({ setFixed: () => {}, getFixedVersion: () => 0 });

export function GraphicFrameTargetProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  const shotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const fixedVersion = useRef(0);
  const [pin, setPin] = useState<{ projectInstanceId: number | null; shotId: string | null; target: GraphicTarget }>();
  const shot = snapshot?.project.shots.find((entry) => entry.id === shotId);
  const fixedLayer = pin && shot?.layers.find((entry) => entry.id === pin.target.layerId);
  const definition = pin && snapshot?.project.animations.find((entry) => entry.id === pin.target.animationId);
  const fixed = pin?.projectInstanceId === projectInstanceId && pin.shotId === shotId &&
    fixedLayer && !fixedLayer.locked && fixedLayer.source.kind === 'animation' &&
    fixedLayer.source.animationId === pin.target.animationId && definition && supportsAnimationFrameSwitch(definition)
    ? pin.target : undefined;
  if (pin && !fixed) setPin(undefined);
  return <GraphicTargetContext.Provider value={{ fixed,
    getFixedVersion: () => fixedVersion.current,
    setFixed: (target) => {
      fixedVersion.current += 1;
      setPin(target ? { projectInstanceId, shotId, target } : undefined);
    } }}>
    {children}
  </GraphicTargetContext.Provider>;
}

export function useGraphicFrameTarget() {
  return useContext(GraphicTargetContext);
}

export function GraphicFrameAtTimeControl({ project, shot, selection, suspended = false, onUnpin }: {
  project: Project;
  shot: Shot;
  selection: Layer | null;
  suspended?: boolean;
  onUnpin?: () => void;
}): React.JSX.Element | null {
  const { fixed, setFixed, getFixedVersion } = useGraphicFrameTarget();
  const layer = fixed ? shot.layers.find((entry) => entry.id === fixed.layerId) : selection;
  const source = layer?.source;
  const definition = source?.kind === 'animation'
    ? project.animations.find((entry) => entry.id === source.animationId)
    : undefined;
  if (!layer || !definition || !supportsAnimationFrameSwitch(definition)) return null;

  return <GraphicFrameEditor key={JSON.stringify([layer.id, definition.id])}
    project={project} definition={definition} shot={shot} layer={layer} fixed={Boolean(fixed)} suspended={suspended}
    getFixedVersion={getFixedVersion}
    onToggleFixed={() => {
      if (fixed) {
        onUnpin?.();
        setFixed();
      } else {
        setFixed({ layerId: layer.id, animationId: definition.id });
      }
    }} />;
}

function GraphicFrameEditor({ project, definition, shot, layer, fixed, suspended, getFixedVersion, onToggleFixed }: {
  project: Project;
  definition: ProjectAnimationDefinition;
  shot: Shot;
  layer: Layer;
  fixed: boolean;
  suspended: boolean;
  getFixedVersion: () => number;
  onToggleFixed: () => void;
}): React.JSX.Element {
  const { id: layerId, locked } = layer;
  const disabled = locked || suspended;
  const frameEditorRef = useRef<HTMLElement>(null);
  const fixedVersion = getFixedVersion();
  const instance = editorProjectStore.getProjectInstanceId();
  const currentTimeMs = useTimelineCommittedTime();
  const [open, setOpen] = useState(fixed);
  const [error, setError] = useState('');
  const playbackRange = findGraphicPlaybackAtTime(shot.timelineEvents, layerId, definition.id, currentTimeMs);
  const key = playbackRange ? undefined : findGraphicFrameKey(shot, layerId, definition.id, currentTimeMs);
  const heldState = definition.source.targetKind === 'image-sequence'
    ? shot.timelineEvents.filter(event => event.type === 'graphic-frame' && event.layerId === layerId &&
      event.animationId === definition.id && event.startMs <= currentTimeMs).sort((a, b) => b.startMs - a.startMs)[0]
    : undefined;

  const edit = (
    description: string,
    change: (project: Project, timeMs: number) => Project,
    expectedTimeMs?: number,
  ): boolean => {
    const snapshot = editorProjectStore.getSnapshot();
    const liveTimeMs = timelineUiStore.getSnapshot().currentTimeMs;
    if (disabled || !snapshot || !frameEditorRef.current?.isConnected ||
        frameEditorRef.current.closest('[inert], [hidden], details:not([open])') || fixedVersion !== getFixedVersion() ||
        instance !== editorProjectStore.getProjectInstanceId() ||
        shotStore.getCurrentShotId() !== shot.id || (!fixed && selectionStore.getSelectedLayerId() !== layerId) ||
        (expectedTimeMs !== undefined && liveTimeMs !== expectedTimeMs)) return false;
    const liveLayer = snapshot.project.shots.find((entry) => entry.id === shot.id)?.layers.find((entry) => entry.id === layerId);
    if (!liveLayer || liveLayer.locked || liveLayer.source.kind !== 'animation' ||
        liveLayer.source.animationId !== definition.id) return false;
    try {
      const next = change(snapshot.project, liveTimeMs);
      if (next !== snapshot.project) editorProjectStore.updateProject(next, description);
      setError('');
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法修改元件显示帧。');
      return false;
    }
  };

  return <section ref={frameEditorRef} className="graphic-face-picker" data-testid="graphic-frame-at-time"
    inert={suspended || undefined} data-graphic-target={fixed ? 'fixed' : 'selection'} aria-label="元件实例显示帧">
    <div className="graphic-face-pagination">
      <Button variant="secondary" data-testid="graphic-frame-picker-toggle" aria-expanded={open}
        disabled={disabled} onClick={() => setOpen(!open)}>帧选择器</Button>
      {fixed ? <span className="inspector-graphic-fixed-name" title={layer.name}>{layer.name}</span> : null}
      {open || fixed ? <IconButton variant="secondary" data-testid="graphic-frame-target-pin"
        aria-label={fixed ? `取消固定 · ${layer.name}` : '固定目标'}
        title={fixed ? '取消固定' : '固定目标'} aria-pressed={fixed} disabled={disabled} onClick={onToggleFixed}
        icon={<DecorativeIcon icon={fixed ? PinOff : Pin} size={15} />} /> : null}
    </div>
    {open ? <>
      {isFlaGraphicDefinition(definition) ? <GraphicFrameChoices definition={definition} selectedIndex={key ? key.sourceFrameIndex - definition.source.startFrameIndex : -1}
        onSelect={(_, index) => edit('设置元件显示帧', (project, time) => setGraphicFrameAtTime(project, shot.id, layerId,
          definition.id, definition.source.startFrameIndex + index, time))}
        disabled={disabled} requireReady includeInternalFrames sourceAddresses testId="graphic-instance" /> : <ImageSequenceFrameChoices
        key={JSON.stringify([instance, shot.id, layerId, currentTimeMs, fixedVersion, heldState?.id, heldState?.type === 'graphic-frame' ? heldState.sourceFrameIndex : null, definition.source.sha256, definition.frames.map(frame => [frame.assetId, frame.sha256])])}
        project={project} definition={definition} selectedIndex={heldState?.type === 'graphic-frame' ? heldState.sourceFrameIndex - definition.source.startFrameIndex : 0}
        disabled={disabled} onApply={(index) => {
          const frame = definition.frames[index];
          if (!frame) return;
          edit('设置元件显示帧', (latest, time) => {
            const current = latest.animations.find(row => row.id === definition.id);
            const candidate = current?.frames[index];
            if (!current || current.source.targetKind !== 'image-sequence' ||
                current.source.sha256 !== definition.source.sha256 || candidate?.assetId !== frame.assetId ||
                candidate.sha256 !== frame.sha256 || candidate.sourceFrameIndex !== frame.sourceFrameIndex ||
                !latest.assets.some(asset => asset.id === frame.assetId && asset.kind === 'image' && asset.sha256 === frame.sha256)) {
              throw new Error('状态画稿已变更，请重新选择。');
            }
            return setGraphicFrameAtTime(latest, shot.id, layerId, definition.id, frame.sourceFrameIndex, time);
          }, currentTimeMs);
        }} />}
      <div className="graphic-face-pagination">
        <time>{formatTimecode(currentTimeMs)}</time>
        {key ? <Button variant="secondary" disabled={disabled} onClick={() =>
          edit('清除元件显示帧切换', (project, time) =>
            clearGraphicFrameAtTime(project, shot.id, layerId, definition.id, time, key.id))
        }>清除这次切换</Button> : null}
      </div>
      {!locked && isFlaGraphicDefinition(definition) && resolveFlaGraphicPreviewTimeline(definition, true).totalFrames > 1
        ? <GraphicPlaybackSync project={project} definition={definition} shot={shot} layer={layer}
            timeMs={currentTimeMs} projectInstanceId={instance} fixedVersion={fixedVersion} onCommit={edit} />
        : null}
    </> : null}
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}

function ImageSequenceFrameChoices({ project, definition, selectedIndex, disabled, onApply }: {
  project: Project;
  definition: ProjectAnimationDefinition;
  selectedIndex: number;
  disabled: boolean;
  onApply: (index: number) => void;
}): React.JSX.Element {
  const [index, setIndex] = useState(selectedIndex);
  const [ready, setReady] = useState(false);
  const root = editorProjectStore.getSnapshot()?.projectRoot;
  const frameNames = isFlaGraphicDefinition(definition) ? undefined : definition.source.frameNames;
  return <div className="graphic-face-picker" data-testid="image-sequence-frame-choices">
    <label className="animation-playback-field">状态画稿
      <select disabled={disabled} value={index} onChange={event => { setReady(false); setIndex(Number(event.target.value)); }}>
        {definition.frames.map((frame, ordinal) => <option key={frame.ordinal} value={ordinal}>
          {frameNames?.[ordinal] ?? `第 ${frame.sourceFrameIndex + 1} 帧`}
        </option>)}
      </select>
    </label>
    {root ? <AnimationPreview key={index} animation={definition} project={project} projectRoot={root}
      titleId="state-frame-preview" stillFrame={index} active={!disabled} onFrameRead={setReady} /> : null}
    <p>选择已导入的同画布、同握点画稿；切换保留实例挂点和位置。</p>
    <Button disabled={disabled || !ready || !definition.frames[index]} onClick={() => onApply(index)}>应用状态帧</Button>
  </div>;
}

interface GraphicPlaybackSyncDraft {
  scopeKey: string;
  targetKey: string;
  endDraft?: string;
  playbackDraft?: AnimationPlayback;
  firstDraft?: string;
  rangeStartDraft?: string;
  rangeEndDraft?: string;
  closingReference?: boolean;
}

function GraphicPlaybackSync({ project, definition, shot, layer, timeMs, projectInstanceId, fixedVersion, onCommit }: {
  project: Project;
  definition: FlaGraphicDefinition;
  shot: Shot;
  layer: Layer;
  timeMs: number;
  projectInstanceId: number | null;
  fixedVersion: number;
  onCommit: (
    description: string,
    change: (project: Project, timeMs: number) => Project,
    expectedTimeMs?: number,
  ) => boolean;
}): React.JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<GraphicPlaybackSyncDraft | null>(null);
  const [scopeNotice, setScopeNotice] = useState('');
  const context = expanded ? getGraphicPlaybackSyncContext(project, shot, layer, timeMs) : null;
  const targetKey = JSON.stringify([projectInstanceId, shot.id, layer.id, definition.id, fixedVersion]);
  const scopeKey = JSON.stringify([targetKey, timeMs, context?.startMs ?? null]);
  const activeDraft = draft?.scopeKey === scopeKey ? draft : null;

  useEffect(() => {
    if (!expanded) {
      setDraft(null);
      setScopeNotice('');
      return;
    }
    if (!draft || draft.scopeKey === scopeKey) return;
    const sameTarget = draft.targetKey === targetKey;
    setDraft(null);
    setScopeNotice(sameTarget ? '播放头已切换，已重置向后同步草稿。' : '');
  }, [draft, expanded, scopeKey, targetKey]);

  const patchDraft = (patch: Omit<GraphicPlaybackSyncDraft, 'scopeKey' | 'targetKey'>): void => {
    setScopeNotice('');
    setDraft((current) => ({
      ...(current?.scopeKey === scopeKey ? current : { scopeKey, targetKey }),
      ...patch,
    }));
  };

  return <details data-testid="graphic-playback-sync" onToggle={(event) => {
    const nextOpen = event.currentTarget.open;
    setExpanded(nextOpen);
    if (!nextOpen) {
      setDraft(null);
      setScopeNotice('');
    }
  }}>
    <summary>向后同步</summary>
    {scopeNotice ? <p role="status">{scopeNotice}</p> : null}
    {context && context.endMs > context.startMs ? renderSettings(context) : expanded
      ? <p role="status">播放头处没有可同步的片段。</p>
      : null}
  </details>;

  function renderSettings(context: NonNullable<ReturnType<typeof getGraphicPlaybackSyncContext>>): React.JSX.Element {
    const { range, firstFrame, playback } = context.settings;
    const firstAddress = definition.source.startFrameIndex + 1;
    const startText = activeDraft?.firstDraft ?? String(firstFrame + firstAddress);
    const rangeStartText = activeDraft?.rangeStartDraft ?? String(range.firstFrame + firstAddress);
    const rangeEndText = activeDraft?.rangeEndDraft ?? String(range.lastFrame + firstAddress);
    const endText = activeDraft?.endDraft ?? String(context.endMs / 1_000);
    const selection = activeDraft?.playbackDraft ?? playback;
    const closingReference = activeDraft?.closingReference ?? false;
    const mode = selection.mode === 'once' ? `once-${selection.endBehavior}` : selection.mode;
    const sourceStart = Number(rangeStartText) - firstAddress;
    const sourceEnd = Number(rangeEndText) - firstAddress - Number(closingReference);
    const sourceFirst = Number(startText) - firstAddress;
    const endTime = parseAnimationStartTime(endText, shot.durationMs);
    const valid = endTime.kind === 'valid' && endTime.startTimeMs > context.startMs &&
      [sourceStart, sourceEnd, sourceFirst].every(Number.isSafeInteger) &&
      sourceStart >= 0 && sourceStart <= sourceFirst && sourceFirst <= sourceEnd &&
      Number(rangeEndText) - firstAddress < context.totalFrames;
    const lastAddress = firstAddress + context.totalFrames - 1;
    return <div className="graphic-face-picker">
      <label className="animation-playback-field">结束时间（秒）
        <input type="number" step="0.001" min={context.startMs / 1_000} max={shot.durationMs / 1_000}
          value={endText} onChange={(event) => patchDraft({ endDraft: event.target.value })} />
      </label>
      {endTime.kind === 'valid' && endTime.startTimeMs > context.endMs ? <time>{formatTimecode(context.endMs)} 停止</time> : null}
      <label className="animation-playback-field">播放方式
        <select value={mode} onChange={(event) => {
          const value = event.target.value;
          patchDraft({
            playbackDraft: value === 'loop' || value === 'single-frame'
              ? { mode: value, endBehavior: 'hold' }
              : { mode: 'once', endBehavior: value === 'once-hide' ? 'hide' : 'hold' },
          });
        }}>
          <option value="single-frame">单帧</option>
          <option value="loop">循环</option>
          <option value="once-hold">单次 · 定格</option>
          <option value="once-hide">单次 · 隐藏</option>
        </select>
      </label>
      <label className="animation-playback-field">起始帧
        <input type="number" min={firstAddress} max={lastAddress} value={startText}
          onChange={(event) => patchDraft({ firstDraft: event.target.value })} />
      </label>
      <details>
        <summary>源帧范围</summary>
        <label className="animation-playback-field">首帧
          <input type="number" min={firstAddress} max={lastAddress} value={rangeStartText}
            onChange={(event) => patchDraft({ rangeStartDraft: event.target.value })} />
        </label>
        <label className="animation-playback-field">尾帧
          <input type="number" min={firstAddress} max={lastAddress} value={rangeEndText}
            onChange={(event) => patchDraft({ rangeEndDraft: event.target.value })} />
        </label>
        <label><input type="checkbox" checked={closingReference} onChange={(event) => patchDraft({ closingReference: event.target.checked })} />尾帧仅作闭合参考</label>
      </details>
      <div className="graphic-face-pagination">
        <Button disabled={!valid} onClick={() => {
          if (!valid || endTime.kind !== 'valid') return;
          const committed = onCommit('同步元件播放范围', (latest, time) => syncGraphicPlaybackForward(latest, shot.id, layer.id, definition.id,
            time, endTime.startTimeMs, { firstFrame: sourceFirst,
              range: { firstFrame: sourceStart, lastFrame: sourceEnd }, playback: selection }), timeMs);
          if (committed) {
            setDraft(null);
            setScopeNotice('');
          }
        }}>同步到结束时间</Button>
        {activeDraft ? <Button variant="secondary" type="button" onClick={() => {
          setDraft(null);
          setScopeNotice('');
        }}>取消</Button> : null}
      </div>
    </div>;
  }
}
