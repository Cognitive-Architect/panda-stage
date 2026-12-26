import { castingGridAlternatives } from '../../shared/rehearsal-casting-grid';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Project } from '../../domain/models/project';
import { projectShotAssetClosure } from '../../domain/services/ProjectResourceImportPlanner';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import type { RehearsalBatchGridSchema } from '../../shared/desktop-automation-rehearsal-api';
import type { z } from 'zod';
import { inspectGenesisAssetVersion } from '../services/genesis-asset-health';
import { resolveProjectAssetPath } from '../services/project-asset-path';
import { selectedSourceVersion } from '../services/selected-source-version';

type Grid = z.infer<typeof RehearsalBatchGridSchema>;
type MediaRow = { assetId: string; sha256?: string; health: 'ready' | 'missing' | 'damaged' | 'unavailable' };
export type GridMediaPin = { rows: MediaRow[]; unresolved: number; truncated?: true };

export const gridCatalogDigest = (project: Project) => createHash('sha256').update(stableReceiptJson(project)).digest('hex');

/** Pin the real bytes at registration using the same trusted project asset
 * reader as Genesis, including newly pinned legacy assets. Whole selected
 * shot dependencies and every declared artwork choice belong to this plan. */
export async function pinGridMedia(root: string, project: Project, shotIds: readonly string[], grid?: Grid, additionalAssetIds: readonly string[] = []): Promise<GridMediaPin> {
  const ids = new Set<string>(additionalAssetIds);
  let unresolved = 0;
  for (const shotId of shotIds) {
    const closure = projectShotAssetClosure(project, shotId);
    if (!closure) { unresolved++; continue; }
    unresolved += closure.issueCount;
    for (const id of closure.assetIds) ids.add(id);
  }
  for (const axis of grid?.axes ?? []) if (axis.kind === 'artwork-source') {
    ids.add(axis.originalAssetId);
    for (const id of axis.values) ids.add(id);
  }
  if (grid) for (const choice of castingGridAlternatives(project, grid))
    for (const id of choice.ids) ids.add(id);
  return pinProjectMedia(root, project, ids, unresolved);
}

/** Shared exact managed-byte check for explicitly scoped rehearsal media. */
export async function pinProjectMedia(root: string, project: Project, ids: ReadonlySet<string>, unresolved = 0): Promise<GridMediaPin> {
  // A very large/unknown closure may still be rehearsed, but does not get
  // an exact reconstruction claim. Do not silently certify a partial hash.
  if (ids.size > 256) return { rows: [], unresolved, truncated: true };
  const assets = new Map(project.assets.map(asset => [asset.id, asset]));
  const rows: MediaRow[] = [];
  const signal = AbortSignal.timeout(12_000);
  for (const assetId of [...ids].sort()) {
    const asset = assets.get(assetId);
    const checked = signal.aborted ? { health: 'unavailable' as const } : asset
      ? await inspectGenesisAssetVersion(root, asset, true, signal) : { health: 'missing' as const };
    rows.push(checked.health === 'ready' && checked.sha256
      ? { assetId, health: 'ready', sha256: checked.sha256 }
      : { assetId, health: checked.health === 'ready' ? 'unavailable' : checked.health });
  }
  return { rows, unresolved };
}

/** A final byte pin with a bounded, synchronous file-version guard. Capture
 * identities before hashing so an earlier file cannot silently change while
 * the remaining protected files are hashed. Do not serialize private paths or
 * defer another renderer round trip after the final check. */
export async function pinProjectMediaForCommit(root: string, project: Project, ids: ReadonlySet<string>) {
  if (!ids.size) return { pin: { rows: [], unresolved: 0 }, stillCurrent: () => true };
  if (ids.size > 256) return undefined;
  try {
    const assetsPath = path.resolve(root, 'assets');
    const assetsRoot = await realpath(assetsPath);
    const assets = new Map(project.assets.map(asset => [asset.id, asset]));
    const versions: { requested: string; source: string; version: string }[] = [];
    for (const assetId of ids) {
      const asset = assets.get(assetId);
      const source = asset && await resolveProjectAssetPath(root, asset.relativePath);
      if (!asset || !source) return undefined;
      const details = await lstat(source, { bigint: true });
      if (!details.isFile()) return undefined;
      versions.push({ requested: path.resolve(root, asset.relativePath), source,
        version: selectedSourceVersion(details) });
    }
    const pin = await pinProjectMedia(root, project, ids);
    const stillCurrent = () => {
      try {
        // Match fs/promises.realpath's native resolver. The JS sync path
        // walk can preserve differently cased input segments on Windows.
        return realpathSync.native(assetsPath) === assetsRoot && versions.every(({ requested, source, version }) => {
          if (realpathSync.native(requested) !== source) return false;
          const current = lstatSync(source, { bigint: true });
          return current.isFile() && selectedSourceVersion(current) === version;
        });
      } catch {
        return false;
      }
    };
    return { pin, stillCurrent };
  } catch {
    return undefined;
  }
}

export function gridMediaReady(pin: GridMediaPin) {
  return !pin.unresolved && !pin.truncated && pin.rows.every(row => row.health === 'ready' && row.sha256);
}

export function gridMediaConflict(before: GridMediaPin, after: GridMediaPin) {
  const current = new Map(after.rows.map(row => [row.assetId, row]));
  const changed = before.rows.filter(row => {
    const next = current.get(row.assetId);
    return row.health !== 'ready' || !row.sha256 || next?.health !== 'ready' || row.sha256 !== next.sha256;
  });
  const known = new Set(before.rows.map(row => row.assetId));
  for (const row of after.rows) if (!known.has(row.assetId)) changed.push(row);
  if (changed.length) return '素材版本无法匹配：' + changed.map(row => row.assetId).join('、');
  if (!gridMediaReady(before) || !gridMediaReady(after)) return '部分素材依赖未能核对或超出核对范围，原编号只作历史。';
  return undefined;
}

/** The only safely separable byte changes without rebuilding the frozen
 * baseline are artwork alternatives absent from all original dependencies. */
export function isolatedGridMediaChanges(project: Project, shotIds: readonly string[], grid: Grid,
  before: GridMediaPin, after: GridMediaPin): string[] | undefined {
  if (!gridMediaReady(before) || after.unresolved || after.truncated || before.rows.length !== after.rows.length) return;
  const originals = new Set<string>();
  for (const shotId of shotIds) {
    const closure = projectShotAssetClosure(project, shotId);
    if (!closure || closure.issueCount) return;
    for (const id of closure.assetIds) originals.add(id);
  }
  const alternatives = new Set<string>();
  for (const axis of grid.axes) if (axis.kind === 'artwork-source') {
    originals.add(axis.originalAssetId);
    for (const id of axis.values) alternatives.add(id);
  }
  for (const choice of castingGridAlternatives(project, grid))
    for (const id of choice.ids) alternatives.add(id);
  const changed: string[] = [];
  for (const row of before.rows) {
    const next = after.rows.find(item => item.assetId === row.assetId);
    if (!next) return;
    if (next.health === 'ready' && next.sha256 === row.sha256) continue;
    if (originals.has(row.assetId) || !alternatives.has(row.assetId)) return;
    changed.push(row.assetId);
  }
  return changed.sort();
}
