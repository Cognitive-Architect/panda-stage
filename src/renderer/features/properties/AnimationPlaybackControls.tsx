import { useEffect, useRef, useState, useSyncExternalStore, type FocusEvent } from 'react';
import { Copy, Unlink } from 'lucide-react';
import {
  animationTimeLinkKey,
  formatAnimationTimeLinkWindow,
  listAvailableCharacterActionLinks,
  resolveLayerAnimationTimeLink,
  setLayerAnimationTimeLink,
} from '../../../domain/animation-time-link';
import { stepSignedFrameOffsetMs } from '../../../domain/timeline/frame-grid';
import type { LayerAnimationTimeLink } from '../../../domain/models';
import { resolveFlaGraphicPreviewTimeline } from '../../../domain/selectors/animationSourceTimeline';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button, DecorativeIcon, SegmentedTabs } from '../../ui';
import { AnimationSourceLoopControls } from './AnimationSourceLoopControls';

export interface AnimationStartEditContext {
  projectInstanceId: number | null;
  projectId: string;
  projectRoot: string;
  shotId: string;
  layerId: string;
  revision: number;
  startTimeMs: number;
  shotDurationMs: number;
  locked: boolean;
}

export function sameAnimationStartEditContext(
  original: AnimationStartEditContext | null,
  current: AnimationStartEditContext | null,
): boolean {
  return Boolean(
    original &&
      current &&
      original.projectInstanceId === current.projectInstanceId &&
      original.projectId === current.projectId &&
      original.projectRoot === current.projectRoot &&
      original.shotId === current.shotId &&
      original.layerId === current.layerId &&
      original.revision === current.revision &&
      original.startTimeMs === current.startTimeMs &&
      original.shotDurationMs === current.shotDurationMs &&
      original.locked === current.locked,
  );
}

export type ParsedAnimationStartTime =
  | { kind: 'valid'; startTimeMs: number }
  | { kind: 'invalid'; message: string };

export function parseAnimationStartTime(
  value: string,
  shotDurationMs: number,
): ParsedAnimationStartTime {
  if (!value.trim()) {
    return { kind: 'invalid', message: '请输入动画开始时间。' };
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return {
      kind: 'invalid',
      message: '开始时间必须是 0 或更大的有效数字。',
    };
  }
  const rawStartTimeMs = seconds * 1_000;
  if (rawStartTimeMs > shotDurationMs) {
    return {
      kind: 'invalid',
      message: `开始时间不能超过当前镜头时长（${formatStartSeconds(shotDurationMs)} 秒）。`,
    };
  }
  const startTimeMs = Math.round(rawStartTimeMs);
  if (startTimeMs > shotDurationMs) {
    return {
      kind: 'invalid',
      message: `开始时间不能超过当前镜头时长（${formatStartSeconds(shotDurationMs)} 秒）。`,
    };
  }
  return { kind: 'valid', startTimeMs };
}

function formatStartSeconds(startTimeMs: number): string {
  return String(Number((startTimeMs / 1_000).toFixed(3)));
}

function currentAnimationStartEditContext(): AnimationStartEditContext | null {
  const snapshot = editorProjectStore.getSnapshot();
  const shotId = shotStore.getCurrentShotId();
  const layerId = selectionStore.getSelectedLayerId();
  const shot = snapshot?.project.shots.find(
    (candidate) => candidate.id === shotId,
  );
  const layer = shot?.layers.find((candidate) => candidate.id === layerId);
  if (
    !snapshot ||
    !shot ||
    !layer ||
    layer.source.kind !== 'animation' ||
    !layer.animationPlayback
  ) {
    return null;
  }
  return {
    projectInstanceId: editorProjectStore.getProjectInstanceId(),
    projectId: snapshot.project.id,
    projectRoot: snapshot.projectRoot,
    shotId: shot.id,
    layerId: layer.id,
    revision: snapshot.revision,
    startTimeMs: layer.startTimeMs ?? 0,
    shotDurationMs: shot.durationMs,
    locked: layer.locked,
  };
}

export function AnimationPlaybackControls({ suspended = false }: { suspended?: boolean } = {}): React.JSX.Element | null {
  const controlsRef = useRef<HTMLElement>(null);
  const copyRef = useRef<HTMLButtonElement>(null);
  const startInputRef = useRef<HTMLInputElement>(null);
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getSnapshot,
  );
  const shotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  const selectedLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
  );
  const shot =
    snapshot?.project.shots.find((candidate) => candidate.id === shotId) ??
    null;
  const layer =
    shot?.layers.find((candidate) => candidate.id === selectedLayerId) ?? null;

  const startTimeMs = layer?.source.kind === 'animation'
    ? layer.startTimeMs ?? 0
    : 0;
  const linkOffsetMs = layer?.source.kind === 'animation'
    ? layer.animationTimeLink?.offsetMs ?? 0
    : 0;
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const [startDraft, setStartDraft] = useState(() =>
    formatStartSeconds(startTimeMs),
  );
  const [offsetDraft, setOffsetDraft] = useState(() => String(linkOffsetMs));
  const [status, setStatus] = useState('');
  const [loopStatus, setLoopStatus] = useState<{ layerId: string; message: string }>();
  const activeStartEditRef = useRef<{
    id: number;
    context: AnimationStartEditContext;
  } | null>(null);
  const nextStartEditIdRef = useRef(0);
  const cancelOnBlurIdRef = useRef<number | null>(null);

  useEffect(() => {
    const activeEdit = activeStartEditRef.current;
    const currentContext = currentAnimationStartEditContext();
    const discardedStaleDraft =
      activeEdit !== null &&
      !sameAnimationStartEditContext(activeEdit.context, currentContext);
    activeStartEditRef.current = null;
    cancelOnBlurIdRef.current = null;
    setStartDraft(formatStartSeconds(startTimeMs));
    setOffsetDraft(String(linkOffsetMs));
    setStatus(
      discardedStaleDraft && currentContext
        ? currentContext.locked
          ? '动画图层已锁定，开始时间草稿已取消。'
          : '工程状态已变化，开始时间草稿已取消，请重新编辑。'
        : '',
    );
  }, [
    layer?.id,
    layer?.locked,
    linkOffsetMs,
    projectInstanceId,
    snapshot?.project.id,
    snapshot?.projectRoot,
    snapshot?.revision,
    shot?.durationMs,
    shot?.id,
    startTimeMs,
  ]);

  if (
    !snapshot ||
    !shot ||
    !layer ||
    layer.source.kind !== 'animation' ||
    !layer.animationPlayback
  ) {
    return null;
  }

  const assertCurrentSelection = (): void => {
    const currentSnapshot = editorProjectStore.getSnapshot();
    if (
      suspended || !controlsRef.current?.isConnected ||
      controlsRef.current.closest('[inert], [hidden], details:not([open])') ||
      currentSnapshot?.project.id !== snapshot.project.id ||
      currentSnapshot.projectRoot !== snapshot.projectRoot ||
      editorProjectStore.getProjectInstanceId() !== projectInstanceId ||
      shotStore.getCurrentShotId() !== shot.id ||
      selectionStore.getSelectedLayerId() !== layer.id
    ) {
      throw new Error('工程或图层已切换，请重新选择动画图层后再修改。');
    }
  };

  const updatePlayback = (input: {
    startTimeMs?: number;
    mode?: 'once' | 'loop' | 'source';
    endBehavior?: 'hold' | 'hide';
  }): boolean => {
    try {
      assertCurrentSelection();
      layerStore.updateAnimationPlayback(layer.id, input);
      setStatus('');
      return true;
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '动画播放设置未能更新。');
      return false;
    }
  };

  const discardStartDraft = (): void => {
    activeStartEditRef.current = null;
    cancelOnBlurIdRef.current = null;
    setStartDraft(formatStartSeconds(startTimeMs));
  };

  const duplicateAnimation = (): void => {
    discardStartDraft();
    try {
      assertCurrentSelection();
      layerStore.duplicateAnimationLayer(layer.id);
      setStatus('');
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : '动画图层复制失败。',
      );
    }
  };

  const updateTimeLink = (nextLink: LayerAnimationTimeLink | undefined): void => {
    try {
      assertCurrentSelection();
      const nextProject = setLayerAnimationTimeLink(
        snapshot.project,
        shot.id,
        layer.id,
        nextLink,
      );
      editorProjectStore.updateProject(
        nextProject,
        nextLink ? '设置动画动作联动' : '解除动画动作联动',
      );
      setStatus('');
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : '动画动作联动未能更新。',
      );
    }
  };

  const commitStartTime = (): void => {
    const activeEdit = activeStartEditRef.current;
    if (!activeEdit) return;
    if (cancelOnBlurIdRef.current === activeEdit.id) {
      activeStartEditRef.current = null;
      cancelOnBlurIdRef.current = null;
      return;
    }
    activeStartEditRef.current = null;
    cancelOnBlurIdRef.current = null;

    const currentContext = currentAnimationStartEditContext();
    const savedStartTimeMs = currentContext?.startTimeMs ?? startTimeMs;
    if (currentContext?.locked) {
      setStartDraft(formatStartSeconds(savedStartTimeMs));
      setStatus('动画图层已锁定，开始时间草稿已取消。');
      return;
    }
    if (!sameAnimationStartEditContext(activeEdit.context, currentContext)) {
      setStartDraft(formatStartSeconds(savedStartTimeMs));
      setStatus(currentContext ? '工程状态已变化，开始时间草稿已取消，请重新编辑。' : '');
      return;
    }

    const parsed = parseAnimationStartTime(startDraft, activeEdit.context.shotDurationMs);
    if (parsed.kind === 'invalid') {
      setStartDraft(formatStartSeconds(savedStartTimeMs));
      setStatus(parsed.message);
      return;
    }
    if (parsed.startTimeMs === activeEdit.context.startTimeMs) {
      setStartDraft(formatStartSeconds(savedStartTimeMs));
      setStatus('');
      return;
    }

    if (!updatePlayback({ startTimeMs: parsed.startTimeMs })) {
      const latestContext = currentAnimationStartEditContext();
      setStartDraft(
        formatStartSeconds(latestContext?.startTimeMs ?? savedStartTimeMs),
      );
    }
  };

  const finishStartRowFocus = (event: FocusEvent<HTMLInputElement | HTMLButtonElement>): void => {
    if (!activeStartEditRef.current) return;
    const destination = event.relatedTarget;
    // Tabbing across the row is not a Copy activation or an independent time commit.
    if (destination && (destination === startInputRef.current || destination === copyRef.current)) return;
    const section = event.currentTarget.closest('details');
    if (suspended || event.currentTarget.closest('[inert], [hidden], details:not([open])') ||
        (section && destination instanceof Element && destination.closest('summary')?.parentElement === section)) {
      discardStartDraft();
    } else {
      commitStartTime();
    }
  };

  const beginStartEdit = (): void => {
    const context = currentAnimationStartEditContext();
    if (sameAnimationStartEditContext(activeStartEditRef.current?.context ?? null, context)) return;
    activeStartEditRef.current = context
      ? { id: ++nextStartEditIdRef.current, context }
      : null;
    cancelOnBlurIdRef.current = null;
  };

  const changeStartDraft = (value: string): void => {
    const context = currentAnimationStartEditContext();
    const activeEdit = activeStartEditRef.current;
    if (activeEdit && !sameAnimationStartEditContext(activeEdit.context, context)) {
      activeStartEditRef.current = null;
      cancelOnBlurIdRef.current = null;
      setStartDraft(formatStartSeconds(context?.startTimeMs ?? startTimeMs));
      setStatus(context ? '工程状态已变化，开始时间草稿已取消，请重新编辑。' : '');
      return;
    }
    if (!activeEdit) {
      if (!context || context.locked) return;
      activeStartEditRef.current = {
        id: ++nextStartEditIdRef.current,
        context,
      };
    }
    setStartDraft(value);
    setStatus('');
  };

  const cancelStartEdit = (input: HTMLInputElement): void => {
    const currentContext = currentAnimationStartEditContext();
    const activeEdit = activeStartEditRef.current;
    cancelOnBlurIdRef.current = activeEdit?.id ?? null;
    setStartDraft(
      formatStartSeconds(currentContext?.startTimeMs ?? startTimeMs),
    );
    setStatus('');
    input.blur();
  };

  const locked = layer.locked || suspended;
  const resolvedTimeLink = resolveLayerAnimationTimeLink(shot, layer);
  const availableTimeLinks = listAvailableCharacterActionLinks(snapshot.project, shot);
  const currentTimeLinkKey = layer.animationTimeLink
    ? animationTimeLinkKey(layer.animationTimeLink)
    : '';
  const timeLinkActive = resolvedTimeLink.status === 'active';
  const animationId = layer.source.animationId;
  const definition = snapshot.project.animations.find(({ id }) => id === animationId);
  const sourcePlays = definition?.source.targetKind === 'video-frames' && 'playCount' in definition.source
    ? definition.source.playCount : undefined;
  const frameCount = definition ? resolveFlaGraphicPreviewTimeline(definition, true).totalFrames : 0;
  return (
    <section
      ref={controlsRef}
      aria-label="动画播放设置"
      className="animation-playback-controls"
      data-testid="animation-playback-controls"
    >
      <div className="animation-playback-fields">
        {availableTimeLinks.length > 0 || layer.animationTimeLink ? <div
          className="animation-playback-field"
          data-testid="animation-time-link-field"
        >
          <span>播放时机</span>
          <div className="animation-playback-link-control">
            <select
              aria-label="播放时机"
              className="animation-playback-link-select"
              data-testid="animation-time-link-select"
              disabled={locked}
              onChange={(event) => {
                const selectedKey = event.currentTarget.value;
                if (!selectedKey) {
                  if (layer.animationTimeLink) updateTimeLink(undefined);
                  return;
                }
                const chosen = availableTimeLinks.find(
                  (candidate) => candidate.key === selectedKey,
                );
                if (chosen) {
                  const preservedOffset = layer.animationTimeLink?.offsetMs;
                  updateTimeLink(
                    preservedOffset
                      ? { ...chosen.link, offsetMs: preservedOffset }
                      : chosen.link,
                  );
                }
              }}
              value={currentTimeLinkKey}
            >
              <option value="">独立播放</option>
              {resolvedTimeLink.status === 'broken' ? (
                <option disabled value={currentTimeLinkKey}>
                  关联动作已失效
                </option>
              ) : null}
              {availableTimeLinks.map((option) => (
                <option key={option.key} value={option.key}>
                  {`${option.sourceLayerName} · ${option.actionName}（${formatAnimationTimeLinkWindow(option.startMs, option.endMs)}）`}
                </option>
              ))}
            </select>
            {layer.animationTimeLink ? (
              <Button
                aria-label="解除动作联动"
                className="animation-playback-unlink"
                data-testid="animation-time-link-clear"
                disabled={locked}
                onClick={() => updateTimeLink(undefined)}
                variant="secondary"
              >
                <span className="ui-icon-label">
                  <DecorativeIcon icon={Unlink} size={14} />
                  <span>解除</span>
                </span>
              </Button>
            ) : null}
          </div>
        </div> : null}
        {resolvedTimeLink.status === 'active' ? (
          <>
            <div
              className="animation-playback-field"
              data-testid="animation-time-link-offset-field"
            >
              <span>时间偏移</span>
              <div className="animation-playback-offset-control">
                <Button
                  aria-label="提前一帧"
                  className="animation-playback-offset-step"
                  data-testid="animation-time-link-offset-dec"
                  disabled={locked}
                  onClick={() => {
                    const nextOffset = stepSignedFrameOffsetMs(linkOffsetMs, -1);
                    updateTimeLink({
                      ...resolvedTimeLink.link,
                      offsetMs: nextOffset,
                    });
                  }}
                  variant="secondary"
                >
                  -1帧
                </Button>
                <span className="animation-playback-offset-input-wrap">
                  <input
                    aria-label="动作联动时间偏移（毫秒）"
                    data-testid="animation-time-link-offset"
                    disabled={locked}
                    onBlur={() => {
                      const trimmed = offsetDraft.trim();
                      if (!trimmed) {
                        setOffsetDraft(String(linkOffsetMs));
                        return;
                      }
                      const parsed = Number(trimmed);
                      if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
                        setOffsetDraft(String(linkOffsetMs));
                        setStatus('时间偏移必须是整数毫秒（支持正负值）。');
                        return;
                      }
                      if (parsed !== linkOffsetMs) {
                        updateTimeLink({
                          ...resolvedTimeLink.link,
                          offsetMs: parsed,
                        });
                      } else {
                        setStatus('');
                      }
                    }}
                    onChange={(event) => {
                      setOffsetDraft(event.currentTarget.value);
                      setStatus('');
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        event.currentTarget.blur();
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        setOffsetDraft(String(linkOffsetMs));
                        setStatus('');
                        event.currentTarget.blur();
                      }
                    }}
                    step="1"
                    type="number"
                    value={offsetDraft}
                  />
                  <span aria-hidden="true" className="animation-playback-time-unit">
                    ms
                  </span>
                </span>
                <Button
                  aria-label="延后一帧"
                  className="animation-playback-offset-step"
                  data-testid="animation-time-link-offset-inc"
                  disabled={locked}
                  onClick={() => {
                    const nextOffset = stepSignedFrameOffsetMs(linkOffsetMs, 1);
                    updateTimeLink({
                      ...resolvedTimeLink.link,
                      offsetMs: nextOffset,
                    });
                  }}
                  variant="secondary"
                >
                  +1帧
                </Button>
              </div>
            </div>
            <div
              className="animation-playback-link-window"
              data-testid="animation-time-link-window"
            >
              {resolvedTimeLink.outOfShotBounds
                ? `联动区间 ${formatAnimationTimeLinkWindow(resolvedTimeLink.startMs, resolvedTimeLink.endMs)}（超出当前镜头，不显示）`
                : resolvedTimeLink.startMs < 0 || resolvedTimeLink.endMs > shot.durationMs
                  ? `联动区间 ${formatAnimationTimeLinkWindow(resolvedTimeLink.startMs, resolvedTimeLink.endMs)}（可见 ${formatAnimationTimeLinkWindow(resolvedTimeLink.visibleStartMs, resolvedTimeLink.visibleEndMs)}）`
                  : `联动区间 ${formatAnimationTimeLinkWindow(resolvedTimeLink.startMs, resolvedTimeLink.endMs)}`}
            </div>
          </>
        ) : null}
        {resolvedTimeLink.status === 'broken' ? (
          <output
            className="animation-playback-link-broken"
            data-testid="animation-time-link-broken"
            role="alert"
          >
            关联动作已失效，已回退独立播放；请重选动作或解除。
          </output>
        ) : null}
        <div className="animation-playback-start-row">
          <label className="animation-playback-time-field">
            <span>开始时间</span>
            <span className="animation-playback-time-control">
              <input
                aria-label="动画开始时间（秒）"
                data-testid="animation-start-seconds"
                disabled={locked || timeLinkActive}
                max={shot.durationMs / 1_000}
                min={0}
                ref={startInputRef}
                onBlur={finishStartRowFocus}
                onChange={(event) => changeStartDraft(event.target.value)}
                onFocus={beginStartEdit}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    event.currentTarget.blur();
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelStartEdit(event.currentTarget);
                  }
                }}
                step="0.001"
                type="number"
                value={startDraft}
              />
              <span aria-hidden="true" className="animation-playback-time-unit">
                秒
              </span>
            </span>
          </label>
          <Button
            ref={copyRef}
            aria-label="复制动画图层"
            className="animation-playback-duplicate"
            data-testid="duplicate-animation-layer"
            disabled={locked}
            onBlur={finishStartRowFocus}
            onClick={duplicateAnimation}
            variant="secondary"
          >
            <span className="ui-icon-label">
              <DecorativeIcon icon={Copy} size={16} />
              <span>复制动画</span>
            </span>
          </Button>
        </div>
        <div
          className="animation-playback-field"
          data-testid="animation-playback-mode"
        >
          <span>播放方式</span>
          <SegmentedTabs
            aria-label="动画播放方式"
            className="animation-playback-segmented"
            options={[
              { value: 'once', label: '单次', disabled: locked },
              ...(sourcePlays && sourcePlays > 1
                ? [{ value: 'source', label: sourcePlays + ' 次', title: '按原图播放', disabled: locked }] : []),
              { value: 'loop', label: '循环', disabled: locked },
            ]}
            onChange={(value) =>
              updatePlayback({ mode: value as 'once' | 'loop' | 'source' })
            }
            value={layer.animationPlayback.playCount ? 'source' : layer.animationPlayback.mode}
          />
        </div>
        {layer.animationPlayback.mode === 'once' || layer.animationPlayback.playCount ? (
          <div
            className="animation-playback-field"
            data-testid="animation-end-behavior"
          >
            <span>播放结束</span>
            <SegmentedTabs
              aria-label="动画播放结束"
              className="animation-playback-segmented"
              options={[
                {
                  value: 'hold',
                  label: '定格',
                  ariaLabel: '播放结束时定格在最后一帧',
                  title: '播放结束时定格在最后一帧',
                  disabled: locked,
                },
                {
                  value: 'hide',
                  label: '隐藏',
                  ariaLabel: '播放结束时隐藏',
                  title: '播放结束时隐藏',
                  disabled: locked,
                },
              ]}
              onChange={(value) =>
                updatePlayback({ endBehavior: value as 'hold' | 'hide' })
              }
              value={layer.animationPlayback.endBehavior}
            />
          </div>
        ) : null}
      </div>
      {frameCount > 1 ? <AnimationSourceLoopControls key={JSON.stringify([projectInstanceId, shot.id, layer.id])}
        layer={layer} orderedLayers={[...shot.layers].sort((left, right) => left.zIndex - right.zIndex)
          .filter((entry) => entry.zIndex >= layer.zIndex)} frameCount={frameCount} onApply={(range) => {
            try {
              assertCurrentSelection();
              const stoppedAt = layerStore.applySourceLoop(layer.id, range);
              setLoopStatus(stoppedAt ? { layerId: layer.id, message: `循环同步在「${stoppedAt}」处停止。` } : undefined);
            } catch (cause) {
              setLoopStatus({ layerId: layer.id, message: cause instanceof Error ? cause.message : '无法设置循环范围。' });
            }
          }} /> : null}
      {loopStatus?.layerId === layer.id ? <output role="alert">{loopStatus.message}</output> : null}
      {status ? <output role="alert">{status}</output> : null}
    </section>
  );
}
