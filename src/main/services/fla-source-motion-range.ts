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
  // A single visible, named instance in the same layer and element slot can
  // cross a key. Unnamed instances still stop at the authored span boundary.
  pieces[index] = element.instanceName
    ? `layer-${layer}-instance-${encodeURIComponent(element.instanceName)}`
    : `layer-${layer}-span-${start}`;
  return pieces.join('/');
}

/** Reuse the selected-frame adapter's actual evaluated transforms. Refuse
 * ambiguous or unsupported compositor contexts and do not infer facing,
 * gait, contact, or a continuous loop from symbol names or endpoints. */
export async function observeFlaSourceMotionRange(source: FlaStaticSnapshotDisplaySource, query: FlaSourceMotionRangeQuery,
  execution?: FlaStaticSnapshotDisplaySourceExecution, allowMeasuredPrefix = false): Promise<FlaSourceMotionRangeEvidence> {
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
  const stopped = (reason: string): FlaSourceMotionRangeEvidence =>
    allowMeasuredPrefix && samples.length >= 2 && occurrence ? { status: 'measured', occurrence, samples } : unknown(reason);
  for (let frameIndex = query.startFrameIndex; frameIndex <= query.endFrameIndex; frameIndex++) {
    if (execution && !execution.shouldContinue()) return unknown('CONTEXT_CHANGED');
    const context = graphic ? source.buildGraphicFrameContext(graphic.timelineXml, graphic.frameSpanIndex, frameIndex, 'graphic:' + graphic.sourceLibraryItemName)
      : source.buildSceneFrameContext(scene!.xml, frameIndex, 'scene:' + scene!.index);
    if (!context.ok || context.value.unsupportedDisplayReason || context.value.projectionDiagnostics?.length) return stopped('FRAME_UNSUPPORTED');
    const matches = context.value.layers.flatMap(layer => {
      if (!layer.visible || query.sourceLayerName !== undefined && layer.name !== query.sourceLayerName) return [];
      return layer.elements.flatMap(element => element.kind === 'symbol' && element.libraryItemName === query.occurrenceSymbol && element.visible !== false
        ? [{ layer, element }] : []);
    });
    if (matches.length !== 1) return stopped('OCCURRENCE_NOT_UNIQUE');
    const { layer, element } = matches[0]!;
    if (element.symbolType !== 'graphic' || layer.stageProjection || layer.maskLayerId || layer.maskedBy || layer.unsupportedMaskReason ||
        layer.incompatibleStageMask || layer.skippedIkPoseReason || element.projection3D || element.alphaMultiplier === 0 ||
        element.rgbaTransform || element.sourceParentFrameSpanStart === undefined) return stopped('OCCURRENCE_UNSUPPORTED');
    const matrix = element.localTransform ?? { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const address = authoredAddress(element);
    const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
    if (!address || !Object.values(matrix).every(Number.isFinite) || !Number.isFinite(determinant) || Math.abs(determinant) < 1e-9)
      return stopped('OCCURRENCE_UNSUPPORTED');
    const current = { symbol: element.libraryItemName, layerName: layer.name, authoredSpanStart: element.sourceParentFrameSpanStart, sourceAddress: address };
    if (occurrence && (occurrence.sourceAddress !== current.sourceAddress || occurrence.layerName !== current.layerName)) return stopped('AUTHORED_OCCURRENCE_CHANGED');
    occurrence ??= current;
    samples.push({ frameIndex, x: matrix.tx, y: matrix.ty });
    if (execution) await execution.yieldToEventLoop();
  }
  if (!occurrence || execution && !execution.shouldContinue()) return unknown('CONTEXT_CHANGED');
  return { status: 'measured', occurrence, samples };
}

export function summarizeFlaSourceMotion(evidence: Extract<FlaSourceMotionRangeEvidence, {status: 'measured'}>, frameRate: number) {
  if (!Number.isFinite(frameRate) || frameRate <= 0) return;
  const { occurrence, samples } = evidence;
  const first = samples[0]!, last = samples.at(-1)!;
  const steps = samples.slice(1).map((sample, index) => ({ dx: sample.x - samples[index]!.x, dy: sample.y - samples[index]!.y }));
  const delta = { x: last.x - first.x, y: last.y - first.y }, epsilon = 1e-6;
  const stationary = steps.every(step => Math.hypot(step.dx, step.dy) <= epsilon);
  const horizontal = steps.every(step => Math.abs(step.dy) <= epsilon);
  const vertical = steps.every(step => Math.abs(step.dx) <= epsilon);
  const direction = stationary ? 'stationary' : horizontal && steps.every(step => step.dx >= -epsilon) ? 'right'
    : horizontal && steps.every(step => step.dx <= epsilon) ? 'left'
      : vertical && steps.every(step => step.dy >= -epsilon) ? 'down'
        : vertical && steps.every(step => step.dy <= epsilon) ? 'up' : 'mixed';
  const distances = steps.map(step => Math.hypot(step.dx, step.dy)), pathLength = distances.reduce((sum, distance) => sum + distance, 0);
  const excursions = samples.map(sample => Math.hypot(sample.x - first.x, sample.y - first.y));
  const maxExcursion = Math.max(...excursions);
  const turns: number[] = [];
  let previous: typeof steps[number] | undefined;
  for (const [i, step] of steps.entries()) {
    if (distances[i]! <= epsilon) continue;
    if (previous && previous.dx * step.dx + previous.dy * step.dy < 0) turns.push(samples[i]!.frameIndex);
    previous = step;
  }
  const elapsedMs = steps.length * 1000 / frameRate;
  if (![delta.x, delta.y, elapsedMs, pathLength * frameRate, ...distances.map(distance => distance * frameRate)].every(Number.isFinite))
    return undefined;
  return { status: 'measured', basis: 'source-origin-translation',
    occurrence, samples, delta, direction, pathLength, elapsedMs, frameRate, turns, maxExcursion,
    peakFrame: samples[excursions.indexOf(maxExcursion)]!.frameIndex,
    speed: { unit: 'source-units-per-second', mean: pathLength * frameRate / steps.length,
      min: Math.min(...distances) * frameRate, max: Math.max(...distances) * frameRate },
    facing: 'unknown', footContact: 'unknown', loop: 'unknown', sound: 'unknown' };
}

/** Find bounded representative authored spans without a preselected name.
 * Each claimed displacement is then measured by the existing precise observer.
 * The unvisited spans and unsupported pose/loop/sound stay explicitly unknown. */
export async function discoverFlaSourceMotionRanges(source: FlaStaticSnapshotDisplaySource, execution: FlaStaticSnapshotDisplaySourceExecution,
  cursor?: { target: number; layer: number; span: number; window: number; element: number }) {
  const targets = [
    ...source.sceneTimelines.map(t => ({ identity: { sourceTimelineIndex: t.index }, spans: t.frameSpanIndex,
      build: (frame: number) => source.buildSceneFrameContext(t.xml, frame, 'scene:' + t.index) })),
    ...source.graphicSymbols.map(t => ({ identity: { sourceLibraryItemName: t.sourceLibraryItemName }, spans: t.frameSpanIndex,
      build: (frame: number) => source.buildGraphicFrameContext(t.timelineXml, t.frameSpanIndex, frame, 'graphic:' + t.sourceLibraryItemName) })),
  ];
  let attempts = 0, representativeFrames = 0, unknownRanges = 0;
  const rows: { query: FlaSourceMotionRangeQuery; motion: NonNullable<ReturnType<typeof summarizeFlaSourceMotion>> }[] = [];
  for (let t = cursor?.target ?? 0; t < targets.length; t++) {
    const target = targets[t]!;
    if (!target.spans) continue;
    for (let index = cursor?.layer ?? 0; index < target.spans.layers.length; index++) {
      const layer = target.spans.layers[index]!;
      if (!layer.visible) continue;
      let coveredUntil = -1;
      for (let s = cursor?.span ?? 0; s < layer.spans.length; s++) {
        const span = layer.spans[s]!;
        if (span.endExclusive <= coveredUntil) continue;
        const first = span.index;
        const last = span.endExclusive - 1;
        // Prefer both ends of long holds/tweens. Overlap neighbours by a
        // sample so a change at the window boundary remains measurable.
        const tail = Math.max(first, last - 23);
        const starts = [first];
        if (tail > first) starts.push(tail);
        for (let at = first + 23; at < tail; at += 23) starts.push(at);
        for (let w = cursor?.window ?? 0; w < starts.length; w++) {
          const startFrameIndex = starts[w]!;
          const fromElement = cursor?.element ?? 0;
          cursor = undefined;
          const resume = (element: number) => ({ rows, attempts, representativeFrames, unknownRanges, truncated: true,
            next: { target: t, layer: index, span: s, window: w, element } });
          if (startFrameIndex + 1 >= target.spans.frameCount) continue;
          if (!execution.shouldContinue() || representativeFrames >= 24 || attempts >= 12)
            return resume(fromElement);
          const context = target.build(startFrameIndex);
          representativeFrames++;
          await execution.yieldToEventLoop();
          if (!context.ok || context.value.unsupportedDisplayReason) { unknownRanges++; continue; }
          const visible = context.value.layers.find(item => item.sourceLayerIndex === index && item.visible);
          if (!visible) continue;
          const symbols = visible.elements.filter((item): item is SymbolElement =>
            item.kind === 'symbol' && item.symbolType === 'graphic' && item.visible !== false);
          for (let e = fromElement; e < symbols.length; e++) {
            if (!execution.shouldContinue() || attempts >= 12) return resume(e);
            const element = symbols[e]!;
            const spanEnd = Math.min(last, startFrameIndex + 23);
            const endFrameIndex = element.instanceName ? Math.min(target.spans.frameCount - 1, startFrameIndex + 23) : spanEnd;
            if (endFrameIndex <= startFrameIndex) { unknownRanges++; continue; }
            const query: FlaSourceMotionRangeQuery = { ...target.identity, startFrameIndex, endFrameIndex,
              occurrenceSymbol: element.libraryItemName, sourceLayerName: visible.name };
            attempts++;
            // Include the preceding key's final sample when the slot can
            // prove continuity. A new instance starts a separate window.
            if (element.instanceName && startFrameIndex === span.index && startFrameIndex > 0) {
              query.startFrameIndex--;
              query.endFrameIndex = Math.min(query.endFrameIndex, query.startFrameIndex + 23);
            }
            let evidence = await observeFlaSourceMotionRange(source, query, execution, true);
            if (evidence.status === 'unknown' && query.startFrameIndex < startFrameIndex) {
              query.startFrameIndex = startFrameIndex;
              query.endFrameIndex = endFrameIndex;
              evidence = await observeFlaSourceMotionRange(source, query, execution, true);
            }
            const motion = evidence.status === 'measured' ? summarizeFlaSourceMotion(evidence, source.sourceFrameRate ?? NaN) : undefined;
            if (!motion) { unknownRanges++; continue; }
            const measuredEnd = motion.samples.at(-1)!.frameIndex;
            if (measuredEnd < query.endFrameIndex) unknownRanges++;
            query.endFrameIndex = measuredEnd;
            rows.push({ query, motion });
            if (symbols.length === 1) coveredUntil = Math.max(coveredUntil, query.endFrameIndex + 1);
          }
        }
      }
    }
  }
  return { rows, attempts, representativeFrames, unknownRanges, truncated: false, next: undefined };
}
