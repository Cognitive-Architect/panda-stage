import type { Layer } from '../models/layer';
import type { Project } from '../models/project';

/** Applies one layer edit to live shots and saved templates, preserving untouched content. */
export function mapProjectShotLayers(project: Project, update: (layer: Layer) => Layer): Project {
  const mapContent = <T extends { layers: Layer[] }>(content: T): T => {
    const layers = content.layers.map(update);
    return layers.some((layer, index) => layer !== content.layers[index])
      ? { ...content, layers }
      : content;
  };

  const shots = project.shots.map(mapContent);
  const shotTemplates = project.shotTemplates?.map((template) => {
    const snapshot = mapContent(template.snapshot);
    return snapshot === template.snapshot ? template : { ...template, snapshot };
  });

  const shotsChanged = shots.some((shot, index) => shot !== project.shots[index]);
  const templatesChanged = shotTemplates?.some((template, index) => template !== project.shotTemplates?.[index]);
  if (!shotsChanged && !templatesChanged) return project;

  return {
    ...project,
    ...(shotsChanged ? { shots } : {}),
    ...(templatesChanged ? { shotTemplates } : {}),
  };
}
