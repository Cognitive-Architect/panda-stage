import type { FlaSourceMotionRangeEvidence, FlaSourceMotionRangeQuery } from '../../shared/fla-static-snapshot-api';
import type { FlaStaticSnapshotDisplaySource, FlaStaticSnapshotDisplaySourceExecution } from './fla-static-snapshot-display-list-adapter';
import type { FlaDisplayListElement } from './fla-display-list-resolver';

type SymbolElement = Extract<FlaDisplayListElement, { kind: 'symbol' }>;
const unknown = (reason: string): FlaSourceMotionRangeEvidence => ({ status: 'unknown', reason });

/** A held/tweened instance has a real authored address even when its selected
 * frame changes. Normalize just the parent frame component within that span. */
function authoredAddress(element: SymbolElement) {
  const start = element.sourceParentFrameSpanStart, frame = element.sourceParentFrameIndex;
  if (!element.sourceAddress || start === undefined || frame === undefined) return;
  const pieces = element.sourceAddress.split('/');
  const positions = pieces.flatMap((piece, index) => {
    const match = /^layer-(\d+)-frame-(\d+)$/u.exec(piece);
    return match && (Number(match[2]) === start || Number(match[2]) === frame) ? [{ index, layer: match[1] }] : [];
  });
  if (positions.length !== 1) return;
  const { index, layer } = positions[0]!;
  pieces[index] = `layer-${layer}-span-${start}`;
  return pieces.join('/');
}

/** Reuse the selected-frame adapter's actual evaluated transforms. Refuse
 * ambiguous or unsupported compositor contexts and do not infer facing,
 * gait, contact, or a continuous loop from symbol names or endpoints. */
export async function observeFlaSourceMotionRange(source: FlaStaticSnapshotDisplaySource, query: FlaSourceMotionRangeQuery,
  execution?: FlaStaticSnapshotDisplaySourceExecution): Promise<FlaSourceMotionRangeEvidence> {
  const graphic = 'sourceLibraryItemName' in query ? source.graphicSymbols.find(row => row.sourceLibraryItemName === query.sourceLibraryItemName) : undefined;
  const scene = 'sourceTimelineIndex' in query ? source.sceneTimelines.find(row => row.index === query.sourceTimelineIndex) : undefined;
  if (!graphic && !scene) return unknown('TARGET_UNAVAILABLE');
  // A synthetic playback extension can inherit an unchanged outer context
  // while a nested clock moves; it is not evidence of static outer motion.
  if (scene?.playbackFrameCount !== undefined) return unknown('EXTENDED_SCENE_CLOCK_UNSUPPORTED');
  if (query.startFrameIndex < 0 || query.endFrameIndex <= query.startFrameIndex || query.endFrameIndex - query.startFrameIndex >= 24 ||
      query.endFrameIndex >= (graphic?.frameCount ?? scene!.frameCount)) return unknown('RANGE_UNAVAILABLE');
  const samples: { frameIndex: number; x: number; y: number }[] = [];
  let occurrence: Extract<FlaSourceMotionRangeEvidence, { status: 'measured' }>['occurrence'] | undefined;
  for (let frameIndex = query.startFrameIndex; frameIndex <= query.endFrameIndex; frameIndex++) {
    if (execution && !execution.shouldContinue()) return unknown('CONTEXT_CHANGED');
    const context = graphic ? source.buildGraphicFrameContext(graphic.timelineXml, graphic.frameSpanIndex, frameIndex, 'graphic:' + graphic.sourceLibraryItemName)
      : source.buildSceneFrameContext(scene!.xml, frameIndex, 'scene:' + scene!.index);
    if (!context.ok || context.value.unsupportedDisplayReason || context.value.projectionDiagnostics?.length) return unknown('FRAME_UNSUPPORTED');
    const matches = context.value.layers.flatMap(layer => {
      if (!layer.visible || query.sourceLayerName !== undefined && layer.name !== query.sourceLayerName) return [];
      return layer.elements.flatMap(element => element.kind === 'symbol' && element.libraryItemName === query.occurrenceSymbol && element.visible !== false
        ? [{ layer, element }] : []);
    });
    if (matches.length !== 1) return unknown('OCCURRENCE_NOT_UNIQUE');
    const { layer, element } = matches[0]!;
    if (element.symbolType !== 'graphic' || layer.stageProjection || layer.maskLayerId || layer.maskedBy || layer.unsupportedMaskReason ||
        layer.incompatibleStageMask || layer.skippedIkPoseReason || element.projection3D || element.alphaMultiplier === 0 ||
        element.rgbaTransform || element.sourceParentFrameSpanStart === undefined) return unknown('OCCURRENCE_UNSUPPORTED');
    const matrix = element.localTransform ?? { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const address = authoredAddress(element);
    const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
    if (!address || !Object.values(matrix).every(Number.isFinite) || !Number.isFinite(determinant) || Math.abs(determinant) < 1e-9)
      return unknown('OCCURRENCE_UNSUPPORTED');
    const current = { symbol: element.libraryItemName, layerName: layer.name, authoredSpanStart: element.sourceParentFrameSpanStart, sourceAddress: address };
    if (occurrence && (occurrence.sourceAddress !== current.sourceAddress || occurrence.layerName !== current.layerName)) return unknown('AUTHORED_OCCURRENCE_CHANGED');
    occurrence = current;
    samples.push({ frameIndex, x: matrix.tx, y: matrix.ty });
    if (execution) await execution.yieldToEventLoop();
  }
  if (!occurrence || execution && !execution.shouldContinue()) return unknown('CONTEXT_CHANGED');
  return { status: 'measured', occurrence, samples };
}
