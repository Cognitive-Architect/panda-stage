import { fitExportRectangle } from '../../shared/export-output-profile';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import {
  CameraBorrowReferenceSchema, CameraBorrowTargetSchema, type ApprovedCameraEvidence, type CameraBorrowReference, type CameraBorrowSource, type CameraBorrowTarget,
} from '../models/cameraBorrow';
import { assertShotEditable } from '../models/shotFinal';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import type { ShotCameraKey } from '../models/shotCamera';
import { evaluateManualCamera, evaluateShotCameraOverrideWeight, fullManualCameraInterval, hasFullManualCameraCoverage, prepareShotCamera } from '../shot-camera';
import { shotWithRetainedInterpolation } from '../retained-shot-interpolation';
import { editorialSourceTime, editorialTimeForSource, placeEditorialOccurrences } from '../selectors/editorialTiming';
import { editorialClock, editorialView, type EditorialSpan } from '../selectors/editorialClock';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs, resolveExportFrameAuthoringTime, resolveTimelineFrameTime } from '../timeline/frame-grid';
import { readShotTake, shotTakeOverrides } from './RehearsalChanges';
import { saveEditorialSequence } from './EditorialSequenceService';

type Sample = CameraBorrowReference['segmentSamples'][number][number];
const fingerprint = (data: unknown) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(data))));
const bounded = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const normalizedRotation = (deg: number) => ((deg % 360 + 540) % 360) - 180;
const idOf = (span: EditorialSpan) => span.occurrence?.id ?? span.shot.id;
const inSource = (span: EditorialSpan, timeMs: number) =>
  timeMs >= span.sourceInMs && timeMs < span.sourceOutMs;

/** Approval is bound to the same verified source, target clock and open editor snapshot. */
export function cameraBorrowPlanDigest(reference: CameraBorrowReference, target: CameraBorrowTarget,
  revision: number, session: { sessionId: string; projectId: string; instanceId: number }): string {
  const { sessionId, projectId, instanceId } = session;
  return fingerprint({ contract: 'camera-borrow-plan-1', source: reference.referenceDigest,
    target: CameraBorrowTargetSchema.parse(target), revision, sessionId, projectId, instanceId });
}

/** Reuse only three genuinely saved forward references covering the exact
 * approved source range. No synthetic cuts, alternate Takes, retimed/audio
 * shifted views or inferred camera behavior. */
function approvedTriplet(saved: Project, sequenceId: string | undefined, spans: readonly EditorialSpan[], index: number,
  approved: ApprovedCameraEvidence): boolean {
  const section = spans.slice(index, index + 3);
  const [a, b, c] = section;
  const selection = approved.selection;
  const original = saved.shots.find(row => row.id === selection.shotId);
  const sequence = saved.editorialSequences?.find(row => row.id === sequenceId);
  const range = sequence?.range;
  return !!(sequence && !sequence.presentations?.length && !sequence.subtitleViewport && !sequence.exchange &&
    original && !original.sharedSceneLink && original.camera?.mode === 'manual' && a && b && c &&
    a.sourceInMs === selection.startMs && c.sourceOutMs === selection.endMs &&
    a.sourceOutMs === b.sourceInMs && b.sourceOutMs === c.sourceInMs &&
    a.endMs === b.startMs && b.endMs === c.startMs &&
    section.every(span => span.shot === original && span.occurrence && span.rate === 1 &&
      !span.reverse && !span.transitionMs && !span.occurrence.exchange && !span.occurrence.takeId &&
      !span.occurrence.rehearsalDraft && !span.occurrence.dialogueOffsetMs) &&
    !spans[index + 3]?.transitionMs && (!range || a.startMs >= range.startMs && c.endMs <= range.endMs));
}

export function cameraBorrowCatalog(saved: Project, approved?: ApprovedCameraEvidence) {
  const ids = [undefined, ...(saved.editorialSequences ?? []).map(row => row.id)];
  return { projectId: saved.id, projectName: saved.name, updatedAt: saved.updatedAt, sequences: ids.slice(0, 25).map(sequenceId => {
    const sequence = saved.editorialSequences?.find(row => row.id === sequenceId);
    const { spans } = editorialClock(editorialView(saved, sequenceId));
    const visible = spans.slice(0, 128);
    const firsts = approved ? visible.slice(0, -2).flatMap((span, index) =>
      approvedTriplet(saved, sequenceId, spans, index, approved) ? [idOf(span)] : []) : undefined;
    const permitted = firsts ? new Set(visible.flatMap((span, index) =>
      firsts.includes(idOf(span)) ? visible.slice(index, index + 3).map(idOf) : [])) : undefined;
    return { sequenceId, label: sequence?.name ?? '默认镜头顺序', ...(firsts && { eligibleFirstIds: firsts }),
      entries: visible.filter(span => !permitted || permitted.has(idOf(span))).map(span => ({
      id: idOf(span), shotId: span.shot.id, label: span.shot.name, startMs: span.startMs, endMs: span.endMs,
      markers: (span.shot.timelineMarkers ?? []).filter(row => inSource(span, row.timeMs)).slice(0, 40)
        .map(({ id, name, timeMs }) => ({ id, name, timeMs })),
    })) };
  }).filter(row => !approved || row.eligibleFirstIds?.length), ...(approved && { approvedHistory: approved }) };
}

export function cameraBorrowReference(saved: Project, input: CameraBorrowSource, approved?: ApprovedCameraEvidence): CameraBorrowReference {
  const ready = (value: Omit<CameraBorrowReference, 'referenceDigest'>) =>
    CameraBorrowReferenceSchema.parse({ ...value, referenceDigest: fingerprint(value) });
  if (input.kind === 'manual-video') {
    const clip = saved.assets.find(row => row.id === input.assetId && row.kind === 'video');
    if (clip?.kind !== 'video' || !clip.sha256 || !clip.width || !clip.height ||
      input.endMs > (clip.durationMs ?? 0) || input.samples[0].timeMs !== input.startMs ||
      input.samples[1].timeMs !== input.cuts[0] || input.samples[2].timeMs !== input.cuts[1]) {
      throw new Error('请选择已保存、可核对版本的授权视频；三处手标分别对应开始与两个切点。');
    }
    return ready({ provenance: { kind: 'manual-video', assetId: clip.id, assetName: clip.name, sha256: clip.sha256 },
      size: { width: clip.width, height: clip.height }, startMs: input.startMs, endMs: input.endMs, anchorMs: input.eventMs,
      cuts: input.cuts, labels: input.labels, segmentSamples: [[input.samples[0]], [input.samples[1]], [input.samples[2]]] });
  }
  if (!!approved !== !!input.approvedHistory || approved && JSON.stringify(approved.selection) !== JSON.stringify(input.approvedHistory)) {
    throw new Error('未获得同一已认可场景的正式授权。');
  }
  const view = editorialView(saved, input.sequenceId);
  const { spans } = editorialClock(view);
  const index = spans.findIndex(span => idOf(span) === input.firstId);
  const section = index < 0 ? [] : spans.slice(index, index + 3);
  const [a, b, c] = section;
  const range = saved.editorialSequences?.find(row => row.id === input.sequenceId)?.range;
  if (!a || !b || !c || a.endMs !== b.startMs || b.endMs !== c.startMs ||
      section.some(span => span.reverse || span.transitionMs || span.occurrence?.exchange?.gap ||
        !!span.occurrence?.dialogueOffsetMs && (span.shot.camera?.mode === 'speaker-focus' || span.shot.camera?.mode === 'hybrid')) ||
      spans[index + 3]?.transitionMs || range && (a.startMs < range.startMs || c.endMs > range.endMs)) {
    throw new Error('请选择原序列中实际放映的连续三段，不含占位、重叠、倒放或范围外画面；带对白偏移的自动跟拍需先确认。');
  }
  if (approved && !approvedTriplet(saved, input.sequenceId, spans, index, approved)) {
    throw new Error('认可区间没有所选真实保存的连续三段；不会补造切点或借出其他范围。');
  }
  const anchorSpan = section.find(span => idOf(span) === input.anchorEntryId);
  const anchor = anchorSpan?.shot.timelineMarkers?.find(marker => marker.id === input.markerId);
  if (!anchorSpan || !anchor || !inSource(anchorSpan, anchor.timeMs)) throw new Error('原标记不在选中三段的实际放映范围内。');
  const sampleSpan = (span: EditorialSpan): Sample[] => {
    const camera = prepareShotCamera(saved, span.shot, 'static');
    const authoredCamera = shotWithRetainedInterpolation(span.shot).camera;
    const cameraKeys = authoredCamera?.keys ?? [];
    const interior = cameraKeys.filter(key => key.timeMs > span.sourceInMs && key.timeMs < span.sourceOutMs - 1);
    if (interior.length > 20) throw new Error('这段运镜键过密。请选择更短的已剪区间，不会静默丢键。');
    const fullWeightIntervals = authoredCamera?.mode === 'hybrid'
      ? (authoredCamera.overrides ?? []).map(fullManualCameraInterval).filter(row => row.startMs < row.endMs) : [];
    const within = (ms: number) => ms > span.sourceInMs && ms < span.sourceOutMs - 1;
    const fullStarts = new Set(fullWeightIntervals.map(row => Math.ceil(row.startMs)).filter(within));
    const fullEnds = fullWeightIntervals.map(row => row.endMs);
    const firstFrame = exportFrameIndexAtOrAfter(span.startMs, saved.fps);
    const frameLimit = exportFrameIndexAtOrAfter(span.endMs, saved.fps);
    const renderedFrame = (frame: number) => {
      const timeMs = exportFrameTimeMs(frame, saved.fps);
      const sourceMs = resolveExportFrameAuthoringTime(editorialSourceTime(span, timeMs), span.shot.durationMs);
      return { timeMs, sourceMs };
    };
    const frameAtOrAfter = (sourceMs: number) => {
      let lower = firstFrame, upper = frameLimit;
      while (lower < upper) {
        const center = Math.floor((lower + upper) / 2);
        if (renderedFrame(center).sourceMs < sourceMs) lower = center + 1;
        else upper = center;
      }
      return lower;
    };
    const lastDisplayedBefore = (sourceMs: number) => {
      const frame = frameAtOrAfter(sourceMs) - 1;
      return frame < firstFrame ? span.sourceInMs : renderedFrame(frame).sourceMs;
    };
    const hardCuts = new Set<number>();
    if (authoredCamera?.mode === 'hybrid') {
      for (const override of authoredCamera.overrides ?? []) {
        if (!override.blendInMs && within(override.startMs)) hardCuts.add(override.startMs);
        if (!override.blendOutMs && within(override.endMs)) hardCuts.add(override.endMs);
      }
    }
    for (const [index, key] of cameraKeys.entries()) {
      const previous = cameraKeys[index - 1];
      const movesCamera = authoredCamera?.mode === 'manual' ||
        authoredCamera?.mode === 'hybrid' && evaluateShotCameraOverrideWeight(authoredCamera.overrides, key.timeMs) > 0;
      if (movesCamera && within(key.timeMs) && previous?.interpolationToNext === 'step' && !previous.curveToNext?.bezier) {
        hardCuts.add(key.timeMs);
      }
    }
    const hardPairs = [...hardCuts].flatMap(sourceMs => {
      const after = frameAtOrAfter(sourceMs);
      if (after <= firstFrame || after >= frameLimit) return [];
      const before = renderedFrame(after - 1), following = renderedFrame(after);
      const left = camera(before.sourceMs), right = camera(following.sourceMs);
      // Switching at a nominal boundary can still produce the same two
      // visible views. It needs no protected pair or additional target slot.
      if (!left || !right || (Math.abs(left.centerX - right.centerX) < 1e-7 &&
          Math.abs(left.centerY - right.centerY) < 1e-7 && Math.abs(left.zoom - right.zoom) < 1e-7 &&
          Math.abs(normalizedRotation((left.rotationDeg ?? 0) - (right.rotationDeg ?? 0))) < 1e-7)) return [];
      return [{ before, after: following }];
    });
    const authored = new Set([span.sourceInMs, Math.floor((span.sourceInMs + span.sourceOutMs) / 2),
      ...interior.map(key => key.timeMs), ...fullStarts, ...[...fullStarts].map(lastDisplayedBefore).filter(within),
      ...fullEnds.map(Math.floor).filter(within), span.sourceOutMs - 1]);
    const projected = new Map<number, Sample>();
    function add(sourceMs: number, timeMs: number, cutFlag?: 'beforeHardCut' | 'hardCut') {
      if (timeMs >= span.endMs) return;
      const sample = camera(sourceMs);
      const previous = [...cameraKeys].reverse().find(key => key.timeMs <= sourceMs);
      const until = Math.min(cameraKeys.find(key => key.timeMs > sourceMs)?.timeMs ?? span.sourceOutMs,
        fullEnds.find(boundary => boundary > sourceMs) ?? span.sourceOutMs, span.sourceOutMs);
      const holdToNext = previous?.interpolationToNext === 'step' && !previous.curveToNext?.bezier &&
        hasFullManualCameraCoverage(span.shot.camera, sourceMs, until);
      const existing = cutFlag ? projected.get(timeMs) : undefined;
      projected.set(timeMs, { timeMs, u: (sample?.centerX ?? saved.width / 2) / saved.width,
        v: (sample?.centerY ?? saved.height / 2) / saved.height, zoom: sample?.zoom ?? 1,
        rotationDeg: normalizedRotation(sample?.rotationDeg ?? 0), ...(holdToNext && { holdToNext: true }),
        ...(fullStarts.has(sourceMs) && { startsFullWeight: true }),
        ...((cutFlag === 'hardCut' || existing?.hardCut) && { hardCut: true }),
        ...((cutFlag === 'beforeHardCut' || existing?.beforeHardCut) && { beforeHardCut: true }) });
    }
    for (const sourceMs of [...authored].sort((a, b) => a - b)) {
      const timeMs = editorialTimeForSource(span, sourceMs);
      // A key inside a jump's display-frame gap would show the post-cut
      // framing early if snapped onto the preceding target frame.
      // A displayed pair already samples its exact source poses. In particular
      // export 166 ms and authoring 167 ms can be the same 24 fps frame.
      if (!hardPairs.some(({ before, after }) => (timeMs > before.timeMs && timeMs < after.timeMs) ||
        sourceMs === before.sourceMs || sourceMs === after.sourceMs)) {
        add(sourceMs, timeMs);
      }
    }
    for (const { before, after } of hardPairs) {
      add(before.sourceMs, before.timeMs, 'beforeHardCut');
      add(after.sourceMs, after.timeMs, 'hardCut');
    }
    const samples = [...projected.values()].sort((a, b) => a.timeMs - b.timeMs);
    if (samples.length > 24) throw new Error('这段运镜键过密。请选择更短的已剪区间，不会静默丢键。');
    return samples;
  };
  return ready({ provenance: { kind: 'saved-camera', projectId: saved.id, projectName: saved.name, updatedAt: saved.updatedAt,
    sequenceId: input.sequenceId, firstId: input.firstId, anchorEntryId: input.anchorEntryId, markerId: input.markerId, ...(approved && { approvedHistory: approved }) },
    size: { width: saved.width, height: saved.height }, startMs: a.startMs, endMs: c.endMs, anchorMs: Math.round(editorialTimeForSource(anchorSpan, anchor.timeMs)),
    cuts: [b.startMs, c.startMs],
    ...(anchor.footContact && { sourceFoot: { side: anchor.footContact.side, phase: anchor.footContact.phase } }), anchors: [idOf(a), idOf(b), idOf(c)],
    labels: [a.shot.name, b.shot.name, c.shot.name], segmentSamples: [sampleSpan(a), sampleSpan(b), sampleSpan(c)] });
}

/** Construct only a new camera-only take and a three-occurrence native editorial draft.
 * The target Shot, its other takes, assets, clips, and prior sequences are not changed. */
export function planCameraBorrow(project: Project, reference: CameraBorrowReference, target: CameraBorrowTarget,
  createId = () => crypto.randomUUID()) {
  const original = project.shots.find(row => row.id === target.shotId);
  if (!original || original.sharedSceneLink) throw new Error('请选择可留独立摄影方案的目标镜头。');
  assertShotEditable(project, original.id);
  const targetSequence = target.sequenceId ? project.editorialSequences?.find(row => row.id === target.sequenceId) : undefined;
  const targetSpans = targetSequence ? editorialClock(editorialView(project, targetSequence.id)).spans : [];
  const targetSpan = target.occurrenceId ? targetSpans.find(row => row.occurrence?.id === target.occurrenceId && row.shot.id === original.id) : undefined;
  const performance: Shot = targetSpan?.shot ?? original;
  const marker = performance.timelineMarkers?.find(row => row.id === target.markerId);
  const sourceIn = targetSpan?.sourceInMs ?? 0, sourceOut = targetSpan?.sourceOutMs ?? original.durationMs;
  const rate = targetSpan?.rate ?? 1;
  const requestedAnchor = marker?.timeMs ?? target.manualTargetMs;
  const targetAnchor = marker?.timeMs ?? (target.manualTargetMs === undefined ? undefined
    : resolveTimelineFrameTime(target.manualTargetMs, original.durationMs, project.fps));
  const remaining = { sourceAnchorMs: reference.anchorMs, cutOffsetsMs: reference.cuts.map(ms => ms - reference.anchorMs),
    sourceOrder: reference.labels, range: { startMs: sourceIn, endMs: sourceOut }, framing: 'relative-to-target' };
  const unmatched = (reason: string) => ({ status: 'unmatched' as const, reason, ...remaining });
  if (target.occurrenceId && (!targetSpan || targetSpan.reverse || targetSpan.transitionMs ||
      targetSpan.occurrence?.exchange?.gap || targetSpans[targetSpan.index + 1]?.transitionMs)) {
    return unmatched('目标引用已失效，或含占位、倒放、重叠转场；请选择原有向前的单段。');
  }
  if (targetSpan?.occurrence?.dialogueOffsetMs || targetSequence?.audioMix || targetSequence?.subtitleCues?.length ||
      targetSequence?.presentations?.length || targetSequence?.range) {
    return unmatched('该剪辑有对白偏移、混音、字幕、呈现或范围覆盖；暂不自动拆分，以免改变新戏的声音或播放范围。');
  }
  if (requestedAnchor === undefined || requestedAnchor < sourceIn || requestedAnchor >= sourceOut ||
      targetAnchor === undefined || targetAnchor < sourceIn || targetAnchor >= sourceOut || target.markerId && !marker)
    return unmatched('目标中没有明确匹配事件；请选择同一事件的本地标记，或手动指定目标帧。');
  if (marker && reference.sourceFoot && (!marker.footContact || marker.footContact.side !== reference.sourceFoot.side ||
      marker.footContact.phase !== reference.sourceFoot.phase)) {
    return unmatched('新标记与原片落脚的侧别或阶段不同；保留未配对项，可选择对应标记或手调。');
  }
  const clock = (ms: number) => targetAnchor + (ms - reference.anchorMs) * rate;
  const quantize = (ms: number) => resolveTimelineFrameTime(ms, original.durationMs, project.fps);
  const proposed = reference.cuts.map(clock);
  if (proposed.some(ms => ms <= sourceIn || ms >= sourceOut)) return unmatched('映射后至少一个切点超出选段；可改选目标段、事件或手调切点。');
  const [cutA, cutB] = proposed.map(quantize) as [number, number];
  if (!(sourceIn < cutA && cutA < cutB && cutB < sourceOut)) return unmatched('切点落在同一输出帧或边界；请为两个切点留出空间。');
  const targetCamera = prepareShotCamera(project, performance, 'static')(targetAnchor);
  const center = { x: targetCamera?.centerX ?? project.width / 2, y: targetCamera?.centerY ?? project.height / 2 };
  const relativeBase = reference.segmentSamples[0][0]!;
  const output = target.output ?? { width: project.width, height: project.height, fit: 'fit' as const };
  const projection = fitExportRectangle(project.width, project.height, output.width, output.height, output.fit);
  const visibleWidth = Math.min(project.width, output.width / projection.scale);
  const visibleHeight = Math.min(project.height, output.height / projection.scale);
  const commonScale = Math.min(visibleWidth / reference.size.width, visibleHeight / reference.size.height);
  const aspectChanged = reference.size.width * output.height !== reference.size.height * output.width;
  const starts = [sourceIn, cutA, cutB], ends = [cutA, cutB, sourceOut];
  // Split only at exact editorial millisecond boundaries. A rounded split
  // may otherwise reset sub-millisecond rate phase or add/remove a tick.
  const parentDuration = Math.max(1, Math.round((sourceOut - sourceIn) / rate));
  const deltas = [cutA, cutB].map(value => (value - sourceIn) / rate);
  const splitDuration = starts.reduce((sum, start, index) => sum + Math.max(1, Math.round((ends[index]! - start) / rate)), 0);
  if (deltas.some(delta => Math.abs(delta - Math.round(delta)) > 1e-8) || splitDuration !== parentDuration) {
    return unmatched('现有速率下两个切点不能保持原播放时钟；请选择可整分的标记或手调位置。');
  }
  const keys: ShotCameraKey[] = [];
  let skippedSamples = 0;
  for (const [index, samples] of reference.segmentSamples.entries()) {
    const first = starts[index]!, stop = ends[index]!;
    const span = { startMs: Math.round((first - sourceIn) / rate), endMs: Math.round((stop - sourceIn) / rate),
      sourceInMs: first, sourceOutMs: stop, rate, reverse: false };
    const sourceAtOutput = (timeMs: number) => resolveExportFrameAuthoringTime(editorialSourceTime(span, timeMs), original.durationMs);
    const poses = new Map<number, Sample>([[first, samples[0]!]]);
    const beforeKeys = new Map<number, number>();
    const offGridCuts = new Map<number, number>();
    for (const [sampleIndex, sample] of samples.entries()) {
      const protectedFrame = sample.beforeHardCut || sample.hardCut;
      if (!protectedFrame && sampleIndex === 0) continue;
      const clockMs = clock(sample.timeMs);
      let mapped = quantize(clockMs);
      if (protectedFrame) {
        // A borrowed jump belongs to a displayed frame, not the nearest
        // source key grid (at 2×, output 166ms reads source 332, not 333).
        const expectedOutput = (clockMs - sourceIn) / rate;
        const frame = frameIndexForTimeMs(expectedOutput, project.fps);
        const timeMs = exportFrameTimeMs(frame, project.fps);
        if (expectedOutput < 0 || timeMs < span.startMs || timeMs >= span.endMs)
          return unmatched('目标段没有可以保留借用瞬切的帧，请调整锚点或目标段范围。');
        const visibleSource = sourceAtOutput(timeMs);
        const index = frameIndexForTimeMs(visibleSource, project.fps);
        const nearest = frameTimeMs(index, project.fps);
        mapped = nearest <= visibleSource ? nearest : frameTimeMs(index - 1, project.fps);
        const previousOutput = exportFrameTimeMs(frame - 1, project.fps);
        const previousVisible = frame > 0 && previousOutput >= span.startMs;
        if (previousVisible && mapped <= sourceAtOutput(previousOutput)) {
          // Slow motion may display the same held pose twice. Reuse the
          // existing key only for the lead-in, never for the jump itself.
          const prior = [...poses].reverse().find(([time]) => time <= mapped);
          if (!sample.hardCut && prior && prior[1].u === sample.u && prior[1].v === sample.v &&
              prior[1].zoom === sample.zoom && prior[1].rotationDeg === sample.rotationDeg) {
            poses.set(prior[0], { ...prior[1], holdToNext: true });
            beforeKeys.set(frame, prior[0]);
            continue;
          }
          return unmatched('目标帧无法区分借用的瞬切前后，请调整锚点或目标段范围。');
        }
        if (sample.hardCut && (!previousVisible || (beforeKeys.get(frame - 1) ?? Infinity) >= mapped))
          return unmatched('目标帧无法区分借用的瞬切前后，请调整锚点或目标段范围。');
        if (sample.beforeHardCut) beforeKeys.set(frame, mapped);
        if (sample.hardCut && mapped !== visibleSource) offGridCuts.set(mapped, visibleSource);
      } else if (sample.startsFullWeight && mapped < clockMs) {
        mapped = frameTimeMs(frameIndexForTimeMs(mapped, project.fps) + 1, project.fps);
      }
      if ((mapped > first || protectedFrame && mapped === first) && mapped < stop) {
        const existing = poses.get(mapped);
        if (existing && existing !== sample) skippedSamples++;
        if (existing !== sample && (existing?.hardCut || existing?.beforeHardCut)) {
          if (protectedFrame) return unmatched('目标帧无法区分借用的瞬切前后，请调整锚点或目标段范围。');
          continue;
        }
        poses.set(mapped, sample);
      } else {
        if (protectedFrame) return unmatched('目标段没有可以保留借用瞬切的帧，请调整锚点或目标段范围。');
        skippedSamples++;
      }
    }
    const segment = [...poses.entries()].sort(([a], [b]) => a - b);
    const segmentKeys: ShotCameraKey[] = segment.map(([timeMs, sample], i) => ({
        timeMs, centerX: center.x + bounded((sample.u - relativeBase.u) * reference.size.width * commonScale, -project.width, project.width),
        centerY: center.y + bounded((sample.v - relativeBase.v) * reference.size.height * commonScale, -project.height, project.height),
        zoom: bounded(sample.zoom, .05, 20),
        rotationDeg: normalizedRotation((targetCamera?.rotationDeg ?? 0) + sample.rotationDeg - relativeBase.rotationDeg),
        interpolationToNext: i === segment.length - 1 || sample.holdToNext || sample.beforeHardCut ? 'step' : 'linear',
      }));
    const regular: Shot = { ...performance, camera: { mode: 'manual', keys: segmentKeys } };
    for (const [index, key] of segmentKeys.entries()) {
      const visibleSource = offGridCuts.get(key.timeMs);
      const next = segmentKeys[index + 1];
      if (visibleSource === undefined || !next || key.interpolationToNext === 'step') { keys.push(key); continue; }
      // Hold the exact cut pose for its first displayed frame. The next
      // native key resumes the ordinary curve without keeping a long hold.
      keys.push({ ...key, interpolationToNext: 'step' });
      const resume = frameTimeMs(frameIndexForTimeMs(visibleSource, project.fps) + 1, project.fps);
      const rounded = frameTimeMs(frameIndexForTimeMs(visibleSource, project.fps), project.fps);
      const resumeTime = rounded > visibleSource ? rounded : resume;
      if (resumeTime < next.timeMs) {
        keys.push({ ...evaluateManualCamera(regular, resumeTime), timeMs: resumeTime, interpolationToNext: 'linear' });
      }
    }
  }
  if (!keys.length) return unmatched('没有可写入的影像构图。');
  if (keys[0]!.timeMs !== 0) keys.unshift({ ...keys[0]!, timeMs: 0, interpolationToNext: 'step' });
  // Only the dedicated native take receives these ordinary editable Camera keys.
  const currentSet = project.shotTakes?.find(row => row.shotId === original.id);
  const takeId = createId(), liveId = currentSet?.activeId ?? createId(), sequenceId = createId();
  const prefix = '借鉴摄影 · ' + original.name.slice(0, 48);
  const takeNames = new Set(currentSet?.takes.map(row => row.name));
  let name = prefix;
  for (let n = 2; takeNames.has(name); n++) name = prefix + ' ' + n;
  const staged: Shot = { ...performance, camera: { mode: 'manual', keys } };
  const set = { shotId: original.id, activeId: liveId, takes: [...(currentSet?.takes ?? [{ id: liveId, name: '原版', overrides: [] }]),
    { id: takeId, name, overrides: shotTakeOverrides(original, staged) }] };
  // Verify the formal Take resolver, not just the staged object.
  const appliedTake = readShotTake(original, set.takes.at(-1)!.overrides);
  if (appliedTake.camera?.keys.length !== keys.length) throw new Error('无法保存可编辑摄影键。');
  const withTake = { ...project, shotTakes: [...(project.shotTakes ?? []).filter(row => row.shotId !== original.id), set] };
  const occurrences = starts.map((sourceInMs, index) => ({
    id: createId(), shotId: original.id, takeId, sourceInMs, sourceOutMs: ends[index]!, ...(rate !== 1 && { rate }),
  }));
  const placements = placeEditorialOccurrences(occurrences);
  if (placements[1]?.startMs !== Math.round(deltas[0]!) || placements[2]?.startMs !== Math.round(deltas[1]!) ||
      placements.at(-1)?.endMs !== parentDuration) return unmatched('正式剪辑时钟未能保持，不生成草稿。');
  const next = saveEditorialSequence(withTake, { id: sequenceId, name, occurrences, cameraBorrow: {
    source: reference.provenance, referenceDigest: reference.referenceDigest, sourceSize: reference.size,
    targetSize: { width: output.width, height: output.height }, targetFit: output.fit, sourceAnchorMs: reference.anchorMs, sourceCuts: reference.cuts,
    targetAnchorMs: targetAnchor, targetCuts: [cutA, cutB], targetShotId: original.id, takeId, targetMarkerId: marker?.id,
    targetOccurrenceId: target.occurrenceId, sourceEntryIds: reference.anchors, sourceLabels: reference.labels, alignment: marker ? 'exact-event' : 'manual', framing: 'relative-to-target',
  } });
  return { status: 'planned' as const, project: next, sequenceId, takeId, referenceDigest: reference.referenceDigest,
    targetCuts: [cutA, cutB], targetAnchorMs: targetAnchor, aspectChanged, skippedSamples, ...remaining };
}
