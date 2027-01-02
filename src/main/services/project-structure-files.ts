import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, unlinkSync } from 'node:fs';
import { mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Project } from '../../domain';
import { pinOwnedDirectory, type OwnedTreeLedger } from './owned-directory';
import { readPortableFile } from './portable-project-seal';
import { recordCreatedStructure } from './project-structure-cleanup';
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
function mapFields(input: unknown, map: (type: Dependency['type'], data: unknown) => unknown): unknown {
  if (!input || typeof input !== 'object') return input;
  const row = input as Record<string, unknown>;
  let result = row;
  for (const key of Object.keys(row)) {
    const value = row[key];
    if (!value || typeof value !== 'object') continue;
    const type = types.find(name => name === key);
    const next = type && (type !== 'structure' || row.kind === 'fla-graphic')
      ? map(type, value) : mapFields(value, map);
    if (next === value) continue;
    if (result === row) result = Array.isArray(input) ? input.slice() as unknown as typeof row : { ...row };
    Object.defineProperty(result, key, { value: next, writable: true, configurable: true, enumerable: true });
  }
  return result;
}

export async function hydrateProjectFile(root: string, input: unknown): Promise<unknown> {
  if (!hasStructureFiles(input)) return input;
  const { structureFiles, ...project } = input;
  const { dependencies } = Index.parse(structureFiles);
  const physical = await realpath(root);
  const values = new Map<string, unknown>();
  const checks: (() => void)[] = [];
  let total = 0;
  for (const dep of dependencies) {
    total += dep.length;
    if (total > 512 * 1024 * 1024 || values.has(dep.sha256)) throw fail();
    const file = path.join(physical, 'structures', leaf(dep));
    const version = selectedSourceVersion(lstatSync(file, { bigint: true }));
    const bytes = await readPortableFile(physical, ['structures', leaf(dep)], dep.length);
    if (bytes.length !== dep.length || hash(bytes) !== dep.sha256) throw fail();
    const data = JSON.parse(bytes.toString('utf8'));
    if (data?.type !== dep.type || data?.version !== dep.version || !data.value || typeof data.value !== 'object') throw fail();
    values.set(dep.sha256, data.value);
    checks.push(() => { if (!matchesSelectedSourceSync(file, version)) throw fail(); });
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

export async function encodeProjectFile(root: string, project: Project, guard?: () => void,
  encoder?: ProjectSnapshotEncoder, ledger?: OwnedTreeLedger, beforeCommit?: ((check: () => void) => void)) {
  const dependencies: Dependency[] = [];
  const files = new Map<string, { index: number; bytes: Buffer }>();
  let total = 0;
  const body = mapFields(project, (type, value) => {
    const bytes = Buffer.from(JSON.stringify({ type, version: 1, value }));
    const sha256 = hash(bytes);
    if (!files.has(sha256)) {
      total += bytes.length;
      if (total > 512 * 1024 * 1024) throw fail();
      files.set(sha256, { index: dependencies.length, bytes });
      dependencies.push(Dependency.parse({ type, version: 1, length: bytes.length, sha256 }));
    }
    return { structureFile: files.get(sha256)!.index };
  }) as Project;
  const manifest = { ...body, structureFiles: Index.parse({ version: 1, dependencies }) };
  const serialized = encoder ? encoder.encode(manifest) : JSON.stringify(manifest, null, 2) + '\n';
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
  const versions = new Map<string, string>();
  for (const dep of dependencies) {
    const file = path.join(directory, leaf(dep));
    check();
    const existing = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (existing) {
      const bytes = await readPortableFile(physical, ['structures', leaf(dep)], dep.length);
      if (bytes.length !== dep.length || hash(bytes) !== dep.sha256) throw fail();
      versions.set(file, selectedSourceVersion(existing));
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
      await output.writeFile(files.get(dep.sha256)!.bytes);
      await output.sync();
      check(); owned();
      linkSync(scratch, file);
      ledger?.trackFile(file, identity);
    } finally {
      await output.close();
      owned(); unlinkSync(scratch);
    }
    check();
    const installed = lstatSync(file, { bigint: true });
    if (installed.ino !== identity.ino || installed.dev !== identity.dev || installed.nlink !== 1n || installed.size !== BigInt(dep.length)) throw fail();
    const version = selectedSourceVersion(installed);
    ledger?.finalizeFile(file, version);
    recordCreatedStructure(file, project.id, version, checkRoot, checkDirectory);
    versions.set(file, version);
  }
  const verify = () => {
    check();
    for (const [file, version] of versions) if (!matchesSelectedSourceSync(file, version)) throw fail();
  };
  verify();
  beforeCommit?.(verify);
  return serialized;
}
