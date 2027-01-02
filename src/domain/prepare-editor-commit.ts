import { ProjectSchema, tryParseProjectEdit, type Project } from './models/project';
import { shareValidatedShotInputs } from './validated-shot-sharing';
import { followEffectCues } from './services/EffectCueService';
import { guardFinalShots } from './services/ShotFinalService';
import { preserveShotTakes } from './services/ShotTakeService';
import { reconcileSharedSceneLocalOverrides } from './services/SharedSceneService';
import { reconcileFlaGraphicLayerOverrides } from './reconcile-fla-graphic-overrides';

/** Identical canonicalization and final-shot guards for both formal edit entry points. */
export function prepareEditorCommit(previous: Project, rawProject: Project): Project {
  rawProject = followEffectCues(previous, rawProject);
  const local = tryParseProjectEdit(previous, rawProject);
  const parsedProject = local ?? ProjectSchema.parse(rawProject);
  if (previous.id !== parsedProject.id) throw Error('Editor project identity mismatch: ' + previous.id + ' !== ' + parsedProject.id + '.');
  // Validated immutable catalogs that the domain transform did not replace
  // keep their original identity across motion-only commits and History.
  // Changed catalogs and all untrusted data keep the parsed canonical form.
  const canonical = {
    ...parsedProject,
    shots: local?.shots ?? shareValidatedShotInputs(previous, rawProject, parsedProject),
    assets: rawProject.assets === previous.assets ? previous.assets : parsedProject.assets,
    animations: rawProject.animations === previous.animations ? previous.animations : parsedProject.animations,
    characters: rawProject.characters === previous.characters ? previous.characters : parsedProject.characters,
  };
  const project = preserveShotTakes(previous, reconcileSharedSceneLocalOverrides(
    previous,
    reconcileFlaGraphicLayerOverrides(previous, canonical),
  ));
  guardFinalShots(previous, project);
  return project;
}
