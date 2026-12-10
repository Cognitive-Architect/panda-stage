import { characterBoneProtectedPartIds } from './character-bone-pose';
import { characterPartInstanceBase, isCharacterPartInstanceSourceAvailable, resolveCharacterPartAttachmentAtTime } from './character-part-instance';
import { evaluateShotAtTime, hasFlaGraphicTemporalPlayback, normalizeShotTimeMs, resolveAnimationPlaybackFrameState, type EvaluatedShot } from './evaluate-shot-at-time';
import { evaluateFlaGraphicVisual, type EvaluatedFlaGraphicNode } from './evaluate-fla-graphic';
import { findFlaExtractedShapeRegionByPath } from './fla-shape-vector';
import { isFlaGraphicDefinition } from './models/animation';
import { isFlaGraphicNodeTransformable, resolveFlaGraphicStructureFrame, unapplyFlaGraphicSubtreeViewBox } from './models/flaGraphicStructure';
import { findFlaGraphicStructureNodeAtPath, setFlaGraphicInstanceTransformOverride } from './models/flaGraphicInstanceOverrides';
import type { Layer } from './models/layer';
import type { Project } from './models/project';
import type { Shot } from './models/shot';
import { resolveLayerVisualParts, type LayerVisualParts } from './selectors/visualParts';
import type { AffineMatrix2D } from '../shared/affine-matrix';

const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

// Inspector, Canvas and the transaction revalidate the same immutable Shot
// snapshot and playhead. Share one formal sample instead of running three
// different eligibility checks or rebuilding the character on every render.
const currentSamples = new WeakMap<Project, WeakMap<Shot, {
  timeMs: number;
  evaluated: EvaluatedShot;
  byLayer: Map<string, LayerVisualParts | null>;
}>>();
function getActivePartGraphic(project: Project, shot: Shot, layerId: string, partId: string, timeMs: number) {
  let byShot = currentSamples.get(project);
  if (!byShot) {
    byShot = new WeakMap();
    currentSamples.set(project, byShot);
  }
  let sample = byShot.get(shot);
  if (!sample || sample.timeMs !== timeMs) {
    sample = { timeMs, evaluated: evaluateShotAtTime(shot, timeMs, project), byLayer: new Map() };
    byShot.set(shot, sample);
  }
  if (!sample.byLayer.has(layerId)) {
    const layer = sample.evaluated.layers.find(entry => entry.id === layerId);
    sample.byLayer.set(layerId, layer?.visible && layer.opacity > 0 && !layer.characterAction
      ? resolveLayerVisualParts(project, shot, layer, timeMs, undefined, { collectCandidates: false })
      : null);
  }
  return sample.byLayer.get(layerId)?.parts.find(part =>
    part.source.kind === 'adaptive-part-fla-graphic' && part.source.characterPartId === partId &&
    part.visible !== false && (part.opacity ?? 1) > 0)?.flaGraphic;
}

export function resolveCharacterPartGraphicOccurrence(
  project: Project, shot: Shot, layer: Layer, partId: string, requestedTimeMs: number,
) {
  if (layer.locked || layer.source.kind !== 'character' || !Number.isFinite(requestedTimeMs)) return null;
  const characterId = layer.source.characterId;
  const character = project.characters.find(entry => entry.id === characterId);
  if (character?.mode !== 'adaptive-parts' || characterBoneProtectedPartIds(character).has(partId)) return null;
  const reference = characterPartInstanceBase(project, layer, character, partId);
  if (!reference) return null;
  const shotTimeMs = normalizeShotTimeMs(requestedTimeMs, shot.durationMs);
  const active = resolveCharacterPartAttachmentAtTime(shot.timelineEvents, layer.id, partId, shotTimeMs);
  const baseVisual = layer.characterPartOverrides?.[partId]?.visual;
  const event = active?.attachment.kind === 'source' && isCharacterPartInstanceSourceAvailable(project, active.attachment.visual.source)
    ? active : undefined;
  const base = baseVisual && isCharacterPartInstanceSourceAvailable(project, baseVisual.source) ? baseVisual : undefined;
  const visual = event?.attachment.kind === 'source' ? event.attachment.visual : base;
  const inherited = !visual;
  const source = visual?.source ?? reference.source;
  // A peeled vector region does not own the surrounding Graphic's occurrence.
  // An actively skinned Part is not a rigid matrix projection.
  if (source?.kind !== 'fla-graphic' || source.regionRef || source.regionVector ||
    (visual?.deformation !== 'rigid' && character.vectorSkins?.some(skin => skin.partId === partId))) return null;
  // The stored Part remains intact while a baked action or an appearance
  // channel hides it. Those states do not offer a write target on the stage.
  if (!getActivePartGraphic(project, shot, layer.id, partId, shotTimeMs)?.structureFrame) return null;
  const definition = project.animations.find(entry => entry.id === source.animationId);
  if (!definition || !isFlaGraphicDefinition(definition) || !definition.structure) return null;
  const rootPath = source.nodePath ?? [];
  const playback = !source.nodePath && hasFlaGraphicTemporalPlayback(definition)
    ? resolveAnimationPlaybackFrameState(definition, layer.startTimeMs ?? 0, 0, { mode: 'loop', endBehavior: 'hold' }, shotTimeMs)
    : null;
  const exposureFrameOrdinal = playback?.frame.ordinal ??
    (source.nodePath ? source.poseFrameOrdinal : undefined) ?? definition.frames[0]?.ordinal ?? 0;
  const resolved = resolveFlaGraphicStructureFrame(definition.structure, exposureFrameOrdinal);
  if (!resolved || (rootPath.length && !findFlaGraphicStructureNodeAtPath(definition.structure, resolved.authoredOrdinal, rootPath))) return null;
  return {
    partId, source, definition, event, inherited, visual, rootPath, shotTimeMs,
    exposureFrameOrdinal, frameOrdinal: resolved.authoredOrdinal,
    internalTimeMs: playback?.internalTimeMs,
    sourceIdentity: JSON.stringify([
      characterId, event?.id ?? 'base', source.animationId,
      source.poseFrameOrdinal ?? null, rootPath, visual?.alignment ?? IDENTITY, visual?.deformation ?? null,
    ]),
  };
}

export interface CharacterPartGraphicTransformInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly partId: string;
  readonly shotTimeMs: number;
  readonly sourceIdentity: string;
  readonly frameOrdinal: number;
  readonly nodePath: readonly string[];
  readonly matrix: AffineMatrix2D;
}

export function updateCharacterPartGraphicTransform(project: Project, input: CharacterPartGraphicTransformInput): Project {
  const shot = project.shots.find(candidate => candidate.id === input.shotId);
  const layer = shot?.layers.find(candidate => candidate.id === input.layerId);
  if (!shot || !layer || !Object.values(input.matrix).every(Number.isFinite)) return project;
  const occurrence = resolveCharacterPartGraphicOccurrence(project, shot, layer, input.partId, input.shotTimeMs);
  if (!occurrence || occurrence.sourceIdentity !== input.sourceIdentity || occurrence.frameOrdinal !== input.frameOrdinal ||
    !occurrence.rootPath.every((segment, index) => input.nodePath[index] === segment)) return project;
  const { source, definition, event, visual } = occurrence;
  const node = findFlaGraphicStructureNodeAtPath(definition.structure!, input.frameOrdinal, input.nodePath);
  const extracted = !node ? findFlaExtractedShapeRegionByPath(
    definition.flaGraphicSharedShapeOverrides?.[String(input.frameOrdinal)], input.nodePath,
  ) : null;
  if ((!node || !isFlaGraphicNodeTransformable(node)) && !extracted) return project;
  const baseline = evaluateFlaGraphicVisual({
    definition, frameOrdinal: occurrence.exposureFrameOrdinal,
    internalTimeMs: occurrence.internalTimeMs, mode: 'instance',
  });
  const find = (nodes: readonly EvaluatedFlaGraphicNode[]): EvaluatedFlaGraphicNode | undefined => {
    for (const candidate of nodes) {
      if (candidate.path.length === input.nodePath.length &&
        candidate.path.every((segment, i) => segment === input.nodePath[i])) return candidate;
      const child = find(candidate.children);
      if (child) return child;
    }
  };
  const evaluated = find(baseline?.layers?.flatMap(entry => entry.nodes) ?? []);
  const baseMatrix = extracted?.entry.localTransform ??
    (node && evaluated ? unapplyFlaGraphicSubtreeViewBox(node, evaluated.localTransform) : node?.localTransform);
  if (!baseMatrix) return project;
  const overrides = setFlaGraphicInstanceTransformOverride(
    source.instanceTransformOverrides, input.frameOrdinal, input.nodePath, baseMatrix, input.matrix,
  );
  if (overrides === source.instanceTransformOverrides) return project;
  const nextSource = { ...source };
  if (overrides) nextSource.instanceTransformOverrides = overrides;
  else delete nextSource.instanceTransformOverrides;
  const nextVisual = { ...visual, alignment: visual?.alignment ?? IDENTITY, source: nextSource };
  const nextShot = event ? {
    ...shot, timelineEvents: shot.timelineEvents.map(candidate => candidate === event
      ? { ...event, attachment: { kind: 'source' as const, visual: nextVisual } }
      : candidate),
  } : {
    ...shot, layers: shot.layers.map(candidate => {
      if (candidate !== layer) return candidate;
      const overridesByPart = { ...layer.characterPartOverrides };
      // Preserve independent TRS/appearance changes on this Part.
      const basePartOverride = { ...overridesByPart[input.partId], visual: nextVisual };
      // Editing an inherited Graphic may materialize a sparse instance source,
      // but a no-op never replaces the inherited source.
      overridesByPart[input.partId] = basePartOverride;
      return { ...layer, characterPartOverrides: overridesByPart };
    }),
  };
  return { ...project, updatedAt: new Date().toISOString(), shots: project.shots.map(candidate => candidate === shot ? nextShot : candidate) };
}
