import type { Project } from '../../../domain/models/project';
import type { NativeSvgPlan } from '../../../domain/native-graphic-svg';
import { LayerService } from '../../../domain/services/LayerService';
import { createNativeGraphicFromSvgPlan } from '../../../domain/services/NativeGraphicDefinitionService';

type Placement = { shotId: string; startTimeMs: number };

/** The native graphic and its optional layer are one undoable editor change. */
export function importEditableSvg(project: Project, plan: NativeSvgPlan, name?: string, placement?: Placement): {
  project: Project; value: { animationId: string; shotId?: string; layerId?: string };
} {
  const added = createNativeGraphicFromSvgPlan(project, plan, { name });
  const { animationId } = added;
  if (!placement) return { project: added.project, value: { animationId } };
  const { shotId, startTimeMs } = placement;
  const shot = project.shots.find(row => row.id === shotId);
  if (shot && startTimeMs >= shot.durationMs) throw Error('播放头已在镜头末尾，请往前移。');
  const placed = new LayerService().createFromAnimation(added.project, shotId, {
    animationId, startTimeMs, position: { x: project.width / 2, y: project.height / 2 },
  });
  return { project: placed.project, value: { animationId, shotId, layerId: placed.layer.id } };
}
