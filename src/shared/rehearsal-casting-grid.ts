import type { z } from 'zod';
import type { Project } from '../domain/models/project';
import { collectProjectResourceClosure } from '../domain/services/ProjectResourceImportPlanner';
import type { RehearsalBatchGridSchema } from './desktop-automation-rehearsal-api';

type Grid = z.infer<typeof RehearsalBatchGridSchema>;
type CastingAxis = Extract<Grid['axes'][number], { kind: 'casting-role' }>;
export type CastingChoice = CastingAxis['choices'][number];

/** Reuse the formal character resource closure; never infer an actor's asset
 * identity from a name or use the recipe UUID as an asset UUID. */
export function castingChoiceAssets(project: Project, choice: CastingChoice) {
  const actor = project.characters.find(candidate => candidate.id === choice.characterId);
  if (!actor || actor.appearanceStatus === 'placeholder') return { ids: [] as string[], unavailable: true };
  const closure = collectProjectResourceClosure(project, [{ kind: 'character', id: actor.id }]);
  return { ids: closure.assets.map(asset => asset.id).sort(), unavailable: !!closure.issues.length };
}

export function castingGridAlternatives(project: Project, grid: Grid) {
  return grid.axes.flatMap(axis => axis.kind === 'casting-role'
    ? axis.choices.map(choice => ({ label: axis.label, value: choice.id, ...castingChoiceAssets(project, choice) }))
    : []);
}
