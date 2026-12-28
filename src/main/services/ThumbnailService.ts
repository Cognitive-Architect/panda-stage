import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CacheService,
  THUMBNAIL_MAX_EDGE,
} from './CacheService';
import { MediaInspectionService } from './MediaInspectionService';
import { renderSvgPng } from './SafeImageConversionService';

const MAX_STDERR_CHARS = 8_000;
const DEFAULT_MAX_THUMBNAIL_CONCURRENCY = 4;

export interface NativeImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }): {
    toPNG(): Buffer;
  };
  toPNG(): Buffer;
}

export interface NativeImageFactory {
  createFromBuffer(buffer: Buffer): NativeImageLike;
}

/** Fast in-process PNG/JPEG thumbnail generator using Electron nativeImage,
 * transparently falling back to FFmpeg when unsupported or empty. */
export class NativeImageThumbnailGenerator implements ThumbnailGenerator {
  constructor(
    private readonly fallback: ThumbnailGenerator,
    private readonly nativeImageFactory: NativeImageFactory,
  ) {}

  async generate(
    sourcePath: string,
    outputPath: string,
    sourceWidth: number,
    sourceHeight: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw new ThumbnailGenerationError(
        'cancelled',
        `Thumbnail generation was cancelled for ${path.basename(sourcePath)}.`,
      );
    }
    const ext = path.extname(sourcePath).toLowerCase();
    if (ext === '.png' || ext === '.jpg' || ext === '.jpeg') {
      try {
        const bytes = await readFile(path.resolve(sourcePath));
        if (signal?.aborted) {
          throw new ThumbnailGenerationError(
            'cancelled',
            `Thumbnail generation was cancelled for ${path.basename(sourcePath)}.`,
          );
        }
        const decoded = this.nativeImageFactory.createFromBuffer(bytes);
        if (!decoded.isEmpty()) {
          const measured = decoded.getSize();
          const width = measured.width > 0 ? measured.width : sourceWidth;
          const height = measured.height > 0 ? measured.height : sourceHeight;
          if (width > 0 && height > 0) {
            const scale = Math.min(1, THUMBNAIL_MAX_EDGE / Math.max(width, height));
            const targetWidth = Math.max(1, Math.min(THUMBNAIL_MAX_EDGE, Math.round(width * scale)));
            const targetHeight = Math.max(1, Math.min(THUMBNAIL_MAX_EDGE, Math.round(height * scale)));
            const png =
              scale < 1
                ? decoded.resize({ width: targetWidth, height: targetHeight, quality: 'good' }).toPNG()
                : decoded.toPNG();
            if (png.byteLength > 0) {
              await writeFile(path.resolve(outputPath), png);
              return;
            }
          }
        }
      } catch (error) {
        if (error instanceof ThumbnailGenerationError && error.kind === 'cancelled') {
          throw error;
        }
        // Fall through to FFmpeg for any non-standard or undecodable image.
      }
    }
    await this.fallback.generate(sourcePath, outputPath, sourceWidth, sourceHeight, signal);
  }
}

export interface ThumbnailGenerator {
  generate(
    sourcePath: string,
    outputPath: string,
    sourceWidth: number,
    sourceHeight: number,
    signal?: AbortSignal,
  ): Promise<void>;
}

export class ThumbnailGenerationError extends Error {
  constructor(
    readonly kind:
      | 'invalid-image'
      | 'processor-unavailable'
      | 'cancelled',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ThumbnailGenerationError';
  }
}

export class FFmpegThumbnailGenerator implements ThumbnailGenerator {
  constructor(private readonly ffmpegPath: string, private readonly maxEdge: number = THUMBNAIL_MAX_EDGE) {}

  async generate(
    sourcePath: string,
    outputPath: string,
    sourceWidth: number,
    sourceHeight: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (path.extname(sourcePath).toLowerCase() === '.svg') {
      await renderSvgPng(sourcePath, outputPath, this.maxEdge, signal);
      return;
    }
    const boxWidth = Math.min(this.maxEdge, sourceWidth);
    const boxHeight = Math.min(this.maxEdge, sourceHeight);
    const args = [
      '-v',
      'error',
      '-nostdin',
      '-y',
      '-i',
      path.resolve(sourcePath),
      '-frames:v',
      '1',
      '-vf',
      `scale=${boxWidth}:${boxHeight}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba`,
      '-f',
      'image2',
      '-vcodec',
      'png',
      path.resolve(outputPath),
    ];

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      const child = spawn(this.ffmpegPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        if (forceKillTimer) clearTimeout(forceKillTimer);
        signal?.removeEventListener('abort', abort);
        callback();
      };
      const abort = () => {
        if (settled) return;
        child.kill('SIGTERM');
        forceKillTimer = setTimeout(() => {
          if (!settled) child.kill('SIGKILL');
        }, 100);
      };
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      child.stderr.on('data', (chunk: Buffer | string) => {
        stderr = `${stderr}${chunk.toString()}`.slice(-MAX_STDERR_CHARS);
      });
      child.once('error', (error) => {
        finish(() => reject(
          new ThumbnailGenerationError(
            'processor-unavailable',
            `无法启动缩略图生成器处理“${path.basename(sourcePath)}”。`,
            { cause: error },
          ),
        ));
      });
      child.once('close', (code, exitSignal) => {
        if (signal?.aborted) {
          finish(() => reject(
            new ThumbnailGenerationError(
              'cancelled',
              `Thumbnail generation was cancelled for ${path.basename(sourcePath)}.`,
            ),
          ));
          return;
        }
        if (code === 0) {
          finish(resolve);
          return;
        }
        finish(() => reject(
          new ThumbnailGenerationError(
            'invalid-image',
            `无法解码图片“${path.basename(sourcePath)}”并生成缩略图。`,
            {
              cause: new Error(
                `FFmpeg exited with code ${String(code)} and signal ${String(exitSignal)}: ${stderr}`,
              ),
            },
          ),
        ));
      });
    });
  }
}

export interface ThumbnailDescriptor {
  relativePath: string;
  width: number;
  height: number;
  cacheHit: boolean;
}

export interface ThumbnailServiceOptions {
  maxConcurrency?: number;
}

export class ThumbnailService {
  private readonly maxConcurrency: number;
  private activeGenerations = 0;
  private readonly generationQueue: Array<() => void> = [];

  constructor(
    private readonly cache: CacheService,
    private readonly generator: ThumbnailGenerator,
    private readonly inspection = new MediaInspectionService(),
    options: ThumbnailServiceOptions = {},
  ) {
    this.maxConcurrency = Math.max(
      1,
      Math.floor(options.maxConcurrency ?? DEFAULT_MAX_THUMBNAIL_CONCURRENCY),
    );
  }

  private async withGenerationSlot<T>(
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new ThumbnailGenerationError('cancelled', 'Thumbnail generation was cancelled.');
    }
    if (this.activeGenerations >= this.maxConcurrency) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const index = this.generationQueue.indexOf(grant);
          if (index >= 0) this.generationQueue.splice(index, 1);
          reject(new ThumbnailGenerationError('cancelled', 'Thumbnail generation was cancelled.'));
        };
        const grant = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.generationQueue.push(grant);
      });
    }
    this.activeGenerations += 1;
    try {
      return await task();
    } finally {
      this.activeGenerations -= 1;
      const next = this.generationQueue.shift();
      next?.();
    }
  }

  async ensureThumbnail(input: {
    projectRoot: string;
    sourcePath: string;
    sha256: string;
    width: number;
    height: number;
    signal?: AbortSignal;
  }): Promise<ThumbnailDescriptor> {
    const cacheKey = this.cache.thumbnailKey(input.sha256);
    if (await this.cache.hasThumbnail(input.projectRoot, cacheKey)) {
      try {
        const cachedPath = this.cache.thumbnailPath(
          input.projectRoot,
          cacheKey,
        );
        const dimensions = await this.inspectThumbnail(cachedPath);
        return {
          relativePath:
            this.cache.thumbnailRelativePath(cacheKey),
          ...dimensions,
          cacheHit: true,
        };
      } catch {
        await this.cache.removeThumbnail(input.projectRoot, cacheKey);
      }
    }

    let generatedDimensions:
      | { width: number; height: number }
      | undefined;
    const cached = await this.cache.ensureThumbnail(
      input.projectRoot,
      cacheKey,
      async (temporaryPath) => {
        await this.withGenerationSlot(input.signal, async () => {
          await this.generator.generate(
            input.sourcePath,
            temporaryPath,
            input.width,
            input.height,
            input.signal,
          );
          generatedDimensions =
            await this.inspectThumbnail(temporaryPath);
        });
      },
    );
    const dimensions =
      generatedDimensions ?? (await this.inspectThumbnail(cached.filePath));
    return {
      relativePath: cached.relativePath,
      ...dimensions,
      cacheHit: cached.cacheHit,
    };
  }

  private async inspectThumbnail(
    filePath: string,
  ): Promise<{ width: number; height: number }> {
    const inspected = await this.inspection.inspect(filePath, 'image/png');
    if (
      inspected.kind !== 'image' ||
      inspected.width === undefined ||
      inspected.height === undefined ||
      inspected.width > THUMBNAIL_MAX_EDGE ||
      inspected.height > THUMBNAIL_MAX_EDGE
    ) {
      throw new ThumbnailGenerationError(
        'invalid-image',
        `缩略图“${path.basename(filePath)}”尺寸无效。`,
      );
    }
    return { width: inspected.width, height: inspected.height };
  }
}
