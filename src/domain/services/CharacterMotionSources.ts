import type { AdaptivePartsCharacter, CharacterActionEvent, LayeredCharacterAction, Project } from '../models';
import { characterActionSourceFrameIndexForTimeMs } from '../character-action-source-time';
import type { CharacterActionInstanceAddress } from './CharacterActionCopyService';
import { describeCharacterMotionSourceWindow, suggestCharacterBoneMotionMapping, suggestCharacterMotionMapping }
  from './CharacterMotionMappingService';

export const borrowingGroups = ['本演员', '同源造型', '兼容演员', '局部借用', '待配对'] as const;
export type BorrowableMotion = {
  character: AdaptivePartsCharacter;
  action: LayeredCharacterAction;
  group: typeof borrowingGroups[number];
  occurrence?: CharacterActionInstanceAddress;
  event?: CharacterActionEvent;
  occurrenceLabel?: string;
  window: ReturnType<typeof describeCharacterMotionSourceWindow>;
  matched: number;
  channels: number;
};

function sameOrigin(source: AdaptivePartsCharacter, target: AdaptivePartsCharacter) {
  const a = source.importProvenance, b = target.importProvenance;
  return a && b && ((a.sourceProjectId === b.sourceProjectId && a.sourceDefinitionId === b.sourceDefinitionId)
    || (a.library && a.library.entryId === b.library?.entryId));
}

export function findBorrowableMotions(project: Project, target: AdaptivePartsCharacter, query = '') {
  const normalize = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase();
  const needle = normalize(query);
  const sources: BorrowableMotion[] = [];
  const contains = (text: string) => normalize(text).includes(needle);
  for (const character of project.characters) {
    if (character.mode !== 'adaptive-parts') continue;
    for (const action of character.actions ?? []) {
      if (!('kind' in action) || !contains(character.name + ' ' + action.name)) continue;
      const saved = target.motionMappings?.find(row => row.sourceCharacterId === character.id && row.sourceActionId === action.id);
      const parts = saved?.rules ?? suggestCharacterMotionMapping(character, action, target);
      const bones = saved?.boneRules ?? suggestCharacterBoneMotionMapping(character, action, target);
      const channels = action.tracks.length + (action.boneTracks?.length ?? 0);
      const matched = action.tracks.filter(t => parts.some(r => r.sourcePartId === t.partId && r.properties.includes(t.property)
        && target.parts.some(p => p.partId === r.targetPartId && p.visible))).length +
        (action.boneTracks ?? []).filter(t => bones.some(r => r.sourceBoneId === t.boneId && r.properties.includes(t.property)
          && target.bones?.some(b => b.id === r.targetBoneId))).length;
      const rank = !matched ? 4 : matched < channels ? 3 : character.id === target.id ? 0 : sameOrigin(character, target) ? 1 : 2;
      const base = { character, action, group: borrowingGroups[rank], matched, channels };
      if (!action.instanceScope) {
        sources.push({ ...base, window: describeCharacterMotionSourceWindow(action) });
        continue;
      }
      for (const shot of project.shots) {
        const layer = shot.layers.find(item => item.id === action.instanceScope?.layerId);
        if (layer?.source.kind !== 'character' || layer.source.characterId !== character.id) continue;
        for (const event of shot.timelineEvents) {
          if (event.type !== 'character-action' || event.layerId !== layer.id || event.actionId !== action.id) continue;
          sources.push({ ...base, event, window: describeCharacterMotionSourceWindow(action, event),
            occurrence: { shotId: shot.id, layerId: layer.id, eventId: event.id },
            occurrenceLabel: shot.name + ' · ' + layer.name + ' @ ' + characterActionSourceFrameIndexForTimeMs(event.startMs) + 'F' });
        }
      }
    }
  }
  sources.sort((a, b) => Number(!!a.window.blockedReason) - Number(!!b.window.blockedReason) ||
    borrowingGroups.indexOf(a.group) - borrowingGroups.indexOf(b.group));
  const references = [
    ...project.animations.filter(item => contains(item.name)).map(item => ({
      id: item.id, name: item.name, kind: 'animation' as const, frames: item.frames.length, fps: item.source.sourceFps,
      first: item.source.startFrameIndex, last: item.source.endFrameIndex,
      scope: 'kind' in item && item.kind === 'fla-graphic'
        ? item.structure ? '原生图形 · 时间轴、嵌套与变换' : '原生图形 · 时间轴与变换'
        : '序列 · 取段与节奏',
    })),
    ...project.assets.filter(item => item.kind !== 'audio' && contains(item.name)).map(item => ({
      id: item.id, name: item.name, kind: item.kind, scope: item.kind === 'video' ? '视频 · 动作、姿势与时序参考' : '单图 · 姿势、取件或装配',
    })),
  ];
  const fallback = needle && !sources.some(s => s.matched === s.channels && !s.window.blockedReason)
    ? '缺少完整动作，可局部借用或配对后补帧、改姿、重制。' : undefined;
  return { sources, references, fallback };
}
