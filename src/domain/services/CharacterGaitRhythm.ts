import { isCharacterActionInstanceCopyForLayer } from './CharacterActionCopyService';
import type { CharacterActionEvent } from '../models/timeline-event';
import type { Project } from '../models/project';
import { GaitRhythmSchema, MAX_GAIT_STEPS, type GaitRhythm, type GaitRhythmSource } from '../models/gaitRhythm';
import { frameIndexForTimeMs, isValidFrameTime } from '../timeline/frame-grid';

/** Only a saved occurrence supplies the first start; the first contact is a landing, not the origin. */
const DEFAULT_BORROWED_RHYTHM_CHOICES = 8;

export const sameGaitRhythmSource = (a: GaitRhythmSource, b: GaitRhythmSource) =>
  a.shotId === b.shotId && a.layerId === b.layerId && a.eventId === b.eventId;

function captureGaitRhythms(project: Project, actionOwner?: { characterId: string; actionId: string }, exact?: GaitRhythmSource): GaitRhythm[] {
  return project.shots.flatMap(shot => shot.layers.flatMap(actor => {
    if (actor.source.kind !== 'character' || (actionOwner && actor.source.characterId !== actionOwner.characterId) ||
        (exact && (exact.shotId !== shot.id || exact.layerId !== actor.id))) return [];
    const characterId = actor.source.characterId;
    const owner = project.characters.find(row => row.id === characterId);
    if (!owner) return [];
    const actions = new Map(owner.actions?.map(action => [action.id, action]));
    const matchesSource = (event: CharacterActionEvent, id: string) => {
      const action = actions.get(event.actionId);
      return action && (action.id === id || isCharacterActionInstanceCopyForLayer(action, actor.id) && action.originActionId === id);
    };
    const landings = (shot.timelineMarkers ?? []).filter(row =>
      row.footContact?.layerId === actor.id && row.footContact.phase === 'landing')
      .sort((a, b) => a.timeMs - b.timeMs);
    if (landings.length === 0) return [];
    const events = shot.timelineEvents.filter((row): row is CharacterActionEvent => row.type === 'character-action' &&
      row.layerId === actor.id).sort((a, b) => a.startMs - b.startMs);
    return events.flatMap(seed => {
      if ((actionOwner && !matchesSource(seed, actionOwner.actionId)) || (exact && seed.id !== exact.eventId) || !isValidFrameTime(seed.startMs)) return [];
      const first = landings.findIndex(row => row.timeMs > seed.startMs);
      if (first < 0 || landings[first]!.timeMs > seed.endMs) return [];
      const captured: GaitRhythm['landings'] = [];
      let event = seed;
      let side: 'left' | 'right' | undefined;
      for (let i = first; i < landings.length && captured.length < MAX_GAIT_STEPS; i++) {
        const landing = landings[i]!;
        const contact = landing.footContact!;
        const prior = landings[i - 1];
        if (landing.timeMs === landings[i + 1]?.timeMs || !isValidFrameTime(landing.timeMs) ||
            (side && (side === contact.side || landing.timeMs <= prior!.timeMs))) break;
        if (landing.timeMs > event.endMs) {
          const following = events.filter(row => row.startMs === event.endMs && row.endMs >= landing.timeMs);
          if (following.length !== 1 || prior?.timeMs !== event.endMs) break;
          event = following[0]!;
        }
        // Even if an overlapping action ends first, keep a marker explicitly
        // stamped with another source action out of this occurrence's rhythm.
        const source = contact.source;
        const namesAction = ('kind' in source && source.kind === 'gait-action') ||
          (actions.has(source.version) && !project.assets.some(asset => asset.id === source.version));
        if (namesAction && !matchesSource(event, source.version)) break;
        side = contact.side;
        captured.push({ markerId: landing.id, frame: frameIndexForTimeMs(landing.timeMs) });
      }
      const parsed = GaitRhythmSchema.safeParse({
        shotId: shot.id, layerId: actor.id, eventId: seed.id, sourceProjectUpdatedAt: project.updatedAt,
        label: (shot.name + ' / ' + actor.name).slice(0, 120),
        startFrame: frameIndexForTimeMs(seed.startMs), landings: captured,
      });
      return parsed.success ? [parsed.data] : [];
    });
  }));
}

export function captureBorrowedGaitRhythms(project: Project, characterId: string, actionId: string, exact?: GaitRhythmSource): GaitRhythm[] {
  const found = captureGaitRhythms(project, { characterId, actionId }, exact);
  return exact ? found : found.sort((a, b) => b.landings.length - a.landings.length).slice(0, DEFAULT_BORROWED_RHYTHM_CHOICES);
}

type GaitRhythmOption = {
  id: string;
  name: string;
  rhythm: readonly number[];
  source: GaitRhythmSource & { projectId: string; projectUpdatedAt: string; startFrame: number; borrowedActionId?: string };
};
export function gaitRhythmOptions(project: Project, steps: number): GaitRhythmOption[] {
  if (!Number.isInteger(steps) || steps < 1 || steps > MAX_GAIT_STEPS) return [];
  const option = (projectId: string, source: GaitRhythm, borrowedActionId?: string): GaitRhythmOption[] => {
    if (source.landings.length < steps) return [];
    return [{
      id: [borrowedActionId ?? 'local', source.shotId, source.layerId, source.eventId].join(':'),
      name: (borrowedActionId ? '借入 · ' : '') + source.label + ' · ' + source.startFrame + ' 帧起',
      source: { projectId, shotId: source.shotId, layerId: source.layerId, eventId: source.eventId,
        projectUpdatedAt: source.sourceProjectUpdatedAt, startFrame: source.startFrame, ...(borrowedActionId ? { borrowedActionId } : {}) },
      rhythm: source.landings.slice(0, steps).map((row, index) =>
        row.frame - (source.landings[index - 1]?.frame ?? source.startFrame)),
    }];
  };
  const local = captureGaitRhythms(project).flatMap(source => option(project.id, source));
  const borrowed = project.characters.flatMap(owner => (owner.actions ?? []).flatMap(action => {
    const stamp = 'borrowedAction' in action ? action.borrowedAction : undefined;
    return stamp?.targetProjectId === project.id && stamp.targetCharacterId === owner.id && stamp.targetActionId === action.id
      ? (stamp.gaitRhythms ?? []).flatMap(source => option(stamp.sourceProjectId, source, action.id)) : [];
  }));
  return [...borrowed, ...local];
}
