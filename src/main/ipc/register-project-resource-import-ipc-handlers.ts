import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { LibraryPsdSource } from '../../shared/asset-import-api';
import { HashService } from '../services/HashService';
import { splitSelectedSourceVersion } from '../services/selected-source-version';
import { resolveLibrarySource } from './desktop-automation-library';
import type { createDesktopAutomationAssetImporter } from './desktop-automation-asset-import';
import { runLibraryOperation, type ResourceLibraryAccess } from './resource-library-access';
import {
  type BrowserWindow,
} from 'electron';
import {
  type ProjectResourceImportError,
} from '../../shared/project-resource-import-api';
import { projectResourceImportInvoke } from '../../shared/ipc/invoke/project-resource-import';
import {
  ProjectResourceImportService,
  ProjectResourceImportServiceError,
} from '../services/ProjectResourceImportService';
import { assertChannelTrustedSender } from './trusted-sender';
import type { FlaSymbolBrowser } from './fla-symbol-browser';
import { createShelfPicker, type ShelfTools } from './arsenal-shelf-picker';
import { createIpcRegistrar } from './registration';
import { ArsenalResultLocationUnavailable } from '../services/arsenal-durable-placements';

export interface ProjectResourceImportIpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  projectResourceImportService: ProjectResourceImportService;
  flaSymbols?: FlaSymbolBrowser;
  importAssets?: ReturnType<typeof createDesktopAutomationAssetImporter>;
  shelfTools?: ShelfTools;
  arsenalCache?: {
    storage: Awaited<ReturnType<typeof import('../services/arsenal-storage').createArsenalStorage>>;
    chooseDirectory(window: BrowserWindow, kind?: 'knowledge' | 'results'): Promise<string | null>;
    confirmClear(window: BrowserWindow): Promise<boolean>;
    confirmInitializeKnowledgeQueue?(window: BrowserWindow): Promise<boolean>;
    confirmRecoverKnowledgeQueue?(window: BrowserWindow): Promise<boolean>;
  };
  resourceLibrary?: ResourceLibraryAccess & { chooseDirectory(window: BrowserWindow): Promise<string | null> };
  selectSourceProjectDirectory: (
    window: BrowserWindow,
  ) => Promise<string | null>;
}

function toImportError(
  error: unknown,
  projectRoot: string,
): ProjectResourceImportError {
  const normalized =
    error instanceof ProjectResourceImportServiceError
      ? error
      : new ProjectResourceImportServiceError(
          'PROJECT_RESOURCE_OPERATION_FAILED',
          projectRoot,
          `跨项目导入失败：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
  return {
    code: normalized.code,
    message: normalized.message,
    projectRoot: normalized.projectRoot,
    ...(normalized.currentProject
      ? { currentProject: normalized.currentProject }
      : {}),
    ...(normalized.currentRevision !== undefined
      ? { currentRevision: normalized.currentRevision }
      : {}),
    ...(normalized.residualPaths.length > 0
      ? { residualPaths: [...normalized.residualPaths] }
      : {}),
  };
}

export function registerProjectResourceImportIpcHandlers(
  dependencies: ProjectResourceImportIpcHandlerDependencies,
) {
  const ipc = createIpcRegistrar();

  const libraryAccess = dependencies.resourceLibrary;
  const picker = dependencies.shelfTools && createShelfPicker(dependencies.shelfTools);
  let chosen: { senderId: number; directory: string; token: string } | undefined;
  if (libraryAccess) {
    const contract = projectResourceImportInvoke.library;
    ipc.handle(contract, async (event, raw: unknown) => {
      const window = assertChannelTrustedSender(event, dependencies.getMainWindow(), contract.channel);
      const request = contract.request.parse(raw);
      try {
        if (request.kind === 'choose' || request.kind === 'resume' || request.kind === 'shelf-open') {
          const prior = chosen;
          if (request.kind === 'shelf-open' && (chosen?.senderId !== event.sender.id || request.libraryToken !== chosen.token))
            throw Error('选集已切换，请重新选择。');
          const directory = request.kind === 'shelf-open' ? picker?.destination(request)
            : request.kind === 'choose' ? await libraryAccess.chooseDirectory(window) : await libraryAccess.library.knownDirectory();
          if (!directory) return contract.response.parse({ status: 'cancelled' });
          let offline = false, resultsUnavailable = false;
          const entries = await libraryAccess.library.list(directory, { includeRetired: true }).catch(async error => {
            if (error instanceof ArsenalResultLocationUnavailable) { resultsUnavailable = true; return []; }
            if (request.kind !== 'resume' || !dependencies.flaSymbols) throw error;
            const shelf = await dependencies.flaSymbols.read(directory, { kind: 'shelf', action: { type: 'list' } }).catch(() => null);
            if (shelf?.kind !== 'shelf' || !shelf.offline) throw error;
            offline = true;
            return [];
          });
          if (request.kind !== 'choose' && prior !== chosen && directory !== chosen?.directory)
            return contract.response.parse({ status: 'cancelled' });
          if (request.kind !== 'resume') await libraryAccess.library.rememberDirectory(directory).catch(() => undefined);
          if (chosen?.senderId !== event.sender.id || chosen.directory !== directory) {
            picker?.reset();
            if (chosen) dependencies.flaSymbols?.close();
            chosen = { senderId: event.sender.id, directory, token: randomUUID() };
          }
          return contract.response.parse({ status: 'catalog', libraryToken: chosen.token, directoryName: path.basename(directory), entries,
            ...(offline ? { offline: true } : {}), ...(resultsUnavailable ? { resultsUnavailable: true } : {}) });
        }
        if (chosen?.senderId !== event.sender.id || chosen.token !== request.libraryToken)
          throw new Error('资源库窗口已变化，请重新选取目录。');
        if (request.kind === 'arsenal-cache') {
          const cache = dependencies.arsenalCache;
          if (!cache) throw Error('缓存设置服务暂不可用。');
          const current = chosen;
          const { action } = request;
          let directory: string | undefined;
          const kind = action === 'choose-knowledge' || action === 'cancel-knowledge' ? 'knowledge'
            : action === 'choose-results' || action === 'cancel-results' ? 'results' : undefined;
          if (action === 'choose' || action === 'choose-knowledge' || action === 'choose-results') {
            const target = await cache.chooseDirectory(window, kind);
            if (!target || current !== chosen) return contract.response.parse({ status: 'cancelled' });
            directory = target;
          }
          if (action === 'clear' && (!await cache.confirmClear(window) || current !== chosen))
            return contract.response.parse({ status: 'cancelled' });
          if (action === 'status') await cache.storage.resources.refresh(true);
          if (action === 'initialize-knowledge-queue') {
            if (!cache.storage.status(current.directory).knowledgeQueueInitializationAvailable ||
                !await cache.confirmInitializeKnowledgeQueue?.(window) || current !== chosen)
              return contract.response.parse({ status: 'cancelled' });
            await cache.storage.initializeKnowledgeQueue();
          } else if (action === 'recover-knowledge-queue') {
            if (!cache.storage.status(current.directory).knowledgeQueueRecoveryAvailable ||
                !await cache.confirmRecoverKnowledgeQueue?.(window) || current !== chosen)
              return contract.response.parse({ status: 'cancelled' });
            await cache.storage.recoverKnowledgeQueue();
          } else if (kind) await cache.storage.changeDurable(kind, current.directory, directory);
          else if (action !== 'status') await cache.storage.change({ directory, cacheMiB: request.budgetMiB, visualWorkload: request.visualWorkload, visualDevicePreference: request.visualDevicePreference,
            clear: action === 'clear', cancelClear: action === 'cancel-clear' });
          const status = cache.storage.status(current.directory);
          return contract.response.parse({ status: 'arsenal-cache', ...status });
        }
        if (request.kind === 'sequence-import') {
          if (!dependencies.importAssets) throw Error('素材导入服务未就绪。');
          const { scope, imageSequence } = request;
          const result = await dependencies.importAssets(scope.projectRoot, {
            name: 'asset.import', session: { projectId: scope.projectId, instanceId: scope.openInstanceId },
            expectedRevision: scope.baseRevision, paths: [chosen.directory], imageSequence,
          });
          return contract.response.parse({ status: 'media-import', result });
        }
        if (request.kind === 'media-import') {
          if (!dependencies.importAssets) throw Error('素材导入服务未就绪。');
          const current = chosen;
          const { relativePath, sourceVersion, referenceRange, scope } = request;
          const expected = splitSelectedSourceVersion(sourceVersion);
          const selected = await resolveLibrarySource({ root: current.directory, relativePath, expectedSource: expected.metadata,
            referenceRange }, true, new HashService(), new AbortController().signal);
          if (chosen !== current || selected.reason || selected.kind === 'fla' || selected.kind === 'psd' ||
              (expected.digest && expected.digest !== splitSelectedSourceVersion(selected.selectedVersion).digest)) {
            throw Error('来源已变化，请重新选择素材。');
          }
          const result = await dependencies.importAssets(scope.projectRoot, {
            name: 'asset.import', session: { projectId: scope.projectId, instanceId: scope.openInstanceId },
            expectedRevision: scope.baseRevision, paths: [selected.source], expectedSourceVersion: selected.selectedVersion, referenceRange,
            ...(request.videoFrames ? { videoFrames: request.videoFrames } : {}),
            ...(request.videoAudio ? { videoAudio: request.videoAudio } : {}),
          });
          return contract.response.parse({ status: 'media-import', result });
        }
        if (request.kind === 'shelf-transfer') {
          if (!picker) throw Error('选集服务未就绪。');
          return contract.response.parse(await picker.start(window, chosen.directory, () => libraryAccess.chooseDirectory(window), request));
        }
        if (request.kind === 'fla-symbols') {
          if (!dependencies.flaSymbols) throw Error('元件预览服务未就绪。');
          const current = chosen;
          const result = await dependencies.flaSymbols.read(current.directory, request.operation);
          if (current !== chosen || !result) return contract.response.parse({ status: 'cancelled' });
          return contract.response.parse({ status: 'fla-symbols', result });
        }
        const result = await runLibraryOperation(libraryAccess, chosen.directory, request, 'scope' in request ? request.scope : undefined);
        if (request.kind === 'sync' && request.proposalPartId &&
            (chosen?.senderId !== event.sender.id || chosen.token !== request.libraryToken)) {
          throw new Error('资源库窗口已变化，请重新核对画稿。');
        }
        if ('museFrame' in result && result.museFrame) {
          if (chosen?.senderId !== event.sender.id || chosen.token !== request.libraryToken)
            throw new Error('资源库窗口已变化，请重新选取目录。');
          return contract.response.parse({ status: 'muse-frame', image: result.museFrame });
        }
        if ('museHistoryStale' in result && result.museHistoryStale)
          return contract.response.parse({ status: 'muse-history-stale', message: result.museHistoryStale });
        if ('museHistoryUnavailable' in result && result.museHistoryUnavailable)
          return contract.response.parse({ status: 'muse-history-unavailable', message: result.museHistoryUnavailable });
        if ('museOpened' in result && result.museOpened) return contract.response.parse({ status: 'muse-opened' });
        if ('museSearch' in result && result.museSearch) return contract.response.parse({ status: 'muse-search', museSearch: result.museSearch });
        if ('selection' in result && result.selection) return contract.response.parse({ status: 'source', selection: result.selection, sync: result.sync });
        if ('resourcePreview' in result && result.resourcePreview) {
          if (chosen?.senderId !== event.sender.id || chosen.token !== request.libraryToken)
            throw new Error('资源库窗口已变化，请重新核对资源包。');
          return contract.response.parse({ status: 'resource-preview', resourcePreview: result.resourcePreview });
        }
        if ('trialPreview' in result && result.trialPreview) return contract.response.parse({ status: 'trial-preview', trialPreview: result.trialPreview });
        if ('sync' in result && result.sync) return contract.response.parse({ status: 'sync-plan', sync: result.sync, retired: result.retired });
        if ('installation' in result && result.installation) return contract.response.parse({ status: 'installation', installation: result.installation });
        if ('plan' in result && result.plan) return contract.response.parse({ status: 'purge-plan', plan: result.plan });
        if ('purged' in result && result.purged) return contract.response.parse({ status: 'purged', ...result.purged });
        if ('entries' in result) return contract.response.parse({ status: 'catalog', libraryToken: chosen.token, ...result });
        return contract.response.parse({ status: 'entry', entry: result.entry });
      } catch (error) {
        return contract.response.parse({ status: 'error', message: String(error instanceof Error ? error.message : error).slice(0, 1000) });
      }
    });
  }

  ipc.handle(
    projectResourceImportInvoke.chooseSource,
    async (event, rawRequest: unknown) => {
      const window = assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectResourceImportInvoke.chooseSource.channel,
      );
      const request = projectResourceImportInvoke.chooseSource.request.parse(rawRequest);
      try {
        const sourceRoot = await dependencies.selectSourceProjectDirectory(window);
        if (!sourceRoot) {
          return projectResourceImportInvoke.chooseSource.response.parse({
            ok: true,
            status: 'cancelled',
          });
        }
        return await dependencies.projectResourceImportService.selectSourceProject(
          request,
          sourceRoot,
          true,
        );
      } catch (error) {
        return projectResourceImportInvoke.chooseSource.response.parse({
          ok: false,
          error: toImportError(error, request.projectRoot),
        });
      }
    },
  );

  ipc.handle(
    projectResourceImportInvoke.preview,
    (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectResourceImportInvoke.preview.channel,
      );
      const request =
        projectResourceImportInvoke.preview.request.parse(rawRequest);
      try {
        return dependencies.projectResourceImportService.previewImport(request);
      } catch (error) {
        return projectResourceImportInvoke.preview.response.parse({
          ok: false,
          error: toImportError(error, request.projectRoot),
        });
      }
    },
  );

  ipc.handle(
    projectResourceImportInvoke.apply,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectResourceImportInvoke.apply.channel,
      );
      const request = projectResourceImportInvoke.apply.request.parse(rawRequest);
      try {
        const operation =
          await dependencies.projectResourceImportService.importResources(
            request,
          );
        return projectResourceImportInvoke.apply.response.parse({
          ok: true,
          status: 'completed',
          ...operation,
        });
      } catch (error) {
        return projectResourceImportInvoke.apply.response.parse({
          ok: false,
          error: toImportError(error, request.projectRoot),
        });
      }
    },
  );

  const visual = projectResourceImportInvoke.readVisual;
  ipc.handle(visual, async (event, rawRequest: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), visual.channel);
    const request = visual.request.parse(rawRequest);
    try {
      return visual.response.parse(await dependencies.projectResourceImportService.readResourceVisual(request));
    } catch {
      return visual.response.parse({ ok: false, message: '来源预览已失效，请重新选择来源。' });
    }
  });

  const read = projectResourceImportInvoke.readAppearance;
  ipc.handle(read, async (event, raw: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), read.channel);
    const request = read.request.parse(raw);
    try {
      return read.response.parse(await dependencies.projectResourceImportService.readAppearanceImage(request));
    } catch (error) {
      return read.response.parse({ ok: false, error: { code: 'ASSET_CANVAS_IMAGE_READ_FAILED',
        message: error instanceof Error ? error.message : '无法读取换源预览。', assetId: request.assetId } });
    }
  });
  const plan = projectResourceImportInvoke.planAppearance;
  ipc.handle(plan, (event, raw: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), plan.channel);
    return plan.response.parse(dependencies.projectResourceImportService.planExternalAppearance(plan.request.parse(raw)));
  });
  const apply = projectResourceImportInvoke.applyAppearance;
  ipc.handle(apply, async (event, raw: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), apply.channel);
    return apply.response.parse(await dependencies.projectResourceImportService.applyExternalAppearance(apply.request.parse(raw)));
  });

  // Resolve inside Main only, using the same sender and directory as the preview.
  async function resolvePsd(senderId: number, pick: LibraryPsdSource) {
    const current = chosen;
    if (!current || current.senderId !== senderId || current.token !== pick.libraryToken) {
      throw Error('资源库目录已切换，请重新选择画稿。');
    }
    const result = await resolveLibrarySource({ root: current.directory, relativePath: pick.relativePath,
      expectedSource: pick.sourceVersion }, true, new HashService(), new AbortController().signal);
    if (current !== chosen || result.reason || result.kind !== 'psd') throw Error('PSD 画稿已变化，请重新选择。');
    return { sourcePath: result.source, expectedSourceVersion: result.selectedVersion };
  }

  return Object.assign(() => {
    chosen = undefined;
    picker?.reset();
    dependencies.flaSymbols?.close();
    ipc.dispose();
  }, { resolvePsd });
}
