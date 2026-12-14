import { LayerService, ShotService, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = DesktopAutomationRendererRequest['command'];
type Placement = Extract<Command, { name: 'animation-segment.plan' | 'animation-segment.place' }>;
type Edit = Extract<Command, { name: 'animation-segment.save' | 'animation-segment.place'
  | 'shot-template.save' | 'shot-template.rename' | 'shot-template.delete' }>;
const layers = new LayerService();
const shots = new ShotService();

export function planDesktopAnimationSegment(project: Project, input: Placement) {
  const result = layers.placeAnimationSegment(project, input.shotId, input.segmentId, input.startTimeMs);
  const { source, animationPlayback, animationSourceRange, x, y, startTimeMs } = result.layer;
  return { project: result.project, layerId: result.layer.id,
    receipt: { shotId: input.shotId, segmentId: input.segmentId, source, startTimeMs,
      range: animationSourceRange, playback: animationPlayback, position: { x, y } } };
}

export function applyDesktopReusableResource(project: Project, command: Edit) {
  switch (command.name) {
    case 'animation-segment.save': {
      const existing = project.animationSegments?.find(segment => segment.id === command.replaceId);
      const next = layers.saveAnimationSegment(project, { ...command.segment, replaceId: command.replaceId });
      const entry = command.replaceId ? next.animationSegments?.find(segment => segment.id === command.replaceId) : next.animationSegments?.at(-1);
      if (!entry) throw new Error('The saved animation segment could not be resolved.');
      return { project: existing && JSON.stringify(existing) === JSON.stringify(entry) ? project : next, value: { segment: entry } };
    }
    case 'animation-segment.place': {
      const placed = planDesktopAnimationSegment(project, command);
      return { project: placed.project, value: { ...placed.receipt, layerId: placed.layerId } };
    }
    case 'shot-template.save': {
      const next = shots.saveShotTemplate(project, command.shotId, { name: command.title,
        includeNonDialogueAudio: command.includeNonDialogueAudio });
      const entry = next.shotTemplates?.at(-1);
      if (!entry) throw new Error('The saved Shot template could not be resolved.');
      return { project: next, value: { templateId: entry.id, shotId: command.shotId, title: entry.name } };
    }
    case 'shot-template.rename': {
      const existing = project.shotTemplates?.find(template => template.id === command.templateId);
      return { project: existing?.name === command.title ? project : shots.renameShotTemplate(project, command.templateId, command.title),
        value: { templateId: command.templateId, title: command.title } };
    }
    case 'shot-template.delete':
      return { project: shots.deleteShotTemplate(project, command.templateId), value: { templateId: command.templateId } };
  }
}
