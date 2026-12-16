import { createHash } from 'node:crypto';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { evaluateAnimationTrackAtTime } from '../../domain/evaluate-animation-core';
import { normalizeShotTimeMs } from '../../domain/evaluate-shot-at-time';
import type { Shot } from '../../domain/models';
import type { ProjectFrameScheduleEntry } from '../../shared/export-types';
import type { ExportOutputFps } from '../../shared/export-output-profile';
import type { FrameFileSystem } from './FileSystemService';
import type { FFmpegAdapter } from './FFmpegAdapter';
import type { FrozenExportInput } from './ExportPreparationService';
import { EncodedExportCheckpoint } from './export-encoded-checkpoint';
import { isFrozenStill } from './export-still-shot';
import { frozenVisualInputs } from './export-visual-inputs';

type Adapter = Pick<FFmpegAdapter, 'encodeIndependentMp4Segment' | 'inspectIndependentMp4' | 'joinIndependentMp4Segments'>;
type Layout = { from: number; count: number; cacheKey: string; legacyKey?: string; name: string };
type Profile = { width: number; height: number; fps: ExportOutputFps; quality?: 'standard' | 'high' | 'compact'; raw?: boolean };
type FailureStage = '分段渲染与编码' | '片段校验' | '片段拼接' | '成轨校验';
export class IndependentMp4Error extends Error {
  constructor(readonly stage: FailureStage, cause: unknown) {
    super('独立 MP4：' + stage + '失败。', { cause });
  }
}

const maximumSegments = 48;
const segmentCacheBytes = 2 * 1024 * 1024;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** A root key can affect both adjacent intervals. Compare the actual values
 * on the formal shot clock. Keep all authored keys for cameras and bindings
 * that may sample motion outside this interval. */
function shotSegmentInputs(shot: Shot) {
  const canSample = (!shot.camera || shot.camera.mode === 'static' || shot.camera.mode === 'manual') &&
    !shot.retainedBeyondDuration && !shot.layers.some(layer =>
      layer.endEffectorLocks?.length || layer.parentKeys?.length || layer.parentAttachment);
  const samples: Array<Parameters<typeof evaluateAnimationTrackAtTime>[0]> = [];
  const layers = shot.layers.map(layer => {
    const motion = layer.shotMotion;
    if (!canSample || !motion || motion.graphicBasis || motion.adaptiveBasis || motion.nodeBases) return layer;
    const tracks = motion.tracks.map(track => {
      if (track.target.kind !== 'layer' || !track.property.startsWith('transform.')) return track;
      samples.push(track);
      return { ...track, keys: [] };
    });
    return { ...layer, shotMotion: { ...motion, tracks } };
  });
  const fixed = hash({ ...shot, layers });
  return (times: number[]) => hash([fixed, times, samples.map(track =>
    times.map(t => evaluateAnimationTrackAtTime(track, normalizeShotTimeMs(t, shot.durationMs))))]);
}

function planShotSegments(input: FrozenExportInput, frames: Iterable<ProjectFrameScheduleEntry>,
  frameCount: number, route: string, encoder: string, raw: boolean): Layout[] | undefined {
  const { project, renderSettings } = input.candidate;
  const visual = frozenVisualInputs(input, project.shots);
  if (visual.reason) return undefined;
  const common = hash(['shot-segments-v2', visual.common, route, encoder, renderSettings, raw]);
  const sources = new Map(visual.visualShots.map(shot => [shot.id, shot]));
  const layout: Layout[] = [];
  let index = 0;
  let current: Shot | undefined;
  let keyFor: ReturnType<typeof shotSegmentInputs> | undefined;
  let times: number[] = [];
  function flush() {
    if (!times.length || !keyFor) return;
    layout.push({ from: index - times.length, count: times.length, cacheKey: hash([common, keyFor(times)]),
      name: 'segment-' + String(layout.length).padStart(3, '0') + '.mp4' });
    times = [];
  }
  for (const frame of frames) {
    const shot = sources.get(frame.shotId);
    if (!shot || index !== frame.frameIndex) return undefined;
    if (shot !== current) {
      flush();
      current = shot;
      keyFor = shotSegmentInputs(shot);
    }
    if (layout.length >= maximumSegments) return undefined;
    times.push(frame.shotLocalTimeMs);
    index++;
    if (times.length === renderSettings.fps * 2) flush();
  }
  flush();
  return index === frameCount && layout.length > 1 ? layout : undefined;
}

export function planIndependentMp4Segments(input: FrozenExportInput, frames: Iterable<ProjectFrameScheduleEntry>,
  frameCount: number, route: string, encoder: string, shotPayload?: 'rgba' | 'png'): Layout[] | undefined {
  const { candidate } = input;
  const { project, renderSettings: settings } = candidate;
  const size = settings.fps * 2;
  if (!candidate.projectRoot || project.id !== candidate.projectId || candidate.dirtyAtCapture !== false ||
      !('format' in settings) || settings.format !== 'mp4' || ('videoBitrateKbps' in settings && settings.videoBitrateKbps !== undefined) ||
      candidate.cameraMode !== 'static' || settings.width % 2 || settings.height % 2 ||
      frameCount > size * maximumSegments) return undefined;
  if (shotPayload) return planShotSegments(input, frames, frameCount, route, encoder, shotPayload === 'rgba');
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
  const preciseIdentity = hash(['closed-h264-cfr-v2', route, encoder, candidate.projectRoot, project.id,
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
  const entry = await lstat(directory).catch(() => undefined);
  return Boolean(entry?.isDirectory() && !entry.isSymbolicLink());
}

export async function runIndependentMp4<T>(options: {
  layout: Layout[]; directory: string; cacheRoot: string; outputPath: string; profile: Profile;
  adapter: Adapter; fs: FrameFileSystem; signal: AbortSignal; verifyRoute: () => boolean;
  render: (io: {
    skip: (index: number) => Promise<boolean>;
    write: (index: number, bytes: Uint8Array) => Promise<void>;
  }) => Promise<T>;
}) {
  const { layout, directory, cacheRoot, outputPath, profile, adapter, fs, signal, verifyRoute, render } = options;
  // x264 emits a different decoding delay for a 1–2 frame tail. Pick one
  // clock for the entire track, including every retained segment.
  const reordered = Boolean(profile.raw && layout.every(chunk => chunk.count >= 3));
  const privateCache = await ownedFolder(cacheRoot) && await ownedFolder(path.join(cacheRoot, 'segments'))
    ? path.join(cacheRoot, 'segments') : undefined;
  let stage: FailureStage = '分段渲染与编码';
  let currentIndex = 0;
  let stream: PassThrough | undefined;
  let running: Promise<void> | undefined;
  let encodeError: unknown;
  let restored = false;
  let cache: EncodedExportCheckpoint | undefined;
  let signature: string | undefined;
  let encodedSegmentsReused = 0;
  let encodedFramesReused = 0;

  const assertRoute = () => { signal.throwIfAborted(); if (!verifyRoute()) throw new Error('Raster route changed before segment commit.'); };
  async function validate(segmentPath: string, chunk: Layout) {
    return adapter.inspectIndependentMp4(segmentPath, { ...profile, reordered, frameCount: chunk.count, keyFrames: [0] }, signal);
  }
  try {
    const renderResult = await render({
      skip: async index => {
        assertRoute();
        const chunk = layout[currentIndex]!;
        if (index === chunk.from) {
          restored = false;
          const slot = privateCache && path.join(privateCache, String(currentIndex));
          const usableSlot = slot && await ownedFolder(slot) ? slot : undefined;
          const key = reordered ? hash(['closed-b3', chunk.cacheKey]) : chunk.cacheKey;
          cache = usableSlot ? new EncodedExportCheckpoint(usableSlot, key, segmentCacheBytes) : undefined;
          const file = path.join(directory, chunk.name);
          const currentHit = await cache?.restore(file, signal);
          const priorHit = !currentHit && usableSlot && chunk.legacyKey
            ? await new EncodedExportCheckpoint(usableSlot, chunk.legacyKey, segmentCacheBytes).restore(file, signal)
            : false;
          if (currentHit || priorHit) {
            try {
              const found = await validate(file, chunk);
              restored = !signature || signature === found;
              if (restored) {
                signature ??= found;
                assertRoute();
                if (priorHit) await cache?.retain(file, signal);
                encodedSegmentsReused++;
                encodedFramesReused += chunk.count;
              }
            } catch { /* Rebuild the invalid or incompatible segment. */ }
            if (!restored) await unlink(file);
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
          const input = new PassThrough({ highWaterMark: 64 * 1024 });
          input.on('error', () => {});
          stream = input;
          encodeError = undefined;
          running = adapter.encodeIndependentMp4Segment({
            outputPath: file, fps: profile.fps, frameCount: chunk.count, quality: profile.quality, reordered,
            ...(profile.raw && { rawVideo: { width: profile.width, height: profile.height } }),
          }, input, signal).catch(error => { encodeError = error; input.destroy(error instanceof Error ? error : new Error(String(error))); });
        }
        await new Promise<void>((resolve, reject) => {
          stream!.write(bytes, error => error ? reject(encodeError ?? error) : resolve());
        });
        if (index + 1 !== chunk.from + chunk.count) return;
        stream.end();
        await running;
        stream = undefined;
        running = undefined;
        if (encodeError) throw encodeError;
        stage = '片段校验';
        const found = await validate(file, chunk);
        if (signature && signature !== found) throw new Error('Independent MP4 segments have different decoder configuration.');
        signature ??= found;
        assertRoute();
        await cache?.retain(file, signal);
        currentIndex++;
        stage = '分段渲染与编码';
      },
    });
    if (currentIndex !== layout.length) throw new Error('Independent MP4 segment count mismatch.');
    assertRoute();
    stage = '片段拼接';
    await adapter.joinIndependentMp4Segments({ directory, outputPath, names: layout.map(chunk => chunk.name),
      frameCounts: layout.map(chunk => chunk.count), fps: profile.fps }, signal);
    stage = '成轨校验';
    const assembled = await adapter.inspectIndependentMp4(outputPath, { ...profile, reordered,
      frameCount: layout.reduce((n, chunk) => n + chunk.count, 0), keyFrames: layout.map(chunk => chunk.from),
    }, signal);
    if (assembled !== signature) throw new Error('Joined track changed the verified decoder configuration.');
    assertRoute();
    return { renderResult, encodedSegmentsReused, encodedFramesReused };
  } catch (error) {
    await fs.cleanupFinalOutputStaging(outputPath);
    throw new IndependentMp4Error(stage, error);
  } finally {
    stream?.destroy();
    await running;
  }
}
