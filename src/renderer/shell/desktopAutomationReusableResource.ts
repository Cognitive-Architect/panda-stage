import { ACTION_PRESET_BY_ID } from '../../domain/actions/ActionPreset';
import { actionRecipeBindingOptions, deleteActionRecipe, LayerMotionService, LayerService, saveActionRecipe, ShotService, type Project } from '../../domain';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = DesktopAutomationRendererRequest['command'];
type Placement = Extract<Command, { name: 'animation-segment.plan' | 'animation-segment.place' }>;
type Edit = Extract<Command, { name: 'animation-segment.save' | 'animation-segment.place'
  | 'shot-template.save' | 'shot-template.save-many' | 'shot-template.rename' | 'shot-template.delete'
  | 'recipe.save' | 'recipe.capture-motion' | 'recipe.rename' | 'recipe.delete' }>;
type RecipeRead = Extract<Extract<Command, { name: 'query' }>['target'], { kind: 'action-recipe' }>;

export function readDesktopActionRecipe(project: Project, input: RecipeRead) {
  const recipe = project.actionRecipes?.find(item => item.id === input.recipeId);
  if (!recipe) throw new Error('The selected recipe is not in this Project.');
  const shot = input.target ? project.shots.find(item => item.id === input.target?.shotId) : undefined;
  const layer = shot?.layers.find(item => item.id === input.target?.layerId);
  if (input.target && (!shot || !layer)) throw new Error('The selected recipe target is not in this Shot.');
  const canTarget = layer && !layer.locked && layer.id !== shot?.backgroundLayerId;
  return {
    recipe,
    motionDependencies: [...new Set(recipe.steps.flatMap(step => step.kind === 'motion' ? [step.presetId] : []))]
      .map(id => ({ id, name: project.userMotionPresets?.find(item => item.id === id)?.name ?? null })),
    ...(input.target ? { target: { ...input.target, editable: Boolean(canTarget) } } : {}),
    presetParameters: recipe.steps.flatMap(step => {
      if (step.kind !== 'preset') return [];
      const fields = ACTION_PRESET_BY_ID[step.presetId].parameterFields
        .filter(field => field.kind === 'number').map(field => field.name);
      return fields.length ? [{ stepId: step.id, fields }] : [];
    }),
    bindings: recipe.steps.flatMap(step => (step.kind === 'expression' || step.kind === 'action') ? [{
      stepId: step.id, kind: step.kind, preferredName: step.preferredName ?? null,
      ...(input.target ? { options: canTarget ? actionRecipeBindingOptions(project, input.target, step)
        .map(({ id, name }) => ({ id, name })) : [] } : {}),
    }] : []),
  };
}
const layers = new LayerService();
const motion = new LayerMotionService();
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
    case 'recipe.save': {
      const missing = command.recipe.steps.find(step => step.kind === 'motion' &&
        !project.userMotionPresets?.some(item => item.id === step.presetId));
      if (missing) throw new Error(`Recipe step ${missing.id} references a missing Motion Preset.`);
      const next = saveActionRecipe(project, command.recipe, command.replaceId);
      const existing = project.actionRecipes?.find(item => item.id === command.replaceId);
      const recipe = command.replaceId ? next.actionRecipes?.find(item => item.id === command.replaceId) : next.actionRecipes?.at(-1);
      if (!recipe) throw new Error('The saved recipe could not be resolved.');
      return { project: existing && JSON.stringify(existing) === JSON.stringify(recipe) ? project : next, value: { recipe } };
    }
    case 'recipe.capture-motion': {
      const withPreset = motion.saveUserMotionPreset(project, { ...command, name: command.title });
      const preset = withPreset.userMotionPresets?.at(-1);
      if (!preset) throw new Error('The selected Shot motion could not be captured.');
      const candidate = saveActionRecipe(withPreset, { name: command.title, steps: [
        { id: crypto.randomUUID(), kind: 'motion', offsetMs: 0, presetId: preset.id },
      ] });
      const recipe = candidate.actionRecipes?.at(-1);
      if (!recipe) throw new Error('The captured recipe could not be resolved.');
      return { project: candidate, value: { recipeId: recipe.id, presetId: preset.id,
        shotId: command.shotId, layerId: command.layerId, captured: { startMs: command.startMs, endMs: command.endMs } } };
    }
    case 'recipe.rename': {
      const recipe = project.actionRecipes?.find(item => item.id === command.recipeId);
      if (!recipe) throw new Error('The selected recipe is not in this Project.');
      const next = recipe.name === command.title ? project : saveActionRecipe(project, { name: command.title, steps: recipe.steps }, recipe.id);
      return { project: next, value: { recipeId: recipe.id, title: command.title } };
    }
    case 'recipe.delete':
      return { project: deleteActionRecipe(project, command.recipeId), value: { recipeId: command.recipeId } };
    case 'shot-template.save': {
      const staged = command.staging && shots.saveStagingTemplate(project, command.shotId, command.title, command.staging);
      const next = staged?.project ?? shots.saveShotTemplate(project, command.shotId, { name: command.title,
        includeNonDialogueAudio: command.includeNonDialogueAudio });
      const entry = next.shotTemplates?.at(-1);
      if (!entry) throw new Error('The saved Shot template could not be resolved.');
      return { project: next, value: { templateId: entry.id, shotId: command.shotId, title: entry.name, ...(staged && { staging: staged.staging }) } };
    }
    case 'shot-template.save-many': {
      let candidate = project;
      const templates = command.shots.map(({ shotId, title, includeNonDialogueAudio }) => {
        candidate = shots.saveShotTemplate(candidate, shotId, { name: title, includeNonDialogueAudio });
        const entry = candidate.shotTemplates!.at(-1)!;
        return { shotId, templateId: entry.id, title: entry.name, includeNonDialogueAudio: entry.includeNonDialogueAudio };
      });
      return { project: candidate, value: { templates } };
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
