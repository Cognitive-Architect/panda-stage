import {
  characterBoneProtectedPartIds, evaluateCharacterBonePose, resolveCharacterBoneTree,
} from '../character-bone-pose';
import {
  characterPartInstanceAlignment, characterPartInstanceBase, characterPartInstanceSourceBounds,
  characterPartSourcePointFromCharacter, characterPartVisibleBoundsInSource,
  isCharacterPartInstanceSourceAvailable, NEUTRAL_PART_INSTANCE_ADJUSTMENT,
} from '../character-part-instance';
import { evaluateVectorSkinDeformation } from '../character-vector-skin';
import type { EvaluatedFlaGraphicNode, EvaluatedFlaGraphicVisual } from '../evaluate-fla-graphic';
import { hasFlaGraphicTemporalPlayback } from '../evaluate-shot-at-time';
import type { CharacterPartSourceBounds } from '../geometry/characterPartLayout';
import { isFlaGraphicDefinition } from '../models/animation';
import {
  CharacterPartVisualSourceSchema,
  type AdaptivePartsCharacter, type CharacterPartVisualSource,
} from '../models/character';
import {
  CharacterPartInstanceAdjustmentSchema, CharacterPartInstanceVisualSchema,
  type CharacterPartInstanceAdjustment, type CharacterPartInstanceOverride, type CharacterPartInstanceVisual, type Layer,
} from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { characterPartSkinSourceVisual } from './CharacterVectorSkinService';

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
  const character = project.characters.find(entry => entry.id === characterId);
  if (character?.mode !== 'adaptive-parts') throw new Error('请选择分件角色。');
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

function anchorGeometry(visual: EvaluatedFlaGraphicVisual) {
  const visit = (nodes: readonly EvaluatedFlaGraphicNode[]): unknown[] => nodes.flatMap(node => {
    if (!node.renderable) return [];
    if (node.children.length) return visit(node.children);
    const vectors = node.vectorVisual;
    return vectors ? [{
      path: node.path,
      sourceAddress: node.source.sourceAddress,
      regions: vectors.regions.map(region => ({
        ref: region.regionRef, source: region.sourceShapeRef, contours: region.contours,
        strokes: region.strokes.map(stroke => ({ closed: stroke.closed, commands: stroke.commands })),
      })),
      residue: vectors.residueStrokes?.map(stroke => ({ closed: stroke.closed, commands: stroke.commands })),
    }] : [];
  });
  return JSON.stringify(visual.layers?.flatMap(layer => visit(layer.nodes)) ?? []);
}

function replacementKeepsSkin(
  project: Project, character: AdaptivePartsCharacter, partId: string,
  original: CharacterPartVisualSource, replacement: CharacterPartVisualSource,
): boolean {
  if (original.kind !== 'fla-graphic' || replacement.kind !== 'fla-graphic') return false;
  const skin = character.vectorSkins?.find(entry => entry.partId === partId);
  if (!skin) return false;
  const tree = resolveCharacterBoneTree(character);
  if (!tree.ok || skin.boneIds.some(id => !tree.byId.has(id))) return false;
  // Affinity of anchors is not implied by equal width or path count. For
  // temporally changing whole Graphics we require the same Definition; a
  // different single-frame or pinned Graphic can prove a stable mapping.
  if (original.animationId !== replacement.animationId) {
    for (const source of [original, replacement]) {
      const definition = project.animations.find(item => item.id === source.animationId);
      if (!definition || !isFlaGraphicDefinition(definition) ||
          (!source.nodePath && hasFlaGraphicTemporalPlayback(definition))) return false;
    }
  }
  const oldVisual = characterPartSkinSourceVisual(project, original);
  const newVisual = characterPartSkinSourceVisual(project, replacement);
  if (!oldVisual || !newVisual || anchorGeometry(oldVisual) !== anchorGeometry(newVisual)) return false;
  const identity = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  const probe = evaluateVectorSkinDeformation({
    visual: newVisual,
    posedClipTransform: identity,
    restCharacterTransform: identity,
    clipDeltas: new Map(),
    skin,
    boneSegments: new Map(skin.boneIds.map(id => [id, { boneId: id, head: { x: 0, y: 0 }, tail: { x: 0, y: 0 } }])),
  });
  return probe.ok && probe.anchorCount > 0;
}

export class CharacterPartInstanceService {
  replace(project: Project, input: CharacterPartInstanceReplaceInput): Project {
    const target = requireTarget(project, input);
    const visual = this.planTargetReplacement(project, input, target);
    const { shot, layer, base } = target;
    const current = layer.characterPartOverrides?.[input.partId];
    return writeOverride(project, shot, layer, input.partId, {
      ...current,
      visual: JSON.stringify(visual.source) === JSON.stringify(base.source) ? undefined : visual,
    });
  }

  /** A formal replacement source, distinct from inheritance even if it currently looks identical. */
  planReplacement(project: Project, input: CharacterPartInstanceReplaceInput): CharacterPartInstanceVisual {
    return this.planTargetReplacement(project, input, requireTarget(project, input));
  }

  private planTargetReplacement(
    project: Project,
    input: CharacterPartInstanceReplaceInput,
    { layer, character, base }: ReturnType<typeof requireTarget>,
  ): CharacterPartInstanceVisual {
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
      return { source, alignment: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } };
    }
    const tree = resolveCharacterBoneTree(character);
    const boneId = tree.ok ? tree.boneByPart.get(input.partId) : undefined;
    const skinned = character.vectorSkins?.some(entry => entry.partId === input.partId);
    const rigid = !!skinned && !replacementKeepsSkin(project, character, input.partId, base.source, source);
    if (rigid && !boneId) throw new Error('新素材与原蒙皮不兼容，且没有可用的刚性绑定。请保留原件或在专业装配中处理。');
    if (rigid && !input.allowRigidFallback) throw new CharacterPartRigidFallbackRequired();

    const oldVisible = characterPartVisibleBoundsInSource(base.source, input.originalVisibleBounds, originalBounds);
    const newVisible = characterPartVisibleBoundsInSource(source, input.visibleBounds, replacementBounds);
    const bone = boneId ? evaluateCharacterBonePose({ character, values: [] }).get(boneId) : undefined;
    const oldBoneAnchor = bone ? characterPartSourcePointFromCharacter(base.transform, { x: bone.restWorld.tx, y: bone.restWorld.ty }) : undefined;
    // Two whole Graphics carry formal registration in source-coordinate origin.
    // Other replacements have no proven registration: keep the old joint at
    // its normalized relative point when one exists, otherwise align centers.
    const registeredGraphic = base.source.kind === 'fla-graphic' && source.kind === 'fla-graphic' &&
      !base.source.nodePath && !base.source.regionRef && !base.source.regionVector &&
      !source.nodePath && !source.regionRef && !source.regionVector;
    const anchors = registeredGraphic ? {
      original: { x: 0, y: 0 }, replacement: { x: 0, y: 0 },
    } : oldBoneAnchor ? {
      original: oldBoneAnchor,
      replacement: {
        x: newVisible.x + (oldBoneAnchor.x - oldVisible.x) / oldVisible.width * newVisible.width,
        y: newVisible.y + (oldBoneAnchor.y - oldVisible.y) / oldVisible.height * newVisible.height,
      },
    } : undefined;
    return CharacterPartInstanceVisualSchema.parse({
      source, alignment: characterPartInstanceAlignment({
        originalBounds: oldVisible, replacementBounds: newVisible, sizeMode: input.sizeMode ?? 'fit', anchors,
      }),
      ...(rigid ? { deformation: 'rigid' } : {}),
    });
  }

  restore(project: Project, target: CharacterPartInstanceTarget): Project {
    const { shot, layer } = requireTarget(project, target);
    if (layer.locked) throw new Error('角色图层已锁定。');
    return writeOverride(project, shot, layer, target.partId, { ...layer.characterPartOverrides?.[target.partId], visual: undefined });
  }

  setAdjustment(project: Project, target: CharacterPartInstanceTarget, next: CharacterPartInstanceAdjustment): Project {
    const { shot, layer, character } = requireTarget(project, target);
    if (layer.locked) throw new Error('角色图层已锁定。');
    if (characterBoneProtectedPartIds(character).has(target.partId)) {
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
    if (characterBoneProtectedPartIds(character).has(target.partId)) {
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
