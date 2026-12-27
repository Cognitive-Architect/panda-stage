import { describe, expect, it, vi } from 'vitest';
import { composeCapturedExportOutput, ExportOutputSurfaces } from '../../src/export-renderer/stage-capture';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION, withPresentationViewport } from '../../src/shared/export-output-profile';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { resolveDirectExportViewport } from '../../src/shared/stage/direct-export-viewport';
import { buildProject, IDS } from './domain/testProject';
import { CharacterService, LayerService } from '../../src/domain';
import { adaptivePartsFixture, adaptivePartsSourceRootTransform } from '../helpers/adaptivePartsFixtures';

const project = buildProject();
const fixture = project.shots[0]!;
const shot = { ...fixture, layers: fixture.layers.filter(({ source }) => source.kind === 'asset') };
const setup = (width: number, height: number, overrides: { fit?: 'fit' | 'crop'; transparent?: boolean; background?: string } = {}): ExportLoadFormalRequest => ({
  jobId: '00000000-0000-4000-8000-000000000001',
  project: { ...project, shots: [shot] },
  cameraMode: 'static',
  renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, height, ...overrides }, 'images'),
  media: [IDS.assetBg, IDS.assetChar].map(assetId => ({ assetId, mimeType: 'image/png', bytes: new Uint8Array([0]) })),
});

describe('formal direct output viewport', () => {
  it('projects a prop attached to a bitmap hand while preserving the grouped character', () => {
    const source = new CharacterService().createAdaptiveParts(project, {
      name: '袖口', sourceRootTransform: adaptivePartsSourceRootTransform(), parts: adaptivePartsFixture(IDS.assetChar),
    });
    const actor = source.characters.find(c => c.name === '袖口');
    if (actor?.mode !== 'adaptive-parts') throw new Error('missing actor');
    const { project: placed, layer } = new LayerService().createFromAdaptiveCharacter(source, IDS.shot, actor.id,
      { x: 960, y: 540 });
    const prop = { ...shot.layers[0]!, id: crypto.randomUUID(), source: { kind: 'asset' as const, assetId: IDS.assetChar },
      parentLayerId: layer.id, parentAttachment: {
        target: { kind: 'character-part' as const, partId: actor.parts[0]!.partId },
        ownerLocalFallback: { a: 1, b: 0, c: 0, d: 1, tx: -50, ty: -70 },
      } };
    const scene = { ...placed.shots[0]!, layers: [...placed.shots[0]!.layers, prop] };
    const input = setup(1280, 720);
    const movie = { ...input, rgbaAttemptId: input.jobId, project: { ...placed, shots: [scene] },
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720 }, 'mp4') };
    expect(resolveDirectExportViewport(movie, scene, 'explicit-sync', null)).toMatchObject({ scale: 2 / 3 });
    expect(resolveDirectExportViewport({ ...movie, media: movie.media.slice(0, 1) }, scene, 'explicit-sync', null)).toBeUndefined();
  });

  it('projects a same-size opaque bitmap movie without changing the image sequence route', () => {
    const images = setup(project.width, project.height);
    const movie = { ...images, rgbaAttemptId: images.jobId,
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
        width: project.width, height: project.height }, 'mp4') };
    expect(resolveDirectExportViewport(movie, shot, 'explicit-sync', null)).toMatchObject({
      width: project.width, height: project.height, x: 0, y: 0, scale: 1,
    });
    expect(resolveDirectExportViewport(images, shot, 'explicit-sync')).toBeUndefined();
    expect(resolveDirectExportViewport({ ...movie, rgbaAttemptId: undefined }, shot, 'explicit-sync', null)).toBeUndefined();
    expect(resolveDirectExportViewport(movie, shot, 'explicit-sync', '0')).toBeUndefined();
  });

  it('keeps author placement and letterbox/crop geometry in exact target pixels', () => {
    expect(resolveDirectExportViewport(setup(1280, 720), shot, 'explicit-sync')).toEqual({
      width: 1280, height: 720, x: 0, y: 0, scale: 2 / 3, fill: 'black',
    });
    expect(resolveDirectExportViewport(setup(768, 720, { transparent: true }), shot, 'explicit-sync')).toEqual({
      width: 768, height: 720, x: 0, y: 144, scale: 2 / 5, fill: null,
    });
    expect(resolveDirectExportViewport(setup(720, 720, { fit: 'crop', background: '#ff00ff' }), shot, 'explicit-sync')).toEqual({
      width: 720, height: 720, x: -280, y: 0, scale: 2 / 3, fill: '#ff00ff',
    });
  });

  it('uses the compatibility path for complex art, observations and uncertain output edges', () => {
    const input = setup(1280, 720);
    expect(resolveDirectExportViewport(input, fixture, 'explicit-sync')).toBeUndefined();
    expect(resolveDirectExportViewport(input, shot, 'legacy-raf')).toBeUndefined();
    expect(resolveDirectExportViewport({ ...input, outputLayerId: IDS.layerBg }, shot, 'explicit-sync')).toBeUndefined();
    expect(resolveDirectExportViewport({ ...input, observationRegion: { x: 0, y: 0, width: 2, height: 2 } }, shot, 'explicit-sync')).toBeUndefined();
    expect(resolveDirectExportViewport(setup(1279, 720), shot, 'explicit-sync')).toBeUndefined();
    expect(resolveDirectExportViewport(setup(3840, 2160), shot, 'explicit-sync')).toBeUndefined();
  });

  it('projects bitmap actors and manual camera moves together for an opaque MP4', () => {
    const scene = { ...fixture, camera: { mode: 'manual' as const, keys: [
      { centerX: 910, centerY: 520, zoom: 1.05, rotationDeg: 0, timeMs: 0, interpolationToNext: 'linear' as const },
    ] } };
    const input = { ...setup(1280, 720), project: { ...project, shots: [scene] },
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720 }, 'mp4') };
    const raw = { ...input, rgbaAttemptId: input.jobId };
    expect(resolveDirectExportViewport(raw, scene, 'explicit-sync', null)).toMatchObject({
      width: 1280, height: 720, x: 0, y: 0, scale: 2 / 3,
    });
    expect(resolveDirectExportViewport(raw, scene, 'explicit-sync', '0')).toBeUndefined();
    expect(resolveDirectExportViewport(input, scene, 'explicit-sync', null)).toBeUndefined();
    expect(resolveDirectExportViewport({ ...input, stageSize: { width: 1920, height: 1080 } }, scene, 'explicit-sync')).toBeUndefined();
    expect(resolveDirectExportViewport({ ...input, observationRegion: { x: 0, y: 0, width: 300, height: 250 } },
      scene, 'explicit-sync')).toBeUndefined();
  });

  it('projects single-camera cuts at delivery size, never an unresolved edit, dissolve or caption overlay', () => {
    const input = setup(1280, 720);
    const sequence = { id: input.jobId, name: '机位对比', occurrences: [
      { id: IDS.layerBg, shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs },
      { id: IDS.assetBg, shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs },
    ] };
    const request = { ...input, project: { ...input.project, activeEditorialSequenceId: sequence.id },
      rgbaAttemptId: input.jobId,
      renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720 }, 'mp4') };
    const projectCut = (timeline: NonNullable<typeof project.editorialSequences>[number]) =>
      resolveDirectExportViewport({ ...request, project: { ...request.project, editorialSequences: [timeline] } },
        shot, 'explicit-sync', null);
    expect(projectCut(sequence)).toMatchObject({ width: 1280, height: 720, scale: 2 / 3 });
    // Segment transport can change without switching to direct bitmap projection.
    expect(resolveDirectExportViewport({ ...request, preserveAuthorRaster: true,
      project: { ...request.project, editorialSequences: [sequence] } }, shot, 'explicit-sync', null)).toBeUndefined();
    expect(projectCut({ ...sequence, id: IDS.layerBg })).toBeUndefined();
    expect(projectCut({ ...sequence, occurrences: [sequence.occurrences[0]!, { ...sequence.occurrences[1]!,
      transitionIn: { kind: 'dissolve', durationMs: 100 } }] })).toBeUndefined();
    expect(projectCut({ ...sequence, subtitleCues: [{ id: IDS.assetBg, text: '门！', startMs: 0, endMs: 400 }] })).toBeUndefined();
  });

  it('keeps an opaque full-frame rehearsal at its requested size while retaining the original crop and alpha paths', () => {
    const input = setup(640, 360);
    expect(resolveDirectExportViewport(input, fixture, 'explicit-sync', null)).toMatchObject({
      width: 640, height: 360, scale: 1 / 3, x: 0, y: 0,
    });
    expect(resolveDirectExportViewport(setup(320, 180), fixture, 'explicit-sync', null)).toBeUndefined();
    expect(resolveDirectExportViewport(setup(640, 360, { transparent: true }), fixture, 'explicit-sync', null)).toBeUndefined();
    expect(resolveDirectExportViewport(setup(720, 720, { fit: 'crop' }), fixture, 'explicit-sync', null)).toBeUndefined();
  });

  it('hands the native target canvas to the encoder without allocating or resizing another surface', () => {
    const request = setup(1280, 720);
    const directOutput = resolveDirectExportViewport(request, shot, 'explicit-sync');
    expect(directOutput).toBeDefined();
    const surfaces = new ExportOutputSurfaces();
    const resize = vi.spyOn(surfaces, 'resize');
    const canvas = { width: 1280, height: 720 } as HTMLCanvasElement;
    expect(composeCapturedExportOutput(canvas, surfaces, {
      authorWidth: 1920, authorHeight: 1080, settings: request.renderSettings, directOutput,
    })).toBe(canvas);
    expect(resize).not.toHaveBeenCalled();
    expect(() => composeCapturedExportOutput({ width: 1920, height: 1080 } as HTMLCanvasElement, surfaces, {
      authorWidth: 1920, authorHeight: 1080, settings: request.renderSettings, directOutput,
    })).toThrow(/1280x720/);
  });
});

it('uses a presentation viewport temporarily and never carries an off-center portrait crop into another profile', () => {
  const editable = { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720, fit: 'crop' as const, cropPosition: .27 };
  expect(withPresentationViewport(editable, { width: 1080, height: 1920, fit: 'cover', cropPosition: .86 })).toMatchObject({
    width: 1080, height: 1920, fit: 'crop', cropPosition: .86,
  });
  expect(withPresentationViewport(editable, { width: 1920, height: 1080, fit: 'contain' })).toMatchObject({
    width: 1920, height: 1080, fit: 'fit', cropPosition: .5,
  });
  expect(withPresentationViewport(editable)).toBe(editable);
  expect(editable.cropPosition).toBe(.27);
});
