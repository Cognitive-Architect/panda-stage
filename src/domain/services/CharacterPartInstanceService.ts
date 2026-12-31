import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import {
  characterBoneProtectedPartIds, evaluateCharacterBonePose, isIndependentMouthPart, resolveCharacterBoneTree,
} from '../character-bone-pose';
import {
  characterPartInstanceAlignment, characterPartInstanceBase, characterPartInstanceSourceBounds,
  characterPartSourcePointFromCharacter, characterPartVisibleBoundsInSource,
  isCharacterPartInstanceSourceAvailable, NEUTRAL_PART_INSTANCE_ADJUSTMENT,
} from '../character-part-instance';
import { measuredPartSourceBounds, type CharacterPartSourceBounds } from '../geometry/characterPartLayout';
import {
  CharacterPartVisualSourceSchema,
  type CharacterPartVisualSource,
} from '../models/character';
import {
  CharacterPartInstanceAdjustmentSchema, CharacterPartInstanceVisualSchema,
  type CharacterPartInstanceAdjustment, type CharacterPartInstanceOverride, type CharacterPartInstanceVisual, type Layer,
} from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { replacementKeepsSkin } from '../character-part-instance-deformation';

export interface CharacterPartInstanceTarget {
  shotId: string;
  layerId: string;
  partId: string;
}
export interface CharacterPartInstanceReplaceInput extends CharacterPartInstanceTarget {
  source: CharacterPartVisualSource;
  sizeMode?: 'fit' | 'original';
  /** Optional decoded bitmap bounds in actual bitmap pixels. */
  visibleBounds?: CharacterPartSourceBounds;
  originalVisibleBounds?: CharacterPartSourceBounds;
  /** Optional explicit grip/registration anchors in source pixel space. */
  anchors?: {
    readonly original: { readonly x: number; readonly y: number };
    readonly replacement: { readonly x: number; readonly y: number };
  };
  allowRigidFallback?: boolean;
}

export class CharacterPartRigidFallbackRequired extends Error {
  constructor() {
    super('这个素材不能沿用当前蒙皮。改用现有刚性骨骼绑定？');
    this.name = 'CharacterPartRigidFallbackRequired';
  }
}

function requireTarget(project: Project, { shotId, layerId, partId }: CharacterPartInstanceTarget) {
  const shot = project.shots.find(entry => entry.id === shotId);
  const layer = shot?.layers.find(entry => entry.id === layerId);
  if (!shot || !layer || layer.source.kind !== 'character') throw new Error('请选择当前镜头的角色部件。');
  const characterId = layer.source.characterId;
  const raw = project.characters.find(entry => entry.id === characterId);
  if (raw?.mode !== 'adaptive-parts') throw new Error('请选择分件角色。');
  const character = resolveEffectiveRig(raw, layer);
  if (activeRiglessAppearance(character, layer)) throw new Error('此出场暂用整图，恢复骨骼后可编辑部件。');
  const base = characterPartInstanceBase(project, layer, character, partId);
  if (!base) throw new Error('当前角色实例已没有此部件。');
  return { shot, layer, character, base };
}

export function characterPartInstanceBaseVisualSource(
  project: Project, target: CharacterPartInstanceTarget,
): CharacterPartVisualSource {
  return requireTarget(project, target).base.source;
}

function writeOverride(project: Project, shot: Shot, layer: Layer, partId: string, value: CharacterPartInstanceOverride): Project {
  const current = layer.characterPartOverrides?.[partId];
  const nextValue = {
    ...(value.visual === undefined ? {} : { visual: value.visual }),
    ...(value.adjustment === undefined ? {} : { adjustment: value.adjustment }),
    ...(value.opacity === undefined ? {} : { opacity: value.opacity }),
    ...(value.visible === undefined ? {} : { visible: value.visible }),
  };
  const next: CharacterPartInstanceOverride | undefined = Object.keys(nextValue).length ? nextValue : undefined;
  if (JSON.stringify(current?.visual) === JSON.stringify(next?.visual) &&
      JSON.stringify(current?.adjustment) === JSON.stringify(next?.adjustment) &&
      current?.opacity === next?.opacity && current?.visible === next?.visible) return project;
  const overrides = { ...layer.characterPartOverrides };
  if (next) overrides[partId] = next;
  else delete overrides[partId];
  const nextLayer = { ...layer };
  if (Object.keys(overrides).length) nextLayer.characterPartOverrides = overrides;
  else delete nextLayer.characterPartOverrides;
  return {
    ...project, updatedAt: new Date().toISOString(),
    shots: project.shots.map(entry => entry.id === shot.id
      ? { ...entry, layers: entry.layers.map(candidate => candidate.id === layer.id ? nextLayer : candidate) }
      : entry),
  };
}

type PlanReplacementResult = {
  visual: CharacterPartInstanceVisual;
  effectiveAnchors: { original: { x: number; y: number }; replacement: { x: number; y: number } };
};

export class CharacterPartInstanceService {
  replace(project: Project, input: CharacterPartInstanceReplaceInput): Project {
    const target = requireTarget(project, input);
    const visual = this.planTargetReplacement(project, input, target).visual;
    const { shot, layer, base } = target;
    const current = layer.characterPartOverrides?.[input.partId];
    return writeOverride(project, shot, layer, input.partId, {
      ...current,
      visual: JSON.stringify(visual.source) === JSON.stringify(base.source) ? undefined : visual,
    });
  }

  /** A formal replacement source, distinct from inheritance even if it currently looks identical. */
  planReplacement(project: Project, input: CharacterPartInstanceReplaceInput): CharacterPartInstanceVisual {
    return this.planTargetReplacement(project, input, requireTarget(project, input)).visual;
  }

  /** Same plan as `planReplacement`, plus the exact anchors used (including joint/visible defaults). */
  planReplacementWithAnchors(project: Project, input: CharacterPartInstanceReplaceInput): PlanReplacementResult {
    return this.planTargetReplacement(project, input, requireTarget(project, input));
  }

  private planTargetReplacement(
    project: Project,
    input: CharacterPartInstanceReplaceInput,
    { layer, character, base }: ReturnType<typeof requireTarget>,
  ): PlanReplacementResult {
    if (layer.locked) throw new Error('角色图层已锁定。');
    if (characterBoneProtectedPartIds(character).has(input.partId)) {
      throw new Error('此部件由角色表情、口型或随头控制，请在角色工作台编辑。');
    }
    const source = CharacterPartVisualSourceSchema.parse(input.source);
    if (!isCharacterPartInstanceSourceAvailable(project, source)) throw new Error('这个素材不能用于角色部件。');
    const originalBounds = characterPartInstanceSourceBounds(project, input.partId, base.source);
    const replacementBounds = characterPartInstanceSourceBounds(project, input.partId, source);
    if (!originalBounds || !replacementBounds) throw new Error('无法读取部件或新素材的有效尺寸。');

    if (JSON.stringify(source) === JSON.stringify(base.source)) {
      const center = { x: originalBounds.x + originalBounds.width / 2, y: originalBounds.y + originalBounds.height / 2 };
      return {
        visual: { source, alignment: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } },
        effectiveAnchors: { original: center, replacement: center },
      };
    }
    const tree = resolveCharacterBoneTree(character);
    const boneId = tree.ok ? tree.boneByPart.get(input.partId) : undefined;
    const skinned = character.vectorSkins?.some(entry => entry.partId === input.partId);
    const rigid = !!skinned && !replacementKeepsSkin(project, character, input.partId, base.source, source);
    if (rigid && !boneId) throw new Error('新素材与原蒙皮不兼容，且没有可用的刚性绑定。请保留原件或在专业装配中处理。');
    if (rigid && !input.allowRigidFallback) throw new CharacterPartRigidFallbackRequired();

    // Isolated FLA images often share a full transparent pose canvas. A
    // frozen clip may use a different image, so check the exact base pixels.
    const original = !input.originalVisibleBounds && base.source.kind === 'image'
      ? character.parts.find(part => part.partId === input.partId) : undefined;
    const recorded = original?.source.kind === 'source-instance' && original.source.semanticBounds
      ? measuredPartSourceBounds(project, { ...original, visualSource: base.source }) : undefined;
    const oldVisible = recorded ?? characterPartVisibleBoundsInSource(base.source, input.originalVisibleBounds, originalBounds);
    const newVisible = characterPartVisibleBoundsInSource(source, input.visibleBounds, replacementBounds);
    const bone = boneId ? evaluateCharacterBonePose({ character, values: [] }).get(boneId) : undefined;
    const oldBoneAnchor = bone ? characterPartSourcePointFromCharacter(base.transform, { x: bone.restWorld.tx, y: bone.restWorld.ty }) : undefined;
    // Two whole Graphics carry formal registration in source-coordinate origin.
    // Other replacements have no proven registration: keep the old joint at
    // its normalized relative point when one exists, otherwise align centers.
    const registeredGraphic = base.source.kind === 'fla-graphic' && source.kind === 'fla-graphic' &&
      !base.source.nodePath && !base.source.regionRef && !base.source.regionVector &&
      !source.nodePath && !source.regionRef && !source.regionVector;
    const defaultAnchors = registeredGraphic ? {
      original: { x: 0, y: 0 }, replacement: { x: 0, y: 0 },
    } : oldBoneAnchor ? {
      original: oldBoneAnchor,
      replacement: {
        x: newVisible.x + (oldBoneAnchor.x - oldVisible.x) / oldVisible.width * newVisible.width,
        y: newVisible.y + (oldBoneAnchor.y - oldVisible.y) / oldVisible.height * newVisible.height,
      },
    } : {
      original: { x: oldVisible.x + oldVisible.width / 2, y: oldVisible.y + oldVisible.height / 2 },
      replacement: { x: newVisible.x + newVisible.width / 2, y: newVisible.y + newVisible.height / 2 },
    };
    const anchors = input.anchors ?? defaultAnchors;
    return {
      visual: CharacterPartInstanceVisualSchema.parse({
        source, alignment: characterPartInstanceAlignment({
          originalBounds: oldVisible, replacementBounds: newVisible, sizeMode: input.sizeMode ?? 'fit', anchors,
        }),
        ...(rigid ? { deformation: 'rigid' } : {}),
      }),
      effectiveAnchors: anchors,
    };
  }

  /** Trial only: reflect the same inherited rigid image about its recorded crop center.
   * The caller must not save this draft as a permanent mirror policy: base and
   * animated flip controls can change again independently. */
  previewInheritedRigidReflection(project: Project, target: CharacterPartInstanceTarget): Project {
    const { shot, layer, character, base } = requireTarget(project, target);
    const id = target.partId;
    if (base.source.kind !== 'image' || characterBoneProtectedPartIds(character).has(id) ||
        character.vectorSkins?.some(skin => skin.partId === id) || character.bitmapSkins?.some(skin => skin.partId === id) ||
        layer.characterPartOverrides?.[id] || character.borrowedRig || layer.characterAppearance ||
        character.defaultSkinId || shot.timelineEvents.some(event => event.layerId === layer.id &&
          (event.type === 'character-skin' || event.type === 'character-part-attachment'))) {
      throw new Error('此部件含原有修正、换装、附件、蒙皮或头部控制，请逐项手调。');
    }
    const bounds = characterPartInstanceSourceBounds(project, id, base.source);
    if (!bounds) throw new Error('缺少原件裁切中心。');
    const visual = CharacterPartInstanceVisualSchema.parse({ source: base.source,
      alignment: { a: -1, b: 0, c: 0, d: 1, tx: 2 * bounds.x + bounds.width, ty: 0 } });
    return writeOverride(project, shot, layer, id, { visual });
  }

  restore(project: Project, target: CharacterPartInstanceTarget): Project {
    const { shot, layer } = requireTarget(project, target);
    if (layer.locked) throw new Error('角色图层已锁定。');
    return writeOverride(project, shot, layer, target.partId, { ...layer.characterPartOverrides?.[target.partId], visual: undefined });
  }

  setAdjustment(project: Project, target: CharacterPartInstanceTarget, next: CharacterPartInstanceAdjustment): Project {
    const { shot, layer, character } = requireTarget(project, target);
    if (layer.locked) throw new Error('角色图层已锁定。');
    if (characterBoneProtectedPartIds(character).has(target.partId) && !isIndependentMouthPart(character, target.partId)) {
      throw new Error('此部件由角色表情、口型或随头控制。');
    }
    const adjustment = CharacterPartInstanceAdjustmentSchema.parse(next);
    return writeOverride(project, shot, layer, target.partId, {
      ...layer.characterPartOverrides?.[target.partId],
      adjustment: Object.keys(NEUTRAL_PART_INSTANCE_ADJUSTMENT).some(key => {
        const property = key as keyof CharacterPartInstanceAdjustment;
        return adjustment[property] !== NEUTRAL_PART_INSTANCE_ADJUSTMENT[property];
      }) ? adjustment : undefined,
    });
  }

  setAppearance(
    project: Project,
    target: CharacterPartInstanceTarget,
    changes: Pick<CharacterPartInstanceOverride, 'opacity' | 'visible'>,
  ): Project {
    const { shot, layer, character, base } = requireTarget(project, target);
    if (layer.locked) throw new Error('角色图层已锁定。');
    if (characterBoneProtectedPartIds(character).has(target.partId) && !isIndependentMouthPart(character, target.partId)) {
      throw new Error('此部件由角色表情、口型或随头控制。');
    }
    const current = layer.characterPartOverrides?.[target.partId];
    const next = { ...current, ...changes };
    if (next.opacity !== undefined && (!Number.isFinite(next.opacity) || next.opacity < 0 || next.opacity > 1)) {
      throw new Error('不透明度应在 0%～100% 之间。');
    }
    if (next.visible !== undefined && typeof next.visible !== 'boolean') throw new Error('请选择显示或隐藏。');
    return writeOverride(project, shot, layer, target.partId, {
      ...next,
      opacity: next.opacity === 1 ? undefined : next.opacity,
      visible: next.visible === base.visible ? undefined : next.visible,
    });
  }

}
