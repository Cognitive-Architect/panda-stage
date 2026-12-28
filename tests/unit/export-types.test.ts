import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION, fitExportRectangle } from '../../src/shared/export-output-profile';
import { describe, expect, it } from 'vitest';
import { mapProjectTime } from '../../src/domain';
import {
  EXPORT_FPS,
  MAX_FORMAL_EXPORT_FRAMES,
  ExportRenderFrameRequestSchema,
  ExportFrameReadySchema,
  FullProbeExportRequestSchema,
  createFrameSchedule,
  formatFrameFileName,
  frameTimeMs,
  formalFrameCount,
  iterateFormalProjectFrameSchedule,
  iterateFormalFrameSchedule,
  iterateScopedExportFrames,
  planPngSequenceFrames,
  planSpriteSheetPages,
} from '../../src/shared/export-types';
import { buildProject } from './domain/testProject';
import { migrateProject } from '../../src/domain';

describe('export frame schedule', () => {
  it.each([
    [3_000, 72],
    [5_000, 120],
  ])('creates %i ms at 24 fps as %i frames', (durationMs, count) => {
    const schedule = createFrameSchedule({ durationMs, fps: 24 });

    expect(schedule).toHaveLength(count);
    expect(schedule[0]).toEqual({
      frameIndex: 0,
      timeMs: 0,
      fileName: 'frame_000000.png',
    });
    expect(schedule.at(-1)?.timeMs).toBeLessThan(durationMs);
    expect(new Set(schedule.map((frame) => frame.fileName)).size).toBe(count);
  });

  it('uses the integer millisecond timeline required by the export contract', () => {
    expect(frameTimeMs(0, 24)).toBe(0);
    expect(frameTimeMs(1, 24)).toBe(41);
    expect(frameTimeMs(24, 24)).toBe(1_000);
    expect(frameTimeMs(71, 24)).toBe(2_958);
    expect(formatFrameFileName(71)).toBe('frame_000071.png');
  });

  it('schedules formal shots by their actual duration beyond the probe range', () => {
    const schedule = Array.from(iterateFormalFrameSchedule(6_501));
    expect(formalFrameCount(6_501)).toBe(157);
    expect(schedule).toHaveLength(157);
    expect(schedule[156]).toEqual({
      frameIndex: 156,
      timeMs: 6_500,
      fileName: 'frame_000156.png',
    });
    expect(schedule.at(-1)?.timeMs).toBeLessThan(6_501);
  });

  it('enforces the formal frame-count budget below, at, and one frame over the limit', () => {
    const atLimitDurationMs = Math.floor(
      (MAX_FORMAL_EXPORT_FRAMES * 1_000) / EXPORT_FPS,
    );
    const belowLimitDurationMs =
      atLimitDurationMs - Math.ceil(1_000 / EXPORT_FPS);

    expect(formalFrameCount(belowLimitDurationMs)).toBe(
      MAX_FORMAL_EXPORT_FRAMES - 1,
    );
    expect(formalFrameCount(atLimitDurationMs)).toBe(
      MAX_FORMAL_EXPORT_FRAMES,
    );
    expect(() => formalFrameCount(atLimitDurationMs + 1)).toThrow(
      'Formal export duration exceeds the frame budget.',
    );
  });

  it('uses one global grid for three 1001 ms Shots and maps every frame to Shot-local time', () => {
    const base = buildProject();
    const firstShot = base.shots[0]!;
    const project = {
      ...base,
      shots: Array.from({ length: 3 }, (_, index) => ({
        ...firstShot,
        id: `50000000-0000-4000-8000-00000000000${index + 1}`,
        name: `shot-${index + 1}`,
        durationMs: 1_001,
      })),
    };
    const schedule = Array.from(iterateFormalProjectFrameSchedule(project));

    expect(formalFrameCount(3 * 1_001)).toBe(73);
    expect(schedule).toHaveLength(73);
    expect(schedule[24]).toMatchObject({
      timeMs: 1_000,
      shotIndex: 0,
      shotStartMs: 0,
      shotLocalTimeMs: 1_000,
    });
    expect(schedule[25]).toMatchObject({
      timeMs: 1_041,
      shotIndex: 1,
      shotStartMs: 1_001,
      shotLocalTimeMs: 40,
    });
    expect(schedule.at(-1)).toMatchObject({
      timeMs: 3_000,
      shotIndex: 2,
      shotStartMs: 2_002,
      shotLocalTimeMs: 998,
    });
    expect(mapProjectTime(project, 1_000).shotIndex).toBe(0);
    expect(mapProjectTime(project, 1_001).shotIndex).toBe(1);
    expect(mapProjectTime(project, 1_002).shotLocalTimeMs).toBe(1);
  });

  it('round-trips portable output preferences independently from an output location or Shot', () => {
    const project = buildProject();
    const changed = { ...project, exportPreferences: { format: 'png-sequence', rangeMode: 'range', transparent: true } };
    expect(migrateProject(JSON.parse(JSON.stringify(changed)))).toEqual(changed);
    expect(() => migrateProject({ ...changed, exportPreferences: { ...changed.exportPreferences, directory: 'D:/output' } })).toThrow();
  });

  it('accepts canvas readback only for a negotiated raw shot frame', () => {
    const frame = {
      jobId: '57100000-0000-4000-8000-000000000901', frameIndex: 11, timeMs: 458,
      shotId: '50000000-0000-4000-8000-000000000001', shotLocalTimeMs: 17, readCanvas: true,
    };
    expect(ExportRenderFrameRequestSchema.safeParse(frame).success).toBe(false);
    expect(ExportRenderFrameRequestSchema.safeParse({ ...frame, rgbaAttemptId: frame.jobId }).success).toBe(true);
  });

  it('accepts only tightly packed RGB triplets for negotiated canvas frames', () => {
    const jobId = '57100000-0000-4000-8000-000000000901';
    const transport = { jobId, frameIndex: 1, timeMs: 42, shotId: jobId, shotLocalTimeMs: 42, rgbaAttemptId: jobId };
    const request = { ...transport, readCanvas: 'rgb24' };
    expect(ExportRenderFrameRequestSchema.safeParse(request).success).toBe(true);
    expect(ExportRenderFrameRequestSchema.safeParse({ ...request, rgbaBaseFrameIndex: 0 }).success).toBe(false);
    const result = { ...transport, width: 2, height: 2, rgbBytes: new Uint8Array(12) };
    expect(ExportFrameReadySchema.safeParse(result).success).toBe(true);
    expect(ExportFrameReadySchema.safeParse({ ...result, rgbBytes: new Uint8Array(16) }).success).toBe(false);
    expect(ExportFrameReadySchema.safeParse({ ...result, rgbaBytes: new Uint8Array(16) }).success).toBe(false);
  });

  it('requires formal Shot identity and local time to travel together', () => {
    const base = {
      jobId: '57100000-0000-4000-8000-000000000901',
      frameIndex: 11,
      timeMs: 458,
    };
    expect(ExportRenderFrameRequestSchema.safeParse(base).success).toBe(true);
    expect(
      ExportRenderFrameRequestSchema.safeParse({
        ...base,
        shotId: '50000000-0000-4000-8000-000000000001',
      }).success,
    ).toBe(false);
    expect(
      ExportRenderFrameRequestSchema.safeParse({
        ...base,
        shotId: '50000000-0000-4000-8000-000000000001',
        shotLocalTimeMs: 17,
      }).success,
    ).toBe(true);
  });

  it('accepts MP4 case-insensitively and rejects other full-export extensions', () => {
    const request = {
      projectDirectory: 'C:\\项目',
      audioClips: [
        {
          clipId: '70000000-0000-4000-8000-000000000660',
          assetId: '10000000-0000-4000-8000-000000000660',
          role: 'dialogue',
          sourcePath: 'C:\\项目\\声音.wav',
          startMs: 400,
          endMs: 3_000,
          offsetMs: 0,
          volume: 1,
        },
      ],
      outputPath: 'C:\\输出\\成片.MP4',
      durationMs: 3_000,
      fps: 24,
      overwrite: true,
    } as const;
    expect(FullProbeExportRequestSchema.parse(request).outputPath).toBe(
      request.outputPath,
    );
    expect(
      FullProbeExportRequestSchema.safeParse({
        ...request,
        outputPath: 'C:\\输出\\成片.mkv',
      }).success,
    ).toBe(false);
    expect(
      FullProbeExportRequestSchema.safeParse({
        ...request,
        audioPath: 'C:\\项目\\声音.wav',
        audioStartMs: 400,
      }).success,
    ).toBe(false);
  });
});

describe('RF-P7.2 unified output contract', () => {
  it('samples the next shot at an exact 25 fps cut after a trimmed start', () => {
    const base = buildProject();
    const first = { ...base.shots[0]!, durationMs: 9000 };
    const second = { ...first, id: '13b82c46-40e1-4b17-9da7-6776ec401e13' };
    const plan = planPngSequenceFrames({ ...base, shots: [first, second] },
      { shotId: first.id, transparent: true, spriteSheet: true }, { kind: 'range', startMs: 960, endMs: 9040 }, 25);
    expect([...plan.frames()].at(-1)).toMatchObject({
      frameIndex: 201, timeMs: 8040, sourceTimeMs: 9000, shotId: second.id, shotLocalTimeMs: 0,
    });
  });

  it('samples from a non-frame-aligned in point and maps across contiguous shots', () => {
    const base = buildProject();
    const first = { ...base.shots[0]!, durationMs: 1001 };
    const second = { ...first, id: '13b82c46-40e1-4b17-9da7-6776ec401e13' };
    const project = { ...base, shots: [first, second] };
    const scope = { kind: 'range', startMs: 990, endMs: 1051 } as const;
    const frames = Array.from(iterateScopedExportFrames(project, scope, 25));
    expect(frames.map(({ timeMs, sourceTimeMs }) => [timeMs, sourceTimeMs])).toEqual([[0, 990], [40, 1030]]);
    expect(frames.map(({ shotId, shotLocalTimeMs }) => [shotId, shotLocalTimeMs])).toEqual([
      [first.id, 990], [second.id, 29],
    ]);
    expect([...planPngSequenceFrames(project, { shotId: first.id, transparent: true }, scope, 25).frames()]).toEqual(frames);
    expect(Array.from(iterateScopedExportFrames(project, { kind: 'shot', shotId: second.id }, 25))[0])
      .toMatchObject({ shotId: second.id, timeMs: 0, shotLocalTimeMs: 0 });
  });

  it('keeps requested fit and crop proportional and rejects unsupported encodes', () => {
    expect(fitExportRectangle(1920, 1080, 720, 720, 'fit')).toMatchObject({ width: 720, height: 405, x: 0, y: 157.5 });
    expect(fitExportRectangle(1920, 1080, 720, 720, 'crop')).toMatchObject({ width: 1280, height: 720, x: -280, y: 0 });
    const options = { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 720, height: 720, fps: 25 as const, audio: false };
    expect(configureFormalOutput(options, 'mp4')).toMatchObject({ width: 720, height: 720, fps: 25, audio: false, videoCodec: 'h264' });
    expect(() => configureFormalOutput({ ...options, width: 721 }, 'mp4')).toThrow('偶数');
    expect(() => configureFormalOutput({ ...options, fps: 60 }, 'gif')).toThrow('30 fps');
  });

  it('retains fixed sheet columns across full and partial pages', () => {
    const plan = planSpriteSheetPages(7, 32, 24, { columns: 2, maxDimension: 64, maxPixels: 64 * 48 });
    expect(plan.pages.map(({ columns, rows, frameCount }) => [columns, rows, frameCount])).toEqual([[2, 2, 4], [2, 2, 3]]);
  });
});
