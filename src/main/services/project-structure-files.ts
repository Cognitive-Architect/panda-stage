import { localImageJournalVersion } from './windows-volume';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, unlinkSync } from 'node:fs';
import { mkdir, open, realpath, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Project } from '../../domain';
import { pinOwnedDirectory, type OwnedTreeLedger } from './owned-directory';
import { readPortableFile } from './portable-project-seal';
import { persistStructureProofs, recordCreatedStructure } from './project-structure-cleanup';
import { matchesSelectedSourceSync, selectedSourceVersion } from './selected-source-version';
import type { ProjectSnapshotEncoder } from './project-snapshot-encoder';

const types = ['structure', 'flaGraphicSharedShapeOverrides', 'flaGraphicInstanceTransformOverrides',
  'flaGraphicInstanceShapeOverrides', 'flaGraphicInstanceTextOverrides', 'instanceTransformOverrides'] as const;
const Dependency = z.strictObject({
  type: z.enum(types), version: z.literal(1), length: z.int().positive().max(128 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
type Dependency = z.infer<typeof Dependency>;
const Index = z.strictObject({ version: z.literal(1), dependencies: z.array(Dependency).max(100_000) });
const fail = () => Error('工程结构文件或依赖索引不匹配，请从有效工程副本补回。');
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const leaf = (entry: Dependency) => entry.sha256 + '.json';

export function hasStructureFiles(value: unknown): value is Record<string, unknown> & { structureFiles: unknown } {
  return !!value && typeof value === 'object' && Object.hasOwn(value, 'structureFiles');
}

// Replace only known fields, never interpret user-provided object paths. Include
// nested shots, templates, archived takes and workshop copies. Copy on change so
// the tracked writer still reuses unrelated immutable fragments.
function mapFields(input: unknown, map: (type: Dependency['type'], data: unknown) => unknown, encode = false): unknown {
  if (!input || typeof input !== 'object') return input;
  const row = input as Record<string, unknown>;
  let result = row;
  if (encode && Array.isArray(row.missingOverrideFiles) && row.missingOverrideFiles.length && typeof row.missingOverrideFiles[0]?.sha256 === 'string') {
    result = { ...row };
    delete result.missingOverrideFiles;
    for (const raw of row.missingOverrideFiles) {
      const dep = Dependency.parse(raw);
      if (dep.type === 'structure' || result[dep.type] !== undefined) throw fail();
      result[dep.type] = map(dep.type, new MissingFile(dep));
    }
  }
  for (const key of Object.keys(row)) {
    if (encode && key === 'missingOverrideFiles') continue;
    const value = row[key];
    if (!value || typeof value !== 'object') continue;
    const type = types.find(name => name === key);
    const next = type && (type !== 'structure' || row.kind === 'fla-graphic')
      ? map(type, value) : mapFields(value, map, encode);
    if (next === value) continue;
    if (result === row) result = Array.isArray(input) ? input.slice() as unknown as typeof row : { ...row };
    if (next instanceof MissingFile && type !== 'structure') {
      if (row.missingOverrideFiles !== undefined) throw fail();
      delete result[key];
      result.missingOverrideFiles = [...(result.missingOverrideFiles as Dependency[] ?? []), next.dep];
      continue;
    }
    Object.defineProperty(result, key, { value: next, writable: true, configurable: true, enumerable: true });
  }
  if (row.kind === 'fla-graphic' && result.structure instanceof MissingFile) {
    const { structure, ...definition } = result;
    return { ...definition, missingStructureFile: structure.dep };
  }
  return result;
}

class MissingFile {
  constructor(readonly dep: Dependency) {}
}

// Look only at this project's own bounded, full recovery candidates. A
// matching name or project alone is never sufficient: verify the exact blob.
async function recoveredStructures(root: string, projectId: unknown, wanted: Set<string>) {
  const found = new Map<string, unknown>();
  if (!z.uuid().safeParse(projectId).success) return found;
  const directory = path.join(root, 'recovery');
  try {
    const check = pinOwnedDirectory(directory);
    const entries = await readdir(directory);
    const snapshots = entries.filter(name => name.startsWith(projectId + '.') &&
      /^[0-9a-f-]{36}\.\d+\.recovery\.json$/iu.test(name)).sort().reverse().slice(0, 4);
    const checkpoints = entries.filter(name => name.startsWith('.' + projectId + '.') &&
      /^\.[0-9a-f-]{36}\.\d+\.recovery\.json(?:\.[0-9a-f-]{36})?\.checkpoint$/iu.test(name)).sort().reverse().slice(0, 4);
    const names = [...snapshots, ...checkpoints];
    let budget = 64 * 1024 * 1024;
    for (const name of names) {
      if (found.size === wanted.size) break;
      try {
        check();
        const bytes = await readPortableFile(root, ['recovery', name], budget);
        budget -= bytes.length;
        const candidate = JSON.parse(bytes.toString('utf8'));
        if (candidate.projectId !== projectId || candidate.project?.id !== projectId) continue;
        mapFields(candidate.project, (type, value) => {
          const sha = hash(Buffer.from(JSON.stringify({ type, version: 1, value })));
          if (wanted.has(sha)) found.set(sha, value);
          return value;
        });
      } catch { /* Inaccessible or partial snapshots are not evidence. */ }
    }
  } catch { /* No local recovery directory. */ }
  return found;
}

// One generation per editor. The native helper only returns a journal identity
// for an exclusive, single-link file on a fixed NTFS volume. No stamp-only hits.
type VerifiedDrawing = { journal: string; version: string; bytes: Buffer };
const verifiedDrawings = new WeakMap<ProjectSnapshotEncoder, Map<string, VerifiedDrawing>>();

function structureReader(root: string, owner?: ProjectSnapshotEncoder) {
  const prior = owner && verifiedDrawings.get(owner);
  const next = new Map<string, VerifiedDrawing>();
  if (owner) verifiedDrawings.set(owner, next);
  let remaining = 16 * 1024 * 1024;
  return async (dep: Dependency, file: string, version: string) => {
    const cacheable = owner && dep.length <= remaining;
    const journal = cacheable ? await localImageJournalVersion(file).catch(() => undefined) : undefined;
    const previous = journal && prior?.get(file);
    if (previous && previous.version === version && previous.journal === journal && previous.bytes.length === dep.length) {
      next.set(file, previous);
      remaining -= dep.length;
      return previous.bytes;
    }
    const bytes = await readPortableFile(root, ['structures', leaf(dep)], dep.length);
    if (bytes.length !== dep.length || hash(bytes) !== dep.sha256) throw fail();
    if (journal) {
      next.set(file, { journal, version, bytes });
      remaining -= bytes.length;
    }
    return bytes;
  };
}

export async function hydrateProjectFile(root: string, input: unknown, strict: boolean | Set<string> = false,
  repair?: { sha256: string; bytes: Buffer }, owner?: ProjectSnapshotEncoder): Promise<unknown> {
  if (!hasStructureFiles(input)) return input;
  const { structureFiles, ...project } = input;
  const { dependencies } = Index.parse(structureFiles);
  const physical = await realpath(root);
  const read = structureReader(physical, owner);
  const values = new Map<string, unknown>();
  const checks: (() => void)[] = [];
  const directory = path.join(physical, 'structures');
  if (dependencies.length && lstatSync(directory, { throwIfNoEntry: false })) {
    // Check the directory itself before probing children. Some platforms report
    // ENOENT for a child of a regular file or a dangling junction.
    checks.push(pinOwnedDirectory(directory));
  }
  // Handoff callers collect only actual absences, never read adjacent private recovery data.
  const absent = strict instanceof Set ? strict : new Set<string>();
  let total = 0;
  for (const dep of dependencies) {
    total += dep.length;
    if (total > 512 * 1024 * 1024 || values.has(dep.sha256)) throw fail();
    const file = path.join(physical, 'structures', leaf(dep));
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    const supplied = dep.sha256 === repair?.sha256 ? repair.bytes : undefined;
    if (!stat && !supplied && strict !== true) {
      const directory = path.dirname(file);
      if (lstatSync(directory, { throwIfNoEntry: false })) pinOwnedDirectory(directory)();
      absent.add(dep.sha256);
      values.set(dep.sha256, new MissingFile(dep));
      continue;
    }
    if (!stat && !supplied) throw fail();
    const version = stat && selectedSourceVersion(stat);
    const bytes = supplied ?? await read(dep, file, version!);
    if (supplied && (bytes.length !== dep.length || hash(bytes) !== dep.sha256)) throw fail();
    const data = JSON.parse(bytes.toString('utf8'));
    if (data?.type !== dep.type || data?.version !== dep.version || !data.value || typeof data.value !== 'object') throw fail();
    values.set(dep.sha256, data.value);
    if (version) checks.push(() => { if (!matchesSelectedSourceSync(file, version)) throw fail(); });
  }
  if (absent.size && strict === false) {
    for (const [sha, value] of await recoveredStructures(physical, project.id, absent)) values.set(sha, value);
  }
  checks.forEach(check => check());
  const used = new Set<number>();
  const hydrated = mapFields(project, (type, data) => {
    const { structureFile } = z.strictObject({ structureFile: z.int().nonnegative() }).parse(data);
    const dep = dependencies[structureFile];
    if (!dep || dep.type !== type) throw fail();
    used.add(structureFile);
    return values.get(dep.sha256);
  });
  if (used.size !== dependencies.length) throw fail();
  return hydrated;
}

// The tracked save owner lends immutable, already validated values. Retain
// only small identities, never a second set of serialized drawing buffers.
// Copies, imports and untrusted files do not share these process-local proofs.
const drawingIdentities = new WeakMap<ProjectSnapshotEncoder, WeakMap<object, Dependency>>();

export function separateProject(project: Project, owner?: ProjectSnapshotEncoder) {
  const known = owner && drawingIdentities.get(owner);
  const current = new WeakMap<object, Dependency>();
  const dependencies: Dependency[] = [];
  const files = new Map<string, { index: number; materialize: () => Buffer }>();
  let total = 0;
  const indexes = new Map<string, number>();
  const indexOf = (dep: Dependency) => {
    const existing = indexes.get(dep.sha256);
    if (existing !== undefined) {
      const prior = dependencies[existing]!;
      if (prior.type !== dep.type || prior.length !== dep.length) throw fail();
      return existing;
    }
    total += dep.length;
    if (total > 512 * 1024 * 1024) throw fail();
    indexes.set(dep.sha256, dependencies.length);
    return dependencies.push(dep) - 1;
  };
  const animations = project.animations.map(definition => {
    if (!('missingStructureFile' in definition) || !definition.missingStructureFile) return definition;
    const { missingStructureFile: dep, ...rest } = definition;
    indexOf(dep);
    return { ...rest, structure: new MissingFile(dep) };
  });
  const body = mapFields(indexes.size ? { ...project, animations } : project, (type, value) => {
    if (value instanceof MissingFile) return { structureFile: indexOf(value.dep) };

    if (!value || typeof value !== 'object') throw fail();
    const prior = current.get(value) ?? known?.get(value);
    const serialize = () => Buffer.from(JSON.stringify({ type, version: 1, value }));
    const encoded = prior?.type === type ? undefined : serialize();
    const dep = encoded ? Dependency.parse({ type, version: 1, length: encoded.length, sha256: hash(encoded) }) : prior!;
    current.set(value, dep);
    const { sha256 } = dep;
    const index = indexOf(dep);
    if (!files.has(sha256)) {
      files.set(sha256, { index, materialize: () => {
        if (encoded) return encoded;
        // A missing sidecar must be recreated from the verified value, not
        // silently accepted on the strength of a previous disk check.
        const bytes = serialize();
        if (bytes.length !== dep.length || hash(bytes) !== sha256) throw fail();
        return bytes;
      } });
    }
    return { structureFile: index };
  }, true) as Project;
  const manifest = { ...body, structureFiles: Index.parse({ version: 1, dependencies }) };
  if (owner) drawingIdentities.set(owner, current);
  return { manifest, files };
}

export async function encodeProjectFile(root: string, project: Project, guard?: () => void,
  encoder?: ProjectSnapshotEncoder, ledger?: OwnedTreeLedger, beforeCommit?: ((check: () => void) => void)) {
  const { manifest, files } = separateProject(project, encoder);
  const serialized = encoder ? encoder.encode(manifest) : JSON.stringify(manifest) + '\n';
  if (!files.size) return serialized;
  const physical = await realpath(root);
  const checkRoot = pinOwnedDirectory(physical);
  const directory = path.join(physical, 'structures');
  guard?.(); checkRoot();
  const created = await mkdir(directory, { recursive: true });
  guard?.(); checkRoot();
  const checkDirectory = pinOwnedDirectory(directory);
  if (created) ledger?.trackDirectory(directory, checkDirectory);
  const check = () => { guard?.(); checkRoot(); checkDirectory(); };
  const read = structureReader(physical, encoder);
  const versions = new Map<string, string>();
  const proofs = [];
  for (const dep of manifest.structureFiles.dependencies) {
    if (!files.has(dep.sha256)) continue;
    const file = path.join(directory, leaf(dep));
    check();
    const existing = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (existing) {
      const version = selectedSourceVersion(existing);
      await read(dep, file, version);
      versions.set(file, version);
      continue;
    }
    // Publish only fully flushed bytes, without ever replacing another writer's file.
    const scratch = path.join(directory, randomUUID() + '.tmp');
    const output = await open(scratch, 'wx', 0o600);
    const identity = await output.stat({ bigint: true });
    const owned = () => {
      checkRoot(); checkDirectory();
      const current = lstatSync(scratch, { bigint: true });
      if (current.dev !== identity.dev || current.ino !== identity.ino || !current.isFile() || !current.ino) throw fail();
    };
    try {
      check(); owned();
      await output.writeFile(files.get(dep.sha256)!.materialize());
      await output.sync();
      check(); owned();
      linkSync(scratch, file);
      ledger?.trackFile(file, identity, { digest: dep.sha256, bytes: dep.length });
    } finally {
      await output.close();
      owned(); unlinkSync(scratch);
    }
    check();
    const installed = lstatSync(file, { bigint: true });
    if (installed.ino !== identity.ino || installed.dev !== identity.dev || installed.nlink !== 1n || installed.size !== BigInt(dep.length)) throw fail();
    const version = selectedSourceVersion(installed);
    ledger?.finalizeFile(file, version);
    const proof = recordCreatedStructure(file, project.id, version, checkRoot, checkDirectory);
    if (proof) proofs.push(proof);
    versions.set(file, version);
  }
  await persistStructureProofs(proofs);
  const verify = () => {
    check();
    for (const [file, version] of versions) if (!matchesSelectedSourceSync(file, version)) throw fail();
  };
  verify();
  beforeCommit?.(verify);
  return serialized;
}
