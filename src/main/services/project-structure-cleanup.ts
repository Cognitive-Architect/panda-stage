import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { claimLocalProfileLease } from './local-profile-lease';
import { pinOwnedDirectory } from './owned-directory';
import { PathService } from './PathService';
import { canonicalPortableProjectRoot, readPortableFile } from './portable-project-seal';
import type { ProjectService } from './ProjectService';
import { matchesSelectedSourceSync, selectedSourceVersion } from './selected-source-version';

// Names and manifests are not proof of ownership. Only the writer that
// exclusively installed this file may register it. Eviction means retain.
const created = new Map<string, { id: string; version: string; check: () => void }>();
export function recordCreatedStructure(file: string, id: string, version: string, root: () => void, directory: () => void) {
  created.set(file, { id, version, check: () => { root(); directory(); } });
  if (created.size > 4096) created.delete(created.keys().next().value!);
}

const blocked = () => Error('工程仍在使用，或旧版本与任务依赖无法完整核对。');
const known = new Set(['project.json', 'structures', 'assets', 'recovery', 'cache', 'exports']);

/** Explicit project maintenance only. Closed projects cannot have live Undo /
 * Redo. The validated manifest includes embedded versions, takes and plans.
 * Do not infer non-use from a visible layer, a file name, or the cache. */
export async function cleanClosedStructures(projects: ProjectService, root: string, id: string,
  idle: () => boolean, confirm: (count: number) => Promise<boolean>) {
  const physical = await canonicalPortableProjectRoot(root);
  const directory = path.join(physical, 'structures');
  const candidates = [...created].filter(([file, owner]) => owner.id === id && path.dirname(file) === directory);
  if (!candidates.length) return 0;
  const checkRoot = pinOwnedDirectory(physical), checkStructures = pinOwnedDirectory(directory);
  const recovery = path.join(physical, 'recovery');
  const checkRecovery = pinOwnedDirectory(recovery);
  const projectFile = path.join(physical, 'project.json');
  const version = selectedSourceVersion(lstatSync(projectFile, { bigint: true }));
  const guard = () => {
    checkRoot(); checkStructures(); checkRecovery();
    if (!idle() || !matchesSelectedSourceSync(projectFile, version) ||
        readdirSync(physical).some(name => !known.has(name)) || readdirSync(recovery).length) throw blocked();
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
      const files = [];
      for (const [file, owner] of candidates) {
        const leaf = path.basename(file);
        if (retained.has(leaf) || !/^[a-f0-9]{64}\.json$/u.test(leaf)) continue;
        owner.check();
        if (!matchesSelectedSourceSync(file, owner.version)) continue;
        files.push({ file, owner, leaf });
      }
      if (!files.length || !await confirm(files.length)) return 0;
      guard();
      for (const { leaf, file, owner } of files) {
        if (!matchesSelectedSourceSync(file, owner.version)) return 0;
        const bytes = await readPortableFile(physical, ['structures', leaf], 128 * 1024 * 1024);
        if (createHash('sha256').update(bytes).digest('hex') + '.json' !== leaf) throw blocked();
      }
      // A same-length edit while the consent dialog was open can preserve
      // the file's apparent Windows version yet claim a retired dependency.
      if (!original.equals(await readManifest())) throw blocked();
      guard();
      for (const [file, identity] of current) if (!matchesSelectedSourceSync(file, identity)) throw blocked();
      let removed = 0;
      for (const { file, owner } of files) {
        owner.check();
        if (created.get(file) !== owner || !matchesSelectedSourceSync(file, owner.version) ||
            lstatSync(file, { bigint: true }).nlink !== 1n) continue;
        unlinkSync(file);
        created.delete(file);
        removed++;
      }
      return removed;
    } finally { await release(); }
  });
}
