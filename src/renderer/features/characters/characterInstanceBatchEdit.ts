import {
  CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE, CharacterBoneService, CharacterEndEffectorLockService, CharacterMotionService,
  characterBoneAllowsPoseTranslation, characterBonePoseValues, characterBoneProtectedPartIds,
  characterBoneRotationLimits, characterMotionValues, characterPartAppearanceValues,
  isValidFrameTime, resolveCharacterActionInstanceEdit, type Project,
} from '../../../domain';
import type { CharacterInstanceItemSelection } from '../../stores/selectionStore';
import { isIndependentMouthPart } from '../../../domain/character-bone-pose';

const PART_PROPERTIES = [
  'transform.offsetX', 'transform.offsetY', 'transform.scaleX', 'transform.scaleY',
  'transform.rotationDeg', 'opacity', 'visible',
] as const;
export type CharacterInstanceBatchProperty = typeof PART_PROPERTIES[number];

export interface CharacterInstanceBatchAddress {
  readonly shotId: string;
  readonly layerId: string;
  readonly selection: CharacterInstanceItemSelection;
  readonly timeMs: number;
  readonly autoKey: boolean;
}

interface BatchParticipant {
  readonly id: string;
  readonly values: Partial<Record<CharacterInstanceBatchProperty, number>>;
  readonly minRotation?: number;
  readonly maxRotation?: number;
}
interface BatchField {
  readonly property: CharacterInstanceBatchProperty;
  readonly value: number | null;
  readonly participants: number;
  readonly min: number;
  readonly max: number;
  readonly minDelta: number;
  readonly maxDelta: number;
}

function bounds(property: CharacterInstanceBatchProperty, target: BatchParticipant) {
  switch (property) {
    case 'opacity': case 'visible': return { min: 0, max: 1 };
    case 'transform.scaleX': case 'transform.scaleY': return { min: CHARACTER_PART_MIN_SCALE, max: CHARACTER_PART_MAX_SCALE };
    case 'transform.rotationDeg': return { min: target.minRotation ?? -180, max: target.maxRotation ?? 180 };
    default: return { min: -1_000_000, max: 1_000_000 };
  }
}

export function projectCharacterInstanceBatchTargets(project: Project, address: CharacterInstanceBatchAddress): BatchParticipant[] {
  const { shotId, layerId, selection, timeMs, autoKey } = address;
  const shot = project.shots.find(entry => entry.id === shotId);
  const layer = shot?.layers.find(entry => entry.id === layerId);
  if (!shot || !layer || layer.locked || layer.source.kind !== 'character') return [];
  if (autoKey && (timeMs < 0 || timeMs > shot.durationMs ||
      (!isValidFrameTime(timeMs) && (selection.kind === 'bone' ||
        !resolveCharacterActionInstanceEdit(project, shotId, layerId, timeMs))))) return [];
  const characterId = layer.source.characterId;
  const character = project.characters.find(entry => entry.id === characterId);
  if (character?.mode !== 'adaptive-parts') return [];
  if (selection.kind === 'bone') {
    return selection.ids.flatMap(id => {
      const bone = character.bones?.find(entry => entry.id === id);
      if (!bone) return [];
      const { 'transform.rotationDeg': rotation, 'transform.offsetX': x, 'transform.offsetY': y } =
        characterBonePoseValues(project, { shotId, layerId, boneId: id, timeMs, autoKey });
      const limits = characterBoneRotationLimits(bone);
      const baseRotation = autoKey ? layer.characterBoneBasePose?.[id]?.rotationDeg ?? 0 : 0;
      return [{ id, values: {
        'transform.rotationDeg': rotation,
        ...(characterBoneAllowsPoseTranslation(bone) ? { 'transform.offsetX': x, 'transform.offsetY': y } : {}),
      }, minRotation: (limits?.minDeg ?? -180) - baseRotation, maxRotation: (limits?.maxDeg ?? 180) - baseRotation }];
    });
  }
  const protectedParts = characterBoneProtectedPartIds(character);
  return selection.ids.flatMap(id => {
    if (protectedParts.has(id) &&
      (autoKey || selection.ids.length !== 1 || !isIndependentMouthPart(character, id))) return [];
    const frozen = layer.shotMotion?.adaptiveBasis?.parts.find(entry => entry.target.partId === id);
    if (layer.shotMotion?.adaptiveBasis ? !frozen : !character.parts.some(entry => entry.partId === id)) return [];
    const input = { shotId, layerId, partId: id, timeMs, autoKey, editScope: 'instance' as const };
    const canAuthorTransform = !(autoKey && frozen?.visible === false);
    const values = canAuthorTransform ? characterMotionValues(project, input) : {};
    const appearance = characterPartAppearanceValues(project, input);
    return [{ id, values: { ...values, opacity: appearance.opacity, visible: Number(appearance.visible) } }];
  });
}

export function projectCharacterInstanceBatchFields(project: Project, address: CharacterInstanceBatchAddress): BatchField[] {
  const targets = projectCharacterInstanceBatchTargets(project, address);
  return PART_PROPERTIES.flatMap(property => {
    const compatible = targets.flatMap(target => {
      const value = target.values[property];
      return value === undefined ? [] : [{ value, ...bounds(property, target) }];
    });
    if (compatible.length === 0) return [];
    const min = Math.max(...compatible.map(field => field.min));
    const max = Math.min(...compatible.map(field => field.max));
    if (min > max) return [];
    const first = compatible[0]!.value;
    return [{
      property, value: compatible.every(field => field.value === first) ? first : null,
      participants: compatible.length, min, max,
      minDelta: Math.max(...compatible.map(field => field.min - field.value)),
      maxDelta: Math.min(...compatible.map(field => field.max - field.value)),
    }];
  });
}

interface RequestedChange { readonly property: CharacterInstanceBatchProperty; readonly mode: 'absolute' | 'relative'; readonly value: number }

function applyCharacterInstanceBatchChanges(
  project: Project, address: CharacterInstanceBatchAddress, requested: readonly RequestedChange[],
): Project {
  if (requested.some(change => !Number.isFinite(change.value))) throw new Error('请输入有效的共同属性。');
  let candidate = project;
  const targets = projectCharacterInstanceBatchTargets(project, address);
  const { shotId, layerId, selection, timeMs, autoKey } = address;
  for (const target of targets) {
    const transform: Partial<Record<Exclude<CharacterInstanceBatchProperty, 'opacity' | 'visible'>, number>> = {};
    const appearance: { opacity?: number; visible?: boolean } = {};
    for (const { property, mode, value } of requested) {
      const before = target.values[property];
      if (before === undefined) continue;
      const next = mode === 'relative' ? before + value : value;
      if (next === before) continue;
      const limit = bounds(property, target);
      if (next < limit.min - 1e-8 || next > limit.max + 1e-8) throw new Error('共同属性超出所选部件的允许范围。');
      const bounded = Math.min(limit.max, Math.max(limit.min, next));
      if (property === 'opacity') appearance.opacity = bounded;
      else if (property === 'visible') appearance.visible = bounded === 1;
      else transform[property] = bounded;
    }
    if (selection.kind === 'bone') {
      if (Object.keys(transform).length) {
        candidate = new CharacterBoneService().applyBonePose(
          candidate, { shotId, layerId, boneId: target.id, timeMs, autoKey }, transform,
        );
      }
    } else {
      const input = { shotId, layerId, partId: target.id, timeMs, autoKey, editScope: 'instance' as const };
      const service = new CharacterMotionService();
      if (Object.keys(transform).length) candidate = service.apply(candidate, input, transform);
      if (Object.keys(appearance).length) candidate = service.editPartAppearance(candidate, { ...input, appearance });
    }
  }
  if (candidate !== project && selection.kind === 'bone' && autoKey &&
      candidate.shots.find(shot => shot.id === shotId)
        ?.layers.find(layer => layer.id === layerId)?.endEffectorLocks?.length) {
    candidate = new CharacterEndEffectorLockService().solveAtFrame(candidate, { shotId, layerId, timeMs });
  }
  // All target commands only work on the candidate. Callers publish it once;
  // if a formal service refuses a write none of the earlier targets are committed.
  return candidate;
}

export function applyCharacterInstanceBatchEdit(
  project: Project, address: CharacterInstanceBatchAddress, property: CharacterInstanceBatchProperty,
  mode: 'absolute' | 'relative', value: number,
): Project {
  return applyCharacterInstanceBatchChanges(project, address, [{ property, mode, value }]);
}

export function applyCharacterInstanceBatchMove(
  project: Project, address: CharacterInstanceBatchAddress, dx: number, dy: number,
): Project {
  return applyCharacterInstanceBatchChanges(project, address, [
    { property: 'transform.offsetX', mode: 'relative', value: dx },
    { property: 'transform.offsetY', mode: 'relative', value: dy },
  ]);
}
