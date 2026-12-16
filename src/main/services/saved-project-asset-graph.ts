import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Project } from '../../domain/models';
import { indexProjectAssetReferences } from '../../domain/validators/referenceScanner';
import { AssetReferenceSchema } from '../../shared/asset-delete-api';
import { writeDurableJsonFile } from './fla-commit-primitives';

const MAX_BYTES = 512 * 1024;
const MAX_PROJECTS = 4;
const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_INDEXED_ASSETS = 4_096;
const MAX_EDGES_PER_ASSET = 4_096;
const VERSION = 1;

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const edgeSchema = AssetReferenceSchema.pick({ kind: true, path: true });
const entrySchema = z.tuple([z.uuid(), z.array(edgeSchema).max(MAX_EDGES_PER_ASSET)]);
const graphSchema = z.strictObject({
  key: digest,
  checksum: digest,
  entries: z.array(entrySchema).max(MAX_INDEXED_ASSETS),
});
const storeSchema = z.strictObject({
  version: z.literal(VERSION),
  graphs: z.array(graphSchema).max(MAX_PROJECTS),
});
type Edge = z.infer<typeof edgeSchema>;
type GraphEntry = z.infer<typeof entrySchema>;
type StoredGraph = z.infer<typeof graphSchema>;

function updateDigest(hash: ReturnType<typeof createHash>, value: string, bytes: number): void {
  hash.update(String(bytes)).update(':').update(value);
}

/**
 * Bind only to inputs the canonical reference scanner can read. A version
 * change, relink, retained edge or external same-size edit must miss. No
 * source media is read or hashed, and oversized Projects take the live path.
 */
function graphKey(root: string, project: Project): string | undefined {
  const hash = createHash('sha256');
  const key = JSON.stringify([VERSION, root, project.id, project.schemaVersion]);
  updateDigest(hash, key, Buffer.byteLength(key, 'utf8'));
  let bytes = 0;
  for (const rows of [
    project.assets, project.animations, project.characters, project.shots,
    project.shotTemplates ?? [], project.sharedScenes ?? [],
  ]) {
    const encoded = JSON.stringify(rows);
    const length = Buffer.byteLength(encoded, 'utf8');
    bytes += length;
    if (bytes > MAX_SOURCE_BYTES) return undefined;
    updateDigest(hash, encoded, length);
  }
  return hash.digest('hex');
}

function checksum(key: string, entries: GraphEntry[]): string {
  const edges = entries.map(([id, rows]) => [id, rows.map(row => [row.kind, row.path])]);
  return createHash('sha256').update(key).update(JSON.stringify(edges)).digest('hex');
}

/**
 * App-private disposable projection for read-only saved-episode queries.
 * Never a project source, permission grant, write guard or deletion proof.
 */
export function createSavedProjectAssetGraph(userData: string) {
  const filename = path.join(userData, 'saved-project-asset-graph-v1.json');
  const graphs = new Map<string, StoredGraph>();
  let loaded: Promise<void> | undefined;
  let writeTail = Promise.resolve();

  async function load(): Promise<void> {
    try {
      const before = await lstat(filename);
      if (!before.isFile() || before.size > MAX_BYTES) return;
      const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const actual = await file.stat();
        if (!actual.isFile() || actual.size > MAX_BYTES || before.ino !== actual.ino || before.dev !== actual.dev) return;
        const data = Buffer.alloc(actual.size + 1);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== actual.size) return;
        const result = storeSchema.parse(JSON.parse(data.subarray(0, offset).toString('utf8')));
        for (const graph of result.graphs) {
          if (graph.checksum === checksum(graph.key, graph.entries) &&
            new Set(graph.entries.map(([id]) => id)).size === graph.entries.length) graphs.set(graph.key, graph);
        }
      } finally { await file.close(); }
    } catch {
      // Missing, obsolete, damaged or unavailable derived cache is rebuilt.
    }
  }

  async function read(root: string, project: Project): Promise<{
    edges: ReadonlyMap<string, readonly Edge[]>;
    indexMode: 'saved-content-hit' | 'live-derived';
  }> {
    const key = graphKey(root, project);
    if (key) {
      await (loaded ??= load());
      const cached = graphs.get(key);
      if (cached) {
        graphs.delete(key);
        graphs.set(key, cached);
        return { edges: new Map(cached.entries), indexMode: 'saved-content-hit' };
      }
    }

    const knownAssets = new Set(project.assets.map(asset => asset.id));
    const entries: GraphEntry[] = Array.from(indexProjectAssetReferences(project), ([id, edges]) =>
      [id, edges.map(({ path, kind }) => ({ path, kind }))]);
    const result = { edges: new Map(entries), indexMode: 'live-derived' as const };
    // Do not retain labels (which can include dialogue), source paths, a
    // Project snapshot or unrecognized IDs in the app cache.
    if (!key || entries.length > MAX_INDEXED_ASSETS ||
        entries.some(([id, edges]) => !knownAssets.has(id) || edges.length > MAX_EDGES_PER_ASSET)) return result;
    if (!z.array(entrySchema).safeParse(entries).success) return result;
    const candidate = { key, checksum: checksum(key, entries), entries };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > MAX_BYTES - 100) return result;
    graphs.set(key, candidate);
    while (graphs.size > MAX_PROJECTS ||
      Buffer.byteLength(JSON.stringify({ version: VERSION, graphs: [...graphs.values()] }), 'utf8') > MAX_BYTES - 1) {
      graphs.delete(graphs.keys().next().value!);
    }
    const updated = { version: VERSION, graphs: [...graphs.values()] };
    writeTail = writeTail.then(() => writeDurableJsonFile(updated, {
      targetPath: filename,
      temporaryPath: path.join(userData, `.saved-project-asset-graph-${randomUUID()}.tmp`),
      maxBytes: MAX_BYTES,
      label: 'Saved Project asset graph',
    })).catch(() => undefined);
    await writeTail;
    return result;
  }

  return { read };
}
