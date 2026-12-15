import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import type { BigIntStats } from 'node:fs';
import { collectExportPreparationMedia } from '../../domain/export-preparation';
import type { Project, Shot } from '../../domain';
import type { ExportLoadFormalRequest } from '../../shared/export-types';
import { MainProjectAssetReader } from '../services/ExportPreparationService';
import { resolveProjectAssetPath } from '../services/project-asset-path';

const MAX_MEDIA_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_MEDIA_CACHE_ENTRIES = 64;

interface CachedMediaEntry {
  readonly key: string;
  readonly assetId: string;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/svg+xml';
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly statSignature: string;
}

function statSignature(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export class ObservationMediaCache {
  private readonly entries = new Map<string, CachedMediaEntry>();
  private totalBytes = 0;
  private readonly reader = new MainProjectAssetReader();

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  private evictFor(incomingBytes: number): void {
    while (
      this.entries.size >= MAX_MEDIA_CACHE_ENTRIES ||
      (this.totalBytes + incomingBytes > MAX_MEDIA_CACHE_BYTES && this.entries.size > 0)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes.byteLength;
    }
  }

  async loadShotImages(
    projectRoot: string,
    projects: readonly Project[],
    shotId: string,
  ): Promise<{
    supported: boolean;
    media: ExportLoadFormalRequest['media'];
    hits: number;
    misses: number;
  }> {
    const assetById = new Map<string, { project: Project; asset: Project['assets'][number] }>();
    for (const project of projects) {
      const shot = project.shots.find(item => item.id === shotId);
      if (!shot) continue;
      const collected = collectExportPreparationMedia({ ...project, shots: [shot] });
      for (const { asset } of collected) {
        if (asset.kind === 'video') {
          return { supported: false, media: [], hits: 0, misses: 0 };
        }
        if (asset.kind === 'image' && !assetById.has(asset.id)) {
          assetById.set(asset.id, { project, asset });
        }
      }
    }

    const media: ExportLoadFormalRequest['media'] = [];
    let hits = 0;
    let misses = 0;

    for (const [assetId, { project, asset }] of assetById) {
      const sourcePath = await resolveProjectAssetPath(projectRoot, asset.relativePath, { preservePermissionErrors: true });
      if (!sourcePath) return { supported: false, media: [], hits, misses };
      const stat = await lstat(sourcePath, { bigint: true });
      if (!stat.isFile() || stat.size <= 0n) return { supported: false, media: [], hits, misses };
      const sig = statSignature(stat);
      const key = JSON.stringify([projectRoot, assetId, asset.relativePath, asset.sha256 ?? null]);
      const cached = this.entries.get(key);
      if (cached && cached.statSignature === sig) {
        this.entries.delete(key);
        this.entries.set(key, cached);
        hits += 1;
        media.push({ assetId, mimeType: cached.mimeType, bytes: cached.bytes });
        continue;
      }
      if (cached) {
        this.entries.delete(key);
        this.totalBytes -= cached.bytes.byteLength;
      }
      const loaded = await this.reader.read(projectRoot, project, asset);
      const mimeType = loaded.mimeType;
      if (mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/svg+xml') {
        return { supported: false, media: [], hits, misses };
      }
      const copied = new Uint8Array(new ArrayBuffer(loaded.bytes.byteLength));
      copied.set(loaded.bytes);
      const afterStat = await lstat(sourcePath, { bigint: true });
      const afterSig = statSignature(afterStat);
      if (afterSig !== sig) return { supported: false, media: [], hits, misses };
      misses += 1;
      if (copied.byteLength <= MAX_MEDIA_CACHE_BYTES) {
        this.evictFor(copied.byteLength);
        this.entries.set(key, { key, assetId, mimeType, bytes: copied, statSignature: afterSig });
        this.totalBytes += copied.byteLength;
      }
      media.push({ assetId, mimeType, bytes: copied });
    }

    return { supported: true, media, hits, misses };
  }
}

/**
 * Compute a deterministic digest of shared Project definitions (characters,
 * sharedScenes, subtitleStyles, animations, assets) referenced by one Shot so
 * observation comparison keys invalidate when shared definitions change.
 */
export function shotSharedDependencyDigest(project: Project, shot: Shot): string {
  const charIds = new Set<string>();
  const animIds = new Set<string>();
  for (const layer of shot.layers) {
    if (layer.source.kind === 'character') charIds.add(layer.source.characterId);
    if (layer.source.kind === 'animation') animIds.add(layer.source.animationId);
  }
  const sharedScene = shot.sharedSceneLink
    ? project.sharedScenes?.find(item => item.id === shot.sharedSceneLink?.sharedSceneId) ?? null
    : null;
  const characters = project.characters.filter(item => charIds.has(item.id));
  const animations = project.animations.filter(item => animIds.has(item.id));
  const collected = collectExportPreparationMedia({ ...project, shots: [shot] });
  const assets = collected.map(({ asset: { id, relativePath, sha256, mimeType } }) => ({
    id, relativePath, sha256, mimeType,
  }));
  return createHash('sha256')
    .update(JSON.stringify({
      sharedScene,
      characters,
      animations,
      subtitleStyles: project.subtitleStyles ?? [],
      assets,
    }))
    .digest('hex')
    .slice(0, 16);
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface ContactSheetCandidateInput {
  readonly id: string;
  readonly version: number;
  readonly label: string;
  readonly parentIds: readonly string[];
  readonly changed: number;
  readonly durationMs?: number;
  readonly diffFromFirst?: {
    readonly changedLayerIds: readonly string[];
    readonly cameraChanged: boolean;
    readonly pixelDifferingFrames: number;
    readonly pixelComparedFrames?: number;
  };
  readonly frames: readonly {
    readonly path: string | null;
    readonly shotTimeMs: number;
    readonly frameIndex: number | null;
    readonly beatLabel?: string;
    readonly width: number;
    readonly height: number;
    readonly anomalies: readonly { readonly code: string; readonly message: string }[];
  }[];
}

export async function writeRehearsalContactSheet(
  directory: string,
  meta: {
    readonly jobId: string;
    readonly setId: string;
    readonly goal: string;
    readonly projectId: string;
    readonly revision: number;
    readonly shotId: string;
    readonly mode: 'same-time' | 'independent-beats';
  },
  candidates: readonly ContactSheetCandidateInput[],
  owned: (file: string, identity: BigIntStats) => void,
): Promise<{ contactSheetPath: string; manifestPath: string }> {
  async function writeOwned(file: string, content: string) {
    const handle = await open(file, 'wx');
    try { await handle.writeFile(content); }
    finally {
      try { owned(file, await handle.stat({ bigint: true })); }
      finally { await handle.close(); }
    }
  }
  const manifestPath = path.join(directory, 'manifest.json');
  const contactSheetPath = path.join(directory, 'contact-sheet.html');
  const manifest = {
    ...meta,
    candidates: candidates.map(candidate => ({
      ...candidate,
      frames: candidate.frames.map(frame => ({
        ...frame,
        relativeFile: frame.path ? path.relative(directory, frame.path).replaceAll('\\', '/') : null,
      })),
    })),
  };
  await writeOwned(manifestPath, JSON.stringify(manifest, null, 2));

  const sections = candidates.map((candidate, idx) => {
    const diffBadge = candidate.diffFromFirst
      ? `<span class="meta">diff vs #1: ${candidate.diffFromFirst.pixelDifferingFrames} of ${candidate.diffFromFirst.pixelComparedFrames ?? candidate.frames.length} paired frame(s), layers=[${escapeHtml(candidate.diffFromFirst.changedLayerIds.join(', '))}]${candidate.diffFromFirst.cameraChanged ? ', camera' : ''}</span>`
      : '<span class="meta">reference candidate #1</span>';
    const cells = candidate.frames.map(frame => {
      const rel = frame.path ? path.relative(directory, frame.path).replaceAll('\\', '/') : '';
      const beat = frame.beatLabel ? ` · ${escapeHtml(frame.beatLabel)}` : '';
      const anomalyText = frame.anomalies.length
        ? `<div class="anomalies">${frame.anomalies.map(a => escapeHtml(`${a.code}: ${a.message}`)).join('<br>')}</div>`
        : '';
      return `<figure>${rel ? `<img src="${escapeHtml(rel)}" alt="${escapeHtml(candidate.label)} ${frame.shotTimeMs}ms">` : '<div class="missing">missing</div>'}<figcaption>${frame.shotTimeMs} ms${beat}</figcaption>${anomalyText}</figure>`;
    }).join('');
    return `<section><h2>#${idx + 1} ${escapeHtml(candidate.label)} <small>(${escapeHtml(candidate.id.slice(0, 8))} v${candidate.version}, ${candidate.changed} changes)</small></h2>${diffBadge}<div class="row">${cells}</div></section>`;
  }).join('');

  const html = `<!doctype html><meta charset="utf-8"><title>Rehearsal Comparison · ${escapeHtml(meta.goal)}</title>` +
    `<style>body{font:14px system-ui;background:#14161b;color:#eef;padding:18px;margin:0}h1{margin:0 0 8px}section{margin:18px 0;padding:12px;background:#1e222b;border-radius:8px}h2{margin:0 0 6px;font-size:16px}.meta{display:inline-block;margin-bottom:10px;color:#9fb4d9;font-size:12px}.row{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;width:280px}img{width:100%;display:block;border-radius:4px;background:#000}figcaption{margin-top:4px;font-size:12px;color:#cfd6e6}.anomalies{margin-top:4px;font-size:11px;color:#f5b971}.missing{height:158px;display:flex;align-items:center;justify-content:center;background:#2b2f3a;color:#f77}</style>` +
    `<h1>${escapeHtml(meta.goal)}</h1><p>Set ${escapeHtml(meta.setId)} · Shot ${escapeHtml(meta.shotId)} · rev ${meta.revision} · mode: ${escapeHtml(meta.mode)}</p>${sections}`;

  await writeOwned(contactSheetPath, html);
  return { contactSheetPath, manifestPath };
}
