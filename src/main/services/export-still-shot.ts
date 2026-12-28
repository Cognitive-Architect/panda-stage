import { createHash } from 'node:crypto';
import { evaluatePreparedShotAtTime, prepareShotCached } from '../../domain';
import type { Project } from '../../domain/models';
import { MAX_RAW_EXPORT_FRAME_BYTES } from '../../shared/export-types';
import type { ExportVisualIntermediate } from './export-visual-intermediate';
import type { EncoderFrame } from './export-encoder-write';
import { prepareRepeatFrame } from './export-repeat-frame';
import type { RasterDecision } from '../../shared/export-production-check';
import type { FrozenExportInput, FrozenExportMedia } from './ExportPreparationService';

export function isFrozenStill(media: FrozenExportMedia | undefined): boolean {
  return media?.kind === 'image' && isStillImageBytes(media.mimeType, media.bytes);
}

export function isStillImageBytes(mimeType: string, bytes: Uint8Array): boolean {
  if (mimeType === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mimeType !== 'image/png' || bytes.length < 33 ||
      ![137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value)) return false;
  // APNG's acTL precedes IDAT. Inspect bounded chunk headers, never the pixels.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  for (let i = 0; i < 64 && offset <= bytes.length - 12; i++) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    if (length > bytes.length - offset - 12) return false;
    if (type === 0x6163544c) return false; // acTL
    if (type === 0x49444154) return true; // IDAT
    offset += 12 + length;
  }
  return false;
}

const MAX_DISCRETE_EVENTS = 64;
const MAX_ENTRIES = 24;
const rangePose = (key: string) => key.startsWith('local:range:');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

type RasterProof = {
  owner: string; renderer: string | undefined; source: string; framing: string;
  dimensions: string; precision: string; color: string; pose: string;
};

function compareRasterProof(previous: RasterProof, next: RasterProof): RasterDecision {
  if (previous.renderer !== next.renderer) return 'renderer-changed';
  if (previous.source !== next.source) return 'source';
  if (previous.dimensions !== next.dimensions) return 'dimensions';
  if (previous.precision !== next.precision) return 'precision';
  if (previous.color !== next.color) return 'color-or-alpha';
  if (previous.framing !== next.framing) return 'framing';
  if (previous.pose !== next.pose) return 'clock-pose';
  return 'cache-miss';
}

/** Derived rasters only. The cache never owns source files or output paths. */
export class ExportVisualCache {
  // A one-use drawing counts towards eviction but never pins its pixels.
  private readonly rasters = new Map<string, Uint8Array | { byteLength: number }>();
  private readonly proofs = new Map<string, RasterProof>();
  private bytes = 0;
  private edition?: Uint8Array;

  constructor(private readonly budget = MAX_RAW_EXPORT_FRAME_BYTES, readonly owner?: string) {}

  // Hand the existing pending cache to the next range, retaining only
  // planned poses shared by both cuts. Never carry over unqualified local keys.
  selectRange(keys: ReadonlySet<string>, limit: number) {
    if (limit !== this.budget) { this.clear(); return false; }
    for (const [key, bytes] of this.rasters) if (!keys.has(key)) {
      this.rasters.delete(key);
      this.proofs.delete(key);
      this.bytes -= bytes.byteLength;
    }
    return this.rasters.size > 0;
  }

  clear() {
    this.rasters.clear();
    this.proofs.clear();
    this.edition = undefined;
    this.bytes = 0;
  }

  has(key: string) { return this.rasters.has(key); }

  get(key: string): Uint8Array | undefined {
    const hit = this.rasters.get(key);
    if (hit instanceof Uint8Array) {
      this.rasters.delete(key);
      this.rasters.set(key, hit);
      return hit;
    }
  }

  /** A displaced MP4 may borrow unused space, never evict a raster. */
  rememberEdition(bytes?: Uint8Array): boolean {
    this.edition = bytes && this.bytes + bytes.byteLength <= this.budget &&
      bytes.byteLength <= MAX_RAW_EXPORT_FRAME_BYTES && this.rasters.size < MAX_ENTRIES ? bytes : undefined;
    return !!this.edition;
  }

  get previousEdition() { return this.edition; }

  retain(key: string, bytes: EncoderFrame, proof?: RasterProof): void {
    if (bytes.byteLength > MAX_RAW_EXPORT_FRAME_BYTES || bytes.byteLength > this.budget) return;
    const previous = this.rasters.get(key);
    if (previous) this.bytes -= previous.byteLength;
    this.rasters.delete(key);
    this.proofs.delete(key);
    while (this.bytes + bytes.byteLength > this.budget || this.rasters.size >= MAX_ENTRIES) {
      // Speculative overlap can fill free slots but never evict another frame.
      if (rangePose(key)) return;
      const oldest = this.rasters.keys().next().value!;
      this.bytes -= this.rasters.get(oldest)!.byteLength;
      this.rasters.delete(oldest);
      this.proofs.delete(oldest);
    }
    this.rasters.set(key, key.startsWith('local:once:') ? { byteLength: bytes.byteLength } : bytes);
    if (proof) this.proofs.set(key, proof);
    this.bytes += bytes.byteLength;
    if (this.edition && (this.bytes + this.edition.byteLength > this.budget || this.rasters.size >= MAX_ENTRIES)) {
      this.edition = undefined;
    }
  }

  explainMiss(proof: RasterProof): RasterDecision {
    const prior = [...this.proofs.values()].reverse().find(row => row.owner === proof.owner);
    return prior ? compareRasterProof(prior, proof) : 'cache-miss';
  }

  publishTo(target: ExportVisualCache): void {
    for (const [key, bytes] of this.rasters) if (!key.startsWith('local:') && bytes instanceof Uint8Array) target.retain(key, bytes, this.proofs.get(key));
  }
}

export function prepareFrozenVisualReuse(
  input: FrozenExportInput,
  shots: Project['shots'],
  payload: 'rgba' | 'rgb24' | 'png',
  solidClear: boolean,
  published: ExportVisualCache,
  intermediate?: ExportVisualIntermediate,
  readRenderPath: () => string | undefined = () => undefined,
  plan?: { memoryBytes: number; writable: boolean },
) {
  const renderPath = readRenderPath();
  const { candidate, media } = input;
  const { project, renderSettings: settings } = candidate;
  let pending = new ExportVisualCache(plan?.memoryBytes);
  const durableKeys = new Map<string, string>();
  const proofs = new Map<string, RasterProof>();
  const scopes = new Map<string, readonly { startMs: number; key: string }[]>();
  const byId = new Map(media.map(item => [item.assetId, item] as const));
  const manifest = new Map(candidate.mediaManifest?.filter(item => item.kind === 'image').map(item => [item.assetId, item]));
  const assets = new Map((project.assets ?? []).map(item => [item.id, item]));
  const checked = new Map<string, boolean>();
  const ineligible = new Map<string, RasterDecision>();
  const shared = Boolean(candidate.mediaManifest && candidate.projectRoot &&
    project.id === candidate.projectId && Number.isSafeInteger(candidate.openInstanceId));
  if (candidate.cameraMode === 'static') for (const shot of shots) {
    if (shot.camera) { ineligible.set(shot.id, 'camera'); continue; }
    if (shot.sharedSceneLink || shot.retainedBeyondDuration || shot.layers?.some(layer => layer.visualEffects || layer.effectStack?.length || layer.pinWarp)) {
      ineligible.set(shot.id, 'effects-or-composition'); continue;
    }
    if (shot.dialogues?.length !== 0) { ineligible.set(shot.id, 'subtitles-or-motion'); continue; }
    if (!shot.layers?.length || !shot.timelineEvents || shot.timelineEvents.length > MAX_DISCRETE_EVENTS ||
        shot.timelineEvents.some(event => event.type !== 'visibility' && event.type !== 'flip')) continue;
    const sources = shot.layers.map(layer => {
      if (layer.source.kind !== 'asset' || layer.startTimeMs || layer.shotMotion || layer.pinWarp ||
          layer.parentAttachment || layer.parentKeys?.some(key => key.parentAttachment) ||
          layer.depthKeys?.length || layer.endEffectorLocks?.length ||
          layer.visualEffects || layer.effectStack?.length || layer.particleEmitter ||
          layer.proceduralMotion?.some(controller => controller.enabled)) return null;
      const { assetId } = layer.source;
      let still = checked.get(assetId);
      if (still === undefined) {
        still = isFrozenStill(byId.get(assetId));
        checked.set(assetId, still);
      }
      const asset = assets.get(assetId);
      if (!still || asset?.kind !== 'image') { ineligible.set(shot.id, 'media-unverified'); return null; }
      const item = manifest.get(assetId);
      return { asset, digest: item?.sha256, mimeType: item?.mimeType };
    });
    if (sources.some(source => source === null)) continue;
    // Static holds can still share the capture within this job. A temporary
    // drawing or missing evidence must not seed another delivery.
    if (shot.layers.some(layer => layer.visualPlaceholder)) ineligible.set(shot.id, 'placeholder');
    else if (!shared || !renderPath) ineligible.set(shot.id, 'scope-unverified');
    else if (!sources.every(source => /^[0-9a-f]{64}$/u.test(source?.digest ?? ''))) ineligible.set(shot.id, 'media-unverified');
    const canShare = !ineligible.has(shot.id);
    // Encoder quality/container, FPS and audio do not affect a proven held
    // bitmap. Composition, transparent pixels and representation do.
    const inputs = [
      payload, renderPath, project.schemaVersion,
      project.width, project.height, settings.width, settings.height,
      'fit' in settings ? [settings.fit, settings.transparent, settings.background,
        ...(settings.fit === 'crop' && settings.cropPosition !== undefined ? [settings.cropPosition] : [])] : null, solidClear,
      shot.id, shot.backgroundLayerId, shot.layers, sources,
    ];
    const identity = canShare ? digest([candidate.projectRoot, candidate.projectId, candidate.openInstanceId, inputs]) : 'local:' + shot.id;
    const durableIdentity = intermediate?.active && canShare && candidate.dirtyAtCapture === false
      ? digest([intermediate.rendererIdentity, inputs]) : undefined;
    const parentTimes = shot.layers.flatMap(layer => (layer.parentKeys ?? []).map(key => key.timeMs));
    const times = [...new Set([0, ...shot.timelineEvents.map(event => Math.ceil(event.startMs)), ...parentTimes.map(Math.ceil)])].sort((a, b) => a - b);
    if (times.length > MAX_DISCRETE_EVENTS + 1) continue;
    const proof = canShare ? {
      owner: digest([candidate.projectRoot, candidate.projectId, candidate.openInstanceId, shot.id]),
      renderer: renderPath, source: digest(sources), dimensions: digest([settings.width, settings.height]), precision: payload,
      framing: digest([project.width, project.height, 'fit' in settings ? [settings.fit, settings.cropPosition] : null,
        shot.backgroundLayerId, shot.layers]),
      color: digest(['background' in settings ? [settings.background, settings.transparent] : null, solidClear]),
    } : undefined;
    const prepared = prepareShotCached(project, shot);
    scopes.set(shot.id, times.map(startMs => {
      const state = digest(evaluatePreparedShotAtTime(prepared, startMs).layers.map(layer => [
        layer.visible, layer.flipX, layer.effectiveDepth, layer.effectiveCameraSpace, layer.parentSpace,
      ]));
      const key = identity + ':' + state;
      if (proof) proofs.set(key, { ...proof, pose: state });
      if (durableIdentity) durableKeys.set(key, digest([durableIdentity, state]));
      return { startMs, key };
    }));
  }
  const repeats = new Map<string, ReturnType<typeof prepareRepeatFrame>>();
  if ('format' in settings && settings.format === 'mp4' &&
      media.every(item => item.kind === 'audio' || isFrozenStill(item))) {
    const images = Object.fromEntries(media.filter(item => item.kind === 'image').map(item => [item.assetId, item.assetId]));
    for (const shot of shots) {
      if (scopes.has(shot.id) || !shot.layers?.length ||
          (!shot.dialogues?.length && (!shot.camera || shot.camera.mode === 'static') &&
            !shot.layers.some(layer => layer.source.kind === 'character' || layer.shotMotion))) continue;
      // Prepare only on a miss. A retained track or segment needs no evaluation.
      repeats.set(shot.id, time => {
        const keyFor = prepareRepeatFrame(candidate, shot, images);
        repeats.set(shot.id, keyFor);
        return keyFor?.(time);
      });
    }
  }
  // The encoder already evaluated these exact poses while planning the
  // segments. A single-use pose needs neither another evaluation nor a
  // retained raster, except when handing it to the next short range.
  const poses = new Map<string, string>();
  const seen = new Set<string>();
  const repeatsInPlan = new Set<string>();
  const step = Math.round(1000 / settings.fps);
  let usePlan = false;
  return {
    planPose(shotId: string, time: number, key: string) {
      if (scopes.has(shotId) || !repeats.has(shotId)) return;
      poses.set(shotId + ':' + time, key);
      if (seen.has(key)) repeatsInPlan.add(key);
      seen.add(key);
    },
    applyPlan(owner?: string, previous?: ExportVisualCache) {
      usePlan = poses.size > 0;
      seen.clear();
      if (!usePlan) return;
      if (!owner) {
        // Whole exports use the plan only to rule out single-use drawings.
        // For repeats, keep the writer's original asset and time comparison.
        for (const [sample, key] of poses) {
          if (repeatsInPlan.has(key)) poses.delete(sample);
          else poses.set(sample, 'local:once:' + sample);
        }
        repeatsInPlan.clear();
        return;
      }
      if (!plan?.writable || !plan.memoryBytes) return;
      const selected = new Set<string>();
      for (const [sample, key] of poses) {
        // Repeated poses keep their original within-job reuse. Only
        // unambiguous, exact shot times may transfer between two cuts.
        if (repeatsInPlan.has(key)) continue;
        const qualified = 'local:range:' + digest([payload, sample, key]);
        poses.set(sample, qualified);
        selected.add(qualified);
      }
      const reuse = previous?.owner === owner && previous.selectRange(selected, plan.memoryBytes);
      pending = reuse ? previous : new ExportVisualCache(plan.memoryBytes, owner);
    },
    rangeFrames: () => pending.owner ? pending : undefined,
    keyFor(shotId: string, timeMs: number): string | undefined {
      const ranges = scopes.get(shotId);
      if (!Number.isFinite(timeMs) || readRenderPath() !== renderPath) return undefined;
      if (!ranges) {
        if (usePlan) {
          const key = poses.get(shotId + ':' + timeMs);
          if (key && rangePose(key)) {
            // Spend scarce raster slots on samples that also line up one step
            // in either direction. A previous hit always wins at its exact time.
            return pending.has(key) || (poses.has(shotId + ':' + (timeMs - step)) &&
              poses.has(shotId + ':' + (timeMs + step))) ? key : undefined;
          }
          if (key) return key.startsWith('local:once:') || repeatsInPlan.has(key) ? key : undefined;
        }
        try { return repeats.get(shotId)?.(timeMs); }
        catch {
          // Let the normal renderer handle unsupported input or report errors.
          repeats.delete(shotId);
          return undefined;
        }
      }
      const t = Math.max(0, Math.round(timeMs));
      let lo = 0;
      let hi = ranges.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ranges[mid]!.startMs <= t) lo = mid + 1;
        else hi = mid;
      }
      return ranges[lo - 1]?.key;
    },
    redrawReason(shotId: string, key: string | undefined): RasterDecision {
      if (readRenderPath() !== renderPath) return 'renderer-changed';
      if (key?.startsWith('local:') && ineligible.has(shotId)) return ineligible.get(shotId)!;
      if (key) {
        const proof = proofs.get(key);
        return proof ? published.explainMiss(proof) : 'cache-miss';
      }
      if (candidate.cameraMode !== 'static') return 'camera';
      return ineligible.get(shotId) ?? 'pose-unverified';
    },
    read: (key: string) => pending.get(key) ?? (key.startsWith('local:') ? undefined : published.get(key)),
    readIntermediate: (key: string): Promise<Uint8Array | undefined> | undefined => {
      const durableKey = durableKeys.get(key);
      return durableKey ? intermediate?.get(durableKey) : undefined;
    },
    retain: (key: string, bytes: EncoderFrame) => {
      if (readRenderPath() === renderPath) pending.retain(key, bytes, proofs.get(key));
    },
    publish: async () => {
      pending.publishTo(published);
      if (!intermediate || !durableKeys.size || plan?.writable === false) return;
      const additions = new Map<string, Uint8Array>();
      for (const [key, durableKey] of durableKeys) {
        const bytes = pending.get(key);
        if (bytes) additions.set(durableKey, bytes);
      }
      await intermediate.publish(additions);
    },
  };
}
