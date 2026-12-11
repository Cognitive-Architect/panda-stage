import {
  animationTargetIdentity,
  layerCompositeKeyTimes,
  type AnimationKey,
  type AnimationProperty,
  type AnimationTargetRef,
  type AnimationTrack,
  type CharacterActionEvent,
  type CharacterPartAttachmentEvent,
  type Layer,
  type OpacityEvent,
  type Project,
  type Shot,
  type TimelineEvent,
} from '../../../domain';
import type { CharacterInstanceItemSelection } from '../../stores/selectionStore';
import type { TimelineTrackFilter } from './timelineUiStore';

export const ANIMATION_PROPERTY_LABELS: Readonly<Record<AnimationProperty, string>> = {
  'transform.offsetX': '位置 X',
  'transform.offsetY': '位置 Y',
  'transform.rotationDeg': '旋转',
  'transform.scaleX': '缩放 X',
  'transform.scaleY': '缩放 Y',
  'appearance.opacity': '不透明度',
  'appearance.visible': '显隐',
};

export const ANIMATION_PROPERTY_UNITS: Readonly<Record<AnimationProperty, string>> = {
  'transform.offsetX': 'px',
  'transform.offsetY': 'px',
  'transform.rotationDeg': '°',
  'transform.scaleX': '×',
  'transform.scaleY': '×',
  'appearance.opacity': '',
  'appearance.visible': '',
};

export interface TimelinePropertyRowModel {
  readonly rowId: string;
  readonly layerId: string;
  readonly target: AnimationTargetRef;
  readonly property: AnimationProperty;
  readonly label: string;
  readonly unit: string;
  readonly keys: readonly AnimationKey[];
  readonly track: AnimationTrack;
}

export interface TimelineOpacityRowModel {
  readonly rowId: string;
  readonly layerId: string;
  readonly label: string;
  readonly events: readonly OpacityEvent[];
}

export interface TimelinePropertyGroupModel {
  readonly groupId: string;
  readonly layerId: string;
  readonly kind: 'transform' | 'target-motion';
  readonly label: string;
  readonly targetLabel?: string;
  readonly propertyRows: readonly TimelinePropertyRowModel[];
  readonly summaryTimesMs: readonly number[];
}

export interface TimelineAttachmentRowModel {
  readonly partId: string;
  readonly label: string;
  readonly points: readonly CharacterPartAttachmentEvent[];
}

export interface TimelineObjectTrackModel {
  readonly layer: Layer;
  readonly isBackground: boolean;
  readonly isSelected: boolean;
  readonly isBatchSelected: boolean;
  readonly expandable: boolean;
  readonly hasAnimation: boolean;
  readonly summaryKeyTimesMs: readonly number[];
  readonly actions: readonly CharacterActionEvent[];
  readonly attachmentRows: readonly TimelineAttachmentRowModel[];
  readonly propertyGroups: readonly TimelinePropertyGroupModel[];
  readonly opacityRow: TimelineOpacityRowModel | null;
  readonly hasParentKeys: boolean;
  readonly hasDepthKeys: boolean;
  readonly isCharacter: boolean;
}

export interface TimelineCharacterScope {
  readonly layerId: string;
  readonly selection: CharacterInstanceItemSelection | null;
}

export function isTimelineTargetInCharacterScope(target: AnimationTargetRef, scope: TimelineCharacterScope): boolean {
  if (target.layerId !== scope.layerId) return false;
  if (target.kind === 'character-part') return !scope.selection ||
    (scope.selection.kind === 'part' && scope.selection.ids.includes(target.partId));
  if (target.kind === 'character-bone') return !scope.selection ||
    (scope.selection.kind === 'bone' && scope.selection.ids.includes(target.boneId));
  return false;
}

export interface TimelineTrackProjection {
  readonly objects: readonly TimelineObjectTrackModel[];
  readonly totalObjectCount: number;
  readonly expandableIds: readonly string[];
}

function targetDisplayName(
  project: Project,
  layer: Layer,
  target: AnimationTargetRef,
): string {
  if (target.kind === 'layer') return '变换';
  if (target.kind === 'character-node') {
    if (target.nodeId === 'root') return '角色变换';
    if (target.nodeId === 'body') return '身体';
    if (target.nodeId === 'head') return '头部';
    if (target.nodeId === 'face') return '脸部';
    if (target.nodeId.startsWith('part:')) {
      const partId = target.nodeId.slice('part:'.length);
      const charId = layer.source.kind === 'character' ? layer.source.characterId : null;
      const character = project.characters.find((c) => c.id === charId);
      const part = character?.mode === 'adaptive-parts'
        ? character.parts.find((p) => p.partId === partId)
        : null;
      return part?.displayName ?? '部件';
    }
    return target.nodeId;
  }
  if (target.kind === 'character-bone') {
    const charId = layer.source.kind === 'character' ? layer.source.characterId : null;
    const character = project.characters.find((c) => c.id === charId);
    const bone = character?.mode === 'adaptive-parts'
      ? character.bones?.find((b) => b.id === target.boneId)
      : null;
    return bone?.name ?? '骨骼';
  }
  const charId = layer.source.kind === 'character' ? layer.source.characterId : null;
  const character = project.characters.find((c) => c.id === charId);
  const part = character?.mode === 'adaptive-parts'
    ? character.parts.find((p) => p.partId === target.partId)
    : null;
  return part?.displayName ?? '部件';
}

export function collectLayerSummaryKeyTimes(layer: Layer, shot: Shot): number[] {
  return collectLayerSummaryKeyTimesFromEvents(layer, shot.timelineEvents);
}

function collectLayerSummaryKeyTimesFromEvents(layer: Layer, events: readonly TimelineEvent[]): number[] {
  const timeKeys = new Set<number>(layerCompositeKeyTimes(layer));
  for (const track of layer.shotMotion?.tracks ?? []) {
    for (const key of track.keys) timeKeys.add(key.timeMs);
  }
  for (const key of layer.parentKeys ?? []) timeKeys.add(key.timeMs);
  for (const key of layer.depthKeys ?? []) timeKeys.add(key.timeMs);
  for (const event of events) {
    if ('layerId' in event && event.layerId === layer.id && event.type !== 'character-action' && event.type !== 'character-part-attachment') {
      timeKeys.add(event.startMs);
      if ('endMs' in event && typeof event.endMs === 'number') {
        timeKeys.add(event.endMs);
      }
    }
  }
  return [...timeKeys].sort((a, b) => a - b);
}

const PROPERTY_ORDER: readonly AnimationProperty[] = [
  'transform.offsetX',
  'transform.offsetY',
  'transform.rotationDeg',
  'transform.scaleX',
  'transform.scaleY',
  'appearance.opacity',
  'appearance.visible',
];

function buildPropertyGroups(
  project: Project,
  layer: Layer,
): TimelinePropertyGroupModel[] {
  const tracks: AnimationTrack[] = [...(layer.shotMotion?.tracks ?? [])];
  if (tracks.length === 0) return [];
  const grouped = new Map<string, { target: AnimationTargetRef; tracks: AnimationTrack[] }>();
  for (const track of tracks) {
    const id = animationTargetIdentity(track.target);
    const existing = grouped.get(id);
    if (existing) existing.tracks.push(track);
    else grouped.set(id, { target: track.target, tracks: [track] });
  }
  const groups: TimelinePropertyGroupModel[] = [];
  for (const [targetId, entry] of grouped.entries()) {
    const orderedTracks = [...entry.tracks].sort(
      (a, b) => PROPERTY_ORDER.indexOf(a.property) - PROPERTY_ORDER.indexOf(b.property),
    );
    const summarySet = new Set<number>();
    const propertyRows: TimelinePropertyRowModel[] = orderedTracks.map((track) => {
      for (const key of track.keys) summarySet.add(key.timeMs);
      return {
        rowId: `${layer.id}:${targetId}:${track.property}`,
        layerId: layer.id,
        target: track.target,
        property: track.property,
        label: ANIMATION_PROPERTY_LABELS[track.property] ?? track.property,
        unit: ANIMATION_PROPERTY_UNITS[track.property] ?? '',
        keys: track.keys,
        track,
      };
    });
    const isRootTransform = entry.target.kind === 'layer';
    groups.push({
      groupId: `${layer.id}:group:${targetId}`,
      layerId: layer.id,
      kind: isRootTransform ? 'transform' : 'target-motion',
      label: targetDisplayName(project, layer, entry.target),
      propertyRows,
      summaryTimesMs: [...summarySet].sort((a, b) => a - b),
    });
  }
  return groups;
}

export function buildTimelineTrackProjection({
  project,
  shot,
  selectedLayerId,
  batchLayerIds = [],
  filter = 'all',
  searchQuery = '',
  characterScope,
}: {
  readonly project: Project;
  readonly shot: Shot;
  readonly selectedLayerId: string | null;
  readonly batchLayerIds?: readonly string[];
  readonly filter?: TimelineTrackFilter;
  readonly searchQuery?: string;
  readonly characterScope?: TimelineCharacterScope;
}): TimelineTrackProjection {
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const batchSet = new Set(batchLayerIds);
  const sortedLayers = shot.layers.filter((layer) => !characterScope || layer.id === characterScope.layerId)
    .sort((a, b) => b.zIndex - a.zIndex);
  const layerEvents = new Map<string, TimelineEvent[]>();
  const attachmentPoints = new Map<string, Map<string, CharacterPartAttachmentEvent[]>>();
  for (const event of shot.timelineEvents) {
    if (!('layerId' in event)) continue;
    if (event.type === 'character-part-attachment') {
      let rows = attachmentPoints.get(event.layerId);
      if (!rows) attachmentPoints.set(event.layerId, rows = new Map());
      const points = rows.get(event.partId);
      if (points) points.push(event);
      else rows.set(event.partId, [event]);
    } else {
      const events = layerEvents.get(event.layerId);
      if (events) events.push(event);
      else layerEvents.set(event.layerId, [event]);
    }
  }

  const allModels: TimelineObjectTrackModel[] = sortedLayers.map((layer) => {
    const isBackground = layer.id === shot.backgroundLayerId;
    const isSelected = layer.id === selectedLayerId;
    const isBatchSelected = batchSet.has(layer.id);
    const events = layerEvents.get(layer.id) ?? [];
    const actions = events.filter(
      (event): event is CharacterActionEvent =>
        event.type === 'character-action',
    );
    const opacityEvents = events.filter(
      (event): event is OpacityEvent =>
        event.type === 'opacity' && event.endMs > event.startMs,
    );
    const attachmentRows = Array.from(attachmentPoints.get(layer.id) ?? []).filter(([partId]) =>
      !characterScope || isTimelineTargetInCharacterScope({ kind: 'character-part', layerId: layer.id, partId }, characterScope),
    ).map(([partId, points]) => ({
      partId,
      label: targetDisplayName(project, layer, { kind: 'character-part', layerId: layer.id, partId }),
      points: points.sort((a, b) => a.startMs - b.startMs),
    }));
    const propertyGroups = buildPropertyGroups(project, layer).filter((group) => !characterScope ||
      group.propertyRows.some((row) => isTimelineTargetInCharacterScope(row.target, characterScope)));
    const summaryKeyTimesMs = characterScope
      ? [...new Set(propertyGroups.flatMap((group) => group.summaryTimesMs))].sort((a, b) => a - b)
      : collectLayerSummaryKeyTimesFromEvents(layer, events);
    const hasParentKeys = Boolean(layer.parentKeys?.length);
    const hasDepthKeys = Boolean(layer.depthKeys?.length);
    const hasNonActionEvents = attachmentRows.length > 0 || events.some((event) => event.type !== 'character-action');
    const hasAnimation =
      summaryKeyTimesMs.length > 0 ||
      actions.length > 0 ||
      opacityEvents.length > 0 ||
      hasParentKeys ||
      hasDepthKeys ||
      hasNonActionEvents ||
      Boolean(layer.shotMotion?.tracks.some((t) => t.keys.length > 0));
    const expandable = !isBackground && layer.source.kind !== 'control';

    return {
      layer,
      isBackground,
      isSelected,
      isBatchSelected,
      expandable,
      hasAnimation,
      summaryKeyTimesMs,
      actions,
      attachmentRows,
      propertyGroups,
      opacityRow:
        !characterScope && opacityEvents.length > 0
          ? {
              rowId: `${layer.id}:opacity`,
              layerId: layer.id,
              label: '透明度',
              events: opacityEvents,
            }
          : null,
      hasParentKeys: !characterScope && hasParentKeys,
      hasDepthKeys: !characterScope && hasDepthKeys,
      isCharacter: layer.source.kind === 'character',
    };
  });

  const filtered = allModels.filter((model) => {
    if (filter === 'selected' && !model.isSelected && !model.isBatchSelected) {
      return false;
    }
    if (filter === 'animated' && !model.hasAnimation) {
      return false;
    }
    if (normalizedQuery) {
      const nameMatch = model.layer.name.toLocaleLowerCase().includes(normalizedQuery);
      const groupMatch = model.propertyGroups.some(
        (group) =>
          group.label.toLocaleLowerCase().includes(normalizedQuery) ||
          group.propertyRows.some((row) =>
            row.label.toLocaleLowerCase().includes(normalizedQuery),
          ),
      );
      const actionMatch = model.actions.some((a) => {
        const charId = model.layer.source.kind === 'character' ? model.layer.source.characterId : null;
        const character = project.characters.find((c) => c.id === charId);
        const action = character?.actions?.find((cand) => cand.id === a.actionId);
        return (action?.name ?? a.actionId).toLocaleLowerCase().includes(normalizedQuery);
      });
      const attachmentMatch = model.attachmentRows.some((row) => row.label.toLocaleLowerCase().includes(normalizedQuery))
        || (model.attachmentRows.length > 0 && '部件换件'.includes(normalizedQuery));
      if (!nameMatch && !groupMatch && !actionMatch && !attachmentMatch) return false;
    }
    return true;
  });

  const expandableIds: string[] = [];
  for (const model of filtered) {
    if (!model.expandable) continue;
    expandableIds.push(model.layer.id);
    for (const group of model.propertyGroups) {
      expandableIds.push(group.groupId);
    }
  }

  return {
    objects: filtered,
    totalObjectCount: allModels.length,
    expandableIds,
  };
}
