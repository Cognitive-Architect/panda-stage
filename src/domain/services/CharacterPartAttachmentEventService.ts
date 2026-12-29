import { characterBoneProtectedPartIds } from '../character-bone-pose';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import {
  CharacterPartAttachmentEventSchema,
  type CharacterPartAttachment,
  type CharacterPartAttachmentEvent,
} from '../models/timeline-event';
import { lastValidFrameTime, resolveTimelineFrameTime } from '../timeline/frame-grid';
import {
  characterPartInstanceBaseVisualSource,
  CharacterPartInstanceService,
  type CharacterPartInstanceReplaceInput,
  type CharacterPartInstanceTarget,
} from './CharacterPartInstanceService';

export type CharacterPartAttachmentPoint = CharacterPartInstanceTarget & { timeMs: number };
export interface CharacterPartAttachmentPasteInput extends CharacterPartAttachmentPoint {
  origin: CharacterPartInstanceTarget;
  attachment: CharacterPartAttachment;
}

function requireShot(project: Project, shotId: string, layerId: string): Shot {
  const shot = project.shots.find(item => item.id === shotId);
  const layer = shot?.layers.find(item => item.id === layerId);
  if (!shot || !layer || layer.source.kind !== 'character') throw new Error('请选择当前镜头中的角色部件。');
  if (layer.locked) throw new Error('角色图层已锁定。');
  return shot;
}

function requirePart(project: Project, target: CharacterPartInstanceTarget) {
  const shot = requireShot(project, target.shotId, target.layerId);
  const layer = shot.layers.find(item => item.id === target.layerId)!;
  if (layer.source.kind !== 'character') throw new Error('请选择角色部件。');
  const characterId = layer.source.characterId;
  const character = project.characters.find(item => item.id === characterId);
  if (character?.mode !== 'adaptive-parts' || characterBoneProtectedPartIds(character).has(target.partId)) {
    throw new Error('此部件不能添加换件键。');
  }
  characterPartInstanceBaseVisualSource(project, target);
  return shot;
}

function replaceShot(project: Project, shot: Shot): Project {
  return ProjectSchema.parse({
    ...project,
    updatedAt: new Date().toISOString(),
    shots: project.shots.map(item => item.id === shot.id ? shot : item),
  });
}

export class CharacterPartAttachmentEventService {
  private readonly createId: () => string;
  constructor(options: { createId?: () => string } = {}) {
    this.createId = options.createId ?? (() => crypto.randomUUID());
  }

  setSource(project: Project, input: CharacterPartInstanceReplaceInput & { timeMs: number }): Project {
    const visual = new CharacterPartInstanceService().planReplacement(project, input);
    return this.upsert(project, input, { kind: 'source', visual });
  }

  setInherit(project: Project, input: CharacterPartAttachmentPoint): Project {
    return this.upsert(project, input, { kind: 'inherit' });
  }

  /**
   * Copies an authored key without modifying its original. Same-Part copies
   * keep the exact calibrated source; a different target is revalidated and
   * aligned by the same formal replacement command instead of borrowing a
   * foreign Part's space. Paste never overwrites an existing point.
   */
  paste(project: Project, input: CharacterPartAttachmentPasteInput): Project {
    const shot = requirePart(project, input);
    const atMs = this.authoringTime(shot, input.timeMs);
    if (this.existing(shot, input, atMs)) throw new Error('这个部件在目标帧已有换件键。');
    const samePart = input.origin.shotId === input.shotId &&
      input.origin.layerId === input.layerId && input.origin.partId === input.partId;
    if (!samePart && input.attachment.kind === 'source') {
      return this.setSource(project, {
        ...input, source: input.attachment.visual.source,
        // Paste across Parts must not authorize a new rigid downgrade.
      });
    }
    return this.upsert(project, input, input.attachment);
  }

  pasteMany(project: Project, entries: readonly CharacterPartAttachmentPasteInput[]): Project {
    // A candidate never leaves this transaction unless every destination was valid.
    return entries.reduce((candidate, input) => this.paste(candidate, input), project);
  }

  delete(project: Project, input: { shotId: string; layerId: string; eventId: string }): Project {
    const shot = requireShot(project, input.shotId, input.layerId);
    const event = shot.timelineEvents.find(entry => entry.id === input.eventId);
    if (event?.type !== 'character-part-attachment' || event.layerId !== input.layerId) {
      throw new Error('这个换件键已不存在。');
    }
    return replaceShot(project, { ...shot, timelineEvents: shot.timelineEvents.filter(item => item.id !== event.id) });
  }

  removeMany(project: Project, input: { shotId: string; eventIds: readonly string[] }): Project {
    const ids = new Set(input.eventIds);
    if (!ids.size) return project;
    const shot = project.shots.find(item => item.id === input.shotId);
    if (!shot) throw new Error('找不到当前镜头。');
    const events = shot.timelineEvents.filter(event => ids.has(event.id));
    if (events.length !== ids.size || events.some(event => event.type !== 'character-part-attachment')) {
      throw new Error('部分换件键已不存在，请重新选择。');
    }
    for (const event of events) requireShot(project, input.shotId, event.layerId);
    return replaceShot(project, { ...shot, timelineEvents: shot.timelineEvents.filter(item => !ids.has(item.id)) });
  }

  private authoringTime(shot: Shot, requested: number): number {
    if (!Number.isFinite(requested) || requested < 0 || requested >= shot.durationMs) {
      throw new Error('请把播放头移到镜头内的有效帧。');
    }
    return Math.min(resolveTimelineFrameTime(requested, shot.durationMs), lastValidFrameTime(shot.durationMs - 1));
  }

  private existing(shot: Shot, target: CharacterPartInstanceTarget, timeMs: number) {
    return shot.timelineEvents.find((event): event is CharacterPartAttachmentEvent =>
      event.type === 'character-part-attachment' && event.layerId === target.layerId &&
      event.partId === target.partId && event.startMs === timeMs);
  }

  /** Already calibrated attachment for this same Part. Use setSource for a new registration. */
  upsert(project: Project, target: CharacterPartAttachmentPoint, attachment: CharacterPartAttachment): Project {
    const shot = requirePart(project, target);
    const timeMs = this.authoringTime(shot, target.timeMs);
    const existing = this.existing(shot, target, timeMs);
    if (existing && JSON.stringify(existing.attachment) === JSON.stringify(attachment)) return project;
    const event = CharacterPartAttachmentEventSchema.parse({
      type: 'character-part-attachment',
      id: existing?.id ?? this.createId(),
      layerId: target.layerId,
      partId: target.partId,
      startMs: timeMs,
      endMs: timeMs,
      attachment,
    });
    return replaceShot(project, {
      ...shot,
      timelineEvents: existing
        ? shot.timelineEvents.map(item => item.id === existing.id ? event : item)
        : [...shot.timelineEvents, event],
    });
  }
}
