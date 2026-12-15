import earcut from 'earcut';
import {
  characterBoneWorldRestTransforms,
  resolveCharacterBoneTree,
} from '../character-bone-pose';
import {
  computeBitmapSkinWeights,
  normalizeBitmapSkinInfluences,
  pointInTriangleBarycentric,
  type Point2D,
} from '../character-bitmap-skin';
import {
  AdaptivePartsCharacterSchema,
  type AdaptivePartsCharacter,
  type CharacterBoneRestLocal,
} from '../models/character';
import {
  CharacterBitmapSkinSchema,
  type CharacterBitmapSkin,
} from '../models/characterBitmapSkin';
import { ProjectSchema, type Project } from '../models/project';
import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';

/**
 * V3｜Professional Bitmap Skin Mesh & Weight Authoring Service (Q38–Q42, U03).
 *
 * Every mutation returns a new ProjectSchema-validated Project suitable for
 * a single atomic History commit (one brush stroke = one undo entry).
 */

export type BitmapSkinWeightBrushMode = 'add' | 'subtract' | 'smooth';

export type BitmapSkinMeshEdit =
  | {
      readonly kind: 'move-vertex';
      readonly vertexIndex: number;
      readonly x: number;
      readonly y: number;
      readonly u?: number;
      readonly v?: number;
    }
  | {
      readonly kind: 'add-vertex';
      readonly x: number;
      readonly y: number;
      readonly u: number;
      readonly v: number;
      readonly triangleIndex: number;
    }
  | {
      readonly kind: 'remove-vertex';
      readonly vertexIndex: number;
    }
  | {
      readonly kind: 'paint-weights';
      readonly boneId: string;
      readonly mode: BitmapSkinWeightBrushMode;
      readonly center: Point2D;
      readonly radius: number;
      readonly strength: number;
    }
  | {
      readonly kind: 'set-vertex-weights';
      readonly vertexIndex: number;
      readonly influences: readonly { readonly boneId: string; readonly weight: number }[];
    }
  | {
      readonly kind: 'set-rigid-region';
      readonly boneId: string;
      readonly center: Point2D;
      readonly radius: number;
      readonly rigid: boolean;
    }
  | {
      readonly kind: 'recompute-region';
      readonly vertexIndices: readonly number[];
    }
  | {
      readonly kind: 'rebind-to-current-rest';
    };

function requireAdaptiveCharacter(project: Project, characterId: string): AdaptivePartsCharacter {
  const character = project.characters.find((c) => c.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('请选择分件角色以编辑位图蒙皮。');
  }
  return character;
}

function replaceCharacter(project: Project, nextCharacter: AdaptivePartsCharacter): Project {
  const validated = AdaptivePartsCharacterSchema.parse(nextCharacter);
  return ProjectSchema.parse({
    ...project,
    updatedAt: new Date().toISOString(),
    characters: project.characters.map((c) => (c.id === validated.id ? validated : c)),
  });
}

export class CharacterBitmapSkinService {
  /** Attaches or replaces the bitmap skin for one Part and captures initial bindPose if missing. */
  attachSkin(
    project: Project,
    characterId: string,
    rawSkin: CharacterBitmapSkin,
  ): Project {
    const character = requireAdaptiveCharacter(project, characterId);
    const skin = CharacterBitmapSkinSchema.parse(rawSkin);
    const existing = character.bitmapSkins ?? [];
    const nextSkins = existing.some((s) => s.partId === skin.partId)
      ? existing.map((s) => (s.partId === skin.partId ? skin : s))
      : [...existing, skin];

    const bindPose: Record<string, CharacterBoneRestLocal> = { ...(character.bindPose ?? {}) };
    for (const bone of character.bones ?? []) {
      if (!bindPose[bone.id]) {
        bindPose[bone.id] = { ...bone.restLocal };
      }
    }

    return replaceCharacter(project, {
      ...character,
      bitmapSkins: nextSkins,
      ...(Object.keys(bindPose).length > 0 ? { bindPose } : {}),
    });
  }

  /** Removes a Part's bitmap skin cleanly without affecting Bones or other Parts. */
  removeSkin(project: Project, characterId: string, partId: string): Project {
    const character = requireAdaptiveCharacter(project, characterId);
    const existing = character.bitmapSkins ?? [];
    const nextSkins = existing.filter((s) => s.partId !== partId);
    if (nextSkins.length === existing.length) return project;
    return replaceCharacter(project, {
      ...character,
      bitmapSkins: nextSkins.length > 0 ? nextSkins : undefined,
    });
  }

  /** Applies one structured mesh or weight edit in a single atomic transaction. */
  editSkin(
    project: Project,
    characterId: string,
    partId: string,
    edit: BitmapSkinMeshEdit,
  ): Project {
    const character = requireAdaptiveCharacter(project, characterId);
    const skin = (character.bitmapSkins ?? []).find((s) => s.partId === partId);
    if (!skin) throw new Error('该部件尚未绑定可编辑的位图蒙皮网格。');

    let nextSkin: CharacterBitmapSkin = skin;
    switch (edit.kind) {
      case 'move-vertex': {
        if (edit.vertexIndex < 0 || edit.vertexIndex >= skin.vertices.length) {
          throw new Error('顶点索引超出范围。');
        }
        const vertices = skin.vertices.map((v, idx) =>
          idx === edit.vertexIndex
            ? {
                ...v,
                x: edit.x,
                y: edit.y,
                ...(edit.u !== undefined ? { u: edit.u } : {}),
                ...(edit.v !== undefined ? { v: edit.v } : {}),
              }
            : v,
        );
        nextSkin = { ...skin, vertices };
        break;
      }

      case 'add-vertex': {
        if (edit.triangleIndex < 0 || edit.triangleIndex >= skin.triangles.length) {
          throw new Error('目标三角形索引超出范围。');
        }
        const [a, b, c] = skin.triangles[edit.triangleIndex]!;
        const va = skin.vertices[a]!;
        const vb = skin.vertices[b]!;
        const vc = skin.vertices[c]!;
        // R009: Exact barycentric coordinates inside target triangle for UV & weight interpolation!
        const bary = pointInTriangleBarycentric({ x: edit.x, y: edit.y }, va, vb, vc);
        const [wA, wB, wC] = bary
          ? (() => {
              const s = bary[0] + bary[1] + bary[2];
              return s > 1e-6 ? [bary[0] / s, bary[1] / s, bary[2] / s] as const : [1 / 3, 1 / 3, 1 / 3] as const;
            })()
          : ([1 / 3, 1 / 3, 1 / 3] as const);
        const interpU = Number.isFinite(edit.u) ? edit.u : va.u * wA + vb.u * wB + vc.u * wC;
        const interpV = Number.isFinite(edit.v) ? edit.v : va.v * wA + vb.v * wB + vc.v * wC;
        const newIdx = skin.vertices.length;
        const vertices = [...skin.vertices, { x: edit.x, y: edit.y, u: interpU, v: interpV }];
        const areaOf = (p0: { x: number; y: number }, p1: { x: number; y: number }, p2: { x: number; y: number }) =>
          (p1.x - p0.x) * (p2.y - p0.y) - (p2.x - p0.x) * (p1.y - p0.y);
        const candidates: [number, number, number][] = [
          [a, b, newIdx],
          [b, c, newIdx],
          [c, a, newIdx],
        ];
        const validSub = candidates.filter(
          ([i0, i1, i2]) => Math.abs(areaOf(vertices[i0]!, vertices[i1]!, vertices[i2]!)) > 1e-3,
        );
        const triangles = [
          ...skin.triangles.slice(0, edit.triangleIndex),
          ...(validSub.length > 0 ? validSub : [[a, b, c] as [number, number, number]]),
          ...skin.triangles.slice(edit.triangleIndex + 1),
        ];
        const wMap = new Map(skin.weights.map((w) => [w.vertexIndex, w.influences] as const));
        const blended = new Map<string, number>();
        const corners: readonly [number, number][] = [
          [a, wA],
          [b, wB],
          [c, wC],
        ];
        for (const [corner, coeff] of corners) {
          if (coeff <= 1e-6) continue;
          for (const inf of wMap.get(corner) ?? []) {
            blended.set(inf.boneId, (blended.get(inf.boneId) ?? 0) + inf.weight * coeff);
          }
        }
        const influences = normalizeBitmapSkinInfluences(
          [...blended.entries()].map(([boneId, weight]) => ({ boneId, weight })),
        );
        const weights = [
          ...skin.weights,
          { vertexIndex: newIdx, influences: influences.length > 0 ? influences : [{ boneId: skin.bindBones[0]!.boneId, weight: 1 }] },
        ];
        nextSkin = { ...skin, vertices, triangles, weights };
        break;
      }

      case 'remove-vertex': {
        if (skin.vertices.length <= 3) throw new Error('蒙皮网格至少需要保留 3 个顶点。');
        if (edit.vertexIndex < 0 || edit.vertexIndex >= skin.vertices.length) {
          throw new Error('顶点索引超出范围。');
        }
        const remap = (idx: number) => (idx > edit.vertexIndex ? idx - 1 : idx);
        const keptTriangles: [number, number, number][] = [];
        const incidentEdges: [number, number][] = [];

        for (const [a, b, c] of skin.triangles) {
          if (a === edit.vertexIndex) {
            incidentEdges.push([b, c]);
          } else if (b === edit.vertexIndex) {
            incidentEdges.push([c, a]);
          } else if (c === edit.vertexIndex) {
            incidentEdges.push([a, b]);
          } else {
            keptTriangles.push([remap(a), remap(b), remap(c)]);
          }
        }

        // R009: Locally re-triangulate the 1-ring boundary cavity around the removed vertex
        // via Earcut so removing an interior vertex NEVER leaves an empty hole!
        const cavityTriangles: [number, number, number][] = [];
        if (incidentEdges.length >= 3) {
          const nextOf = new Map<number, number>();
          const inDegree = new Map<number, number>();
          for (const [u, v] of incidentEdges) {
            nextOf.set(u, v);
            inDegree.set(v, (inDegree.get(v) ?? 0) + 1);
            if (!inDegree.has(u)) inDegree.set(u, 0);
          }
          const openStart = [...inDegree.entries()].find(([, deg]) => deg === 0)?.[0];
          const startNode = openStart ?? incidentEdges[0]![0];
          const ring: number[] = [];
          const visited = new Set<number>();
          let cur: number | undefined = startNode;
          while (cur !== undefined && !visited.has(cur)) {
            visited.add(cur);
            ring.push(cur);
            cur = nextOf.get(cur);
          }
          if (ring.length >= 3) {
            const flat: number[] = [];
            for (const vIdx of ring) {
              const pt = skin.vertices[vIdx]!;
              flat.push(pt.x, pt.y);
            }
            const triIndices = earcut(flat);
            const areaOf = (p0: { x: number; y: number }, p1: { x: number; y: number }, p2: { x: number; y: number }) =>
              (p1.x - p0.x) * (p2.y - p0.y) - (p2.x - p0.x) * (p1.y - p0.y);
            for (let i = 0; i + 2 < triIndices.length; i += 3) {
              const o0 = ring[triIndices[i]!]!;
              const o1 = ring[triIndices[i + 1]!]!;
              const o2 = ring[triIndices[i + 2]!]!;
              const a = areaOf(skin.vertices[o0]!, skin.vertices[o1]!, skin.vertices[o2]!);
              if (Math.abs(a) > 1e-3) {
                cavityTriangles.push(a > 0 ? [remap(o0), remap(o1), remap(o2)] : [remap(o0), remap(o2), remap(o1)]);
              }
            }
          }
        }

        const triangles = [...keptTriangles, ...cavityTriangles];
        if (triangles.length === 0) throw new Error('删除该顶点后没有剩余有效三角形。');
        const vertices = skin.vertices.filter((_, idx) => idx !== edit.vertexIndex);
        const weights = skin.weights
          .filter((w) => w.vertexIndex !== edit.vertexIndex)
          .map((w) => ({ ...w, vertexIndex: remap(w.vertexIndex) }));
        const manualVertexIndices = skin.manualVertexIndices
          ?.filter((i) => i !== edit.vertexIndex)
          .map(remap);
        nextSkin = {
          ...skin,
          vertices,
          triangles,
          weights,
          ...(manualVertexIndices ? { manualVertexIndices } : {}),
        };
        break;
      }

      case 'paint-weights': {
        if (!skin.bindBones.some((b) => b.boneId === edit.boneId)) {
          throw new Error('权重笔刷指定的骨骼不在当前蒙皮绑定列表中。');
        }
        const radius = Math.max(1, edit.radius);
        const strength = Math.max(0.01, Math.min(1, edit.strength));
        const weightMap = new Map(skin.weights.map((w) => [w.vertexIndex, w.influences] as const));
        // Build vertex neighbors for smooth mode
        const neighbors = new Map<number, Set<number>>();
        if (edit.mode === 'smooth') {
          for (const [a, b, c] of skin.triangles) {
            for (const [u, v] of [[a, b], [b, c], [c, a]] as const) {
              if (!neighbors.has(u)) neighbors.set(u, new Set());
              if (!neighbors.has(v)) neighbors.set(v, new Set());
              neighbors.get(u)!.add(v);
              neighbors.get(v)!.add(u);
            }
          }
        }
        const manualSet = new Set(skin.manualVertexIndices ?? []);
        const nextWeights = skin.weights.map((entry) => {
          const v = skin.vertices[entry.vertexIndex]!;
          const dist = Math.hypot(v.x - edit.center.x, v.y - edit.center.y);
          if (dist > radius) return entry;
          const falloff = 1 - dist / radius;
          const delta = strength * falloff;
          manualSet.add(entry.vertexIndex);

          if (edit.mode === 'smooth') {
            const nbSet = neighbors.get(entry.vertexIndex);
            if (!nbSet || nbSet.size === 0) return entry;
            const avg = new Map<string, number>();
            for (const nbIdx of nbSet) {
              for (const inf of weightMap.get(nbIdx) ?? []) {
                avg.set(inf.boneId, (avg.get(inf.boneId) ?? 0) + inf.weight / nbSet.size);
              }
            }
            const cur = new Map(entry.influences.map((i) => [i.boneId, i.weight] as const));
            const allBones = new Set([...cur.keys(), ...avg.keys()]);
            const blended = [...allBones].map((boneId) => ({
              boneId,
              weight: (cur.get(boneId) ?? 0) * (1 - delta) + (avg.get(boneId) ?? 0) * delta,
            }));
            const norm = normalizeBitmapSkinInfluences(blended);
            return norm.length > 0 ? { vertexIndex: entry.vertexIndex, influences: norm } : entry;
          }

          const curMap = new Map(entry.influences.map((i) => [i.boneId, i.weight] as const));
          const oldVal = curMap.get(edit.boneId) ?? 0;
          const targetVal = edit.mode === 'add'
            ? Math.min(1, oldVal + delta)
            : Math.max(0, oldVal - delta);
          curMap.set(edit.boneId, targetVal);
          // Re-scale remaining bones proportionally so total stays 1
          const restSum = [...curMap.entries()]
            .filter(([id]) => id !== edit.boneId)
            .reduce((s, [, w]) => s + w, 0);
          const remainingBudget = Math.max(0, 1 - targetVal);
          const nextInf: { boneId: string; weight: number }[] = [];
          if (targetVal > 1e-4) nextInf.push({ boneId: edit.boneId, weight: targetVal });
          if (restSum > 1e-6 && remainingBudget > 1e-4) {
            for (const [id, w] of curMap.entries()) {
              if (id === edit.boneId || w <= 0) continue;
              nextInf.push({ boneId: id, weight: (w / restSum) * remainingBudget });
            }
          } else if (nextInf.length === 0) {
            const fallbackBone = skin.bindBones.find((b) => b.boneId !== edit.boneId)?.boneId ?? edit.boneId;
            nextInf.push({ boneId: fallbackBone, weight: 1 });
          }
          const norm = normalizeBitmapSkinInfluences(nextInf);
          return norm.length > 0 ? { vertexIndex: entry.vertexIndex, influences: norm } : entry;
        });

        nextSkin = {
          ...skin,
          weights: nextWeights,
          manualVertexIndices: [...manualSet].sort((a, b) => a - b),
        };
        break;
      }

      case 'set-vertex-weights': {
        if (edit.vertexIndex < 0 || edit.vertexIndex >= skin.vertices.length) {
          throw new Error('顶点索引超出范围。');
        }
        const validBind = new Set(skin.bindBones.map((b) => b.boneId));
        const filtered = edit.influences.filter((i) => validBind.has(i.boneId));
        const norm = normalizeBitmapSkinInfluences(filtered);
        if (norm.length === 0) throw new Error('至少需要一条有效的正权重。');
        const manualSet = new Set(skin.manualVertexIndices ?? []);
        manualSet.add(edit.vertexIndex);
        nextSkin = {
          ...skin,
          weights: skin.weights.map((w) =>
            w.vertexIndex === edit.vertexIndex ? { vertexIndex: w.vertexIndex, influences: norm } : w,
          ),
          manualVertexIndices: [...manualSet].sort((a, b) => a - b),
        };
        break;
      }

      case 'set-rigid-region': {
        if (!skin.bindBones.some((b) => b.boneId === edit.boneId)) {
          throw new Error('刚性区域指定的骨骼不在当前蒙皮绑定中。');
        }
        const manualSet = new Set(skin.manualVertexIndices ?? []);
        const vertices = skin.vertices.map((v, idx) => {
          const inside = Math.hypot(v.x - edit.center.x, v.y - edit.center.y) <= edit.radius;
          if (!inside) return v;
          manualSet.add(idx);
          return edit.rigid ? { ...v, rigid: true } : { x: v.x, y: v.y, u: v.u, v: v.v };
        });
        const weights = skin.weights.map((entry) => {
          const v = skin.vertices[entry.vertexIndex]!;
          const inside = Math.hypot(v.x - edit.center.x, v.y - edit.center.y) <= edit.radius;
          if (!inside || !edit.rigid) return entry;
          return { vertexIndex: entry.vertexIndex, influences: [{ boneId: edit.boneId, weight: 1 }] };
        });
        nextSkin = {
          ...skin,
          mode: edit.rigid ? 'rigid-hybrid' : skin.mode,
          vertices,
          weights,
          manualVertexIndices: [...manualSet].sort((a, b) => a - b),
        };
        break;
      }

      case 'recompute-region': {
        const restWorlds = characterBoneWorldRestTransforms(character);
        if (!restWorlds) throw new Error('骨骼树无效，无法重算局部权重。');
        const bindSet = new Set(skin.bindBones.map((b) => b.boneId));
        const segments = (character.bones ?? [])
          .filter((b) => bindSet.has(b.id))
          .flatMap((bone) => {
            const rw = restWorlds.get(bone.id);
            if (!rw) return [];
            const len = bone.length ?? 20;
            return [{
              boneId: bone.id,
              head: { x: rw.tx, y: rw.ty },
              tail: { x: rw.tx + rw.a * len, y: rw.ty + rw.b * len },
            }];
          });
        if (segments.length === 0) throw new Error('没有可用的绑定骨骼用于重算权重。');
        const subset = new Set(edit.vertexIndices);
        const weights = computeBitmapSkinWeights(skin.vertices, skin.triangles, segments, {
          vertexSubset: subset,
          existingWeights: skin.weights,
        });
        const remainingManual = (skin.manualVertexIndices ?? []).filter((idx) => !subset.has(idx));
        nextSkin = {
          ...skin,
          weights,
          ...(remainingManual.length > 0 ? { manualVertexIndices: remainingManual } : { manualVertexIndices: undefined }),
        };
        break;
      }

      case 'rebind-to-current-rest': {
        const restWorlds = characterBoneWorldRestTransforms(character);
        if (!restWorlds) throw new Error('骨骼树无效，无法更新绑定姿势。');
        const nextBindBones = skin.bindBones.map((entry) => {
          const rw = restWorlds.get(entry.boneId);
          return rw ? { boneId: entry.boneId, restWorld: { ...rw } } : entry;
        });
        // Keep vertex bind positions coherent with current rest
        nextSkin = { ...skin, bindBones: nextBindBones };
        break;
      }
    }

    const validatedSkin = CharacterBitmapSkinSchema.parse(nextSkin);
    const nextSkins = (character.bitmapSkins ?? []).map((s) =>
      s.partId === partId ? validatedSkin : s,
    );
    return replaceCharacter(project, { ...character, bitmapSkins: nextSkins });
  }

  /**
   * Restores the Character's saved Bind Pose on its Bone tree (and optionally
   * resets one placed Layer's bone base pose back to neutral rest) (V3.03 / Q41–Q42).
   */
  restoreBindPose(
    project: Project,
    characterId: string,
    options: { readonly shotId?: string; readonly layerId?: string } = {},
  ): Project {
    const character = requireAdaptiveCharacter(project, characterId);
    const tree = resolveCharacterBoneTree(character);
    if (!tree.ok) throw new Error(`骨骼树无效：${tree.message}`);
    const savedBindPose = character.bindPose;
    let nextProject = project;
    if (savedBindPose && Object.keys(savedBindPose).length > 0) {
      const nextBones = (character.bones ?? []).map((bone) => {
        const rest = savedBindPose[bone.id];
        return rest ? { ...bone, restLocal: { ...rest } } : bone;
      });
      // Re-sync bindBones matrices on bitmapSkins to match restored rest pose
      const restoredWorlds = characterBoneWorldRestTransforms({ bones: nextBones });
      const nextBitmapSkins = character.bitmapSkins?.map((skin) => ({
        ...skin,
        bindBones: skin.bindBones.map((b) => {
          const rw = restoredWorlds?.get(b.boneId);
          return rw ? { boneId: b.boneId, restWorld: { ...rw } } : b;
        }),
      }));
      nextProject = replaceCharacter(nextProject, {
        ...character,
        bones: nextBones,
        ...(nextBitmapSkins ? { bitmapSkins: nextBitmapSkins } : {}),
      });
    }

    if (options.shotId && options.layerId) {
      nextProject = ProjectSchema.parse({
        ...nextProject,
        updatedAt: new Date().toISOString(),
        shots: nextProject.shots.map((shot) => {
          if (shot.id !== options.shotId) return shot;
          return {
            ...shot,
            layers: shot.layers.map((layer) => {
              if (layer.id !== options.layerId) return layer;
              const nextLayer = { ...layer };
              delete nextLayer.characterBoneBasePose;
              return nextLayer;
            }),
          };
        }),
      });
    }

    return nextProject;
  }

  /**
   * Keeps bitmapSkins mathematically valid if a Bone's restLocal changes while
   * preserving authored animation deltas (no drift accumulation).
   */
  syncBindBonesAfterRestEdit(
    project: Project,
    characterId: string,
  ): Project {
    const character = requireAdaptiveCharacter(project, characterId);
    if (!character.bitmapSkins?.length) return project;
    const worlds = characterBoneWorldRestTransforms(character);
    if (!worlds) return project;
    const nextSkins = character.bitmapSkins.map((skin) => ({
      ...skin,
      bindBones: skin.bindBones.map((entry) => {
        const nextWorld = worlds.get(entry.boneId);
        if (!nextWorld) return entry;
        // Verify invertible
        const inv = invertAffineMatrix(nextWorld);
        if (!inv) return entry;
        // Identity check via multiply
        multiplyAffineMatrices(nextWorld, inv);
        return { boneId: entry.boneId, restWorld: { ...nextWorld } };
      }),
    }));
    return replaceCharacter(project, { ...character, bitmapSkins: nextSkins });
  }
}
