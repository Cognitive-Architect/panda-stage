import { planLayerLayout, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'layer.layout.plan' | 'layer.layout.apply' }>;

export function prepareDesktopLayerLayout(project: Project, command: Command) {
  const shot = project.shots.find(item => item.id === command.shotId);
  if (!shot || command.timeMs >= shot.durationMs) throw new Error('Choose a time within the playable Shot.');
  if (command.referenceLayerId && !command.layerIds.includes(command.referenceLayerId)) {
    throw new Error('The layout reference must be one of the selected layers.');
  }
  const { candidateProject, ...plan } = planLayerLayout(project, { ...command, autoKey: command.autoKey ?? false });
  return { project: candidateProject ?? project, receipt: { shotId: command.shotId, plan } };
}
