/**
 * V2-R1 Static Snapshot — renderer-side adapter (R1-B/C/D/E).
 *
 * Thin wrapper over the preload bridge. The review UI talks to this
 * module instead of touching `window.pandaStage` directly. All payloads
 * are Panda-owned R1 contract objects; the FLA source bytes never cross
 * the renderer boundary here (the Main side owns them).
 */

import type {
  FlaRenderableTargetCatalogResponse,
  FlaRenderableTargetCatalogEntry,
  FlaRenderableTargetCatalogOptions,
  FlaStaticSnapshotCancelRequest,
  FlaStaticSnapshotCancelResponse,
  FlaStaticSnapshotCommitRequest,
  FlaStaticSnapshotCommitResponse,
  FlaStaticSnapshotPreviewRequest,
  FlaStaticSnapshotPreviewResponse,
} from '../../shared/fla-static-snapshot-api';

export interface FlaStaticSnapshotCatalogClient {
  catalog(
    sessionId: string,
    options?: FlaRenderableTargetCatalogOptions,
  ): Promise<FlaRenderableTargetCatalogResponse>;
  preview(request: FlaStaticSnapshotPreviewRequest): Promise<FlaStaticSnapshotPreviewResponse>;
  commit(request: FlaStaticSnapshotCommitRequest): Promise<FlaStaticSnapshotCommitResponse>;
  cancel(request: FlaStaticSnapshotCancelRequest): Promise<FlaStaticSnapshotCancelResponse>;
}

export const flaStaticSnapshotClient: FlaStaticSnapshotCatalogClient = {
  catalog: (sessionId, options = {}) =>
    window.pandaStage.fla.staticSnapshotCatalog({
      format: 'fla-static-snapshot-catalog',
      version: 1,
      sessionId,
      includeAuthoredStates: options.includeAuthoredStates ?? false,
      ...(options.deferChecks ? { deferChecks: true } : {}),
      ...(options.directoryFor ? { directoryFor: options.directoryFor } : {}),
      ...(options.frameSuggestionsFor ? { frameSuggestionsFor: options.frameSuggestionsFor } : {}),
    }),
  preview: (request) => window.pandaStage.fla.staticSnapshotPreview(request),
  commit: (request) => window.pandaStage.fla.staticSnapshotCommit(request),
  cancel: (request) => window.pandaStage.fla.staticSnapshotCancel(request),
};

/** Discover metadata in bounded IPC pages; never request previews during enumeration. */
export async function listFlaRenderableTargets(
  sessionId: string,
  includeAuthoredStates: boolean,
  isCurrent: () => boolean,
): Promise<FlaRenderableTargetCatalogResponse | null> {
  const entries: FlaRenderableTargetCatalogEntry[] = [];
  while (isCurrent()) {
    const response = await flaStaticSnapshotClient.catalog(sessionId, {
      includeAuthoredStates,
      directoryFor: { search: '', offset: entries.length },
    });
    if (!isCurrent()) return null;
    if (!response.ok) return response;
    if (response.sessionId !== sessionId) throw new Error('候选来源已变化。');
    if (!response.directory) return response;
    const { items, hasMore } = response.directory;
    entries.push(...items.map((item) => ({
      ...item, previewSupported: false, isBlank: false, unchecked: true as const,
    })));
    if (!hasMore) return { ...response, entries, summary: `发现 ${entries.length} 个候选` };
    if (!items.length) throw new Error('候选目录没有返回下一页。');
  }
  return null;
}
