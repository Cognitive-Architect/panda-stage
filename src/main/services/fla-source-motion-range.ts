import type { FlaSourceMotionRangeEvidence, FlaSourceMotionRangeQuery } from '../../shared/fla-static-snapshot-api';
import type { FlaStaticSnapshotDisplaySource, FlaStaticSnapshotDisplaySourceExecution } from './fla-static-snapshot-display-list-adapter';
import type { FlaDisplayListElement, FlaDisplayListFrameContext } from './fla-display-list-resolver';
import type { FlaMotionCursor } from '../../shared/fla-static-snapshot-api';

type SymbolElement = Extract<FlaDisplayListElement, { kind: 'symbol' }>;
type Measured = Extract<FlaSourceMotionRangeEvidence, { status: 'measured' }>;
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

/** Select after the outer timeline has been evaluated, before expanding
 * nested artwork. Keep stage coordinates, timing and the child's own masks. */
export function isolateFlaMotion(context: FlaDisplayListFrameContext, address: string): FlaDisplayListFrameContext | undefined {
  const matches = context.layers.flatMap(layer => !layer.visible ? [] : layer.elements.flatMap(element =>
    element.kind === 'symbol' && element.visible !== false && authoredAddress(element) === address ? [{ layer, element }] : []));
  if (matches.length !== 1) return;
  const { layer, element } = matches[0]!;
  if (layer.maskedBy || layer.maskLayerId || layer.stageProjection || element.blendMode ||
      (layer.frameFilter && layer.elements.some(sibling => sibling !== element && sibling.visible !== false))) return;
  return { ...context, layers: [{ ...layer, elements: [element] }] };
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
  const samples: Measured['samples'] = [];
  let occurrence: Measured['occurrence'] | undefined;
  const stopped = (reason: string): FlaSourceMotionRangeEvidence =>
    allowMeasuredPrefix && samples.length >= 2 && occurrence ? { status: 'measured', occurrence, samples } : unknown(reason);
  for (let frameIndex = query.startFrameIndex; frameIndex <= query.endFrameIndex; frameIndex++) {
    if (execution && !execution.shouldContinue()) return unknown('CONTEXT_CHANGED');
    const context = graphic ? source.buildGraphicFrameContext(graphic.timelineXml, graphic.frameSpanIndex, frameIndex, 'graphic:' + graphic.sourceLibraryItemName)
      : source.buildSceneFrameContext(scene!.xml, frameIndex, 'scene:' + scene!.index);
    if (!context.ok || context.value.unsupportedDisplayReason || context.value.projectionDiagnostics?.length) return stopped('FRAME_UNSUPPORTED');
    const matches = context.value.layers.flatMap(layer => {
      if (!layer.visible || query.sourceLayerName !== undefined && layer.name !== query.sourceLayerName) return [];
      return layer.elements.flatMap(element => element.kind === 'symbol' && element.libraryItemName === query.occurrenceSymbol && element.visible !== false &&
        (!query.sourceAddress || authoredAddress(element) === query.sourceAddress)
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
    const { a, b, c, d } = matrix;
    samples.push({ frameIndex, x: matrix.tx, y: matrix.ty, authoredSpanStart: current.authoredSpanStart,
      axes: { a, b, c, d }, tween: element.sourceParentSpanTweenType });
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
  const keyframes = samples.filter(s => s.authoredSpanStart === s.frameIndex).map(s => s.frameIndex);
  const pauses = samples.flatMap((s, i) => i && distances[i - 1]! > epsilon && distances[i]! <= epsilon ? [s.frameIndex] : []);
  const checkpoints = new Set([first.frameIndex, last.frameIndex, ...turns, ...pauses, samples[excursions.indexOf(maxExcursion)]!.frameIndex]);
  const replay = {
    keyframes, pauses, poses: samples.filter(s => checkpoints.has(s.frameIndex)),
    skeleton: samples.some(s => s.tween?.toLowerCase() === 'ik pose') ? 'authored-ik-pose' : 'unknown',
    continuity: 'same-authored-occurrence', contact: 'unknown', emotion: 'unknown',
    neighbourhoods: [...new Set([...turns, ...pauses])].map(frameIndex => ({
      frameIndex, startFrameIndex: Math.max(first.frameIndex, frameIndex - 1), endFrameIndex: Math.min(last.frameIndex, frameIndex + 1),
    })),
  };
  return { status: 'measured', basis: 'source-origin-translation', replay,
    occurrence: { ...occurrence, authoredSpanStart: first.authoredSpanStart ?? occurrence.authoredSpanStart },
    samples, delta, direction, pathLength, elapsedMs, frameRate, turns, maxExcursion,
    peakFrame: samples[excursions.indexOf(maxExcursion)]!.frameIndex,
    speed: { unit: 'source-units-per-second', mean: pathLength * frameRate / steps.length,
      min: Math.min(...distances) * frameRate, max: Math.max(...distances) * frameRate },
    facing: 'unknown', footContact: 'unknown', loop: 'unknown', sound: 'unknown' };
}

/** Find bounded representative authored spans without a preselected name.
 * Each claimed displacement is then measured by the existing precise observer.
 * The unvisited spans and unsupported pose/loop/sound stay explicitly unknown. */
export async function discoverFlaSourceMotionRanges(source: FlaStaticSnapshotDisplaySource, execution: FlaStaticSnapshotDisplaySourceExecution,
  cursor?: FlaMotionCursor, only?: { sourceLibraryItemName: string } | { sourceTimelineIndex: number },
  picked?: { address: string; frameIndex: number }) {
  const targets = [
    ...source.sceneTimelines.filter(t => !only || 'sourceTimelineIndex' in only && t.index === only.sourceTimelineIndex)
      .map(t => ({ identity: { sourceTimelineIndex: t.index }, spans: t.frameSpanIndex,
      build: (frame: number) => source.buildSceneFrameContext(t.xml, frame, 'scene:' + t.index) })),
    ...source.graphicSymbols.filter(t => !only || 'sourceLibraryItemName' in only && t.sourceLibraryItemName === only.sourceLibraryItemName)
      .map(t => ({ identity: { sourceLibraryItemName: t.sourceLibraryItemName }, spans: t.frameSpanIndex,
      build: (frame: number) => source.buildGraphicFrameContext(t.timelineXml, t.frameSpanIndex, frame, 'graphic:' + t.sourceLibraryItemName) })),
  ];
  let attempts = 0, representativeFrames = 0, unknownRanges = 0;
  const rows: { query: FlaSourceMotionRangeQuery; motion: NonNullable<ReturnType<typeof summarizeFlaSourceMotion>> }[] = [];
  if (picked) {
    // Resolve this viewed element to its authored span, even if its siblings
    // have the same name. Never substitute the first search result.
    const target = targets.length === 1 ? targets[0] : undefined;
    const context = target?.build(picked.frameIndex);
    if (target?.spans && context?.ok) {
      const selected = context.value.layers.flatMap(layer => !layer.visible ? [] : layer.elements.flatMap(element =>
        element.kind === 'symbol' && element.visible !== false && element.sourceAddress === picked.address ? [{ layer, element }] : []));
      const item = selected.length === 1 ? selected[0] : undefined;
      const sourceAddress = item && authoredAddress(item.element);
      if (item && sourceAddress && target.spans.frameCount >= 2) {
        const startFrameIndex = Math.min(picked.frameIndex, target.spans.frameCount - 2);
        let query = { ...target.identity, sourceAddress, startFrameIndex,
          endFrameIndex: Math.min(target.spans.frameCount - 1, startFrameIndex + 23),
          occurrenceSymbol: item.element.libraryItemName, sourceLayerName: item.layer.name };
        let observed = await observeFlaSourceMotionRange(source, query, execution, true);
        // An occurrence may end before its timeline does. Recheck both frames
        // at the same authored address, never a neighbouring lookalike.
        if (observed.status === 'unknown' && observed.reason !== 'CONTEXT_CHANGED' &&
            startFrameIndex === picked.frameIndex && startFrameIndex > 0) {
          query = { ...query, startFrameIndex: startFrameIndex - 1, endFrameIndex: picked.frameIndex };
          observed = await observeFlaSourceMotionRange(source, query, execution);
        }
        const motion = observed.status === 'measured' && summarizeFlaSourceMotion(observed, source.sourceFrameRate ?? NaN);
        if (motion) rows.push({ query: { ...query, endFrameIndex: motion.samples.at(-1)!.frameIndex }, motion });
      }
    }
    return { rows, attempts: 1, representativeFrames: 1, unknownRanges: rows.length ? 0 : 1, truncated: false, next: undefined };
  }
  for (let t = cursor?.target ?? 0; t < targets.length; t++) {
    const target = targets[t]!;
    if (!target.spans) continue;
    for (let index = cursor?.layer ?? 0; index < target.spans.layers.length; index++) {
      const layer = target.spans.layers[index]!;
      if (!layer.visible) continue;
      const covered = new Map<string, { end: number; lastMoveFrom?: number }>();
      for (let s = cursor?.span ?? 0; s < layer.spans.length; s++) {
        const span = layer.spans[s]!;
        const first = span.index;
        const last = span.endExclusive - 1;
        // Two shared samples preserve a reversal at a window boundary.
        const previous = layer.spans[s - 1];
        const anchor = previous && previous.index > 0 && first - previous.index <= 22
          ? previous.index - 1 : Math.max(0, first - 1);
        // The coverage bound below is a high-water mark, so never visit
        // the tail before the intervening frames. Keep a full first window
        // available if looking back would cut off the end of a long span.
        const starts = [first];
        if (first > 0 && last > first) starts.push(first);
        const tail = Math.max(first, last - 23);
        for (let at = first + 22; at < tail; at += 22) starts.push(at);
        if (tail > first) starts.push(tail);
        for (let w = cursor?.window ?? 0; w < starts.length; w++) {
          const startFrameIndex = starts[w]!;
          const fromElement = cursor?.element ?? 0;
          cursor = undefined;
          const resume = (element: number) => ({ rows, attempts, representativeFrames, unknownRanges, truncated: true,
            next: { target: t, layer: index, span: s, window: w, element } });
          if (target.spans.frameCount < 2) continue;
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
            const address = JSON.stringify([element.libraryItemName, authoredAddress(element)]);
            const prior = covered.get(address);
            if (prior && prior.end >= spanEnd) continue;
            const endFrameIndex = element.instanceName ? Math.min(target.spans.frameCount - 1, startFrameIndex + 23) : spanEnd;
            const query: FlaSourceMotionRangeQuery = { ...target.identity, startFrameIndex, endFrameIndex,
              occurrenceSymbol: element.libraryItemName, sourceLayerName: visible.name };
            attempts++;
            // Include the preceding key's final sample when the slot can
            // prove continuity. A new instance starts a separate window.
            if (element.instanceName && w === 0 && first > 0) {
              // A hold can be written as a dozen identical keys. Preserve
              // the last real step, independent of how the keys were split.
              query.startFrameIndex = prior?.lastMoveFrom !== undefined && prior.end >= first - 1 &&
                prior.lastMoveFrom >= first - 22 ? Math.min(prior.lastMoveFrom, anchor) : anchor;
              query.endFrameIndex = Math.min(query.endFrameIndex, query.startFrameIndex + 23);
            }
            let evidence = await observeFlaSourceMotionRange(source, query, execution, true);
            while ((evidence.status === 'unknown' || evidence.samples.at(-1)!.frameIndex < startFrameIndex) &&
                query.startFrameIndex < startFrameIndex && execution.shouldContinue()) {
              query.startFrameIndex++;
              query.endFrameIndex = Math.min(endFrameIndex, query.startFrameIndex + 23);
              evidence = await observeFlaSourceMotionRange(source, query, execution, true);
            }
            if (!execution.shouldContinue()) return resume(e);
            const motion = evidence.status === 'measured' ? summarizeFlaSourceMotion(evidence, source.sourceFrameRate ?? NaN) : undefined;
            if (!motion) { unknownRanges++; continue; }
            const measuredEnd = motion.samples.at(-1)!.frameIndex;
            if (measuredEnd < query.endFrameIndex) unknownRanges++;
            query.endFrameIndex = measuredEnd;
            rows.push({ query, motion });
            const final = motion.samples.at(-1)!;
            const lastMoveFrom = motion.samples.slice().reverse().find(sample =>
              Math.hypot(sample.x - final.x, sample.y - final.y) > 1e-6)?.frameIndex;
            covered.set(address, { end: measuredEnd, lastMoveFrom });
          }
        }
      }
    }
  }
  return { rows, attempts, representativeFrames, unknownRanges, truncated: false, next: undefined };
}
