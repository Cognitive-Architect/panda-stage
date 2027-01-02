import { randomUUID } from 'node:crypto';
import {
  type BrowserWindow,
} from 'electron';
import {
  type RecentProjectsError,
  type RecentProjectsListResponse,
  type RecentProjectsOpenResponse,
  type RecentProjectsRelocateResponse,
} from '../../shared/recent-projects-api';
import { recentProjectsInvoke } from '../../shared/ipc/invoke/recent-projects';
import {
  ProjectService,
  ProjectServiceError,
} from '../services/ProjectService';
import {
  RecentProjectsService,
  RecentProjectsServiceError,
} from '../services/RecentProjectsService';
import { assertChannelTrustedSender } from './trusted-sender';
import { cleanClosedStructures, CleanupBlocked } from '../services/project-structure-cleanup';
import { createIpcRegistrar } from './registration';

export interface RecentProjectsIpcHandlerDependencies {
  maintenanceIdle?: (root: string, id: string) => boolean;
  getMainWindow: () => BrowserWindow | null;
  projectService: ProjectService;
  recentProjectsService: RecentProjectsService;
  selectProjectDirectory: (
    window: BrowserWindow,
  ) => Promise<string | null>;
}

function errorResponse(
  error: unknown,
  projectRoot: string | null,
): RecentProjectsError {
  if (error instanceof RecentProjectsServiceError) {
    return {
      code: error.code,
      message: error.message,
      projectRoot: error.projectRoot,
    };
  }
  if (error instanceof ProjectServiceError) {
    return {
      code: 'RECENT_PROJECT_RELOCATE_FAILED',
      message: error.message,
      projectRoot,
    };
  }
  return {
    code: 'RECENT_PROJECT_CONFIG_FAILED',
    message: `Recent project operation failed: ${error instanceof Error ? error.message : String(error)}`,
    projectRoot,
  };
}

export function registerRecentProjectsIpcHandlers(
  dependencies: RecentProjectsIpcHandlerDependencies,
): () => void {
  const ipc = createIpcRegistrar();
  let pendingRead: { id: string } | undefined;

  ipc.handle(
    recentProjectsInvoke.list,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recentProjectsInvoke.list.channel,
      );
      const { scope } = recentProjectsInvoke.list.request.parse(rawRequest);
      try {
        return recentProjectsInvoke.list.response.parse({
          ok: true,
          entries: await dependencies.recentProjectsService.list(scope),
        } satisfies RecentProjectsListResponse);
      } catch (error) {
        return recentProjectsInvoke.list.response.parse({
          ok: false,
          error: errorResponse(error, null),
        } satisfies RecentProjectsListResponse);
      }
    },
  );

  ipc.handle(
    recentProjectsInvoke.open,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recentProjectsInvoke.open.channel,
      );
      const request = recentProjectsInvoke.open.request.parse(rawRequest);
      const ticket = request.read;
      const check = () => {
        if (ticket && ticket !== pendingRead) throw new Error('已取消打开工程。');
      };
      try {
        if (ticket?.cancel) {
          if (pendingRead?.id === ticket.id) pendingRead = undefined;
          throw new Error('已取消打开工程。');
        }
        if (!request.mode) pendingRead = ticket;
        // A saved-scene lookup must not run recovery hooks or record a recent
        // open before its exact persisted model has been approved by the caller.
        const document = request.mode === 'verify-copy'
          ? await dependencies.projectService.openProtectedCopy(request.projectRoot, request.expectedProjectId)
          : request.mode === 'read-only'
            ? await dependencies.projectService.openReadOnly(request.projectRoot)
            : ticket ? await dependencies.projectService.open(request.projectRoot, check)
              : await dependencies.projectService.open(request.projectRoot);
        check();
        if (document.project.id !== request.expectedProjectId) {
          throw new RecentProjectsServiceError(
            'RECENT_PROJECT_MISMATCH',
            request.projectRoot,
            'The project at this path no longer matches the recent-project record.',
          );
        }
        if (!request.mode) {
          if (typeof dependencies.recentProjectsService.recordEntry === 'function') {
            await dependencies.recentProjectsService.recordEntry(document);
          } else {
            await dependencies.recentProjectsService.record(document);
          }
        }
        check();
        const offered = request.mode ? undefined : dependencies.projectService.offerOpened?.(document);
        if (offered && offered !== document && offered.openToken) return { ok: true, document: offered } satisfies RecentProjectsOpenResponse;
        return recentProjectsInvoke.open.response.parse({ ok: true, document } satisfies RecentProjectsOpenResponse);
      } catch (error) {
        return recentProjectsInvoke.open.response.parse({
          ok: false,
          error: errorResponse(error, request.projectRoot),
        } satisfies RecentProjectsOpenResponse);
      } finally {
        if (pendingRead === ticket) pendingRead = undefined;
      }
    },
  );

  ipc.handle(
    recentProjectsInvoke.remove,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recentProjectsInvoke.remove.channel,
      );
      const request = recentProjectsInvoke.remove.request.parse(rawRequest);
      try {
        return recentProjectsInvoke.remove.response.parse({
          ok: true,
          entries: await dependencies.recentProjectsService.remove(
            request.projectRoot,
          ),
        } satisfies RecentProjectsListResponse);
      } catch (error) {
        return recentProjectsInvoke.remove.response.parse({
          ok: false,
          error: errorResponse(error, request.projectRoot),
        } satisfies RecentProjectsListResponse);
      }
    },
  );

  ipc.handle(
    recentProjectsInvoke.relocate,
    async (event, rawRequest: unknown) => {
      const window = assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recentProjectsInvoke.relocate.channel,
      );
      const request = recentProjectsInvoke.relocate.request.parse(rawRequest);
      try {
        const selectedRoot =
          await dependencies.selectProjectDirectory(window);
        if (!selectedRoot) {
          return recentProjectsInvoke.relocate.response.parse({
            ok: true,
            status: 'cancelled',
          } satisfies RecentProjectsRelocateResponse);
        }
        const document =
          await dependencies.projectService.open(selectedRoot);
        const entries = await dependencies.recentProjectsService.relocate(
          request.projectRoot,
          document,
        );
        return recentProjectsInvoke.relocate.response.parse({
          ok: true,
          status: 'relocated',
          document,
          entries,
        } satisfies RecentProjectsRelocateResponse);
      } catch (error) {
        return recentProjectsInvoke.relocate.response.parse({
          ok: false,
          error: errorResponse(error, request.projectRoot),
        } satisfies RecentProjectsRelocateResponse);
      }
    },
  );

  const cleanup = recentProjectsInvoke.cleanup;
  let pending: { approval: string; fingerprint: string; window: BrowserWindow } | undefined;
  ipc.handle(cleanup, async (event, raw: unknown) => {
    const window = assertChannelTrustedSender(event, dependencies.getMainWindow(), cleanup.channel);
    const { projectRoot, expectedProjectId, approval } = cleanup.request.parse(raw);
    const plan = pending;
    pending = undefined;
    const changed = { removed: null, reason: '工程或可整理内容已变化，请重新检查。' };
    if (approval && (approval !== plan?.approval || plan.window !== window)) return changed;
    try {
      const known = await dependencies.recentProjectsService.list({ projectRoot, projectId: expectedProjectId });
      if (!known.some(row => row.status === 'available' && row.projectRoot === projectRoot && row.projectId === expectedProjectId))
        return changed;
      let preview: { count: number; approval: string } | undefined;
      const removed = await cleanClosedStructures(dependencies.projectService, projectRoot, expectedProjectId,
        () => window === dependencies.getMainWindow() && !window.isDestroyed() &&
          dependencies.maintenanceIdle?.(projectRoot, expectedProjectId) === true,
        async (count, fingerprint) => {
          if (approval) return fingerprint === plan?.fingerprint;
          preview = { count, approval: randomUUID() };
          pending = { approval: preview.approval, fingerprint, window };
          return false;
        });
      if (approval && !removed) return changed;
      return cleanup.response.parse({ removed, plan: preview });
    } catch (error) {
      return { removed: null, reason: error instanceof CleanupBlocked ? error.message :
        '无法核对工程文件或整理结果，请检查目录和读写权限。' };
    }
  });

  return () => {
    ipc.dispose();
  };
}
