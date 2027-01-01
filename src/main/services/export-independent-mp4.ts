import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { SegmentInput, writeEncoderFrame, type EncoderFrame } from './export-encoder-write';
import { evaluateAnimationTrackAtTime } from '../../domain/evaluate-animation-core';
import { normalizeShotTimeMs } from '../../domain/evaluate-shot-at-time';
import { collectExportPreparationMedia } from '../../domain/export-preparation';
import type { ExportVideoFrameSupply } from './FlaEmbeddedVideoService';
import { approvedShotIds } from '../../domain/services/ShotFinalService';
import type { Shot } from '../../domain/models';
import { hasAudioDrivenParticleClock } from '../../domain/models/particleEmitter';
import type { IdleShotHints } from '../../shared/export-idle';
import { MAX_VERIFIED_WEBM_SEGMENT_FRAMES, type EditorialSegmentConservativeReason, type ExportSegmentEvidence, type SegmentEvidenceRow, type SegmentRecoveryRange, type SegmentRedrawReasons } from '../../shared/export-production-check';
import type { ProjectFrameScheduleEntry } from '../../shared/export-types';
import type { ExportAudioMixPlan } from '../../shared/audio-mix-types';
import type { ExportOutputFps } from '../../shared/export-output-profile';
import type { FrameFileSystem } from './FileSystemService';
import type { FFmpegAdapter } from './FFmpegAdapter';
import type { FrozenExportInput } from './ExportPreparationService';
import { EncodedExportCheckpoint } from './export-encoded-checkpoint';
import { soundtrackKey } from './export-edition-checkpoint';
import {
  existingCacheFolder, segmentJoinGroups, segmentReadBatchSize, MAX_EXPORT_SEGMENTS as maximumSegments, readSegmentSlots, SEGMENT_CACHE_BYTES as segmentCacheBytes,
} from './export-cache-budget';
import { isFrozenStill } from './export-still-shot';
import { outputSpace } from './export-production-check';
import { frameIndexForTimeMs, resolveExportFrameAuthoringTime } from '../../domain/timeline/frame-grid';
import { frozenVisualInputs, pictureSettings, resolvedEditorialPictureInputs, shotVisualCommon, stableFrozenMediaManifest, visualManifest } from './export-visual-inputs';
import { prepareRepeatFrame } from './export-repeat-frame';
import { planEditorialSegmentQualification } from './export-editorial-segment-plan';
import { editorialClock, editorialSequence, editorialView } from '../../domain/selectors/editorialClock';

export type SegmentDecoderProof = { decoder: string; averageVideoBitrateKbps?: number };
type Adapter = Pick<FFmpegAdapter, 'encodeIndependentMp4Segment' | 'inspectIndependentMp4' | 'joinIndependentMp4Segments'>;
type Layout = { from: number; count: number; cacheKey: string; legacyKey?: string; name: string; shotId?: string; localStartMs?: number; priority?: boolean; cacheable?: boolean; ineligibleReason?: 'unverified-editorial-transition'; comparisonBasis?: SegmentEvidenceRow['comparisonBasis']; editorial?: SegmentEvidenceRow['editorial']; editorialDependencies?: ExportSegmentEvidence['editorialDependencies']; outputSpecKey?: string };
type Profile = { width: number; height: number; fps: ExportOutputFps; quality?: 'standard' | 'high' | 'compact'; videoBitrateKbps?: number; raw?: boolean; rgb24?: boolean; yuv420p?: boolean; preset?: 'faster' | 'superfast'; cavlc?: boolean };
type FailureStage = '分段渲染与编码' | '片段校验' | '片段拼接' | '成轨校验';
export class IndependentMp4Error extends Error {
  constructor(readonly stage: FailureStage, cause: unknown, format: 'MP4' | 'WebM' = 'MP4') {
    super('独立 ' + format + '：' + stage + '失败。', { cause });
  }
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Keep these small receipt-only comparisons local to one Main process and
// Project. Do not expose source paths, raw content digests or reusable keys.
const editorialDiagnosticSession = randomUUID();
const editorialDiagnosticSecret = randomBytes(32);
function editorialDiagnosticToken(projectId: string, role: string, value: unknown) {
  return createHmac('sha256', editorialDiagnosticSecret)
    .update(JSON.stringify([projectId, role, value])).digest('hex').slice(0, 24);
}

/** A root key can affect both adjacent intervals. Compare the actual values
 * on the formal shot clock. Keep all authored keys for cameras and bindings
 * that may sample motion outside this interval. */
function shotSegmentInputs(shot: Shot, cameraMode: FrozenExportInput['candidate']['cameraMode'] = 'static') {
  const canSample = cameraMode === 'static' &&
    (!shot.camera || shot.camera.mode === 'static' || shot.camera.mode === 'manual') &&
    !shot.retainedBeyondDuration && !shot.layers.some(layer =>
      layer.endEffectorLocks?.length || layer.parentKeys?.length || layer.parentAttachment);
  const samples: Array<{ track: Parameters<typeof evaluateAnimationTrackAtTime>[0]; image: boolean }> = [];
  const layers = shot.layers.map(layer => {
    const motion = layer.shotMotion;
    if (!canSample || !motion || motion.graphicBasis || motion.adaptiveBasis || motion.nodeBases) return layer;
    const tracks = motion.tracks.map(track => {
      if (track.target.kind !== 'layer' || !track.property.startsWith('transform.')) return track;
      samples.push({ track, image: layer.source.kind === 'asset' });
      return { ...track, keys: [] };
    });
    return { ...layer, shotMotion: { ...motion, tracks } };
  });
  const fixed = hash({ ...shot, layers });
  return (times: number[]) => hash([fixed, times, samples.map(({ track, image }) => {
    // Image root keys use the authoring frame, just as in evaluateExportShotAtTime.
    // Tag these samples so a segment saved under the former clock cannot match.
    const values = times.map(t => evaluateAnimationTrackAtTime(track, image
      ? resolveExportFrameAuthoringTime(t, shot.durationMs)
      : normalizeShotTimeMs(t, shot.durationMs)));
    return image ? ['image-frame', values] : values;
  })]);
}

// A range can reuse drawings in another export only within its qualified shot.
// Within one frozen job, identical drawings may also recur in other shots.
type PlannedPose = (shotId: string, time: number, rangeKey: string, drawingKey: string) => void;

export async function planShotSegments(candidate: FrozenExportInput['candidate'], visual: ReturnType<typeof visualManifest>,
  frames: Iterable<ProjectFrameScheduleEntry>, frameCount: number, route: string, encoder: string,
  raw: boolean, signal?: AbortSignal, onPose?: PlannedPose, mixedMedia = false): Promise<Layout[] | undefined> {
  const { project } = candidate;
  const renderSettings = pictureSettings(candidate.renderSettings);
  if (visual.reason) return undefined;
  const segmentSize = renderSettings.fps * 2;
  const outputSpecKey = hash([renderSettings, project.width, project.height, project.fps]);
  const projection = hash(['drawings-v2', route, encoder, renderSettings, raw,
    project.schemaVersion, project.width, project.height, project.fps]);
  const images = Object.fromEntries([...visual.images].map(([id, value]) => [id, value.join(':')]));
  const sources = new Map(visual.visualShots.map(shot => [shot.id, shot]));
  const originals = new Map(project.shots.map(shot => [shot.id, shot]));
  const approved = approvedShotIds(project);
  const layout: Layout[] = [];
  let index = 0;
  let emitted = 0;
  let current: Shot | undefined;
  let currentCommon = '';
  let cameraKey = '';
  let sourceShotStartMs = 0;
  let cacheable = true;
  let currentBucket: number | undefined;
  let keyFor: ReturnType<typeof shotSegmentInputs> | undefined;
  let drawingAt: ReturnType<typeof prepareRepeatFrame>;
  let shotGroups: number[][] = [];
  async function flushShot() {
    if (!shotGroups.length || !keyFor || !current) return true;
    // Keep the same decoding delay without exceeding FFmpeg's two-second cap.
    // Borrow only the missing frames when a whole stub would overflow its neighbor.
    if (shotGroups.length > 1 && shotGroups[0]!.length < 3) {
      const head = shotGroups[0]!;
      const next = shotGroups[1]!;
      if (head.length + next.length <= segmentSize) next.unshift(...shotGroups.shift()!);
      else head.push(...next.splice(0, 3 - head.length));
    }
    if (shotGroups.length > 1 && shotGroups[shotGroups.length - 1]!.length < 3) {
      const tail = shotGroups[shotGroups.length - 1]!;
      const previous = shotGroups[shotGroups.length - 2]!;
      if (previous.length + tail.length <= segmentSize) previous.push(...shotGroups.pop()!);
      else tail.unshift(...previous.splice(previous.length - (3 - tail.length)));
    }
    for (const group of shotGroups) {
      if (layout.length >= maximumSegments) return false;
      let drawings: (string | undefined)[] | undefined;
      try { if (drawingAt) drawings = group.map(drawingAt); }
      catch { drawingAt = undefined; }
      // The ordinary route retains its conservative authored-input signature
      // for complex content. Mixed media only persists an actual per-frame
      // draw proof; unknown transforms or dependencies stay attempt-private.
      const exact = drawings?.every(Boolean);
      const proven = cacheable && (!mixedMedia || exact);
      const cacheKey = !proven ? hash(['unverified-mixed', current.id, emitted, group.length])
        : exact ? hash([projection, drawings]) : hash([currentCommon, keyFor(group)]);
      // The writer can reuse these exact, media-qualified draw keys
      // instead of evaluating every pose again in the ordered writer.
      if (proven && onPose && drawings) {
        const shotId = current.id;
        drawings.forEach((key, i) => {
          if (key) onPose(shotId, group[i]!, 'local:pose:' + hash([currentCommon, shotId, key]), key);
        });
      }
      layout.push({ from: emitted, count: group.length, cacheKey, shotId: current.id, localStartMs: group[0]!,
        outputSpecKey, comparisonBasis: { shotId: current.id, localStartMs: group[0]!, sourceShotStartMs, cameraKey, clockKey: hash(group),
          ...(exact && { boundaryDrawingKey: hash([drawings![0], drawings!.at(-1)]) }) },
        ...(proven && approved.has(current.id) && { priority: true }),
        ...(!proven && { cacheable: false as const }),
        name: 'segment-' + String(layout.length).padStart(3, '0') + '.mp4' });
      emitted += group.length;
      await setImmediate();
      signal?.throwIfAborted();
    }
    shotGroups = [];
    currentBucket = undefined;
    return true;
  }
  for (const frame of frames) {
    const shot = sources.get(frame.shotId) ?? (mixedMedia ? originals.get(frame.shotId) : undefined);
    if (!shot || index !== frame.frameIndex) return undefined;
    if (shot !== current) {
      if (!await flushShot()) return undefined;
      current = shot;
      const original = originals.get(shot.id)!;
      cameraKey = hash([candidate.cameraMode, original.camera]);
      sourceShotStartMs = frame.shotStartMs;
      let scopedCommon: string | undefined;
      try { if (!mixedMedia || sources.has(shot.id)) scopedCommon = shotVisualCommon(candidate, visual, original); }
      catch { scopedCommon = undefined; }
      cacheable = !mixedMedia || Boolean(scopedCommon);
      currentCommon = hash(['shot-segments-v3', scopedCommon ?? visual.common, route, encoder, renderSettings, raw]);
      keyFor = shotSegmentInputs(shot, candidate.cameraMode);
      try { drawingAt = cacheable ? prepareRepeatFrame(candidate, original, images, visual.fontSession) : undefined; }
      catch { drawingAt = undefined; }
    }
    const bucket = Math.floor(frameIndexForTimeMs(frame.shotLocalTimeMs, renderSettings.fps) / segmentSize);
    const activeGroup = shotGroups[shotGroups.length - 1];
    if (!activeGroup || currentBucket !== bucket || activeGroup.length === segmentSize) {
      shotGroups.push([frame.shotLocalTimeMs]);
      currentBucket = bucket;
    } else {
      activeGroup.push(frame.shotLocalTimeMs);
    }
    index++;
  }
  if (!await flushShot()) return undefined;
  return index === frameCount && layout.length > 1 ? layout : undefined;
}

export function supportsIndependentMp4(candidate: FrozenExportInput['candidate'], frameCount: number, allowFrozenDraftReuse = false) {
  const { project, renderSettings: settings } = candidate;
  return !project.activeEditorialSequenceId && candidate.projectRoot && project.id === candidate.projectId && (candidate.dirtyAtCapture === false || allowFrozenDraftReuse) &&
    'format' in settings && settings.format === 'mp4' &&
    (candidate.cameraMode === 'static' || candidate.cameraMode === 'speaker-focus') && !(settings.width % 2 || settings.height % 2) &&
    frameCount <= settings.fps * 2 * maximumSegments;
}

/** Mixed video is intentionally non-reusable. Prove image-only shots with
 * the same frozen visual contract and leave every other shot private to this
 * attempt. The ordered PNG encoder still publishes a single complete track. */
export async function planMixedMp4Segments(input: FrozenExportInput, frames: Iterable<ProjectFrameScheduleEntry>,
  frameCount: number, route: string, encoder: string, scopedShots: Shot[], signal?: AbortSignal, fontEnvironment?: string) {
  const { candidate } = input;
  if (!supportsIndependentMp4(candidate, frameCount) || candidate.actorDelivery || candidate.composition ||
      !input.media.some(item => item.kind === 'video')) return undefined;
  const eligible = scopedShots.filter(shot => {
    if (shot.sharedSceneLink || shot.layers.some(layer => layer.visualPlaceholder ||
        !['asset', 'character', 'control'].includes(layer.source.kind))) return false;
    try {
      const dependencies = collectExportPreparationMedia({ ...candidate.project, shots: [shot] }, undefined, undefined, []);
      return dependencies.every(({ asset }) => asset.kind === 'image' || asset.kind === 'audio');
    } catch { return false; }
  });
  if (!eligible.length || eligible.length === scopedShots.length) return undefined;
  const visual = frozenVisualInputs({ ...input, media: input.media.filter(row => row.kind !== 'video'),
    candidate: { ...candidate, mediaManifest: candidate.mediaManifest.filter(row => row.kind !== 'video') } },
  eligible, fontEnvironment);
  const plan = await planShotSegments(candidate, visual, frames, frameCount, route, encoder, false, signal, undefined, true);
  return plan?.some(chunk => chunk.cacheable !== false) && plan.some(chunk => chunk.cacheable === false) ? plan : undefined;
}

/** Qualified saved editorial cuts. R5 supplies the exact global frame clock.
 * For independent plain-image shots, bind the resolved shot and the remaining
 * frozen catalog instead of unrelated shot contents. Complex/retimed groups
 * use the verified resolved picture document when its sound-only dependencies
 * are provable, otherwise keep the conservative document identity. Transitions remain private. */
export async function planEditorialMp4Segments(input: FrozenExportInput,
  frameCount: number, route: string, encoder: string, signal?: AbortSignal,
  fontEnvironment?: string, audioMixPlan?: ExportAudioMixPlan | null,
  videoSupply?: ExportVideoFrameSupply): Promise<Layout[] | undefined> {
  const { candidate } = input;
  const scope = candidate.scope ?? { kind: 'project' as const };
  // Legacy full-Project and explicit project use the same formal floor
  // sample grid (iterateFormalProjectFrameSchedule / iterateScopedExportFrames).
  const sequenceId = scope.kind === 'sequence' && !scope.profileId ? scope.sequenceId
    : (scope.kind === 'project' || scope.kind === 'range' && scope.sampleDurationMs === undefined) ? candidate.project.activeEditorialSequenceId : undefined;
  if (!sequenceId || candidate.dirtyAtCapture !== false ||
      candidate.actorDelivery || candidate.stageSize || candidate.composition) return;
  const videos = input.media.filter(row => row.kind === 'video');
  const decodedVideos = videos.length ? new Set<string>() : undefined;
  if (decodedVideos) {
    const frozen = candidate.mediaManifest.filter(row => row.kind === 'video');
    if (frozen.length !== videos.length) return;
    for (const video of videos) {
      const asset = candidate.project.assets.find(row => row.id === video.assetId);
      if (asset?.kind !== 'video' || !asset.sha256 || video.mimeType !== asset.mimeType ||
          !frozen.some(row => row.assetId === video.assetId && row.sha256 === asset.sha256 && row.mimeType === asset.mimeType) ||
          !videoSupply?.matchesFrozenVideo(asset.id, asset.sha256, asset.videoTiming.presentationTicks.length)) return;
      decodedVideos.add(asset.id);
    }
    if (decodedVideos.size !== videos.length) return;
  }
  const settings = pictureSettings(candidate.renderSettings);
  if (!('format' in settings) || settings.format !== 'mp4') return;
  const clocks = new Map<number, string>();
  const plan = await planEditorialSegmentQualification(candidate, route, encoder, fontEnvironment, signal,
    (from, key) => clocks.set(from, key), decodedVideos);
  if (plan?.status !== 'planned' || plan.totalFrames !== frameCount || plan.rows.length < 2 ||
      plan.rows.some(row => row.eligibility !== 'metadata-candidate')) return;
  // The entire project (including inactive takes and transition inputs) is a
  // deliberately conservative dependency, not a local-edit equivalence proof.
  const manifest = new Map(candidate.mediaManifest.map(row => [row.assetId, row]));
  const images: [string, string, string][] = [];
  for (const media of input.media) {
    if (media.kind !== 'image') continue;
    const sha = createHash('sha256').update(media.bytes).digest('hex');
    const row = manifest.get(media.assetId);
    if (!isFrozenStill(media) || row?.kind !== 'image' || row.sha256 !== sha || row.mimeType !== media.mimeType) return;
    images.push([media.assetId, media.mimeType, sha]);
    signal?.throwIfAborted();
  }
  if (new Set(images.map(row => row[0])).size !== images.length ||
      candidate.mediaManifest.filter(row => row.kind === 'image').length !== images.length) return;
  const stableMedia = stableFrozenMediaManifest(candidate);
  images.sort(([a], [b]) => a.localeCompare(b));
  // Only serialize the old whole-document fallback if a row actually needs
  // it. The verified resolved-picture route has its own explicit inputs.
  let identity: string | undefined;
  const conservativeIdentity = () => identity ??= hash(['editorial-still-segments-v2', route, encoder, candidate.project, scope,
    candidate.cameraMode, candidate.presentationId, candidate.dialogueSilence, candidate.audioBus, candidate.mutedRoles,
    stableMedia, images, settings, fontEnvironment]);
  // Report conservative dependencies separately from the actual verified
  // source/Take proof. Never infer visual independence from a Take ID.
  const view = editorialView(candidate.project, sequenceId);
  const pictureCandidate = { ...candidate, scope: { kind: 'sequence' as const, sequenceId } };
  const sequence = editorialSequence(view)!;
  const spans = editorialClock(view).spans;
  const bitmapIds = new Set(images.map(([id]) => id));
  // Legacy preparation freezes source Shots, not the selected Take list.
  // A source-only manifest cannot qualify a resolved occurrence with a
  // missing image/video dependency. Do not manufacture a missing material
  // or treat an ordinary fallback's pixels as a verified segment.
  if (!candidate.scope) {
    try {
      const actualVisualSources = collectExportPreparationMedia({ ...view, shots: spans.map(span => span.shot) }, undefined, undefined, []);
      if (actualVisualSources.some(({ asset }) => asset.kind === 'video' ? !decodedVideos?.has(asset.id)
        : asset.kind !== 'image' || !bitmapIds.has(asset.id))) return;
    } catch { return; }
  }

  const conservativeReasons = new Set<EditorialSegmentConservativeReason>();
  if (sequence.subtitleCues?.length || sequence.subtitleViewport) conservativeReasons.add('sequence-captions');
  if (candidate.presentationId) conservativeReasons.add('presentation');
  if (spans.length !== sequence.occurrences.length) conservativeReasons.add('unresolved-occurrence');
  if (!sequence.occurrences.every(row => !row.takeId || candidate.project.shotTakes?.some(set =>
    set.shotId === row.shotId && set.takes.some(take => take.id === row.takeId)))) conservativeReasons.add('unresolved-take');
  // The formal Stage also resolves the original source Shot by ID. A
  // private Take can override/remove a particle declaration while the
  // original bitmap still consumes the recording clock in visualParts.
  const sourceIds = new Set(sequence.occurrences.map(row => row.shotId));
  if (view.shots.some(shot => sourceIds.has(shot.id) && hasAudioDrivenParticleClock(shot)) ||
      spans.some(({ shot }) => hasAudioDrivenParticleClock(shot))) conservativeReasons.add('audio-driven-particle');
  for (const { shot } of spans) {
    if (shot.dialogues.length) conservativeReasons.add('dialogue');
    if (shot.sharedSceneLink) conservativeReasons.add('shared-scene');
    if (shot.effectCues?.length) conservativeReasons.add('effect-cue');
    if (shot.recurringRules?.length) conservativeReasons.add('recurring-rule');
    if (shot.retainedBeyondDuration) conservativeReasons.add('retained-duration');
    if (shot.camera) conservativeReasons.add('camera');
    if (!shot.timelineEvents.every(event => ['visibility', 'flip', 'move'].includes(event.type)))
      conservativeReasons.add('complex-timeline-event');
    if (!shot.layers.every(layer => layer.source.kind === 'asset' && bitmapIds.has(layer.source.assetId) &&
        !layer.visualPlaceholder && !layer.shotMotion && !layer.parentLayerId && !layer.parentKeys?.length &&
        !layer.parentAttachment && !layer.animationTimeLink && !layer.maskTargets?.length &&
        !layer.visualEffects && !layer.effectStack?.length && !layer.adjustment && !layer.pinWarp &&
        !layer.particleEmitter && !layer.proceduralMotion && !layer.contactMarks &&
        !layer.contactPasses?.length && !layer.endEffectorLocks && !layer.controllerTracks?.length))
      conservativeReasons.add('complex-layer');
  }
  // The full resolved document is the only fallback picture proof. In
  // particular, never strip sound on an effective Take alone when the
  // original source or its visual media cannot be established as well.
  let resolvedIdentity: string | undefined;
  try {
    const resolvedInputs = resolvedEditorialPictureInputs(pictureCandidate, view, spans.map(span => span.shot), fontEnvironment, undefined, decodedVideos);
    if (resolvedInputs) resolvedIdentity = hash(['editorial-still-resolved-picture-v2', route, encoder,
      pictureCandidate.scope, settings, resolvedInputs]);
  } catch { /* A missing visual dependency cannot authorize reuse. */ }
  if (!resolvedIdentity && !conservativeReasons.size) conservativeReasons.add('visual-manifest-unavailable');
  const audioSources = stableMedia.filter(row => row.kind === 'audio')
    .map(row => [row.assetId, row.mimeType, row.sha256] as const).sort(([a], [b]) => a.localeCompare(b));
  const frozenAudioSources = audioSources.length;
  const token = (role: string, value: unknown) => editorialDiagnosticToken(candidate.projectId, role, value);
  // Same actual frozen mixer identity as the edition checkpoint, excluding
  // per-Job staging paths. When no mixer plan was supplied, leave it unknown.
  const mixKey = audioMixPlan ? soundtrackKey(audioMixPlan, stableMedia, encoder) : undefined;
  const editorialDependencies: NonNullable<ExportSegmentEvidence['editorialDependencies']> = {
    sessionId: editorialDiagnosticSession,
    scope: token('scope', [candidate.scope ?? 'legacy-project', scope.kind === 'sequence' && scope.selectedRange ? sequence.range : undefined]),
    visualSources: token('image-source', decodedVideos ? [images, stableMedia.filter(row => row.kind === 'video')] : images),
    soundSources: token('audio-source', audioSources),
    renderer: token('renderer', [route, fontEnvironment]),
    encoder: token('encoder', encoder),
    ...(audioMixPlan === null ? { soundMix: 'none' as const } : mixKey ? { soundMix: token('mix', mixKey) } : {}),
  };
  const localResolved = new Map<string, string | undefined>();
  let next = 0;
  const layout: Layout[] = [];
  for (const row of plan.rows) {
    const count = row.endFrameExclusive - row.fromFrame;
    if (row.fromFrame !== next || count < 3 || count > settings.fps * 2) return;
    next += count;
    const clock = clocks.get(row.fromFrame);
    if (!localResolved.has(row.occurrenceId)) {
      try {
        const proof = resolvedEditorialPictureInputs(pictureCandidate, view, spans.map(span => span.shot), fontEnvironment, row.occurrenceId, decodedVideos);
        localResolved.set(row.occurrenceId, proof && hash(['editorial-occurrence-picture-v1', route, encoder,
          pictureCandidate.scope, settings, proof]));
      } catch { localResolved.set(row.occurrenceId, undefined); }
    }
    const localProof = localResolved.get(row.occurrenceId);
    const pictureProof = localProof ?? resolvedIdentity;
    const scoped = pictureProof && clock && !row.outgoingOccurrenceId
      ? hash([pictureProof, row.occurrenceId, count, clock]) : undefined;
    layout.push({ from: row.fromFrame, count, cacheKey: scoped ?? hash([conservativeIdentity(), row]), editorialDependencies,
      editorial: { sequenceId: plan.sequenceId, occurrenceId: row.occurrenceId, shotId: row.shotId, takeId: row.takeId,
        sourceInMs: row.sourceInMs, sourceOutMs: row.sourceOutMs, firstSourceMs: row.firstSourceMs,
        lastSourceMs: row.lastSourceMs, rate: row.rate, reverse: row.reverse,
        identityBasis: row.outgoingOccurrenceId ? 'private-transition' : scoped
          ? localProof ? 'resolved-occurrence-picture' : 'resolved-sequence-picture'
          : 'conservative-document',
        conservativeReasons: scoped ? [] : [...conservativeReasons], frozenImageSources: images.length, frozenAudioSources },
      ...(row.outgoingOccurrenceId && { cacheable: false as const, ineligibleReason: 'unverified-editorial-transition' as const }),
      name: 'segment-' + String(layout.length).padStart(3, '0') + '.mp4' });
  }
  return next === frameCount && layout.some(row => row.cacheable !== false) ? layout : undefined;
}

export async function planIndependentMp4Segments(input: FrozenExportInput, frames: Iterable<ProjectFrameScheduleEntry>,
  frameCount: number, route: string, encoder: string, shotPayload?: 'rgba' | 'png',
  scopedShots = input.candidate.project.shots, signal?: AbortSignal, fontEnvironment?: string,
  onPose?: PlannedPose): Promise<Layout[] | undefined> {
  const { candidate } = input;
  const { project } = candidate;
  const settings = pictureSettings(candidate.renderSettings);
  const size = settings.fps * 2;
  if (!supportsIndependentMp4(candidate, frameCount, input.allowFrozenDraftReuse)) return undefined;
  if (shotPayload) return planShotSegments(candidate, frozenVisualInputs(input, scopedShots, fontEnvironment), frames,
    frameCount, route, encoder, shotPayload === 'rgba', signal, onPose);
  if (frameCount <= size) return undefined;
  const manifest = new Map(candidate.mediaManifest.filter(item => item.kind === 'image').map(item => [item.assetId, item]));
  const sources: Array<[string, string, string]> = [];
  for (const image of input.media.filter(item => item.kind === 'image')) {
    const frozen = manifest.get(image.assetId);
    if (!frozen || frozen.mimeType !== image.mimeType || !/^[0-9a-f]{64}$/u.test(frozen.sha256) ||
        !isFrozenStill(image)) return undefined;
    sources.push([image.assetId, frozen.sha256, image.mimeType]);
  }
  sources.sort(([left], [right]) => left.localeCompare(right));
  const { shots, ...catalog } = project;
  Reflect.deleteProperty(catalog, 'updatedAt');
  const identity = hash(['closed-h264-cfr-v1', route, encoder, candidate.projectRoot, catalog, settings, sources]);
  const preciseIdentity = hash(['closed-h264-cfr-v3', route, encoder,
    project.schemaVersion, project.width, project.height, project.fps, settings]);
  const sourceById = new Map(sources.map(row => [row[0], row]));
  const projectAssets = new Map(project.assets.map(asset => [asset.id, asset]));
  const known = new Map(shots.map(shot => [shot.id, shot]));
  const shotIdentities = new Map<string, { legacy: string; fallback: string; exact?: string }>();
  const chunks: Layout[] = [];
  let pending: Array<[string, number, number]> = [];
  let legacy: Array<[string, number, number]> = [];
  let hasExactScope = false;
  let comparisonShot: Shot | undefined;
  let comparisonShotStartMs = 0;
  let index = 0;
  for (const frame of frames) {
    const shot = known.get(frame.shotId);
    if (!shot || shot.dialogues.length || frame.frameIndex !== index) return undefined;
    let shotKey = shotIdentities.get(shot.id);
    if (!shotKey) {
      // Preserve the old conservative key for complex layers and in-place
      // upgrades. Plain image shots cannot depend on other catalog entries.
      const visual = { ...shot };
      Reflect.deleteProperty(visual, 'audioClips');
      const legacyShot = hash(visual);
      shotKey = { legacy: legacyShot, fallback: hash([identity, legacyShot]) };
      if (!shot.sharedSceneLink && !shot.retainedBeyondDuration && shot.timelineEvents.every(event =>
        event.type === 'visibility' || event.type === 'flip' || event.type === 'move') &&
        shot.layers.every(layer => layer.source.kind === 'asset' && !layer.visualPlaceholder && !layer.pinWarp &&
          !layer.visualEffects && !layer.maskTargets && !layer.parentAttachment &&
          !layer.parentKeys?.some(key => key.parentAttachment) && !layer.shotMotion &&
          sourceById.has(layer.source.assetId) && projectAssets.get(layer.source.assetId)?.kind === 'image')) {
        const assets = [...new Set(shot.layers.flatMap(layer => layer.source.kind === 'asset' ? [layer.source.assetId] : []))].sort();
        shotKey.exact = hash([visual, assets.map(id => [projectAssets.get(id), sourceById.get(id)])]);
      }
      shotIdentities.set(shot.id, shotKey);
    }
    hasExactScope ||= Boolean(shotKey.exact);
    if (!pending.length) {
      comparisonShot = shot;
      comparisonShotStartMs = frame.shotStartMs;
    } else if (comparisonShot?.id !== shot.id || comparisonShotStartMs !== frame.shotStartMs) comparisonShot = undefined;
    const sourceTime = frame.sourceTimeMs ?? frame.timeMs;
    pending.push([shotKey.exact ?? shotKey.fallback, frame.shotLocalTimeMs, sourceTime]);
    legacy.push([shotKey.legacy, frame.shotLocalTimeMs, sourceTime]);
    index++;
    if (pending.length === size || index === frameCount) {
      const previous = hash([identity, legacy]);
      chunks.push({ from: index - pending.length, count: pending.length, outputSpecKey: hash([settings, project.width, project.height, project.fps]),
        // Legacy fixed-size groups can cross a cut. Only an actual single
        // Shot group earns a historical anchor; do not change cache matching.
        ...(comparisonShot && { comparisonBasis: { shotId: comparisonShot.id, localStartMs: pending[0]![1],
          sourceShotStartMs: comparisonShotStartMs, cameraKey: hash([candidate.cameraMode, comparisonShot.camera]),
          clockKey: hash(pending.map(row => row[1])) } }),
        cacheKey: hasExactScope ? hash([preciseIdentity, pending]) : previous,
        ...(hasExactScope ? { legacyKey: previous } : {}),
        name: 'segment-' + String(chunks.length).padStart(3, '0') + '.mp4' });
      pending = [];
      legacy = [];
      hasExactScope = false;
    }
  }
  return index === frameCount && pending.length === 0 ? chunks : undefined;
}

/** Only saved, ordinary no-video transparent WebM with proven frozen
 * pixels and exact millisecond segment boundaries enters the VP9 route. */
export async function planIndependentWebmSegments(input: FrozenExportInput, frames: Iterable<ProjectFrameScheduleEntry>,
  frameCount: number, route: string, encoder: string, scopedShots: Shot[], signal?: AbortSignal, fontEnvironment?: string) {
  const { candidate } = input;
  const settings = candidate.renderSettings;
  if (candidate.dirtyAtCapture !== false || !candidate.projectRoot || candidate.project.id !== candidate.projectId ||
      candidate.project.activeEditorialSequenceId || candidate.scope?.kind === 'sequence' ||
      (candidate.scope?.kind === 'range' && candidate.scope.sampleDurationMs !== undefined) || candidate.actorDelivery || candidate.composition ||
      candidate.stageSize || candidate.cameraMode !== 'static' || !('format' in settings && settings.format === 'webm') ||
      !('transparent' in settings && settings.transparent) || settings.width % 2 || settings.height % 2 ||
      frameCount <= settings.fps * 2 || frameCount > MAX_VERIFIED_WEBM_SEGMENT_FRAMES) return undefined;
  const visual = frozenVisualInputs(input, scopedShots, fontEnvironment);
  const plan = await planShotSegments(candidate, visual, frames, frameCount, route, encoder, false, signal);
  if (!plan || plan.some((chunk, index) => index !== plan.length - 1 && ((chunk.from + chunk.count) * 1000) % settings.fps !== 0))
    return undefined;
  return plan.map(chunk => ({ ...chunk, cacheKey: hash(['alpha-webm-segments-1', chunk.cacheKey]),
    name: chunk.name.replace(/\.mp4$/u, '.webm') }));
}

async function ownedFolder(directory: string): Promise<boolean> {
  await mkdir(directory, { recursive: false, mode: 0o700 }).catch(() => {});
  return existingCacheFolder(directory);
}

/** Background rendering can visit approved scenes first, with the original
 * frame numbers and source times. The muxer always receives timeline order. */
export function segmentSchedule<T extends Pick<Layout, 'from' | 'count' | 'shotId' | 'priority' | 'localStartMs'> & { cacheable?: boolean }>(
  plan: T[], frames: () => Iterable<ProjectFrameScheduleEntry>, idle: boolean,
  hints?: IdleShotHints, predictionLimit = 0) {
  if (!idle || (!hints && !plan.some(chunk => chunk.priority))) return { layout: plan, frames, predictions: [] as T[] };
  const first = new Map([...new Set(hints?.first)].map((id, index) => [id, index]));
  const later = new Set(hints?.later);
  const focus = hints?.focus;
  const reversed = [...plan].reverse();
  const focused = [focus, ...(hints?.nearby ?? [])].flatMap(point => {
    const chunk = point && reversed.find(row => row.shotId === point.shotId &&
      (row.localStartMs ?? 0) <= point.timeMs);
    return chunk ? [chunk] : [];
  });
  // Only the first approved, cacheable segment of the immediate next/previous
  // shot gets a speculative priority. Respect explicit first/later decisions.
  const shotIds = [...new Set(plan.flatMap(chunk => chunk.shotId ? [chunk.shotId] : []))];
  const focusIndex = focus ? shotIds.indexOf(focus.shotId) : -1;
  const adjacent = focusIndex < 0 ? [] : [shotIds[focusIndex + 1], shotIds[focusIndex - 1]];
  const predictions = adjacent.slice(0, Math.max(0, Math.min(2, predictionLimit))).flatMap(id => {
    if (!id || first.has(id) || later.has(id)) return [];
    const chunk = plan.find(row => row.shotId === id && row.priority && row.cacheable !== false);
    return chunk && !focused.includes(chunk) ? [chunk] : [];
  });
  const rank = (chunk: T) => {
    const id = chunk.shotId;
    if (id && first.has(id)) return first.get(id)!;
    if (id && later.has(id)) return first.size + 6;
    const target = focused.indexOf(chunk);
    if (target >= 0) return first.size + target / focused.length;
    const prediction = predictions.indexOf(chunk);
    if (prediction >= 0) return first.size + 1 + prediction;
    if (chunk.priority) return first.size + 3;
    if (id && id === focus?.shotId) return first.size + 4;
    return first.size + 5;
  };
  const layout = [...plan].sort((a, b) => rank(a) - rank(b));
  if (layout.every((chunk, index) => chunk === plan[index])) return { layout: plan, frames, predictions };
  return {
    layout, predictions,
    frames: function* () {
      // Bounded by maximumSegments. Keep only frame descriptors, not pixels.
      const timeline = [...frames()];
      for (const chunk of layout) {
        for (let i = chunk.from; i < chunk.from + chunk.count; i++) yield timeline[i]!;
      }
    },
  };
}

type SegmentEncoding = Pick<Profile, 'raw' | 'rgb24' | 'yuv420p' | 'preset' | 'cavlc'>;

// The comparison route is explicit until the same machine demonstrates a
// win. Keep the default RGB transport, bitstream and existing cache untouched.
export function softwareSegmentEncoding(raw: boolean, packed: boolean, preference?: string): SegmentEncoding {
  return raw && preference === 'cavlc'
    ? { raw, yuv420p: true, preset: 'superfast', cavlc: true }
    : { raw, rgb24: packed };
}

/** Reserve all hits before choosing slots for misses. Moving a shot must
 * never overwrite a later shot's still usable segment. */
export async function matchSegmentSlots(cacheRoot: string, layout: Layout[], encoding: boolean | SegmentEncoding, slotLimit = 192) {
  const profile = typeof encoding === 'boolean' ? { raw: encoding } : encoding;
  const variant = profile.cavlc || profile.preset || profile.yuv420p
    ? [profile.raw ? profile.yuv420p ? 'yuv420p' : profile.rgb24 ? 'rgb24' : 'rgba' : 'png', profile.preset, !!profile.cavlc]
    : undefined;
  // Changing the transport for a cut list must not change its packet order.
  const reordered = !!profile.raw && !profile.cavlc && layout.every(chunk => !chunk.editorial && chunk.count >= 3);
  const records = slotLimit ? await readSegmentSlots(cacheRoot) : [];
  // Keep approvals before ordinary slots while still honoring a reduced budget.
  const compareSlots = (a: number, b: number) =>
    Number(Boolean(records[a]?.priority)) - Number(Boolean(records[b]?.priority)) ||
    (records[a]?.modified ?? 0) - (records[b]?.modified ?? 0);
  const free = new Set(records.map((_, i) => i)
    .sort((a, b) => compareSlots(b, a)).slice(0, slotLimit));
  const allowed = new Set(free);
  const seen = new Map<string, number>();
  const matches = layout.map((chunk, index) => {
    const key = variant ? hash(['x264-segment', variant, reordered, chunk.cacheKey])
      : reordered ? hash(['closed-b3', chunk.cacheKey]) : chunk.cacheKey;
    if (chunk.cacheable === false) return { key, hit: false, slot: -1, miss: chunk.ineligibleReason ?? 'unverified-mixed-media' as const };
    const repeatOf = chunk.shotId ? seen.get(key) : undefined;
    if (repeatOf !== undefined) return { key, hit: true, slot: -1, repeatOf };
    seen.set(key, index);
    const hasKey = (record: typeof records[number]) => record &&
      (record.key === key || (!variant && record.key === chunk.legacyKey));
    const slot = records.findIndex((record, index) => free.has(index) && hasKey(record));
    free.delete(slot);
    if (slot >= 0) return { key, hit: true, slot };
    // Describe the preflight evidence only. A missing index entry alone does
    // not tell us whether a segment was evicted or a render setting changed.
    const miss = !slotLimit || records.some((record, index) => !allowed.has(index) && hasKey(record))
      ? 'slot-budget' as const : 'no-indexed-match' as const;
    return { key, hit: false, slot, miss };
  });
  // Retain previous versions when space permits, evict oldest entries first.
  const unused = [...free].sort(compareSlots);
  const priorityKeys = new Set(layout.flatMap((chunk, i) => chunk.priority && chunk.cacheable !== false ? [matches[i]!.key] : []));
  const misses = matches.filter(match => !match.hit && match.miss !== 'unverified-mixed-media' && match.miss !== 'unverified-editorial-transition')
    .sort((a, b) => Number(priorityKeys.has(b.key)) - Number(priorityKeys.has(a.key)));
  for (const match of misses) match.slot = unused.shift() ?? -1;
  return { reordered, matches, priorityKeys, variant };
}

/** Compare only actual receipts with an unambiguous native Shot/local
 * anchor. This explains observed changes, never authorizes cache reuse. */
function compareSegmentHistory(current: ExportSegmentEvidence, previous: ExportSegmentEvidence) {
  for (const row of current.segments) {
    if (row.outcome !== 'encoded' || !row.comparisonBasis) continue;
    const sameAnchor = (candidate: SegmentEvidenceRow) => !!candidate.comparisonBasis &&
      candidate.comparisonBasis.shotId === row.comparisonBasis!.shotId &&
      candidate.comparisonBasis.localStartMs === row.comparisonBasis!.localStartMs;
    const earlier = previous.segments.filter(sameAnchor);
    if (earlier.length !== 1 || current.segments.filter(sameAnchor).length !== 1) continue;
    const prior = earlier[0]!, before = prior.comparisonBasis!, after = row.comparisonBasis;
    const differences: NonNullable<SegmentEvidenceRow['history']>['differences'] = [];
    if (previous.profileKey && current.profileKey && previous.profileKey !== current.profileKey) differences.push('output-specification');
    if (before.cameraKey !== after.cameraKey) differences.push('camera-declaration');
    if (row.fromFrame !== prior.fromFrame || before.sourceShotStartMs !== after.sourceShotStartMs) differences.push('output-cut-position');
    if (before.clockKey !== after.clockKey) differences.push('segment-boundary-clock');
    // Exact draw evidence can prove boundary samples changed; do not infer
    // a specific interpolation dependency or physical cause.
    if (before.boundaryDrawingKey && after.boundaryDrawingKey && before.boundaryDrawingKey !== after.boundaryDrawingKey)
      differences.push('boundary-drawing');
    if (row.cacheIdentity === prior.cacheIdentity && row.estimated === 'no-indexed-match') {
      if (prior.retention === 'retained-written' || prior.retention === 'retained-read') differences.push('previous-retained-not-indexed');
      else if (prior.retention !== 'same-job-only') differences.push('previous-not-retained');
    }
    row.history = { previousCacheIdentity: prior.cacheIdentity, previousRetention: prior.retention, differences,
      previousFromFrame: prior.fromFrame, previousEndFrameExclusive: prior.endFrameExclusive,
      ...(previous.targetVideoBitrateKbps !== undefined && { previousTargetVideoBitrateKbps: previous.targetVideoBitrateKbps }) };
  }
}

export type VerifiedSegmentSlot = { shotId?: string; key: string; digest: string; frames: number; slot: number; fromFrame: number };
export type RetainedIdleSegment = { shotId?: string; fromFrame: number; endFrameExclusive: number;
  source: 'retained' | 'restored' };
export async function runIndependentMp4<T>(options: {
  idle?: boolean;
  retainedIdleSegment?: (range: RetainedIdleSegment) => void;
  verifiedSlot?: (event: VerifiedSegmentSlot, kind: 'written' | 'stale-write' | 'read') => void;
  container?: 'mp4' | 'webm';
  verifiedSegments?: Map<string, SegmentDecoderProof>;
  previousEvidence?: ExportSegmentEvidence;
  cacheOwner?: string; cachePlan?: { slotLimit: number; writes: number };
  drawingWorkers?: () => number;
  layout: Layout[]; directory: string; cacheRoot: string; outputPath: string; profile: Profile;
  adapter: Adapter; fs: Pick<FrameFileSystem, 'cleanupFinalOutputStaging'>; signal: AbortSignal; verifyRoute: () => boolean;
  render: (io: {
    skip: (index: number) => Promise<boolean>;
    needsFrame: (index: number) => boolean;
    write: (index: number, bytes: EncoderFrame) => Promise<void>;
  }) => Promise<T>;
}) {
  const { layout, directory, cacheRoot, outputPath, profile, adapter, fs, signal, verifyRoute, render } = options;
  // x264 emits a different decoding delay for a 1–2 frame tail. Pick one
  // clock for the entire track, including every retained segment.
  const { reordered, matches, priorityKeys, variant } = await matchSegmentSlots(cacheRoot, layout, profile, options.cachePlan?.slotLimit);
  let writes = options.cachePlan?.writes ?? maximumSegments;
  const privateCache = options.cachePlan?.slotLimit !== 0 && await ownedFolder(cacheRoot) && await ownedFolder(path.join(cacheRoot, 'segments'))
    ? path.join(cacheRoot, 'segments') : undefined;
  let stage: FailureStage = '分段渲染与编码';
  let currentIndex = 0;
  let stream: PassThrough | undefined;
  let running: Promise<void> | undefined;
  let drainingEncoder: Promise<void> | undefined;
  let firstWrite: Promise<void> | undefined;
  let finishing: Promise<void> | undefined;
  let finishFailure: { stage: FailureStage; error: unknown } | undefined;
  let restored = false;
  let cache: EncodedExportCheckpoint | undefined;
  let signature: string | undefined;
  let encodedSegmentsReused = 0;
  let encodedFramesReused = 0;
  let repeatedSegmentFrames = 0;
  const recoveryRanges: SegmentRecoveryRange[] = [];
  const evidenceRows = new Map<number, SegmentEvidenceRow>();

  const assertRoute = () => { signal.throwIfAborted(); if (!verifyRoute()) throw new Error('Raster route changed before segment commit.'); };
  async function validate(segmentPath: string, chunk: Layout) {
    let averageVideoBitrateKbps: number | undefined;
    const decoder = await adapter.inspectIndependentMp4(segmentPath, { ...profile, reordered, frameCount: chunk.count, keyFrames: [0],
      observeVideoBitrateKbps: rate => { averageVideoBitrateKbps = rate; } }, signal);
    return { decoder, ...(averageVideoBitrateKbps !== undefined && { averageVideoBitrateKbps }) };
  }
  async function segmentBytes(file: string) {
    const info = await lstat(file).catch(() => undefined);
    return info?.isFile() && !info.isSymbolicLink() && info.size > 0 ? info.size : undefined;
  }
  async function retainEvidence(row: SegmentEvidenceRow, file: string, destination: EncodedExportCheckpoint | undefined) {
    if (row.bytes !== undefined && row.bytes > segmentCacheBytes) return 'size-limit' as const;
    if (writes <= 0) return 'write-budget' as const;
    if (!destination) return row.retention;
    writes--;
    return await destination.retain(file, signal) ? 'retained-written' as const : 'write-failed' as const;
  }
  // The digest comes from the actual staged bytes. Never trust the slot index
  // or skip inspection of a newly assembled track.
  const proofs = options.verifiedSegments;
  function proofKey(digest: string | undefined, chunk: Layout) {
    return digest && JSON.stringify([digest, profile.width, profile.height, profile.fps, profile.raw,
      profile.quality, profile.videoBitrateKbps, reordered, chunk.count, variant]);
  }
  function remember(key: string | undefined, decoder: SegmentDecoderProof) {
    if (!proofs || !key) return;
    proofs.delete(key);
    proofs.set(key, decoder);
    if (proofs.size > maximumSegments) proofs.delete(proofs.keys().next().value!);
  }
  // One closed input can drain while we draw the next fresh segment.
  // Accept decoder signatures, publish slots and handle hits in order.
  async function drainPrevious() {
    await finishing;
    finishing = undefined;
    drainingEncoder = undefined;
    if (finishFailure) {
      stage = finishFailure.stage;
      throw finishFailure.error;
    }
    assertRoute();
  }
  // Every hit still has to pass the digest, decoder, IDR and clock checks.
  // Probe a handful together, but accept their signatures in timeline order.
  const batchSize = segmentReadBatchSize();
  const hits = matches.flatMap(({ hit, slot }, index) => hit && slot >= 0 ? [index] : []);
  const checked = new Map<number, Awaited<ReturnType<typeof probe>>>();
  async function probe(index: number) {
    if (!privateCache) return;
    const { slot, key } = matches[index]!;
    const folder = path.join(privateCache, String(slot));
    if (!await existingCacheFolder(folder)) return;
    const chunk = layout[index]!;
    const file = path.join(directory, chunk.name);
    const cache = new EncodedExportCheckpoint(folder, key, segmentCacheBytes, options.cacheOwner, priorityKeys.has(key));
    const current = await cache.restore(file, signal);
    const legacy = !variant && !current && chunk.legacyKey
      ? await new EncodedExportCheckpoint(folder, chunk.legacyKey, segmentCacheBytes).restore(file, signal) : false;
    const staged = current || legacy;
    const proof = current ? proofKey(cache.verifiedDigest, chunk) : undefined;
    const known = proof ? proofs?.get(proof) : undefined;
    const found = staged ? known ?? await validate(file, chunk).catch(() => undefined) : undefined;
    if (found) remember(proof, found);
    return { cache, staged, legacy, found };
  }
  async function readChecked(index: number) {
    if (!checked.size) {
      await Promise.all(hits.splice(0, batchSize).map(async i => checked.set(i, await probe(i))));
      assertRoute();
    }
    const result = checked.get(index);
    checked.delete(index);
    return result;
  }
  try {
    const renderResult = await render({
      needsFrame: index => {
        const chunk = layout[currentIndex];
        return !!chunk && !restored && index > chunk.from && index < chunk.from + chunk.count;
      },
      skip: async index => {
        assertRoute();
        if (finishFailure) await drainPrevious();
        const chunk = layout[currentIndex]!;
        if (index === chunk.from) {
          restored = false;
          const { key, slot: slotIndex, repeatOf, hit, miss } = matches[currentIndex]!;
          // Idle preparation can be preempted on the very first frame of
          // the next shot. Preserve the completed work before taking it.
          if (finishing && (options.idle || hit || repeatOf !== undefined)) await drainPrevious();
          const file = path.join(directory, chunk.name);
          if (repeatOf !== undefined) {
            // Identical closed GOP, already validated inside this private job.
            // Keep a separate concat entry, so its new clock remains explicit.
            try {
              await link(path.join(directory, layout[repeatOf]!.name), file);
              restored = true;
              repeatedSegmentFrames += chunk.count;
              encodedSegmentsReused++;
              encodedFramesReused += chunk.count;
            } catch { /* A filesystem without links can render this occurrence. */ }
          }
          const checked = hit && slotIndex >= 0 ? await readChecked(currentIndex) : undefined;
          cache = checked?.cache;
          if (checked?.staged) {
            restored = Boolean(checked.found && (!signature || signature === checked.found.decoder));
            if (restored) {
              signature ??= checked.found?.decoder;
              assertRoute();
              encodedSegmentsReused++;
              encodedFramesReused += chunk.count;
            } else await unlink(file);
          }
          // Record only the outcome of the actual restore decision, not an
          // index hint. The legacy fixed-size plan can cross a shot boundary
          // and deliberately has no shot identity.
          const range = { ...(chunk.shotId && { shotId: chunk.shotId }), fromFrame: chunk.from,
            endFrameExclusive: chunk.from + chunk.count };
          const evidence: SegmentEvidenceRow = {
            ...range, estimated: repeatOf !== undefined ? 'same-job' : hit ? 'retained' : miss ?? 'no-indexed-match',
            outcome: restored ? repeatOf === undefined ? 'retained' : 'same-job' : 'encoded',
            cacheIdentity: key, ...(chunk.comparisonBasis && { comparisonBasis: chunk.comparisonBasis }),
            ...(chunk.editorial && { editorial: chunk.editorial }),
            retention: chunk.cacheable === false ? 'not-eligible' :
              slotIndex < 0 ? 'slot-budget' : 'cache-unavailable',
          };
          evidenceRows.set(chunk.from, evidence);
          if (restored) {
            const bytes = await segmentBytes(file);
            if (bytes !== undefined) evidence.bytes = bytes;
            const rate = repeatOf !== undefined ? evidenceRows.get(layout[repeatOf]!.from)?.averageVideoBitrateKbps :
              checked?.found?.averageVideoBitrateKbps;
            if (rate !== undefined) evidence.averageVideoBitrateKbps = rate;
            evidence.retention = repeatOf !== undefined ? 'same-job-only' : 'retained-read';
            if (checked?.legacy && chunk.legacyKey) evidence.readCacheIdentity = chunk.legacyKey;
            if (checked?.legacy) {
              // The old identity was readable even when today's migration fails.
              evidence.legacyMigration = 'write-budget';
              if (writes > 0 && cache) {
                const retained = await retainEvidence(evidence, file, cache);
                evidence.legacyMigration = retained === 'retained-written' ? 'written' : 'write-failed';
                if (retained === 'retained-written') {
                  evidence.retention = retained;
                  if (cache.verifiedDigest) options.verifiedSlot?.({ shotId: chunk.shotId, key, digest: cache.verifiedDigest,
                    frames: chunk.count, fromFrame: chunk.from, slot: slotIndex }, 'stale-write');
                }
              }
            }
            // A same-job repeated range is not a separately sealed durable slot.
            if (repeatOf === undefined && !signal.aborted && verifyRoute()) {
              options.retainedIdleSegment?.({ ...range, source: 'restored' });
              if (chunk.shotId && !checked?.legacy && checked?.cache.verifiedDigest)
                options.verifiedSlot?.({ shotId: chunk.shotId, key, digest: checked.cache.verifiedDigest, frames: chunk.count, fromFrame: chunk.from, slot: slotIndex }, 'read');
            }
            recoveryRanges.push({ ...range, outcome: 'reused', source: repeatOf === undefined ? 'retained' : 'same-job' });
          } else {
            const reason = repeatOf !== undefined ? 'repeat-link-unavailable' :
              hit ? checked?.staged ? 'checkpoint-verification' : 'checkpoint-unavailable' :
              miss ?? 'no-indexed-match';
            evidence.redrawReason = reason;
            recoveryRanges.push({ ...range, outcome: 'encoded', reason });
          }
          if (!restored && !cache && privateCache && writes > 0 && slotIndex >= 0) {
            const slot = path.join(privateCache, String(slotIndex));
            if (await ownedFolder(slot)) cache = new EncodedExportCheckpoint(slot, key, segmentCacheBytes, options.cacheOwner, priorityKeys.has(key));
          }
          assertRoute();
        }
        if (restored && index === chunk.from + chunk.count - 1) currentIndex++;
        return restored;
      },
      write: async (index, bytes) => {
        assertRoute();
        const chunk = layout[currentIndex]!;
        const file = path.join(directory, chunk.name);
        if (!stream) {
          const previous = drainingEncoder && (options.drawingWorkers?.() ?? 1) > 1 ? drainingEncoder : undefined;
          // The RGB rawvideo reader blocks on its first frame before opening x264.
          // Overlap process startup only. Keep other adapters serialized as before.
          const prepareInput = profile.raw && (profile.rgb24 || profile.yuv420p);
          if (previous && !prepareInput) {
            await previous;
            assertRoute();
          }
          const Input = prepareInput && options.drawingWorkers ? SegmentInput : PassThrough;
          const input = new Input({ highWaterMark: 64 * 1024 });
          input.on('error', () => {});
          stream = input;
          running = adapter.encodeIndependentMp4Segment({
            outputPath: file, fps: profile.fps, frameCount: chunk.count, quality: profile.quality, videoBitrateKbps: profile.videoBitrateKbps, reordered,
            ...(profile.preset ? { preset: profile.preset } : {}),
            ...(profile.cavlc ? { cavlc: true } : {}),
            ...(profile.raw && {
              rawVideo: {
                width: profile.width,
                height: profile.height,
                ...(profile.yuv420p
                  ? { pixelFormat: 'yuv420p' as const }
                  : profile.rgb24
                    ? { rgb24: true }
                    : {}),
              },
            }),
          }, input, signal);
          void running.catch(error => input.destroy(error instanceof Error ? error : new Error(String(error))));
          if (previous && prepareInput) {
            firstWrite = previous.then(() => {
              assertRoute();
              return writeEncoderFrame(input, bytes, signal);
            });
          }
        }
        if (firstWrite) {
          try { await firstWrite; }
          finally { firstWrite = undefined; }
        } else await writeEncoderFrame(stream, bytes, signal);
        if (index + 1 !== chunk.from + chunk.count) return;
        if (finishing) await drainPrevious();
        const destination = cache;
        let pendingStage: FailureStage = '分段渲染与编码';
        stream.end();
        drainingEncoder = running!;
        finishing = drainingEncoder.then(async () => {
          // Spawning the probe blocks delivery of the remaining RGB strips.
          // The writer handles failures. Still inspect the completed segment.
          if (firstWrite) {
            await firstWrite.catch(() => {});
            assertRoute();
          }
          pendingStage = '片段校验';
          const found = await validate(file, chunk);
          if (signature && signature !== found.decoder) throw new Error('Independent MP4 segments have different decoder configuration.');
          signature ??= found.decoder;
          assertRoute();
          const evidence = evidenceRows.get(chunk.from)!;
          const bytes = await segmentBytes(file);
          if (bytes !== undefined) evidence.bytes = bytes;
          if (found.averageVideoBitrateKbps !== undefined) evidence.averageVideoBitrateKbps = found.averageVideoBitrateKbps;
          if (evidence.retention !== 'not-eligible' && evidence.retention !== 'slot-budget') {
            evidence.retention = await retainEvidence(evidence, file, destination);
            if (destination) remember(proofKey(destination.verifiedDigest, chunk), found);
            if (evidence.retention === 'retained-written') {
              const current = !signal.aborted && verifyRoute();
              if (current) options.retainedIdleSegment?.({ shotId: chunk.shotId, fromFrame: chunk.from,
                endFrameExclusive: chunk.from + chunk.count, source: 'retained' });
              const match = matches[layout.indexOf(chunk)];
              if (destination?.verifiedDigest && match && match.slot >= 0)
                options.verifiedSlot?.({ shotId: chunk.shotId, key: match.key, digest: destination.verifiedDigest,
                  frames: chunk.count, fromFrame: chunk.from, slot: match.slot }, current ? 'written' : 'stale-write');
            }
          }
        }).catch(error => { finishFailure = { stage: pendingStage, error }; });
        stream = undefined;
        running = undefined;
        currentIndex++;
      },
    });
    await drainPrevious();
    if (currentIndex !== layout.length) throw new Error('Independent MP4 segment count mismatch.');
    assertRoute();
    stage = '片段拼接';
    const timeline = [...layout].sort((a, b) => a.from - b.from);
    const joinGroups = encodedSegmentsReused && !options.idle && options.container !== 'webm'
      ? segmentJoinGroups(timeline.map(chunk => evidenceRows.get(chunk.from)?.bytes), batchSize,
        await outputSpace(path.join(directory, timeline[0]!.name))) : 1;
    await adapter.joinIndependentMp4Segments({ directory, outputPath, names: timeline.map(chunk => chunk.name),
      frameCounts: timeline.map(chunk => chunk.count), fps: profile.fps, ...(joinGroups > 1 && { joinGroups }) }, signal);
    stage = '成轨校验';
    const assembled = await adapter.inspectIndependentMp4(outputPath, { ...profile, reordered,
      frameCount: layout.reduce((n, chunk) => n + chunk.count, 0), keyFrames: timeline.map(chunk => chunk.from),
    }, signal);
    if (assembled !== signature) throw new Error('Joined track changed the verified decoder configuration.');
    assertRoute();
    // The warm scheduler may visit approved shots out of order. Report
    // actual committed ranges on the output clock and coalesce equal neighbors.
    const segmentRecoveryRanges: SegmentRecoveryRange[] = [];
    const segmentRedrawReasons: SegmentRedrawReasons = {};
    for (const range of recoveryRanges.sort((a, b) => a.fromFrame - b.fromFrame)) {
      if (range.outcome === 'encoded') {
        segmentRedrawReasons[range.reason] = (segmentRedrawReasons[range.reason] ?? 0) + range.endFrameExclusive - range.fromFrame;
      }
      const last = segmentRecoveryRanges.at(-1);
      const sameResult = last && (last.outcome === 'encoded'
        ? range.outcome === 'encoded' && last.reason === range.reason
        : range.outcome === 'reused' && last.source === range.source);
      if (sameResult && last && last.shotId === range.shotId && last.endFrameExclusive === range.fromFrame) {
        last.endFrameExclusive = range.endFrameExclusive;
      } else segmentRecoveryRanges.push(range);
    }
    const segmentEvidence: ExportSegmentEvidence = {
      ...(profile.videoBitrateKbps !== undefined && { targetVideoBitrateKbps: profile.videoBitrateKbps }),
      segmentByteLimit: segmentCacheBytes, profileKey: hash([profile, reordered, layout[0]?.outputSpecKey]),
      ...(layout[0]?.editorialDependencies && { editorialDependencies: layout[0].editorialDependencies }),
      segments: [...evidenceRows.values()].sort((a, b) => a.fromFrame - b.fromFrame),
    };
    if (options.previousEvidence) compareSegmentHistory(segmentEvidence, options.previousEvidence);
    return { renderResult, encodedSegmentsReused, encodedFramesReused, repeatedSegmentFrames,
      segmentRedrawReasons, segmentRecoveryRanges, segmentEvidence };
  } catch (error) {
    await fs.cleanupFinalOutputStaging(outputPath);
    throw new IndependentMp4Error(stage, error, options.container === 'webm' ? 'WebM' : 'MP4');
  } finally {
    stream?.destroy();
    await Promise.allSettled([running, finishing]);
  }
}
