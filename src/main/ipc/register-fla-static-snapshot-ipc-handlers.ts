/**
 * V2-R1 Static Snapshot — IPC handlers (R1-A/B/C/D/E).
 *
 * Issue #287. All handlers use the same trusted-sender boundary as the
 * V1/V1.5 FLA IPC. The renderer only ever sends serialized R1 contract
 * objects; it never sends FLA source bytes. The sandboxed rasterizer
 * window messages (READY / RESULT / ERROR) are routed to the production
 * rasterizer (FlaStaticSnapshotWindowManager) which owns the window.
 */

import { type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { flaInvoke } from '../../shared/ipc/invoke/fla';
import type { FlaStaticSnapshotRenderSession } from '../services/fla-static-snapshot-render-session';
import type { FlaStaticSnapshotCommitService } from '../services/FlaStaticSnapshotCommitService';
import type { FlaStaticSnapshotWindowManager } from '../services/fla-static-snapshot-window-manager';
import { fixedSenderGuard } from './trusted-sender';
import { createIpcRegistrar } from './registration';

const requireTrustedSender = fixedSenderGuard('Untrusted FLA snapshot IPC sender');

export interface FlaStaticSnapshotIpcDependencies {
  getMainWindow: () => BrowserWindow | null;
  renderSession: FlaStaticSnapshotRenderSession;
  commitService: FlaStaticSnapshotCommitService;
  windowManager: FlaStaticSnapshotWindowManager;
}

export function registerFlaStaticSnapshotIpcHandlers(
  dependencies: FlaStaticSnapshotIpcDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  const { getMainWindow, renderSession, commitService, windowManager } = dependencies;

  const catalog = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, getMainWindow());
    let parsed;
    try {
      parsed = flaInvoke.staticSnapshotCatalog.request.parse(rawRequest);
    } catch {
      return flaInvoke.staticSnapshotCatalog.response.parse({
        ok: false,
        error: { code: 'INVALID_REQUEST', message: 'Invalid snapshot catalog request' },
      });
    }
    const result = await renderSession.catalog(parsed.sessionId, {
      includeAuthoredStates: parsed.includeAuthoredStates,
      ...(parsed.deferChecks ? { deferChecks: true } : {}),
      ...(parsed.directoryFor ? { directoryFor: parsed.directoryFor } : {}),
      ...(parsed.frameSuggestionsFor ? { frameSuggestionsFor: parsed.frameSuggestionsFor } : {}),
    });
    if (!result.ok) {
      return flaInvoke.staticSnapshotCatalog.response.parse({
        ok: false,
        error: { code: result.code === 'SESSION_NOT_FOUND' ? 'SESSION_NOT_FOUND' : 'UNKNOWN_ERROR', message: result.message },
      });
    }
    return flaInvoke.staticSnapshotCatalog.response.parse({
      ok: true,
      sessionId: parsed.sessionId,
      entries: result.entries,
      ...(result.directory ? { directory: result.directory } : {}),
      ...(result.frameSuggestions ? { frameSuggestions: result.frameSuggestions } : {}),
      omittedCandidateCount: result.omittedCandidateCount,
      summary: result.summary,
    });
  };

  const preview = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, getMainWindow());
    const response = await renderSession.preview(rawRequest);
    return flaInvoke.staticSnapshotPreview.response.parse(response);
  };

  const commit = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, getMainWindow());
    const response = await commitService.commit(rawRequest);
    return flaInvoke.staticSnapshotCommit.response.parse(response);
  };

  const cancel = async (event: IpcMainInvokeEvent, rawRequest: unknown) => {
    requireTrustedSender(event, getMainWindow());
    return renderSession.cancel(rawRequest);
  };

  // Sandboxed rasterizer window -> Main.
  const onRendererReady = (event: IpcMainEvent) => {
    try {
      windowManager.markReady(event.sender.id);
    } catch (error) {
      console.error('FLA snapshot renderer ready rejected.', error);
    }
  };
  const onRendererResult = (event: IpcMainEvent, payload: unknown) => {
    try {
      windowManager.markResult(event.sender.id, payload);
    } catch (error) {
      console.error('FLA snapshot render result rejected.', error);
    }
  };
  const onRendererError = (event: IpcMainEvent, payload: unknown) => {
    try {
      windowManager.markError(event.sender.id, payload);
    } catch (error) {
      console.error('FLA snapshot render error rejected.', error);
    }
  };

  ipc.handle(flaInvoke.staticSnapshotCatalog, catalog);
  ipc.handle(flaInvoke.staticSnapshotPreview, preview);
  ipc.handle(flaInvoke.staticSnapshotCommit, commit);
  ipc.handle(flaInvoke.staticSnapshotCancel, cancel);
  ipc.on(IPC_CHANNELS.FLA_SNAPSHOT_RENDERER_READY, onRendererReady);
  ipc.on(IPC_CHANNELS.FLA_SNAPSHOT_RENDER_RESULT, onRendererResult);
  ipc.on(IPC_CHANNELS.FLA_SNAPSHOT_RENDER_ERROR, onRendererError);

  return () => {
    ipc.dispose();
  };
}
