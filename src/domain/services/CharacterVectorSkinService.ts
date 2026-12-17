import { multiplyAffineMatrices } from '../../shared/affine-matrix';
import { VectorSkinAnchorEditSchema, VectorSkinBrushStrokeSchema, type VectorSkinAnchorEdit, type VectorSkinBrushStroke } from '../models/vectorSkinBrush';
import { characterPartSkinDefinition, characterPartSkinSourceVisual } from '../character-part-instance-deformation';
import {
  characterBoneProtectedPartIds,
  evaluateCharacterBonePose,
  resolveCharacterBoneTree,
} from '../character-bone-pose';
import {
  evaluateVectorSkinDeformation,
  autoVectorSkinInfluences,
  listVectorSkinEditableAnchors,
  indexVectorSkinAnchorLanes,
  resolveVectorSkinAnchorMatches,
  normalizeVectorSkinInfluences,
  vectorSkinAnchorWeightsMap,
  vectorSkinBoneRestSegments,
  vectorSkinLaneKey,
  vectorSkinSegmentDistanceSquared,
  type CharacterVectorSkinFallbackCode,
  type VectorSkinEditableAnchor,
  type VectorSkinInfluence,
} from '../character-vector-skin';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import {
  AdaptivePartsCharacterSchema,
  CHARACTER_VECTOR_SKIN_MAX_COUNT,
  CHARACTER_VECTOR_SKIN_MAX_ANCHOR_OVERRIDES,
  CHARACTER_VECTOR_SKIN_MAX_BONES,
  CHARACTER_VECTOR_SKIN_MAX_INFLUENCES,
  CharacterVectorSkinSchema,
  resolveCharacterPartVisualSource,
  type AdaptivePartsCharacter,
  type CharacterPart,
  type CharacterVectorSkin,
} from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { resolveLayerVisualParts, type LayerVisualPartVectorSkinStatus } from '../selectors/visualParts';
import { isValidFrameTime } from '../timeline/frame-grid';

/**
 * Two-Bone vector skin authoring/read service (#1459). Mutations return one
 * Project produced through `ProjectSchema.parse`, so the caller records exactly
 * one undo per confirmed action. Drafts live in React state only.
 */

export interface CharacterVectorSkinCreateInput {
  readonly partId: string;
  /** Exactly two distinct Bones of the same Character Bone tree. */
  readonly boneIds: readonly string[];
}

export interface CharacterVectorSkinStatusRow {
  readonly skin: CharacterVectorSkin;
  readonly partId: string;
  readonly partName: string;
  readonly boneNames: readonly string[];
  readonly status?: LayerVisualPartVectorSkinStatus;
  /** True when no keyed or static instance pose can deform this Layer yet. */
  readonly requiresAnimationClip: boolean;
}

const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } as const;

export function characterVectorSkinFallbackText(code: CharacterVectorSkinFallbackCode): string {
  switch (code) {
    case 'missing-bone':
      return '蒙皮引用的骨骼缺失，已按原样显示。';
    case 'missing-part':
      return '绑定部件不在当前动作中，已按原样显示。';
    case 'not-vector-content':
      return '该部件不是可编辑矢量路径，已按原样显示。';
    case 'mixed-content':
      return '该元件混有位图或文字，当前只支持纯矢量蒙皮，已按原样显示。';
    case 'clip-path':
      return '该元件带裁剪路径，首版蒙皮不支持，已按原样显示。';
    case 'non-solid-style':
      return '该元件含渐变或图案填充，首版蒙皮不支持，已按原样显示。';
    case 'too-many-anchors':
      return '该元件锚点过多，超出小样上限，已按原样显示。';
    case 'degenerate-transform':
      return '该帧变换不可逆，蒙皮已跳过，按原样显示。';
    case 'protected-part':
      return '该部件由脸部、口型或随头系统控制，蒙皮暂不参与变形。';
  }
}

function adaptiveCharacter(project: Project, characterId: string): AdaptivePartsCharacter {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('请选择分件角色。');
  }
  return character;
}

function replaceCharacter(
  project: Project,
  character: AdaptivePartsCharacter,
  next: AdaptivePartsCharacter,
): Project {
  const validated = AdaptivePartsCharacterSchema.parse(next);
  return ProjectSchema.parse({
    ...project,
    updatedAt: new Date().toISOString(),
    characters: project.characters.map((candidate) =>
      candidate.id === character.id ? validated : candidate),
  });
}

function partDisplayName(part: CharacterPart, index: number): string {
  return part.displayName?.trim() || `部件 ${index + 1}`;
}

function boneDisplayName(character: AdaptivePartsCharacter, boneId: string): string {
  const tree = resolveCharacterBoneTree(character);
  const order = tree.ok ? tree.order : [];
  const bone = tree.ok ? tree.byId.get(boneId) : undefined;
  const index = order.indexOf(boneId);
  return bone?.name?.trim() || `骨骼 ${Math.max(0, index) + 1}`;
}

function partVectorVisual(
  project: Project,
  part: CharacterPart,
  skin: CharacterVectorSkin,
  visual = characterPartSkinSourceVisual(project, resolveCharacterPartVisualSource(part)),
): ReturnType<typeof evaluateVectorSkinDeformation> {
  if (!visual) return { ok: false, code: 'not-vector-content' };
  return evaluateVectorSkinDeformation({
    visual,
    posedClipTransform: IDENTITY,
    restCharacterTransform: IDENTITY,
    clipDeltas: new Map(),
    skin,
    // The rest probe never reaches deformation; these only satisfy the Bone check.
    boneSegments: new Map(skin.boneIds.map((boneId) => [boneId, {
      boneId,
      head: { x: 0, y: 0 },
      tail: { x: 0, y: 0 },
    }])),
    overrides: new Map(),
  });
}

function writeWeights(project: Project, character: AdaptivePartsCharacter, skin: CharacterVectorSkin, anchors: readonly VectorSkinEditableAnchor[],
  edits: readonly { anchor: VectorSkinEditableAnchor; weights: readonly VectorSkinInfluence[] }[]) {
  const touched = new Set(edits.map(row => row.anchor.key));
  const remap = resolveVectorSkinAnchorMatches(skin, anchors);
  const kept = (skin.anchorWeights ?? []).flatMap((previous, index) => {
    const mapped = remap.get(index);
    if (!mapped) return [previous];
    return touched.has(mapped.key) ? [] : [{ ...previous, anchorKey: mapped.key, address: mapped.address }];
  });
  const next = edits.map(({ anchor, weights }) =>
    ({ anchorKey: anchor.key, address: anchor.address, weights: [...weights], ...(weights.length ? {} : { unbound: true as const }) }));
  if (kept.length + next.length > CHARACTER_VECTOR_SKIN_MAX_ANCHOR_OVERRIDES)
    throw new Error('改动覆盖了过多锚点。请缩小半径，或拆分绘图部件。');
  const anchorWeights = [...kept, ...next];
  return { project: replaceCharacter(project, character, { ...character, vectorSkins: character.vectorSkins!.map(row =>
    row.id === skin.id ? { ...skin, anchorWeights } : row) }), changedAnchors: next.length };
}

function smoothNeighbors(anchor: VectorSkinEditableAnchor, lanes: ReadonlyMap<string, readonly VectorSkinEditableAnchor[]>) {
  const lane = lanes.get(vectorSkinLaneKey(anchor.address)) ?? [];
  // A duplicated closing point has the same two neighbors as the opening point.
  const length = lane.length - (lane[0]?.seamPeerKey ? 1 : 0);
  if (length <= 1) return [];
  const index = anchor.address.anchorIndex % length;
  const neighbors = [index - 1, index + 1].map(i => {
    const at = anchor.closedLane ? (i + length) % length : i;
    return lane[at];
  }).filter(row => row !== undefined);
  return [...new Set(neighbors)];
}

export class CharacterVectorSkinService {
  private readonly createId: () => string;

  constructor(options: { createId?: () => string } = {}) {
    this.createId = options.createId ?? (() => crypto.randomUUID());
  }

  create(
    project: Project,
    characterId: string,
    input: CharacterVectorSkinCreateInput,
  ): Project {
    const character = adaptiveCharacter(project, characterId);
    const partIndex = character.parts.findIndex((part) => part.partId === input.partId);
    if (partIndex < 0) throw new Error('未找到要蒙皮的部件。');
    const part = character.parts[partIndex]!;
    if (!part.visible) throw new Error('隐藏的部件不能创建蒙皮。');
    if (characterBoneProtectedPartIds(character).has(part.partId)) {
      throw new Error('脸部、口型与随头部件保持原有系统，不能创建矢量蒙皮。');
    }
    const tree = resolveCharacterBoneTree(character);
    if (!tree.ok) throw new Error(`骨骼树无效：${tree.message}`);
    const boneIds = [...input.boneIds];
    if (boneIds.length === 2 && boneIds[0] === boneIds[1]) throw new Error('请选择两根不同的骨骼。');
    if (boneIds.length < 2 || boneIds.length > CHARACTER_VECTOR_SKIN_MAX_BONES || new Set(boneIds).size !== boneIds.length)
      throw new Error(`请选择 2–${CHARACTER_VECTOR_SKIN_MAX_BONES} 根不同的骨骼。`);
    if (boneIds.some(id => !tree.byId.has(id))) throw new Error('未找到所选骨骼。');
    const skins = character.vectorSkins ?? [];
    if (skins.length >= CHARACTER_VECTOR_SKIN_MAX_COUNT) {
      throw new Error(`一个角色最多 ${CHARACTER_VECTOR_SKIN_MAX_COUNT} 个矢量蒙皮。`);
    }
    if (skins.some((skin) => skin.partId === input.partId)) {
      throw new Error('该部件已有蒙皮，请先删除。');
    }
    if (!characterPartSkinDefinition(project, resolveCharacterPartVisualSource(part))) {
      throw new Error('请选择矢量元件部件。');
    }
    const skin = CharacterVectorSkinSchema.parse({
      id: this.createId(),
      partId: input.partId,
      boneIds,
    });
    const probe = partVectorVisual(project, part, skin);
    if (!probe.ok) throw new Error(characterVectorSkinFallbackText(probe.code));
    if (probe.anchorCount === 0) throw new Error('该部件没有可蒙皮的矢量锚点。');
    return replaceCharacter(project, character, {
      ...character,
      vectorSkins: [...skins, skin],
    });
  }

  brushSource(project: Project, characterId: string, skinId: string) {
    const character = adaptiveCharacter(project, characterId);
    const skin = character.vectorSkins?.find(row => row.id === skinId);
    const part = skin && character.parts.find(row => row.partId === skin.partId);
    if (!skin || !part || characterBoneProtectedPartIds(character).has(part.partId)) throw new Error('未找到可编辑的矢量蒙皮。');
    const visual = characterPartSkinSourceVisual(project, resolveCharacterPartVisualSource(part));
    if (!visual) throw new Error('无法读取绑定部件的原生路径。');
    const probe = partVectorVisual(project, part, skin, visual);
    if (!probe.ok) throw new Error(characterVectorSkinFallbackText(probe.code));
    const anchors = listVectorSkinEditableAnchors(visual);
    const overrides = vectorSkinAnchorWeightsMap(skin, visual);
    const bones = vectorSkinBoneRestSegments(character, evaluateCharacterBonePose({ character, values: [] }));
    const segments = skin.boneIds.flatMap(id => bones.get(id) ? [bones.get(id)!] : []);
    const transform = multiplyAffineMatrices(character.sourceRootTransform, part.restTransform);
    const limit = Math.min(skin.boneIds.length, CHARACTER_VECTOR_SKIN_MAX_INFLUENCES);
    const automatic = (p: { x: number; y: number }) => autoVectorSkinInfluences(segments,
      { x: transform.a * p.x + transform.c * p.y + transform.tx, y: transform.b * p.x + transform.d * p.y + transform.ty }, limit);
    return { visual, character, skin, anchors, overrides, automatic, limit };
  }

  /** One local stroke, one Project transaction; no outside anchor is rewritten. */
  paint(project: Project, characterId: string, skinId: string, raw: VectorSkinBrushStroke) {
    const stroke = VectorSkinBrushStrokeSchema.parse(raw);
    const { character, skin, anchors, overrides, automatic, limit } = this.brushSource(project, characterId, skinId);
    if (stroke.boneId && !skin.boneIds.includes(stroke.boneId)) throw new Error('该骨骼不在此蒙皮绑定中。');
    if (stroke.strength === 0 && (stroke.mode === 'add' || stroke.mode === 'subtract' || stroke.mode === 'smooth'))
      return { project, changedAnchors: 0 };
    const lines = stroke.points.slice(1).map((point, index) => [stroke.points[index]!, point] as const);
    if (!lines.length) lines.push([stroke.points[0]!, stroke.points[0]!]);
    const radiusSquared = stroke.radius * stroke.radius;
    const selected = anchors.flatMap(anchor => {
      let distance = Infinity;
      for (const [a, b] of lines) {
        distance = Math.min(distance, vectorSkinSegmentDistanceSquared(anchor.point, a, b));
        if (distance < 1e-8) break;
      }
      return distance < radiusSquared ? [{ anchor, influence: (1 - Math.sqrt(distance) / stroke.radius) * stroke.strength }] : [];
    });
    if (!selected.length) return { project, changedAnchors: 0 };
    const lanes = indexVectorSkinAnchorLanes(anchors);
    const effective = (anchor: VectorSkinEditableAnchor) => overrides.get(anchor.key) ?? overrides.get(anchor.legacyKey) ?? automatic(anchor.point);
    const next = selected.map(({ anchor, influence }) => {
      const current = effective(anchor);
      let weights = current;
      if (stroke.mode === 'unbound') weights = [];
      else if (stroke.mode === 'local-rebind') weights = automatic(anchor.point);
      else if (stroke.mode === 'smooth') {
        const neighbors = smoothNeighbors(anchor, lanes);
        if (neighbors.length) {
          const aggregate = new Map<string, number>();
          const add = (rows: readonly VectorSkinInfluence[], strength: number) => {
            for (const row of rows) aggregate.set(row.boneId, (aggregate.get(row.boneId) ?? 0) + row.weight * strength);
          };
          add(current, 1 - influence);
          for (const neighbor of neighbors) add(effective(neighbor), influence / neighbors.length);
          weights = normalizeVectorSkinInfluences([...aggregate].map(([boneId, weight]) => ({ boneId, weight })), limit);
        }
      }
      else if (stroke.boneId) {
        const target = stroke.boneId;
        const currentShare = current.find(row => row.boneId === target)?.weight ?? 0;
        if (stroke.mode === 'add') weights = normalizeVectorSkinInfluences([
          ...current.filter(row => row.boneId !== target).map(row => ({ boneId: row.boneId, weight: row.weight * (1 - influence) })),
          { boneId: target, weight: currentShare * (1 - influence) + influence },
        ], limit);
        else weights = normalizeVectorSkinInfluences(current.map(row =>
          row.boneId === target ? { ...row, weight: row.weight * (1 - influence) } : row), limit);
      }
      return { anchor, weights };
    });
    return writeWeights(project, character, skin, anchors, next);
  }

  setAnchorWeight(project: Project, characterId: string, skinId: string, raw: VectorSkinAnchorEdit) {
    const input = VectorSkinAnchorEditSchema.parse(raw);
    const { character, skin, anchors, overrides, automatic, limit } = this.brushSource(project, characterId, skinId);
    const target = anchors.find(anchor => anchor.key === input.anchorKey);
    if (!target || !skin.boneIds.includes(input.boneId)) throw new Error('锚点或绑定骨骼已变化，请重新选择。');
    const effective = overrides.get(target.key) ?? overrides.get(target.legacyKey) ?? automatic(target.point);
    const otherLimit = input.weight > 0 ? limit - 1 : limit;
    const other = (weights: readonly VectorSkinInfluence[]) => normalizeVectorSkinInfluences(
      weights.filter(row => row.boneId !== input.boneId), otherLimit);
    const savedOthers = other(effective);
    const remnant = savedOthers.length ? savedOthers : other(automatic(target.point));
    const available = !effective.length && input.weight === 0 ? [] : remnant.length ? remnant :
      [{ boneId: skin.boneIds.find(id => id !== input.boneId)!, weight: 1 }];
    const amount = 1 - input.weight;
    const weights = [...(input.weight ? [{ boneId: input.boneId, weight: input.weight }] : []),
      ...(amount ? available.map(row => ({ ...row, weight: row.weight * amount })) : [])];
    const peer = target.seamPeerKey && anchors.find(anchor => anchor.key === target.seamPeerKey);
    return writeWeights(project, character, skin, anchors, [{ anchor: target, weights }, ...(peer ? [{ anchor: peer, weights }] : [])]);
  }

  delete(project: Project, characterId: string, skinId: string): Project {
    const character = adaptiveCharacter(project, characterId);
    const skins = character.vectorSkins ?? [];
    const remaining = skins.filter((skin) => skin.id !== skinId);
    if (remaining.length === skins.length) throw new Error('未找到要删除的蒙皮。');
    return replaceCharacter(project, character, {
      ...character,
      ...(remaining.length > 0 ? { vectorSkins: remaining } : { vectorSkins: undefined }),
    });
  }

  list(project: Project, characterId: string): readonly CharacterVectorSkin[] {
    return adaptiveCharacter(project, characterId).vectorSkins ?? [];
  }

  /** Runtime weights/fallback rows for the Inspector at one Shot time. */
  describe(
    project: Project,
    input: { readonly shotId: string; readonly layerId: string; readonly timeMs: number },
  ): readonly CharacterVectorSkinStatusRow[] {
    const shot = project.shots.find((candidate) => candidate.id === input.shotId);
    const layer = shot?.layers.find((candidate) => candidate.id === input.layerId);
    if (!shot || !layer || layer.source.kind !== 'character') throw new Error('请选择角色图层。');
    if (!isValidFrameTime(input.timeMs) || input.timeMs > shot.durationMs) {
      throw new Error('请选择镜头内的有效帧。');
    }
    const character = adaptiveCharacter(project, layer.source.characterId);
    const skins = character.vectorSkins ?? [];
    if (skins.length === 0) return [];
    const requiresAnimationClip = !layer.shotMotion?.adaptiveBasis && !layer.characterBoneBasePose;
    const evaluated = evaluateShotAtTime(shot, input.timeMs, project)
      .layers.find((candidate) => candidate.id === layer.id);
    let statusByPartId = new Map<string, LayerVisualPartVectorSkinStatus>();
    if (evaluated) {
      const visual = resolveLayerVisualParts(project, shot, evaluated, input.timeMs);
      statusByPartId = new Map(visual.parts.flatMap((part) =>
        part.vectorSkin && part.source.kind === 'adaptive-part-fla-graphic'
          ? [[part.source.characterPartId, part.vectorSkin] as const]
          : []));
    }
    return skins.map((skin): CharacterVectorSkinStatusRow => {
      const partIndex = character.parts.findIndex((part) => part.partId === skin.partId);
      const part = character.parts[partIndex];
      return {
        skin,
        partId: skin.partId,
        partName: part ? partDisplayName(part, partIndex) : skin.partId,
        boneNames: skin.boneIds.map(id => boneDisplayName(character, id)),
        ...(statusByPartId.get(skin.partId) ? { status: statusByPartId.get(skin.partId)! } : {}),
        requiresAnimationClip,
      };
    });
  }
}
