import { ActionRecipePresetParametersSchema, ActionRecipeSchema, type ActionRecipe, type ActionRecipeStep, type ActionRecipePresetOverrides } from '../models/actionRecipe';
import { ProjectSchema, type Project } from '../models/project';
import { UserMotionPresetSchema } from '../models/userMotionPreset';
import { upsertCharacterActionEvent } from '../services/CharacterActionEventService';
import { LayerMotionService } from '../services/LayerMotionService';
import { snapToFrame } from '../timeline/frame-grid';
import { validatePresetApplication } from '../validators';
import { ACTION_PRESET_BY_ID } from './ActionPreset';
import { applyPresetEvents } from './applyPresetEvents';
import { createPresetEvents } from './createPresetEvents';

export interface ActionRecipeTarget {
  shotId: string;
  layerId: string;
  startMs: number;
}

/** A null binding explicitly skips this step for the current run. */
export type ActionRecipeBindings = Readonly<Record<string, string | null>>;

let motion: LayerMotionService | undefined;

export function saveActionRecipe(project: Project, input: Omit<ActionRecipe, 'id'>, replaceId?: string): Project {
  const recipes = project.actionRecipes ?? [];
  if (replaceId && !recipes.some(({ id }) => id === replaceId)) throw new Error('找不到要更新的配方。');
  const recipe = ActionRecipeSchema.parse({ ...input, id: replaceId ?? crypto.randomUUID() });
  return ProjectSchema.parse({ ...project, actionRecipes: replaceId
    ? recipes.map((entry) => entry.id === replaceId ? recipe : entry)
    : [...recipes, recipe] });
}

export function deleteActionRecipe(project: Project, recipeId: string): Project {
  const current = project.actionRecipes;
  if (!current?.some(recipe => recipe.id === recipeId)) return project;
  // Uses of a recipe in a Shot are baked into formal keys/events, not live references.
  return ProjectSchema.parse({ ...project, actionRecipes: current.filter(recipe => recipe.id !== recipeId) });
}

export function renameUserMotionPreset(project: Project, id: string, name: string): Project {
  const presets = project.userMotionPresets ?? [];
  const preset = presets.find((entry) => entry.id === id);
  if (!preset) throw new Error('找不到选择的运动预设。');
  const renamed = UserMotionPresetSchema.parse({ ...preset, name: name.trim() });
  if (renamed.name === preset.name) return project;
  return ProjectSchema.parse({ ...project, userMotionPresets: presets.map((entry) => entry.id === id ? renamed : entry) });
}

export function motionPresetRecipeReferences(project: Project, presetId: string) {
  return (project.actionRecipes ?? []).flatMap((recipe) => {
    const count = recipe.steps.filter((step) => step.kind === 'motion' && step.presetId === presetId).length;
    return count > 0 ? [{ id: recipe.id, name: recipe.name, count, emptyAfter: count === recipe.steps.length }] : [];
  });
}

/** Deleting a library entry never mutates animation already baked into a shot. */
export function deleteUserMotionPreset(project: Project, presetId: string, detach = false): Project {
  if (!project.userMotionPresets?.some(({ id }) => id === presetId)) return project;
  const usedBy = motionPresetRecipeReferences(project, presetId);
  if (usedBy.length && !detach) throw new Error('此预设仍被配方引用。请先确认解除引用。');
  const affected = new Map(usedBy.map((entry) => [entry.id, entry]));
  const actionRecipes = project.actionRecipes?.flatMap((recipe) => {
    const impact = affected.get(recipe.id);
    if (!impact) return [recipe];
    if (impact.emptyAfter) return [];
    return [{ ...recipe, steps: recipe.steps.filter((step) => step.kind !== 'motion' || step.presetId !== presetId) }];
  });
  return ProjectSchema.parse({
    ...project, userMotionPresets: project.userMotionPresets.filter(({ id }) => id !== presetId),
    ...(actionRecipes ? { actionRecipes } : {}),
  });
}

export function actionRecipeStepLabel(project: Project, step: ActionRecipeStep): string {
  switch (step.kind) {
    case 'preset': return ACTION_PRESET_BY_ID[step.presetId].label;
    case 'motion': return project.userMotionPresets?.find(({ id }) => id === step.presetId)?.name ?? '运动预设不可用';
    case 'action': return '角色动作';
    case 'expression': return '切换表情';
  }
}

export function actionRecipeBindingOptions(project: Project, target: Pick<ActionRecipeTarget, 'shotId' | 'layerId'>,
  step: ActionRecipeStep): readonly { id: string; name: string }[] {
  if (step.kind !== 'expression' && step.kind !== 'action') return [];
  const layer = project.shots.find(({ id }) => id === target.shotId)?.layers.find(({ id }) => id === target.layerId);
  if (layer?.source.kind !== 'character') return [];
  const characterId = layer.source.characterId;
  const character = project.characters.find(({ id }) => id === characterId);
  if (step.kind === 'action') {
    if (character?.mode !== 'adaptive-parts') return character?.actions ?? [];
    return (character.actions ?? []).filter(action =>
      !('kind' in action) || !action.instanceScope || action.instanceScope.layerId === layer.id);
  }
  if (character?.mode === 'adaptive-parts' && !character.faceBinding) return [];
  return character?.expressions ?? [];
}

/**
 * Run a reusable action independently for the explicitly selected objects.
 * The caller previews or commits the single candidate using its existing history.
 */
export function applyReusableActionBatch(
  project: Project,
  target: Pick<ActionRecipeTarget, 'shotId'>,
  layerIds: readonly string[],
  apply: (draft: Project, layerId: string) => Project,
) {
  let draft = project;
  const skipped: string[] = [];
  const shot = project.shots.find(({ id }) => id === target.shotId);
  for (const layerId of new Set(layerIds)) {
    const layer = shot?.layers.find(({ id }) => id === layerId);
    if (!layer) { skipped.push('对象已不存在。'); continue; }
    if (layer.locked || layer.id === shot?.backgroundLayerId) {
      skipped.push(`${layer.name}：${layer.locked ? '已锁定' : '背景不可应用动作'}`);
      continue;
    }
    try { draft = apply(draft, layerId); }
    catch (cause) { skipped.push(`${layer.name}：${cause instanceof Error ? cause.message : '无法应用动作。'}`); }
  }
  return { project: draft, skipped };
}

/** Computes a complete document change. The caller commits this result to its existing History once. */
/** Per-use preset overrides are validated against the actual step and never saved back to the recipe. */
function recipeStepsForUse(recipe: ActionRecipe, overrides?: ActionRecipePresetOverrides): readonly ActionRecipeStep[] {
  if (!overrides) return recipe.steps;
  for (const [id, raw] of Object.entries(overrides)) {
    const step = recipe.steps.find(item => item.id === id);
    if (!step || step.kind !== 'preset') throw new Error(`配方参数引用了未知或非预设步骤：${id}`);
    const parameters = ActionRecipePresetParametersSchema.parse(raw);
    const fields = ACTION_PRESET_BY_ID[step.presetId].parameterFields;
    for (const name of Object.keys(parameters)) {
      if (!fields.some(field => field.kind === 'number' && field.name === name)) {
        throw new Error(`该配方步骤不支持参数：${name}`);
      }
    }
  }
  return recipe.steps.map(step => step.kind === 'preset' && Object.hasOwn(overrides, step.id)
    ? { ...step, parameters: { ...step.parameters, ...overrides[step.id] } } : step);
}

export function applyActionRecipe(
  project: Project, recipeId: string, target: ActionRecipeTarget, bindings: ActionRecipeBindings,
  presetOverrides?: ActionRecipePresetOverrides,
): Project {
  const recipe = project.actionRecipes?.find(({ id }) => id === recipeId);
  const shot = project.shots.find(({ id }) => id === target.shotId);
  const layer = shot?.layers.find(({ id }) => id === target.layerId);
  if (!recipe) throw new Error('找不到选择的操作配方。');
  if (recipe.ensemble && !recipe.steps.length) throw new Error('此多人配方需要通过角色槽预演和应用。');
  if (!shot || !layer || shot.backgroundLayerId === layer.id || layer.locked) throw new Error('请选择可编辑的非背景图层。');
  if (!Number.isSafeInteger(target.startMs) || target.startMs < 0 || target.startMs > shot.durationMs) {
    throw new Error('配方起点必须在当前镜头内。');
  }

  let draft = project;
  recipeStepsForUse(recipe, presetOverrides).forEach((step, index) => {
    const binding = bindings[step.id];
    if (binding === null) return;
    const startMs = target.startMs + step.offsetMs;
    const label = actionRecipeStepLabel(project, step);
    try {
      if (startMs > shot.durationMs || ('durationMs' in step && startMs + step.durationMs > shot.durationMs)) {
        throw new Error('步骤超出当前镜头。');
      }
      if (step.kind === 'motion') {
        draft = (motion ??= new LayerMotionService()).applyUserMotionPreset(draft,
          { shotId: shot.id, layerId: layer.id, timeMs: snapToFrame(startMs) },
          step.presetId, { allowOrdinaryRoot: true });
        return;
      }
      if ((step.kind === 'expression' || step.kind === 'action') &&
        !actionRecipeBindingOptions(project, target, step).some(({ id }) => id === binding)) {
        throw new Error('请选择目标角色中的对应项，或跳过此步。');
      }
      if (step.kind === 'action') {
        draft = upsertCharacterActionEvent(draft, shot.id, layer.id, {
          actionId: binding!, startMs, endMs: startMs + step.durationMs,
        });
        return;
      }
      const presetId = step.kind === 'expression' ? 'expression-switch' : step.presetId;
      const params = step.kind === 'expression' ? { expressionId: binding } : step.parameters;
      const events = createPresetEvents(draft, shot.id, layer.id, presetId, { ...params, startMs, durationMs: step.durationMs });
      const validation = validatePresetApplication(draft, shot.id, layer.id, events);
      if (!validation.ok) throw new Error(validation.errors.join('；'));
      draft = applyPresetEvents(draft, shot.id, events);
    } catch (cause) {
      throw new Error(`第 ${index + 1} 步 · ${label}：${cause instanceof Error ? cause.message : '无法执行。'}`, { cause });
    }
  });
  return draft;
}
