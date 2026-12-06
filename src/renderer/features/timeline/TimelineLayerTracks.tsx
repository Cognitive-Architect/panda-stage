import './timelineLayerTracks.css';
import { useState, useSyncExternalStore } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Film,
  Image,
  Lock,
  MoreHorizontal,
  SlidersHorizontal,
  Unlock,
  UserRound,
} from 'lucide-react';
import {
  layerCompositeKeyTimes,
  resolveTimelineFrameTime,
  type Layer,
  type Shot,
} from '../../../domain';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { isLayerMotionTransformEditableAtTime } from '../properties/layerTransformTemporalGuard';
import { addLayerMotionKey } from './addLayerMotionKey';
import { CharacterActionLane } from './CharacterActionLane';
import { CharacterMotionLane } from './CharacterMotionLane';
import { LayerMotionLane } from './LayerMotionLane';
import { LayerParentLane } from './LayerParentLane';
import { MouthPoseLane } from './MouthPoseLane';
import { PositionLane, recognizeSelectedPositionLane } from './PositionLane';
import { ShotCameraLane } from './ShotCameraLane';
import {
  formatTimelineReadout,
  timeToPx,
  type TimelineTimeDisplayMode,
} from './timeGeometry';
import { timelineUiStore } from './timelineUiStore';
import type { TimelineObjectTrackModel } from './timelineTrackModel';

function isUnambiguousRootKey(layer: Layer, shot: Shot, timeMs: number): boolean {
  if (!layerCompositeKeyTimes(layer).includes(timeMs)) return false;
  const otherTimes = new Set<number>();
  for (const track of layer.shotMotion?.tracks ?? []) {
    // Layer-target tracks are the root identity itself, not a second
    // source merely because the same key also occurs in the summary union.
    if (track.target.kind === 'layer' && track.target.layerId === layer.id) continue;
    for (const key of track.keys) otherTimes.add(key.timeMs);
  }
  for (const key of layer.parentKeys ?? []) otherTimes.add(key.timeMs);
  for (const key of layer.depthKeys ?? []) otherTimes.add(key.timeMs);
  for (const event of shot.timelineEvents) {
    if ('layerId' in event && event.layerId === layer.id && event.type !== 'character-action') {
      otherTimes.add(event.startMs);
    }
  }
  return !otherTimes.has(timeMs);
}

export interface TimelineLayerTracksProps {
  shot: Shot;
  snapshot: EditorProjectSnapshot;
  objects: readonly TimelineObjectTrackModel[];
  scopeKey: string;
  expandedTrackIds: readonly string[];
  currentTimeMs: number;
  timeDisplayMode: TimelineTimeDisplayMode;
  pixelsPerMs: number;
  trackWidth: number;
  disabled: boolean;
  productPreviewOpen?: boolean;
  playbackActive?: boolean;
  authoringSuspended?: boolean;
  motionToolbarHost?: HTMLDivElement | null;
  openInspector?: () => void;
  openCurve?: () => void;
}

export function TimelineLayerTracks({
  shot,
  snapshot,
  objects,
  scopeKey,
  expandedTrackIds,
  currentTimeMs,
  timeDisplayMode,
  pixelsPerMs,
  trackWidth,
  disabled,
  productPreviewOpen = false,
  playbackActive = false,
  authoringSuspended = false,
  motionToolbarHost = null,
  openInspector,
  openCurve,
}: TimelineLayerTracksProps): React.JSX.Element {
  const [menu, setMenu] = useState<string | null>(null);
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null);
  const [error, setError] = useState('');
  const selectedActionId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedCharacterActionId,
  );
  const selectedRootKeyTimes = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedRootKeyTimes,
  );
  const expandedSet = new Set(expandedTrackIds);
  const isCurrent = () =>
    editorProjectStore.getSnapshot() === snapshot &&
    shotStore.getCurrentShotId() === shot.id;

  const selectLayer = (layer: Layer) => {
    if (!isCurrent() || disabled) return;
    dialogueSelectionStore.clear();
    audioClipSelectionStore.clear();
    shotStore.selectCameraKey(null);
    shotStore.selectCameraOverride(null);
    timelineUiStore.setFocusedTrackLayerId(layer.id);
    if (shot.backgroundLayerId === layer.id) selectionStore.selectBackground();
    else selectionStore.select(layer.id);
  };

  const execute = (command: () => void) => {
    if (!isCurrent() || disabled) return;
    try {
      command();
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法修改图层。');
    }
  };

  return (
    <div className="timeline-layer-tracks" data-testid="timeline-layer-tracks">
      {objects.length === 0 ? (
        <div className="timeline-layer-filter-empty" data-testid="timeline-layer-filter-empty">
          当前筛选下没有匹配的轨道
        </div>
      ) : null}
      {objects.map((model) => {
        const {
          layer,
          isBackground: background,
          isSelected: selected,
          isBatchSelected,
          expandable,
          summaryKeyTimesMs: keys,
          actions,
          propertyGroups,
          opacityRow,
          hasParentKeys,
          hasDepthKeys,
        } = model;
        const open = expandable && expandedSet.has(layer.id);
        const frame = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
        const canAddKey = isLayerMotionTransformEditableAtTime(
          snapshot.project,
          shot.id,
          layer.id,
          frame,
        );
        const positionLane = open ? recognizeSelectedPositionLane(shot, layer.id) : null;
        const Icon =
          layer.source.kind === 'character'
            ? UserRound
            : layer.source.kind === 'animation'
              ? Film
              : layer.source.kind === 'control'
                ? SlidersHorizontal
                : Image;

        const pick = () => {
          selectLayer(layer);
          selectionStore.selectCharacterAction(null);
        };

        const toggleObjectExpanded = () => {
          if (!expandable || disabled) return;
          timelineUiStore.toggleTrackExpanded(scopeKey, layer.id);
        };

        return (
          <div className="timeline-layer-track" key={layer.id} data-layer-group={layer.id}>
            <div
              className="timeline-lane timeline-layer-main"
              data-testid="timeline-layer-track"
              data-layer-id={layer.id}
              data-selected={selected || isBatchSelected}
              data-expanded={open}
              data-source-kind={layer.source.kind}
              data-muted={!layer.visible}
            >
              <div
                className="timeline-lane-label"
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (!disabled) setMenu(layer.id);
                }}
                onPointerDown={(event) => event.stopPropagation()}
              >
                {expandable ? (
                  <button
                    type="button"
                    className="timeline-layer-disclosure"
                    data-testid={`timeline-expand-${layer.id}`}
                    aria-expanded={open}
                    aria-label={(open ? '收起 ' : '展开 ') + layer.name}
                    disabled={disabled}
                    onClick={toggleObjectExpanded}
                  >
                    {open ? (
                      <ChevronDown size={13} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={13} aria-hidden="true" />
                    )}
                  </button>
                ) : (
                  <span className="timeline-layer-disclosure-spacer" aria-hidden="true" />
                )}
                {rename?.id === layer.id ? (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      execute(() => {
                        layerStore.rename(layer.id, rename.name);
                        setRename(null);
                      });
                    }}
                  >
                    <input
                      aria-label="图层名称"
                      value={rename.name}
                      onFocus={(event) => event.currentTarget.select()}
                      onChange={(event) =>
                        setRename({ id: layer.id, name: event.target.value })
                      }
                      onBlur={() => setRename(null)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.stopPropagation();
                          setRename(null);
                        }
                      }}
                      autoFocus
                    />
                  </form>
                ) : (
                  <button
                    type="button"
                    className="timeline-layer-name"
                    aria-pressed={selected}
                    title={layer.name}
                    disabled={disabled}
                    onClick={pick}
                    onDoubleClick={() => {
                      if (!background && !layer.locked && !disabled) {
                        setRename({ id: layer.id, name: layer.name });
                      }
                    }}
                  >
                    <Icon size={14} aria-hidden="true" />
                    <span>{layer.name}</span>
                  </button>
                )}
                <div className="timeline-layer-quick-toggles">
                  {!background && layer.source.kind !== 'control' ? (
                    <button
                      type="button"
                      className="timeline-layer-toggle"
                      aria-label={layer.visible ? `隐藏 ${layer.name}` : `显示 ${layer.name}`}
                      title={layer.visible ? '隐藏图层' : '显示图层'}
                      aria-pressed={!layer.visible}
                      disabled={disabled || layer.locked}
                      onClick={() => execute(() => layerStore.setVisible(layer.id, !layer.visible))}
                    >
                      {layer.visible ? (
                        <Eye size={12} aria-hidden="true" />
                      ) : (
                        <EyeOff size={12} aria-hidden="true" />
                      )}
                    </button>
                  ) : null}
                  {!background ? (
                    <button
                      type="button"
                      className="timeline-layer-toggle"
                      aria-label={layer.locked ? `解锁 ${layer.name}` : `锁定 ${layer.name}`}
                      title={layer.locked ? '解锁图层' : '锁定图层'}
                      aria-pressed={layer.locked}
                      disabled={disabled}
                      onClick={() => execute(() => layerStore.setLocked(layer.id, !layer.locked))}
                    >
                      {layer.locked ? (
                        <Lock size={12} aria-hidden="true" />
                      ) : (
                        <Unlock size={12} aria-hidden="true" />
                      )}
                    </button>
                  ) : null}
                </div>
                <Menu.Root
                  open={menu === layer.id}
                  onOpenChange={(value) => setMenu(value ? layer.id : null)}
                >
                  <Menu.Trigger asChild>
                    <button
                      type="button"
                      className="timeline-layer-menu"
                      aria-label={'图层操作 ' + layer.name}
                      disabled={disabled}
                    >
                      <MoreHorizontal size={14} aria-hidden="true" />
                    </button>
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Content
                      className="workbench-menu"
                      align="end"
                      onCloseAutoFocus={(event) => {
                        if (rename?.id === layer.id) event.preventDefault();
                      }}
                    >
                      <Menu.Item
                        disabled={background || layer.locked}
                        onSelect={() => setRename({ id: layer.id, name: layer.name })}
                      >
                        重命名
                      </Menu.Item>
                      <Menu.Item
                        disabled={background || layer.locked || layer.source.kind === 'control'}
                        onSelect={() =>
                          execute(() => layerStore.setVisible(layer.id, !layer.visible))
                        }
                      >
                        {layer.visible ? (
                          <EyeOff size={14} aria-hidden="true" />
                        ) : (
                          <Eye size={14} aria-hidden="true" />
                        )}
                        {layer.visible ? '隐藏图层' : '显示图层'}
                      </Menu.Item>
                      <Menu.Item
                        disabled={background}
                        onSelect={() =>
                          execute(() => layerStore.setLocked(layer.id, !layer.locked))
                        }
                      >
                        {layer.locked ? (
                          <Unlock size={14} aria-hidden="true" />
                        ) : (
                          <Lock size={14} aria-hidden="true" />
                        )}
                        {layer.locked ? '解锁图层' : '锁定图层'}
                      </Menu.Item>
                      {canAddKey ? (
                        <Menu.Item
                          disabled={layerCompositeKeyTimes(layer).includes(frame)}
                          onSelect={() => {
                            pick();
                            timelineUiStore.setTrackExpanded(scopeKey, layer.id, true);
                            execute(() => addLayerMotionKey(snapshot, shot, layer));
                          }}
                        >
                          添加关键帧
                        </Menu.Item>
                      ) : null}
                      {openCurve && keys.length > 1 ? (
                        <Menu.Item
                          onSelect={() => {
                            pick();
                            timelineUiStore.setTrackExpanded(scopeKey, layer.id, true);
                            openCurve();
                          }}
                        >
                          属性曲线
                        </Menu.Item>
                      ) : null}
                    </Menu.Content>
                  </Menu.Portal>
                </Menu.Root>
              </div>
              <div
                className="timeline-lane-content"
                data-track-content="layer-summary"
                data-layer-id={layer.id}
                style={{ width: trackWidth }}
              >
                {keys.map((time) => {
                  const keySelected =
                    selected && selectedRootKeyTimes.includes(time);
                  return (
                    <button
                      type="button"
                      key={time}
                      className="timeline-layer-key"
                      data-testid="timeline-summary-key"
                      data-layer-id={layer.id}
                      data-time-ms={time}
                      data-selected={keySelected}
                      data-current={currentTimeMs === time}
                      style={{ left: timeToPx(time, pixelsPerMs) }}
                      disabled={disabled}
                      aria-label={
                        layer.name +
                        '关键帧 ' +
                        formatTimelineReadout(time, timeDisplayMode)
                      }
                      title={formatTimelineReadout(time, timeDisplayMode)}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (!isCurrent() || disabled) return;
                        timelineUiStore.setFocusedTrackLayerId(layer.id);
                        pick();
                        if (isUnambiguousRootKey(layer, shot, time)) {
                          selectionStore.selectRootKeys([time]);
                        } else {
                          selectionStore.selectRootKeys([]);
                        }
                      }}
                      onDoubleClick={(event) => {
                        event.stopPropagation();
                        if (!isCurrent() || disabled) return;
                        timelineUiStore.seek(time, shot.durationMs);
                      }}
                    >
                      <i />
                    </button>
                  );
                })}
                {actions.length > 0 ? (
                  <CharacterActionLane
                    layer={layer}
                    shot={shot}
                    snapshot={snapshot}
                    events={actions}
                    selectedActionId={selected ? selectedActionId : null}
                    pixelsPerMs={pixelsPerMs}
                    disabled={disabled}
                    selectLayer={() => {
                      selectLayer(layer);
                    }}
                    openInspector={openInspector}
                  />
                ) : null}
              </div>
            </div>

            {open ? (
              <div
                className="timeline-layer-children"
                data-testid={`timeline-layer-children-${layer.id}`}
              >
                {propertyGroups.map((group) => {
                  const groupOpen = expandedSet.has(group.groupId);
                  return (
                    <div
                      key={group.groupId}
                      className="timeline-property-group"
                      data-testid="timeline-property-group"
                      data-group-id={group.groupId}
                    >
                      <div className="timeline-lane timeline-detail-lane timeline-property-group-row">
                        <div
                          className="timeline-lane-label timeline-sub-label"
                          onPointerDown={(event) => event.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="timeline-layer-disclosure"
                            data-testid={`timeline-expand-${group.groupId}`}
                            aria-expanded={groupOpen}
                            aria-label={(groupOpen ? '收起 ' : '展开 ') + group.label}
                            disabled={disabled}
                            onClick={() =>
                              timelineUiStore.toggleTrackExpanded(scopeKey, group.groupId)
                            }
                          >
                            {groupOpen ? (
                              <ChevronDown size={12} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={12} aria-hidden="true" />
                            )}
                          </button>
                          <span className="timeline-sub-label-text" title={group.label}>
                            {group.label}
                          </span>
                        </div>
                        <div
                          className="timeline-lane-content"
                          data-track-content="property-group"
                          data-group-id={group.groupId}
                          style={{ width: trackWidth }}
                        >
                          {group.summaryTimesMs.map((time) => (
                            <button
                              type="button"
                              key={time}
                              className="timeline-layer-key timeline-group-summary-key"
                              data-time-ms={time}
                              data-current={currentTimeMs === time}
                              style={{ left: timeToPx(time, pixelsPerMs) }}
                              disabled={disabled}
                              aria-label={`${layer.name} ${group.label} ${formatTimelineReadout(time, timeDisplayMode)}`}
                              title={formatTimelineReadout(time, timeDisplayMode)}
                              onPointerDown={(event) => event.stopPropagation()}
                              onClick={(event) => {
                                event.stopPropagation();
                                if (!isCurrent() || disabled) return;
                                timelineUiStore.setFocusedTrackLayerId(layer.id);
                                pick();
                                if (isUnambiguousRootKey(layer, shot, time)) {
                                  selectionStore.selectRootKeys([time]);
                                }
                              }}
                              onDoubleClick={(event) => {
                                event.stopPropagation();
                                if (!isCurrent() || disabled) return;
                                timelineUiStore.seek(time, shot.durationMs);
                              }}
                            >
                              <i />
                            </button>
                          ))}
                        </div>
                      </div>

                      {groupOpen
                        ? group.propertyRows.map((row) => (
                            <div
                              key={row.rowId}
                              className="timeline-lane timeline-detail-lane timeline-property-row"
                              data-testid="timeline-property-row"
                              data-row-id={row.rowId}
                              data-layer-id={layer.id}
                              data-property={row.property}
                            >
                              <div
                                className="timeline-lane-label timeline-leaf-label"
                                onPointerDown={(event) => event.stopPropagation()}
                              >
                                <span className="timeline-leaf-label-text" title={row.label}>
                                  {row.label}
                                </span>
                                <span className="timeline-leaf-unit">{row.unit}</span>
                              </div>
                              <div
                                className="timeline-lane-content"
                                data-track-content="property-row"
                                data-row-id={row.rowId}
                                style={{ width: trackWidth }}
                              >
                                {row.keys.map((keyEntry) => (
                                  <button
                                    type="button"
                                    key={keyEntry.timeMs}
                                    className="timeline-layer-key timeline-property-key"
                                    data-testid="timeline-property-key"
                                    data-layer-id={layer.id}
                                    data-property={row.property}
                                    data-time-ms={keyEntry.timeMs}
                                    data-interpolation={keyEntry.interpolationToNext}
                                    data-current={currentTimeMs === keyEntry.timeMs}
                                    style={{ left: timeToPx(keyEntry.timeMs, pixelsPerMs) }}
                                    disabled={disabled}
                                    aria-label={`${layer.name} ${row.label} ${formatTimelineReadout(keyEntry.timeMs, timeDisplayMode)}`}
                                    title={`${row.label} · ${formatTimelineReadout(keyEntry.timeMs, timeDisplayMode)} · ${Number(keyEntry.value.toFixed(2))}${row.unit}`}
                                    onPointerDown={(event) => event.stopPropagation()}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      if (!isCurrent() || disabled) return;
                                      timelineUiStore.setFocusedTrackLayerId(layer.id);
                                      pick();
                                    }}
                                    onDoubleClick={(event) => {
                                      event.stopPropagation();
                                      if (!isCurrent() || disabled) return;
                                      timelineUiStore.seek(keyEntry.timeMs, shot.durationMs);
                                    }}
                                  >
                                    <i />
                                  </button>
                                ))}
                              </div>
                            </div>
                          ))
                        : null}
                    </div>
                  );
                })}

                {opacityRow ? (
                  <div
                    className="timeline-lane timeline-detail-lane timeline-property-row"
                    data-testid="timeline-opacity-row"
                    data-layer-id={layer.id}
                  >
                    <div
                      className="timeline-lane-label timeline-sub-label"
                      onPointerDown={(event) => event.stopPropagation()}
                    >
                      <span className="timeline-sub-label-text">{opacityRow.label}</span>
                    </div>
                    <div
                      className="timeline-lane-content"
                      data-track-content="opacity-row"
                      style={{ width: trackWidth }}
                    >
                      {opacityRow.events.map((eventItem) => (
                        <div
                          key={eventItem.id}
                          className="timeline-opacity-span"
                          style={{
                            left: timeToPx(eventItem.startMs, pixelsPerMs),
                            width: Math.max(
                              8,
                              timeToPx(eventItem.endMs - eventItem.startMs, pixelsPerMs),
                            ),
                          }}
                          title={`透明度 ${Math.round(eventItem.from * 100)}% → ${Math.round(eventItem.to * 100)}%`}
                        />
                      ))}
                    </div>
                  </div>
                ) : null}

                {hasDepthKeys ? (
                  <ShotCameraLane
                    key={`${shot.id}:${layer.id}:depth`}
                    shot={shot}
                    snapshot={snapshot}
                    depthLayer={layer}
                    currentTimeMs={currentTimeMs}
                    pixelsPerMs={pixelsPerMs}
                    trackWidth={trackWidth}
                    disabled={Boolean(productPreviewOpen)}
                  />
                ) : null}

                {hasParentKeys ? (
                  <LayerParentLane
                    key={`${shot.id}:${layer.id}:parent`}
                    shot={shot}
                    snapshot={snapshot}
                    layer={layer}
                    currentTimeMs={currentTimeMs}
                    pixelsPerMs={pixelsPerMs}
                    trackWidth={trackWidth}
                    disabled={Boolean(productPreviewOpen)}
                  />
                ) : null}

                {positionLane ? (
                  <PositionLane
                    productPreviewOpen={productPreviewOpen}
                    key={`${shot.id}:${layer.id}:position`}
                    currentTimeMs={currentTimeMs}
                    layer={positionLane.layer}
                    pixelsPerMs={pixelsPerMs}
                    shot={shot}
                    trackWidth={trackWidth}
                    snapshot={snapshot}
                  />
                ) : null}

                {layer.source.kind === 'character' ? (
                  <>
                    <CharacterMotionLane
                      key={`${shot.id}:${layer.id}:char-motion`}
                      project={snapshot.project}
                      shot={shot}
                      layerId={layer.id}
                      pixelsPerMs={pixelsPerMs}
                      currentTimeMs={currentTimeMs}
                      trackWidth={trackWidth}
                      toolbarHost={selected ? motionToolbarHost : null}
                      productPreviewOpen={productPreviewOpen}
                      playbackActive={playbackActive}
                      authoringSuspended={authoringSuspended}
                    />
                    <MouthPoseLane
                      key={`${snapshot.project.id}/${shot.id}/${layer.id}`}
                      project={snapshot.project}
                      shot={shot}
                      layerId={layer.id}
                      pixelsPerMs={pixelsPerMs}
                      currentTimeMs={currentTimeMs}
                      trackWidth={trackWidth}
                      disabled={Boolean(productPreviewOpen)}
                    />
                  </>
                ) : (
                  <LayerMotionLane
                    key={`${shot.id}:${layer.id}:layer-motion`}
                    snapshot={snapshot}
                    shot={shot}
                    layerId={layer.id}
                    pixelsPerMs={pixelsPerMs}
                    currentTimeMs={currentTimeMs}
                    trackWidth={trackWidth}
                    toolbarHost={selected ? motionToolbarHost : null}
                    productPreviewOpen={productPreviewOpen}
                    playbackActive={playbackActive}
                    authoringSuspended={authoringSuspended}
                  />
                )}
              </div>
            ) : null}
          </div>
        );
      })}
      {error ? (
        <span role="alert" className="timeline-layer-error">
          {error}
        </span>
      ) : null}
    </div>
  );
}
