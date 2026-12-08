import type { ShotMotion } from '../models/animationCore';
import { ProjectSchema, type Project } from '../models/project';

/** Validate animation changes in project context and replace only the edited layer. */
export function replaceLayerAnimation(
  project: Project,
  shotId: string,
  layerId: string,
  shotMotion: ShotMotion,
): Project {
  const shotIndex = project.shots.findIndex((shot) => shot.id === shotId);
  const shot = project.shots[shotIndex];
  const layerIndex = shot?.layers.findIndex((layer) => layer.id === layerId) ?? -1;
  const layer = shot?.layers[layerIndex];
  if (!shot || !layer) return project;

  const layers = [...shot.layers];
  const shots = [...project.shots];
  layers[layerIndex] = { ...layer, shotMotion };
  shots[shotIndex] = { ...shot, layers };
  const candidate = { ...project, shots };
  layers[layerIndex] = ProjectSchema.parse(candidate).shots[shotIndex]!.layers[layerIndex]!;
  return candidate;
}
