import { EpisodeProductionService } from './services/EpisodeProductionService';
import { ProductionCacheManager } from './services/ProductionCacheManager';
import { createProductionAudioStores } from './services/production-audio-stores';
import { AssetFolderRelinkService } from './services/AssetFolderRelinkService';
import { randomUUID } from 'node:crypto';
import { availableParallelism, freemem, tmpdir } from 'node:os';
import { createMuseResourceSearch } from './ipc/muse-resource-search';
import { createRehearsalDraftStore } from './ipc/desktop-automation-rehearsal-drafts';
import { LocalDialogueRecognition } from './services/LocalDialogueRecognition';
import { LocalOnnxRuntimeService } from './services/autorig/LocalOnnxRuntimeService';
import { analyzeReferenceFootContacts } from './services/ReferenceFootContactService';
import { SeriesDeliveryService } from './services/SeriesDeliveryService';
import { SeriesProductionService } from './services/SeriesProductionService';
import {
  app,
  dialog,
  ipcMain,
  nativeImage,
  Menu,
  powerMonitor,
  session,
  safeStorage,
  shell,
  type BrowserWindow,
  type IpcMainEvent,
} from 'electron';
import { lstat, mkdir, readFile, rename, statfs, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { rendererDir } from './runtime-paths';
import { pathToFileURL } from 'node:url';
import { installAssetDisplay, type AssetDisplayProtocol, type BindAssetDisplay } from './services/AssetDisplayProtocol';
import { registerIpcHandlers } from './ipc/register-ipc-handlers';
import type { ExportStartFormalRequest, ExportStartResponse } from '../shared/export-types';
import { createDesktopFrameObservationJobs } from './ipc/desktop-automation-frame-observation';
import { createDesktopExportJobs } from './ipc/desktop-automation-export';
import { createDesktopAutomationSeries } from './ipc/desktop-automation-series';
import { createArsenalMotion } from './ipc/arsenal-motion';
import { createVerifiedRelatedUse, createVerifiedSavedProject } from './ipc/arsenal-related-use';
import { createArsenalShelf } from './ipc/arsenal-shelf';
import { createArsenalStorage } from './services/arsenal-storage';
import { createLibraryVisualSearch } from './ipc/desktop-library-visual';
import { createDesktopLibraryDirectoryIndex } from './ipc/desktop-automation-library-index';
import { registerUnavailableDesktopAutomation, startDesktopAutomation } from './ipc/desktop-automation';
import { registerExportPreparationIpcHandlers } from './ipc/register-export-preparation-ipc-handlers';
import { ExportService, type FullProbeExportResult } from './services/ExportService';
import { ExportVisualCache } from './services/export-still-shot';
import { startVisualReuse } from './services/visual-reuse-startup';
import { FileSystemService } from './services/FileSystemService';
import { FormalOutputNameSeriesService } from './services/FormalOutputNameSeriesService';
import { FFmpegAdapter } from './services/FFmpegAdapter';
import { createActorTextPainter } from './services/actor-static-text';
import { createAnimatedImageReader } from './services/animated-image-reader';
import { HiddenWindowManager } from './windows/hidden-window-manager';
import { createMainWindow } from './windows/main-window';
import { createEpisodeEditorCommands } from './ipc/desktop-automation-worker';
import { prepareEpisodeSession, registerAssetScheme, type StartingEditor } from './windows/start-editor';
import { openRehearsalPlayer } from './windows/rehearsal-player';
import { IPC_CHANNELS } from '../shared/ipc/channels';
import { resolveMediaToolPaths } from './services/production-resources';
import { runPackagedGateA } from './gate-a-runner';
import { registerProjectIpcHandlers } from './ipc/register-project-ipc-handlers';
import { ProjectService } from './services/ProjectService';
import { createDirectorReviewStore } from './ipc/desktop-automation-director';
import { registerRecoveryIpcHandlers } from './ipc/register-recovery-ipc-handlers';
import { AutosaveService } from './services/AutosaveService';
import { RecoveryService } from './services/RecoveryService';
import { RecoveryFileSystemService } from './services/RecoveryFileSystemService';
import { ProjectOperationCoordinator } from './services/ProjectOperationCoordinator';
import { PathService } from './services/PathService';
import { RecentProjectsService } from './services/RecentProjectsService';
import { registerRecentProjectsIpcHandlers } from './ipc/register-recent-projects-ipc-handlers';
import {
  UnsavedCloseController,
  createUnsavedCloseDialogOptions,
  confirmSavedPerformanceIssues,
} from './services/UnsavedCloseController';
import {
  UnsavedCloseGuard,
  promptRendererSyncFailureAction,
} from './windows/unsaved-close-guard';
import { confirmPendingExportWork } from './windows/export-close-confirmation';
import { configureStructureProofs } from './services/project-structure-cleanup';
import { OwnedImageProofs } from './services/owned-image-proofs';
import { AssetImportService } from './services/AssetImportService';
import { createFlaSymbolBrowser } from './ipc/fla-symbol-browser';
import { createDesktopFlaInspectionJobs } from './ipc/desktop-automation-fla';
import { castApprovedTrials } from './services/SeriesApprovedTrialCasting';
import { LocalResourceLibraryService } from './services/LocalResourceLibraryService';
import { runDesktopLibraryOperation, type ResourceLibraryAccess } from './ipc/resource-library-access';
import { createDesktopAutomationResourceSource } from './ipc/desktop-automation-resource-source';
import { createDesktopAutomationAssetImporter } from './ipc/desktop-automation-asset-import';
import { GenesisCompletionService } from './services/GenesisCompletionService';
import { GenesisVisualService } from './services/GenesisVisualService';
import { localImagesBroker } from './services/local-images-broker';
import { GenesisScriptService } from './services/GenesisScriptService';
import { commitGenesisActor } from './services/GenesisActorCreation';
import { declaredMimeTypeForPath } from './services/MediaInspectionService';
import { registerAssetImportIpcHandlers } from './ipc/register-asset-import-ipc-handlers';
import { ProjectResourceImportService } from './services/ProjectResourceImportService';
import { registerProjectResourceImportIpcHandlers } from './ipc/register-project-resource-import-ipc-handlers';
import { CacheService } from './services/CacheService';
import {
  FFmpegThumbnailGenerator,
  NativeImageThumbnailGenerator,
  ThumbnailService,
} from './services/ThumbnailService';
import { AssetMetadataService } from './services/AssetMetadataService';
import { registerAssetMetadataIpcHandlers } from './ipc/register-asset-metadata-ipc-handlers';
import { registerAssetLibraryIpcHandlers } from './ipc/register-asset-library-ipc-handlers';
import { AssetDeleteService } from './services/AssetDeleteService';
import { AssetThumbnailService } from './services/AssetThumbnailService';
import { AssetCanvasImageService } from './services/AssetCanvasImageService';
import { AssetPreviewAudioService } from './services/AssetPreviewAudioService';
import { shouldExposeDevelopmentMenu } from './menu-policy';
import { RendererCloseSynchronizer } from './windows/renderer-close-synchronizer';
import { FlaImportService } from './services/FlaImportService';
import { FlaEmbeddedVideoService } from './services/FlaEmbeddedVideoService';
import { FlaSoundService } from './services/FlaSoundService';
import { registerFlaImportIpcHandlers } from './ipc/register-fla-import-ipc-handlers';
import { FlaAssetCommitService } from './services/FlaAssetCommitService';
import { FlaStaticSnapshotRenderSession } from './services/fla-static-snapshot-render-session';
import { createResvgFlaRasterizer } from './services/fla-resvg-rasterizer';
import { FlaStaticSnapshotWindowManager } from './services/fla-static-snapshot-window-manager';
import { FlaStaticSnapshotCommitService } from './services/FlaStaticSnapshotCommitService';
import { registerFlaStaticSnapshotIpcHandlers } from './ipc/register-fla-static-snapshot-ipc-handlers';
import { registerFlaPartPreviewIpcHandlers } from './ipc/register-fla-part-preview-ipc-handlers';
import { FlaPartPreviewService } from './services/FlaPartPreviewService';
import { FlaCharacterCreateService } from './services/FlaCharacterCreateService';
import { registerFlaCharacterCreateIpcHandlers } from './ipc/register-fla-character-create-ipc-handlers';
import { FlaFrameSequenceService } from './services/fla-frame-sequence-service';
import { FlaFrameSequenceCommitService } from './services/FlaFrameSequenceCommitService';
import { registerFlaFrameSequenceIpcHandlers, renderFlaFrameSequence } from './ipc/register-fla-frame-sequence-ipc-handlers';
import { FlaGraphicInstanceCommitService } from './services/FlaGraphicInstanceCommitService';
import { registerFlaGraphicInstanceIpcHandlers } from './ipc/register-fla-graphic-instance-ipc-handlers';
import { registerAutoRigIpcHandlers } from './ipc/register-autorig-ipc-handlers';
import { AutoRigJobService } from './services/autorig/AutoRigJobService';
import { ExportPreparationService, type ExportPreparationServiceOptions } from './services/ExportPreparationService';
import { deliveryProcessor, derivativeExtension } from './services/delivery-processor';
import { claimQueueProfile, ExportQueue, exportQueueForegroundBlocked } from './services/ExportQueue';
import { ExportQueueStore } from './services/ExportQueueStore';
import {
  ADAPTIVE_IDLE_MEMORY_PAUSE_BYTES,
  ADAPTIVE_IDLE_MEMORY_START_BYTES,
  idleRenderer,
  IdleRenderService,
  LOW_IDLE_DISK_BYTES,
} from './services/IdleRenderService';
import { ArsenalForegroundActivity, bindArsenalForegroundWindowActivity } from './services/ArsenalForegroundActivity';
import { buildRenderableTargetCatalog } from './services/fla-static-snapshot-svg-builder';
import { createFlaStaticSnapshotBitmapMediaLookup } from './services/fla-static-snapshot-media-resolver';

let mainWindow: BrowserWindow | null = null;
let quitting = false;
const arsenalForeground = new ArsenalForegroundActivity();
const hiddenWindowManager = new HiddenWindowManager({
  formalReuseIdleMs: 10 * 60_000,
  canKeepRetake: () =>
    !quitting &&
    process.env.PANDA_STAGE_EXPORT_RETAKE_REUSE !== '0' &&
    arsenalForeground.foregroundWork() !== 'playback' &&
    freemem() > ADAPTIVE_IDLE_MEMORY_START_BYTES,
});
const flaSnapshotWindowManager = new FlaStaticSnapshotWindowManager();
// These managers stay windowless until a fresh movie segment needs them.
// IPC still checks the exact live window and its main frame.
const drawingHelpers = [new HiddenWindowManager(), new HiddenWindowManager()];
const hiddenForSender = (senderId: number) => drawingHelpers.find(
  helper => helper.getWindow()?.webContents.id === senderId,
) ?? hiddenWindowManager;
let exportService: ExportService | null = null;
let frameObservationJobs: ReturnType<typeof createDesktopFrameObservationJobs> | null = null;
let exportPreparationService: ExportPreparationService | null = null;
let productionQueue: ExportQueue | undefined;
let releaseQueueProfile: (() => void) | undefined;
let idleRendering: IdleRenderService | undefined;
function recordForegroundInteraction() {
  idleRendering?.activity();
  arsenalForeground.activity();
}
let exportFileSystem: FileSystemService | null = null;
const formalOutputNameSeries = new FormalOutputNameSeriesService();
let removeIpcHandlers: (() => void) | null = null;
let stopDesktopAutomation: (() => void) | null = null;
let removeExportPreparationIpcHandlers: (() => void) | null = null;
let removeProjectIpcHandlers: (() => void) | null = null;
let removeRecoveryIpcHandlers: (() => void) | null = null;
let removeRecentProjectsIpcHandlers: (() => void) | null = null;
let removeAssetImportIpcHandlers: (() => void) | null = null;
let removeProjectResourceImportIpcHandlers: (() => void) | null = null;
let removeAssetMetadataIpcHandlers: (() => void) | null = null;
let removeAssetLibraryIpcHandlers: (() => void) | null = null;
let removeFlaImportIpcHandlers: (() => void) | null = null;
let autosaveService: AutosaveService | null = null;
let projectService: ProjectService | null = null;
let flaAssetCommitService: FlaAssetCommitService | null = null;
let flaSnapshotRenderSession: FlaStaticSnapshotRenderSession | null = null;
let flaSnapshotCommitService: FlaStaticSnapshotCommitService | null = null;
let removeFlaSnapshotIpcHandlers: (() => void) | null = null;
let flaPartPreviewService: FlaPartPreviewService | null = null;
let removeFlaPartPreviewIpcHandlers: (() => void) | null = null;
let flaCharacterCreateService: FlaCharacterCreateService | null = null;
let removeFlaCharacterCreateIpcHandlers: (() => void) | null = null;
let removeFlaSessionReleaseListener: (() => void) | null = null;
let flaFrameSequenceService: FlaFrameSequenceService | null = null;
let flaFrameSequenceCommitService: FlaFrameSequenceCommitService | null = null;
let removeFlaFrameSequenceIpcHandlers: (() => void) | null = null;
let flaGraphicInstanceCommitService: FlaGraphicInstanceCommitService | null = null;
let flaEmbeddedVideoService: FlaEmbeddedVideoService | null = null;
let assetCanvasImageService: AssetCanvasImageService | null = null;
let displayImage: AssetDisplayProtocol | undefined;

let removeFlaGraphicInstanceIpcHandlers: (() => void) | null = null;
let removeAutoRigIpcHandlers: (() => void) | null = null;
let unsavedCloseController: UnsavedCloseController | null = null;
let unsavedCloseGuard: UnsavedCloseGuard | null = null;
let rendererCloseSynchronizer: RendererCloseSynchronizer | null = null;
let removeNativeCloseSyncListener: (() => void) | null = null;
const flaImportService = new FlaImportService();

function disposeProjectVideoResources(): void {
  displayImage?.clear();
  assetCanvasImageService?.clearActiveReads();
  void flaEmbeddedVideoService?.dispose();
}

async function selectProjectDirectory(
  window: BrowserWindow,
  title: string,
): Promise<string | null> {
  const selection = await dialog.showOpenDialog(window, {
    title,
    buttonLabel: '选择项目文件夹',
    properties: ['openDirectory'],
  });
  return selection.canceled ? null : selection.filePaths[0] ?? null;
}

async function selectFlaSource(window: BrowserWindow): Promise<string | null> {
  const acceptanceSource = process.env.PANDA_STAGE_FLA_ACCEPTANCE_SOURCE?.trim();
  if (acceptanceSource && !app.isPackaged) return acceptanceSource;
  const { response } = await dialog.showMessageBox(window, {
    message: '打开 Animate 工程',
    buttons: ['FLA / XFL 文件', 'XFL 文件夹', '取消'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  if (response === 2) return null;
  const selection = await dialog.showOpenDialog(window, response === 1 ? {
    title: '选择 XFL 文件夹',
    buttonLabel: '打开',
    properties: ['openDirectory'],
  } : {
    title: '选择 FLA 或 XFL 文件',
    buttonLabel: '打开',
    properties: ['openFile'],
    filters: [{ name: 'Adobe Animate FLA / XFL', extensions: ['fla', 'xfl'] }],
  });
  return selection.canceled ? null : selection.filePaths[0] ?? null;
}

function defaultExportFileName(projectName: string): string {
  let baseName = Array.from(projectName.trim(), (character) =>
    /[<>:"/\\|?*]/u.test(character) || character.charCodeAt(0) <= 0x1f
      ? '_'
      : character,
  )
    .join('')
    .replace(/[. ]+$/gu, '')
    .trim();
  baseName = Array.from(baseName).slice(0, 240).join('').replace(/[. ]+$/gu, '');
  if (
    !baseName ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(baseName)
  ) {
    baseName = '未命名工程';
  }
  return baseName + '.mp4';
}

async function selectPngSequenceTarget(parent: string, projectName: string, spriteSheet = false): Promise<string> {
  const stem = `${defaultExportFileName(projectName).slice(0, -4).slice(0, 80)}-${spriteSheet ? 'sprites' : 'frames'}`;
  for (let ordinal = 1; ordinal <= 1000; ordinal++) {
    const target = path.join(parent, ordinal === 1 ? stem : `${stem}-${ordinal}`);
    try { await lstat(target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return target;
      throw error;
    }
  }
  throw new Error('该位置已有过多同名导出，请选择其他目录。');
}

if (process.env.PANDA_STAGE_GATE_A === '1') {
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
}

let startingEditor: StartingEditor | undefined;
let bindStartingDisplay: BindAssetDisplay | null | undefined;
let episodeProduction: EpisodeProductionService | undefined;
let drainingEpisode = false;
let episodeWorker = app.commandLine.hasSwitch('episode-worker');
export function useStartingEditor(start: StartingEditor, bindDisplay: BindAssetDisplay | null): void {
  startingEditor = start;
  bindStartingDisplay = bindDisplay;
}

async function createApplicationWindows(): Promise<void> {
  if (startingEditor) {
    const start = startingEditor;
    startingEditor = undefined;
    return start(bindEditorWindow);
  }
  await createMainWindow({
    onCreated: bindEditorWindow,
    show: process.env.PANDA_STAGE_ISSUE762_PROFILE !== '1',
    issue816Acceptance:
      !app.isPackaged && process.env.PANDA_STAGE_ISSUE816_ACCEPTANCE === '1',
  });
}

function bindEditorWindow(window: BrowserWindow, painted = false): void {
  mainWindow = window;
  // A renderer crash is not an instruction to close a Project or stop jobs.
  // Reload at most once without a successful load, never during explicit quit.
  let reloading = false;
  window.webContents.on('render-process-gone', (_event, details) => {
    if (quitting || mainWindow !== window || window.isDestroyed() || reloading ||
        !['crashed', 'killed', 'oom', 'abnormal-exit'].includes(details.reason)) return;
    reloading = true;
    autosaveService?.disconnectEditor();
    window.webContents.once('did-finish-load', () => { reloading = false; });
    window.webContents.reload();
  });
  const warm = () => {
    if (mainWindow !== window || quitting) return;
    arsenalForeground.activity();
    arsenalForeground.warmOnIdle(() => {
      if (mainWindow !== window || quitting) return;
      void hiddenWindowManager.prewarmFormal().catch(() => {
        // A probe or failed warmup leaves on-demand rendering available.
      });
    });
  };
  flaSnapshotWindowManager.setEditorOpen(true);
  bindArsenalForegroundWindowActivity(window.webContents, () => mainWindow === window,
    arsenalForeground, recordForegroundInteraction, () => idleRendering?.stop());
  // Binding clears the previous editor's warmup. Queue the current one afterwards.
  if (painted) warm();
  else if (episodeWorker) window.once('show', warm);
  else window.once('ready-to-show', warm);
  if (process.platform === 'win32') {
    // WM_FONTCHANGE invalidates cached subtitle rasters, including fallback glyphs.
    window.hookWindowMessage(0x001d, () => {
      hiddenWindowManager.invalidateVisualCache();
      for (const helper of drawingHelpers) helper.invalidateVisualCache();
      idleRendering?.rendererInvalidated();
    });
  }
  if (unsavedCloseController) {
    const screeningCloseTimeout = '初选观察回执尚未持久结算，请保留原任务并稍后核对；强制退出可能保留未知结果。';
    const guard = new UnsavedCloseGuard({
      controller: unsavedCloseController,
      confirmPendingWork: () =>
        confirmPendingExportWork(window, {
          getPreparation: () => exportPreparationService,
          getExportService: () => exportService,
          showMessageBox: (target, options) =>
            dialog.showMessageBox(target, options),
        }),
      finishPendingWork: async () => {
        if (await frameObservationJobs?.waitForScreeningSettlement() === false)
          throw new Error(screeningCloseTimeout);
      },
      synchronizeRenderer: (recheckOf, saved) =>
        rendererCloseSynchronizer?.synchronize(recheckOf, saved) ??
        Promise.resolve({
          ok: false as const,
          error: 'Renderer close synchronizer is unavailable.',
        }),
      reportRendererSyncFailure: async (error) => {
        console.error('Native close autosave synchronization failed.', error);
        try {
          return await promptRendererSyncFailureAction(async (options) => {
            const displayed = error === screeningCloseTimeout ? { ...options, message: '初选观察预算正在结算。', detail: screeningCloseTimeout } : options;
            if (!window.isDestroyed() && window.isVisible()) {
              try {
                return await dialog.showMessageBox(window, displayed);
              } catch {
                // Fall back to an unparented dialog if the window closes concurrently.
              }
            }
            return dialog.showMessageBox(displayed);
          });
        } catch (dialogError) {
          console.error(
            'Failed to show renderer close failure dialog.',
            dialogError,
          );
          return 'continue';
        }
      },
      closeWindow: () => {
        if (!window.isDestroyed()) window.close();
      },
      quitApplication: () => app.quit(),
      forceQuitApplication: () => {
        rendererCloseSynchronizer?.dispose();
        app.exit(0);
      },
    });
    unsavedCloseGuard = guard;
    window.on('close', (event) => guard.handleWindowClose(event));
  }
  window.once('closed', () => {
    if (mainWindow === window) {
      mainWindow = null;
      flaSnapshotWindowManager.setEditorOpen(false);
      arsenalForeground.setWindowOpen(false);
      idleRendering?.stop();
      disposeProjectVideoResources();
    }
    if (unsavedCloseGuard) unsavedCloseGuard = null;
    if (!quitting && episodeProduction?.pendingExecution && process.platform !== 'darwin' &&
        process.env.PANDA_STAGE_GATE_A !== '1' && !drainingEpisode) void finishEpisodeOnClose();
    if (!episodeProduction?.pendingExecution) hiddenWindowManager.close();
    for (const helper of drawingHelpers) helper.close();
  });
}

async function initialize(): Promise<void> {
  if (
    !shouldExposeDevelopmentMenu({
      isPackaged: app.isPackaged,
      gateA: process.env.PANDA_STAGE_GATE_A === '1',
    })
  ) {
    Menu.setApplicationMenu(null);
  }
  const resourcesPath =
    process.env.PANDA_STAGE_GATE_A_FORCE_MISSING_MEDIA === '1'
      ? `${process.resourcesPath}-missing-gate-fixture`
      : process.resourcesPath;
  const mediaTools = resolveMediaToolPaths({
    required: process.env.PANDA_STAGE_GATE_A === '1' ? 'all' : 'on-demand',
    isPackaged: app.isPackaged,
    resourcesPath,
  });
  if (process.env.PANDA_STAGE_GATE_A === '1') {
    if (!app.isPackaged) {
      throw new Error('Gate A runner requires the packaged application.');
    }
    const outputRoot = process.env.PANDA_STAGE_GATE_A_OUTPUT?.trim();
    if (!outputRoot) {
      throw new Error('PANDA_STAGE_GATE_A_OUTPUT is required.');
    }
    await runPackagedGateA(mediaTools, outputRoot);
    app.quit();
    return;
  }
  const ffmpegAdapter = new FFmpegAdapter({
    packaged: app.isPackaged,
    ffmpegPath: mediaTools.ffmpegPath,
    ffprobePath: mediaTools.ffprobePath,
  });
  exportFileSystem = new FileSystemService();
  const visualReuse = startVisualReuse(app, hiddenWindowManager);
  const { visualIntermediate } = visualReuse;
  app.on('child-process-gone', (_event, details) => {
    if (details.type !== 'GPU') return;
    // Chromium may change raster backends for the rest of this process.
    hiddenWindowManager.invalidateVisualCache();
    for (const helper of drawingHelpers) helper.invalidateVisualCache();
    visualReuse.invalidate();
    idleRendering?.rendererInvalidated();
  });
  // The observation service leases the same formal renderer. Share only its
  // bounded, proven raster cache, never either service's job/output state.
  const publishedVisuals = new ExportVisualCache();
  // Temporary/sandboxed profiles can still work without persistent reuse.
  let productionCache: ProductionCacheManager | undefined;
  try {
    productionCache = new ProductionCacheManager({ rootDir: path.join(app.getPath('userData'), 'production-cache') });
  } catch { /* unavailable local cache */ }
  configureStructureProofs(productionCache, safeStorage);
  if (productionCache) {
    ffmpegAdapter.setPersistentAudioStores(createProductionAudioStores(productionCache));
  }
  exportService = new ExportService(hiddenWindowManager, exportFileSystem, ffmpegAdapter, visualIntermediate,
    (root, projectId, all) => idleRendering?.clearing(root, projectId, all), publishedVisuals, (project, slot) => {
      const limit = Number(process.env.PANDA_STAGE_EXPORT_FRAME_WORKERS);
      if (limit <= slot || availableParallelism() < 4 * slot) return;
      const decoded = project.assets.reduce((sum, asset) =>
        asset.kind === 'image' ? sum + asset.width * asset.height * 4 : sum, 0);
      // Allow for each media set, its upload and the window itself.
      return freemem() > slot * (512 * 1024 * 1024 + 2 * decoded) ? drawingHelpers[slot - 1] : undefined;
    }, event => idleRendering?.predictionSlot(event), since => arsenalForeground.foregroundWork(since), safeStorage, productionCache);
  frameObservationJobs = createDesktopFrameObservationJobs(
    new ExportService(hiddenWindowManager, exportFileSystem, ffmpegAdapter, undefined, undefined, publishedVisuals),
    projectRoot => autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
    app.getPath('temp'),
    () => !exportService?.reservesFrameRenderer(),
    (signal, priority) => exportService!.acquireForegroundRenderer(signal, priority),
    () => hiddenWindowManager!.beginBoundedFormalReuse(),
    (project, request) => assetCanvasImageService?.readFromValidatedProject(project, request) ?? Promise.reject(Error('参考不可用。')),
    visualReuse.readVisualEpoch,
    projectRoot => autosaveService?.getProjectSnapshotIdentity(projectRoot) ?? null,
    active => arsenalForeground.setCaptureActive(active),
  );
  exportService.subscribe((update) => {
    arsenalForeground.exportChanged(update.jobId, update.status);
    const window = mainWindow;
    if (window && !window.isDestroyed()) {
      window.webContents.send(IPC_CHANNELS.EXPORT_JOB_UPDATE, update);
    }
  });
  async function startFormalExport(request: ExportStartFormalRequest,
    onMedia?: (metadata: FullProbeExportResult['probe']) => void, cancellation?: AbortSignal): Promise<ExportStartResponse> {
    const preparation = exportPreparationService;
    if (!preparation || !exportService) {
      throw new Error('Formal export is unavailable.');
    }
    recordForegroundInteraction();
    const submittedAt = performance.now();
    const owner = mainWindow;
    const service = exportService;
    const releasePreparationHold = arsenalForeground.holdExportPreparation();
    const input = await preparation.acquireCandidateForExport(
      request.snapshotId,
      request.reuseSnapshot,
    ).catch(error => { releasePreparationHold(); throw error; });
    const closed = new AbortController();
    const onClosed = () => closed.abort();
    const signal = cancellation ? AbortSignal.any([closed.signal, cancellation]) : closed.signal;
    let handle;
    try {
      if (quitting || owner !== mainWindow || owner?.isDestroyed()) closed.abort();
      else owner?.once('closed', onClosed);
      signal.throwIfAborted();
      // Interrupt idle work again without masking input during snapshot preparation.
      idleRendering?.activity();
      await service.interruptIdle();
      await frameObservationJobs?.discardPreparedFrame();
      const assertTarget = () => preparation.assertOutputTargetUnchanged(request.snapshotId);
      handle = await service.startAfterForeground(() => input.candidate.pngSequence
        ? service.startPngSequenceExport(input, assertTarget)
        : service.startFormalExport(input, assertTarget, undefined, submittedAt), signal);
    } catch (error) {
      formalOutputNameSeries.discardOutput(
        input.candidate.outputIntent.targetPath,
      );
      try {
        await preparation.retainCandidateForRetry(request.snapshotId);
      } catch (cleanupError) {
        console.error('Export snapshot release failed.', cleanupError);
      }
      throw error;
    } finally {
      owner?.off('closed', onClosed);
      releasePreparationHold();
    }
    const finalizeCandidate = async () => {
      try {
        await preparation.finalizeCandidateExport(request.snapshotId);
      } catch (cleanupError) {
        console.error('Export snapshot cleanup failed.', cleanupError);
      }
    };
    const completion: Promise<FullProbeExportResult | { outputPath: string }> = handle.completion;
    void completion.then(
      async (result) => {
        if (!input.candidate.pngSequence) formalOutputNameSeries.recordCompletedOutput(result.outputPath);
        if ('probe' in result) onMedia?.(result.probe);
        await finalizeCandidate();
      },
      (error: unknown) => {
        formalOutputNameSeries.discardOutput(
          input.candidate.outputIntent.targetPath,
        );
        console.error(`Export Job ${handle.jobId} stopped.`, error);
        return preparation
          .retainCandidateForRetry(request.snapshotId)
          .catch((retainError: unknown) => {
            console.error('Export snapshot retention failed.', retainError);
          });
      },
    );
    return { jobId: handle.jobId, status: 'running' };
  }
  removeIpcHandlers = registerIpcHandlers({
    getMainWindow: () => mainWindow,
    getHiddenWindow: senderId => hiddenForSender(senderId).getWindow(),
    markHiddenReady: (senderId) => hiddenForSender(senderId).markReady(senderId),
    markProbeLoaded: (senderId, payload) =>
      hiddenForSender(senderId).markProbeLoaded(senderId, payload),
    markFormalLoaded: (senderId, payload) =>
      hiddenForSender(senderId).markFormalLoaded(senderId, payload),
    markFrameReady: (senderId, payload) =>
      hiddenForSender(senderId).markFrameReady(senderId, payload),
    markFrameFailed: (senderId, payload) =>
      hiddenForSender(senderId).markFrameFailed(senderId, payload),
    markAacEncoded: (senderId, payload) =>
      hiddenForSender(senderId).markAacEncoded(senderId, payload),
    acceptVideoSegment: (senderId, payload) => hiddenForSender(senderId).acceptVideoSegment(senderId, payload),
    markVideoBatchEncoded: (senderId, payload) =>
      hiddenForSender(senderId).markVideoBatchEncoded(senderId, payload),
    markPngBatchEncoded: (senderId, payload) =>
      hiddenForSender(senderId).markPngBatchEncoded(senderId, payload),
    startFormalExport,
    cancelExport: (jobId) => {
      const accepted = exportService!.cancelJob(jobId);
      return {
        jobId,
        accepted,
        status: exportService!.getJob(jobId)?.status ?? 'cancelled',
      };
    },
    revealExportOutput: async (jobId, openFile, openRecovery) => {
      if (openRecovery) {
        const recoveryPath = exportService?.getReplacementRecoveryPath(jobId);
        if (!recoveryPath) return false;
        const directory = path.dirname(recoveryPath);
        if (!(await lstat(directory).catch(() => null))?.isDirectory() ||
          !(await lstat(recoveryPath).catch(() => null))?.isFile()) return false;
        return (await shell.openPath(directory)) === '';
      }
      const outputPath = exportService?.getCompletedOutputPath(jobId);
      if (!outputPath) return false;
      if (openFile || exportService?.getJob(jobId)?.outputPath) return (await shell.openPath(outputPath)) === '';
      shell.showItemInFolder(outputPath);
      return true;
    },
  });
  const recoveryFiles = new RecoveryFileSystemService({}, path.join(app.getPath('userData'), 'project-trials'));
  const recoveryService = new RecoveryService({ fileSystem: recoveryFiles });
  const pathService = new PathService();
  const recentProjectsService = new RecentProjectsService({
    configurationFilePath: path.join(
      app.getPath('userData'),
      'recent-projects.json',
    ),
    pathService,
  });
  const projectOperationCoordinator = new ProjectOperationCoordinator();
  autosaveService = new AutosaveService({
    recoveryService,
    onSnapshotChange: (root, projectId, instanceId, revision) => {
      if (instanceId !== null) {
        idleRendering?.autoScheduleOnOpen({ root, projectId, instanceId, revision });
      } else {
        idleRendering?.changed(root, projectId, instanceId, revision);
      }
      arsenalForeground.projectChanged(root, projectId, instanceId);
      // Let the autosave acknowledgement leave first. Speculation is optional.
      if (instanceId !== null) setImmediate(() => {
        if (hiddenWindowManager?.getWindow()) void frameObservationJobs?.prepareRecentFrame(root).catch(() => undefined);
      });
      else void frameObservationJobs?.discardPreparedFrame();
    },
    coordinator: projectOperationCoordinator,
    onError: (error) => {
      const window = mainWindow;
      if (window && !window.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.AUTOSAVE_ERROR, error);
      }
    },
  });
  const performances = createDirectorReviewStore(app.getPath('userData'));
  projectService = new ProjectService({
    structureFiles: true,
    onTrialOpen: (root, version) => recoveryFiles.trackTrial(root, version),
    castNewSeriesEpisode: (document, template, recognizedDefault) => castApprovedTrials(document, template, projectService!, resourceLibrary.library, recognizedDefault),
    coordinator: projectOperationCoordinator,
    pathService,
    getCurrentProjectSnapshot: (projectRoot) =>
      autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
    canRestorePortableDependency: () => autosaveService?.trackedProjectCount() === 0,
    borrowTrackedProjectForSave: (request) =>
      autosaveService?.borrowTrackedProjectForSave(request) ?? null,
    getTrackedUpdateToken: (request) =>
      autosaveService?.getSavedUpdateToken(request),
    borrowSaveOwner: root => autosaveService?.borrowSaveOwner(root) ?? null,
    onProjectOpened: async (projectRoot, project) => {
      await flaAssetCommitService?.recoverProjectArtifacts(projectRoot, project);
      await flaCharacterCreateService?.recoverProjectArtifacts(projectRoot, project);
    },
    onProjectSaved: async (projectRoot, project, revision, context) => {
      const source = context?.source ?? 'explicit-save';
      // The transaction may write a pinned physical root while an editor is
      // tracked under an alias. Only memory bookkeeping uses the alias.
      const editorRoot = context?.editorRoot ?? projectRoot;
      const ownsSave = () => autosaveService?.borrowSaveOwner(editorRoot) === context?.owner;
      try {
        if (!ownsSave()) return;
        const settled = autosaveService?.getSettledRecoveryFileNames(
          editorRoot,
          source,
          revision,
        );
        if (settled) {
          if (settled.size > 0) {
            context?.owner?.directory?.check();
            const protectedNames = await recoveryService.cleanupAfterFormalSave(
              context?.owner?.directory?.root ?? projectRoot,
              project.id,
              { onlyFileNames: settled, formalProject: project },
            );
            if (!ownsSave()) return;
            autosaveService?.markRecoverySettled(editorRoot, new Set([...settled].filter(name => !protectedNames.has(name))));
            autosaveService?.retainHistoricalRecoveryFiles(editorRoot, protectedNames);
          }
        } else if (source === 'explicit-save') {
          await recoveryService.cleanupAfterFormalSave(
            projectRoot,
            project.id,
            { formalProject: project },
          );
        }
      } catch (error) {
        console.error('Recovery cleanup after formal save failed.', error);
      } finally {
        if (revision !== undefined) {
          autosaveService?.markFormalSaved(
            editorRoot,
            project,
            revision,
            context?.owner,
          );
        }
      }
      if (context?.source === 'explicit-save' && context.previous) {
        return performances.recordSavedPerformances(projectRoot, context.previous, project, Date.now(), editorRoot);
      }
    },
    onPostSaveError: (error) => {
      console.error('Post-save recovery coordination failed.', error);
    },
  });
  let seriesDelivery: SeriesDeliveryService | undefined;
  const seriesProduction = new SeriesProductionService(path.join(app.getPath('userData'), 'series-production'), projectService,
    root => autosaveService?.editorOwns(root) ?? false, projectOperationCoordinator, app.getPath('userData'),
    async () => { await queueReady; return seriesDelivery; }, ffmpegAdapter);
  const arsenalStorage = await createArsenalStorage(app.getPath('userData'), undefined, true);
  const localResourceLibrary = new LocalResourceLibraryService(projectService, undefined, undefined, undefined, app.getPath('userData'), arsenalStorage.resultDirectory);
  const seriesContinuity = createDesktopAutomationSeries({
    resourceLibrary: localResourceLibrary,
    selectFlashback: (...args) => projectResourceImportService.selectSourceProject(...args),
    userData: app.getPath('userData'), projectService, frameObservation: frameObservationJobs ?? undefined,
    voiceAuditionRenderer: ffmpegAdapter,
    // The shared continuity owner is constructed before the queue opens.
    // Resolve the live worker at each verification; an unavailable queue
    // cannot grant a finished-output witness to either client.
    performanceDeliveryEvidence: async (...args) => { await queueReady; return productionQueue?.performanceDeliveryEvidence(...args); },
    exportUsesJobId: id => desktopExportJobs?.has(id) === true,
    readLiveOpeningSnapshot: root => autosaveService?.borrowValidatedSnapshot(root) ?? null,
  });
  let desktopExportJobs: ReturnType<typeof createDesktopExportJobs> | undefined;
  let productionSettled: (() => boolean) | undefined;
  removeProjectIpcHandlers = registerProjectIpcHandlers({
    seriesContinuity,
    seriesProduction,
    getMainWindow: () => mainWindow,
    projectService,
    selectProjectDirectory: (window) =>
      selectProjectDirectory(window, '选择 Panda Stage 项目文件夹'),
    openProjectFolder: (projectRoot) => shell.openPath(projectRoot),
    confirmProjectSwitch: async (request) => {
      if (!unsavedCloseController || !autosaveService) {
        throw new Error('Unsaved changes guard is unavailable.');
      }
      const { choice, ...snapshot } = request;
      autosaveService.track(snapshot);
      return unsavedCloseController.requestSwitch(snapshot, choice);
    },
    onProjectAccessed: async document => {
      const continuation = await recentProjectsService.continuation(document);
      if (continuation) document.upgradeDestination = continuation;
      else await recentProjectsService.recordEntry(document);
    },
    onUpgradePublished: (document, source, version) => recentProjectsService.recordUpgrade(document, source, version),
    onRecentProjectError: (error) => {
      console.error('Recent project update failed.', error);
    },
    onProjectContextChanged: () => {
      idleRendering?.stop();
      arsenalForeground.activity();
      arsenalForeground.invalidatePlayback();
      flaPartPreviewService?.invalidateAll();
      disposeProjectVideoResources();
    },
  });
  const preparationOptions: ExportPreparationServiceOptions = {
    estimateReuse: (candidate, signal) => exportService!.estimateReuse(candidate, signal),
    getCurrentProjectSnapshot: (projectRoot) => {
      const snapshot = autosaveService?.borrowValidatedSnapshot(projectRoot);
      return snapshot
        ? {
            project: snapshot.project,
            revision: snapshot.revision,
            dirty: snapshot.dirty,
            openInstanceId: snapshot.openInstanceId ?? null,
          }
        : null;
    },
    validateVideoOutput: (format, output) => ffmpegAdapter.validateWorkbenchOutput(format, output),
    assertFormalOutputLocation: (outputPath) => {
      if (!exportFileSystem) {
        throw new Error('Formal export filesystem is unavailable.');
      }
      return exportFileSystem.assertFormalOutputLocation(outputPath);
    },
  };
  exportPreparationService = new ExportPreparationService(preparationOptions);
  if (visualIntermediate) {
    const cacheVolume = path.dirname(path.dirname(visualIntermediate.checkpointDirectory));
    const idlePrefsPath = path.join(app.getPath('userData'), 'idle-render-prefs.json');
    let idleDefaultEnabled = true;
    try {
      const rawPrefs = await readFile(idlePrefsPath, 'utf8');
      const parsedPrefs = JSON.parse(rawPrefs) as { enabled?: unknown };
      if (typeof parsedPrefs.enabled === 'boolean') idleDefaultEnabled = parsedPrefs.enabled;
    } catch { /* default enabled */ }
    let idlePrefsWriteChain: Promise<void> = Promise.resolve();
    const persistIdleEnabled = (enabled: boolean) => {
      idlePrefsWriteChain = idlePrefsWriteChain
        .then(async () => {
          const tmpPath = `${idlePrefsPath}.${randomUUID()}.tmp`;
          try {
            await writeFile(tmpPath, JSON.stringify({ enabled }), 'utf8');
            await rename(tmpPath, idlePrefsPath);
          } catch {
            await unlink(tmpPath).catch(() => undefined);
          }
        })
        .catch(() => undefined);
    };
    idleRendering = new IdleRenderService(idleRenderer(preparationOptions, exportService), mode =>
      Boolean(mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isCurrentlyAudible() &&
        !frameObservationJobs?.hasActiveCapture() && !exportService?.getActiveJobId() &&
        (mode !== 'quiet' || !powerMonitor.isOnBatteryPower())), preparationOptions.getCurrentProjectSnapshot, async () => {
      const volumes = await Promise.all([tmpdir(), cacheVolume]
        .map(directory => statfs(directory).catch(() => undefined)));
      const diskBytes = volumes.every(volume => volume !== undefined)
        ? Math.min(...volumes.map(volume => volume!.bavail * volume!.bsize)) : null;
      return { diskBytes, memoryBytes: freemem() };
    }, async ({ root, projectId }, canContinue) => {
      const expiredCandidates = await exportPreparationService?.reclaimExpiredPressureCandidates(root, projectId, canContinue) ?? 0;
      // Only a snapshot written here can be removed. Encoded slots and resume journals stay intact.
      const volume = canContinue() && await statfs(cacheVolume).catch(() => undefined);
      const cacheBytes = volume && volume.bavail * volume.bsize < LOW_IDLE_DISK_BYTES
        ? await exportService?.reclaimIdlePixels(canContinue) ?? 0 : 0;
      return { expiredCandidates, cacheBytes };
    }, visualReuse, {
      lowMemoryBytes: ADAPTIVE_IDLE_MEMORY_PAUSE_BYTES,
      recoverMemoryBytes: ADAPTIVE_IDLE_MEMORY_START_BYTES,
      defaultEnabled: idleDefaultEnabled,
      maxConsecutiveFailures: 2,
      onUserEnabledChange: persistIdleEnabled,
    });
  }
  const queueReady = openQueue(projectService, exportService, exportFileSystem);
  async function openQueue(projectService: ProjectService, exporter: ExportService, files: FileSystemService) {
    let release: (() => void) | undefined;
    try {
      const profile = app.getPath('userData');
      release = await claimQueueProfile(profile);
      if (quitting) return;
      const store = new ExportQueueStore(path.join(profile, 'production-queue'), safeStorage, preparationOptions, createRehearsalDraftStore(profile));
      const queue = new ExportQueue(store, exporter,
        () => exportQueueForegroundBlocked({ editorAvailable: Boolean(mainWindow && !mainWindow.isDestroyed()),
          episodeWorker, captureActive: Boolean(frameObservationJobs?.hasActiveCapture()), quitting }),
        output => formalOutputNameSeries.recordCompletedOutput(output), () => idleRendering?.activity(),
        deliveryProcessor(files, ffmpegAdapter), ffmpegAdapter.inspectDeliveryAudioWindow.bind(ffmpegAdapter), ffmpegAdapter.readDeliveryReviewMedia.bind(ffmpegAdapter),
        active => arsenalForeground.setDeliveryQueueActive(active));
      await queue.open();
      if (quitting) { queue.close(); return; }
      seriesDelivery = new SeriesDeliveryService(projectService, queue, root =>
        autosaveService?.editorOwns(root, true) ?? false);
      productionQueue = queue;
      releaseQueueProfile = release;
      release = undefined;
    } catch {
      console.warn('The local export queue is already in use or could not be opened. Direct export remains available.');
    } finally {
      release?.();
    }
  }
  removeExportPreparationIpcHandlers =
    registerExportPreparationIpcHandlers({
      getSeriesDelivery: () => seriesDelivery,
      getMainWindow: () => mainWindow,
      service: exportPreparationService,
      queueReady,
      get queue() { return productionQueue; },
      arsenalForeground: { getCurrentProjectSnapshot: preparationOptions.getCurrentProjectSnapshot,
        setForeground: (identity, active) => arsenalForeground.setPlayback(identity, active) },
      resources: idleRendering ? {
        getCurrentProjectSnapshot: preparationOptions.getCurrentProjectSnapshot,
        idle: idleRendering, exporter: exportService,
      } : undefined,
      reveal: output => shell.showItemInFolder(output),
      chooseSideOutput: async (window, source, target) => {
        const ext = derivativeExtension(target);
        const { dir, name } = path.parse(source);
        const suffix = target.kind === 'still' ? '画格-' + target.timeMs : target.kind === 'audio' ? '音轨' : '改动对照';
        const choice = await dialog.showSaveDialog(window, {
          defaultPath: path.join(dir, name + '-' + suffix + ext),
          filters: [{ name: suffix, extensions: [ext.slice(1)] }],
        });
        return choice.canceled ? undefined : choice.filePath;
      },
      probeOutput: request => ffmpegAdapter.validateWorkbenchOutput(request.format, request.output),
      confirmReplaceOutput: async (window, canonicalPath) => {
        const result = await dialog.showMessageBox(window, {
          type: 'warning',
          title: '替换已有作品？',
          message: '新作品成功生成并验证后，才会替换这个已有文件。',
          detail: canonicalPath,
          buttons: ['另选输出位置', '替换此文件'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        return result.response === 1;
      },
      selectOutputPath: async (window, request) => {
        if (request.pngSequence) {
          const directory = await dialog.showOpenDialog(window, {
            title: request.pngSequence.spriteSheet ? '选择精灵图输出目录' : '选择 PNG 序列输出目录',
            defaultPath: request.projectRoot, properties: ['openDirectory', 'createDirectory'],
          });
          return directory.canceled || !directory.filePaths[0] ? null
            : selectPngSequenceTarget(directory.filePaths[0], request.projectName, request.pngSequence.spriteSheet);
        }
        if (!exportFileSystem) {
          throw new Error('Formal export filesystem is unavailable.');
        }
        const format = request.videoFormat ?? 'mp4';
        const initialDefaultPath = path.join(
          request.projectRoot,
          defaultExportFileName(request.projectName).replace(/\.mp4$/u, '.' + format),
        );
        const outputSeries = formalOutputNameSeries.getSeries(
          request.projectRoot,
          initialDefaultPath,
        );
        const outputBasePath = path.join(
          outputSeries.directory,
          `${outputSeries.baseName}.${format}`,
        );
        const suggestedOutput =
          await exportFileSystem.suggestFormalOutputPathWithOrdinal(
            outputBasePath,
            outputSeries.nextOrdinal,
          );
        const selection = await dialog.showSaveDialog(window, {
          title: '选择导出视频位置',
          buttonLabel: '选择输出位置',
          defaultPath: suggestedOutput.path,
          filters: [{
            name: format === 'webm' ? 'WebM 视频' : format === 'gif' ? 'GIF 视频' : 'MP4 视频',
            extensions: [format],
          }],
          properties: [],
        });
        const selectedPath = selection.canceled
          ? null
          : (selection.filePath ?? null);
        if (selectedPath) {
          formalOutputNameSeries.recordSelection(
            request.projectRoot,
            outputSeries,
            suggestedOutput.path,
            suggestedOutput.ordinal,
            selectedPath,
          );
        }
        return selectedPath;
      },
    });
  removeRecoveryIpcHandlers = registerRecoveryIpcHandlers({
    knownProjectId: async root => (await recentProjectsService.list('known')).find(row => row.projectRoot === root)?.projectId,
    getMainWindow: () => mainWindow,
    projectService,
    recoveryService,
    autosaveService,
    coordinator: projectOperationCoordinator,
    onProjectContextChanged: () => {
      idleRendering?.stop();
      arsenalForeground.activity();
      arsenalForeground.invalidatePlayback();
      flaPartPreviewService?.invalidateAll();
      disposeProjectVideoResources();
    },
  });
  removeRecentProjectsIpcHandlers = registerRecentProjectsIpcHandlers({
    maintenanceIdle: (root, id) => Boolean(!quitting && productionSettled?.() && productionQueue?.canCollectStructures(id) &&
      autosaveService && !autosaveService.trackedProjectCount() && !autosaveService.editorOwns(root) &&
      projectOperationCoordinator.queuedProjectCount() <= 1 && !seriesProduction.hasActiveWorkers() &&
      desktopExportJobs && !desktopExportJobs.hasOutstandingExport() && !frameObservationJobs?.hasActiveCapture() &&
      recoveryFiles.recoveryDirectory(root) === path.join(root, 'recovery')),
    getMainWindow: () => mainWindow,
    projectService,
    recentProjectsService,
    selectProjectDirectory: (window) =>
      selectProjectDirectory(window, '重新定位 Panda Stage 项目'),
  });
  const assetProjectService = projectService;
  const assetImportService = new AssetImportService({
    trustedSnapshots: true,
    imageProofs: productionCache && new OwnedImageProofs(productionCache, safeStorage),
    projectService,
    audioProbe: ffmpegAdapter,
    videoProbe: ffmpegAdapter,
    getCurrentProjectSnapshot: (projectRoot) =>
      autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
  });
  const projectResourceImportService = new ProjectResourceImportService({
    projectService,
    appearanceTransactions: {
      importer: assetImportService,
      getSavedProject: root => autosaveService?.getSavedProjectForRoot(root) ?? null,
      settleRecoveredSave: (root, saved, baseRevision, openInstanceId) =>
        autosaveService?.settleRecoveredFormalSave(root, saved, baseRevision, openInstanceId) ?? false,
    },
    getCurrentProjectSnapshot: (projectRoot) =>
      autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
    pathService,
  });
  const resourceLibrary: ResourceLibraryAccess = {
    readMuseLibraryUse: async (source, assertCurrent) => {
      if (!frameObservationJobs) throw new Error('正式帧观察不可用。');
      const jobId = randomUUID();
      const requested = frameObservationJobs.requestSaved({ ...source, jobId });
      if (!requested.ok) throw new Error(requested.message);
      const image = await frameObservationJobs.readSavedStill(jobId);
      await assertCurrent();
      if (!image) throw new Error('所选库中原帧不可用。');
      return image;
    },
    historyPreview: frameObservationJobs ? { series: seriesContinuity, jobs: frameObservationJobs,
      openPath: file => shell.openPath(file) } : undefined,
    museSearch: createMuseResourceSearch({
      history: seriesContinuity.searchApprovedRange,
      historyChoices: seriesContinuity.prepareSearchRanges,
      currentPresentations: seriesContinuity.currentPresentations,
      appearance: async (project, projectRoot, assetId, region) => {
        const asset = project.assets.find(row => row.id === assetId && row.kind === 'image');
        if (!asset?.sha256) return undefined;
        const result = await assetCanvasImageService?.readFromValidatedProject(project, { projectRoot, assetId, sha256: asset.sha256 });
        if (!result?.ok) return undefined;
        let decoded = nativeImage.createFromBuffer(Buffer.from(result.bytes));
        if (decoded.isEmpty()) return { verified: true };
        if (region) {
          const { width, height } = decoded.getSize();
          const x = Math.floor(width * region.x), y = Math.floor(height * region.y);
          const w = Math.min(width - x, Math.ceil(width * (region.x + region.width)) - x);
          const h = Math.min(height - y, Math.ceil(height * (region.y + region.height)) - y);
          if (w < 1 || h < 1) return { verified: true };
          decoded = decoded.crop({ x, y, width: w, height: h });
        }
        const pixels = decoded.resize({ width: 4, height: 4 }).toBitmap();
        const feature: number[] = [];
        for (let i = 0; i < pixels.length; i += 4) feature.push(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!);
        return { verified: true, feature };
      },
    }),
    library: localResourceLibrary,
    resources: projectResourceImportService,
    readLibraryProject: async root => (await assetProjectService.openReadOnly(root)).project,
    onPublished: () => {
      const target = mainWindow?.webContents;
      try { if (target && !target.isDestroyed()) target.send(IPC_CHANNELS.RESOURCE_LIBRARY_PUBLISHED, null); }
      catch { /* The publication is durable even if the window just closed. */ }
    },
    readSnapshot: root => autosaveService?.borrowValidatedSnapshot(root) ?? null,
  };
  const libraryMedia = {
    probeReferenceVideo: ffmpegAdapter.probeReferenceVideo.bind(ffmpegAdapter),
    decodeFlaVideoFramesSequential: ffmpegAdapter.decodeFlaVideoFramesSequential.bind(ffmpegAdapter),
    writeMotionPreview: ffmpegAdapter.writeMotionPreview.bind(ffmpegAdapter),
    extractFlaVideoAudioTrack: ffmpegAdapter.extractFlaVideoAudioTrack.bind(ffmpegAdapter),
    probeAudioFile: ffmpegAdapter.probeAudioFile.bind(ffmpegAdapter),
    writeAudioAudition: ffmpegAdapter.writeAudioAudition.bind(ffmpegAdapter),
    readAnimatedImage: createAnimatedImageReader(() => mainWindow?.webContents),
  };
  const importAssets = createDesktopAutomationAssetImporter(assetImportService,
    projectRoot => autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null, libraryMedia);
  const cacheMiB = arsenalStorage.active.cacheMiB;
  const visualCacheMiB = Math.floor(cacheMiB / 3);
  const libraryDirectoryIndex = createDesktopLibraryDirectoryIndex(arsenalStorage.active.directory, cacheMiB - visualCacheMiB, arsenalStorage.allowFile, arsenalStorage.resources);
  const thumbnailGenerator = new NativeImageThumbnailGenerator(
    new FFmpegThumbnailGenerator(mediaTools.ffmpegPath),
    nativeImage,
  );
  // Use the same manager bindEditorWindow shuts down. A second warm renderer
  // here would keep the app alive after the editor's last visible window closed.
  const libraryShelf = createArsenalShelf(arsenalStorage.knowledgeDirectory, undefined,
    createVerifiedRelatedUse(projectService, root => autosaveService?.getProjectSnapshot(root) ?? null),
    createVerifiedSavedProject(projectService, root => autosaveService?.getProjectSnapshot(root) ?? null), arsenalStorage.assertKnowledgeDirectory);
  await arsenalStorage.bindKnowledgeDatabase(libraryShelf.openDatabase);
  const comparisonPreview = new FFmpegThumbnailGenerator(mediaTools.ffmpegPath, 1024);
  const libraryVisualSearch = createLibraryVisualSearch(app.getPath('userData'), libraryDirectoryIndex, undefined, comparisonPreview, libraryMedia,
    arsenalStorage.active.directory, visualCacheMiB, arsenalStorage.allowFile, arsenalStorage.resources);
  const resourceImportHandlers =
    registerProjectResourceImportIpcHandlers({
      importAssets,
      arsenalCache: {
        storage: arsenalStorage,
        chooseDirectory: async (window, kind) => {
          const result = await dialog.showOpenDialog(window, { title: kind === 'knowledge' ? '选择知识与选集存放目录' : kind === 'results' ? '选择制作成果存放目录' : '选择缓存存放目录', properties: ['openDirectory'] });
          return result.canceled ? null : result.filePaths[0] ?? null;
        },
        confirmInitializeKnowledgeQueue: async window => (await dialog.showMessageBox(window, {
          type: 'warning', title: '首次初始化精查队列', message: '仅在确认从未提交精查任务时初始化。',
          detail: '如果曾提交精查任务，请取消并找回原队列后重启。此操作不会覆盖已有文件，也不会更改来源权限。',
          buttons: ['取消并找回', '确认从未使用'], defaultId: 0, cancelId: 0,
        })).response === 1,
        confirmRecoverKnowledgeQueue: async window => (await dialog.showMessageBox(window, {
          type: 'warning', title: '确认找回的旧版精查队列', message: '确认这是原知识位置中找回的精查队列？',
          detail: '旧版未保存队列归属凭证。只在确认找回的是原队列时继续；系统会核对原队列完整内容，不新建或清空任务。',
          buttons: ['取消并核对', '确认原队列'], defaultId: 0, cancelId: 0,
        })).response === 1,
        confirmClear: async window => (await dialog.showMessageBox(window, {
          type: 'question', title: '清除当前素材缓存', message: '下次启动时清除当前查找和识图缓存？',
          detail: '选集、手工修改、原件与工程不受影响。再次查找时重新生成缓存。',
          buttons: ['取消', '清除缓存'], defaultId: 0, cancelId: 0,
        })).response === 1,
      },
      shelfTools: {
        transfer: libraryShelf.transfer,
        chooseFile: async (window, mode, directory) => {
          const filters = [{ name: '百宝阁选集', extensions: ['arsenal'] }];
          if (mode === 'backup') {
            const picked = await dialog.showSaveDialog(window, { title: '备份选集', filters,
              defaultPath: directory + '.arsenal', buttonLabel: '预览备份' });
            return picked.canceled ? null : picked.filePath ?? null;
          }
          const picked = await dialog.showOpenDialog(window, { title: '恢复选集', filters,
            buttonLabel: '预览选集', properties: ['openFile'] });
          return picked.canceled ? null : picked.filePaths[0] ?? null;
        },
      },
      flaSymbols: createFlaSymbolBrowser(() => libraryInspection, () => comparisonPreview, libraryDirectoryIndex,
        { visual: libraryVisualSearch, thumbnail: thumbnailGenerator, shelf: libraryShelf, media: libraryMedia,
          shrink(bytes, edge, crop) {
            const source = nativeImage.createFromBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
            const image = crop ? source.crop(crop) : source;
            const { width, height } = image.getSize();
            if (!width || !height) throw Error('无法读取动画帧。');
            if (Math.max(width, height) <= edge) return (crop ? image.toPNG() : Buffer.from(bytes)).toString('base64');
            return image.resize(width >= height ? { width: edge } : { height: edge }).toPNG().toString('base64');
          },
          motion: createArsenalMotion(flaSnapshotWindowManager, flaImportService.readPreviewMedia.bind(flaImportService)) }),
      getMainWindow: () => mainWindow,
      projectResourceImportService,
      resourceLibrary: { ...resourceLibrary, chooseDirectory: async window => {
        const picked = await dialog.showOpenDialog(window, { title: '选择本地资源库目录',
          buttonLabel: '使用此目录', properties: ['openDirectory', 'createDirectory'] });
        return picked.canceled ? null : picked.filePaths[0] ?? null;
      } },
      selectSourceProjectDirectory: (window) =>
        selectProjectDirectory(window, '选择来源 Panda Stage 项目文件夹'),
    });
  removeProjectResourceImportIpcHandlers = resourceImportHandlers;
  const genesisOptions: ConstructorParameters<typeof GenesisScriptService>[0] = {
    projects: projectService,
    importer: assetImportService,
    getSnapshot: (root: string) => autosaveService?.borrowValidatedSnapshot(root) ?? null,
    getSavedProject: root => autosaveService?.getSavedProjectForRoot(root) ?? null,
    settleRecoveredSave: (root, saved, baseRevision, openInstanceId) =>
      autosaveService?.settleRecoveredFormalSave(root, saved, baseRevision, openInstanceId) ?? false,
  };
  const publishCanvasImageSourceChanges = (changes: import('../shared/asset-canvas-image-api').AssetCanvasImageSourceChanges) => {
    const window = mainWindow;
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      try { window.webContents.send(IPC_CHANNELS.ASSET_CANVAS_IMAGE_SOURCE_CHANGES, changes); }
      catch { /* A window reload/close has no retained Canvas resources to invalidate. */ }
    }
  };
  const genesisScript = new GenesisScriptService(genesisOptions);
  const genesisVisual = new GenesisVisualService({ ...genesisOptions, userData: app.getPath('userData'),
    imagesBroker: localImagesBroker(process.env.PANDA_STAGE_IMAGES_BROKER) });
  const genesisCompletion = new GenesisCompletionService(genesisOptions);
  removeAssetImportIpcHandlers = registerAssetImportIpcHandlers({
    genesisScript, genesisVisual, genesisCompletion,
    folderRelink: new AssetFolderRelinkService(projectService, genesisOptions.getSnapshot, publishCanvasImageSourceChanges, libraryShelf.actorBindings),
    chooseRelinkFolder: async window => {
      const selection = await dialog.showOpenDialog(window, { title: '选择搬移后的素材目录', buttonLabel: '检查此目录', properties: ['openDirectory'] });
      return selection.canceled ? null : selection.filePaths[0] ?? null;
    },
    getMainWindow: () => mainWindow,
    assetImportService,
    createGenesisActor: (request) => commitGenesisActor(request, assetImportService,
      assetProjectService, (root) => autosaveService?.borrowValidatedSnapshot(root) ?? null,
      (root) => autosaveService?.getSavedProjectForRoot(root) ?? null,
      (root, saved, baseRevision, openInstanceId) =>
        autosaveService?.settleRecoveredFormalSave(root, saved, baseRevision, openInstanceId) ?? false),
    selectAssetCandidates: async (window) => {
      const selection = await dialog.showOpenDialog(window, {
        title: '导入素材到 Panda Stage 项目',
        buttonLabel: '导入素材',
        properties: ['openFile', 'multiSelections'],
        filters: [
          {
            name: 'PNG / JPG / WebP / SVG / MP3 / WAV',
            extensions: ['png', 'jpg', 'jpeg', 'webp', 'svg', 'mp3', 'wav', 'mp4', 'mov', 'webm', 'gif'],
          },
        ],
      });
      if (selection.canceled) return null;
      return selection.filePaths.flatMap((sourcePath) => {
        const declaredMimeType = declaredMimeTypeForPath(sourcePath);
        return declaredMimeType
          ? [{ sourcePath, declaredMimeType }]
          : [];
      });
    },
  });
  const autoRigJobService = new AutoRigJobService();
  removeAutoRigIpcHandlers = registerAutoRigIpcHandlers({
    resolveLibraryPsd: resourceImportHandlers.resolvePsd,
    projectService,
    getSavedProject: root => autosaveService?.getSavedProjectForRoot(root) ?? null,
    getMainWindow: () => mainWindow,
    autoRigJobService,
    assetImportService,
    getCurrentProjectSnapshot: root => autosaveService?.borrowValidatedSnapshot(root) ?? null,
    settleRecoveredSave: (root, saved, baseRevision, openInstanceId) =>
      autosaveService?.settleRecoveredFormalSave(root, saved, baseRevision, openInstanceId) ?? false,
  });
  const thumbnailCache = new CacheService();
  const thumbnailService = new ThumbnailService(thumbnailCache, thumbnailGenerator);
  const assetMetadataService = new AssetMetadataService({
    projectService,
    getCurrentProjectSnapshot: (projectRoot) =>
      autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
    thumbnailService,
    audioProbe: ffmpegAdapter,
  });
  removeAssetMetadataIpcHandlers = registerAssetMetadataIpcHandlers({
    getMainWindow: () => mainWindow,
    assetMetadataService,
  });
  const localDialogueRecognition = app.isPackaged
    ? new LocalDialogueRecognition(path.join(process.resourcesPath, 'local-asr'), mediaTools.ffmpegPath) : undefined;
  const assetThumbnailService = new AssetThumbnailService({
    borrowValidatedProject: (projectRoot) =>
      autosaveService?.borrowProjectForCanvas(projectRoot) ?? null,
    cache: thumbnailCache,
    thumbnailService,
  });
  assetCanvasImageService = new AssetCanvasImageService({
    onSourceChanges: publishCanvasImageSourceChanges,
    borrowValidatedProject: (projectRoot) =>
      autosaveService?.borrowProjectForCanvas(projectRoot) ?? null,
    embeddedVideoService: (flaEmbeddedVideoService = new FlaEmbeddedVideoService({
      flaImportService,
      projectService,
      getCurrentProjectSnapshot: (projectRoot) =>
        autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
      ffmpegAdapter,
    })),
  });
  const editorUrl = process.env.VITE_DEV_SERVER_URL ? new URL(process.env.VITE_DEV_SERVER_URL)
    : pathToFileURL(path.join(rendererDir, 'index.html'));
  displayImage = installAssetDisplay(session.defaultSession, () => mainWindow, editorUrl, {
    borrow: root => autosaveService?.borrowProjectForCanvas(root)
      ? autosaveService.borrowValidatedSnapshot(root) : null,
    thumbnail: assetThumbnailService, canvas: assetCanvasImageService,
  }, bindStartingDisplay);
  removeAssetLibraryIpcHandlers = registerAssetLibraryIpcHandlers({
    readCandidateImage: request => genesisVisual.readCandidateImage(request) ?? genesisScript.readCandidateImage(request),
    getMainWindow: () => mainWindow,
    assetDeleteService: new AssetDeleteService({
      projectService,
      getCurrentProjectSnapshot: (projectRoot) =>
        autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
    }),
    displayImage,
    assetThumbnailService,
    assetCanvasImageService,
    assetPreviewAudioService: new AssetPreviewAudioService({
      localDialogueRecognition,
      getCurrentProjectSnapshot: (projectRoot) =>
        autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
      borrowValidatedProject: (projectRoot) =>
        autosaveService?.borrowProjectForCanvas(projectRoot) ?? null,
      enableValidatedHashIndex: true,
      audioTiming: ffmpegAdapter,
    }),
  });
  flaAssetCommitService = new FlaAssetCommitService({
    projectService,
    getCurrentProjectSnapshot: (projectRoot) =>
      autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
    getSession: (sessionId) => flaImportService.getSession(sessionId),
  });
  const flaSoundService = new FlaSoundService(
    (sessionId, soundId) => flaImportService.getSoundSource(sessionId, soundId),
    (filePath, signal) => ffmpegAdapter.probeAudioFile(filePath, signal),
    assetImportService,
    (filePath, signal) => ffmpegAdapter.validateAudioDecode(filePath, signal),
    {
      getTimelineSession: (sessionId) => flaImportService.getSoundTimelineSession(sessionId),
      projectService,
    },
  );
  removeFlaImportIpcHandlers = registerFlaImportIpcHandlers({
    getMainWindow: () => mainWindow,
    flaImportService,
    flaAssetCommitService,
    flaSoundService,
    flaEmbeddedVideoService: flaEmbeddedVideoService ?? undefined,
    selectFlaSource,
    onInspectionStarting: () => flaPartPreviewService?.invalidateAll(),
  });

  // V2-R1 Static Snapshot (Issue #287).  The render session reuses the
  // existing FLA inspection session to obtain source bytes (same
  // sessionId), and delegates rasterization to a sandboxed window.
  const sourceLookupFor = (imports: FlaImportService) => ({
    getSource: (sessionId: string) => {
      const session = imports.getSession(sessionId);
      if (!session) return null;
      const { sourceBytes } = session;
      const { basename, sha256 } = session.ir.source;
      if (!sourceBytes || !basename || !sha256) return null;
      return {
        bytes: sourceBytes,
        basename,
        sha256,
        originalSourceSha256: session.originalSourceSha256 ?? sha256,
        archiveEntries: session.archiveEntries,
        actorSource: session.actorSource,
        media: session.ir.media,
        loadMedia: session.loadMedia,
        hydrateMedia: session.hydrateMedia,
      };
    },
  });
  const flaSessionSourceLookup = sourceLookupFor(flaImportService);
  const flaRasterizer = createResvgFlaRasterizer({ fallback: flaSnapshotWindowManager });
  const flaSnapshotSession = new FlaStaticSnapshotRenderSession({
    rasterizer: flaRasterizer,
    sourceLookup: flaSessionSourceLookup,
  });
  flaSnapshotRenderSession = flaSnapshotSession;
  const paintActorText = createActorTextPainter(() => mainWindow?.webContents);
  flaPartPreviewService = new FlaPartPreviewService({ paintActorText,
    flaImportService,
    renderSession: flaSnapshotSession,
    rasterizer: flaRasterizer,
  });
  removeFlaPartPreviewIpcHandlers = registerFlaPartPreviewIpcHandlers({
    getMainWindow: () => mainWindow,
    service: flaPartPreviewService,
  });
  flaCharacterCreateService = new FlaCharacterCreateService({
    projectService,
    partPreviewService: flaPartPreviewService,
    getCurrentProjectSnapshot: (projectRoot) => {
      const snapshot = autosaveService?.borrowValidatedSnapshot(projectRoot);
      return snapshot
        ? {
            projectRoot: snapshot.projectRoot,
            project: snapshot.project,
            revision: snapshot.revision,
            openInstanceId: snapshot.openInstanceId ?? null,
          }
        : null;
    },
  });
  removeFlaCharacterCreateIpcHandlers = registerFlaCharacterCreateIpcHandlers({
    getMainWindow: () => mainWindow,
    service: flaCharacterCreateService,
  });
  removeFlaSessionReleaseListener = flaImportService.onSessionReleased((sessionId) => {
    flaPartPreviewService?.invalidateSession(sessionId);
    flaFrameSequenceService?.cancel(sessionId);
    flaFrameSequenceService?.invalidateSequenceSession(sessionId);
    flaSoundService.cancelPreview(sessionId);
    flaEmbeddedVideoService?.cancelImportsForSession(sessionId);
    flaEmbeddedVideoService?.cancelVideoPreview(sessionId);
  });
  flaSnapshotCommitService = new FlaStaticSnapshotCommitService({
    projectService,
    getCurrentProjectSnapshot: (projectRoot) =>
      autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
    previewStore: flaSnapshotSession,
  });
  removeFlaSnapshotIpcHandlers = registerFlaStaticSnapshotIpcHandlers({
    getMainWindow: () => mainWindow,
    renderSession: flaSnapshotSession,
    commitService: flaSnapshotCommitService,
    windowManager: flaSnapshotWindowManager,
  });

  // V2-R2 Frame Sequence (Issue #294 R2-C / R2-D / R2-G / R2-F).
  // R2 does NOT introduce a parallel renderer; it reuses the R1
  // rasterizer for every per-frame raster and the R1 source bytes
  // already retained by FlaImportService for the inspection session.
  flaFrameSequenceService = new FlaFrameSequenceService({
    rasterizer: flaRasterizer,
  });
  // R2-B (Corrective B): forward typed per-frame progress to the
  // renderer over the dedicated narrow channel. Progress can never
  // mutate the Project; only the active request's subscriber listens.
  flaFrameSequenceService.subscribe((progress) => {
    const window = mainWindow;
    if (window && !window.isDestroyed()) {
      window.webContents.send(IPC_CHANNELS.FLA_FRAME_SEQUENCE_PROGRESS, progress);
    }
  });
  flaFrameSequenceCommitService = new FlaFrameSequenceCommitService({
    projectService,
    getCurrentProjectSnapshot: (projectRoot) =>
      autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
    getAnimationContext: async (sessionId, renderTargetId, sequenceId) => {
      const session = flaImportService.getSession(sessionId);
      const bytes = session?.sourceBytes;
      if (!session || !bytes) return null;
      const findTarget = async (includeAuthoredStates: boolean) => {
        const catalog = await buildRenderableTargetCatalog(
          bytes,
          createFlaStaticSnapshotBitmapMediaLookup(session.ir.media),
          { metadataOnlyBitmaps: Boolean(session.loadMedia), includeAuthoredStates,
            sequenceTargetId: includeAuthoredStates ? undefined : renderTargetId },
        );
        return catalog.ok ? catalog.entries.find(entry => entry.target.renderTargetId === renderTargetId)?.target : undefined;
      };
      const target = await findTarget(false) ?? await findTarget(true);
      if (!target) return null;
      const motionOccurrence = await libraryInspection.motionForSequence(sessionId, sequenceId,
        source => libraryShelf.mayPreview(source) && libraryShelf.canOperateLexical(source, 2));
      if (motionOccurrence === null) return null;
      return {
        ...(motionOccurrence && { motionOccurrence }),
        source: {
          basename: session.ir.source.basename,
          sha256: session.ir.source.sha256,
        },
        originalSourceSha256:
          session.originalSourceSha256 ?? session.ir.source.sha256,
        sourceFps: session.ir.document.frameRate,
        documentCanvas: {
          width: session.ir.document.width,
          height: session.ir.document.height,
        },
        target: {
          renderTargetId: target.renderTargetId,
          kind: target.kind,
          userLabel: target.userLabel,
          sourceLibraryItemName: target.sourceLibraryItemName,
          frameCount: target.frameCount,
        },
      };
    },
    sequenceStore: {
      isLatestAcceptedSequence: (sessionId, requestId) =>
        flaFrameSequenceService?.isLatestAcceptedSequence(sessionId, requestId) ?? false,
      getConfirmedSequence: (requestId) =>
        flaFrameSequenceService?.getConfirmedSequence(requestId) ?? null,
      releaseSequence: (requestId) =>
        flaFrameSequenceService?.releaseSequence(requestId),
    },
  });
  removeFlaFrameSequenceIpcHandlers = registerFlaFrameSequenceIpcHandlers({
    getMainWindow: () => mainWindow,
    sequenceService: flaFrameSequenceService,
    commitService: flaFrameSequenceCommitService,
    sourceLookup: flaSessionSourceLookup,
  });
  flaGraphicInstanceCommitService = new FlaGraphicInstanceCommitService({
    projectService,
    partPreviewService: flaPartPreviewService,
    onRecoveryRequired: (sessionId) => {
      flaImportService.cancel({ sessionId });
      flaSnapshotSession.cancel({ format: 'fla-static-snapshot-cancel', version: 1, sessionId });
    },
    onProjectRollback: (projectRoot, previous, failedProject) => {
      autosaveService?.restoreAfterFailedSave({
        projectRoot,
        project: previous.project,
        revision: previous.revision,
        dirty: previous.dirty ?? true,
        ...(previous.openInstanceId == null ? {} : { openInstanceId: previous.openInstanceId }),
      }, failedProject);
    },
    getCurrentProjectSnapshot: (projectRoot) => {
      const snapshot = autosaveService?.borrowValidatedSnapshot(projectRoot);
      return snapshot
        ? {
            project: snapshot.project,
            revision: snapshot.revision,
            openInstanceId: snapshot.openInstanceId ?? null,
            dirty: snapshot.dirty,
          }
        : null;
    },
  });
  removeFlaGraphicInstanceIpcHandlers = registerFlaGraphicInstanceIpcHandlers({
    getMainWindow: () => mainWindow,
    service: flaGraphicInstanceCommitService,
  });
  unsavedCloseController = new UnsavedCloseController({
    getDirtyProject: () =>
      autosaveService?.getDirtyProjectSnapshot() ?? null,
    getCurrentProject: () => autosaveService?.getSingleTrackedProjectSnapshot() ?? null,
    prompt: async (project, intent) => {
      const window = mainWindow;
      if (!window || window.isDestroyed()) return 'cancel';
      const result = await dialog.showMessageBox(
        window,
        createUnsavedCloseDialogOptions(project.project.name, intent),
      );
      return result.response === 0
        ? 'save'
        : result.response === 1
          ? 'discard'
          : 'cancel';
    },
    save: async (snapshot) => {
      if (!projectService) throw new Error('Project service is unavailable.');
      const saved = await projectService.save(
        snapshot.projectRoot,
        snapshot.project,
        snapshot.revision,
      );
      const window = mainWindow;
      if (window && !window.isDestroyed()) {
        const proceed = await confirmSavedPerformanceIssues(saved, options => dialog.showMessageBox(window, options),
          shotId => performances.retrySavedPerformances(saved.project.id, saved.projectRoot, shotId),
          () => performances.readSavedPerformanceIssues(saved.project.id, saved.projectRoot));
        return { proceed };
      }
    },
    confirmHistoryBeforeExit: async (discarded) => {
      const snapshot = discarded ?? autosaveService?.getSingleTrackedProjectSnapshot();
      const window = mainWindow;
      if (snapshot && window && !window.isDestroyed()) {
        return confirmSavedPerformanceIssues(snapshot, options => dialog.showMessageBox(window, options),
          shotId => performances.retrySavedPerformances(snapshot.project.id, snapshot.projectRoot, shotId),
          () => performances.readSavedPerformanceIssues(snapshot.project.id, snapshot.projectRoot), false);
      }
    },
    discard: async (snapshot, intent) => {
      if (!autosaveService) {
        throw new Error('Autosave service is unavailable.');
      }
      return autosaveService.discard(
        snapshot.projectRoot,
        snapshot.project.id,
        { retainTracking: intent === 'close' },
      );
    },
    reportSaveFailure: (snapshot, error, intent) => {
      console.error('Save before close failed.', error);
      dialog.showErrorBox(
        '无法保存项目',
        intent === 'switch'
          ? `“${snapshot.project.name}”保存失败，仍将停留在当前项目。请检查磁盘和目录权限后重试。`
          : `“${snapshot.project.name}”保存失败，窗口将保持打开。请检查磁盘和目录权限后重试。`,
      );
    },
    reportDiscardFailure: (snapshot, error, intent) => {
      console.error('Discard before close failed.', error);
      dialog.showErrorBox(
        intent === 'switch'
          ? '无法放弃修改并安全切换'
          : '无法放弃修改并安全退出',
        intent === 'switch'
          ? `“${snapshot.project.name}”的恢复数据清理失败，仍将停留在当前项目。请检查磁盘和目录权限后重试。`
          : `“${snapshot.project.name}”的恢复数据清理失败，窗口将保持打开。请检查磁盘和目录权限后重试。`,
      );
    },
  });

  rendererCloseSynchronizer = new RendererCloseSynchronizer({
    getWindow: () => mainWindow,
    send: (window, request) => {
      window.webContents.send(
        IPC_CHANNELS.NATIVE_CLOSE_SYNC_REQUEST,
        request,
      );
    },
  });
  const onNativeCloseSyncResponse = (
    event: IpcMainEvent,
    rawResponse: unknown,
  ): void => {
    rendererCloseSynchronizer?.handleResponse(
      event.sender.id,
      rawResponse,
    );
  };
  ipcMain.on(
    IPC_CHANNELS.NATIVE_CLOSE_SYNC_RESPONSE,
    onNativeCloseSyncResponse,
  );
  removeNativeCloseSyncListener = () =>
    ipcMain.removeListener(
      IPC_CHANNELS.NATIVE_CLOSE_SYNC_RESPONSE,
      onNativeCloseSyncResponse,
    );

  const libraryInspection = createDesktopFlaInspectionJobs(flaImportService, flaSnapshotSession, flaPartPreviewService,
    flaFrameSequenceService ? {
      store: flaFrameSequenceService,
      render: renderFlaFrameSequence.bind(null, { sequenceService: flaFrameSequenceService, sourceLookup: flaSessionSourceLookup }),
    } : undefined, flaEmbeddedVideoService ?? undefined);
  arsenalForeground.connect(blocked => libraryInspection.setQueueForegroundBlocked(blocked));
  let openingSession: Promise<void> | undefined;
  let automation: Promise<() => void>;
  try {
    desktopExportJobs = createDesktopExportJobs(exportPreparationService, exportService, startFormalExport,
      preparationOptions.getCurrentProjectSnapshot,
      projectService);
    const footReferenceVideo = flaEmbeddedVideoService;
    let footReferenceModel: LocalOnnxRuntimeService | undefined;
    // Native pose work is independent; only text/filter fallbacks share the single browser window.
    let actorBrowser = Promise.resolve();
    episodeProduction = new EpisodeProductionService({ flaImportService, structureFiles: true,
      createActorSession: () => {
        const imports = flaImportService.forkActorSession();
        let created = 0;
        const rasterizer = createResvgFlaRasterizer({ fallback: {
          get snapshotWindowsCreated() { return created; },
          rasterize(input) {
            const frame = actorBrowser.then(async () => {
              const before = flaSnapshotWindowManager.snapshotWindowsCreated;
              try { return await flaSnapshotWindowManager.rasterize(input); }
              finally { created += flaSnapshotWindowManager.snapshotWindowsCreated - before; }
            });
            actorBrowser = frame.then(() => undefined, () => undefined);
            return frame;
          },
          cancel: id => flaSnapshotWindowManager.cancel(id),
        } });
        const renderSession = new FlaStaticSnapshotRenderSession({ rasterizer, sourceLookup: sourceLookupFor(imports) });
        const preview = new FlaPartPreviewService({ paintActorText, flaImportService: imports, renderSession, rasterizer, wallTimeMs: 110000 });
        return { flaImportService: imports, partPreviewService: preview, rasterizer,
          close() { preview.close(); renderSession.close(); imports.close(); } };
      },
      partPreviewService: new FlaPartPreviewService({ paintActorText, flaImportService, renderSession: flaSnapshotSession,
        rasterizer: flaRasterizer, wallTimeMs: 110000 }),
      rasterizer: flaRasterizer, audioProbe: ffmpegAdapter, productionCache });
    automation = startDesktopAutomation({
      registerMaintenanceCheck: check => { productionSettled = check; },
      libraryDirectoryIndex, libraryVisualSearch, libraryShelf,
      libraryKnowledge: { directory: arsenalStorage.knowledgeDirectory, assertDirectory: arsenalStorage.assertKnowledgeDirectory,
        readQueue: arsenalStorage.readKnowledgeQueue, queueOwner: arsenalStorage.queueOwner },
      retainedVideoDecoder: flaEmbeddedVideoService ?? undefined,
      referenceFootContacts: footReferenceVideo ? { snapshot: preparationOptions.getCurrentProjectSnapshot,
        analyze: input => analyzeReferenceFootContacts(input, footReferenceVideo, (footReferenceModel ??= new LocalOnnxRuntimeService())) } : undefined,
      ipcMain,
      getWindow: () => openingSession ? null : mainWindow,
      userData: app.getPath('userData'),
      appVersion: app.getVersion(),
      directorReviews: performances,
      importAssets,
      thumbnailGenerator,
      libraryAudioProbe: ffmpegAdapter,
      libraryVideo: libraryMedia,
      localDialogueRecognition,
      episodeEditor: createEpisodeEditorCommands({
        projects: projectService, autosave: autosaveService!, recovery: recoveryService,
        available: () => episodeWorker && !mainWindow && !openingSession && !quitting,
      }),
      ensureEpisodeSession: async () => {
        if (openingSession) return openingSession;
        if (!episodeWorker || mainWindow || quitting) return;
        openingSession = prepareEpisodeSession(bindEditorWindow);
        try { await openingSession; } finally { openingSession = undefined; }
      },
      openEpisodeEditor: async () => {
        if (openingSession) await openingSession;
        if (!(episodeWorker || drainingEpisode) || quitting) return;
        if (mainWindow) {
          if (episodeWorker && !mainWindow.isDestroyed()) {
            // Adopt the same instance, including all unsaved work and Undo.
            mainWindow.show();
            episodeWorker = false;
            void visualReuse.retryAfterWindowLoad();
          }
          return;
        }
        const wasWorker = episodeWorker;
        episodeWorker = false;
        try {
          await createApplicationWindows();
          void visualReuse.retryAfterWindowLoad();
        } catch (error) {
          episodeWorker = wasWorker;
          throw error;
        }
      },
      episodeProduction,
      seriesTemplates: { projects: projectService, snapshot: preparationOptions.getCurrentProjectSnapshot },
      seriesProduction,
      seriesContinuity,
      queueReady,
      get seriesDelivery() { return seriesDelivery; },
      allowWindowlessSeriesDelivery: () => episodeWorker && !quitting,
      readLiveProjectSnapshot: projectRoot => autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null,
      projectChangeEvents: true,
      readStill: (project, request) => assetCanvasImageService?.readFromValidatedProject(project, request)
        ?? Promise.reject(Error('Image service is unavailable.')),
      flaInspection: libraryInspection,
      frameObservation: frameObservationJobs ?? undefined,
      openRehearsalObservation: openRehearsalPlayer,
      idleRenderer: idleRendering,
      get exportQueue() {
        return productionQueue ? { worker: productionQueue, snapshot: preparationOptions.getCurrentProjectSnapshot } : undefined;
      },
      exportJobs: desktopExportJobs,
      resourceLibrary: (root, command) => runDesktopLibraryOperation(resourceLibrary, root, command),
      readSavedCameraBorrowSource: (root, token, video) => projectResourceImportService.readSavedCameraBorrowSource(root, token, video),
      selectResourceSource: createDesktopAutomationResourceSource(projectResourceImportService,
        projectRoot => autosaveService?.borrowValidatedSnapshot(projectRoot) ?? null),
      cliFile: app.isPackaged ? path.join(process.resourcesPath, 'automation', 'panda-live.cjs')
        : path.join(app.getAppPath(), 'scripts', 'panda-live.cjs'),
      ...(app.isPackaged && process.platform === 'win32'
        ? { cliLauncherFile: path.join(process.resourcesPath, 'automation', 'panda-live.cmd') } : {}),
    });
  } catch (error) {
    automation = Promise.reject(error);
  }
  void automation.catch(error => {
    console.error('Desktop automation could not start.', error);
    const stopFallback = quitting ? undefined : registerUnavailableDesktopAutomation(ipcMain, () => mainWindow);
    return () => {
      stopFallback?.();
      libraryShelf.close();
      void libraryVisualSearch.close();
      libraryDirectoryIndex.close();
    };
  }).then(stop => {
    if (quitting) stop();
    else stopDesktopAutomation = stop;
  });
  if (!episodeWorker) {
    await createApplicationWindows();
    if (quitting) return;
    void visualReuse.retryAfterWindowLoad();
  }
  app.on('activate', () => {
    if (!episodeWorker && !mainWindow && !quitting) {
      void createApplicationWindows().catch((error: unknown) => {
        console.error('Panda Stage failed to recreate its windows.', error);
      });
    }
  });
}

// The installed Windows launcher registers this before app.ready.
if (!app.isReady()) registerAssetScheme();

void app
  .whenReady()
  .then(initialize)
  .catch((error: unknown) => {
    console.error('Panda Stage failed to initialize.', error);
    const outputRoot = process.env.PANDA_STAGE_GATE_A_OUTPUT?.trim();
    const writeGateError = outputRoot
      ? mkdir(outputRoot, { recursive: true }).then(() =>
          writeFile(
            path.join(outputRoot, 'packaged-gate-error.json'),
            `${JSON.stringify(
              {
                status: 'FAIL',
                message: error instanceof Error ? error.message : String(error),
              },
              null,
              2,
            )}\n`,
            'utf8',
          ),
        )
      : Promise.resolve();
    void writeGateError.finally(() => app.exit(1));
  });

app.on('before-quit', (event) => {
  unsavedCloseGuard?.handleBeforeQuit(event);
});

app.on('will-quit', () => {
  quitting = true;
  arsenalForeground.stop();
  productionQueue?.close();
  productionQueue = undefined;
  releaseQueueProfile?.();
  releaseQueueProfile = undefined;
  idleRendering?.stop();
  idleRendering = undefined;
  stopDesktopAutomation?.();
  stopDesktopAutomation = null;
  frameObservationJobs?.cancelActiveCapture();
  frameObservationJobs = null;
  exportService?.cancelActiveJob();
  for (const failure of exportPreparationService?.disposeSync() ?? []) {
    console.error(
      `Export preparation shutdown cleanup failed for owned snapshot ${failure.snapshotId} at ${failure.ownedPath}: ${failure.error}. Takeover action: release the process holding this path, then remove only this exact owned snapshot directory.`,
    );
  }
  exportPreparationService = null;
  removeExportPreparationIpcHandlers?.();
  removeExportPreparationIpcHandlers = null;
  removeIpcHandlers?.();
  removeIpcHandlers = null;
  removeProjectIpcHandlers?.();
  removeProjectIpcHandlers = null;
  removeRecoveryIpcHandlers?.();
  removeRecoveryIpcHandlers = null;
  removeRecentProjectsIpcHandlers?.();
  removeRecentProjectsIpcHandlers = null;
  removeAssetImportIpcHandlers?.();
  removeAssetImportIpcHandlers = null;
  removeProjectResourceImportIpcHandlers?.();
  removeProjectResourceImportIpcHandlers = null;
  removeAssetMetadataIpcHandlers?.();
  removeAssetMetadataIpcHandlers = null;
  removeAssetLibraryIpcHandlers?.();
  removeAssetLibraryIpcHandlers = null;
  removeFlaImportIpcHandlers?.();
  removeFlaImportIpcHandlers = null;
  removeFlaSnapshotIpcHandlers?.();
  removeFlaSnapshotIpcHandlers = null;
  removeFlaPartPreviewIpcHandlers?.();
  removeFlaPartPreviewIpcHandlers = null;
  removeFlaCharacterCreateIpcHandlers?.();
  removeFlaCharacterCreateIpcHandlers = null;
  flaCharacterCreateService = null;
  flaPartPreviewService?.close();
  flaPartPreviewService = null;
  removeFlaSessionReleaseListener?.();
  removeFlaSessionReleaseListener = null;
  flaSnapshotRenderSession?.close();
  flaSnapshotRenderSession = null;
  flaSnapshotCommitService = null;
  // V2-R2 Frame Sequence: tear down the IPC handlers, settle any
  // in-flight sequence as RENDER_FAILED, then drop the service
  // references so the next launch starts clean.
  removeFlaFrameSequenceIpcHandlers?.();
  removeFlaFrameSequenceIpcHandlers = null;
  flaFrameSequenceService?.close();
  flaFrameSequenceService = null;
  flaFrameSequenceCommitService = null;
  removeFlaGraphicInstanceIpcHandlers?.();
  removeFlaGraphicInstanceIpcHandlers = null;
  removeAutoRigIpcHandlers?.();
  removeAutoRigIpcHandlers = null;
  flaGraphicInstanceCommitService = null;
  removeNativeCloseSyncListener?.();
  removeNativeCloseSyncListener = null;
  rendererCloseSynchronizer?.dispose();
  rendererCloseSynchronizer = null;
  void autosaveService?.stopAll();
  autosaveService = null;
  projectService = null;
  flaAssetCommitService = null;
  unsavedCloseController = null;
  unsavedCloseGuard = null;
  hiddenWindowManager.close();
  for (const helper of drawingHelpers) helper.close();
  disposeProjectVideoResources();
  assetCanvasImageService = null;
  flaEmbeddedVideoService = null;
  flaImportService.close();
});

app.on('window-all-closed', () => {
  if (episodeWorker) return;
  if (process.env.PANDA_STAGE_GATE_A === '1') return;
  if (process.platform !== 'darwin') {
    // Closing an editor is not an explicit Quit. Let the original service
    // finish publishing before releasing its helpers. Never restart a job.
    if (episodeProduction?.pendingExecution) {
      if (!drainingEpisode) void finishEpisodeOnClose();
      return;
    }
    app.quit();
  }
});

async function finishEpisodeOnClose() {
  drainingEpisode = true;
  try {
    while (!quitting && !mainWindow && episodeProduction?.pendingExecution)
      await episodeProduction.pendingExecution;
  } finally {
    drainingEpisode = false;
    if (!quitting && !mainWindow && !episodeWorker) app.quit();
  }
}
