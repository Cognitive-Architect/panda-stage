import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { collectCompositionAudioOccurrences, trimCompositionAudioOccurrence } from '../../src/domain/composition-audio-occurrences';
import { buildFormalExportAudioMixPlan } from '../../src/domain/export-audio-mix-plan';
import { ProjectSchema, evaluateShotAtTime } from '../../src/domain';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { resolveLayerAttachmentTargets } from '../../src/domain/layer-attachment';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { exportFrameTimeMs, frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { addCompositionInstance, createBlankComposition, saveCompositionContent, setCompositionTiming, setCompositionVolume } from '../../src/domain/services/CompositionService';
import { reversePreviewPcm } from '../../src/renderer/shell/productPreviewAudio';
import { CompositionTimingControls } from '../../src/renderer/shell/CompositionTimingControls';
import { ExportOptionsDialog } from '../../src/renderer/shell/ExportOptionsDialog';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DEFAULT_EXPORT_PREFERENCES } from '../../src/domain/models/exportPreferences';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { buildProject, IDS } from './domain/testProject';

const audioId = 'f4110000-0000-4000-8000-000000000001';
const clipId = 'f4110000-0000-4000-8000-000000000002';

function audioStory() {
  const initial = buildProject();
  const base = ProjectSchema.parse({ ...initial, assets: [...initial.assets, { id: audioId, kind: 'audio', name: 'Clap',
    relativePath: 'clap.wav', mimeType: 'audio/wav', durationMs: 2200, sha256: 'e'.repeat(64) }] });
  const blank = createBlankComposition(base, { name: 'Clap score', durationMs: 1000 });
  const authored = saveCompositionContent(blank.project, blank.definition.id, { ...blank.definition.content,
    audioClips: [{ id: clipId, assetId: audioId, name: 'beat', startMs: 100, endMs: 400, volume: 1, offsetMs: 1000, role: 'sfx' }],
  });
  return { project: authored, definitionId: blank.definition.id };
}

it('keeps one audible interval per pass, reverses the source window and mutes only one instance', () => {
  const story = audioStory();
  const a = addCompositionInstance(story.project, IDS.shot, story.definitionId);
  const b = addCompositionInstance(a.project, IDS.shot, story.definitionId);
  const repeat = { firstFrame: 0, endFrameExclusive: 24, rate: 2, startMs: 0, reverse: true,
    loop: true, passes: 2, endBehavior: 'hold' as const };
  const reversed = setCompositionTiming(b.project, IDS.shot, a.layer.id, repeat);
  const both = setCompositionTiming(reversed, IDS.shot, b.layer.id, { ...repeat, reverse: false });
  const clips = collectCompositionAudioOccurrences(both, both.shots[0]!);
  expect(clips.map(clip => [clip.startMs, clip.endMs, clip.offsetMs, clip.sourceEndMs, clip.playbackRate, clip.reverse ?? false]))
    .toEqual([[50, 200, 1000, 1300, 2, false], [300, 450, 1000, 1300, 2, true],
      [550, 700, 1000, 1300, 2, false], [800, 950, 1000, 1300, 2, true]]);
  expect(new Set(clips.map(clip => clip.id)).size).toBe(4);
  expect(trimCompositionAudioOccurrence(clips[1]!, 325, 350)).toMatchObject({ offsetMs: 1200, sourceEndMs: 1250, reverse: true });
  const muted = setCompositionVolume(both, IDS.shot, a.layer.id, 0);
  expect(collectCompositionAudioOccurrences(muted, muted.shots[0]!).map(clip => clip.startMs)).toEqual([50, 550]);
});

it('uses the combined speed when an outer slow-down cancels a voice speed-up', () => {
  const { project, definitionId } = audioStory();
  const { content } = project.compositions!.find(row => row.id === definitionId)!;
  const child = saveCompositionContent(project, definitionId, { ...content,
    audioClips: content.audioClips.map(clip => ({ ...clip, startMs: 0, endMs: 800, playbackRate: 1.25 })),
  });
  const instance = addCompositionInstance(child, IDS.shot, definitionId);
  const edit = setCompositionTiming(instance.project, IDS.shot, instance.layer.id, {
    firstFrame: 0, endFrameExclusive: 24, startMs: 0, rate: 0.8, reverse: false, loop: false, endBehavior: 'hold',
  });
  const [clip] = collectCompositionAudioOccurrences(edit, edit.shots[0]!);
  expect(clip).toMatchObject({ startMs: 0, endMs: 1000, offsetMs: 1000 });
  expect(clip!.playbackRate ?? 1).toBe(1);
  expect(trimCompositionAudioOccurrence(clip!, 800, 1000).offsetMs).toBe(1800);
});

it('makes two nested reversals cancel and retains stable occurrence identity after reopen', () => {
  const story = audioStory();
  const wrapper = createBlankComposition(story.project, { name: 'Reverse bridge', durationMs: 1000 });
  const child = addCompositionInstance(wrapper.project, wrapper.definition.content.id, story.definitionId);
  const reverse = { startMs: 0, firstFrame: 0, endFrameExclusive: 24, rate: 1, reverse: true,
    loop: false, endBehavior: 'hold' as const };
  const middle = setCompositionTiming(child.project, wrapper.definition.content.id, child.layer.id, reverse);
  const outer = addCompositionInstance(middle, IDS.shot, wrapper.definition.id);
  const parent = setCompositionTiming(outer.project, IDS.shot, outer.layer.id, reverse);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(parent)));
  const clips = collectCompositionAudioOccurrences(reopened, reopened.shots[0]!);
  expect(clips).toMatchObject([{ startMs: 100, endMs: 400, offsetMs: 1000,
    instancePath: [{ layerId: outer.layer.id, pass: 0 }, { layerId: child.layer.id, pass: 0 }] }]);
  expect(clips[0]?.reverse).toBeUndefined();
  expect(collectCompositionAudioOccurrences(parent, parent.shots[0]!)).toEqual(clips);
});

it('keeps a moving clap pose and its audible window on the same frame across simultaneous reversal and reopen', () => {
  const { project, definitionId } = audioStory();
  const definition = project.compositions!.find(row => row.id === definitionId)!;
  const prop = { ...project.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!, id: crypto.randomUUID() };
  const stored = saveCompositionContent(project, definitionId, { ...definition.content, layers: [prop],
    timelineEvents: [{ id: crypto.randomUUID(), layerId: prop.id, type: 'move', startMs: 250, endMs: 500,
      from: { x: 100, y: 200 }, to: { x: 250, y: 200 }, easing: 'linear' }],
    audioClips: definition.content.audioClips.map(clip => ({ ...clip, startMs: 250, endMs: 500 })),
  });
  const forward = addCompositionInstance(stored, IDS.shot, definitionId);
  const reverse = addCompositionInstance(forward.project, IDS.shot, definitionId);
  const timing = { startMs: 0, firstFrame: 0, endFrameExclusive: 24, rate: 1, loop: false, endBehavior: 'release' as const };
  const native = setCompositionTiming(setCompositionTiming(reverse.project, IDS.shot, forward.layer.id, { ...timing, reverse: false }),
    IDS.shot, reverse.layer.id, { ...timing, reverse: true });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(native)));
  const shot = reopened.shots[0]!;
  const audio = collectCompositionAudioOccurrences(reopened, shot);
  const instanceId = (clip: typeof audio[number]) => {
    const instance = clip.instancePath?.[0];
    if (!instance) throw new Error('A composition audio cue must identify its own instance.');
    return instance.layerId;
  };
  expect(audio.map(clip => [instanceId(clip), clip.startMs, clip.endMs, !!clip.reverse])).toEqual([
    [forward.layer.id, 250, 500, false], [reverse.layer.id, 500, 750, true],
  ]);
  const sources = Object.fromEntries(reopened.assets.map(asset => [asset.id, asset.relativePath]));
  const positions = (layerId: string, clip: typeof audio[number], formal: boolean) => Array.from({ length: 24 }, (_, i) => formal ? exportFrameTimeMs(i, 24) : frameTimeMs(i, 24))
    .filter(time => time >= clip.startMs && time < clip.endMs).map(time => {
      const evaluated = formal ? evaluateExportShotAtTime(reopened, shot, time) : evaluateShotAtTime(shot, time, reopened);
      return buildStageRenderModel(reopened, evaluated, sources).layers.find(layer => layer.id === layerId)!.parts[0]!.render.x;
    });
  const regular = positions(forward.layer.id, audio[0]!, false);
  const backwards = positions(reverse.layer.id, audio[1]!, false);
  expect(new Set(regular).size).toBe(6);
  backwards.forEach((value, index) => expect(value).toBeCloseTo(regular[regular.length - 1 - index]!, 9));
  expect(positions(forward.layer.id, audio[0]!, true)).toEqual(regular);
  expect(positions(reverse.layer.id, audio[1]!, true)).toEqual(backwards);
  for (const clip of audio) {
    const id = instanceId(clip);
    const owner = shot.layers.find(layer => layer.id === id)!;
    const expected = clip.reverse ? backwards : regular;
    const samples = expected.map((_, index) => {
      const time = exportFrameTimeMs((clip.reverse ? 12 : 6) + index, 24);
      const layer = evaluateExportShotAtTime(reopened, shot, time).layers.find(row => row.id === id)!;
      const attachment = resolveLayerAttachmentTargets(reopened, owner, layer)
        .find(item => item.target.kind === 'composition-child' && item.target.layerId === prop.id);
      return attachment!.transform.tx;
    });
    samples.forEach((value, i) => expect(value - samples[0]!).toBeCloseTo(expected[i]! - expected[0]!, 9));
  }
});

it('disambiguates simultaneous nested audio in the inspector and warns that composition MP4 loses alpha', () => {
  const story = audioStory();
  const wrapper = createBlankComposition(story.project, { name: 'Two beats', durationMs: 1000 });
  const a = addCompositionInstance(wrapper.project, wrapper.definition.content.id, story.definitionId);
  const b = addCompositionInstance(a.project, wrapper.definition.content.id, story.definitionId);
  const parent = addCompositionInstance(b.project, IDS.shot, wrapper.definition.id);
  editorProjectStore.open('/virtual/panda', parent.project);
  const definition = parent.project.compositions!.find(row => row.id === wrapper.definition.id)!;
  const inspector = renderToStaticMarkup(createElement(CompositionTimingControls, {
    definition, layer: parent.layer, shotId: IDS.shot, fps: 24,
  }));
  expect(inspector).toContain('音频出现（2）');
  for (const child of [a.layer, b.layer]) {
    expect(inspector).toContain(`${parent.layer.id} → ${child.id}`);
    expect(inspector).toContain(`[${child.id.slice(0, 8)}] · 第 1 轮`);
  }
  vi.stubGlobal('window', { location: { search: '' } });
  try {
    const markup = renderToStaticMarkup(createElement(ExportOptionsDialog, {
      project: parent.project, shot: parent.project.shots[0], editingCompositionId: wrapper.definition.id,
      initial: DEFAULT_EXPORT_PREFERENCES, playheadMs: 0, projectRoot: '/virtual/panda',
      initialPreviewRange: 'shot', autoCameraEnabled: false, onExport: () => {}, onCancel: () => {},
    }));
    expect(markup).toContain('MP4 不保留透明度；如需透明素材，请选 PNG 序列、图集或透明 WebM。');
  } finally { vi.unstubAllGlobals(); }
});

it('reverses only the selected PCM window without modifying the original buffer', () => {
  const samples = Float32Array.from([1, 2, 3, 4, 5]);
  const make = (data: Float32Array) => ({ numberOfChannels: 1, sampleRate: 48000, length: data.length, getChannelData: () => data }) as unknown as AudioBuffer;
  const result = reversePreviewPcm(make(samples), 1, 4, (_channels, length) => make(new Float32Array(length)));
  expect([...result.getChannelData(0)]).toEqual([4, 3, 2]);
  expect([...samples]).toEqual([1, 2, 3, 4, 5]);
});

it.skipIf(process.env.PANDA_STAGE_REAL_MUX !== '1')('formally muxes reversed, accelerated audio with the loud transient first', async () => {
  const run = promisify(execFile);
  const temp = await mkdtemp(path.join(os.tmpdir(), 'panda-composition-warp-'));
  try {
    const canvas = path.join(temp, 'silent.mp4'), input = path.join(temp, 'hit.wav'), output = path.join(temp, 'result.mp4');
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=32x32:r=24:d=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', canvas]);
    const samples = 24000;
    const wav = Buffer.alloc(44 + samples * 2);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48000, 24);
    wav.writeUInt32LE(96000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin(i * Math.PI * 880 / 48000) * (i < samples / 2 ? 1000 : 16000)), 44 + i * 2);
    await writeFile(input, wav);
    const mix = buildFormalExportAudioMixPlan(1000, [{ clipId, assetId: audioId, role: 'sfx', sourcePath: input,
      startMs: 100, endMs: 350, offsetMs: 0, sourceEndMs: 500, playbackRate: 2, reverse: true, volume: 1 }]);
    await new FFmpegAdapter().muxAudioMix({ videoPath: canvas, audioMixPlan: mix, outputPath: output });
    const decoded = await run('ffmpeg', ['-v', 'error', '-i', output, '-map', '0:a:0', '-f', 's16le', '-ac', '1', '-ar', '48000', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 512000 });
    const magnitude = (from: number, to: number) => {
      let sum = 0;
      for (let i = from * 48; i < to * 48; i++) sum += Math.abs(decoded.stdout.readInt16LE(i * 2));
      return sum / ((to - from) * 48);
    };
    expect(magnitude(135, 185)).toBeGreaterThan(magnitude(260, 310) * 4);
    expect(magnitude(410, 500)).toBeLessThan(100);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
