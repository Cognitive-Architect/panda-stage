import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ProjectSchema, type Project } from '../../domain';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';

// A deliberately bounded, self-contained manifest + bytes, not a directory
// reference. No cache, recovery, account credentials or arbitrary files enter.
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const key = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
const identity = (stat: BigIntStats) => stat.isFile() && stat.nlink === 1n
  ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : undefined;
const denied = () => Error('The selected saved copy cannot be sealed safely within the portable package limit.');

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
  const source = await realpath(sourceRoot);
  if (key(source) !== key(path.resolve(sourceRoot))) throw denied();
  const manifest = await readPortableFile(source, ['project.json'], MAX_PACKAGE_BYTES);
  if (stableReceiptJson(ProjectSchema.parse(JSON.parse(manifest.toString('utf8')))) !== stableReceiptJson(origin)) throw denied();
  const canonical = await realpath(root);
  if (key(canonical) !== key(path.resolve(root))) throw denied();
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
