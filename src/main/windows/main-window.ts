import { BrowserWindow, screen } from 'electron';
import path from 'node:path';
import { preloadDir, rendererDir } from '../runtime-paths';
import { PRODUCT_PREVIEW_DIRTY_RECTS_QUERY } from '../../shared/preview/dirty-rects';

export interface MainWindowOptions {
  gateA?: boolean;
  issue816Acceptance?: boolean;
  show?: boolean;
  productionSession?: boolean;
  waitForServices?: boolean;
  onCreated?: (window: BrowserWindow) => void;
}

export async function createMainWindow(
  options: MainWindowOptions = {},
): Promise<BrowserWindow> {
  const { width: workAreaWidth, height: workAreaHeight } =
    screen.getPrimaryDisplay().workAreaSize;
  const window = new BrowserWindow({
    width: Math.min(1200, workAreaWidth),
    height: Math.min(760, workAreaHeight),
    minWidth: Math.min(800, workAreaWidth),
    minHeight: Math.min(560, workAreaHeight),
    show: false,
    ...(options.productionSession && { paintWhenInitiallyHidden: false }),
    webPreferences: {
      preload: path.join(preloadDir, 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      ...(options.waitForServices ? { additionalArguments: ['--panda-wait-for-editor-services'] } : {}),
    },
  });
  if (!options.productionSession && options.show !== false) {
    window.once('ready-to-show', () => window.show());
  }

  options.onCreated?.(window);
  const displayThumbnails = process.env.PANDA_STAGE_PROTOCOL_THUMBNAILS === '1';
  const previewDirtyRects = process.env.PANDA_STAGE_PREVIEW_DIRTY_RECTS === '1';
  const developmentUrl = process.env.VITE_DEV_SERVER_URL;
  if (developmentUrl) {
    const url = new URL(developmentUrl);
    if (options.productionSession) url.searchParams.set('productionSession', '1');
    if (displayThumbnails) url.searchParams.set('protocolThumbnails', '1');
    if (options.gateA) url.searchParams.set('gateA', '1');
    if (previewDirtyRects) url.searchParams.set(PRODUCT_PREVIEW_DIRTY_RECTS_QUERY, '1');
    if (options.issue816Acceptance) {
      url.searchParams.set('issue816Acceptance', '1');
    }
    await window.loadURL(url.toString());
  } else {
    const query = {
      ...(options.productionSession ? { productionSession: '1' } : {}),
      ...(displayThumbnails ? { protocolThumbnails: '1' } : {}),
      ...(options.gateA ? { gateA: '1' } : {}),
      ...(previewDirtyRects ? { [PRODUCT_PREVIEW_DIRTY_RECTS_QUERY]: '1' } : {}),
      ...(options.issue816Acceptance ? { issue816Acceptance: '1' } : {}),
    };
    await window.loadFile(
      path.join(rendererDir, 'index.html'),
      Object.keys(query).length > 0 ? { query } : undefined,
    );
  }

  return window;
}
