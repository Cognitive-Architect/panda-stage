import {
  CharacterPartAttachmentEventService,
  frameIndexForTimeMs,
  frameTimeMs,
  lastValidFrameTime,
  resolveTimelineFrameTime,
  type CharacterPartAttachmentEvent,
  type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore, type TimelineTimeSelectionRef } from '../../stores/selectionStore';
import { isLiveTransactionValid, type PartAttachmentClipboard } from './dopeSheetEditing';

export type PartAttachmentTimeRef = Extract<TimelineTimeSelectionRef, { kind: 'part-attachment' }>;
type PartChannel = Pick<PartAttachmentTimeRef, 'partId' | 'layerId'>;

const service = new CharacterPartAttachmentEventService();

function isPoint(event: Shot['timelineEvents'][number]): event is CharacterPartAttachmentEvent {
  return event.type === 'character-part-attachment';
}

export function attachmentTimeRef(event: CharacterPartAttachmentEvent): PartAttachmentTimeRef {
  return { kind: 'part-attachment', eventId: event.id, layerId: event.layerId, partId: event.partId };
}

export function collectPartAttachmentClipboard(shot: Shot, refs: readonly PartAttachmentTimeRef[]): PartAttachmentClipboard {
  const selected = new Map(refs.map((ref) => [ref.eventId, ref]));
  const events = shot.timelineEvents.filter(isPoint).filter((event) => {
    const ref = selected.get(event.id);
    return ref?.layerId === event.layerId && ref.partId === event.partId;
  }).sort((a, b) => a.startMs - b.startMs);
  if (events.length !== selected.size) throw new Error('部分换件点已不存在，请重新选择。');
  return { shotId: shot.id, events };
}

/** Duplicating or pasting preserves the exact number of frames between points. */
export function planPartAttachmentPaste(
  shot: Shot,
  clipboard: PartAttachmentClipboard,
  anchorMs: number,
  target?: PartChannel,
) {
  const firstPoint = clipboard.events[0];
  if (!firstPoint) return [];
  if (!target && clipboard.shotId !== shot.id) throw new Error('请先进入当前镜头的角色实例并选择粘贴目标部件。');
  if (target && clipboard.events.some((event) => event.layerId !== firstPoint.layerId || event.partId !== firstPoint.partId)) {
    throw new Error('只可将同一个部件的换件点粘贴到其它部件。');
  }
  if (!Number.isFinite(anchorMs) || anchorMs < 0 || anchorMs >= shot.durationMs) throw new Error('请把播放头移到镜头内的有效帧。');
  const lastMs = lastValidFrameTime(shot.durationMs - 1);
  const anchorFrame = frameIndexForTimeMs(Math.min(resolveTimelineFrameTime(anchorMs, shot.durationMs), lastMs));
  const firstFrame = frameIndexForTimeMs(firstPoint.startMs);
  return clipboard.events.map((event) => {
    const timeMs = frameTimeMs(anchorFrame + frameIndexForTimeMs(event.startMs) - firstFrame);
    if (timeMs < 0 || timeMs > lastMs) throw new Error('粘贴会超出镜头的有效帧。');
    return {
      shotId: shot.id,
      origin: { shotId: clipboard.shotId, layerId: event.layerId, partId: event.partId },
      layerId: target?.layerId ?? event.layerId,
      partId: target?.partId ?? event.partId,
      timeMs,
      attachment: event.attachment,
    };
  });
}

export function commitPartAttachmentPaste(
  snapshot: EditorProjectSnapshot,
  instanceId: number | null,
  shot: Shot,
  clipboard: PartAttachmentClipboard,
  anchorMs: number,
  { target, duplicate }: { target?: PartChannel; duplicate?: boolean } = {},
): readonly PartAttachmentTimeRef[] {
  if (!isLiveTransactionValid(snapshot, instanceId, shot.id)) return [];
  const entries = planPartAttachmentPaste(shot, clipboard, anchorMs, target);
  if (entries.length === 0) return [];
  const previousIds = new Set(shot.timelineEvents.map(({ id }) => id));
  const next = service.pasteMany(snapshot.project, entries);
  const newPoints = next.shots.find(({ id }) => id === shot.id)?.timelineEvents
    .filter(isPoint).filter(({ id }) => !previousIds.has(id)) ?? [];
  editorProjectStore.updateProject(next, duplicate ? '复制部件换件点' : '粘贴部件换件点');
  const refs = newPoints.map(attachmentTimeRef);
  selectionStore.selectTimeItems(refs);
  return refs;
}

export function commitPartAttachmentDelete(
  snapshot: EditorProjectSnapshot,
  instanceId: number | null,
  shot: Shot,
  refs: readonly PartAttachmentTimeRef[],
): void {
  if (!isLiveTransactionValid(snapshot, instanceId, shot.id)) return;
  const { events } = collectPartAttachmentClipboard(shot, refs);
  const next = service.removeMany(snapshot.project, { shotId: shot.id, eventIds: events.map(({ id }) => id) });
  if (next !== snapshot.project) editorProjectStore.updateProject(next, '删除部件换件点');
}
