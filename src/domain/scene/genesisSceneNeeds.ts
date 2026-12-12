import { SHOT_MIN_DURATION_MS } from '../constants';
import type { Project } from '../models/project';
import { type GenesisActorInput, GENESIS_ACTOR_COLORS } from '../services/GenesisActorService';
import { findSceneTemplate, templateSceneSlots } from './templateScene';
import type { ScenePlanOverrides } from './scenePlanner';
import { normalizeSceneResourceName, resolveBackgroundMatch, resolveCharacterMatch, resolvePropMatch } from './sceneResolver';
import { parseScriptSceneInput, SCRIPT_NARRATOR_KEYWORD } from './scriptPerformanceInput';

export const GENESIS_BACKGROUNDS = ['排练室', '草地', '夜色'] as const;
export const GENESIS_PROPS = ['圆凳', '方箱'] as const;
export type GenesisSceneryName = (typeof GENESIS_BACKGROUNDS)[number] | (typeof GENESIS_PROPS)[number];

export type GenesisSceneNeed =
  | { kind: 'actor'; actor: GenesisActorInput }
  | { kind: 'background' | 'prop'; name: GenesisSceneryName };

/** Collect requested resources from usable scene blocks before matching
 * dialogue speakers. Speech alone never invents or stages a character. */
export function collectGenesisSceneNeeds(
  project: Project, script: string, overrides: ScenePlanOverrides = {}, defaultDurationMs?: number,
  retainInvalidHeaderDrafts = false,
): GenesisSceneNeed[] {
  const roles = new Map<string, GenesisActorInput>();
  const scenery = new Map<string, Extract<GenesisSceneNeed, { kind: 'background' | 'prop' }>>();
  const names = new Set(project.shots.map(shot => normalizeSceneResourceName(shot.name)));
  const { blocks } = parseScriptSceneInput(script, { defaultDurationMs, retainInvalidHeaderDrafts });
  for (const block of blocks) {
    if (block.invalidHeader) continue;
    const choice = overrides[block.index];
    const name = normalizeSceneResourceName(choice?.shotName ?? block.shotName);
    const template = findSceneTemplate(project, block, choice);
    if ((block.templateName || choice?.templateId) && !template) continue;
    const inheritedSlots = template && templateSceneSlots(template.snapshot);
    const duration = choice?.durationMs ?? (template && !block.durationExplicit ? template.snapshot.durationMs : block.durationMs);
    if (choice?.included === false || !name || names.has(name) ||
      !Number.isSafeInteger(duration) || duration < SHOT_MIN_DURATION_MS) continue;
    names.add(name);
    for (const slot of block.cast) {
      const key = normalizeSceneResourceName(slot.name);
      if (roles.has(key) || key === SCRIPT_NARRATOR_KEYWORD || choice?.cast?.[slot.index + (inheritedSlots?.cast.length ?? 0)] !== undefined ||
        slot.name.length > 100 || resolveCharacterMatch(project, slot.index, slot.name, slot.expressionName).status !== 'missing') continue;
      roles.set(key, {
        name: slot.name, template: slot.genesisTemplate ?? 'rig',
        color: GENESIS_ACTOR_COLORS[roles.size % GENESIS_ACTOR_COLORS.length]!, placeholder: true,
      });
    }
    const background = GENESIS_BACKGROUNDS.find(entry => normalizeSceneResourceName(block.backgroundName ?? '') === entry);
    if (background && choice?.background === undefined &&
      resolveBackgroundMatch(project, block.backgroundName).status === 'missing') {
      scenery.set(background, { kind: 'background', name: background });
    }
    for (const slot of block.props) {
      const prop = GENESIS_PROPS.find(entry => normalizeSceneResourceName(slot.name) === entry);
      if (prop && choice?.props?.[slot.index + (inheritedSlots?.props.length ?? 0)] === undefined &&
        resolvePropMatch(project, slot.index, slot.name).status === 'missing') {
        scenery.set(prop, { kind: 'prop', name: prop });
      }
    }
  }
  return [...Array.from(roles.values(), actor => ({ kind: 'actor' as const, actor })), ...scenery.values()];
}
