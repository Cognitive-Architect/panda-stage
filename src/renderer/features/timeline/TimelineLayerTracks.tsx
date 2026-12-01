import './timelineLayerTracks.css';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Eye, EyeOff, Film, Image, Lock, MoreHorizontal, SlidersHorizontal, Unlock, UserRound } from 'lucide-react';
import { layerCompositeKeyTimes, resolveTimelineFrameTime, type CharacterActionEvent, type Layer, type Shot } from '../../../domain';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { isLayerMotionTransformEditableAtTime } from '../properties/layerTransformTemporalGuard';
import { addLayerMotionKey } from './addLayerMotionKey';
import { CharacterActionLane } from './CharacterActionLane';
import { formatTimecode, timeToPx } from './timeGeometry';
import { timelineUiStore } from './timelineUiStore';

function layerKeyTimes(layer: Layer, shot: Shot): number[] {
  const timeKeys = new Set(layerCompositeKeyTimes(layer));
  for (const track of layer.animationClip?.tracks ?? []) for (const key of track.keys) timeKeys.add(key.timeMs);
  for (const key of layer.parentKeys ?? []) timeKeys.add(key.timeMs);
  for (const key of layer.depthKeys ?? []) timeKeys.add(key.timeMs);
  for (const event of shot.timelineEvents) {
    if ('layerId' in event && event.layerId === layer.id && event.type !== 'character-action') {
      timeKeys.add(event.startMs);
    }
  }
  return [...timeKeys].sort((a, b) => a - b);
}

function isUnambiguousRootKey(layer: Layer, shot: Shot, timeMs: number): boolean {
  if (!layerCompositeKeyTimes(layer).includes(timeMs)) return false;
  const otherTimes = new Set<number>();
  for (const track of layer.animationClip?.tracks ?? []) {
    // Clip v2 layer-target tracks are the root identity itself, not a second
    // source merely because the same key also occurs in the summary union.
    if (layer.animationClip?.version === 2 && track.target.kind === 'layer' && track.target.layerId === layer.id) continue;
    for (const key of track.keys) otherTimes.add(key.timeMs);
  }
  for (const key of layer.parentKeys ?? []) otherTimes.add(key.timeMs);
  for (const key of layer.depthKeys ?? []) otherTimes.add(key.timeMs);
  for (const event of shot.timelineEvents) {
    if ('layerId' in event && event.layerId === layer.id && event.type !== 'character-action') otherTimes.add(event.startMs);
  }
  return !otherTimes.has(timeMs);
}

export function TimelineLayerTracks({ shot, snapshot, selectedLayerId, currentTimeMs, pixelsPerMs, trackWidth,
  disabled, activeTracks, openInspector, openCurve }: {
  shot: Shot;
  snapshot: EditorProjectSnapshot;
  selectedLayerId: string | null;
  currentTimeMs: number;
  pixelsPerMs: number;
  trackWidth: number;
  disabled: boolean;
  activeTracks: ReactNode;
  openInspector?: () => void;
  openCurve?: () => void;
}): React.JSX.Element {
  const [expansion, setExpansion] = useState<Readonly<Record<string, boolean>>>({});
  const [menu, setMenu] = useState<string | null>(null);
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null);
  const [error, setError] = useState('');
  const selectedActionId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedCharacterActionId);
  const isCurrent = () => editorProjectStore.getSnapshot() === snapshot && shotStore.getCurrentShotId() === shot.id;
  const selectLayer = (layer: Layer) => {
    if (!isCurrent() || disabled) return;
    dialogueSelectionStore.clear();
    audioClipSelectionStore.clear();
    shotStore.selectCameraKey(null);
    shotStore.selectCameraOverride(null);
    if (shot.backgroundLayerId === layer.id) selectionStore.selectBackground();
    else selectionStore.select(layer.id);
  };
  const execute = (command: () => void) => {
    if (!isCurrent() || disabled) return;
    try { command(); setError(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '无法修改图层。'); }
  };

  return <div className="timeline-layer-tracks" data-testid="timeline-layer-tracks">
    {[...shot.layers].sort((a, b) => b.zIndex - a.zIndex).map(layer => {
      const selected = layer.id === selectedLayerId;
      const background = layer.id === shot.backgroundLayerId;
      const expandable = !background && layer.source.kind !== 'control';
      const open = expandable && (expansion[layer.id] ?? selected);
      const keys = layerKeyTimes(layer, shot);
      const frame = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
      const canAddKey = isLayerMotionTransformEditableAtTime(snapshot.project, shot.id, layer.id, frame);
      const actions = shot.timelineEvents.filter((event): event is CharacterActionEvent =>
        event.type === 'character-action' && event.layerId === layer.id);
      const Icon = layer.source.kind === 'character' ? UserRound : layer.source.kind === 'animation' ? Film
        : layer.source.kind === 'control' ? SlidersHorizontal : Image;
      const pick = () => {
        selectLayer(layer);
        selectionStore.selectCharacterAction(null);
      };
      const setOpen = (value: boolean) => setExpansion(current => ({ ...current, [layer.id]: value }));
      return <div className="timeline-layer-track" key={layer.id}>
        <div className="timeline-lane timeline-layer-main" data-testid="timeline-layer-track"
          data-layer-id={layer.id} data-selected={selected} data-source-kind={layer.source.kind} data-muted={!layer.visible}>
          <div className="timeline-lane-label" onContextMenu={event => { event.preventDefault(); if (!disabled) setMenu(layer.id); }}
            onPointerDown={event => event.stopPropagation()}>
            {expandable && <button type="button" className="timeline-layer-disclosure" aria-expanded={open}
              aria-label={(open ? '收起 ' : '展开 ') + layer.name} disabled={disabled} onClick={() => { pick(); setOpen(!open); }}>
              {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
            </button>}
            {rename?.id === layer.id ? <form onSubmit={event => {
              event.preventDefault();
              execute(() => { layerStore.rename(layer.id, rename.name); setRename(null); });
            }}><input aria-label="图层名称" value={rename.name} onFocus={event => event.currentTarget.select()}
              onChange={event => setRename({ id: layer.id, name: event.target.value })}
              onBlur={() => setRename(null)}
              onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setRename(null); } }} autoFocus /></form>
              : <button type="button" className="timeline-layer-name" aria-pressed={selected} title={layer.name} disabled={disabled} onClick={pick}>
                <Icon size={14} aria-hidden="true" /><span>{layer.name}</span>
              </button>}
            <Menu.Root open={menu === layer.id} onOpenChange={value => setMenu(value ? layer.id : null)}>
              <Menu.Trigger asChild><button type="button" className="timeline-layer-menu" aria-label={'图层操作 ' + layer.name} disabled={disabled}>
                <MoreHorizontal size={14} aria-hidden="true" />
              </button></Menu.Trigger>
              <Menu.Portal><Menu.Content className="workbench-menu" align="end" onCloseAutoFocus={event => {
                if (rename?.id === layer.id) event.preventDefault();
              }}>
                <Menu.Item disabled={background || layer.locked} onSelect={() => setRename({ id: layer.id, name: layer.name })}>重命名</Menu.Item>
                <Menu.Item disabled={background || layer.locked || layer.source.kind === 'control'}
                  onSelect={() => execute(() => layerStore.setVisible(layer.id, !layer.visible))}>
                  {layer.visible ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
                  {layer.visible ? '隐藏图层' : '显示图层'}
                </Menu.Item>
                <Menu.Item disabled={background} onSelect={() => execute(() => layerStore.setLocked(layer.id, !layer.locked))}>
                  {layer.locked ? <Unlock size={14} aria-hidden="true" /> : <Lock size={14} aria-hidden="true" />}
                  {layer.locked ? '解锁图层' : '锁定图层'}
                </Menu.Item>
                {canAddKey && <Menu.Item disabled={layerCompositeKeyTimes(layer).includes(frame)} onSelect={() => {
                  pick(); setOpen(true); execute(() => addLayerMotionKey(snapshot, shot, layer));
                }}>添加关键帧</Menu.Item>}
                {openCurve && keys.length > 1 && <Menu.Item onSelect={() => { pick(); setOpen(true); openCurve(); }}>属性曲线</Menu.Item>}
              </Menu.Content></Menu.Portal>
            </Menu.Root>
          </div>
          <div className="timeline-lane-content" style={{ width: trackWidth }}>
            {(!open || !selected) && keys.map(time => <button type="button" key={time} className="timeline-layer-key"
              data-current={currentTimeMs === time} style={{ left: timeToPx(time, pixelsPerMs) }} disabled={disabled}
              aria-label={layer.name + '关键帧 ' + formatTimecode(time)} title={formatTimecode(time)}
              onPointerDown={event => event.stopPropagation()}
              onClick={() => {
                if (!isCurrent() || disabled) return;
                pick();
                setOpen(true);
                if (isUnambiguousRootKey(layer, shot, time)) selectionStore.selectRootKeys([time]);
                else selectionStore.selectRootKeys([]);
                timelineUiStore.seek(time, shot.durationMs);
              }}><i /></button>)}
            {actions.length > 0 && <CharacterActionLane layer={layer} shot={shot} snapshot={snapshot} events={actions}
              selectedActionId={selectedActionId} pixelsPerMs={pixelsPerMs} disabled={disabled}
              selectLayer={() => { selectLayer(layer); setOpen(true); }} openInspector={openInspector} />}
          </div>
        </div>
        {open && selected && activeTracks}
      </div>;
    })}
    {error && <span role="alert" className="timeline-layer-error">{error}</span>}
  </div>;
}
