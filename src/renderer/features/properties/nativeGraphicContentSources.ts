import {
  isFlaGraphicDefinition,
  isNativeFlaGraphicDefinition,
  type FlaGraphicDefinition,
  type FlaGraphicStructure,
  type FlaGraphicStructureFrame,
  type FlaGraphicStructureNode,
  type ImageAsset,
  type NativeGraphicNodeSource,
  type Project,
} from '../../../domain';
import { structureNodeLabel } from './flaGraphicStructureTreeModel';

/**
 * Issue #1488 content-source projection for the structure tree picker.
 *
 * The picker offers only *real* editable sources: a node address inside a
 * structured FLA Graphic Definition (vector Shape or already-bound media), or an
 * existing project image asset used as already-bound media. Nothing is
 * fabricated here; the write path re-resolves every address against the live
 * Project and describes the source through the same domain resolution.
 */

export type NativeGraphicContentSourceKind = 'vector' | 'media';

export interface NativeGraphicSourceDefinitionOption {
  readonly id: string;
  readonly name: string;
  readonly isNative: boolean;
  /** Authored keyframes only; held exposure cells expose an earlier frame. */
  readonly authoredFrameOrdinals: readonly number[];
}

export interface NativeGraphicNodeCandidate {
  readonly key: string;
  readonly definitionId: string;
  readonly definitionName: string;
  readonly frameOrdinal: number;
  readonly nodePath: readonly string[];
  readonly label: string;
  readonly kind: NativeGraphicContentSourceKind;
  readonly assetId?: string;
  readonly assetName?: string;
  readonly source: NativeGraphicNodeSource;
}

function authoredFrames(definition: FlaGraphicDefinition): FlaGraphicStructureFrame[] {
  return (definition.structure?.frames ?? []).filter(
    (frame) => frame.holdFromOrdinal === undefined,
  );
}

/** Structured Graphic Definitions that can provide real editable node sources. */
export function listNativeGraphicSourceDefinitions(
  project: Project,
): NativeGraphicSourceDefinitionOption[] {
  return project.animations
    .filter(
      (animation): animation is FlaGraphicDefinition =>
        isFlaGraphicDefinition(animation) && Boolean(animation.structure),
    )
    .map((definition) => ({
      id: definition.id,
      name: definition.name,
      isNative: isNativeFlaGraphicDefinition(definition),
      authoredFrameOrdinals: authoredFrames(definition).map((frame) => frame.ordinal),
    }));
}

/** Real project images available as already-bound media (never fabricated). */
export function listNativeGraphicMediaAssets(project: Project): ImageAsset[] {
  return project.assets.filter((asset): asset is ImageAsset => asset.kind === 'image');
}

function isEditableShapeLeaf(
  node: FlaGraphicStructureNode,
): node is Extract<FlaGraphicStructureNode, { type: 'opaque' }> {
  return (
    node.type === 'opaque' &&
    node.opaqueKind === 'shape' &&
    Boolean(node.fallbackViewBox) &&
    (node.authored === 'native' || Boolean(node.fallbackAssetId))
  );
}

function isBoundMediaLeaf(node: FlaGraphicStructureNode): node is Extract<
  FlaGraphicStructureNode,
  { type: 'bitmap' }
> {
  return node.type === 'bitmap' && Boolean(node.assetId);
}

interface CandidateWalk {
  readonly project: Project;
  readonly definition: FlaGraphicDefinition;
  readonly structure: FlaGraphicStructure;
  readonly frameOrdinal: number;
  readonly candidates: NativeGraphicNodeCandidate[];
}

function walkCandidateNodes(
  walk: CandidateWalk,
  nodes: readonly FlaGraphicStructureNode[],
  parentPath: readonly string[],
  depth: number,
): void {
  if (depth > 32) return;
  for (const node of [...nodes].sort((left, right) => left.drawOrder - right.drawOrder)) {
    const nodePath = [...parentPath, node.id];
    const base = {
      key: `${walk.definition.id}:${walk.frameOrdinal}:${JSON.stringify(nodePath)}`,
      definitionId: walk.definition.id,
      definitionName: walk.definition.name,
      frameOrdinal: walk.frameOrdinal,
      nodePath,
      source: {
        kind: 'graphic-node' as const,
        animationId: walk.definition.id,
        frameOrdinal: walk.frameOrdinal,
        nodePath,
      },
    };
    if (isBoundMediaLeaf(node)) {
      const asset = walk.project.assets.find(
        (candidate) => candidate.id === node.assetId && candidate.kind === 'image',
      );
      walk.candidates.push({
        ...base,
        label:
          asset?.kind === 'image'
            ? asset.name
            : structureNodeLabel(node, walk.structure),
        kind: 'media',
        assetId: node.assetId,
        ...(asset?.kind === 'image' ? { assetName: asset.name } : {}),
      });
      continue;
    }
    if (isEditableShapeLeaf(node)) {
      walk.candidates.push({
        ...base,
        label: node.sourceRef
          ? `${structureNodeLabel(node, walk.structure)} · ${node.sourceRef}`
          : structureNodeLabel(node, walk.structure),
        kind: 'vector',
      });
      continue;
    }
    // Groups/symbols are containers: only their real leaf content is offered.
    if (node.type === 'group') {
      walkCandidateNodes(walk, node.children, nodePath, depth + 1);
    }
  }
}

/**
 * Lists real leaf content sources of one Definition frame (nested leaves keep
 * their full node path, so a nested source is addressed exactly).
 */
export function listNativeGraphicNodeCandidates(
  project: Project,
  animationId: string,
  frameOrdinal: number,
): NativeGraphicNodeCandidate[] {
  const definition = project.animations.find(
    (animation): animation is FlaGraphicDefinition =>
      animation.id === animationId && isFlaGraphicDefinition(animation),
  );
  const structure = definition?.structure;
  if (!definition || !structure) return [];
  const frame = structure.frames.find((candidate) => candidate.ordinal === frameOrdinal);
  if (!frame || frame.holdFromOrdinal !== undefined) return [];
  const walk: CandidateWalk = {
    project,
    definition,
    structure,
    frameOrdinal,
    candidates: [],
  };
  for (const layer of frame.layers) {
    walkCandidateNodes(walk, layer.nodes, [], 0);
  }
  return walk.candidates;
}
