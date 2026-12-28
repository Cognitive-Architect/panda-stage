import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import type { ExportObservationRegion } from '../../src/shared/desktop-frame-observation';
import {
  configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION, fitExportRectangle,
  type ExportOutputConfiguration,
} from '../../src/shared/export-output-profile';
import {
  EXPORT_PREPARATION_SUPPORT_PROFILE, ExportPreparationCandidateSchema, SpriteSheetAtlasOptionsSchema,
} from '../../src/shared/export-preparation-types';
import { formatFrameFileName, type ExportLoadFormalRequest } from '../../src/shared/export-types';
import { buildProject, IDS } from '../unit/domain/testProject';

const red = [255, 0, 0, 255];
const green = [0, 255, 0, 255];
const blue = [0, 0, 255, 255];
const yellow = [255, 255, 0, 255];
const black = [0, 0, 0, 255];
const magenta = [255, 0, 255, 255];
const clear = [0, 0, 0, 0];

function sourceImage(colors: readonly number[][]) {
  return Uint8Array.from(encodeRgbaPng({ width: 4, height: 2,
    data: Uint8Array.from([...colors.flat(), ...colors.flat()]),
  }));
}

it('publishes the right PNG and atlas pixels across composition, event and frozen-input cache boundaries', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-visual-reuse-'));
  try {
    const project = buildProject();
    const base = project.shots[0]!;
    const shot: typeof base = {
      ...base, durationMs: 125, backgroundLayerId: null,
      layers: base.layers.filter(layer => layer.id === IDS.layerAsset),
      timelineEvents: [
        { id: randomUUID(), layerId: IDS.layerAsset, type: 'flip', axis: 'horizontal', startMs: 42, endMs: 42, flipped: true },
        { id: randomUUID(), layerId: IDS.layerAsset, type: 'visibility', startMs: 84, endMs: 84, visible: false },
      ],
    };
    const image = sourceImage([red, green, blue, yellow]);
    const changedImage = sourceImage([yellow, blue, green, red]);
    let loaded: ExportLoadFormalRequest | undefined;
    let captures: number[] = [];
    // The hidden Chromium transport is replaced with a 4×2 software fixture.
    // The formal Shot evaluator, fitted geometry, PNG/atlas sinks and disk I/O are real.
    const renderer: FrameRenderer = {
      visualCacheIdentity: 'fixture-software-png',
      loadProbe: async () => { throw new Error('Expected formal rendering'); },
      loadFormal: async request => { loaded = request; return { jobId: request.jobId, acknowledged: true }; },
      renderFrame: async ({ jobId, frameIndex, timeMs, shotId, shotLocalTimeMs }) => {
        const request = loaded!;
        expect(request.jobId).toBe(jobId);
        const settings = request.renderSettings!;
        if (!('fit' in settings)) throw new Error('Expected formal output settings');
        const sourceShot = request.project.shots.find(item => item.id === shotId)!;
        const local = shotLocalTimeMs ?? timeMs;
        captures.push(local);
        const { evaluatedShot } = evaluateFormalExportFrame(request.project, sourceShot, local, [], undefined, request.outputLayerId);
        const layer = evaluatedShot.layers.find(item => item.id === IDS.layerAsset);
        const texture = decodeRgbaPng(request.media[0]!.bytes).data;
        const region = request.observationRegion;
        const width = region?.width ?? settings.width;
        const height = region?.height ?? settings.height;
        const fitted = fitExportRectangle(4, 2, settings.width, settings.height, settings.fit);
        const fill = settings.transparent ? clear : settings.background === '#ff00ff' ? magenta : black;
        const data = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const sx = Math.floor((x + (region?.x ?? 0) + 0.5 - fitted.x) / fitted.scale - (layer?.parentSpace?.tx ?? 0));
          const sy = Math.floor((y + (region?.y ?? 0) + 0.5 - fitted.y) / fitted.scale);
          let color: ArrayLike<number> = fill;
          if (sx >= 0 && sx < 4 && sy >= 0 && sy < 2) {
            const offset = (sy * 4 + (layer?.flipX ? 3 - sx : sx)) * 4;
            if (request.outputLayerId === IDS.layerAsset) color = green;
            else if (layer?.visible) color = texture.subarray(offset, offset + 4);
            else if (request.solidClear) color = black;
          }
          data.set(color, (y * width + x) * 4);
        }
        return { jobId, frameIndex, timeMs, shotId, shotLocalTimeMs, width, height,
          pngBytes: Uint8Array.from(encodeRgbaPng({ width, height, data })) };
      },
      cancelJob: () => true,
    };
    const fs = new FileSystemService(path.join(root, 'work'));
    let service = new ExportService(renderer, fs);
    const times = [0, 41, 42, 83, 84];
    const support = EXPORT_PREPARATION_SUPPORT_PROFILE;
    const originalSettings = { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
      width: 4, height: 4, audio: false, transparent: true };
    const deliver = async (name: string, options: {
      settings?: Partial<ExportOutputConfiguration>; transparent?: boolean; region?: ExportObservationRegion;
      isolated?: boolean; atlas?: boolean; bytes?: Uint8Array<ArrayBuffer>; instance?: number;
      rejectPublish?: boolean; dirty?: boolean; authoredShot?: typeof shot; repeatInCut?: boolean;
    } = {}) => {
      const { bytes = image, instance = 1, region, isolated, atlas, transparent = true } = options;
      const outputPath = path.join(root, name);
      const sequenceId = randomUUID();
      const source = { ...project, shots: [options.authoredShot ?? shot], ...(options.repeatInCut && {
        activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '同镜两次',
          occurrences: [0, 1].map(() => ({ id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 125 })),
          subtitleCues: [{ id: randomUUID(), startMs: 125, endMs: 250, text: '只在后半段出现' }],
        }],
      }) };
      const candidate = ExportPreparationCandidateSchema.parse({
        version: 1, snapshotId: randomUUID(), jobId: randomUUID(), attemptId: randomUUID(),
        projectId: project.id, projectName: project.name, projectRoot: root,
        openInstanceId: instance, revision: 1, dirtyAtCapture: options.dirty ?? false, capturedAt: new Date().toISOString(),
        project: source, cameraMode: 'static', scope: options.repeatInCut ? { kind: 'sequence', sequenceId } : { kind: 'shot', shotId: shot.id },
        renderSettings: configureFormalOutput({ ...originalSettings, ...options.settings }, 'images'),
        pngSequence: { shotId: shot.id, transparent, ...(isolated ? { layerId: IDS.layerAsset } : {}),
          ...(atlas ? { spriteSheet: true, spriteSheetOptions: SpriteSheetAtlasOptionsSchema.parse({
            trim: false, padding: 0, extrusion: 0, columns: 3,
          }) } : {}) },
        outputIntent: { selectionId: randomUUID(), targetPath: outputPath,
          fileName: name, overwriteApproved: false, targetIdentity: null },
        supportProfileVersion: support.version, supportProfile: support,
        mediaManifest: [{ assetId: IDS.assetBg, kind: 'image', sourceRelativePath: 'bg.png',
          contentHandleId: randomUUID(), contentRelativePath: 'frozen.png', mimeType: 'image/png',
          usages: ['fixture'], byteLength: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }],
        totalMediaBytes: bytes.byteLength,
      });
      const input: FrozenExportInput = {
        candidate: { ...candidate, project: source },
        media: [{ assetId: IDS.assetBg, kind: 'image', mimeType: 'image/png', bytes }],
      };
      captures = [];
      let checked = false;
      await service.startPngSequenceExport(input, async () => {
        if (checked && options.rejectPublish) throw new Error('Target changed before publication');
        checked = true;
      }, isolated || atlas ? undefined : times, region).completion;
      return async (index: number, x: number, y: number) => {
        const name = atlas ? 'sprite-sheet.png' : formatFrameFileName(index);
        const raster = decodeRgbaPng(await readFile(path.join(outputPath, name)));
        if (!atlas) {
          expect([raster.width, raster.height]).toEqual([
            region?.width ?? input.candidate.renderSettings.width,
            region?.height ?? input.candidate.renderSettings.height,
          ]);
        }
        const offset = (y * raster.width + x) * 4;
        return [...raster.data.subarray(offset, offset + 4)];
      };
    };

    const first = await deliver('first');
    expect(captures).toEqual([0, 42, 84]);
    expect(await Promise.all(times.map((_, index) => first(index, 0, 1))))
      .toEqual([red, red, yellow, yellow, clear]);

    const repeated = await deliver('repeated');
    expect(captures).toEqual([]);
    expect(await repeated(2, 0, 1)).toEqual(yellow);

    const solid = await deliver('solid', { transparent: false });
    expect(captures).toEqual([0, 42, 84]);
    expect(await solid(4, 0, 1)).toEqual(black);
    const background = await deliver('background', { settings: { transparent: false, background: '#ff00ff' } });
    expect(await background(0, 0, 0)).toEqual(magenta);
    const opaque = await deliver('opaque', { settings: { transparent: false } });
    expect(await opaque(0, 0, 0)).toEqual(black);
    const cropped = await deliver('crop', { settings: { fit: 'crop' } });
    expect(await cropped(0, 0, 0)).toEqual(green);
    const resized = await deliver('sized', { settings: { width: 8, height: 4 } });
    expect(await resized(0, 7, 1)).toEqual(yellow);
    const region = await deliver('region', { region: { x: 2, y: 1, width: 2, height: 2 } });
    // The crop owns its first raster for each distinct state. Held frames
    // may use only this job's cropped pixels, including the two edge times.
    expect(captures).toEqual([0, 42, 84]);
    expect(await region(0, 0, 0)).toEqual(blue);
    expect(await region(1, 0, 0)).toEqual(await region(0, 0, 0));
    expect(await region(3, 0, 0)).toEqual(await region(2, 0, 0));
    const isolated = await deliver('isolated', { isolated: true });
    expect(captures).toHaveLength(3);
    expect(await isolated(0, 0, 1)).toEqual(green);
    const atlas = await deliver('atlas', { atlas: true });
    expect(captures).toEqual([]);
    expect(await atlas(0, 0, 1)).toEqual(red);
    expect(await atlas(0, 4, 1)).toEqual(red);
    expect(await atlas(0, 8, 1)).toEqual(yellow);
    // A source pose doesn't certify the same pixels in two different appearances.
    await deliver('atlas-cut', { atlas: true, repeatInCut: true });
    expect(captures).toHaveLength(6);

    const nextInstance = await deliver('new-instance', { instance: 2 });
    expect(captures).toEqual([0, 42, 84]);
    expect(await nextInstance(0, 0, 1)).toEqual(red);
    const edited = await deliver('changed-frozen-media', { bytes: changedImage });
    expect(captures).toEqual([0, 42, 84]);
    expect(await edited(0, 0, 1)).toEqual(yellow);
    const stillOriginal = await deliver('older-frozen-candidate');
    expect(captures).toEqual([]);
    expect(await stillOriginal(0, 0, 1)).toEqual(red);

    await expect(deliver('rejected-target', { instance: 3, rejectPublish: true }))
      .rejects.toThrow('Target changed before publication');
    expect(captures).toEqual([0, 42, 84]);
    const afterRejection = await deliver('retry-after-rejection', { instance: 3 });
    expect(captures).toEqual([0, 42, 84]);
    expect(await afterRejection(0, 0, 1)).toEqual(red);

    const cacheRoot = path.join(root, 'owned-intermediate');
    const restart = (rendererIdentity = 'packaged-build-a') => {
      service = new ExportService(renderer, fs, undefined, new ExportVisualIntermediate(cacheRoot, rendererIdentity));
    };
    restart();
    await expect(deliver('reject-before-durable-publish', { rejectPublish: true })).rejects.toThrow('Target changed');
    await expect(readFile(path.join(cacheRoot, 'visuals.bin'))).rejects.toMatchObject({ code: 'ENOENT' });
    await deliver('seed-durable');
    expect(captures).toEqual([0, 42, 84]);

    // A new service and new cache opener share no memory and the saved
    // document is reopened with a different editor instance ID.
    restart();
    const reused = await deliver('reopened-with-disk-cache', { instance: 5 });
    expect(captures).toEqual([]);
    expect(await Promise.all(times.map((_, index) => reused(index, 0, 1))))
      .toEqual([red, red, yellow, yellow, clear]);

    restart();
    await deliver('dirty-no-disk-reuse', { dirty: true });
    expect(captures).toEqual([0, 42, 84]);

    restart('packaged-build-b');
    await deliver('different-renderer-build');
    expect(captures).toEqual([0, 42, 84]);

    await writeFile(path.join(cacheRoot, 'visuals.bin'), 'interrupted/corrupt data');
    restart();
    await deliver('rebuild-corrupt-cache');
    expect(captures).toEqual([0, 42, 84]);

    const actor = shot.layers[0]!;
    const parent = { ...actor, id: randomUUID(), x: 1, y: 0, visible: false, zIndex: actor.zIndex - 1 };
    const parentedShot = {
      ...shot, timelineEvents: [], layers: [
        parent,
        { ...actor, parentKeys: [{ timeMs: 41.5, parentLayerId: parent.id }] },
      ],
    };
    const parented = await deliver('parented', { authoredShot: parentedShot });
    expect(captures).toEqual([0, 42]);
    expect(await Promise.all(times.map((_, index) => parented(index, 0, 1))))
      .toEqual([red, red, clear, clear, clear]);
    restart();
    const continuedParented = await deliver('parented-reopened', { authoredShot: parentedShot, instance: 7 });
    expect(captures).toEqual([]);
    expect(await continuedParented(2, 1, 1)).toEqual(red);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
