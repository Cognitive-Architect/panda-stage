import {
  copyFile,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CacheService,
} from '../../src/main/services/CacheService';
import {
  NativeImageThumbnailGenerator,
  ThumbnailService,
  type ThumbnailGenerator,
} from '../../src/main/services/ThumbnailService';

const fixture = path.resolve('tests/fixtures/assets/熊猫 图片.png');
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-cache-'));
  temporaryDirectories.push(root);
  return root;
}

class FixtureThumbnailGenerator implements ThumbnailGenerator {
  calls = 0;

  async generate(
    _sourcePath: string,
    outputPath: string,
  ): Promise<void> {
    this.calls += 1;
    await copyFile(fixture, outputPath);
  }
}

describe('thumbnail cache services', () => {
  it('binds the cache key to schema version, max edge, and asset hash', () => {
    const cache = new CacheService();
    const hash = 'b'.repeat(64);
    expect(cache.thumbnailKey(hash)).toBe(`v1-max256-${hash}.png`);
    expect(cache.thumbnailRelativePath(cache.thumbnailKey(hash))).toBe(
      `cache/asset-thumbnails/v1-max256-${hash}.png`,
    );
    expect(() => cache.thumbnailPath('D:\\project', '../escape.png')).toThrow(
      /unsafe/iu,
    );
  });

  it('creates, hits, deletes, and rebuilds a bounded thumbnail', async () => {
    const root = await projectRoot();
    const cache = new CacheService();
    const generator = new FixtureThumbnailGenerator();
    const service = new ThumbnailService(cache, generator);
    const input = {
      projectRoot: root,
      sourcePath: fixture,
      sha256: 'c'.repeat(64),
      width: 16,
      height: 12,
    };

    const created = await service.ensureThumbnail(input);
    const hit = await service.ensureThumbnail(input);
    await writeFile(
      cache.thumbnailPath(root, cache.thumbnailKey(input.sha256)),
      'corrupt cache',
    );
    const repaired = await service.ensureThumbnail(input);
    await cache.removeThumbnail(root, cache.thumbnailKey(input.sha256));
    const rebuilt = await service.ensureThumbnail(input);

    expect(created).toMatchObject({
      width: 16,
      height: 12,
      cacheHit: false,
    });
    expect(hit.cacheHit).toBe(true);
    expect(repaired.cacheHit).toBe(false);
    expect(rebuilt.cacheHit).toBe(false);
    expect(generator.calls).toBe(3);
  });

  it('cleans temporary files when an atomic cache commit fails', async () => {
    const root = await projectRoot();
    const cache = new CacheService({
      beforeCommit: () => {
        throw new Error('Injected cache commit failure.');
      },
    });
    const generator = new FixtureThumbnailGenerator();
    const service = new ThumbnailService(cache, generator);

    await expect(
      service.ensureThumbnail({
        projectRoot: root,
        sourcePath: fixture,
        sha256: 'd'.repeat(64),
        width: 16,
        height: 12,
      }),
    ).rejects.toThrow('Injected cache commit failure.');

    const entries = await readdir(
      path.join(root, 'cache', 'asset-thumbnails'),
    );
    expect(entries).toEqual([]);
  });

  it('bounds concurrent thumbnail generation and uses NativeImageThumbnailGenerator with fallback', async () => {
    const root = await projectRoot();
    const cache = new CacheService();
    let inFlight = 0;
    let peakInFlight = 0;
    const boundedGenerator: ThumbnailGenerator = {
      async generate(_sourcePath, outputPath) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        await copyFile(fixture, outputPath);
        inFlight -= 1;
      },
    };
    const service = new ThumbnailService(cache, boundedGenerator, undefined, {
      maxConcurrency: 2,
    });
    await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        service.ensureThumbnail({
          projectRoot: root,
          sourcePath: fixture,
          sha256: String(index + 1).repeat(64),
          width: 16,
          height: 12,
        }),
      ),
    );
    expect(peakInFlight).toBeLessThanOrEqual(2);

    const fixtureBytes = await import('node:fs/promises').then((fs) => fs.readFile(fixture));
    const fallbackCalls = { count: 0 };
    const fallback: ThumbnailGenerator = {
      async generate(_sourcePath, outputPath) {
        fallbackCalls.count += 1;
        await copyFile(fixture, outputPath);
      },
    };
    const fastOutput = path.join(root, 'native-fast.png');
    const fastGen = new NativeImageThumbnailGenerator(fallback, {
      createFromBuffer: () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 512, height: 256 }),
        resize: () => ({ toPNG: () => fixtureBytes }),
        toPNG: () => fixtureBytes,
      }),
    });
    await fastGen.generate(fixture, fastOutput, 512, 256);
    expect(fallbackCalls.count).toBe(0);

    const fallbackOutput = path.join(root, 'native-fallback.png');
    const emptyGen = new NativeImageThumbnailGenerator(fallback, {
      createFromBuffer: () => ({
        isEmpty: () => true,
        getSize: () => ({ width: 0, height: 0 }),
        resize: () => ({ toPNG: () => Buffer.alloc(0) }),
        toPNG: () => Buffer.alloc(0),
      }),
    });
    await emptyGen.generate(fixture, fallbackOutput, 512, 256);
    expect(fallbackCalls.count).toBe(1);
  });
});
