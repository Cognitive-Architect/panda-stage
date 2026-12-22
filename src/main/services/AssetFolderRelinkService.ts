import { randomUUID } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { Asset } from '../../domain/models/asset';
import { ASSET_CANVAS_IMAGE_CHANGE_BATCH_LIMIT, type AssetCanvasImageSourceChanges } from '../../shared/asset-canvas-image-api';
import { declaredMimeTypeForAssetPath } from '../../shared/asset-import-api';
import type { AssetFolderRelinkApply, AssetFolderRelinkApplyResponse, AssetFolderRelinkResponse, AssetFolderRelinkScope } from '../../shared/genesis-completion-api';
import { AssetImportFileSystemService } from './AssetImportFileSystemService';
import type { AssetImportRevisionSnapshot } from './AssetImportService';
import { HashService } from './HashService';
import { inspectGenesisAsset } from './genesis-asset-health';
import type { ProjectService } from './ProjectService';
import { selectedSourceVersion, withSelectedSourceDigest } from './selected-source-version';

type PlannedRow = Extract<AssetFolderRelinkResponse, { ok: true }>['rows'][number];
type Candidate = { id: string; filename: string; label: string; version: string; hash: string };
const MAX_SCAN_ENTRIES = 4096;
const MAX_SCAN_BYTES = 2 * 1024 ** 3;
const sameAsset = (left?: Asset, right?: Asset) => left && right && left.id === right.id && left.kind === right.kind &&
  left.relativePath === right.relativePath && left.sha256 === right.sha256;
const inside = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
// Windows treats both separators, case, repeated separators and trailing dots/spaces
// as path aliases. Compare catalogue identities even on non-Windows test hosts.
const pathIdentity = (asset: Asset) => {
  const parts: string[] = [];
  for (const raw of asset.relativePath.replaceAll('\\', '/').split('/')) {
    const segment = raw.trimEnd();
    if (!segment || segment === '.') continue;
    if (segment === '..') { if (!parts.length) return undefined; parts.pop(); continue; }
    const normalized = segment.replace(/[. ]+$/u, '').toLowerCase();
    if (!normalized) return undefined;
    parts.push(normalized);
  }
  return parts.join('/');
};
const possibleShortName = (name: string) => /~[0-9]+(?:\.|$)/iu.test(name);
const aliasesAgree = (asset: Asset, catalogue: readonly Asset[]) => {
  const target = pathIdentity(asset);
  return Boolean(target) && catalogue.every(row => {
    if (row.id === asset.id || Boolean(asset.sha256 && row.sha256 === asset.sha256)) return true;
    const other = pathIdentity(row);
    // An unresolvable or DOS short name in the same directory could be an alias
    // of the new file. Do not silently populate a contradictory reference.
    return Boolean(other && other !== target && !(possibleShortName(path.posix.basename(other)) &&
      path.posix.dirname(other) === path.posix.dirname(target!)));
  });
};
const windowsDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
const flatAsset = (asset: Asset) => {
  const filename = asset.relativePath.slice('assets/'.length);
  return /^assets\/[^:/\\]+$/u.test(asset.relativePath) && !/[. ]$/u.test(filename) &&
    !/[<>"|?*]/u.test(filename) && [...filename].every(char => char.charCodeAt(0) >= 32) &&
    !windowsDevice.test(filename) && !possibleShortName(filename);
};
const isMissing = async (file: string) => {
  try { await lstat(file); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
};

async function safeAssetsRoot(root: string, allowMissing: boolean) {
  const directory = path.join(root, 'assets');
  if (allowMissing && await isMissing(directory)) return true;
  const details = await lstat(directory);
  return details.isDirectory() && await realpath(directory) === directory;
}

/** Repair a relocated project's missing physical files by exact saved identity.
 * No asset record, approved reference, undo history or old source is modified. */
export class AssetFolderRelinkService {
  private readonly hashes = new HashService();
  private readonly files = new AssetImportFileSystemService();
  private active?: { scope: AssetFolderRelinkScope; token: string; root: string; source: string; assets: Map<string, Asset>; rows: PlannedRow[]; candidates: Map<string, Candidate> };
  constructor(private readonly projects: ProjectService, private readonly snapshot: (root: string) => AssetImportRevisionSnapshot | null,
    private readonly onImagesRestored?: (changes: AssetCanvasImageSourceChanges) => void) {}

  private current(scope: AssetFolderRelinkScope) {
    const current = this.snapshot(scope.projectRoot);
    return current?.project.id === scope.projectId && current.revision === scope.revision && current.openInstanceId === scope.openInstanceId
      ? current : undefined;
  }

  async plan(scope: AssetFolderRelinkScope, chosenDirectory: string): Promise<AssetFolderRelinkResponse> {
    this.active = undefined;
    const current = this.current(scope);
    if (!current) return { ok: false, message: '工程已变化，请重新检查。' };
    const root = await realpath(scope.projectRoot), source = await realpath(chosenDirectory);
    if (!await safeAssetsRoot(root, true)) return { ok: false, message: '工程素材目录不是本地原目录。' };
    const saved = await this.projects.withSavedSnapshot(scope.projectRoot, async doc => doc.project);
    if (saved.id !== scope.projectId) return { ok: false, message: '磁盘工程身份已变化。' };
    const candidates = new Map<string, Candidate>(), assets = new Map<string, Asset>();
    const rows: PlannedRow[] = [];
    for (const asset of saved.assets) {
      const live = current.project.assets.find(row => row.id === asset.id);
      if (!sameAsset(asset, live)) continue;
      if (!flatAsset(asset)) {
        // Older nested or unsafe paths retain the single-file restore route;
        // do not hide such a missing file or guess a destination.
        if (await inspectGenesisAsset(root, asset) === 'missing') rows.push({ assetId: asset.id, name: asset.name,
          status: 'unverified', candidates: [], sameNameConflicts: 0 });
        continue;
      }
      const target = path.join(root, asset.relativePath);
      if (!await isMissing(target)) continue;
      if (!aliasesAgree(asset, saved.assets) || !aliasesAgree(asset, current.project.assets)) {
        rows.push({ assetId: asset.id, name: asset.name, status: 'unverified', candidates: [], sameNameConflicts: 0 });
        continue;
      }
      assets.set(asset.id, asset);
      rows.push({ assetId: asset.id, name: asset.name, status: asset.sha256 ? 'missing' : 'unverified', candidates: [], sameNameConflicts: 0 });
    }
    const expected = new Set([...assets.values()].flatMap(asset => asset.sha256 ? [asset.sha256] : []));
    let scanLimited = false, incomplete = false, count = 0, bytes = 0;
    const names = new Map<string, number>();
    if (expected.size) {
      const pending = [source];
      while (pending.length && !scanLimited) {
        const directory = pending.pop()!;
        if (await realpath(directory).catch(() => '') !== directory) { incomplete = true; continue; }
        const handle = await opendir(directory).catch(() => undefined);
        if (!handle) { incomplete = true; continue; }
        for await (const file of handle) {
          if (++count > MAX_SCAN_ENTRIES) { scanLimited = true; break; }
          const filename = path.join(directory, file.name);
          if (!(file.isDirectory() || file.isFile()) || await realpath(filename).catch(() => '') !== filename || !inside(source, filename)) continue;
          if (file.isDirectory()) { pending.push(filename); continue; }
          if (!declaredMimeTypeForAssetPath(filename)) continue;
          const details = await lstat(filename, { bigint: true });
          if (!details.isFile()) continue;
          if (bytes + Number(details.size) > MAX_SCAN_BYTES) { scanLimited = true; break; }
          bytes += Number(details.size);
          const version = selectedSourceVersion(details);
          const fingerprint = await this.hashes.hashFile(filename, undefined, version).catch(() => undefined);
          if (!fingerprint) { incomplete = true; continue; }
          const key = file.name.toLowerCase(); names.set(key, (names.get(key) ?? 0) + 1);
          if (!expected.has(fingerprint.hex)) continue;
          const id = randomUUID();
          candidates.set(id, { id, filename, label: path.relative(source, filename), hash: fingerprint.hex, version: withSelectedSourceDigest(version, fingerprint.hex) });
        }
      }
    }
    for (const row of rows) {
      const asset = assets.get(row.assetId);
      if (!asset) continue;
      const name = path.basename(asset.relativePath).toLowerCase();
      // Every exact digest match is an interchangeable copy. Prefer the original
      // basename, then a stable relative-path order rather than directory traversal.
      const matching = [...candidates.values()].filter(candidate => candidate.hash === asset.sha256).sort((a, b) => {
        const sameName = (candidate: Candidate) => path.basename(candidate.filename).toLowerCase() === name;
        const byName = Number(sameName(b)) - Number(sameName(a));
        const left = a.label.replaceAll('\\', '/'), right = b.label.replaceAll('\\', '/');
        return byName || (left < right ? -1 : left > right ? 1 : 0);
      });
      row.sameNameConflicts = asset.sha256 ? Math.max(0, (names.get(name) ?? 0) - matching.filter(candidate => path.basename(candidate.filename).toLowerCase() === name).length) : 0;
      row.candidates = matching.map(({ id, label }) => ({ id, label }));
      if (asset.sha256) row.status = matching.length ? 'matched' : row.sameNameConflicts ? 'conflict' : 'missing';
    }
    if (!this.current(scope)) return { ok: false, message: '工程已变化，请重新检查。' };
    const token = randomUUID();
    this.active = { scope, token, root, source, assets, rows, candidates };
    return { ok: true, token, rows, scanLimited: scanLimited || incomplete };
  }

  async apply(request: AssetFolderRelinkApply): Promise<AssetFolderRelinkApplyResponse> {
    const plan = this.active;
    if (!plan || request.token !== plan.token || request.projectRoot !== plan.scope.projectRoot || request.projectId !== plan.scope.projectId ||
        request.revision !== plan.scope.revision || request.openInstanceId !== plan.scope.openInstanceId || !this.current(request)) {
      return { ok: false, message: '重连预览已失效，请重新检查。' };
    }
    if (new Set(request.choices.map(choice => choice.assetId)).size !== request.choices.length || request.choices.some(choice =>
      !plan.rows.find(row => row.assetId === choice.assetId)?.candidates.some(candidate => candidate.id === choice.candidateId))) {
      return { ok: false, message: '所选素材不在已检查的原文件中。' };
    }
    this.active = undefined;
    return this.projects.withSavedSnapshot(request.projectRoot, async doc => {
      if (doc.project.id !== request.projectId || !this.current(request)) return { ok: false, message: '工程已变化，请重新检查。' };
      const rows: Extract<AssetFolderRelinkApplyResponse, { ok: true }>['rows'] = [];
      const restored = new Map<string, AssetCanvasImageSourceChanges[number]>();
      for (const choice of request.choices) {
        const asset = plan.assets.get(choice.assetId)!, candidate = plan.candidates.get(choice.candidateId)!;
        try {
          const assertScope = async (allowMissing: boolean) => {
            const live = this.current(request);
            if (!live || !sameAsset(asset, live.project.assets.find(row => row.id === asset.id)) ||
                !sameAsset(asset, doc.project.assets.find(row => row.id === asset.id)) ||
                !aliasesAgree(asset, live.project.assets) || !aliasesAgree(asset, doc.project.assets) ||
                await realpath(request.projectRoot) !== plan.root || !await safeAssetsRoot(plan.root, allowMissing) ||
                await realpath(candidate.filename) !== candidate.filename || !inside(plan.source, candidate.filename)) throw Error('Scope changed.');
          };
          await assertScope(true);
          const target = path.join(plan.root, asset.relativePath);
          if (!await isMissing(target)) {
            const details = await lstat(target, { bigint: true });
            const unchanged = details.isFile() && await realpath(target) === target &&
              (await this.hashes.hashFile(target, undefined, selectedSourceVersion(details))).hex === asset.sha256;
            rows.push({ assetId: asset.id, status: unchanged ? 'already-available' : 'unavailable' });
            continue;
          }
          await this.hashes.hashFile(candidate.filename, undefined, candidate.version);
          await this.files.copyIntoAssetsAtomically(plan.root, candidate.filename, path.basename(asset.relativePath), () => undefined, async temporary => {
            const details = await lstat(temporary, { bigint: true });
            if ((await this.hashes.hashFile(temporary, undefined, selectedSourceVersion(details))).hex !== asset.sha256) throw Error('Source changed.');
            await assertScope(false);
          });
          rows.push({ assetId: asset.id, status: 'restored' });
          // If the entire assets directory was absent, no file watcher could be
          // attached. Wake exactly the restored image identities, including
          // their same-content catalogue aliases, without changing Project data.
          for (const row of this.current(request)?.project.assets ?? []) {
            if (row.kind === 'image' && row.sha256 && row.sha256 === asset.sha256 && pathIdentity(row) === pathIdentity(asset)) {
              restored.set(row.id, { projectRoot: request.projectRoot, assetId: row.id, sha256: row.sha256 });
            }
          }
        } catch { rows.push({ assetId: asset.id, status: 'unavailable' }); }
      }
      const changes = [...restored.values()];
      for (let index = 0; index < changes.length; index += ASSET_CANVAS_IMAGE_CHANGE_BATCH_LIMIT) {
        try { this.onImagesRestored?.(changes.slice(index, index + ASSET_CANVAS_IMAGE_CHANGE_BATCH_LIMIT)); }
        catch { /* A closing or reloaded window does not invalidate restored files. */ }
      }
      return { ok: true, rows };
    });
  }
}
