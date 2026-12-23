import { createHash } from 'node:crypto';
import { link, mkdir, unlink } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { writeEncoderFrame } from './export-encoder-write';
import { evaluateAnimationTrackAtTime } from '../../domain/evaluate-animation-core';
import { normalizeShotTimeMs } from '../../domain/evaluate-shot-at-time';
import { collectExportPreparationMedia } from '../../domain/export-preparation';
import { approvedShotIds } from '../../domain/services/ShotFinalService';
import type { Shot } from '../../domain/models';
import type { IdleShotHints } from '../../shared/export-idle';
import type { SegmentRecoveryRange, SegmentRedrawReasons } from '../../shared/export-production-check';
import type { ProjectFrameScheduleEntry } from '../../shared/export-types';
import type { ExportOutputFps } from '../../shared/export-output-profile';
import type { FrameFileSystem } from './FileSystemService';
import type { FFmpegAdapter } from './FFmpegAdapter';
import type { FrozenExportInput } from './ExportPreparationService';
import { EncodedExportCheckpoint } from './export-encoded-checkpoint';
import {
  existingCacheFolder, MAX_EXPORT_SEGMENTS as maximumSegments, readSegmentSlots, SEGMENT_CACHE_BYTES as segmentCacheBytes,
} from './export-cache-budget';
import { isFrozenStill } from './export-still-shot';
import { frameIndexForTimeMs, resolveExportFrameAuthoringTime } from '../../domain/timeline/frame-grid';
import { frozenVisualInputs, pictureSettings, shotVisualCommon, visualManifest } from './export-visual-inputs';
import { prepareRepeatFrame } from './export-repeat-frame';

type Adapter = Pick<FFmpegAdapter, 'encodeIndependentMp4Segment' | 'inspectIndependentMp4' | 'joinIndependentMp4Segments'>;
type Layout = { from: number; count: number; cacheKey: string; legacyKey?: string; name: string; shotId?: string; localStartMs?: number; priority?: boolean; cacheable?: false };
type Profile = { width: number; height: number; fps: ExportOutputFps; quality?: 'standard' | 'high' | 'compact'; videoBitrateKbps?: number; raw?: boolean; rgb24?: boolean };
type FailureStage = '分段渲染与编码' | '片段校验' | '片段拼接' | '成轨校验';
export class IndependentMp4Error extends Error {
  constructor(readonly stage: FailureStage, cause: unknown) {
    super('独立 MP4：' + stage + '失败。', { cause });
  }
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** A root key can affect both adjacent intervals. Compare the actual values
 * on the formal shot clock. Keep all authored keys for cameras and bindings
 * that may sample motion outside this interval. */
function shotSegmentInputs(shot: Shot) {
  const canSample = (!shot.camera || shot.camera.mode === 'static' || shot.camera.mode === 'manual') &&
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

export async function planShotSegments(candidate: FrozenExportInput['candidate'], visual: ReturnType<typeof visualManifest>,
  frames: Iterable<ProjectFrameScheduleEntry>, frameCount: number, route: string, encoder: string,
  raw: boolean, signal?: AbortSignal, onPose?: (shotId: string, time: number, key: string) => void, mixedMedia = false): Promise<Layout[] | undefined> {
  const { project } = candidate;
  const renderSettings = pictureSettings(candidate.renderSettings);
  if (visual.reason) return undefined;
  const segmentSize = renderSettings.fps * 2;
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
          if (key) onPose(shotId, group[i]!, 'local:pose:' + hash([currentCommon, shotId, key]));
        });
      }
      layout.push({ from: emitted, count: group.length, cacheKey, shotId: current.id, localStartMs: group[0]!,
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
      let scopedCommon: string | undefined;
      try { if (!mixedMedia || sources.has(shot.id)) scopedCommon = shotVisualCommon(candidate, visual, original); }
      catch { scopedCommon = undefined; }
      cacheable = !mixedMedia || Boolean(scopedCommon);
      currentCommon = hash(['shot-segments-v3', scopedCommon ?? visual.common, route, encoder, renderSettings, raw]);
      keyFor = shotSegmentInputs(shot);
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
    candidate.cameraMode === 'static' && !(settings.width % 2 || settings.height % 2) &&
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

export async function planIndependentMp4Segments(input: FrozenExportInput, frames: Iterable<ProjectFrameScheduleEntry>,
  frameCount: number, route: string, encoder: string, shotPayload?: 'rgba' | 'png',
  scopedShots = input.candidate.project.shots, signal?: AbortSignal, fontEnvironment?: string,
  onPose?: (shotId: string, time: number, key: string) => void): Promise<Layout[] | undefined> {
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
    const sourceTime = frame.sourceTimeMs ?? frame.timeMs;
    pending.push([shotKey.exact ?? shotKey.fallback, frame.shotLocalTimeMs, sourceTime]);
    legacy.push([shotKey.legacy, frame.shotLocalTimeMs, sourceTime]);
    index++;
    if (pending.length === size || index === frameCount) {
      const previous = hash([identity, legacy]);
      chunks.push({ from: index - pending.length, count: pending.length,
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

async function ownedFolder(directory: string): Promise<boolean> {
  await mkdir(directory, { recursive: false, mode: 0o700 }).catch(() => {});
  return existingCacheFolder(directory);
}

/** Background rendering can visit approved scenes first, with the original
 * frame numbers and source times. The muxer always receives timeline order. */
export function segmentSchedule(plan: Layout[], frames: () => Iterable<ProjectFrameScheduleEntry>, idle: boolean,
  hints?: IdleShotHints) {
  if (!idle || (!hints && !plan.some(chunk => chunk.priority))) return { layout: plan, frames };
  const first = new Map([...new Set(hints?.first)].map((id, index) => [id, index]));
  const later = new Set(hints?.later);
  const focus = hints?.focus;
  const near = focus && [...plan].reverse().find(chunk => chunk.shotId === focus.shotId &&
    (chunk.localStartMs ?? 0) <= focus.timeMs);
  const rank = (chunk: Layout) => {
    const id = chunk.shotId;
    if (id && first.has(id)) return first.get(id)!;
    if (id && later.has(id)) return first.size + 4;
    if (chunk === near) return first.size;
    if (chunk.priority) return first.size + 1;
    if (id && id === focus?.shotId) return first.size + 2;
    return first.size + 3;
  };
  const layout = [...plan].sort((a, b) => rank(a) - rank(b));
  if (layout.every((chunk, index) => chunk === plan[index])) return { layout: plan, frames };
  return {
    layout,
    frames: function* () {
      // Bounded by maximumSegments. Keep only frame descriptors, not pixels.
      const timeline = [...frames()];
      for (const chunk of layout) {
        for (let i = chunk.from; i < chunk.from + chunk.count; i++) yield timeline[i]!;
      }
    },
  };
}

/** Reserve all hits before choosing slots for misses. Moving a shot must
 * never overwrite a later shot's still usable segment. */
export async function matchSegmentSlots(cacheRoot: string, layout: Layout[], raw: boolean, slotLimit = 192) {
  const reordered = raw && layout.every(chunk => chunk.count >= 3);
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
    const key = reordered ? hash(['closed-b3', chunk.cacheKey]) : chunk.cacheKey;
    if (chunk.cacheable === false) return { key, hit: false, slot: -1, miss: 'unverified-mixed-media' as const };
    const repeatOf = chunk.shotId ? seen.get(key) : undefined;
    if (repeatOf !== undefined) return { key, hit: true, slot: -1, repeatOf };
    seen.set(key, index);
    const hasKey = (record: typeof records[number]) => record &&
      (record.key === key || record.key === chunk.legacyKey);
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
  const misses = matches.filter(match => !match.hit && match.miss !== 'unverified-mixed-media')
    .sort((a, b) => Number(priorityKeys.has(b.key)) - Number(priorityKeys.has(a.key)));
  for (const match of misses) match.slot = unused.shift() ?? -1;
  return { reordered, matches, priorityKeys };
}

export async function runIndependentMp4<T>(options: {
  idle?: boolean;
  verifiedSegments?: Map<string, string>;
  cacheOwner?: string; cachePlan?: { slotLimit: number; writes: number };
  drawingWorkers?: () => number;
  layout: Layout[]; directory: string; cacheRoot: string; outputPath: string; profile: Profile;
  adapter: Adapter; fs: Pick<FrameFileSystem, 'cleanupFinalOutputStaging'>; signal: AbortSignal; verifyRoute: () => boolean;
  render: (io: {
    skip: (index: number) => Promise<boolean>;
    needsFrame: (index: number) => boolean;
    write: (index: number, bytes: Uint8Array) => Promise<void>;
  }) => Promise<T>;
}) {
  const { layout, directory, cacheRoot, outputPath, profile, adapter, fs, signal, verifyRoute, render } = options;
  // x264 emits a different decoding delay for a 1–2 frame tail. Pick one
  // clock for the entire track, including every retained segment.
  const { reordered, matches, priorityKeys } = await matchSegmentSlots(cacheRoot, layout, Boolean(profile.raw), options.cachePlan?.slotLimit);
  let writes = options.cachePlan?.writes ?? maximumSegments;
  const privateCache = options.cachePlan?.slotLimit !== 0 && await ownedFolder(cacheRoot) && await ownedFolder(path.join(cacheRoot, 'segments'))
    ? path.join(cacheRoot, 'segments') : undefined;
  let stage: FailureStage = '分段渲染与编码';
  let currentIndex = 0;
  let stream: PassThrough | undefined;
  let running: Promise<void> | undefined;
  let drainingEncoder: Promise<void> | undefined;
  let finishing: Promise<void> | undefined;
  let finishFailure: { stage: FailureStage; error: unknown } | undefined;
  let restored = false;
  let cache: EncodedExportCheckpoint | undefined;
  let signature: string | undefined;
  let encodedSegmentsReused = 0;
  let encodedFramesReused = 0;
  let repeatedSegmentFrames = 0;
  const recoveryRanges: SegmentRecoveryRange[] = [];

  const assertRoute = () => { signal.throwIfAborted(); if (!verifyRoute()) throw new Error('Raster route changed before segment commit.'); };
  async function validate(segmentPath: string, chunk: Layout) {
    return adapter.inspectIndependentMp4(segmentPath, { ...profile, reordered, frameCount: chunk.count, keyFrames: [0] }, signal);
  }
  // The digest comes from the actual staged bytes. Never trust the slot index
  // or skip inspection of a newly assembled track.
  const proofs = options.verifiedSegments;
  function proofKey(digest: string | undefined, chunk: Layout) {
    return digest && JSON.stringify([digest, profile.width, profile.height, profile.fps, profile.raw,
      profile.quality, profile.videoBitrateKbps, reordered, chunk.count]);
  }
  function remember(key: string | undefined, decoder: string) {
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
  const batchSize = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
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
    const legacy = !current && chunk.legacyKey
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
            restored = Boolean(checked.found && (!signature || signature === checked.found));
            if (restored) {
              signature ??= checked.found;
              assertRoute();
              if (checked.legacy && writes > 0 && cache) { writes--; await cache.retain(file, signal); }
              encodedSegmentsReused++;
              encodedFramesReused += chunk.count;
            } else await unlink(file);
          }
          // Record only the outcome of the actual restore decision, not an
          // index hint. The legacy fixed-size plan can cross a shot boundary
          // and deliberately has no shot identity.
          const range = { ...(chunk.shotId && { shotId: chunk.shotId }), fromFrame: chunk.from,
            endFrameExclusive: chunk.from + chunk.count };
          if (restored) {
            recoveryRanges.push({ ...range, outcome: 'reused', source: repeatOf === undefined ? 'retained' : 'same-job' });
          } else {
            const reason = repeatOf !== undefined ? 'repeat-link-unavailable' :
              hit ? checked?.staged ? 'checkpoint-verification' : 'checkpoint-unavailable' :
              miss ?? 'no-indexed-match';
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
          // The next frame can already draw while the previous segment drains.
          // While drawing in parallel avoid stacking two x264 working sets.
          if (drainingEncoder && (options.drawingWorkers?.() ?? 1) > 1) {
            // The decoder check and cache write still run in parallel. Their
            // errors are observed in order by drainPrevious before joining.
            await drainingEncoder;
            assertRoute();
          }
          const input = new PassThrough({ highWaterMark: 64 * 1024 });
          input.on('error', () => {});
          stream = input;
          running = adapter.encodeIndependentMp4Segment({
            outputPath: file, fps: profile.fps, frameCount: chunk.count, quality: profile.quality, videoBitrateKbps: profile.videoBitrateKbps, reordered,
            ...(profile.raw && { rawVideo: { width: profile.width, height: profile.height, ...(profile.rgb24 && { rgb24: true }) } }),
          }, input, signal);
          void running.catch(error => input.destroy(error instanceof Error ? error : new Error(String(error))));
        }
        await writeEncoderFrame(stream, bytes, signal);
        if (index + 1 !== chunk.from + chunk.count) return;
        if (finishing) await drainPrevious();
        const destination = cache;
        let pendingStage: FailureStage = '分段渲染与编码';
        stream.end();
        drainingEncoder = running!;
        finishing = drainingEncoder.then(async () => {
          pendingStage = '片段校验';
          const found = await validate(file, chunk);
          if (signature && signature !== found) throw new Error('Independent MP4 segments have different decoder configuration.');
          signature ??= found;
          assertRoute();
          if (writes > 0 && destination) {
            writes--;
            await destination.retain(file, signal);
            remember(proofKey(destination.verifiedDigest, chunk), found);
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
    await adapter.joinIndependentMp4Segments({ directory, outputPath, names: timeline.map(chunk => chunk.name),
      frameCounts: timeline.map(chunk => chunk.count), fps: profile.fps }, signal);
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
    return { renderResult, encodedSegmentsReused, encodedFramesReused, repeatedSegmentFrames,
      segmentRedrawReasons, segmentRecoveryRanges };
  } catch (error) {
    await fs.cleanupFinalOutputStaging(outputPath);
    throw new IndependentMp4Error(stage, error);
  } finally {
    stream?.destroy();
    await Promise.allSettled([running, finishing]);
  }
}
