import {
  invertAffineMatrix,
  multiplyAffineMatrices,
  type AffineMatrix2D,
} from '../../shared/affine-matrix';
import {
  AUTORIG_CANONICAL_BUILD_ORDER,
  AUTORIG_DEFAULT_DRAW_ORDER,
  AUTORIG_SLOT_SPECS,
  type AutoRigCharacterFacing,
  type AutoRigTemplateId,
} from '../autorig-templates';
import {
  characterBoneProtectedPartIds,
  characterBoneRestLocalMatrix,
  characterBoneWorldRestTransforms,
  resolveCharacterBoneTree,
} from '../character-bone-pose';
import {
  inferSemanticSlotFromName,
  resolveCharacterSemanticBoneSlots,
  semanticSlotFromC02Role,
  semanticSlotLabel,
  type CharacterSemanticSlot,
} from '../character-semantic-slots';
import { characterPartSourceBounds } from '../geometry/characterPartLayout';
import {
  AdaptivePartsCharacterSchema,
  CHARACTER_BONE_MAX_COUNT,
  CharacterBoneSchema,
  resolveCharacterPartVisualSource,
  type AdaptivePartsCharacter,
  type Character,
  type CharacterBitmapSkin,
  type CharacterBone,
  type CharacterBoneRestLocal,
  type CharacterPart,
} from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { authoredHandMotionEvidence, type AuthoredHandMotionEvidence } from './AuthoredPartMotionEvidence';

/**
 * V1｜Split-Part Character AutoRig Planner & Transaction Commit (Q08–Q18, U01).
 *
 * Pure read-only planning (`planPartAutoRig`) followed by a single atomic commit
 * (`applyAutoRigPlan`) so GUI and Animator CLI share identical logic, preview
 * without writing Project, and produce one History entry on confirmation.
 */

export type AutoRigApplyMode = 'supplement' | 'rebind';
export type AutoRigMatchSource = 'manual' | 'existing-bone' | 'semantic-role' | 'name' | 'geometry' | 'unmatched';
export type AutoRigJointStatus = 'detected' | 'inferred' | 'missing' | 'uncertain' | 'manual';

export interface AutoRigPoint {
  readonly x: number;
  readonly y: number;
}

export interface AutoRigRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly width: number;
  readonly height: number;
  readonly cx: number;
  readonly cy: number;
}

export interface AutoRigPartCandidate {
  readonly slot: CharacterSemanticSlot;
  readonly confidence: number;
  readonly reason: string;
}

export interface AutoRigPartMatch {
  readonly partId: string;
  readonly displayName: string;
  readonly slot: CharacterSemanticSlot | null;
  readonly source: AutoRigMatchSource;
  readonly confidence: number;
  readonly bounds: AutoRigRect;
  readonly candidates: readonly AutoRigPartCandidate[];
  readonly skippedReason?: string;
  /** Retained source co-motion clue only; not used to choose or bind a bone. */
  readonly motionEvidence?: AuthoredHandMotionEvidence;
}

export interface AutoRigPartAmbiguity {
  readonly slot: CharacterSemanticSlot;
  readonly partIds: readonly string[];
  readonly reason: string;
}

export interface AutoRigPlannedBone {
  /** Stable plan-local key (and persisted Bone ID when reusing an existing Bone). */
  readonly key: string;
  /** Existing Bone ID preserved by supplement/rebind when present. */
  readonly existingBoneId?: string;
  readonly name: string;
  readonly semanticSlot?: CharacterSemanticSlot;
  readonly parentKey: string | null;
  readonly partId?: string;
  /** Character-space rest joint head (for direct-manipulation preview & editing). */
  readonly worldHead: AutoRigPoint;
  /** Character-space rest joint tail (defines length and rest angle). */
  readonly worldTail: AutoRigPoint;
  /** Computed parent-space restLocal preserving original Part rest appearance. */
  readonly restLocal: CharacterBoneRestLocal;
  readonly length: number;
  readonly minDeg?: number;
  readonly maxDeg?: number;
  readonly inheritRotation?: boolean;
  readonly status: AutoRigJointStatus;
  readonly confidence: number;
  readonly preserved: boolean;
  readonly skipped?: boolean;
}

export interface AutoRigPlanOptions {
  readonly template?: AutoRigTemplateId;
  readonly mode?: AutoRigApplyMode;
  readonly facing?: AutoRigCharacterFacing;
  /** Explicit user/agent overrides mapping partId -> semanticSlot (or null to skip binding). */
  readonly partSlotOverrides?: Readonly<Record<string, CharacterSemanticSlot | null>>;
  /** Explicit user/agent joint world overrides keyed by planned bone key or semantic slot. */
  readonly jointOverrides?: Readonly<Record<string, { readonly head?: AutoRigPoint; readonly tail?: AutoRigPoint; readonly skip?: boolean }>>;
}

export interface AutoRigPartPlan {
  readonly characterId: string;
  readonly template: AutoRigTemplateId;
  readonly mode: AutoRigApplyMode;
  readonly facing: AutoRigCharacterFacing;
  readonly detectedChibi: boolean;
  readonly loosePartsDetected: boolean;
  readonly parts: readonly AutoRigPartMatch[];
  readonly ambiguities: readonly AutoRigPartAmbiguity[];
  readonly bones: readonly AutoRigPlannedBone[];
  readonly preservedBoneIds: readonly string[];
  readonly warnings: readonly string[];
}

export interface LoosePartLayoutSuggestion {
  readonly assetId: string;
  readonly displayName: string;
  readonly slot: CharacterSemanticSlot | null;
  readonly drawOrder: number;
  readonly restTransform: { a: number; b: number; c: number; d: number; tx: number; ty: number };
}

function applyAffine(m: AffineMatrix2D, p: AutoRigPoint): AutoRigPoint {
  return { x: m.a * p.x + m.c * p.y + m.tx, y: m.b * p.x + m.d * p.y + m.ty };
}

function measurePartCharacterBounds(
  project: Project,
  character: AdaptivePartsCharacter,
  part: CharacterPart,
): AutoRigRect | null {
  const raster = characterPartSourceBounds(part, project.animations, project.assets);
  if (!raster) return null;
  const evidence = part.source.kind === 'source-instance' ? part.source.semanticBounds : undefined;
  const visual = resolveCharacterPartVisualSource(part);
  const image = visual.kind === 'image' ? project.assets.find(row => row.id === visual.assetId) : undefined;
  const sourceBounds = evidence && image?.sha256 === evidence.imageSha256 && evidence.x >= raster.x && evidence.y >= raster.y &&
    evidence.x + evidence.width <= raster.x + raster.width && evidence.y + evidence.height <= raster.y + raster.height ? evidence : raster;
  const matrix = multiplyAffineMatrices(character.sourceRootTransform, part.restTransform);
  const corners: AutoRigPoint[] = [
    applyAffine(matrix, { x: sourceBounds.x, y: sourceBounds.y }),
    applyAffine(matrix, { x: sourceBounds.x + sourceBounds.width, y: sourceBounds.y }),
    applyAffine(matrix, { x: sourceBounds.x + sourceBounds.width, y: sourceBounds.y + sourceBounds.height }),
    applyAffine(matrix, { x: sourceBounds.x, y: sourceBounds.y + sourceBounds.height }),
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of corners) {
    if (c.x < minX) minX = c.x;
    if (c.y < minY) minY = c.y;
    if (c.x > maxX) maxX = c.x;
    if (c.y > maxY) maxY = c.y;
  }
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  return {
    minX,
    minY,
    maxX,
    maxY,
    width,
    height,
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
  };
}

function unionRects(rects: readonly AutoRigRect[]): AutoRigRect {
  if (rects.length === 0) {
    return { minX: 0, minY: 0, maxX: 100, maxY: 100, width: 100, height: 100, cx: 50, cy: 50 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    if (r.minX < minX) minX = r.minX;
    if (r.minY < minY) minY = r.minY;
    if (r.maxX > maxX) maxX = r.maxX;
    if (r.maxY > maxY) maxY = r.maxY;
  }
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  return { minX, minY, maxX, maxY, width, height, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

function rectIntersectionCenter(a: AutoRigRect, b: AutoRigRect): AutoRigPoint | null {
  const minX = Math.max(a.minX, b.minX);
  const minY = Math.max(a.minY, b.minY);
  const maxX = Math.min(a.maxX, b.maxX);
  const maxY = Math.min(a.maxY, b.maxY);
  if (maxX >= minX && maxY >= minY) {
    return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  }
  return null;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function closestPointOnRect(rect: AutoRigRect, target: AutoRigPoint): AutoRigPoint {
  return {
    x: clamp(target.x, rect.minX, rect.maxX),
    y: clamp(target.y, rect.minY, rect.maxY),
  };
}

function sideForX(x: number, centerX: number, facing: AutoRigCharacterFacing): 'L' | 'R' {
  // For a front-facing character, character's own Left is on the viewer's right (x >= centerX).
  // For a back-facing character, character's own Left is on the viewer's left (x < centerX).
  const isViewerRight = x >= centerX;
  if (facing === 'back') return isViewerRight ? 'R' : 'L';
  return isViewerRight ? 'L' : 'R';
}

function inferSlotFromGeometry(
  bounds: AutoRigRect,
  overall: AutoRigRect,
  facing: AutoRigCharacterFacing,
): { slot: CharacterSemanticSlot; confidence: number; candidates: AutoRigPartCandidate[] } {
  const relY = (bounds.cy - overall.minY) / overall.height;
  const relX = (bounds.cx - overall.cx) / Math.max(1, overall.width / 2);
  const absX = Math.abs(relX);
  const side = sideForX(bounds.cx, overall.cx, facing);
  const candidates: AutoRigPartCandidate[] = [];

  if (absX < 0.30) {
    if (relY < 0.30) {
      candidates.push({ slot: 'head', confidence: 0.72, reason: '位于角色上部中轴' });
      candidates.push({ slot: 'neck', confidence: 0.35, reason: '中轴靠上候选' });
    } else if (relY < 0.54) {
      candidates.push({ slot: 'torso', confidence: 0.70, reason: '位于角色中部主躯干区' });
      candidates.push({ slot: 'hips', confidence: 0.42, reason: '中轴下躯干候选' });
    } else if (relY < 0.68) {
      candidates.push({ slot: 'hips', confidence: 0.65, reason: '位于骨盆/胯部中轴区' });
      candidates.push({ slot: 'torso', confidence: 0.45, reason: '躯干延伸候选' });
    } else {
      const legSlot = (relY < 0.80 ? `upperLeg.${side}` : relY < 0.92 ? `lowerLeg.${side}` : `foot.${side}`) as CharacterSemanticSlot;
      candidates.push({ slot: legSlot, confidence: 0.55, reason: '位于下肢区域' });
    }
  } else {
    if (relY < 0.46) {
      candidates.push({ slot: `upperArm.${side}` as CharacterSemanticSlot, confidence: 0.66, reason: '位于肩/上臂侧区' });
      candidates.push({ slot: `lowerArm.${side}` as CharacterSemanticSlot, confidence: 0.40, reason: '前臂候选' });
    } else if (relY < 0.60) {
      candidates.push({ slot: `lowerArm.${side}` as CharacterSemanticSlot, confidence: 0.62, reason: '位于中段手臂侧区' });
      candidates.push({ slot: `hand.${side}` as CharacterSemanticSlot, confidence: 0.44, reason: '手部候选' });
      candidates.push({ slot: `upperArm.${side}` as CharacterSemanticSlot, confidence: 0.36, reason: '上臂候选' });
    } else if (relY < 0.76) {
      if (absX > 0.55) {
        candidates.push({ slot: `hand.${side}` as CharacterSemanticSlot, confidence: 0.60, reason: '位于外侧手部区域' });
        candidates.push({ slot: `lowerArm.${side}` as CharacterSemanticSlot, confidence: 0.38, reason: '前臂候选' });
      } else {
        candidates.push({ slot: `upperLeg.${side}` as CharacterSemanticSlot, confidence: 0.66, reason: '位于大腿区域' });
        candidates.push({ slot: `lowerLeg.${side}` as CharacterSemanticSlot, confidence: 0.36, reason: '小腿候选' });
      }
    } else if (relY < 0.90) {
      candidates.push({ slot: `lowerLeg.${side}` as CharacterSemanticSlot, confidence: 0.64, reason: '位于小腿区域' });
      candidates.push({ slot: `foot.${side}` as CharacterSemanticSlot, confidence: 0.42, reason: '脚部候选' });
    } else {
      candidates.push({ slot: `foot.${side}` as CharacterSemanticSlot, confidence: 0.68, reason: '位于底部足区' });
      candidates.push({ slot: `lowerLeg.${side}` as CharacterSemanticSlot, confidence: 0.35, reason: '小腿候选' });
    }
  }

  const best = candidates[0] ?? { slot: 'accessory' as CharacterSemanticSlot, confidence: 0.3, reason: '默认配件候选' };
  return { slot: best.slot, confidence: best.confidence, candidates };
}

function detectLooseStackedParts(rects: readonly AutoRigRect[]): boolean {
  if (rects.length < 3) return false;
  const centers = rects.map((r) => ({ x: r.cx, y: r.cy }));
  const overall = unionRects(rects);
  const maxSpan = Math.max(overall.width, overall.height);
  if (maxSpan <= 1) return true;
  let spreadX = 0;
  let spreadY = 0;
  const meanX = centers.reduce((s, p) => s + p.x, 0) / centers.length;
  const meanY = centers.reduce((s, p) => s + p.y, 0) / centers.length;
  for (const p of centers) {
    spreadX = Math.max(spreadX, Math.abs(p.x - meanX));
    spreadY = Math.max(spreadY, Math.abs(p.y - meanY));
  }
  return spreadX < maxSpan * 0.08 && spreadY < maxSpan * 0.08;
}

function computeJointFromPartGeometry(
  slot: CharacterSemanticSlot,
  bounds: AutoRigRect,
  parentBounds: AutoRigRect | undefined,
  childBounds: AutoRigRect | undefined,
  overall: AutoRigRect,
  facing: AutoRigCharacterFacing,
): { head: AutoRigPoint; tail: AutoRigPoint } {
  const spec = AUTORIG_SLOT_SPECS[slot];

  // 1. Determine head (joint pivot) from parent overlap / nearest boundary or anatomical anchor.
  let head: AutoRigPoint;
  if (parentBounds) {
    const overlap = rectIntersectionCenter(bounds, parentBounds);
    if (overlap) {
      head = overlap;
    } else {
      const pOnChild = closestPointOnRect(bounds, { x: parentBounds.cx, y: parentBounds.cy });
      const pOnParent = closestPointOnRect(parentBounds, { x: bounds.cx, y: bounds.cy });
      head = {
        x: pOnChild.x * 0.65 + pOnParent.x * 0.35,
        y: pOnChild.y * 0.65 + pOnParent.y * 0.35,
      };
    }
  } else {
    switch (spec.jointPlacement) {
      case 'bottom-center':
        head = { x: bounds.cx, y: bounds.maxY - bounds.height * 0.12 };
        break;
      case 'top-center':
        head = { x: bounds.cx, y: bounds.minY + bounds.height * 0.12 };
        break;
      case 'inner-top': {
        const isRightViewerSide = bounds.cx >= overall.cx;
        const innerX = isRightViewerSide
          ? bounds.minX + bounds.width * 0.18
          : bounds.maxX - bounds.width * 0.18;
        head = { x: innerX, y: bounds.minY + bounds.height * 0.18 };
        break;
      }
      default:
        head = { x: bounds.cx, y: bounds.cy };
    }
  }

  // 2. Determine tail (bone end direction & length) from child joint or farthest directional extent.
  let tail: AutoRigPoint;
  if (childBounds) {
    const childOverlap = rectIntersectionCenter(bounds, childBounds);
    tail = childOverlap ?? closestPointOnRect(bounds, { x: childBounds.cx, y: childBounds.cy });
  } else if (slot === 'head') {
    tail = { x: bounds.cx, y: bounds.minY + bounds.height * 0.15 };
  } else if (slot === 'torso' || slot === 'spine' || slot === 'chest' || slot === 'neck') {
    tail = { x: bounds.cx, y: bounds.minY + bounds.height * 0.12 };
  } else if (slot === 'hips' || slot === 'root') {
    tail = { x: bounds.cx, y: bounds.minY + bounds.height * 0.25 };
  } else if (slot.startsWith('foot.')) {
    const dir = facing === 'left' ? -1 : facing === 'right' ? 1 : (slot.endsWith('.L') ? 1 : -1);
    tail = { x: head.x + dir * Math.max(12, bounds.width * 0.65), y: bounds.maxY - bounds.height * 0.2 };
  } else {
    // Point from head through part center to the far boundary of the part.
    const dx = bounds.cx - head.x;
    const dy = bounds.cy - head.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 2) {
      const span = Math.max(bounds.width, bounds.height) * 0.78;
      tail = { x: head.x + (dx / dist) * span, y: head.y + (dy / dist) * span };
    } else {
      tail = { x: head.x, y: bounds.maxY - bounds.height * 0.12 };
    }
  }

  // Guard against degenerate zero-length bones.
  if (Math.hypot(tail.x - head.x, tail.y - head.y) < 4) {
    const fallbackLen = Math.max(12, Math.min(bounds.width, bounds.height) * 0.5);
    tail = {
      x: head.x,
      y: slot === 'head' || slot === 'torso' || slot === 'neck' || slot === 'chest' || slot === 'spine'
        ? head.y - fallbackLen
        : head.y + fallbackLen,
    };
  }
  return { head, tail };
}

function worldRestToLocal(
  parentRestWorld: AffineMatrix2D | null,
  worldHead: AutoRigPoint,
  worldAngleRad: number,
  inheritRotation: boolean,
): CharacterBoneRestLocal {
  if (!parentRestWorld) {
    return {
      x: worldHead.x,
      y: worldHead.y,
      rotationDeg: (worldAngleRad * 180) / Math.PI,
    };
  }
  const effectiveParent = inheritRotation
    ? parentRestWorld
    : { a: 1, b: 0, c: 0, d: 1, tx: parentRestWorld.tx, ty: parentRestWorld.ty };
  const invParent = invertAffineMatrix(effectiveParent);
  if (!invParent) {
    return { x: worldHead.x, y: worldHead.y, rotationDeg: (worldAngleRad * 180) / Math.PI };
  }
  const cos = Math.cos(worldAngleRad);
  const sin = Math.sin(worldAngleRad);
  const worldMat: AffineMatrix2D = {
    a: cos,
    b: sin,
    c: -sin,
    d: cos,
    tx: worldHead.x,
    ty: worldHead.y,
  };
  const localMat = multiplyAffineMatrices(invParent, worldMat);
  return {
    x: localMat.tx,
    y: localMat.ty,
    rotationDeg: (Math.atan2(localMat.b, localMat.a) * 180) / Math.PI,
  };
}

/**
 * Pure V1 AutoRig planner for an existing AdaptivePartsCharacter.
 * Never mutates Project; safe to call repeatedly for live preview and manual corrections.
 */
export function planPartAutoRig(
  project: Project,
  characterId: string,
  options: AutoRigPlanOptions = {},
): AutoRigPartPlan {
  const character = project.characters.find((c) => c.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('拆件自动绑定需要分件角色（Adaptive Parts Character）。');
  }
  const mode: AutoRigApplyMode = options.mode ?? 'supplement';
  const facing: AutoRigCharacterFacing = options.facing ?? 'front';
  const protectedPartIds = characterBoneProtectedPartIds(character);
  const existingTree = resolveCharacterBoneTree(character);
  const existingBones = existingTree.ok ? existingTree.bones : [];
  const existingBoneByPartId = new Map<string, CharacterBone>();
  const existingBoneBySlot = new Map<CharacterSemanticSlot, CharacterBone>();
  for (const bone of existingBones) {
    if (bone.partId) existingBoneByPartId.set(bone.partId, bone);
    const slot = bone.semanticSlot ?? inferSemanticSlotFromName(bone.name);
    if (slot && !existingBoneBySlot.has(slot)) existingBoneBySlot.set(slot, bone);
  }

  // Measure every visible non-protected part in Character rest space.
  const partRects = new Map<string, AutoRigRect>();
  for (const part of character.parts) {
    const rect = measurePartCharacterBounds(project, character, part);
    if (rect) partRects.set(part.partId, rect);
  }
  const measurableRects = [...partRects.values()];
  const overall = unionRects(measurableRects);
  const loosePartsDetected = detectLooseStackedParts(measurableRects);
  const warnings: string[] = [];
  if (loosePartsDetected) {
    warnings.push('检测到多个拆件几乎重叠在同一位置，建议先套用模板建议布局或手动摆放后再确认绑定。');
  }

  // Match each part to a semantic slot using multi-signal priority.
  const rawMatches: AutoRigPartMatch[] = [];
  for (const part of character.parts) {
    const bounds = partRects.get(part.partId) ?? {
      minX: 0, minY: 0, maxX: 40, maxY: 40, width: 40, height: 40, cx: 20, cy: 20,
    };
    const displayName = part.displayName?.trim() || part.source.sourceId;
    if (!part.visible) {
      rawMatches.push({
        partId: part.partId,
        displayName,
        slot: null,
        source: 'unmatched',
        confidence: 0,
        bounds,
        candidates: [],
        skippedReason: '隐藏部件不参与自动绑定',
      });
      continue;
    }
    if (protectedPartIds.has(part.partId)) {
      rawMatches.push({
        partId: part.partId,
        displayName,
        slot: null,
        source: 'unmatched',
        confidence: 0,
        bounds,
        candidates: [],
        skippedReason: '脸部/口型/随头受保护部件保留原有系统',
      });
      continue;
    }

    // Priority 1: Explicit user override
    if (options.partSlotOverrides && Object.prototype.hasOwnProperty.call(options.partSlotOverrides, part.partId)) {
      const forced = options.partSlotOverrides[part.partId] ?? null;
      rawMatches.push({
        partId: part.partId,
        displayName,
        slot: forced,
        source: forced ? 'manual' : 'unmatched',
        confidence: forced ? 1 : 0,
        bounds,
        candidates: forced ? [{ slot: forced, confidence: 1, reason: '人工指定' }] : [],
        ...(forced === null ? { skippedReason: '用户已跳过该部件' } : {}),
      });
      continue;
    }

    // Supplement preserves an existing binding; explicit rebind may use the
    // persisted director role instead of an outdated Bone/name guess.
    const roleSlot = semanticSlotFromC02Role(character.semanticSlotRoles?.[part.partId]);
    // Priority 2: Existing bone binding
    const existingBone = existingBoneByPartId.get(part.partId);
    const existingSlot = existingBone?.semanticSlot ?? inferSemanticSlotFromName(existingBone?.name);
    if (existingBone && existingSlot && !(options.mode === 'rebind' && roleSlot)) {
      rawMatches.push({
        partId: part.partId,
        displayName,
        slot: existingSlot,
        source: 'existing-bone',
        confidence: 0.98,
        bounds,
        candidates: [{ slot: existingSlot, confidence: 0.98, reason: '继承既有骨骼绑定' }],
      });
      continue;
    }

    // Priority 3: C02 semanticSlotRoles
    if (roleSlot) {
      rawMatches.push({
        partId: part.partId,
        displayName,
        slot: roleSlot,
        source: 'semantic-role',
        confidence: 0.92,
        bounds,
        candidates: [{ slot: roleSlot, confidence: 0.92, reason: '来自角色语义角色标记' }],
      });
      continue;
    }

    // Priority 4: Bilingual CN/EN display name
    const nameSlot = inferSemanticSlotFromName(displayName);
    if (nameSlot) {
      rawMatches.push({
        partId: part.partId,
        displayName,
        slot: nameSlot,
        source: 'name',
        confidence: 0.88,
        bounds,
        candidates: [{ slot: nameSlot, confidence: 0.88, reason: '来自部件名称语义' }],
      });
      continue;
    }

    // Priority 5: Geometry / spatial topology inference
    if (!loosePartsDetected) {
      const geo = inferSlotFromGeometry(bounds, overall, facing);
      rawMatches.push({
        partId: part.partId,
        displayName,
        slot: geo.slot,
        source: 'geometry',
        confidence: geo.confidence,
        bounds,
        candidates: geo.candidates,
      });
    } else {
      rawMatches.push({
        partId: part.partId,
        displayName,
        slot: null,
        source: 'unmatched',
        confidence: 0,
        bounds,
        candidates: [],
        skippedReason: '散件缺少名称和布局信息，请手动指定语义部位',
      });
    }
  }

  // Detect chibi proportions from head-to-total-height ratio.
  const headMatch = rawMatches.find((m) => m.slot === 'head');
  const detectedChibi = Boolean(headMatch && headMatch.bounds.height / overall.height >= 0.30);
  const template: AutoRigTemplateId = options.template ?? (detectedChibi ? 'chibi' : 'standard-humanoid');

  // Detect ambiguities (multiple parts mapping to the same semantic slot).
  const bySlot = new Map<CharacterSemanticSlot, AutoRigPartMatch[]>();
  for (const match of rawMatches) {
    if (!match.slot) continue;
    const list = bySlot.get(match.slot) ?? [];
    list.push(match);
    bySlot.set(match.slot, list);
  }
  const ambiguities: AutoRigPartAmbiguity[] = [];
  const primaryPartBySlot = new Map<CharacterSemanticSlot, AutoRigPartMatch>();
  const extraPartsBySlot = new Map<CharacterSemanticSlot, AutoRigPartMatch[]>();

  for (const [slot, matches] of bySlot.entries()) {
    // Sort by highest confidence (manual/existing-bone win over name/geometry), then larger area
    const sorted = [...matches].sort(
      (a, b) => b.confidence - a.confidence || (b.bounds.width * b.bounds.height) - (a.bounds.width * a.bounds.height),
    );
    primaryPartBySlot.set(slot, sorted[0]!);
    if (sorted.length > 1) {
      extraPartsBySlot.set(slot, sorted.slice(1));
      // Only report ambiguity if top candidates aren't already manually disambiguated
      if (sorted[0]!.source !== 'manual') {
        ambiguities.push({
          slot,
          partIds: sorted.map((m) => m.partId),
          reason: `多个部件同时匹配到「${semanticSlotLabel(slot)}」，主绑定已优先选用最高置信度部件，其余挂接为随动子骨，可人工调整。`,
        });
      }
    }
  }

  // Determine which bones to preserve (supplement mode preserves ALL existing bones!).
  const preservedBoneIds: string[] = [];
  const plannedBones: AutoRigPlannedBone[] = [];
  const keyBySlot = new Map<CharacterSemanticSlot, string>();
  const restWorldByKey = new Map<string, AffineMatrix2D>();

  if (mode === 'supplement' && existingBones.length > 0) {
    const existingWorlds = characterBoneWorldRestTransforms(character);
    for (const bone of existingBones) {
      const world = existingWorlds?.get(bone.id) ?? { a: 1, b: 0, c: 0, d: 1, tx: bone.restLocal.x, ty: bone.restLocal.y };
      const length = bone.length ?? 24;
      const head = { x: world.tx, y: world.ty };
      const tail = { x: world.tx + world.a * length, y: world.ty + world.b * length };
      const slot = bone.semanticSlot ?? inferSemanticSlotFromName(bone.name) ?? undefined;
      preservedBoneIds.push(bone.id);
      if (slot && !keyBySlot.has(slot)) keyBySlot.set(slot, bone.id);
      restWorldByKey.set(bone.id, world);
      plannedBones.push({
        key: bone.id,
        existingBoneId: bone.id,
        name: bone.name ?? (slot ? semanticSlotLabel(slot) : '骨骼'),
        ...(slot ? { semanticSlot: slot } : {}),
        parentKey: bone.parentBoneId,
        ...(bone.partId ? { partId: bone.partId } : {}),
        worldHead: head,
        worldTail: tail,
        restLocal: { ...bone.restLocal },
        length,
        ...(bone.minDeg !== undefined ? { minDeg: bone.minDeg } : {}),
        ...(bone.maxDeg !== undefined ? { maxDeg: bone.maxDeg } : {}),
        ...(bone.inheritRotation !== undefined ? { inheritRotation: bone.inheritRotation } : {}),
        status: 'manual',
        confidence: 1,
        preserved: true,
      });
    }
  }

  // Decide which semantic slots need to be created.
  const activeSlots = new Set<CharacterSemanticSlot>(primaryPartBySlot.keys());
  // If we have legs or arms or head and no root/hips/torso exists yet, synthesize a virtual hips root so the tree has a single legal root!
  const hasRoot = plannedBones.some((b) => b.parentKey === null);
  if (!hasRoot && activeSlots.size > 0 && !activeSlots.has('root') && !activeSlots.has('hips') && !activeSlots.has('torso') && !activeSlots.has('spine')) {
    activeSlots.add('hips');
  }

  const orderedNewSlots = AUTORIG_CANONICAL_BUILD_ORDER.filter(
    (slot) => activeSlots.has(slot) && !keyBySlot.has(slot),
  );

  // Helper to find primary child part bounds for aiming bone tails naturally.
  const primaryChildBounds = (slot: CharacterSemanticSlot): AutoRigRect | undefined => {
    const childMap: Partial<Record<CharacterSemanticSlot, readonly CharacterSemanticSlot[]>> = {
      root: ['hips', 'spine', 'torso'],
      hips: ['spine', 'torso', 'chest'],
      spine: ['torso', 'chest', 'neck'],
      torso: ['chest', 'neck', 'head'],
      chest: ['neck', 'head'],
      neck: ['head'],
      'upperArm.L': ['lowerArm.L', 'hand.L'],
      'lowerArm.L': ['hand.L'],
      'upperArm.R': ['lowerArm.R', 'hand.R'],
      'lowerArm.R': ['hand.R'],
      'upperLeg.L': ['lowerLeg.L', 'foot.L'],
      'lowerLeg.L': ['foot.L'],
      'upperLeg.R': ['lowerLeg.R', 'foot.R'],
      'lowerLeg.R': ['foot.R'],
    };
    for (const candidate of childMap[slot] ?? []) {
      const m = primaryPartBySlot.get(candidate);
      if (m) return m.bounds;
    }
    return undefined;
  };

  for (const slot of orderedNewSlots) {
    if (plannedBones.length >= CHARACTER_BONE_MAX_COUNT) {
      warnings.push(`骨骼数量已达上限（${CHARACTER_BONE_MAX_COUNT}），剩余部件未自动建骨。`);
      break;
    }
    const spec = AUTORIG_SLOT_SPECS[slot];
    const partMatch = primaryPartBySlot.get(slot);
    // Find nearest present parent in hierarchy, or fall back to existing root if already present.
    let parentKey: string | null = null;
    let parentBounds: AutoRigRect | undefined;
    for (const candidateParent of spec.parentCandidates) {
      const foundKey = keyBySlot.get(candidateParent);
      if (foundKey) {
        parentKey = foundKey;
        parentBounds = primaryPartBySlot.get(candidateParent)?.bounds;
        break;
      }
    }
    if (parentKey === null && plannedBones.length > 0) {
      parentKey = plannedBones[0]!.key;
    }

    // Preserve existing bone ID on rebind if a bone with the same semantic slot existed.
    const inheritedBone = mode === 'rebind' ? existingBoneBySlot.get(slot) : undefined;
    const key = inheritedBone?.id ?? `slot:${slot}`;
    const override = options.jointOverrides?.[key] ?? options.jointOverrides?.[slot];
    if (override?.skip) continue;

    const bounds = partMatch?.bounds ?? {
      minX: overall.cx - overall.width * 0.12,
      minY: overall.minY + overall.height * 0.48,
      maxX: overall.cx + overall.width * 0.12,
      maxY: overall.minY + overall.height * 0.58,
      width: overall.width * 0.24,
      height: overall.height * 0.10,
      cx: overall.cx,
      cy: overall.minY + overall.height * 0.53,
    };

    const computed = computeJointFromPartGeometry(
      slot,
      bounds,
      parentBounds,
      primaryChildBounds(slot),
      overall,
      facing,
    );
    const worldHead = override?.head ?? computed.head;
    const worldTail = override?.tail ?? computed.tail;
    const length = Math.max(4, Math.hypot(worldTail.x - worldHead.x, worldTail.y - worldHead.y));
    const worldAngleRad = Math.atan2(worldTail.y - worldHead.y, worldTail.x - worldHead.x);
    const parentRestWorld = parentKey ? (restWorldByKey.get(parentKey) ?? null) : null;
    const restLocal = worldRestToLocal(parentRestWorld, worldHead, worldAngleRad, true);
    const localMat = characterBoneRestLocalMatrix(restLocal);
    const worldMat = parentRestWorld ? multiplyAffineMatrices(parentRestWorld, localMat) : localMat;

    keyBySlot.set(slot, key);
    restWorldByKey.set(key, worldMat);
    const status: AutoRigJointStatus = override
      ? 'manual'
      : partMatch
        ? (partMatch.confidence >= 0.75 ? 'detected' : 'uncertain')
        : 'inferred';

    plannedBones.push({
      key,
      ...(inheritedBone ? { existingBoneId: inheritedBone.id } : {}),
      name: semanticSlotLabel(slot),
      semanticSlot: slot,
      parentKey,
      ...(partMatch ? { partId: partMatch.partId } : {}),
      worldHead,
      worldTail,
      restLocal,
      length,
      minDeg: spec.minDeg,
      maxDeg: spec.maxDeg,
      inheritRotation: true,
      status,
      confidence: partMatch?.confidence ?? 0.6,
      preserved: false,
    });

    // Attach any extra parts matched to the same slot as child follower bones (V1.04 multi-part follow).
    const extras = extraPartsBySlot.get(slot) ?? [];
    for (const [extraIndex, extra] of extras.entries()) {
      if (plannedBones.length >= CHARACTER_BONE_MAX_COUNT) break;
      if (existingBoneByPartId.has(extra.partId) && mode === 'supplement') continue;
      const extraKey = `extra:${slot}:${extraIndex}:${extra.partId}`;
      const extraHead = { x: extra.bounds.cx, y: extra.bounds.cy };
      const extraTail = { x: extra.bounds.cx, y: extra.bounds.maxY };
      const extraLen = Math.max(8, Math.hypot(extraTail.x - extraHead.x, extraTail.y - extraHead.y));
      const extraAngle = Math.atan2(extraTail.y - extraHead.y, extraTail.x - extraHead.x);
      const extraRestLocal = worldRestToLocal(worldMat, extraHead, extraAngle, true);
      const extraWorldMat = multiplyAffineMatrices(worldMat, characterBoneRestLocalMatrix(extraRestLocal));
      restWorldByKey.set(extraKey, extraWorldMat);
      plannedBones.push({
        key: extraKey,
        name: extra.displayName.slice(0, 48),
        parentKey: key,
        partId: extra.partId,
        worldHead: extraHead,
        worldTail: extraTail,
        restLocal: extraRestLocal,
        length: extraLen,
        minDeg: -180,
        maxDeg: 180,
        inheritRotation: true,
        status: 'inferred',
        confidence: extra.confidence,
        preserved: false,
      });
    }
  }

  // Supplement mode: also bind any unmatched visible non-protected parts that have no bone yet
  // as child bones of the nearest existing/planned bone by center distance, if any root exists.
  if (plannedBones.length > 0) {
    const alreadyBoundParts = new Set(plannedBones.flatMap((b) => (b.partId ? [b.partId] : [])));
    for (const match of rawMatches) {
      if (plannedBones.length >= CHARACTER_BONE_MAX_COUNT) break;
      if (match.skippedReason || alreadyBoundParts.has(match.partId)) continue;
      if (match.slot && primaryPartBySlot.get(match.slot)?.partId === match.partId) continue;
      // Find nearest bone head/center
      let nearest = plannedBones[0]!;
      let bestDist = Infinity;
      for (const bone of plannedBones) {
        const d = Math.hypot(bone.worldHead.x - match.bounds.cx, bone.worldHead.y - match.bounds.cy);
        if (d < bestDist) {
          bestDist = d;
          nearest = bone;
        }
      }
      const parentWorld = restWorldByKey.get(nearest.key) ?? null;
      const head = { x: match.bounds.cx, y: match.bounds.cy };
      const tail = { x: match.bounds.cx, y: match.bounds.maxY };
      const len = Math.max(8, Math.hypot(tail.x - head.x, tail.y - head.y));
      const angle = Math.atan2(tail.y - head.y, tail.x - head.x);
      const restLocal = worldRestToLocal(parentWorld, head, angle, true);
      const extraKey = `unmatched:${match.partId}`;
      const worldMat = parentWorld
        ? multiplyAffineMatrices(parentWorld, characterBoneRestLocalMatrix(restLocal))
        : characterBoneRestLocalMatrix(restLocal);
      restWorldByKey.set(extraKey, worldMat);
      plannedBones.push({
        key: extraKey,
        name: match.displayName.slice(0, 48),
        parentKey: nearest.key,
        partId: match.partId,
        worldHead: head,
        worldTail: tail,
        restLocal,
        length: len,
        minDeg: -180,
        maxDeg: 180,
        inheritRotation: true,
        status: 'uncertain',
        confidence: 0.4,
        preserved: false,
      });
    }
  }

  const motionEvidence = authoredHandMotionEvidence(project, character);
  return {
    characterId: character.id,
    template,
    mode,
    facing,
    detectedChibi,
    loosePartsDetected,
    parts: rawMatches.map(match => {
      const evidence = motionEvidence.get(match.partId);
      return evidence && !match.skippedReason ? { ...match, motionEvidence: evidence } : match;
    }),
    ambiguities,
    bones: plannedBones,
    preservedBoneIds,
    warnings,
  };
}

/**
 * Generates template-based layout placement suggestions for loose batch-imported
 * image assets (V1.02/Q10: "散件缺少布局时允许模板建议及人工拖动").
 */
export function suggestLoosePartsTemplateLayout(
  assets: readonly { readonly id: string; readonly name: string; readonly width: number; readonly height: number }[],
  options: { readonly template?: AutoRigTemplateId; readonly targetHeight?: number } = {},
): LoosePartLayoutSuggestion[] {
  const template = options.template ?? 'standard-humanoid';
  const targetHeight = options.targetHeight ?? 480;
  const targetWidth = targetHeight * 0.6;
  const anchorKey = template === 'chibi' ? 'chibi' : 'standard';

  return assets.map((asset, index) => {
    const slot = inferSemanticSlotFromName(asset.name);
    const spec = slot ? AUTORIG_SLOT_SPECS[slot] : undefined;
    const anchor = spec?.layoutAnchor[anchorKey];
    const centerX = anchor ? anchor.x * targetWidth : ((index % 4) - 1.5) * 90;
    const centerY = anchor ? (anchor.y - 0.5) * targetHeight : Math.floor(index / 4) * 90;
    const drawOrder = slot ? AUTORIG_DEFAULT_DRAW_ORDER[slot] : 80 + index;
    return {
      assetId: asset.id,
      displayName: asset.name,
      slot,
      drawOrder,
      restTransform: {
        a: 1,
        b: 0,
        c: 0,
        d: 1,
        tx: centerX - asset.width / 2,
        ty: centerY - asset.height / 2,
      },
    };
  });
}

/**
 * R004: Recomputes `parentKey` (re-parenting across skipped ancestors while keeping a
 * valid single-root tree), `length`, and parent-relative `restLocal` (`x`, `y`,
 * `rotationDeg`) top-down from every bone's character-space `worldHead` and `worldTail`.
 *
 * Ensures editing ANY joint (root, shoulder, elbow, knee, or skipping intermediate bones)
 * propagates exact `restLocal` coordinates to the edited bone AND every descendant so
 * draft preview, formal bone tree, bitmap skinning, and part splitting stay 100% aligned.
 */
export function recomputePlannedBonesHierarchy(
  plannedBones: readonly AutoRigPlannedBone[],
): AutoRigPlannedBone[] {
  if (plannedBones.length === 0) return [];

  const byKey = new Map<string, AutoRigPlannedBone>(
    plannedBones.map((bone) => [bone.key, bone] as const),
  );

  // 1. Resolve effective active parentKey for every active bone (walking past skipped ancestors)
  const effectiveParentByKey = new Map<string, string | null>();
  const activeKeys: string[] = [];
  for (const bone of plannedBones) {
    if (bone.skipped) continue;
    activeKeys.push(bone.key);
    let cursor = bone.parentKey;
    const visited = new Set<string>([bone.key]);
    while (cursor !== null) {
      if (visited.has(cursor)) {
        cursor = null;
        break;
      }
      visited.add(cursor);
      const candidate = byKey.get(cursor);
      if (!candidate) {
        cursor = null;
        break;
      }
      if (!candidate.skipped) break;
      cursor = candidate.parentKey;
    }
    effectiveParentByKey.set(bone.key, cursor);
  }

  // Enforce a valid single-root tree among active bones
  const activeRoots = activeKeys.filter((key) => effectiveParentByKey.get(key) === null);
  const primaryRootKey: string | null = activeRoots[0] ?? activeKeys[0] ?? null;
  if (primaryRootKey !== null) {
    effectiveParentByKey.set(primaryRootKey, null);
    for (const rootKey of activeRoots.slice(1)) {
      effectiveParentByKey.set(rootKey, primaryRootKey);
    }
  }

  // 2. Topological parent-before-child order so every parent world transform is ready
  const orderedActive: string[] = [];
  const placed = new Set<string>();
  const visit = (key: string, trail: Set<string>) => {
    if (placed.has(key)) return;
    if (trail.has(key)) {
      // Break accidental cycle safely onto primary root
      if (key !== primaryRootKey) effectiveParentByKey.set(key, primaryRootKey);
      return;
    }
    trail.add(key);
    const parentKey = effectiveParentByKey.get(key) ?? null;
    if (parentKey !== null && effectiveParentByKey.has(parentKey)) {
      visit(parentKey, trail);
    }
    trail.delete(key);
    if (!placed.has(key)) {
      placed.add(key);
      orderedActive.push(key);
    }
  };
  for (const key of activeKeys) {
    visit(key, new Set<string>());
  }

  // 3. Compute exact character-space world matrix for each active bone and derive restLocal
  const worldByKey = new Map<string, AffineMatrix2D>();
  const updatedByKey = new Map<string, AutoRigPlannedBone>();

  const normalizeAngleDeg = (deg: number): number => {
    let a = ((deg + 180) % 360 + 360) % 360 - 180;
    if (a === -180) a = 180;
    return Number.isFinite(a) ? a : 0;
  };

  for (const key of orderedActive) {
    const bone = byKey.get(key)!;
    const parentKey = effectiveParentByKey.get(key) ?? null;
    const dx = bone.worldTail.x - bone.worldHead.x;
    const dy = bone.worldTail.y - bone.worldHead.y;
    const length = Math.max(4, Math.hypot(dx, dy));
    const worldAngleRad = Math.hypot(dx, dy) > 1e-6 ? Math.atan2(dy, dx) : 0;
    const cos = Math.cos(worldAngleRad);
    const sin = Math.sin(worldAngleRad);
    const worldMatrix: AffineMatrix2D = {
      a: cos,
      b: sin,
      c: -sin,
      d: cos,
      tx: bone.worldHead.x,
      ty: bone.worldHead.y,
    };
    worldByKey.set(key, worldMatrix);

    let restLocal: CharacterBoneRestLocal;
    if (parentKey === null) {
      restLocal = {
        x: bone.worldHead.x,
        y: bone.worldHead.y,
        rotationDeg: normalizeAngleDeg((worldAngleRad * 180) / Math.PI),
      };
    } else {
      const parentWorld = worldByKey.get(parentKey);
      const invParent = parentWorld ? invertAffineMatrix(parentWorld) : null;
      if (invParent) {
        const local = multiplyAffineMatrices(invParent, worldMatrix);
        restLocal = {
          x: local.tx,
          y: local.ty,
          rotationDeg: normalizeAngleDeg((Math.atan2(local.b, local.a) * 180) / Math.PI),
        };
      } else {
        restLocal = {
          x: bone.worldHead.x,
          y: bone.worldHead.y,
          rotationDeg: normalizeAngleDeg((worldAngleRad * 180) / Math.PI),
        };
      }
    }

    updatedByKey.set(key, {
      ...bone,
      parentKey,
      length,
      restLocal,
    });
  }

  return plannedBones.map((bone) => updatedByKey.get(bone.key) ?? bone);
}

/**
 * R005: Merges an incoming planned skeleton (e.g. from V2 image recognition) with an
 * existing AdaptivePartsCharacter skeleton, honoring `supplement` (default: preserves
 * existing Bone IDs, manual joints, part bindings, bindPose, skins & actions) vs
 * `rebind` (reuses matching semanticSlot Bone IDs while replacing geometry/structure).
 */
export function mergePlannedBonesWithExistingSkeleton(
  character: AdaptivePartsCharacter,
  incomingBones: readonly AutoRigPlannedBone[],
  mode: AutoRigApplyMode = 'supplement',
): {
  readonly bones: AutoRigPlannedBone[];
  readonly reusedBoneIds: readonly string[];
  readonly warnings: readonly string[];
} {
  const existingBones = character.bones ?? [];
  if (existingBones.length === 0) {
    return {
      bones: recomputePlannedBonesHierarchy(incomingBones),
      reusedBoneIds: [],
      warnings: [],
    };
  }

  const slotMap = resolveCharacterSemanticBoneSlots(character);
  const existingBySlot = new Map<CharacterSemanticSlot, CharacterBone>();
  const existingSlotCounts = new Map<CharacterSemanticSlot, number>();
  for (const bone of existingBones) {
    const slot = bone.semanticSlot ?? slotMap.get(bone.id)?.slot;
    if (slot) {
      existingSlotCounts.set(slot, (existingSlotCounts.get(slot) ?? 0) + 1);
      if (!existingBySlot.has(slot)) {
        existingBySlot.set(slot, bone);
      }
    }
  }
  const duplicateExistingSlots = new Set<CharacterSemanticSlot>(
    [...existingSlotCounts.entries()].filter(([, count]) => count > 1).map(([slot]) => slot),
  );

  const tree = resolveCharacterBoneTree(character);
  const existingRestWorld = tree.ok
    ? characterBoneWorldRestTransforms(tree)
    : new Map<string, AffineMatrix2D>();
  // R017: Always key existing bones by stable unique Bone ID (`existing:${bone.id}`), NEVER
  // by semantic slot alone, so duplicate semantic slots never collide or drop existing bones!
  const existingKeyByBoneId = new Map<string, string>();
  for (const bone of existingBones) {
    existingKeyByBoneId.set(bone.id, `existing:${bone.id}`);
  }

  const reusedBoneIds: string[] = [];
  const warnings: string[] = [];
  if (duplicateExistingSlots.size > 0) {
    warnings.push(
      `检测到重复语义槽位骨骼（${[...duplicateExistingSlots].map((s) => semanticSlotLabel(s)).join('、')}），已全部按原 Bone ID 保留，未自动覆盖。`,
    );
  }

  if (mode === 'rebind') {
    const usedExistingIds = new Set<string>();
    const matched = incomingBones.map((bone) => {
      if (bone.existingBoneId) {
        reusedBoneIds.push(bone.existingBoneId);
        usedExistingIds.add(bone.existingBoneId);
        return bone;
      }
      const existing =
        bone.semanticSlot && !duplicateExistingSlots.has(bone.semanticSlot)
          ? existingBySlot.get(bone.semanticSlot)
          : undefined;
      if (!existing || usedExistingIds.has(existing.id)) return bone;
      reusedBoneIds.push(existing.id);
      usedExistingIds.add(existing.id);
      return {
        ...bone,
        existingBoneId: existing.id,
        ...(bone.partId === undefined && existing.partId ? { partId: existing.partId } : {}),
        ...(bone.minDeg === undefined && existing.minDeg !== undefined ? { minDeg: existing.minDeg } : {}),
        ...(bone.maxDeg === undefined && existing.maxDeg !== undefined ? { maxDeg: existing.maxDeg } : {}),
      };
    });
    return {
      bones: recomputePlannedBonesHierarchy(matched),
      reusedBoneIds,
      warnings,
    };
  }

  // Default `supplement` mode: keep EVERY existing bone (exact ID, geometry, partId, limits),
  // updating only unambiguous joints explicitly edited as `status: 'manual'` in the incoming draft,
  // and append only genuinely missing semantic slots wired onto existing ancestors!
  const incomingBySlot = new Map<CharacterSemanticSlot, AutoRigPlannedBone>();
  for (const bone of incomingBones) {
    if (!bone.skipped && bone.semanticSlot && !incomingBySlot.has(bone.semanticSlot)) {
      incomingBySlot.set(bone.semanticSlot, bone);
    }
  }

  const merged: AutoRigPlannedBone[] = [];
  const usedSlots = new Set<CharacterSemanticSlot>();
  const keyBySlot = new Map<CharacterSemanticSlot, string>();

  for (const bone of existingBones) {
    const slot = bone.semanticSlot ?? slotMap.get(bone.id)?.slot;
    const key = existingKeyByBoneId.get(bone.id)!;
    const parentKey = bone.parentBoneId ? (existingKeyByBoneId.get(bone.parentBoneId) ?? null) : null;
    const rw = existingRestWorld?.get(bone.id) ?? { a: 1, b: 0, c: 0, d: 1, tx: bone.restLocal.x, ty: bone.restLocal.y };
    const len = bone.length ?? 24;
    const worldHead = { x: rw.tx, y: rw.ty };
    const worldTail = { x: rw.tx + rw.a * len, y: rw.ty + rw.b * len };
    // Never auto-override ambiguous duplicate-slot bones with incoming edits
    const isAmbiguousDuplicate = Boolean(slot && duplicateExistingSlots.has(slot));
    const manualIncoming = slot && !isAmbiguousDuplicate ? incomingBySlot.get(slot) : undefined;
    const applyManualOverride = manualIncoming?.status === 'manual';

    if (slot) {
      usedSlots.add(slot);
      if (!keyBySlot.has(slot)) {
        keyBySlot.set(slot, key);
      }
    }
    reusedBoneIds.push(bone.id);

    merged.push({
      key,
      name: applyManualOverride ? manualIncoming!.name : (bone.name ?? (slot ? semanticSlotLabel(slot) : '骨骼')),
      ...(slot ? { semanticSlot: slot } : {}),
      parentKey,
      ...(bone.partId ? { partId: bone.partId } : {}),
      existingBoneId: bone.id,
      restLocal: { ...bone.restLocal },
      worldHead: applyManualOverride ? manualIncoming!.worldHead : worldHead,
      worldTail: applyManualOverride ? manualIncoming!.worldTail : worldTail,
      length: applyManualOverride ? manualIncoming!.length : len,
      ...(bone.minDeg !== undefined ? { minDeg: bone.minDeg } : {}),
      ...(bone.maxDeg !== undefined ? { maxDeg: bone.maxDeg } : {}),
      ...(bone.inheritRotation !== undefined ? { inheritRotation: bone.inheritRotation } : {}),
      status: applyManualOverride ? 'manual' : (bone.rigMeta?.origin === 'inferred' ? 'inferred' : 'detected'),
      confidence: applyManualOverride ? 1 : (bone.rigMeta?.confidence ?? 1),
      preserved: true,
    });
  }

  // Append missing incoming bones wired to existing parent slot if present
  const existingRootKey = merged.find((b) => b.parentKey === null)?.key ?? merged[0]?.key ?? null;
  const incomingKeyToMergedKey = new Map<string, string>();
  for (const bone of incomingBones) {
    if (bone.semanticSlot && keyBySlot.has(bone.semanticSlot)) {
      incomingKeyToMergedKey.set(bone.key, keyBySlot.get(bone.semanticSlot)!);
    } else {
      incomingKeyToMergedKey.set(bone.key, bone.key);
    }
  }

  for (const bone of incomingBones) {
    if (bone.skipped) continue;
    if (bone.semanticSlot && usedSlots.has(bone.semanticSlot)) continue;
    const mappedParentKey = bone.parentKey === null
      ? existingRootKey
      : (incomingKeyToMergedKey.get(bone.parentKey) ?? existingRootKey);
    merged.push({
      ...bone,
      parentKey: mappedParentKey,
      existingBoneId: undefined,
      preserved: false,
    });
    if (bone.semanticSlot) {
      usedSlots.add(bone.semanticSlot);
      keyBySlot.set(bone.semanticSlot, bone.key);
    }
  }

  return {
    bones: recomputePlannedBonesHierarchy(merged),
    reusedBoneIds,
    warnings,
  };
}

export interface ApplyAutoRigPlanResult {
  readonly project: Project;
  readonly characterId: string;
  readonly boneIds: readonly string[];
  readonly boneIdByKey: Readonly<Record<string, string>>;
  readonly preservedBoneIds: readonly string[];
  readonly createdBoneIds: readonly string[];
}

/**
 * Commits a planned bone tree (from V1 part planning OR V2 image recognition)
 * into an AdaptivePartsCharacter in one atomic ProjectSchema-validated update,
 * capturing initial `bindPose` and preserving existing animations/IDs.
 */
export function applyAutoRigPlan(
  project: Project,
  characterId: string,
  plannedBones: readonly AutoRigPlannedBone[],
  options: {
    readonly createId?: () => string;
    readonly saveBindPose?: boolean;
    /** R017: When true (default), preserves existing independent `bindPose[boneId]` for preserved bones and only initializes missing/new bones. */
    readonly preserveExistingBindPose?: boolean;
  } = {},
): ApplyAutoRigPlanResult {
  const createId = options.createId ?? (() => crypto.randomUUID());
  const character = project.characters.find((c) => c.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('目标角色必须是分件角色（Adaptive Parts Character）。');
  }
  const normalizedPlanned = recomputePlannedBonesHierarchy(plannedBones);
  const activePlanned = normalizedPlanned.filter((b) => !b.skipped);
  if (activePlanned.length === 0) {
    throw new Error('自动绑定计划中没有可生成的骨骼。');
  }
  if (activePlanned.length > CHARACTER_BONE_MAX_COUNT) {
    throw new Error(`一个角色最多支持 ${CHARACTER_BONE_MAX_COUNT} 根骨骼。`);
  }

  const boneIdByKey: Record<string, string> = {};
  const preservedBoneIds: string[] = [];
  const createdBoneIds: string[] = [];
  for (const planned of activePlanned) {
    if (planned.existingBoneId) {
      boneIdByKey[planned.key] = planned.existingBoneId;
      preservedBoneIds.push(planned.existingBoneId);
    } else {
      const id = createId();
      boneIdByKey[planned.key] = id;
      createdBoneIds.push(id);
    }
  }

  const validPartIds = new Set(character.parts.map((p) => p.partId));
  const usedPartIds = new Set<string>();
  const finalBones: CharacterBone[] = [];

  for (const planned of activePlanned) {
    const id = boneIdByKey[planned.key]!;
    const parentBoneId = planned.parentKey === null ? null : (boneIdByKey[planned.parentKey] ?? null);
    let partId: string | undefined;
    if (planned.partId && validPartIds.has(planned.partId) && !usedPartIds.has(planned.partId)) {
      partId = planned.partId;
      usedPartIds.add(partId);
    }
    finalBones.push(
      CharacterBoneSchema.parse({
        id,
        name: planned.name.trim().slice(0, 64) || '骨骼',
        parentBoneId,
        ...(partId ? { partId } : {}),
        restLocal: {
          x: planned.restLocal.x,
          y: planned.restLocal.y,
          rotationDeg: planned.restLocal.rotationDeg,
        },
        length: Math.max(0.001, planned.length),
        ...(planned.minDeg !== undefined ? { minDeg: planned.minDeg } : {}),
        ...(planned.maxDeg !== undefined ? { maxDeg: planned.maxDeg } : {}),
        ...(planned.inheritRotation !== undefined ? { inheritRotation: planned.inheritRotation } : {}),
        ...(planned.semanticSlot ? { semanticSlot: planned.semanticSlot } : {}),
        rigMeta: {
          origin: planned.status === 'manual' ? 'manual' : planned.status === 'inferred' ? 'inferred' : 'auto',
          confidence: clamp(planned.confidence, 0, 1),
        },
      }),
    );
  }

  // Ensure valid single root
  const roots = finalBones.filter((b) => b.parentBoneId === null);
  if (roots.length === 0) {
    finalBones[0] = { ...finalBones[0]!, parentBoneId: null };
  } else if (roots.length > 1) {
    const primaryRootId = roots[0]!.id;
    for (let i = 1; i < roots.length; i += 1) {
      const idx = finalBones.findIndex((b) => b.id === roots[i]!.id);
      if (idx >= 0) finalBones[idx] = { ...finalBones[idx]!, parentBoneId: primaryRootId };
    }
  }

  const finalBoneIds = new Set(finalBones.map((b) => b.id));
  const preservedUneditedIds = new Set(
    activePlanned
      .filter((p) => p.preserved && p.status !== 'manual')
      .map((p) => boneIdByKey[p.key]!),
  );
  const preserveExistingBindPose = options.preserveExistingBindPose !== false;
  const nextBindPose: Record<string, CharacterBoneRestLocal> = { ...(character.bindPose ?? {}) };
  if (options.saveBindPose !== false) {
    for (const bone of finalBones) {
      // R017: Preserve original independent bindPose on preserved bones during supplement;
      // initialize bindPose only for missing/newly added bones or explicit rebind/manual edits!
      if (preserveExistingBindPose && nextBindPose[bone.id] && preservedUneditedIds.has(bone.id)) {
        continue;
      }
      nextBindPose[bone.id] = { ...bone.restLocal };
    }
  }
  for (const key of Object.keys(nextBindPose)) {
    if (!finalBoneIds.has(key)) delete nextBindPose[key];
  }

  // R005 + R022: Canonical character + shot dependent pruning BEFORE schema validation
  // so actions/poses/skins referencing removed bones are pruned before AdaptivePartsCharacterSchema.parse!
  const prunedChar = pruneCharacterRigDependents(
    {
      ...character,
      bones: finalBones,
      bindPose: nextBindPose,
    },
    finalBoneIds,
  );
  const nextCharacter = prunedChar.character;
  const nextShots = pruneInvalidCharacterShotReferences(
    project.shots,
    characterId,
    prunedChar.validActionIds,
    finalBoneIds,
  );

  const nextProject = ProjectSchema.parse({
    ...project,
    updatedAt: new Date().toISOString(),
    characters: project.characters.map((c) => (c.id === characterId ? nextCharacter : c)),
    shots: nextShots,
  });

  return {
    project: nextProject,
    characterId,
    boneIds: finalBones.map((b) => b.id),
    boneIdByKey,
    preservedBoneIds,
    createdBoneIds,
  };
}

/**
 * R005 + R022: Single canonical character-level rig dependent pruner.
 * Keeps all valid Part/Bone channels, action identities, and user edits while
 * removing only references to bones that no longer exist in `finalBoneIds`.
 */
export function pruneCharacterRigDependents(
  character: AdaptivePartsCharacter,
  finalBoneIds: ReadonlySet<string>,
): {
  readonly character: AdaptivePartsCharacter;
  readonly removedActionIds: ReadonlySet<string>;
  readonly validActionIds: ReadonlySet<string>;
} {
  const removedActionIds = new Set<string>();
  const nextActions = character.actions?.flatMap((action) => {
    if (!('kind' in action) || !action.boneTracks?.length) return [action];
    const keptTracks = action.boneTracks.filter((t) => finalBoneIds.has(t.boneId));
    if (keptTracks.length === 0 && action.tracks.length === 0) {
      removedActionIds.add(action.id);
      return [];
    }
    return [{ ...action, ...(keptTracks.length > 0 ? { boneTracks: keptTracks } : { boneTracks: undefined }) }];
  });
  const nextMotionMappings = character.motionMappings?.filter(
    (m) => !removedActionIds.has(m.generatedActionId),
  );
  const nextUniversalMappings = character.universalMotionMappings?.filter(
    (m) => !m.generatedActionId || !removedActionIds.has(m.generatedActionId),
  );
  const nextBodyPoses = character.bodyPoses?.flatMap((pose) => {
    if (!pose.bones?.length) return [pose];
    const kept = pose.bones.filter((entry) => finalBoneIds.has(entry.boneId));
    if (kept.length === 0 && pose.parts.length === 0) return [];
    return [{ ...pose, ...(kept.length > 0 ? { bones: kept } : { bones: undefined }) }];
  });
  const nextVectorSkins = character.vectorSkins?.filter((skin) =>
    skin.boneIds.every((id) => finalBoneIds.has(id)),
  );
  const nextBitmapSkins = character.bitmapSkins?.flatMap((skin) => {
    const keptBind = skin.bindBones.filter((b) => finalBoneIds.has(b.boneId));
    if (keptBind.length === 0) return [];
    const fallbackId = keptBind[0]!.boneId;
    const nextWeights = skin.weights.map((vw) => {
      const keptInf = vw.influences.filter((i) => finalBoneIds.has(i.boneId) && i.weight > 0);
      if (keptInf.length === 0) return { vertexIndex: vw.vertexIndex, influences: [{ boneId: fallbackId, weight: 1 }] };
      const sum = keptInf.reduce((s, i) => s + i.weight, 0);
      return {
        vertexIndex: vw.vertexIndex,
        influences: keptInf.map((i) => ({ boneId: i.boneId, weight: i.weight / sum })),
      };
    });
    return [{ ...skin, bindBones: keptBind, weights: nextWeights }];
  });

  const nextCharacter = AdaptivePartsCharacterSchema.parse({
    ...character,
    ...(character.actions ? { actions: nextActions?.length ? nextActions : undefined } : {}),
    ...(character.motionMappings ? { motionMappings: nextMotionMappings?.length ? nextMotionMappings : undefined } : {}),
    ...(character.universalMotionMappings
      ? { universalMotionMappings: nextUniversalMappings?.length ? nextUniversalMappings : undefined }
      : {}),
    ...(character.bodyPoses ? { bodyPoses: nextBodyPoses?.length ? nextBodyPoses : undefined } : {}),
    ...(character.vectorSkins ? { vectorSkins: nextVectorSkins?.length ? nextVectorSkins : undefined } : {}),
    ...(character.bitmapSkins ? { bitmapSkins: nextBitmapSkins?.length ? nextBitmapSkins : undefined } : {}),
  });
  const validActionIds = new Set((nextCharacter.actions ?? []).map((a) => a.id));
  return { character: nextCharacter, removedActionIds, validActionIds };
}

/**
 * R005 + R022: Single canonical Shot-level bone/action reference pruner shared by
 * `applyAutoRigPlan`, GUI (`CharacterAutoRigControl`), and CLI (`desktopAutomationAutoRig`).
 *
 * Cleans ONLY invalid references to removed actions/bones on layers targeting `characterId`:
 * - `shot.timelineEvents` (dangling actions & bone masks — NEVER expands an empty bone mask into full-body!)
 * - `layer.endEffectorLocks`
 * - `layer.characterBoneBasePose`
 * - `layer.shotMotion.tracks` (`character-bone` tracks)
 *
 * Preserves all legal Part/Bone channels, action identities, and untouched layers/shots.
 */
export function pruneInvalidCharacterShotReferences(
  shots: Project['shots'],
  characterId: string,
  validActionIds: ReadonlySet<string>,
  validBoneIds: ReadonlySet<string>,
): Project['shots'] {
  return shots.map((shot) => {
    const ownedLayerIds = new Set(
      shot.layers
        .filter((layer) => layer.source.kind === 'character' && layer.source.characterId === characterId)
        .map((layer) => layer.id),
    );
    if (ownedLayerIds.size === 0) return shot;

    const nextTimelineEvents = shot.timelineEvents.flatMap((event) => {
      if (event.type !== 'character-action' || !ownedLayerIds.has(event.layerId)) return [event];
      if (!validActionIds.has(event.actionId)) return [];
      if (event.mask?.boneIds?.length) {
        const keptBoneIds = event.mask.boneIds.filter((id) => validBoneIds.has(id));
        if (keptBoneIds.length > 0) {
          return [{ ...event, mask: { ...event.mask, boneIds: keptBoneIds } }];
        }
        // R022: Never drop `mask` or `boneIds` when every masked bone was removed!
        // If legal `partIds` remain, keep `boneIds: []` so bone scope stays empty (not all bones);
        // if it was a bone-only mask with zero remaining targets, remove the obsolete event cleanly.
        if (event.mask.partIds?.length) {
          return [{ ...event, mask: { ...event.mask, boneIds: [] } }];
        }
        return [];
      }
      return [event];
    });

    const nextLayers = shot.layers.map((layer) => {
      if (layer.source.kind !== 'character' || layer.source.characterId !== characterId) return layer;
      const nextLocks = layer.endEffectorLocks?.filter((l) => validBoneIds.has(l.boneId));
      const nextBase = layer.characterBoneBasePose
        ? Object.fromEntries(Object.entries(layer.characterBoneBasePose).filter(([id]) => validBoneIds.has(id)))
        : undefined;
      const nextShotMotion = layer.shotMotion
        ? {
            ...layer.shotMotion,
            tracks: layer.shotMotion.tracks.filter(
              (t) => t.target.kind !== 'character-bone' || validBoneIds.has(t.target.boneId),
            ),
          }
        : undefined;
      const nextLayer = { ...layer };
      if (nextLocks !== undefined) {
        if (nextLocks.length > 0) nextLayer.endEffectorLocks = nextLocks;
        else delete nextLayer.endEffectorLocks;
      }
      if (nextBase !== undefined) {
        if (Object.keys(nextBase).length > 0) nextLayer.characterBoneBasePose = nextBase;
        else delete nextLayer.characterBoneBasePose;
      }
      if (nextShotMotion !== undefined) nextLayer.shotMotion = nextShotMotion;
      return nextLayer;
    });

    return {
      ...shot,
      timelineEvents: nextTimelineEvents,
      layers: nextLayers,
    };
  });
}

function approxEqual(a: number | undefined, b: number | undefined, eps = 1e-4): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return Math.abs(a - b) <= eps;
}

function sameRestLocal(a: CharacterBoneRestLocal | undefined, b: CharacterBoneRestLocal | undefined): boolean {
  if (!a || !b) return a === b;
  return approxEqual(a.x, b.x) && approxEqual(a.y, b.y) && approxEqual(a.rotationDeg, b.rotationDeg);
}

/**
 * R022: Verifies whether a prior `applyImageRigDraft` result has ACTUALLY been committed
 * into `project` (comparing real bone coordinates, hierarchy, bindPose, skin, and rebind shot
 * cleanliness — NOT merely checking whether character/bone/skin IDs already existed!).
 */
export function isAutoRigImageResultCommitted(
  project: Project,
  receipt: {
    readonly project: Project;
    readonly characterId: string;
    readonly primaryPartId: string;
    readonly boneIds: readonly string[];
    readonly mode: AutoRigApplyMode;
    readonly skinId?: string;
    readonly generatedSkin?: CharacterBitmapSkin;
  },
): boolean {
  const actualChar = project.characters.find((c) => c.id === receipt.characterId);
  const expectedChar = receipt.project.characters.find((c) => c.id === receipt.characterId);
  if (actualChar?.mode !== 'adaptive-parts' || expectedChar?.mode !== 'adaptive-parts') {
    return false;
  }
  if (!actualChar.parts.some((p) => p.partId === receipt.primaryPartId)) {
    return false;
  }

  const actualBones = actualChar.bones ?? [];
  const expectedBones = expectedChar.bones ?? [];
  if (actualBones.length !== expectedBones.length) return false;
  const actualById = new Map(actualBones.map((b) => [b.id, b] as const));
  for (const exp of expectedBones) {
    const act = actualById.get(exp.id);
    if (!act) return false;
    if (
      act.name !== exp.name ||
      act.parentBoneId !== exp.parentBoneId ||
      act.partId !== exp.partId ||
      act.semanticSlot !== exp.semanticSlot ||
      act.inheritRotation !== exp.inheritRotation ||
      !approxEqual(act.length, exp.length) ||
      !approxEqual(act.minDeg, exp.minDeg) ||
      !approxEqual(act.maxDeg, exp.maxDeg) ||
      !sameRestLocal(act.restLocal, exp.restLocal)
    ) {
      return false;
    }
  }

  const actualBind = actualChar.bindPose ?? {};
  const expectedBind = expectedChar.bindPose ?? {};
  const expectedBindKeys = Object.keys(expectedBind);
  if (Object.keys(actualBind).length !== expectedBindKeys.length) return false;
  for (const key of expectedBindKeys) {
    if (!sameRestLocal(actualBind[key], expectedBind[key])) return false;
  }

  if (receipt.skinId) {
    const actualSkin = actualChar.bitmapSkins?.find((s) => s.id === receipt.skinId);
    if (!actualSkin) return false;
    if (
      receipt.generatedSkin &&
      (actualSkin.partId !== receipt.generatedSkin.partId ||
        actualSkin.vertices.length !== receipt.generatedSkin.vertices.length ||
        actualSkin.triangles.length !== receipt.generatedSkin.triangles.length)
    ) {
      return false;
    }
  }

  if (receipt.mode === 'rebind') {
    const validBoneIds = new Set(expectedBones.map((b) => b.id));
    for (const shot of project.shots) {
      const ownedLayerIds = new Set(
        shot.layers
          .filter((l) => l.source.kind === 'character' && l.source.characterId === receipt.characterId)
          .map((l) => l.id),
      );
      if (ownedLayerIds.size === 0) continue;
      for (const layer of shot.layers) {
        if (!ownedLayerIds.has(layer.id)) continue;
        if (layer.endEffectorLocks?.some((l) => !validBoneIds.has(l.boneId))) return false;
        if (layer.characterBoneBasePose && Object.keys(layer.characterBoneBasePose).some((id) => !validBoneIds.has(id))) {
          return false;
        }
        if (layer.shotMotion?.tracks.some((t) => t.target.kind === 'character-bone' && !validBoneIds.has(t.target.boneId))) {
          return false;
        }
      }
      for (const ev of shot.timelineEvents) {
        if (ev.type === 'character-action' && ownedLayerIds.has(ev.layerId)) {
          if (ev.mask?.boneIds?.some((id) => !validBoneIds.has(id))) return false;
        }
      }
    }
  }

  return true;
}

function affectedRigFieldsSnapshot(character: Character): unknown {
  if (character.mode === 'single-image') {
    return { mode: 'single-image', baseAssetId: character.baseAssetId };
  }
  if (character.mode === 'adaptive-parts') {
    return {
      mode: 'adaptive-parts',
      sourceRootTransform: character.sourceRootTransform,
      parts: character.parts,
      bones: character.bones ?? [],
      bindPose: character.bindPose ?? {},
      bitmapSkins: character.bitmapSkins ?? [],
      vectorSkins: character.vectorSkins ?? [],
    };
  }
  return { mode: character.mode, id: character.id };
}

/**
 * R023: Checks whether affected rig fields (parts, bones, bindPose, skins, baseAssetId)
 * changed concurrently on the target character between `startChar` and `latestChar`.
 * Non-rig edits (character rename, action library edits, expressions, etc.) do NOT conflict!
 */
export function hasAffectedRigConflict(startChar: Character, latestChar: Character): boolean {
  if (startChar.mode !== latestChar.mode) return true;
  return JSON.stringify(affectedRigFieldsSnapshot(startChar)) !== JSON.stringify(affectedRigFieldsSnapshot(latestChar));
}

export interface MergeAutoRigImageResultInput {
  readonly startProject: Project;
  readonly latestProject: Project;
  readonly applied: {
    readonly project: Project;
    readonly characterId: string;
    readonly primaryPartId: string;
    readonly boneIds: readonly string[];
    readonly mode: AutoRigApplyMode;
    readonly skinId?: string;
    readonly generatedSkin?: CharacterBitmapSkin;
  };
  readonly sourceAssetId?: string;
}

export type MergeAutoRigImageResultOutcome =
  | { readonly ok: true; readonly project: Project }
  | {
      readonly ok: false;
      readonly code: 'ASSET_CONFLICT' | 'RIG_CONFLICT' | 'TARGET_MISSING';
      readonly message: string;
    };

export type VerifyAlreadyCommittedOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: 'ASSET_CONFLICT' | 'RIG_CONFLICT' | 'TARGET_MISSING';
      readonly message: string;
    };

/**
 * R026: Verifies that an `alreadyCommitted: true` IPC receipt from Main STILL matches the
 * LIVE Renderer project AFTER `await`!
 *
 * - Rejects if the source image asset was deleted or replaced during `await` (`ASSET_CONFLICT`).
 * - Rejects if the target character was deleted (`TARGET_MISSING`).
 * - Rejects if the user ran Undo or mutated the target character's bones/bindPose/parts/skins
 *   during `await` (`RIG_CONFLICT`), preserving the draft and NEVER silently overwriting edits!
 * - Succeeds when only non-conflicting edits occurred (character rename, action library edits,
 *   unrelated shot edits) or no edits occurred at all.
 */
export function verifyAutoRigAlreadyCommittedOnLiveProject(
  input: MergeAutoRigImageResultInput,
): VerifyAlreadyCommittedOutcome {
  const { startProject, latestProject, applied, sourceAssetId } = input;

  if (sourceAssetId) {
    const startAsset = startProject.assets.find((a) => a.id === sourceAssetId && a.kind === 'image');
    const latestAsset = latestProject.assets.find((a) => a.id === sourceAssetId && a.kind === 'image');
    if (
      !latestAsset ||
      latestAsset.kind !== 'image' ||
      (startAsset?.kind === 'image' &&
        (startAsset.sha256 !== latestAsset.sha256 ||
          startAsset.relativePath !== latestAsset.relativePath ||
          startAsset.width !== latestAsset.width ||
          startAsset.height !== latestAsset.height))
    ) {
      return {
        ok: false,
        code: 'ASSET_CONFLICT',
        message: '源图片素材在确认期间已发生变更或被删除，未将旧回执视为已提交；请重新识别后再应用。',
      };
    }
  }

  const latestChar = latestProject.characters.find((c) => c.id === applied.characterId);
  if (!latestChar) {
    return {
      ok: false,
      code: 'TARGET_MISSING',
      message: '目标角色在确认期间已被删除或撤销，未将旧回执视为已提交；草稿已保留。',
    };
  }

  const startChar = startProject.characters.find((c) => c.id === applied.characterId);
  if (
    !isAutoRigImageResultCommitted(latestProject, applied) ||
    (startChar && hasAffectedRigConflict(startChar, latestChar))
  ) {
    return {
      ok: false,
      code: 'RIG_CONFLICT',
      message: '目标角色在确认期间已被撤销或修改，未将旧回执视为已提交；草稿已保留，请确认后重试。',
    };
  }

  return { ok: true };
}

/**
 * R022 + R023: Single authoritative field-level merger & conflict guard shared by BOTH
 * GUI (`CharacterAutoRigControl`) and CLI (`desktopAutomationAutoRig`) when committing
 * Main's single-allocated `applyImageRigDraft` result onto live `EditorProjectStore`.
 *
 * - Rejects source asset deletion / in-place content replacement (`ASSET_CONFLICT`).
 * - Rejects concurrent edits to the target character's rig fields (`RIG_CONFLICT`).
 * - Preserves concurrent non-conflicting edits on BOTH unrelated shots/characters AND the
 *   SAME character (rename, action library edits, expressions, voice/scale settings, etc.).
 * - Applies complete canonical character + shot cleanup (`endEffectorLocks`,
 *   `characterBoneBasePose`, `shotMotion.tracks`, `timelineEvents` + safe masks).
 */
export function mergeAutoRigImageResultIntoProject(
  input: MergeAutoRigImageResultInput,
): MergeAutoRigImageResultOutcome {
  const { startProject, latestProject, applied, sourceAssetId } = input;

  if (sourceAssetId) {
    const startAsset = startProject.assets.find((a) => a.id === sourceAssetId && a.kind === 'image');
    const latestAsset = latestProject.assets.find((a) => a.id === sourceAssetId && a.kind === 'image');
    if (
      !latestAsset ||
      latestAsset.kind !== 'image' ||
      (startAsset?.kind === 'image' &&
        (startAsset.sha256 !== latestAsset.sha256 ||
          startAsset.relativePath !== latestAsset.relativePath ||
          startAsset.width !== latestAsset.width ||
          startAsset.height !== latestAsset.height))
    ) {
      return {
        ok: false,
        code: 'ASSET_CONFLICT',
        message: '源图片素材在应用期间已发生变更或被删除，未覆盖当前工程；请重新识别后再应用。',
      };
    }
  }

  const appliedChar = applied.project.characters.find((c) => c.id === applied.characterId);
  if (!appliedChar || appliedChar.mode !== 'adaptive-parts') {
    return {
      ok: false,
      code: 'TARGET_MISSING',
      message: '未能定位自动绑定提交的目标角色记录。',
    };
  }

  const startChar = startProject.characters.find((c) => c.id === applied.characterId);
  const latestChar = latestProject.characters.find((c) => c.id === applied.characterId);

  const createdVoice = applied.project.voiceProfiles.find(
    (vp) => vp.id === appliedChar.defaultVoiceProfileId,
  );
  const nextVoiceProfiles =
    createdVoice && !latestProject.voiceProfiles.some((vp) => vp.id === createdVoice.id)
      ? [...latestProject.voiceProfiles, createdVoice]
      : latestProject.voiceProfiles;

  // Case A: Creating a brand-new character
  if (!startChar) {
    if (latestChar) {
      return {
        ok: false,
        code: 'RIG_CONFLICT',
        message: '目标角色在应用期间发生冲突，请确认后重试。',
      };
    }
    const nextProject = ProjectSchema.parse({
      ...latestProject,
      updatedAt: new Date().toISOString(),
      voiceProfiles: nextVoiceProfiles,
      characters: [...latestProject.characters, appliedChar],
    });
    return { ok: true, project: nextProject };
  }

  // Case B: Updating an existing character
  if (!latestChar) {
    return {
      ok: false,
      code: 'TARGET_MISSING',
      message: '目标角色在应用期间已被删除，未写入过期结果。',
    };
  }
  if (hasAffectedRigConflict(startChar, latestChar)) {
    return {
      ok: false,
      code: 'RIG_CONFLICT',
      message: '目标角色的骨架、蒙皮或部件装配在应用期间已被修改，已保留草稿未静默覆盖；请确认后重试。',
    };
  }

  let baseAdaptiveChar: AdaptivePartsCharacter;
  if (latestChar.mode === 'single-image') {
    // Preserve ALL latest non-rig fields (name, actions, expressions, skins, etc.) while
    // reusing Main's exact single-allocated primaryPartId!
    const converted = convertSingleImageCharacterToAdaptiveParts(latestProject, latestChar.id, {
      createId: () => applied.primaryPartId,
    });
    baseAdaptiveChar = converted.project.characters.find(
      (c) => c.id === latestChar.id,
    ) as AdaptivePartsCharacter;
  } else if (latestChar.mode === 'adaptive-parts') {
    baseAdaptiveChar = latestChar;
  } else {
    return {
      ok: false,
      code: 'RIG_CONFLICT',
      message: '目标角色类型不支持整图自动绑定。',
    };
  }

  // Field-level merge: apply ONLY Main's single-allocated rig fields onto `baseAdaptiveChar`
  // so concurrent edits to `latestChar.name`, `latestChar.actions`, `expressions`, etc. survive!
  // Prune dependents BEFORE AdaptivePartsCharacterSchema.parse so rebind-removed bone refs never throw!
  const mergedRawChar: AdaptivePartsCharacter = {
    ...baseAdaptiveChar,
    bones: appliedChar.bones,
    bindPose: appliedChar.bindPose,
    ...(appliedChar.bitmapSkins ? { bitmapSkins: appliedChar.bitmapSkins } : { bitmapSkins: undefined }),
    ...(appliedChar.vectorSkins ? { vectorSkins: appliedChar.vectorSkins } : { vectorSkins: undefined }),
  };

  const finalBoneIds = new Set((mergedRawChar.bones ?? []).map((b) => b.id));
  const pruned = pruneCharacterRigDependents(mergedRawChar, finalBoneIds);
  const finalChar = pruned.character;

  // Run canonical shot cleanup whenever rebind ran or any prior bone was removed
  const priorBoneCount = startChar.mode === 'adaptive-parts' ? (startChar.bones ?? []).length : 0;
  const anyBoneRemoved =
    startChar.mode === 'adaptive-parts' &&
    (startChar.bones ?? []).some((b) => !finalBoneIds.has(b.id));
  const nextShots =
    applied.mode === 'rebind' || anyBoneRemoved || (priorBoneCount > 0 && pruned.removedActionIds.size > 0)
      ? pruneInvalidCharacterShotReferences(
          latestProject.shots,
          applied.characterId,
          pruned.validActionIds,
          finalBoneIds,
        )
      : latestProject.shots;

  const nextProject = ProjectSchema.parse({
    ...latestProject,
    updatedAt: new Date().toISOString(),
    voiceProfiles: nextVoiceProfiles,
    characters: latestProject.characters.map((c) => (c.id === applied.characterId ? finalChar : c)),
    shots: nextShots,
  });
  return { ok: true, project: nextProject };
}

/**
 * Compatible non-destructive conversion from `single-image` Character to
 * `adaptive-parts` Character (V2.04 / Q29–Q31), preserving Character ID,
 * original asset, expressions, talking/mouth config, skins, and all Shot Layer
 * performances. If the Character is already `adaptive-parts`, returns as-is.
 */
export function convertSingleImageCharacterToAdaptiveParts(
  project: Project,
  characterId: string,
  options: {
    readonly createId?: () => string;
    readonly partDisplayName?: string;
  } = {},
): { readonly project: Project; readonly characterId: string; readonly primaryPartId: string; readonly converted: boolean } {
  const createId = options.createId ?? (() => crypto.randomUUID());
  const character = project.characters.find((c) => c.id === characterId);
  if (!character) throw new Error('未找到指定角色。');
  if (character.mode === 'adaptive-parts') {
    const primaryPartId = character.parts[0]?.partId;
    if (!primaryPartId) throw new Error('分件角色缺少部件。');
    return { project, characterId, primaryPartId, converted: false };
  }
  if (character.mode !== 'single-image') {
    throw new Error('仅支持将整图角色或分件角色接入整图自动骨骼绑定。');
  }
  const baseAsset = project.assets.find((a) => a.id === character.baseAssetId);
  if (!baseAsset || baseAsset.kind !== 'image') {
    throw new Error('角色原图素材不存在或不是图片。');
  }
  const primaryPartId = createId();
  const width = baseAsset.width;
  const height = baseAsset.height;
  const part: CharacterPart = {
    partId: primaryPartId,
    source: {
      kind: 'manual',
      sourceId: `single-image:${baseAsset.id}`,
    },
    displayName: options.partDisplayName ?? character.name,
    assetId: baseAsset.id,
    imageMapping: {
      sourceWidth: width,
      sourceHeight: height,
      crop: { x: 0, y: 0, width, height },
      exportScale: 1,
    },
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: -width / 2, ty: -height / 2 },
    drawOrder: 0,
    visible: true,
  };

  const convertedCharacter = AdaptivePartsCharacterSchema.parse({
    id: character.id,
    name: character.name,
    mode: 'adaptive-parts',
    defaultVoiceProfileId: character.defaultVoiceProfileId,
    ...(character.subtitleStylePreference ? { subtitleStylePreference: character.subtitleStylePreference } : {}),
    defaultScale: character.defaultScale,
    defaultFlipX: character.defaultFlipX,
    sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    parts: [part],
    ...(character.expressions.length > 0 ? { expressions: character.expressions } : {}),
    ...(character.defaultExpressionId ? { defaultExpressionId: character.defaultExpressionId } : {}),
    ...(character.mouthOpenAssetId ? { mouthOpenAssetId: character.mouthOpenAssetId } : {}),
    ...(character.mouthOpenVisualSource ? { mouthOpenVisualSource: character.mouthOpenVisualSource } : {}),
    ...(character.mouthPoseSet ? { mouthPoseSet: character.mouthPoseSet } : {}),
    ...(character.talkingAnimationId ? { talkingAnimationId: character.talkingAnimationId } : {}),
    ...(character.talkingAnimationPlayback ? { talkingAnimationPlayback: character.talkingAnimationPlayback } : {}),
    ...(character.expressionTalkingSources ? { expressionTalkingSources: character.expressionTalkingSources } : {}),
    ...(character.actions ? { actions: character.actions } : {}),
    ...(character.skins ? { skins: character.skins } : {}),
    ...(character.defaultSkinId ? { defaultSkinId: character.defaultSkinId } : {}),
    ...(character.importProvenance ? { importProvenance: character.importProvenance } : {}),
    ...(character.appearanceStatus ? { appearanceStatus: character.appearanceStatus } : {}),
  });

  const nextProject = ProjectSchema.parse({
    ...project,
    updatedAt: new Date().toISOString(),
    characters: project.characters.map((c) => (c.id === characterId ? convertedCharacter : c)),
  });
  return { project: nextProject, characterId, primaryPartId, converted: true };
}
