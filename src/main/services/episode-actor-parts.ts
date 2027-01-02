import { createHash } from 'node:crypto';
import { z } from 'zod';
import { buildAdaptivePartsFromFlaGraphicSubtrees, collectFlaGraphicSubtreeSelections,
  type FlaGraphicDefinition, type Project } from '../../domain';
import { FlaEditableShapeRegionSchema, type FlaEditableShapeRegion } from '../../domain/fla-shape-vector';
import type { ProductionCacheManager } from './ProductionCacheManager';

export class UnsplittableActorPose extends Error {}

const assembly = z.array(z.strictObject({
  nodePath: z.array(z.string()).min(1), label: z.string().optional(),
  regionRef: z.string().optional(), regionVector: FlaEditableShapeRegionSchema.optional(),
})).min(2);

// Store only the automatic subtree selection, after authorized source import.
// Rebind to this project's nodes and issue fresh part IDs before manual adjustments.
export async function prepareEpisodeActorParts(input: {
  project: Project; definition: FlaGraphicDefinition; sourceSha256: string; poses: Record<string, string>;
  referenceSymbol?: string; baseRegions?: ReadonlyMap<string, FlaEditableShapeRegion>;
  name: string; owner: string; productionCache?: ProductionCacheManager;
}) {
  const { project, definition, productionCache } = input;
  const dependencyHash = createHash('sha256').update(JSON.stringify([
    input.sourceSha256, input.referenceSymbol ?? definition.source.sourceLibraryItemName, Object.values(input.poses), definition.source.canvas, definition.source.anchor,
  ])).digest('hex');
  const descriptor = {
    key: 'actor-parts:' + dependencyHash, projectId: input.owner, category: 'assembled-actor' as const,
    dependencyHash, authorizationScope: 'authorized-local-fla', pipelineVersion: input.baseRegions?.size ? 'actor-vector-subtrees-v2' : 'actor-subtrees-v1',
    deliverySpecHash: 'frame-zero', extension: 'json', allowCrossEpisodeReuse: true,
  };
  const build = (selections: ReturnType<typeof collectFlaGraphicSubtreeSelections>['selections']) =>
    buildAdaptivePartsFromFlaGraphicSubtrees({ project, definition, frameOrdinal: 0, selections, characterName: input.name });
  const hit = await productionCache?.get(descriptor).catch(() => undefined);
  if (hit?.hit) {
    try { return build(assembly.parse(JSON.parse(hit.bytes.toString('utf8')))); }
    catch { /* Old node paths or invalid selections require a fresh assembly. */ }
  }
  const started = performance.now();
  const { selections } = collectFlaGraphicSubtreeSelections({ definition, frameOrdinal: 0, assets: project.assets, isolatedRegions: input.baseRegions });
  if (selections.length < 2) throw new UnsplittableActorPose('底稿只有一个可编辑部件');
  const parts = build(selections);
  await productionCache?.put({ ...descriptor, recomputeCostMs: performance.now() - started },
    Buffer.from(JSON.stringify(selections))).catch(() => undefined);
  return parts;
}
