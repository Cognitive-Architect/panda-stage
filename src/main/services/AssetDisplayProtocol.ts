import { randomUUID } from 'node:crypto';
import type { BrowserWindow, Session } from 'electron';
import type { Project } from '../../domain';
import type { AssetThumbnailService } from './AssetThumbnailService';
import type { AssetCanvasImageService } from './AssetCanvasImageService';

type ImageRequest = { projectRoot: string; assetId: string; sha256: string; purpose: 'thumbnail' | 'canvas' };
type Snapshot = { project: Project; openInstanceId?: number };
type Ticket = {
  request: ImageRequest; projectId: string; instance: number; path: string;
  expires: number; windowId: number; origin: string;
};
type Source = {
  borrow(root: string): Snapshot | null;
  thumbnail: Pick<AssetThumbnailService, 'readBytes'>;
  canvas: Pick<AssetCanvasImageService, 'read'>;
};
const prefix = 'panda-asset://display/';
const denied = () => new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });

/** One use, no file names or bytes in the URL. Only the live editor can issue
 * tickets. A project edit can keep the exact same asset across revisions. */
export class AssetDisplayProtocol {
  private readonly tickets = new Map<string, Ticket>();

  constructor(private readonly source: Source,
    private readonly editor: () => { windowId: number; origin: string } | undefined) {}

  issue(request: ImageRequest) {
    const window = this.editor();
    const snapshot = this.source.borrow(request.projectRoot);
    const asset = snapshot?.project.assets.find(row => row.id === request.assetId);
    if (!window || snapshot?.openInstanceId == null || asset?.kind !== 'image' ||
        !['image/png', 'image/jpeg', 'image/webp'].includes(asset.mimeType)) return { status: 'unsupported' } as const;
    if (asset.sha256 !== request.sha256) return { status: 'stale' } as const;
    const now = Date.now();
    for (const [url, ticket] of this.tickets) {
      if (ticket.expires > now) break;
      this.tickets.delete(url);
    }
    const url = prefix + randomUUID();
    this.tickets.set(url, { request, ...window, projectId: snapshot.project.id, instance: snapshot.openInstanceId,
      path: asset.relativePath, expires: now + 30_000 });
    return { status: 'ready', url } as const;
  }

  clear() { this.tickets.clear(); }

  private current(ticket: Ticket) {
    const { request, instance, projectId } = ticket;
    const window = this.editor();
    if (!window || window.windowId !== ticket.windowId || window.origin !== ticket.origin || ticket.expires <= Date.now()) return false;
    const snapshot = this.source.borrow(request.projectRoot);
    return snapshot?.openInstanceId === instance && snapshot.project.id === projectId &&
      snapshot.project.assets.some(row => row.id === request.assetId && row.kind === 'image' &&
        row.sha256 === request.sha256 && row.relativePath === ticket.path);
  }

  async respond(request: Request): Promise<Response> {
    const ticket = this.tickets.get(request.url);
    const origin = request.headers.get('Origin');
    if (!ticket || request.method !== 'GET') return denied();
    // Electron can omit Origin on a custom-scheme fetch. The webRequest
    // listener still checks the exact editor frame before dispatch.
    const thumbnailFetch = origin === null && ticket.request.purpose === 'thumbnail';
    if (!thumbnailFetch && origin !== ticket.origin) return denied();
    this.tickets.delete(request.url);
    const headers = { 'Access-Control-Allow-Origin': ticket.origin, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (!this.current(ticket)) return new Response(null, { status: 409, headers });
    const { purpose, ...source } = ticket.request;
    try {
      const image = purpose === 'thumbnail'
        ? await this.source.thumbnail.readBytes(source)
        : await this.source.canvas.read(source);
      if (!this.current(ticket)) return new Response(null, { status: 409, headers });
      if (!image.ok || image.status !== 'ready') {
        return Response.json(image, { status: 404, headers });
      }
      const mime = 'mimeType' in image ? image.mimeType : 'image/png';
      return new Response(image.bytes, { headers: { ...headers, 'Content-Type': mime } });
    } catch {
      return new Response(null, { status: 500, headers });
    }
  }
}

export type BindAssetDisplay = (display: AssetDisplayProtocol) => void;

// Chromium takes the document's protocol handlers at navigation. The installed
// editor navigates before Main is ready, so reserve the route without granting
// access until the editor-frame guard and image services are installed.
export function registerAssetDisplay(session: Session): BindAssetDisplay | null {
  let display: AssetDisplayProtocol | undefined;
  try {
    session.protocol.handle('panda-asset', request => display?.respond(request) ?? denied());
    return service => { display = service; };
  } catch {
    return null;
  }
}

export function installAssetDisplay(session: Session, getWindow: () => BrowserWindow | null,
  editorUrl: URL, source: Source, bind = registerAssetDisplay(session)): AssetDisplayProtocol | undefined {
  if (!bind) return undefined;
  const editor = () => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    const url = win.webContents.getURL();
    if (!url) return;
    const page = new URL(url);
    if (page.protocol !== editorUrl.protocol || page.host !== editorUrl.host || page.pathname !== editorUrl.pathname) return;
    return { windowId: win.webContents.id, origin: page.protocol === 'file:' ? 'file://' : page.origin };
  };
  const display = new AssetDisplayProtocol(source, editor);
  try {
    // file: pages can share an opaque origin. Check the requesting frame as
    // well as the origin, before a request can consume a ticket.
    // Other privileged renderers use isolated sessions.
    session.webRequest.onBeforeRequest({ urls: [prefix + '*'] }, (details, callback) => {
      const window = editor();
      const allowed = window && details.webContentsId === window.windowId &&
        details.frame === getWindow()?.webContents.mainFrame &&
        (details.resourceType === 'image' || details.resourceType === 'xhr');
      callback({ cancel: !allowed });
    });
    bind(display);
    return display;
  } catch {
    return undefined;
  }
}
