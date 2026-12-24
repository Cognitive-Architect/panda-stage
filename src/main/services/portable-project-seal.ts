import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ProjectSchema, type Project } from '../../domain';
import { MAX_OBSERVATION_FRAME_CHUNK_BYTES } from '../../shared/desktop-frame-observation';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';

// A deliberately bounded, self-contained manifest + bytes, not a directory
// reference. No cache, recovery, account credentials or arbitrary files enter.
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
const PACKAGE_FILENAME = 'portable-project-seal.json';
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

function assertPortable(value: unknown): void {
  if (typeof value === 'string' && /^(?:[A-Za-z]:[\\/]|[\\/]|file:)/iu.test(value)) throw denied();
  if (Array.isArray(value)) value.forEach(assertPortable);
  else if (value && typeof value === 'object') Object.values(value).forEach(assertPortable);
}

async function readPortableFile(canonical: string, parts: string[], limit: number) {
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
  let bytes: Buffer;
  try {
    if (identity(await handle.stat({ bigint: true })) !== before) throw denied();
    bytes = Buffer.alloc(Number(stat.size));
    const read = await handle.read(bytes, 0, bytes.length, 0);
    if (read.bytesRead !== bytes.length || identity(await handle.stat({ bigint: true })) !== before) throw denied();
  } finally { await handle.close(); }
  if (identity(await lstat(leaf, { bigint: true })) !== before ||
      key(await realpath(leaf)) !== key(leaf)) throw denied();
  return bytes;
}

/** Called inside the existing native copy transaction, before publication. */
export async function sealPortableProject(root: string, project: Project, sourceRoot: string, origin: Project, revision: number) {
  assertPortable(project);
  const source = await canonicalDirectory(sourceRoot);
  const manifest = await readPortableFile(source, ['project.json'], MAX_PACKAGE_BYTES);
  if (stableReceiptJson(ProjectSchema.parse(JSON.parse(manifest.toString('utf8')))) !== stableReceiptJson(origin)) throw denied();
  const canonical = await canonicalDirectory(root);
  const entries: { relativePath: string; sha256: string; bytesBase64: string }[] = [];
  const paths = new Set<string>();
  let remaining = MAX_PACKAGE_BYTES;
  const append = (relativePath: string, bytes: Buffer) => {
    remaining -= bytes.length;
    if (remaining < 0) throw denied();
    entries.push({ relativePath, sha256: digest(bytes), bytesBase64: bytes.toString('base64') });
  };
  append('project.json', Buffer.from(JSON.stringify(project, null, 2) + '\n'));
  for (const asset of project.assets) {
    const parts = asset.relativePath.split(/[\\/]/u);
    if (parts[0] !== 'assets' || parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' || /[:]/u.test(part))) throw denied();
    const relativePath = parts.join('/');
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
  if (!(await readPortableFile(source, ['project.json'], MAX_PACKAGE_BYTES)).equals(manifest)) throw denied();
  const bytes = Buffer.from(JSON.stringify({ version: 1, kind: 'project-copy', originProjectId: origin.id, revision,
    projectId: project.id, entries }));
  if (bytes.length > MAX_PACKAGE_BYTES) throw denied();
  return { bytes, sha256: digest(bytes) };
}


const PackageSchema = z.strictObject({
  version: z.literal(1), kind: z.literal('project-copy'), originProjectId: z.uuid(),
  revision: z.number().int().nonnegative().safe(), projectId: z.uuid(),
  entries: z.array(z.strictObject({ relativePath: z.string().min(1), sha256: z.hash('sha256'), bytesBase64: z.string() })).min(1),
});
const portableParts = (relativePath: string) => {
  const parts = relativePath.split('/');
  if (parts[0] !== 'assets' || parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' ||
      /[\\:"<>|?*]/u.test(part) || [...part].some(character => character.charCodeAt(0) < 32) || /[. ]$/u.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) throw denied();
  return parts;
};

/** Recipient verifies explicitly chosen immutable local bytes, never a source path
 * supplied by the package. The manifest contains no operation/authorization journal. */
async function readVerifiedSeal(packagePath: string, expectedSha256: string) {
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
  const project = ProjectSchema.parse(JSON.parse(manifest.toString('utf8')));
  assertPortable(project);
  if (project.id !== envelope.projectId) throw denied();
  entries.delete('project.json');
  const expected = new Set<string>();
  for (const asset of project.assets) {
    const relative = asset.relativePath.replace(/\\/gu, '/');
    portableParts(relative);
    const entry = entries.get(relative);
    if (!entry || (asset.sha256 && digest(entry) !== asset.sha256)) throw denied();
    expected.add(relative);
  }
  if (expected.size !== entries.size || [...entries.keys()].some(name => !expected.has(name))) throw denied();
  return { project, entries, originProjectId: envelope.originProjectId, sealedProjectId: envelope.projectId,
    revision: envelope.revision, sha256: expectedSha256, bytes };
}

export async function readPortableProjectSeal(packagePath: string, expectedSha256: string) {
  const { project, entries, originProjectId, sealedProjectId, revision, sha256 } = await readVerifiedSeal(packagePath, expectedSha256);
  return { project, entries, originProjectId, sealedProjectId, revision, sha256 };
}

/** Persist the exact original envelope in the explicitly chosen, newly created
 * copy root. Called inside the native copy transaction; no second copy or
 * caller-selected extra pathname, and no overwrite of an existing file. */
export async function publishPortableProjectSeal(copyRoot: string, seal: { bytes: Buffer; sha256: string }) {
  const canonical = await canonicalDirectory(copyRoot);
  if (digest(seal.bytes) !== seal.sha256 ||
      seal.bytes.length > MAX_PACKAGE_BYTES) throw denied();
  const file = path.join(canonical, PACKAGE_FILENAME);
  const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    await handle.writeFile(seal.bytes);
    await handle.sync();
  } finally { await handle.close(); }
  await readVerifiedSeal(file, seal.sha256);
  return file;
}

/** A later authenticated CLI explicitly selects the file and original digest.
 * Freshly verify the complete bounded envelope before returning any bytes. */
export async function readPortableProjectSealChunk(packagePath: string, sha256: string, byteOffset = 0,
  byteLimit = MAX_OBSERVATION_FRAME_CHUNK_BYTES) {
  const { bytes, originProjectId, sealedProjectId, revision } = await readVerifiedSeal(packagePath, sha256);
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || byteOffset >= bytes.length ||
      !Number.isSafeInteger(byteLimit) || byteLimit < 1 || byteLimit > MAX_OBSERVATION_FRAME_CHUNK_BYTES) throw denied();
  const chunk = bytes.subarray(byteOffset, byteOffset + byteLimit);
  const next = byteOffset + chunk.length;
  return { kind: 'project-package', sha256, originProjectId, sealedProjectId, revision, mimeType: 'application/json',
    byteOffset, byteCount: chunk.length, totalBytes: bytes.length,
    nextOffset: next < bytes.length ? next : null, chunkBase64: chunk.toString('base64') };
}
