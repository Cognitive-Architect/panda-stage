import { useState } from 'react';
import type { Project, Shot } from '../../../domain';
import type { DialogueAnchor } from '../../../domain/models/dialogueAnchor';
import { editDialogueAnchor, removeDialogueAnchor } from '../../../domain/services/DialogueAnchorService';
import { isBatchShiftableEvent } from '../../../domain/services/TimelineEventBatchService';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';

const labels: Record<string, string> = {
  move: '移动', scale: '缩放', opacity: '透明度', shake: '抖动', 'character-action': '角色动作',
  'graphic-playback': '元件播放', expression: '表情', flip: '翻转', visibility: '显隐',
};

export function DialogueAnchors({ project, shot, dialogueId }: { project: Project; shot: Shot; dialogueId: string }) {
  const [target, setTarget] = useState('');
  const [edge, setEdge] = useState<DialogueAnchor['edge']>('start');
  const [offset, setOffset] = useState('');
  const [error, setError] = useState('');
  const existing = (shot.dialogueAnchors ?? []).filter(row => row.dialogueId === dialogueId);
  const bound = new Set((shot.dialogueAnchors ?? []).flatMap(row => row.target.kind === 'event' ? [row.target.eventId] : []));
  const events = shot.timelineEvents.filter(event => !bound.has(event.id) && isBatchShiftableEvent(event) &&
    shot.layers.some(layer => layer.id === event.layerId && !layer.locked));
  if (!existing.length && !events.length) return null;
  const eventName = (id: string) => {
    const event = shot.timelineEvents.find(row => row.id === id);
    return event ? `${shot.layers.find(layer => layer.id === event.layerId)?.name ?? ''} · ${labels[event.type] ?? event.type} · ${event.startMs / 1000}s` : '表演';
  };
  const name = (anchor: DialogueAnchor) => {
    const item = anchor.target;
    return item.kind === 'event' ? eventName(item.eventId) : item.kind === 'camera' ? '运镜'
      : `${shot.layers.find(layer => layer.id === item.layerId)?.name ?? ''} · 动作关键帧`;
  };
  const apply = (fn: (p: Project) => Project, label: string) => {
    setError('');
    try {
      if (editorProjectStore.getSnapshot()?.project !== project || shotStore.getCurrentShotId() !== shot.id) {
        throw new Error('当前对白已变化，请重新选择。');
      }
      editorProjectStore.editProject(fn, label);
      setTarget(''); setOffset('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '未能修改对白锚点。');
    }
  };
  const selected = existing.find(row => target === `link:${row.id}`);
  return <details className="dialogue-properties-section">
    <summary>关联表演{existing.length > 0 && `（${existing.length}）`}</summary>
    <label>表演<select aria-label="关联表演目标" value={target} onChange={event => {
      const value = event.target.value;
      const linked = existing.find(row => value === `link:${row.id}`);
      setTarget(value); setEdge(linked?.edge ?? 'start'); setOffset(linked ? String(linked.offsetMs) : '');
    }}>
      <option value="">选择表演</option>
      {existing.map(row => <option key={row.id} value={`link:${row.id}`}>{name(row)} · 已关联</option>)}
      {events.map(row => <option key={row.id} value={`event:${row.id}`}>{eventName(row.id)}</option>)}
    </select></label>
    {target && <>
      <label>锚点<select value={edge} onChange={event => {
        const value = event.target.value === 'end' ? 'end' : 'start';
        setEdge(value); if (value !== selected?.edge) setOffset('');
      }}><option value="start">对白起点</option><option value="end">对白终点</option></select></label>
      <label>偏移（ms）<input type="number" step={1} value={offset} placeholder="保持当前时间"
        onChange={event => setOffset(event.target.value)} /></label>
      <button type="button" disabled={offset !== '' && !Number.isSafeInteger(Number(offset))} onClick={() => {
        apply(p => editDialogueAnchor(p, { shotId: shot.id, dialogueId, edge,
          ...(selected ? { anchorId: selected.id } : { eventId: target.slice('event:'.length) }),
          ...(offset !== '' ? { offsetMs: Number(offset) } : {}),
        }), '设置对白锚点');
      }}>{selected ? '更新关联' : '关联'}</button>
    </>}
    {selected && <button type="button" onClick={() =>
      apply(p => removeDialogueAnchor(p, shot.id, selected.id), '解除对白锚点')}>解除关联</button>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
