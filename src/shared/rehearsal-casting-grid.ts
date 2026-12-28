import type { z } from 'zod';
import { resolveCharacterPartVisualSource, type Character, type CharacterSkin } from '../domain/models/character';
import { activeRiglessAppearance, effectiveRigGeometry, resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../domain/selectors/layerCharacterAppearance';
import { stableReceiptJson } from '../domain/scene/stable-receipt-json';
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

export type CastingSkinAxis = Extract<Grid['axes'][number], { kind: 'casting-skin' }>;
// Use the native projected Character, not the selected ID, as the
// compatibility witness. An explicit private override takes precedence.
function projectedSkinSlots(character: Character | undefined, skin: CharacterSkin) {
  const rows: unknown[] = [];
  if (skin.whole) rows.push(character?.mode === 'single-image'
    ? { assetId: character.baseAssetId, framing: character.singleImageFraming } : null);
  for (const partId of Object.keys(skin.partImages ?? {})) {
    const part = character?.mode === 'adaptive-parts' && character.parts.find(row => row.partId === partId);
    const source = part && resolveCharacterPartVisualSource(part);
    rows.push(part && source && source.kind === 'image' ? { kind: 'image', assetId: source.assetId, imageMapping: part.imageMapping } : null);
  }
  for (const expressionId of Object.keys(skin.expressionImages ?? {})) {
    const expression = character?.expressions?.find(row => row.id === expressionId);
    rows.push(expression && !expression.visualSource ? expression.assetId : null);
  }
  for (const poseId of Object.keys(skin.poseImages ?? {})) {
    const pose = character && character.mode !== 'composite' && character.mouthPoseSet?.poses.find(row => row.id === poseId);
    rows.push(pose && pose.target.kind === 'face' && pose.source.kind === 'image' ? pose.source.assetId : null);
  }
  if (skin.mouthOpenAssetId) rows.push(character && character.mode !== 'composite' && !character.mouthOpenVisualSource
    ? character.mouthOpenAssetId : null);
  return rows;
}

/** Whole-occurrence named wardrobe only. Scheduled skin changes, protected
 * layers and an actor replacement are never silently overwritten. */
export function castingSkinChoiceAssets(project: Project, axis: CastingSkinAxis, skinId: string) {
  const shot = project.shots.find(row => row.id === axis.shotId);
  const layer = shot?.layers.find(row => row.id === axis.layerId);
  const actor = project.characters.find(row => row.id === axis.characterId);
  const unavailable = { ids: [] as string[], unavailable: true };
  if (!actor || actor.mode === 'composite' || actor.appearanceStatus === 'placeholder' ||
      !layer || layer.locked || layer.source.kind !== 'character' || layer.source.characterId !== actor.id ||
      shot?.timelineEvents.some(event => event.type === 'character-skin' && event.layerId === layer.id)) return unavailable;
  if (activeRiglessAppearance(actor, layer) || actor.mode === 'adaptive-parts' &&
      (effectiveRigGeometry(actor, layer) || layer.shotMotion || shot?.timelineEvents.some(event =>
        event.layerId === layer.id && event.type === 'character-part-attachment'))) return unavailable;
  const skin = actor.skins?.find(row => row.id === skinId);
  if (!skin) return unavailable;
  const requested = [...(skin.whole ? [skin.whole] : []), ...Object.values(skin.partImages ?? {}),
    ...Object.values(skin.expressionImages ?? {}), ...Object.values(skin.poseImages ?? {}),
    ...(skin.mouthOpenAssetId ? [skin.mouthOpenAssetId] : [])];
  const selected = projectedSkinSlots(resolveLayerCharacter(project, layer, skinId), skin);
  if (!requested.length || stableReceiptJson(requested) !== stableReceiptJson(selected)) return unavailable;
  const currentSkin = resolveActiveSkinIdAtTime(actor, layer, shot!.timelineEvents, 0);
  if (currentSkin !== skinId && stableReceiptJson(selected) === stableReceiptJson(projectedSkinSlots(resolveLayerCharacter(project, layer), skin)))
    return unavailable;
  return castingChoiceAssets(project, { id: skinId, characterId: actor.id });
}

export function castingGridAlternatives(project: Project, grid: Grid) {
  return grid.axes.flatMap(axis => axis.kind === 'casting-role'
    ? axis.choices.map(choice => ({ label: axis.label, value: choice.id, ...castingChoiceAssets(project, choice) }))
    : axis.kind === 'casting-skin' ? axis.values.map(value => ({ label: axis.label, value, ...castingSkinChoiceAssets(project, axis, value) }))
    : []);
}
