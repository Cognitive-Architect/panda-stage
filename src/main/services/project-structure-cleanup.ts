import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { PictureProtection } from './export-encoded-checkpoint';
import type { ProductionCacheManager } from './ProductionCacheManager';
import { claimLocalProfileLease, hasEditorLease } from './local-profile-lease';
import { pinOwnedDirectory } from './owned-directory';
import { PathService } from './PathService';
import { canonicalPortableProjectRoot, readPortableFile } from './portable-project-seal';
import type { ProjectService } from './ProjectService';
import { matchesSelectedSourceSync, selectedSourceVersion } from './selected-source-version';

// Names and manifests are not proof of ownership. Only the writer that
// exclusively installed this file may register it. Eviction means retain.
const created = new Map<string, { id: string; version: string; check: () => void }>();
let store: { cache: ProductionCacheManager; protection: PictureProtection } | undefined;
export function configureStructureProofs(cache: ProductionCacheManager | undefined, protection: PictureProtection) {
  created.clear();
  store = cache && { cache, protection };
}

function proof(file: string, id: string, version: string) {
  const identity = (name: string) => {
    const stat = lstatSync(name, { bigint: true });
    return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
  };
  const directory = path.dirname(file);
  const key = createHash('sha256').update(JSON.stringify(['structure-proof-v1', id, file, version,
    identity(file), identity(directory), identity(path.dirname(directory))])).digest('hex');
  return { key, category: 'structure-proof' as const, projectId: id, authorizationScope: id,
    deliverySpecHash: path.basename(file) === '.upgrade-source' ? version : path.basename(file, '.json'), dependencyHash: key, pipelineVersion: 'structure-proof-v1' };
}

// Only the exclusive writer records a witness in the existing protected cache.
// A cleared cache or a different profile never turns guessed names into ownership.
export function recordCreatedStructure(file: string, id: string, version: string, root: () => void, directory: () => void) {
  created.set(file, { id, version, check: () => { root(); directory(); } });
  if (created.size > 4096) created.delete(created.keys().next().value!);
  try {
    if (!store?.protection.isEncryptionAvailable()) return;
    return proof(file, id, version);
  } catch { /* Keep only the process-local witness. */ }
}

export async function persistStructureProofs(proofs: ReturnType<typeof proof>[]) {
  const sink = store;
  if (!sink || !proofs.length) return;
  try {
    for (let index = 0; index < proofs.length; index += 64) {
      await sink.cache.putMany(await Promise.all(proofs.slice(index, index + 64).map(async descriptor =>
        ({ descriptor, payload: await sink.protection.encryptStringAsync(descriptor.key) }))));
    }
  } catch { /* Unverified structures will simply be retained on restart. */ }
}

// Keep the original 64-byte upgrade marker compatible. Bind its expected
// content to the project, physical destination and file in the existing cache.
export async function recordUpgradeReceipt(file: string, id: string, expected: string, check: () => void) {
  const descriptor = recordCreatedStructure(file, id, expected, check, pinOwnedDirectory(path.dirname(file)));
  if (descriptor) await persistStructureProofs([descriptor]);
}

async function verifiedProof(file: string, id: string, version: string) {
  const source = store;
  if (!source?.protection.isEncryptionAvailable()) return false;
  const descriptor = proof(file, id, version);
  const entry = await source.cache.get(descriptor);
  if (!entry.hit || entry.bytes.length > 4096) return false;
  const opened = await source.protection.decryptStringAsync(Buffer.from(entry.bytes));
  return !opened.shouldReEncrypt && opened.result === descriptor.key;
}

export class CleanupBlocked extends Error {}
const blocked = (message = '工程内容或依赖已变化，请核对后再整理。') => new CleanupBlocked(message);
const receipts = ['.upgrade-source', 'episode-receipt.json'];
const hex = /^[a-f0-9]{64}$/u;
async function checkReceipts(root: string, id: string, actors: Set<string>) {
  const result: string[] = [];
  for (const name of receipts) {
    const stat = lstatSync(path.join(root, name), { bigint: true, throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1n) throw blocked();
    const value = (await readPortableFile(root, [name], name === '.upgrade-source' ? 64 : 32 * 1024 * 1024)).toString('utf8');
    if (name === '.upgrade-source') {
      const file = path.join(root, name);
      const owner = created.get(file);
      let verified = false;
      if (hex.test(value)) {
        try {
          if (owner?.id === id && owner.version === value) { owner.check(); verified = true; }
          else verified = await verifiedProof(file, id, value);
        } catch { /* Missing or unverifiable ownership must retain retired files. */ }
      }
      if (!verified) throw blocked('升级回执无法核实，请先核对升级结果。');
    } else {
      const row = JSON.parse(value);
      const draft = actors.has(row.actor?.characterId) && hex.test(row.projectDigest) &&
        hex.test(row.actor?.receipt?.sourceSha256);
      const episode = row.projectId === id && Array.isArray(row.shots) &&
        ((row.partial === true && Array.isArray(row.mapping)) ||
          (hex.test(row.hash) && (Array.isArray(row.actors) || row.version === 2)));
      if (!draft && !episode) throw blocked('制作回执与工程不匹配，请先核对原单。');
    }
    result.push(name, value);
  }
  return JSON.stringify(result);
}
const known = new Set([...receipts, 'project.json', 'structures', 'assets', 'recovery', 'cache', 'exports']);

/** Explicit project maintenance only. Closed projects cannot have live Undo /
 * Redo. The validated manifest includes embedded versions, takes and plans.
 * Do not infer non-use from a visible layer, a file name, or the cache. */
export async function cleanClosedStructures(projects: ProjectService, root: string, id: string,
  idle: () => boolean, confirm: (count: number, fingerprint: string) => Promise<boolean>) {
  const physical = await canonicalPortableProjectRoot(root);
  const directory = path.join(physical, 'structures');
  const candidates = [...created].filter(([file, owner]) => owner.id === id && path.dirname(file) === directory);
  if (!lstatSync(directory, { throwIfNoEntry: false })) return 0;
  const checkRoot = pinOwnedDirectory(physical), checkStructures = pinOwnedDirectory(directory);
  const recovery = path.join(physical, 'recovery');
  const checkRecovery = pinOwnedDirectory(recovery);
  const projectFile = path.join(physical, 'project.json');
  const version = selectedSourceVersion(lstatSync(projectFile, { bigint: true }));
  const guard = () => {
    checkRoot(); checkStructures(); checkRecovery();
    if (!idle() || hasEditorLease(physical, false)) throw blocked('请关闭工程并等待制作任务结束后再整理。');
    if (readdirSync(recovery).length) throw blocked('请先核对并处理工程恢复稿。');
    if (readdirSync(physical).some(name => !known.has(name))) throw blocked('工程内有其他文件，无法排除旧版本引用。');
    if (!matchesSelectedSourceSync(projectFile, version)) throw blocked();
  };
  guard();
  // Take the existing coordinator before the process-external writer lease,
  // in the same order as ProjectService.save.
  return projects.withSavedSnapshot(physical, async document => {
    if (document.project.id !== id || ('upgradeSourceVersion' in document && document.upgradeSourceVersion)) throw blocked();
    const release = await claimLocalProfileLease('project-save', new PathService().comparisonKey(physical));
    try {
      guard();
      const readManifest = () => readPortableFile(physical, ['project.json'], 512 * 1024 * 1024);
      const original = await readManifest();
      const manifest = JSON.parse(original.toString('utf8'));
      if (manifest.id !== id || manifest.structureFiles?.version !== 1 ||
          !Array.isArray(manifest.structureFiles.dependencies)) throw blocked();
      const retained = new Set<string>();
      const current = new Map<string, string>();
      for (const row of manifest.structureFiles.dependencies) {
        if (typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(row.sha256)) throw blocked();
        const name = row.sha256 + '.json';
        const active = lstatSync(path.join(directory, name), { bigint: true });
        if (!active.isFile() || active.nlink !== 1n || Number(active.size) !== row.length) throw blocked();
        current.set(path.join(directory, name), selectedSourceVersion(active));
        retained.add(name);
      }
      const actors = new Set(document.project.characters.map(row => row.id));
      const witness = await checkReceipts(physical, id, actors);
      if (store?.protection.isEncryptionAvailable()) {
        const seen = new Set(candidates.map(([file]) => file));
        let remaining = 4096;
        for (const leaf of readdirSync(directory)) {
          const file = path.join(directory, leaf);
          if (retained.has(leaf) || seen.has(file) || !/^[a-f0-9]{64}\.json$/u.test(leaf)) continue;
          if (!remaining--) break;
          try {
            checkRoot(); checkStructures();
            const stat = lstatSync(file, { bigint: true });
            if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) continue;
            const version = selectedSourceVersion(stat);
            if (!await verifiedProof(file, id, version)) continue;
            candidates.push([file, { id, version, check: () => { checkRoot(); checkStructures(); } }]);
          } catch { /* Never infer ownership from a damaged or unavailable witness. */ }
        }
      }
      const files = [];
      for (const [file, owner] of candidates) {
        const leaf = path.basename(file);
        if (retained.has(leaf) || !/^[a-f0-9]{64}\.json$/u.test(leaf)) continue;
        if (witness.includes(leaf.slice(0, 64))) continue;
        owner.check();
        if (!matchesSelectedSourceSync(file, owner.version)) continue;
        files.push({ file, owner, leaf });
      }
      if (!files.length) return 0;
      const fingerprint = createHash('sha256').update(original).update(witness).update(JSON.stringify(
        [physical, id, version, ...files.map(({ leaf, owner }) => leaf + owner.version).sort(),
          ...[...current].sort()])).digest('hex');
      if (!await confirm(files.length, fingerprint)) return 0;
      guard();
      for (const { leaf, file, owner } of files) {
        if (!matchesSelectedSourceSync(file, owner.version)) return 0;
        const bytes = await readPortableFile(physical, ['structures', leaf], 128 * 1024 * 1024);
        if (createHash('sha256').update(bytes).digest('hex') + '.json' !== leaf) throw blocked();
      }
      // A same-length edit while the consent dialog was open can preserve
      // the file's apparent Windows version yet claim a retired dependency.
      if (witness !== await checkReceipts(physical, id, actors)) throw blocked();
      if (!original.equals(await readManifest())) throw blocked();
      guard();
      for (const [file, identity] of current) if (!matchesSelectedSourceSync(file, identity)) throw blocked();
      let removed = 0;
      for (const { file, owner } of files) {
        owner.check();
        if ((created.has(file) && created.get(file) !== owner) || !matchesSelectedSourceSync(file, owner.version) ||
            lstatSync(file, { bigint: true }).nlink !== 1n) continue;
        unlinkSync(file);
        created.delete(file);
        removed++;
      }
      return removed;
    } finally { await release(); }
  });
}
