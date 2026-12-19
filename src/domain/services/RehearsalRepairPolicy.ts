import { REPAIR_TIERS, type RepairScope } from '../../shared/rehearsal-repair-api';
import { frameIndexForTimeMs } from '../timeline/frame-grid';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';

export function repairPermits(tier: RepairScope['tier'], activity: RepairScope['tier']): boolean {
  return REPAIR_TIERS.indexOf(tier) >= REPAIR_TIERS.indexOf(activity);
}

export function repairSource(project: Project, scope: RepairScope) {
  const shot = project.shots.find(row => row.id === scope.shotId);
  const layer = shot?.layers.find(row => row.id === scope.layerId);
  const mark = shot?.timelineMarkers?.find(row => row.id === scope.markerId);
  const contact = mark?.footContact;
  const land = shot?.timelineMarkers?.find(row => mark && contact && row.timeMs > mark.timeMs &&
    row.footContact?.layerId === scope.layerId && row.footContact.side === contact.side &&
    row.footContact.occurrence === contact.occurrence && row.footContact.phase === 'landing');
  const source = shot?.timelineEvents.find(row => row.id === scope.sourceEventId);
  if (!shot || !layer || layer.locked || !mark || !land || contact?.layerId !== layer.id ||
      contact.phase !== 'heel-lift' || !contact.heel || !contact.forefoot || source?.type !== 'character-action' ||
      source.layerId !== layer.id || source.startMs > mark.timeMs || source.endMs < land.timeMs) {
    throw new Error('请选择可编辑角色、同一次抬跟和落地以及覆盖该段的原动作。');
  }
  const first = frameIndexForTimeMs(mark.timeMs, project.fps), last = frameIndexForTimeMs(land.timeMs, project.fps);
  if (first < scope.range.startFrame || last > scope.range.endFrame ||
      scope.protectedRanges?.some(range => first <= range.endFrame && last >= range.startFrame)) {
    throw new Error('试修与授权窗口或保护区冲突；原版保留。');
  }
  for (const support of [scope.ground, scope.alternate]) if (support) {
    const target = shot.layers.find(row => row.id === support.layerId && row.id !== layer.id);
    if (!target || (support.markId !== undefined &&
        !target.contactMarks?.some(row => row.id === support.markId && row.kind === 'ground' && row.end))) {
      throw new Error('支撑面不在授权镜头或不是有效的地面线。');
    }
  }
  if (scope.alternate && scope.ground && scope.alternate.layerId === scope.ground.layerId && scope.alternate.markId === scope.ground.markId) {
    throw new Error('替代支点必须是另一处已标定支点。');
  }
  return { shot, layer: layer as Layer & { source: Extract<Layer['source'], { kind: 'character' }> }, contact, mark, land, first, last };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Independent proof at both generation and final rebase. No operation name alone grants scope. */
export function repairNativeDelta(before: Project, after: Project, scope: RepairScope) {
  const { shot, layer, mark, land } = repairSource(before, scope);
  if (layer.source.kind !== 'character') throw new Error('试修对象不再是角色。');
  const actorId = layer.source.characterId;
  const expected = before.characters.find(row => row.id === actorId);
  const actual = after.characters.find(row => row.id === actorId);
  const shotAfter = after.shots.find(row => row.id === shot.id);
  if (!expected || expected.mode !== 'adaptive-parts' || !actual || actual.mode !== 'adaptive-parts' || !shotAfter) {
    throw new Error('试修未产生可逆的本地角色动作。');
  }
  const beforeIds = new Set((expected.actions ?? []).map(row => row.id));
  const addedAction = (actual.actions ?? []).filter(row => !beforeIds.has(row.id));
  const originalEvents = new Set(shot.timelineEvents.map(row => row.id));
  const addedEvent = shotAfter.timelineEvents.filter(row => !originalEvents.has(row.id));
  const [action] = addedAction, [event] = addedEvent;
  if (addedAction.length !== 1 || !action || !('kind' in action) || action.instanceScope?.layerId !== scope.layerId ||
      action.tracks.length || !action.boneTracks?.length ||
      addedEvent.length !== 1 || event?.type !== 'character-action' || event.layerId !== scope.layerId ||
      event.actionId !== action.id || event.startMs !== mark.timeMs || event.endMs !== land.timeMs) {
    throw new Error('试修必须只增加该角色在获准范围内的一段原生脚部修正。');
  }
  const { updatedAt: _updated, ...clean } = after;
  const { updatedAt: _beforeUpdated, ...original } = before;
  void _updated; void _beforeUpdated;
  const stripped = { ...clean,
    shots: clean.shots.map(row => row === shotAfter ? { ...row, timelineEvents: row.timelineEvents.filter(item => item.id !== event.id) } : row),
    characters: clean.characters.map(row => row === actual ? { ...actual, actions: expected.actions === undefined
      ? undefined : actual.actions!.filter(item => item.id !== action.id) } : row),
  };
  if (!same(original, stripped)) throw new Error('试修触及未授权对象、设置或联动；正式工程未改。');
  return { curves: action.boneTracks, active: { first: mark.timeMs, last: land.timeMs } };
}
