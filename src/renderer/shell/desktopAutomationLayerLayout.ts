import { LayerService, planLayerLayout, type Layer, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'layer.layout.plan' | 'layer.layout.apply' }>;

type CopyCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'layer.copy.plan' | 'layer.copy.apply' }>;

export function prepareDesktopLayerCopy(project: Project, { shotId, layerId, operation }: CopyCommand): {
  project: Project; layers: readonly Layer[]; added?: number; adjusted?: number;
} {
  const service = new LayerService();
  switch (operation.kind) {
    case 'face-follow': return service.copyFacePlacement(project, shotId, layerId, operation.targets ?? []);
    case 'duplicate': {
      const copy = service.duplicateLayer(project, shotId, layerId, operation.destinationShotId, operation.timeMs);
      return { project: copy.project, layers: [copy.layer] };
    }
    case 'grid': return service.duplicateAnimationLayerGrid(project, shotId, layerId, operation);
    case 'radial': return service.duplicateAnimationLayerRadial(project, shotId, layerId, operation);
    case 'path': return service.duplicateAnimationLayerAlongPath(project, shotId, layerId, operation);
    case 'tiles': return service.generateBackgroundTiles(project, shotId, layerId, operation.input);
  }
}

export function prepareDesktopLayerLayout(project: Project, command: Command) {
  const shot = project.shots.find(item => item.id === command.shotId);
  if (!shot || command.timeMs >= shot.durationMs) throw new Error('Choose a time within the playable Shot.');
  if (command.referenceLayerId && !command.layerIds.includes(command.referenceLayerId)) {
    throw new Error('The layout reference must be one of the selected layers.');
  }
  const { candidateProject, ...plan } = planLayerLayout(project, { ...command, autoKey: command.autoKey ?? false });
  return { project: candidateProject ?? project, receipt: { shotId: command.shotId, plan } };
}
