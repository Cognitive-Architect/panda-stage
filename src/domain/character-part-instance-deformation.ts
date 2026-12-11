import { resolveCharacterBoneTree } from './character-bone-pose';
import { isCharacterPartInstanceSourceAvailable, resolveCharacterPartInstanceBaseSource } from './character-part-instance';
import { evaluateVectorSkinDeformation } from './character-vector-skin';
import { evaluateFlaGraphicVisual, type EvaluatedFlaGraphicNode, type EvaluatedFlaGraphicVisual } from './evaluate-fla-graphic';
import { hasFlaGraphicTemporalPlayback } from './evaluate-shot-at-time';
import { selectFlaGraphicSubtreeVisual } from './fla-graphic-subtree';
import { isFlaGraphicDefinition, type FlaGraphicDefinition } from './models/animation';
import type { AdaptivePartsCharacter, CharacterPartVisualSource } from './models/character';
import type { CharacterPartInstanceVisual, Layer } from './models/layer';
import type { Project } from './models/project';
import type { CharacterPartAttachmentEvent } from './models/timeline-event';

export function characterPartSkinDefinition(project: Project, source: CharacterPartVisualSource): FlaGraphicDefinition | undefined {
  if (source.kind !== 'fla-graphic') return undefined;
  return project.animations.find((candidate): candidate is FlaGraphicDefinition =>
    isFlaGraphicDefinition(candidate) && candidate.id === source.animationId && !!candidate.structure);
}

/**
 * Evaluates the authored frame and isolates its exact subtree/region, shared by
 * weight authoring and instance replacement compatibility checks.
 */
export function characterPartSkinSourceVisual(
  project: Project,
  visualSource: CharacterPartVisualSource,
): EvaluatedFlaGraphicVisual | null {
  if (visualSource.kind !== 'fla-graphic') return null;
  const definition = characterPartSkinDefinition(project, visualSource);
  if (!definition) return null;
  const { nodePath, regionRef, regionVector } = visualSource;
  if (!nodePath && (regionRef || regionVector)) return null;
  const evaluated = evaluateFlaGraphicVisual({
    definition,
    frameOrdinal: visualSource.poseFrameOrdinal ?? definition.frames[0]?.ordinal ?? 0,
    mode: 'instance',
    instanceTransformOverrides: visualSource.instanceTransformOverrides,
  });
  if (!evaluated) return null;
  return nodePath
    ? selectFlaGraphicSubtreeVisual(
        evaluated,
        nodePath,
        regionRef || regionVector ? { ...(regionRef ? { regionRef } : {}), ...(regionVector ? { regionVector } : {}) } : undefined,
      )
    : evaluated;
}

function anchorGeometry(visual: EvaluatedFlaGraphicVisual) {
  const visit = (nodes: readonly EvaluatedFlaGraphicNode[]): unknown[] => nodes.flatMap(node => {
    if (!node.renderable) return [];
    if (node.children.length) return visit(node.children);
    const vectors = node.vectorVisual;
    return vectors ? [{
      path: node.path,
      sourceAddress: node.source.sourceAddress,
      worldTransform: node.worldTransform,
      regions: vectors.regions.map(region => ({
        ref: region.regionRef, source: region.sourceShapeRef, contours: region.contours,
        strokes: region.strokes.map(stroke => ({ closed: stroke.closed, commands: stroke.commands })),
      })),
      residue: vectors.residueStrokes?.map(stroke => ({ closed: stroke.closed, commands: stroke.commands })),
    }] : [];
  });
  return JSON.stringify(visual.layers?.flatMap(layer => visit(layer.nodes)) ?? []);
}

export function replacementKeepsSkin(
  project: Project, character: AdaptivePartsCharacter, partId: string,
  original: CharacterPartVisualSource, replacement: CharacterPartVisualSource,
): boolean {
  if (original.kind !== 'fla-graphic' || replacement.kind !== 'fla-graphic') return false;
  const skin = character.vectorSkins?.find(entry => entry.partId === partId);
  if (!skin) return false;
  const tree = resolveCharacterBoneTree(character);
  if (!tree.ok || skin.boneIds.some(id => !tree.byId.has(id))) return false;
  // Equality at one frame cannot prove a changing whole Graphic has a
  // matching anchor map over its whole playback. Exact inherited identity is
  // handled by the caller; a distinct source must use a static/pinned visual.
  for (const source of [original, replacement]) {
    const definition = project.animations.find(item => item.id === source.animationId);
    if (!definition || !isFlaGraphicDefinition(definition) ||
        (!source.nodePath && hasFlaGraphicTemporalPlayback(definition))) return false;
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

export type CharacterPartInstanceDeformationIssue = 'missing-rigid-binding' | 'incompatible-skin' | 'missing-part';

type DeformationDecision = CharacterPartInstanceDeformationIssue | 'valid';
// Only metadata and source geometry are memoized. Runtime decode readiness
// remains outside this cache, and every new immutable Project revision can
// invalidate the rig, binding, source definitions or the original Part.
const decisions = new WeakMap<Project, WeakMap<Layer, Map<string, WeakMap<CharacterPartInstanceVisual, DeformationDecision>>>>();

function deformationDecision(
  project: Project, layer: Layer, character: AdaptivePartsCharacter, partId: string, visual: CharacterPartInstanceVisual,
): DeformationDecision {
  if (visual.deformation !== 'rigid' && !character.vectorSkins?.some(skin => skin.partId === partId)) return 'valid';
  let layers = decisions.get(project);
  if (!layers) {
    layers = new WeakMap();
    decisions.set(project, layers);
  }
  let parts = layers.get(layer);
  if (!parts) {
    parts = new Map();
    layers.set(layer, parts);
  }
  let candidates = parts.get(partId);
  if (!candidates) {
    candidates = new WeakMap();
    parts.set(partId, candidates);
  }
  const cached = candidates.get(visual);
  if (cached) return cached;
  let result: DeformationDecision;
  if (visual.deformation === 'rigid') {
    const tree = resolveCharacterBoneTree(character);
    result = tree.ok && tree.boneByPart.has(partId) ? 'valid' : 'missing-rigid-binding';
  } else {
    const original = resolveCharacterPartInstanceBaseSource(layer, character, partId);
    if (!original) result = 'missing-part';
    else result = JSON.stringify(original) === JSON.stringify(visual.source) ||
      replacementKeepsSkin(project, character, partId, original, visual.source) ? 'valid' : 'incompatible-skin';
  }
  candidates.set(visual, result);
  return result;
}

export interface CharacterPartInstanceVisualSelection {
  readonly origin: 'event' | 'instance-base' | 'definition';
  readonly visual?: CharacterPartInstanceVisual;
  /** The preferred source is still authored but unavailable to the current rig. */
  readonly deformationIssue?: CharacterPartInstanceDeformationIssue;
}

/** One exact source choice shared by display, staged Graphic authoring, and diagnostics. */
export function resolveCharacterPartInstanceVisualSelection(
  project: Project, layer: Layer, character: AdaptivePartsCharacter, partId: string,
  active?: CharacterPartAttachmentEvent,
  isImageUnavailable?: (assetId: string) => boolean,
): CharacterPartInstanceVisualSelection {
  const base = layer.characterPartOverrides?.[partId]?.visual;
  const event = active?.attachment.kind === 'source' ? active.attachment.visual : undefined;
  let issue: CharacterPartInstanceDeformationIssue | undefined;
  for (const [origin, visual] of [['event', event], ['instance-base', base]] as const) {
    if (!visual || !isCharacterPartInstanceSourceAvailable(project, visual.source, isImageUnavailable)) continue;
    const decision = deformationDecision(project, layer, character, partId, visual);
    if (decision === 'valid') return { origin, visual, ...(issue ? { deformationIssue: issue } : {}) };
    issue ??= decision;
  }
  return { origin: 'definition', ...(issue ? { deformationIssue: issue } : {}) };
}
