import { describe, expect, it, vi } from 'vitest';
import type { Project } from '../../src/domain';
import type { BrowserWindow, Session } from 'electron';
import { AssetDisplayProtocol, installAssetDisplay } from '../../src/main/services/AssetDisplayProtocol';

function setup() {
  const asset = { kind: 'image', id: 'asset', mimeType: 'image/png', sha256: 'a'.repeat(64), relativePath: 'assets/test.png' };
  const request = { projectRoot: 'private-project', assetId: asset.id, sha256: asset.sha256, purpose: 'thumbnail' as const };
  const snapshot = { project: { id: 'project', assets: [asset] } as unknown as Project, openInstanceId: 1 };
  const readBytes = vi.fn(async () => ({ ok: true as const, status: 'ready' as const, assetId: asset.id, bytes: Buffer.from([1,2,3]) }));
  const window = { windowId: 5, origin: 'null' };
  const service = new AssetDisplayProtocol({ borrow: () => snapshot, thumbnail: { readBytes }, canvas: { read: vi.fn() } }, () => window);
  const issue = () => {
    const result = service.issue(request);
    if (result.status !== 'ready') throw Error('expected ticket');
    return result.url;
  };
  const read = (url: string, origin = 'null', method = 'GET') => service.respond(new Request(url, { method, headers: { Origin: origin } }));
  return { asset, request, service, issue, read, readBytes, snapshot, window };
}

describe('editor display tickets', () => {
  it('requires an exact one-use URL and editor origin, returning verified PNG bytes without cache', async () => {
    const { issue, read, readBytes } = setup();
    const url = issue();
    expect(url).not.toContain('private-project');
    expect((await read(url + '?path=x')).status).toBe(403);
    expect((await read(url, 'https://example.org')).status).toBe(403);
    expect((await read(url, 'null', 'POST')).status).toBe(403);
    const result = await read(url);
    expect(result.headers.get('Cache-Control')).toBe('no-store');
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([1,2,3]));
    expect((await read(url)).status).toBe(403);
    expect(readBytes).toHaveBeenCalledTimes(1);
  });

  it('rejects a reopened project, a changed source during IO, and an expired or cleared ticket', async () => {
    const { issue, read, snapshot, asset, service, readBytes } = setup();
    const old = issue();
    snapshot.openInstanceId++;
    expect((await read(old)).status).toBe(409);
    expect(readBytes).not.toHaveBeenCalled();
    const inFlight = read(issue());
    asset.relativePath = 'assets/replacement.png';
    expect((await inFlight).status).toBe(409);
    const expired = issue();
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try { expect((await read(expired)).status).toBe(409); } finally { time.mockRestore(); }
    const closed = issue();
    service.clear();
    expect((await read(closed)).status).toBe(403);
  });

  it('blocks other windows and child frames even when file requests have no Origin', () => {
    const onBeforeRequest = vi.fn();
    const handle = vi.fn();
    const session = { webRequest: { onBeforeRequest }, protocol: { handle } } as unknown as Session;
    const mainFrame = {};
    const url = new URL('file:///editor/index.html');
    const webContents = { id: 7, getURL: () => url.href, mainFrame };
    const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
    installAssetDisplay(session, () => win, url, {
      borrow: () => null, thumbnail: { readBytes: vi.fn() }, canvas: { read: vi.fn() },
    });
    const intercept = onBeforeRequest.mock.calls[0]![1];
    const check = (webContentsId: number, frame: object, resourceType: string) => {
      const respond = vi.fn();
      intercept({ webContentsId, frame, resourceType }, respond);
      return respond.mock.calls[0]![0].cancel;
    };
    expect(check(7, mainFrame, 'xhr')).toBe(false);
    expect(check(7, mainFrame, 'image')).toBe(false);
    expect(check(8, mainFrame, 'xhr')).toBe(true);
    expect(check(7, {}, 'image')).toBe(true);
    expect(check(7, mainFrame, 'script')).toBe(true);
    webContents.getURL = () => 'file:///unrelated/page.html';
    expect(check(7, mainFrame, 'xhr')).toBe(true);
  });

  it('keeps unsupported candidates on the old reader but fails a mismatched hash', () => {
    const { service, request, asset } = setup();
    expect(service.issue({ ...request, assetId: 'candidate' }).status).toBe('unsupported');
    asset.sha256 = 'b'.repeat(64);
    expect(service.issue(request).status).toBe('stale');
  });
});
