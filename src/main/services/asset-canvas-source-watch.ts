import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { ASSET_CANVAS_IMAGE_CHANGE_BATCH_LIMIT, type AssetCanvasImageReadRequest } from '../../shared/asset-canvas-image-api';

const MAX_DIRECTORIES = 16;
const MAX_SOURCES_PER_DIRECTORY = 512;
const CHANGE_DELAY_MS = 60;
const sourceName = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;

type Source = { name: string; request: AssetCanvasImageReadRequest };
type Directory = {
  watcher: FSWatcher;
  sources: Map<string, Source>;
};

export function canvasImageRequestKey(request: AssetCanvasImageReadRequest): string {
  return `${request.projectRoot}\u0000${request.assetId}\u0000${request.sha256}`;
}

/** A bounded reverse map for active, already authorized and resolved files. */
export function createAssetCanvasSourceWatch(
  notify: (requests: AssetCanvasImageReadRequest[]) => void,
) {
  const directories = new Map<string, Directory>();
  const changed = new Map<string, AssetCanvasImageReadRequest>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    timer = undefined;
    const changes = [...changed.values()];
    changed.clear();
    for (let index = 0; index < changes.length; index += ASSET_CANVAS_IMAGE_CHANGE_BATCH_LIMIT) {
      notify(changes.slice(index, index + ASSET_CANVAS_IMAGE_CHANGE_BATCH_LIMIT));
    }
  };

  const invalidate = (parent: string, directory: Directory, name?: string) => {
    if (directories.get(parent) !== directory) return;
    for (const [key, source] of directory.sources) {
      if (name !== undefined && source.name !== name) continue;
      changed.set(key, source.request);
    }
    if (!timer && changed.size) {
      timer = setTimeout(flush, CHANGE_DELAY_MS);
      timer.unref();
    }
  };

  /** Called after Main has checked the tracked Project, type, pinned hash and path containment. */
  function track(sourcePath: string, request: AssetCanvasImageReadRequest): void {
    const parent = path.dirname(sourcePath);
    let directory = directories.get(parent);
    if (!directory) {
      try {
        const watcher = watch(parent, { persistent: false });
        const current: Directory = { watcher, sources: new Map() };
        watcher.on('change', (_, name) =>
          invalidate(parent, current, name == null ? undefined : sourceName(String(name))));
        watcher.on('error', () => {
          if (directories.get(parent) !== current) return;
          invalidate(parent, current);
          directories.delete(parent);
          watcher.close();
        });
        directory = current;
      } catch {
        // Watching is best effort, not a condition for loading a valid image.
        return;
      }
    }
    directories.delete(parent);
    directories.set(parent, directory);
    if (directories.size > MAX_DIRECTORIES) {
      const oldest = directories.keys().next().value!;
      directories.get(oldest)!.watcher.close();
      directories.delete(oldest);
    }
    const key = canvasImageRequestKey(request);
    for (const other of directories.values()) {
      if (other !== directory) other.sources.delete(key);
    }
    directory.sources.delete(key);
    directory.sources.set(key, { name: sourceName(path.basename(sourcePath)), request });
    if (directory.sources.size > MAX_SOURCES_PER_DIRECTORY) {
      directory.sources.delete(directory.sources.keys().next().value!);
    }
  }

  function clear(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
    changed.clear();
    for (const { watcher } of directories.values()) watcher.close();
    directories.clear();
  }

  return { track, clear };
}
