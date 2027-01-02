import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { DirectFormalSession } from '../../src/export-renderer/direct-formal-session';
import { DirectStagePainter } from '../../src/renderer/stage/direct-painter/DirectStagePainter';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildProject, IDS } from './domain/testProject';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps editorial subtitles on the same centred portrait crop as the shot', async () => {
  const base = buildProject();
  const id = randomUUID();
  const project = ProjectSchema.parse({ ...base, activeEditorialSequenceId: id,
    editorialSequences: [{ id, name: 'Interview', occurrences: [
      { id: randomUUID(), shotId: base.shots[0]!.id, sourceInMs: 0, sourceOutMs: 1000 },
    ], subtitleViewport: { width: 1080, height: 1920, fit: 'cover', subtitleAnchorY: 0.8 },
    subtitleCues: [{ id: randomUUID(), startMs: 0, endMs: 900, text: 'Hello!' }] }],
  });
  const jobId = randomUUID();
  const urls = Object.fromEntries(project.assets.filter(a => a.kind === 'image').map(a => [a.id, 'data:image/png;base64,AA==']));
  vi.stubGlobal('document', { createElement: () => ({}) });
  vi.stubGlobal('createImageBitmap', async () => ({ close() {} }));
  const draw = vi.spyOn(DirectStagePainter.prototype, 'paintFrame').mockImplementation(() => {});
  const session = new DirectFormalSession();
  const settings = configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1080, height: 1920, fit: 'crop' }, 'mp4');
  session.loadFormal({ project, jobId, cameraMode: 'static', renderSettings: settings, media: [] }, urls);
  await session.tryPaintFrame({ jobId, frameIndex: 0, timeMs: 0 }, false);
  const options = draw.mock.calls[0]?.[2];
  expect(options?.directOutput?.x).toBeCloseTo(-1166.667, 2);
  expect(options?.directOutput?.y).toBe(0);
  expect(options?.captions).toMatchObject([{ text: 'Hello!' }]);
  session.loadFormal({ project, jobId, cameraMode: 'static', renderSettings: settings,
    media: [], preserveAuthorRaster: true }, urls);
  expect(await session.tryPaintFrame({ jobId, frameIndex: 0, timeMs: 0 }, false)).toBeNull();
  expect(draw).toHaveBeenCalledTimes(1);
  session.dispose();
});

it('moves the mouth with the shifted dialogue of only the second occurrence', async () => {
  const base = buildProject();
  const audioAssetId = randomUUID();
  const project = ProjectSchema.parse({ ...base,
    assets: [...base.assets, { kind: 'audio', id: audioAssetId, name: 'Line',
      relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    characters: base.characters.map(c => c.id === IDS.character ? { ...c, mouthOpenAssetId: IDS.assetChar2 } : c),
  });
  const voice = new DialogueService().createManyTimed(project, { shotId: IDS.shot, lines: [
    { speakerType: 'character', characterId: IDS.character, text: 'Hello', startMs: 100, endMs: 500,
      audioAssetId, offsetMs: 100, audioEndMs: 500, durationMode: 'auto' },
  ] }).project;
  const id = randomUUID(), jobId = randomUUID();
  const view = ProjectSchema.parse({ ...voice, activeEditorialSequenceId: id,
    editorialSequences: [{ id, name: 'Repeat', occurrences: [0, 400].map(dialogueOffsetMs => ({
      id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000, dialogueOffsetMs,
    })) }],
  });
  vi.stubGlobal('document', { createElement: () => ({}) });
  vi.stubGlobal('createImageBitmap', async () => ({ close() {} }));
  const draw = vi.spyOn(DirectStagePainter.prototype, 'paintFrame').mockImplementation(() => {});
  const session = new DirectFormalSession();
  const urls = Object.fromEntries(view.assets.filter(a => a.kind === 'image').map(a => [a.id, 'data:image/png;base64,AA==']));
  session.loadFormal({ project: view, jobId, cameraMode: 'static', media: [] }, urls);
  for (const [frameIndex, timeMs] of [200, 1200, 1600].entries()) {
    await session.tryPaintFrame({ jobId, frameIndex, timeMs }, false);
  }
  expect(draw.mock.calls.map(([, model]) =>
    model.layers.find(l => l.id === IDS.layerChar)?.mouthOverrideAssetId === IDS.assetChar2,
  )).toEqual([true, false, true]);
  session.dispose();
});

it('re-evaluates both occurrences on a direct dissolve seek and paints cross-cut text last', async () => {
  const base = buildProject();
  const id = randomUUID(), jobId = randomUUID();
  const project = ProjectSchema.parse({ ...base, activeEditorialSequenceId: id,
    editorialSequences: [{ id, name: 'Direct dissolve', occurrences: [
      { id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 },
      { id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 800,
        transitionIn: { kind: 'dissolve', durationMs: 100 } },
    ], subtitleCues: [{ id: randomUUID(), startMs: 0, endMs: 1300, text: 'Across' }] }],
  });
  const drawImage = vi.fn();
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ drawImage, save() {}, restore() {} }) }) });
  vi.stubGlobal('createImageBitmap', async () => ({ close() {} }));
  const draw = vi.spyOn(DirectStagePainter.prototype, 'paintFrame').mockImplementation(() => {});
  const session = new DirectFormalSession();
  const urls = Object.fromEntries(project.assets.filter(a => a.kind === 'image').map(a => [a.id, 'data:image/png;base64,AA==']));
  session.loadFormal({ project, jobId, cameraMode: 'static', media: [] }, urls);
  const result = await session.tryPaintFrame({ jobId, frameIndex: 0, timeMs: 950 }, false);
  expect(result).not.toBeNull();
  expect(draw.mock.calls.slice(0, 2).map(call => call[1].timeMs)).toEqual([50, 950]);
  expect(draw.mock.calls[2]?.[2]?.captions).toMatchObject([{ text: 'Across' }]);
  expect(drawImage.mock.calls.map(call => call[0])).toEqual([draw.mock.calls[1]![0], draw.mock.calls[0]![0], draw.mock.calls[2]![0]]);
  session.dispose();
});
