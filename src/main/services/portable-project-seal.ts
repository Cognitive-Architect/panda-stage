import { pinOwnedDirectory, type OwnedTreeLedger } from './owned-directory';
import { selectedSourceVersion } from './selected-source-version';
import { createHash, randomUUID } from 'node:crypto';
import { constants, linkSync, lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { missingGraphicOverrides, missingGraphicUses } from '../../domain/export-preparation';
import { ProjectSchema, type Project } from '../../domain';
import { MAX_OBSERVATION_FRAME_CHUNK_BYTES } from '../../shared/desktop-frame-observation';
import { ProductionRecoveryBlockerSchema } from '../../shared/structured-script-input';
import { PortableRootKeyContinuationSchema, portableRootKeyRevision, portableRootKeyScope, portableRootKeyProducerMatches, portableTargetOperationId, type PortableClaimOrigin } from './portable-production-continuation';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';

// The original bounded self-contained envelope stays the default. The
// opt-in split manifest lists independently verified managed files only.
// No executable recovery journal, credentials or arbitrary files enter.
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
const MAX_DETACHED_ASSET_BYTES = 64 * 1024 * 1024;
const MAX_DETACHED_TOTAL_BYTES = 512 * 1024 * 1024;
const PACKAGE_FILENAME = 'portable-project-seal.json';
const RECEIPT_FILENAME = 'portable-project-receipt.json';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const key = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
const identity = (stat: BigIntStats) => stat.isFile() && stat.nlink === 1n
  ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : undefined;
const denied = () => Error('The selected saved copy cannot be sealed safely within the portable package limit.');

// Native Windows realpath can expand an ordinary 8.3 ancestor (for example
// TEMP's RUNNER~1). Accept only verified directory identity, never a junction
// or symbolic link, before returning the canonical spelling.
async function canonicalDirectory(directory: string) {
  const absolute = path.resolve(directory);
  const canonical = await realpath(absolute);
  if (key(canonical) === key(absolute)) return canonical;
  if (process.platform !== 'win32') throw denied();
  const original = await lstat(absolute, { bigint: true });
  const sameDirectory = (stat: BigIntStats) =>
    stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === original.dev && stat.ino === original.ino;
  if (!sameDirectory(original) || !sameDirectory(await lstat(canonical, { bigint: true }))) throw denied();
  for (let component = absolute; component !== path.dirname(component); component = path.dirname(component)) {
    const info = await lstat(component);
    if (!info.isDirectory() || info.isSymbolicLink()) throw denied();
  }
  if (key(await realpath(absolute)) !== key(canonical) ||
      !sameDirectory(await lstat(absolute, { bigint: true }))) throw denied();
  return canonical;
}

export async function canonicalPortableProjectRoot(root: string) { return canonicalDirectory(root); }

function assertPortable(value: unknown, allowMarkers = false): void {
  if (typeof value === 'string' && /^(?:[A-Za-z]:[\\/]|[\\/]|file:)/iu.test(value)) throw denied();
  if (!allowMarkers && value && typeof value === 'object' && ('missingOverrideFiles' in value || 'missingStructureFile' in value)) throw denied();
  if (Array.isArray(value)) value.forEach(child => assertPortable(child, allowMarkers));
  else if (value && typeof value === 'object') Object.values(value).forEach(child => assertPortable(child, allowMarkers));
}

async function withPortableFile<T>(canonical: string, parts: string[], limit: number,
  read: (handle: Awaited<ReturnType<typeof open>>, size: number, fileIdentity: string) => Promise<T>) {
  const leaf = path.join(canonical, ...parts);
  let parent = canonical;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    const info = await lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink()) throw denied();
  }
  if (key(await realpath(leaf)) !== key(leaf)) throw denied();
  const stat = await lstat(leaf, { bigint: true });
  const before = identity(stat);
  if (!before || stat.size > BigInt(limit)) throw denied();
  const handle = await open(leaf, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let result: T;
  try {
    if (identity(await handle.stat({ bigint: true })) !== before) throw denied();
    result = await read(handle, Number(stat.size), before);
    if (identity(await handle.stat({ bigint: true })) !== before) throw denied();
  } finally { await handle.close(); }
  if (identity(await lstat(leaf, { bigint: true })) !== before ||
      key(await realpath(leaf)) !== key(leaf)) throw denied();
  return result;
}

async function readExact(handle: Awaited<ReturnType<typeof open>>, bytes: Buffer, offset: number) {
  for (let read = 0; read < bytes.length;) {
    const { bytesRead } = await handle.read(bytes, read, bytes.length - read, offset + read);
    if (!bytesRead) throw denied();
    read += bytesRead;
  }
}

export async function readPortableFile(canonical: string, parts: string[], limit: number) {
  return withPortableFile(canonical, parts, limit, async (handle, size) => {
    const bytes = Buffer.alloc(size);
    await readExact(handle, bytes, 0);
    return bytes;
  });
}

/** Bounded resident memory irrespective of the detached file length. An
 * optional selected range comes from the same handle as the full byte hash. */
export async function scanPortableFile(canonical: string, parts: string[], limit: number,
  range?: { offset: number; limit: number }, sink?: Awaited<ReturnType<typeof open>>) {
  return withPortableFile(canonical, parts, limit, async (handle, size, fileIdentity) => {
    if (range && (range.offset < 0 || (size ? range.offset >= size : range.offset !== 0))) throw denied();
    const hash = createHash('sha256');
    const block = Buffer.alloc(Math.min(1024 * 1024, size));
    const selected = range ? Buffer.alloc(Math.min(range.limit, size - range.offset)) : undefined;
    for (let offset = 0; offset < size; offset += block.length) {
      const bytes = block.subarray(0, Math.min(block.length, size - offset));
      await readExact(handle, bytes, offset);
      hash.update(bytes);
      if (sink) await sink.writeFile(bytes);
      if (range && selected) {
        const start = Math.max(offset, range.offset), end = Math.min(offset + bytes.length, range.offset + selected.length);
        if (end > start) bytes.copy(selected, start - range.offset, start - offset, end - offset);
      }
    }
    return { sha256: hash.digest('hex'), byteCount: size, selected, fileIdentity };
  });
}

/** Called inside the existing native copy transaction, before publication. */
export async function sealPortableProject(root: string, project: Project, sourceRoot: string, origin: Project, revision: number,
  progress?: PortableProductionProgress, splitManifest = false, recoveryCopy = false) {
  if (recoveryCopy && !splitManifest) throw denied();
  assertPortable(project, recoveryCopy);
  const { hydrateProjectFile, separateProject } = await import('./project-structure-files');
  const separated = splitManifest && (recoveryCopy || project.animations.some(animation => 'structure' in animation && animation.structure))
    ? separateProject(project) : undefined;
  const expectedMissing = new Set(separated?.manifest.structureFiles.dependencies
    .filter(dep => !separated.files.has(dep.sha256)).map(dep => dep.sha256));
  const verifyStructures = async (directory: string, value: unknown) => {
    const missing = new Set<string>();
    const result = await hydrateProjectFile(directory, value, recoveryCopy ? missing : true);
    if (missing.size !== expectedMissing.size || [...missing].some(id => !expectedMissing.has(id))) throw denied();
    return result;
  };
  const source = await canonicalDirectory(sourceRoot);
  const manifest = await readPortableFile(source, ['project.json'], MAX_PACKAGE_BYTES);
  const verifySource = async () => {
    const hydrated = await verifyStructures(source, JSON.parse(manifest.toString('utf8')));
    if (stableReceiptJson(ProjectSchema.parse(hydrated)) !== stableReceiptJson(origin)) throw denied();
  };
  await verifySource();
  const canonical = await canonicalDirectory(root);
  const entries: { relativePath: string; sha256: string; bytesBase64: string }[] = [];
  const paths = new Set<string>();
  const managed = new Map<string, { relativePath: string; sha256: string; byteCount: number }>();
  const managedAliases = new Set<string>();
  let detachedRemaining = MAX_DETACHED_TOTAL_BYTES;
  let remaining = MAX_PACKAGE_BYTES;
  const append = (relativePath: string, bytes: Buffer) => {
    remaining -= bytes.length;
    if (remaining < 0) throw denied();
    entries.push({ relativePath, sha256: digest(bytes), bytesBase64: bytes.toString('base64') });
  };
  // A split handoff travels with its structures/ folder. Keep v1 entirely
  // self-contained; v2 uses only digest-derived local paths, never the source library.
  const payload = separated?.manifest ?? project;
  if (separated) await verifyStructures(canonical, payload);
  append('project.json', Buffer.from(JSON.stringify(payload) + '\n'));
  for (const asset of project.assets) {
    const parts = asset.relativePath.split(/[\\/]/u);
    if (parts[0] !== 'assets' || parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' || /[:]/u.test(part))) throw denied();
    const relativePath = parts.join('/');
    if (splitManifest) {
      portableParts(relativePath);
      let known = managed.get(relativePath);
      if (!known) {
        const alias = relativePath.toLowerCase();
        if (managedAliases.has(alias)) throw denied();
        managedAliases.add(alias);
        const limit = Math.min(MAX_DETACHED_ASSET_BYTES, detachedRemaining);
        const copied = await scanPortableFile(canonical, parts, limit);
        const original = await scanPortableFile(source, parts, limit);
        if (copied.sha256 !== original.sha256 || copied.byteCount !== original.byteCount) throw denied();
        detachedRemaining -= copied.byteCount;
        known = { relativePath, sha256: copied.sha256, byteCount: copied.byteCount };
        managed.set(relativePath, known);
      }
      if (asset.sha256 && asset.sha256 !== known.sha256) throw denied();
      continue;
    }
    const bytes = await readPortableFile(canonical, parts, remaining);
    const original = await readPortableFile(source, parts, remaining);
    if (!bytes.equals(original) || (asset.sha256 && digest(bytes) !== asset.sha256)) throw denied();
    if (paths.has(key(relativePath))) {
      if (!entries.some(entry => key(entry.relativePath) === key(relativePath) && entry.sha256 === digest(bytes))) throw denied();
      continue;
    }
    paths.add(key(relativePath));
    append(relativePath, bytes);
  }
  if (separated) await verifySource();
  if (!(await readPortableFile(source, ['project.json'], MAX_PACKAGE_BYTES)).equals(manifest)) throw denied();
  const bytes = Buffer.from(JSON.stringify({ ...(splitManifest ? { version: 2, managed: [...managed.values()] } : { version: 1 }),
    kind: 'project-copy', originProjectId: origin.id, revision, projectId: project.id, entries, ...(progress && { progress: PortableProductionProgressSchema.parse(progress) }) }));
  if (bytes.length > MAX_PACKAGE_BYTES) throw denied();
  return { bytes, sha256: digest(bytes), ...(expectedMissing.size && { expectedMissing }) };
}


const unitId = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u);
const PortableProductionProgressSchema = z.strictObject({
  operationId: z.uuid(), originProjectId: z.uuid(), sourceRevision: z.int().nonnegative().safe(),
  planDigest: z.hash('sha256'), checkpointDigest: z.hash('sha256'),
  sourceStatus: z.enum(['stopped', 'cancelled']),
  units: z.array(z.strictObject({
    id: unitId, dependsOn: z.array(unitId).max(31),
    state: z.enum(['verified', 'partial', 'unknown', 'unstarted', 'failed', 'cancelled']),
    original: z.strictObject({ requestId: z.uuid().optional(), jobId: z.uuid().optional() }).optional(),
    assetIds: z.array(z.uuid()).max(128),
    sourceBlocker: ProductionRecoveryBlockerSchema.optional(),
    continuation: PortableRootKeyContinuationSchema.optional(),
  })).min(1).max(32),
}).refine(progress => {
  const seen = new Set<string>();
  return progress.units.every(unit => {
    if (seen.has(unit.id) || unit.dependsOn.some(id => !seen.has(id)) || new Set(unit.assetIds).size !== unit.assetIds.length ||
        (unit.continuation && (progress.sourceStatus !== 'stopped' || unit.state !== 'unstarted' || unit.original ||
          (unit.continuation.kind === 'numeric-root-key' ? unit.dependsOn.length > 0 :
            unit.dependsOn.length !== 1 || unit.dependsOn[0] !== unit.continuation.producer.unitId ||
              (unit.continuation.producer.property === unit.continuation.property && unit.continuation.producer.timeMs === unit.continuation.timeMs) ||
              !progress.units.some(row => row.id === unit.dependsOn[0] && row.state === 'verified' && row.dependsOn.length === 0)) ||
          unit.sourceBlocker || !unit.assetIds.includes(unit.continuation.assetId)))) return false;
    seen.add(unit.id);
    return true;
  });
}, 'Portable progress must follow the original plan.');
export type PortableProductionProgress = z.infer<typeof PortableProductionProgressSchema>;

const packageShape = {
  kind: z.literal('project-copy'), originProjectId: z.uuid(),
  revision: z.number().int().nonnegative().safe(), projectId: z.uuid(),
  entries: z.array(z.strictObject({ relativePath: z.string().min(1), sha256: z.hash('sha256'), bytesBase64: z.string() })).min(1),
  progress: PortableProductionProgressSchema.optional(),
};
const ManagedAssetSchema = z.strictObject({ relativePath: z.string().min(1), sha256: z.hash('sha256'),
  byteCount: z.int().nonnegative().max(MAX_DETACHED_ASSET_BYTES) });
const PackageSchema = z.discriminatedUnion('version', [
  z.strictObject({ ...packageShape, version: z.literal(1) }),
  z.strictObject({ ...packageShape, version: z.literal(2), managed: z.array(ManagedAssetSchema) }),
]);
type ManagedAsset = z.infer<typeof ManagedAssetSchema>;
const portableParts = (relativePath: string) => {
  const parts = relativePath.split('/');
  if (parts[0] !== 'assets' || parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' ||
      /[\\:"<>|?*]/u.test(part) || [...part].some(character => character.charCodeAt(0) < 32) || /[. ]$/u.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) throw denied();
  return parts;
};

/** Recipient verifies explicitly chosen immutable local bytes, never a source path
 * supplied by the package. The optional read-only progress summary is never execution authorization. */
export async function readVerifiedSeal(packagePath: string, expectedSha256: string,
  recovery?: true | ReadonlySet<string>) {
  if (!path.isAbsolute(packagePath) || path.extname(packagePath).toLowerCase() !== '.json') throw denied();
  const absolute = path.resolve(packagePath);
  const parent = await canonicalDirectory(path.dirname(absolute));
  const bytes = await readPortableFile(parent, [path.basename(absolute)], MAX_PACKAGE_BYTES);
  if (digest(bytes) !== expectedSha256) throw denied();
  const envelope = PackageSchema.parse(JSON.parse(bytes.toString('utf8')));
  if (envelope.originProjectId === envelope.projectId) throw denied();
  const entries = new Map<string, Buffer>();
  const aliases = new Set<string>();
  for (const item of envelope.entries) {
    if (item.relativePath !== 'project.json') portableParts(item.relativePath);
    const alias = item.relativePath.toLowerCase();
    if (aliases.has(alias)) throw denied();
    aliases.add(alias);
    const decoded = Buffer.from(item.bytesBase64, 'base64');
    if (decoded.toString('base64') !== item.bytesBase64 || digest(decoded) !== item.sha256) throw denied();
    entries.set(item.relativePath, decoded);
  }
  const manifest = entries.get('project.json');
  if (!manifest) throw denied();
  const raw = JSON.parse(manifest.toString('utf8'));
  const missingStructures = new Set<string>();
  if (recovery) assertPortable(raw);
  const decoded = envelope.version === 2 ? await (await import('./project-structure-files')).hydrateProjectFile(
    parent, raw, recovery ? missingStructures : true) : raw;
  if (recovery && recovery !== true && (missingStructures.size !== recovery.size ||
      [...missingStructures].some(sha => !recovery.has(sha)))) throw denied();
  const project = ProjectSchema.parse(decoded);
  assertPortable(project, missingStructures.size > 0);
  if (project.id !== envelope.projectId || (envelope.progress &&
      (envelope.progress.originProjectId !== envelope.originProjectId || envelope.progress.sourceRevision !== envelope.revision ||
        envelope.progress.units.some(unit => unit.assetIds.some(id => !project.assets.some(asset => asset.id === id)))))) throw denied();
  for (const unit of envelope.progress?.units ?? []) {
    if (!unit.continuation) continue;
    const scope = portableRootKeyScope(project, portableRootKeyRevision(unit.continuation));
    if (!scope || scope.assetId !== unit.continuation.assetId || scope.scopeDigest !== unit.continuation.scopeDigest ||
        !portableRootKeyProducerMatches(project, unit.continuation)) throw denied();
  }
  entries.delete('project.json');
  const managed = new Map<string, ManagedAsset>();
  if (envelope.version === 2) {
    if (entries.size) throw denied();
    const seen = new Set<string>();
    let remaining = MAX_DETACHED_TOTAL_BYTES;
    for (const item of envelope.managed) {
      portableParts(item.relativePath);
      const alias = item.relativePath.toLowerCase();
      remaining -= item.byteCount;
      if (remaining < 0 || seen.has(alias)) throw denied();
      seen.add(alias);
      managed.set(item.relativePath, item);
    }
  } else for (const [relativePath, value] of entries) managed.set(relativePath, { relativePath, sha256: digest(value), byteCount: value.length });
  const expected = new Set<string>();
  for (const asset of project.assets) {
    const relative = asset.relativePath.replace(/\\/gu, '/');
    portableParts(relative);
    const entry = managed.get(relative);
    if (!entry || (asset.sha256 && entry.sha256 !== asset.sha256)) throw denied();
    expected.add(relative);
  }
  if (expected.size !== managed.size || [...managed.keys()].some(name => !expected.has(name))) throw denied();
  // hydrateProjectFile(strict) checked every digest, type, reference and length.
  const structures: { sha256: string; length: number }[] = envelope.version === 2 ? raw.structureFiles?.dependencies ?? [] : [];
  return { project, entries, managed, structures, missingStructures, splitManifest: envelope.version === 2,
    originProjectId: envelope.originProjectId, sealedProjectId: envelope.projectId,
    revision: envelope.revision, sha256: expectedSha256, bytes, progress: envelope.progress };
}

export async function readPortableProjectSeal(packagePath: string, expectedSha256: string, recovery = false) {
  const { project, entries, managed, structures, missingStructures, splitManifest, originProjectId, sealedProjectId, revision, sha256, progress } = await readVerifiedSeal(packagePath, expectedSha256, recovery || undefined);
  return { project, entries, managed, structures, missingStructures, splitManifest, originProjectId, sealedProjectId, revision, sha256, ...(progress && { progress }) };
}

/** Persist the exact original envelope in the explicitly chosen, newly created
 * copy root. Called inside the native copy transaction; no second copy or
 * caller-selected extra pathname, and no overwrite of an existing file. */
export async function publishPortableProjectSeal(copyRoot: string, seal: { bytes: Buffer; sha256: string; expectedMissing?: ReadonlySet<string> },
  ledger?: OwnedTreeLedger) {
  const canonical = await canonicalDirectory(copyRoot);
  if (digest(seal.bytes) !== seal.sha256 ||
      seal.bytes.length > MAX_PACKAGE_BYTES) throw denied();
  const file = path.join(canonical, PACKAGE_FILENAME);
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    ledger?.trackFile(file, await handle.stat({ bigint: true }), { digest: seal.sha256, bytes: seal.bytes.length });
    await handle.writeFile(seal.bytes);
    await handle.sync();
  } finally { await handle.close(); }
  await readVerifiedSeal(file, seal.sha256, seal.expectedMissing);
  return file;
}

/** A later authenticated CLI explicitly selects the file and original digest.
 * Freshly verify the complete bounded envelope before returning any bytes. */
export async function readPortableProjectSealChunk(packagePath: string, sha256: string, byteOffset = 0,
  byteLimit = MAX_OBSERVATION_FRAME_CHUNK_BYTES) {
  const { bytes, originProjectId, sealedProjectId, revision } = await readVerifiedSeal(packagePath, sha256, true);
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || byteOffset >= bytes.length ||
      !Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > MAX_OBSERVATION_FRAME_CHUNK_BYTES) throw denied();
  const chunk = bytes.subarray(byteOffset, byteOffset + byteLimit);
  const next = byteOffset + chunk.length;
  return { kind: 'project-package', sha256, originProjectId, sealedProjectId, revision, mimeType: 'application/json',
    byteOffset, byteCount: chunk.length, totalBytes: bytes.length,
    nextOffset: next < bytes.length ? next : null, chunkBase64: chunk.toString('base64') };
}

const ReceiveReceiptSchema = z.strictObject({
  version: z.literal(1), kind: z.literal('local-project-receipt'), recipientProjectId: z.uuid(),
  receiveRequestSha256: z.hash('sha256').optional(),
  missingStructures: z.array(z.hash('sha256')).max(100_000).optional(),
  originProjectId: z.uuid(), sealedProjectId: z.uuid(), sourceRevision: z.int().nonnegative().safe(), sha256: z.hash('sha256'),
});

/** Local receipt and immutable base belong to the native receiving transaction.
 * Neither is a signature, source operation journal, or cross-device consent. */
export async function retainPortableReceiveReceipt(root: string, recipientProjectId: string, packagePath: string, sha256: string,
  receiveRequestSha256?: string, ledger?: OwnedTreeLedger, expectedMissing?: ReadonlySet<string>) {
  const seal = await readVerifiedSeal(packagePath, sha256, expectedMissing);
  const canonical = await canonicalDirectory(root);
  await publishPortableProjectSeal(canonical, { ...seal, expectedMissing }, ledger);
  const receipt = ReceiveReceiptSchema.parse({ version: 1, kind: 'local-project-receipt', recipientProjectId, receiveRequestSha256,
    ...(expectedMissing?.size && { missingStructures: [...expectedMissing] }),
    originProjectId: seal.originProjectId, sealedProjectId: seal.sealedProjectId, sourceRevision: seal.revision, sha256 });
  const handle = await open(path.join(canonical, RECEIPT_FILENAME), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const bytes = Buffer.from(JSON.stringify(receipt));
    ledger?.trackFile(path.join(canonical, RECEIPT_FILENAME), await handle.stat({ bigint: true }),
      { digest: digest(bytes), bytes: bytes.length });
    await handle.writeFile(bytes);
    await handle.sync();
  }
  finally { await handle.close(); }
  return receipt;
}

export async function readPortableReceiveReceipt(root: string, recipientProjectId: string, sha256: string, forRepair = false) {
  const canonical = await canonicalDirectory(root);
  const receipt = ReceiveReceiptSchema.parse(JSON.parse((await readPortableFile(canonical, [RECEIPT_FILENAME], MAX_PACKAGE_BYTES)).toString('utf8')));
  const allowed = new Set(forRepair ? receipt.missingStructures : undefined);
  const base = await readVerifiedSeal(path.join(canonical, PACKAGE_FILENAME), sha256, allowed.size ? true : undefined);
  for (const id of base.missingStructures) if (!allowed.has(id)) throw denied();
  if (receipt.recipientProjectId !== recipientProjectId || receipt.sha256 !== sha256 ||
      receipt.originProjectId !== base.originProjectId || receipt.sealedProjectId !== base.sealedProjectId ||
      receipt.sourceRevision !== base.revision) throw denied();
  return { receipt, base };
}

type PortableContent = Awaited<ReturnType<typeof readPortableProjectSeal>>;

function selectedManagedAsset(seal: PortableContent, assetId: string) {
  const asset = seal.project.assets.find(row => row.id === assetId);
  const item = asset && seal.managed.get(asset.relativePath.replace(/\\/gu, '/'));
  if (!asset || !item) throw denied();
  return { asset, item };
}

/** Independent of operation credentials: a caller selects a sealed asset and
 * an exact bounded byte range. Never trust a package path to name other files. */
export async function readPortableManagedAssetChunk(packagePath: string, sha256: string, assetId: string,
  byteOffset = 0, byteLimit = MAX_OBSERVATION_FRAME_CHUNK_BYTES) {
  const seal = await readPortableProjectSeal(packagePath, sha256, true);
  if (!seal.splitManifest || !Number.isSafeInteger(byteOffset) || byteOffset < 0 ||
      !Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > MAX_OBSERVATION_FRAME_CHUNK_BYTES) throw denied();
  const sidecar = seal.structures.find(dep => dep.sha256 === assetId);
  const item = sidecar ? { relativePath: 'structures/' + sidecar.sha256 + '.json', byteCount: sidecar.length, sha256: sidecar.sha256 }
    : selectedManagedAsset(seal, assetId).item;
  const parent = await canonicalDirectory(path.dirname(packagePath));
  const read = await scanPortableFile(parent, sidecar ? item.relativePath.split('/') : portableParts(item.relativePath), item.byteCount, { offset: byteOffset, limit: byteLimit });
  if (read.byteCount !== item.byteCount || read.sha256 !== item.sha256 || !read.selected) throw denied();
  const next = byteOffset + read.selected.length;
  return { kind: 'project-managed-asset', assetId, sha256: item.sha256, packageSha256: sha256,
    originProjectId: seal.originProjectId, sealedProjectId: seal.sealedProjectId, byteOffset,
    byteCount: read.selected.length, totalBytes: item.byteCount, nextOffset: next < item.byteCount ? next : null,
    chunkBase64: read.selected.toString('base64') };
}

type AssetState = 'verified' | 'missing' | 'missing-or-changed';

type ManagedRead = { state: AssetState; sha256?: string; byteCount?: number };

/** A single receipt shares the same bounded read for a file across all catalog
 * IDs, progress units and its dependency page. A damaged oversize file cannot
 * consume the byte budget of an unrelated declared file. */
export async function createPortableManagedReadCache(root: string, base: PortableContent) {
  const canonical = await canonicalDirectory(root);
  const reads = new Map<string, ManagedRead>();
  let remaining = base.splitManifest ? MAX_DETACHED_TOTAL_BYTES : MAX_PACKAGE_BYTES;
  return async (item: ManagedAsset): Promise<ManagedRead> => {
    if (!reads.has(item.relativePath)) {
      try {
        const read = await scanPortableFile(canonical, portableParts(item.relativePath), Math.min(remaining, item.byteCount));
        remaining -= read.byteCount;
        reads.set(item.relativePath, { state: 'verified', sha256: read.sha256, byteCount: read.byteCount });
      } catch (error) {
        reads.set(item.relativePath, { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'missing-or-changed' });
      }
    }
    return reads.get(item.relativePath)!;
  };
}
type ManagedReadCache = Awaited<ReturnType<typeof createPortableManagedReadCache>>;

export async function verifyPortableClaimTarget(root: string, project: Project, sha256: string, sourceOperationId: string, sourceUnitId: string) {
  const { receipt, base } = await readPortableReceiveReceipt(root, project.id, sha256);
  if (project.id === receipt.originProjectId || project.id === receipt.sealedProjectId)
    throw Error('A target claim requires a distinct native receiving Project identity.');
  const progress = base.progress;
  const source = progress?.units.find(unit => unit.id === sourceUnitId);
  if (!progress || progress.operationId !== sourceOperationId || progress.sourceStatus !== 'stopped' ||
      !source || source.state !== 'unstarted' || !source.continuation || source.original || source.sourceBlocker ||
      (source.continuation.kind === 'numeric-root-key' ? source.dependsOn.length > 0 :
        source.dependsOn.length !== 1 || source.dependsOn[0] !== source.continuation.producer.unitId ||
          (source.continuation.producer.property === source.continuation.property && source.continuation.producer.timeMs === source.continuation.timeMs) ||
          !progress.units.some(row => row.id === source.dependsOn[0] && row.state === 'verified' && row.dependsOn.length === 0)))
    throw Error('The retained source receipt contains no proved unstarted native root-key unit.');
  const revision = portableRootKeyRevision(source.continuation);
  const scope = portableRootKeyScope(project, revision);
  if (!scope || scope.assetId !== source.continuation.assetId || scope.scopeDigest !== source.continuation.scopeDigest || !portableRootKeyProducerMatches(project, source.continuation))
    throw Error('The receiving Shot or its selected scope changed.');
  const cache = await createPortableManagedReadCache(root, base);
  for (const assetId of source.assetIds) {
    const original = selectedManagedAsset(base, assetId);
    const local = project.assets.find(row => row.id === assetId);
    if (!local || local.relativePath !== original.asset.relativePath) throw Error('A selected dependency changed.');
    const proof = await cache(original.item);
    if (proof.state !== 'verified' || proof.sha256 !== original.item.sha256 || proof.byteCount !== original.item.byteCount ||
        (local.sha256 && local.sha256 !== proof.sha256)) throw Error('A selected managed dependency is missing or changed.');
  }
  const origin: PortableClaimOrigin = { sourceOperationId, sourceUnitId, originProjectId: receipt.originProjectId,
    packageSha256: sha256, planDigest: progress.planDigest, checkpointDigest: progress.checkpointDigest, sourceRevision: progress.sourceRevision };
  return { operationId: portableTargetOperationId(project.id, sourceOperationId, sourceUnitId),
    origin, unit: { id: sourceUnitId, revise: revision }, baselineDigest: source.continuation.baselineDigest };
}

/** The caller's selected page refers to catalog IDs, never arbitrary paths. */
export function portableManagedManifestPage(seal: PortableContent, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw denied();
  const assets = seal.project.assets.slice(offset, offset + 64).map(({ id: assetId, name }) => {
    const { item } = selectedManagedAsset(seal, assetId);
    return { assetId, name, byteCount: item.byteCount, sha256: item.sha256 };
  });
  const locations = new Map<string, Set<string>>();
  const addLocation = (sha: string, label: string) => {
    const list = locations.get(sha) ?? new Set<string>();
    list.add(label);
    locations.set(sha, list);
  };
  if (seal.missingStructures.size) {
    for (const { location, sha256 } of missingGraphicOverrides(seal.project)) {
      addLocation(sha256, location);
    }
    for (const animation of seal.project.animations) {
      if ('missingStructureFile' in animation && animation.missingStructureFile)
        for (const label of missingGraphicUses(seal.project, animation.id)) addLocation(animation.missingStructureFile.sha256, label);
    }
  }
  const structures = seal.structures.slice(offset, offset + 64).map(({ sha256, length }) => ({ sha256, byteCount: length,
    ...(seal.missingStructures.has(sha256) && { missing: true, location: [...locations.get(sha256) ?? []].join('、') }) }));
  return { assets, assetTotal: seal.project.assets.length,
    ...(seal.structures.length > 0 && { structures, structureTotal: seal.structures.length }),
    nextAssetOffset: offset + 64 < Math.max(seal.project.assets.length, seal.structures.length) ? offset + 64 : null };
}

export async function inspectPortableManagedPage(root: string, current: Project, base: PortableContent, offset = 0, cache?: ManagedReadCache) {
  const page = portableManagedManifestPage(base, offset);
  const read = cache ?? await createPortableManagedReadCache(root, base);
  const assets = [];
  for (const row of page.assets) {
    const { asset, item } = selectedManagedAsset(base, row.assetId);
    const local = current.assets.find(candidate => candidate.id === row.assetId);
    let state: AssetState = 'missing-or-changed';
    if (local && local.relativePath === asset.relativePath) {
      const proof = await read(item);
      state = proof.state !== 'verified' ? proof.state
        : proof.sha256 === item.sha256 && proof.byteCount === item.byteCount && (!local.sha256 || local.sha256 === item.sha256)
          ? 'verified' : 'missing-or-changed';
    }
    assets.push({ ...row, state });
  }
  return { ...page, assets };
}

/** Missing-only delivery to an exact retained receiver/managed file. The
 * original sealed asset and latest saved catalog must still agree. No target
 * filename is supplied by the caller; an existing file is never replaced.
 * The source file may be assembled from verified source chunks offline. */
async function prepareAssetParent(canonical: string, parts: string[], ledger?: OwnedTreeLedger) {
  let parent = canonical;
  // Validate each existing ancestor before creating the next. Never traverse
  // a redirected asset directory, including on platforms without O_NOFOLLOW.
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    try {
      await mkdir(parent);
      ledger?.trackDirectory(parent, pinOwnedDirectory(parent));
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const info = await lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink() || key(await realpath(parent)) !== key(parent)) throw denied();
  }
  return parent;
}

/** Inspect only paths named by the authenticated manifest. Recheck bytes while copying. */
export async function portableDelivery(packagePath: string, seal: PortableContent) {
  const files: ManagedAsset[] = seal.splitManifest ? [] : [...seal.managed.values()];
  const source = path.dirname(packagePath);
  if (seal.splitManifest && seal.managed.size) {
    const read = await createPortableManagedReadCache(source, seal);
    for (const item of seal.managed.values()) {
      const actual = await read(item);
      if (actual.state === 'missing') continue;
      if (actual.sha256 !== item.sha256 || actual.byteCount !== item.byteCount) throw denied();
      files.push(item);
    }
  }
  return {
    missingManagedFiles: seal.managed.size - files.length + seal.missingStructures.size,
    async copyMedia(destination: string, ledger: OwnedTreeLedger) {
      if (!files.length) return;
      const root = await canonicalDirectory(source);
      const target = await canonicalDirectory(destination);
      for (const item of files) {
        const parts = portableParts(item.relativePath);
        await prepareAssetParent(target, parts, ledger);
        const file = path.join(target, ...parts);
        const output = await open(file, 'wx');
        try {
          ledger.trackFile(file, await output.stat({ bigint: true }), { digest: item.sha256, bytes: item.byteCount });
          const embedded = seal.entries.get(item.relativePath);
          if (embedded) await output.writeFile(embedded);
          else {
            const actual = await scanPortableFile(root, parts, item.byteCount, undefined, output);
            if (actual.sha256 !== item.sha256 || actual.byteCount !== item.byteCount) throw denied();
          }
        } finally { await output.close(); }
        ledger.finalizeFile(file, selectedSourceVersion(await lstat(file, { bigint: true })));
      }
    },
  };
}

export async function restorePortableManagedAsset(root: string, current: Project, base: PortableContent,
  assetId: string, assetFile: string, guard: () => Promise<void>, assertIdle: () => void) {
  if (!base.splitManifest || !path.isAbsolute(assetFile)) throw denied();
  const sidecar = base.structures.find(dep => dep.sha256 === assetId);
  let item: ManagedAsset;
  if (sidecar) {
    if (!base.missingStructures.has(assetId)) throw denied();
    const { separateProject } = await import('./project-structure-files');
    const currentSplit = separateProject(current);
    if (currentSplit.files.has(assetId) || !currentSplit.manifest.structureFiles.dependencies.some(dep =>
      dep.sha256 === assetId && dep.length === sidecar.length)) throw denied();
    item = { relativePath: 'structures/' + assetId + '.json', sha256: assetId, byteCount: sidecar.length };
  } else {
    const selected = selectedManagedAsset(base, assetId);
    const { asset } = selected;
    item = selected.item;
    const local = current.assets.find(row => row.id === assetId);
    if (!local || local.relativePath !== asset.relativePath || (local.sha256 && local.sha256 !== item.sha256) ||
        current.assets.some(row => key(row.relativePath.replace(/\\/gu, '/')) === key(item.relativePath) &&
          (!base.project.assets.some(original => original.id === row.id && original.relativePath === row.relativePath) ||
            (row.sha256 && row.sha256 !== item.sha256)))) throw denied();
  }
  await guard();
  const canonical = await canonicalDirectory(root);
  const parts = sidecar ? ['structures', assetId + '.json'] : portableParts(item.relativePath);
  const parent = await prepareAssetParent(canonical, parts);
  const directoryIdentity = (stat: BigIntStats) => stat.isDirectory() && !stat.isSymbolicLink() && stat.ino !== 0n
    ? [stat.dev, stat.ino, stat.birthtimeNs].join(':') : undefined;
  const parentIdentity = directoryIdentity(await lstat(parent, { bigint: true }));
  const assertParent = async () => {
    if (!parentIdentity || directoryIdentity(await lstat(parent, { bigint: true })) !== parentIdentity ||
        key(await realpath(parent)) !== key(parent)) throw denied();
  };
  await assertParent();
  const destination = path.join(canonical, ...parts);
  try {
    await lstat(destination);
    const present = await scanPortableFile(canonical, parts, item.byteCount);
    if (present.sha256 !== item.sha256 || present.byteCount !== item.byteCount) throw denied();
    return { assetId, sha256: item.sha256, byteCount: item.byteCount, status: 'already-verified', authorization: 'not-established' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const sourceParent = await canonicalDirectory(path.dirname(assetFile));
  const temporary = path.join(parent, '.portable-dependency-' + randomUUID() + '.tmp');
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  const owned = await handle.stat({ bigint: true });
  // Match the established no-overwrite native hard-link publication pattern.
  const owns = (stat: BigIntStats) => owned.ino !== 0n && stat.isFile() && stat.dev === owned.dev && stat.ino === owned.ino && stat.birthtimeNs === owned.birthtimeNs;
  try {
    try {
      await assertParent();
      if (!owns(await lstat(temporary, { bigint: true }))) throw denied();
      const read = await scanPortableFile(sourceParent, [path.basename(assetFile)], item.byteCount, undefined, handle);
      if (read.sha256 !== item.sha256 || read.byteCount !== item.byteCount) throw denied();
      await handle.sync();
    } finally { await handle.close(); }
    // The sender supplied the digest too. Check the actual drawing against
    // both manifests before publishing a previously unseen structure.
    if (sidecar) {
      const { separateProject, hydrateProjectFile } = await import('./project-structure-files');
      const bytes = await readPortableFile(canonical, ['structures', path.basename(temporary)], item.byteCount);
      for (const draft of [base.project, current]) {
        const candidate = await hydrateProjectFile(canonical, separateProject(draft).manifest, new Set<string>(), { sha256: assetId, bytes });
        assertPortable(ProjectSchema.parse(candidate), true);
      }
    }
    await guard();
    await assertParent();
    if (!owns(await lstat(temporary, { bigint: true }))) throw denied();
    const verified = await scanPortableFile(parent, [path.basename(temporary)], item.byteCount);
    if (verified.sha256 !== item.sha256 || verified.byteCount !== item.byteCount) throw denied();
    // The final checks and exclusive publication share one Main event-loop
    // turn, so a renderer track/open request cannot interleave between them.
    // Portable Node has no Windows openat/linkat-by-handle equivalent; an
    // adversarial outside process racing directory renames is not a supported
    // publication environment. Recheck the exact owned path before/after and
    // fail closed on mismatch, never unlink an uncertain target.
    const assertParentSync = () => {
      if (!parentIdentity || directoryIdentity(lstatSync(parent, { bigint: true })) !== parentIdentity ||
          key(realpathSync.native(parent)) !== key(parent)) throw denied();
    };
    assertIdle();
    assertParentSync();
    if (identity(lstatSync(temporary, { bigint: true })) !== verified.fileIdentity) throw denied();
    linkSync(temporary, destination);
    assertParentSync();
    if (!owns(lstatSync(destination, { bigint: true }))) throw denied();
  } finally {
    // Never remove a pathname whose file identity is no longer ours.
    try { await assertParent(); if (owns(await lstat(temporary, { bigint: true }))) await unlink(temporary); }
    catch { /* No uncertain-path deletion. */ }
  }
  const result = await scanPortableFile(canonical, parts, item.byteCount);
  if (result.sha256 !== item.sha256 || result.byteCount !== item.byteCount) throw denied();
  return { assetId, sha256: item.sha256, byteCount: item.byteCount, status: 'restored-missing', authorization: 'not-established' };
}

export async function comparePortableDependencies(root: string, current: Project, base: PortableContent, late: PortableContent,
  shotOffset = 0, assetOffset = 0) {
  const canonical = await canonicalDirectory(root);
  if (late.originProjectId !== base.originProjectId || late.revision <= base.revision) throw denied();
  // Actual managed bytes, with one shared bounded read budget. Unknown media
  // stays unknown; a project metadata SHA never stands in for current bytes.
  let remaining = base.splitManifest || late.splitManifest ? MAX_DETACHED_TOTAL_BYTES : MAX_PACKAGE_BYTES;
  const reads = new Map<string, string | undefined>();
  const assetBytes = async (asset: Project['assets'][number] | undefined) => {
    if (!asset) return null;
    const relative = asset.relativePath.replace(/\\/gu, '/');
    if (!reads.has(relative)) {
      try {
        const read = await scanPortableFile(canonical, portableParts(relative), Math.min(remaining, MAX_DETACHED_ASSET_BYTES));
        remaining -= read.byteCount;
        reads.set(relative, read.sha256);
      } catch { reads.set(relative, undefined); }
    }
    const value = reads.get(relative);
    return asset.sha256 && asset.sha256 !== value ? undefined : value;
  };
  const sealedAsset = (seal: typeof base, asset: Project['assets'][number] | undefined) => {
    if (!asset) return null;
    return seal.managed.get(asset.relativePath.replace(/\\/gu, '/'))?.sha256;
  };
  const status = (before: unknown, local: unknown, incoming: unknown) =>
    local === undefined || incoming === undefined || before === undefined ? 'unknown' :
      local === before && incoming === before ? 'unchanged' :
      local === incoming ? 'same-change' : local === before ? 'source-only' : incoming === before ? 'local-only' : 'conflict';
  const ids = <T extends { id: string }>(a: readonly T[], b: readonly T[], c: readonly T[]) =>
    [...new Set([...a, ...b, ...c].map(row => row.id))];
  const shotIds = ids(base.project.shots, current.shots, late.project.shots);
  const assetIds = ids(base.project.assets, current.assets, late.project.assets);
  const page = 64;
  const shots = shotIds.slice(shotOffset, shotOffset + page).map(shotId => {
    const shot = (project: Project) => stableReceiptJson(project.shots.find(row => row.id === shotId) ?? null);
    return { shotId, status: status(shot(base.project), shot(current), shot(late.project)) };
  });
  const assets = [];
  for (const assetId of assetIds.slice(assetOffset, assetOffset + page)) {
    const asset = (project: Project) => project.assets.find(row => row.id === assetId);
    const before = sealedAsset(base, asset(base.project)), local = await assetBytes(asset(current)), incoming = sealedAsset(late, asset(late.project));
    assets.push({ assetId, status: status(before, local, incoming) });
  }
  const sourceProgressComparison = base.progress && late.progress && base.progress.operationId === late.progress.operationId &&
      base.progress.planDigest === late.progress.planDigest &&
      stableReceiptJson(base.progress.units.map(({ id, dependsOn }) => ({ id, dependsOn }))) ===
      stableReceiptJson(late.progress.units.map(({ id, dependsOn }) => ({ id, dependsOn }))) ? {
      operationId: base.progress.operationId, baseCheckpointDigest: base.progress.checkpointDigest,
      lateCheckpointDigest: late.progress.checkpointDigest, units: base.progress.units.map(unit => ({
        id: unit.id, baseState: unit.state,
        lateState: late.progress!.units.find(candidate => candidate.id === unit.id)?.state ?? 'unknown',
      })), applied: false, authorization: 'not-established',
    } : undefined;
  return { shots, assets, ...(sourceProgressComparison && { sourceProgressComparison }), sourceRevision: late.revision, shotTotal: shotIds.length, assetTotal: assetIds.length,
    nextShotOffset: shotOffset + shots.length < shotIds.length ? shotOffset + shots.length : null,
    nextAssetOffset: assetOffset + assets.length < assetIds.length ? assetOffset + assets.length : null, applied: false, authorization: 'not-established',
    scope: 'saved-shot-data-and-managed-asset-bytes', wholeProjectEquivalent: false,
    ...(base.splitManifest && { baselineMediaEvidence: 'sealed-manifest-digest-only' }),
    ...(late.splitManifest && { incomingMediaEvidence: 'sealed-manifest-digest-only' }) };
}

/** Independently recheck only the explicitly evidenced managed asset bindings.
 * This is not a complete dependency closure or permission to resume a plan. */
export async function inspectPortableProgress(root: string, current: Project, base: PortableContent, cache?: ManagedReadCache) {
  const progress = base.progress;
  if (!progress) return undefined;
  const read = cache ?? await createPortableManagedReadCache(root, base);
  const assetStates = new Map<string, 'verified' | 'missing-or-changed'>();
  for (const id of new Set(progress.units.flatMap(unit => unit.assetIds))) {
    const asset = current.assets.find(row => row.id === id);
    const original = base.project.assets.find(row => row.id === id);
    const expected = original && base.managed.get(original.relativePath.replace(/\\/gu, '/'));
    let verified = false;
    if (asset && original && expected && asset.relativePath === original.relativePath) {
      const proof = await read(expected);
      verified = proof.state === 'verified' && proof.byteCount === expected.byteCount && proof.sha256 === expected.sha256 &&
        (!asset.sha256 || proof.sha256 === asset.sha256);
    }
    assetStates.set(id, verified ? 'verified' : 'missing-or-changed');
  }
  return { ...progress, evidenceScope: 'source-recovery-receipt-and-selected-managed-asset-bindings',
    sourceEvidence: 'package-bound-source-recovery-only', authorization: 'not-established',
    units: progress.units.map(unit => ({
      ...unit, ...(unit.continuation && { targetClaim: {
        operationId: portableTargetOperationId(current.id, progress.operationId, unit.id),
        status: 'target-claim-state-not-checked', next: 'query-target-or-explicitly-claim-unit',
      } }), managedAssets: unit.assetIds.map(assetId => ({ assetId, state: assetStates.get(assetId)! })),
      blockedByManagedAssets: unit.assetIds.filter(id => assetStates.get(id) !== 'verified'),
      next: unit.state === 'unknown' ? 'query-original-owner-only' : unit.state !== 'unstarted' ? 'review-source-receipt-only'
        : unit.assetIds.some(id => assetStates.get(id) !== 'verified') ? 'restore-selected-managed-dependency'
          : unit.sourceBlocker ? 'resolve-original-dependency' : 'explicit-target-authorization-required',
    })),
  };
}
