import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { planShotSegments, runIndependentMp4 } from '../../src/main/services/export-independent-mp4';
import { visualManifest } from '../../src/main/services/export-visual-inputs';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { iterateFormalProjectFrameSchedule, iterateScopedExportFrames, resolveExportScope } from '../../src/shared/export-types';
import { buildProject, IDS } from './domain/testProject';

function exportSegments(badSegment?: string) {
  const finished: string[] = [];
  const started: string[] = [];
  let peak = 0;
  const layout = ['a', 'b', 'c'].map((name, from) => ({ from, name, count: 1, cacheKey: name }));
  const join = vi.fn(async () => { finished.push('join'); });
  const result = runIndependentMp4({
    layout, directory: '.', cacheRoot: '.', outputPath: 'result',
    cachePlan: { slotLimit: 0, writes: 0 },
    profile: { width: 2, height: 2, fps: 24, raw: true },
    signal: new AbortController().signal, verifyRoute: () => true,
    fs: { cleanupFinalOutputStaging: vi.fn(async () => {}) },
    adapter: {
      async encodeIndependentMp4Segment({ outputPath }, stream) {
        started.push(path.basename(outputPath));
        peak = Math.max(peak, started.length - finished.length);
        stream.resume();
        await setImmediate();
      },
      async inspectIndependentMp4(file) {
        const name = path.basename(file);
        finished.push(name);
        if (name === badSegment) throw new Error('Invalid packet clock');
        return 'same decoder';
      },
      joinIndependentMp4Segments: join,
    },
    async render(io) {
      for (const { from } of layout) {
        expect(await io.skip(from)).toBe(false);
        await io.write(from, new Uint8Array(16));
      }
    },
  });
  return { result, finished, join, peak: () => peak };
}

it('renders the next segment while the last one drains, keeping at most two in flight', async () => {
  const run = exportSegments();
  await run.result;
  expect(run.peak()).toBe(2);
  expect(run.finished).toEqual(['a', 'b', 'c', 'join', 'result']);
});

it('never joins a video when the preceding segment fails validation in the background', async () => {
  const run = exportSegments('a');
  await expect(run.result).rejects.toMatchObject({ stage: '片段校验' });
  expect(run.join).not.toHaveBeenCalled();
});

it('reuses the decoder check only for the same verified bytes and profile in the same editor', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-segment-'));
  const verifiedSegments = new Map<string, string>();
  const checked: string[] = [];
  try {
    const build = async (turn: string, width: number, proofs = verifiedSegments) => {
      const directory = path.join(root, turn);
      await mkdir(directory);
      return runIndependentMp4({
        layout: [{ name: 'one.mp4', from: 0, count: 1, cacheKey: 'one' }], directory, cacheRoot: root,
        verifiedSegments: proofs, outputPath: path.join(directory, 'track.mp4'),
        profile: { width, height: 2, fps: 24, raw: true },
        signal: new AbortController().signal, verifyRoute: () => true, fs: { cleanupFinalOutputStaging: async () => {} },
        adapter: {
          async encodeIndependentMp4Segment({ outputPath }, stream) {
            stream.resume();
            await writeFile(outputPath, 'encoded ' + turn);
          },
          async inspectIndependentMp4(file) { checked.push(path.basename(file)); return 'decoder'; },
          async joinIndependentMp4Segments() {},
        },
        async render(io) { if (!await io.skip(0)) await io.write(0, new Uint8Array(16)); },
      });
    };
    await build('first', 2);
    expect((await build('again', 2)).encodedFramesReused).toBe(1);
    expect(checked.splice(0)).toEqual(['one.mp4', 'track.mp4', 'track.mp4']);
    await build('fresh', 2, new Map());
    await build('other-size', 4);
    expect(checked.splice(0)).toEqual(['one.mp4', 'track.mp4', 'one.mp4', 'track.mp4']);
    await writeFile(path.join(root, 'segments', '0', 'silent.track'), 'encoded wrong');
    expect((await build('replaced', 2)).encodedFramesReused).toBe(0);
    expect(checked).toEqual(['one.mp4', 'track.mp4']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reuses shot-aligned and complex-shot segments when exporting a 5s cross-cut range from a longer episode', async () => {
  const base = buildProject();
  const extraImageId = randomUUID();
  const extraVoiceId = randomUUID();
  const shot1Id = randomUUID();
  const shot2Id = randomUUID();
  const extraClipId = randomUUID();
  const project = ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      {
        id: extraImageId, kind: 'image', name: 'extra.png', relativePath: 'assets/extra.png',
        mimeType: 'image/png', sha256: 'd'.repeat(64), width: 64, height: 64, usage: 'uncategorized', keywords: [],
      },
      {
        id: extraVoiceId, kind: 'audio', name: 'extra.wav', relativePath: 'assets/extra.wav',
        mimeType: 'audio/wav', sha256: 'e'.repeat(64), durationMs: 3000,
      },
    ],
    shots: [
      { ...base.shots[0]!, id: shot1Id, durationMs: 4000,
        layers: base.shots[0]!.layers.map((layer, idx) => idx === 1 ? { ...layer, visualEffects: { blend: 'normal', blur: 1, glow: { radius: 0, color: '#fff4ad' }, outline: { radius: 0, color: '#000000' }, feather: 0 } } : layer),
        dialogues: [
          { id: randomUUID(), text: '跨切第一镜', startMs: 0, endMs: 2500, subtitleStyleId: IDS.subtitle,
            characterId: IDS.character, voiceProfileId: IDS.voiceProfile },
        ] },
      { ...base.shots[0]!, id: shot2Id, durationMs: 4000,
        layers: base.shots[0]!.layers.map((layer, idx) => idx === 1 ? { ...layer, visualEffects: { blend: 'normal', blur: 1, glow: { radius: 0, color: '#fff4ad' }, outline: { radius: 0, color: '#000000' }, feather: 0 } } : layer),
        dialogues: [
          { id: randomUUID(), text: '跨切第二镜', startMs: 0, endMs: 2500, subtitleStyleId: IDS.subtitle,
            characterId: IDS.character, voiceProfileId: IDS.voiceProfile },
        ] },
      {
        ...base.shots[0]!, id: randomUUID(), durationMs: 3000,
        layers: [
          ...base.shots[0]!.layers,
          { ...base.shots[0]!.layers[0]!, id: randomUUID(), name: 'Extra', source: { kind: 'asset', assetId: extraImageId }, zIndex: 9 },
        ],
        dialogues: [
          { id: randomUUID(), text: '第三镜对白', startMs: 0, endMs: 2000, subtitleStyleId: IDS.subtitle,
            characterId: IDS.character, voiceProfileId: IDS.voiceProfile, audioClipId: extraClipId },
        ],
        audioClips: [
          { id: extraClipId, name: 'voice', assetId: extraVoiceId, role: 'dialogue', startMs: 0, endMs: 2000, offsetMs: 0, volume: 1 },
        ],
      },
    ],
  });
  const renderSettings = configureFormalOutput({
    ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720, fps: 24, quality: 'standard', videoBitrateKbps: 4800,
  }, 'mp4');
  const buildCandidate = (proj: typeof project, scope?: { kind: 'range'; startMs: number; endMs: number }) => {
    const selectedShots = scope ? resolveExportScope(proj, scope).shots : proj.shots;
    const sources = collectExportPreparationMedia({ ...proj, shots: selectedShots }, undefined, undefined, []);
    const mediaManifest = sources.map(({ asset }) => ({
      assetId: asset.id, kind: asset.kind, sourceRelativePath: asset.relativePath,
      contentHandleId: randomUUID(), contentRelativePath: asset.relativePath,
      mimeType: asset.mimeType, sha256: asset.sha256 ?? createHash('sha256').update(asset.id).digest('hex'),
      byteLength: 100, usages: [],
    }));
    return {
      project: proj, projectId: proj.id, projectRoot: 'C:\\proj', cameraMode: 'static' as const,
      dirtyAtCapture: false, renderSettings, mediaManifest, ...(scope ? { scope } : {}),
    };
  };
  const plan = async (proj: typeof project, scope?: { kind: 'range'; startMs: number; endMs: number }) => {
    const candidate = buildCandidate(proj, scope);
    const shots = scope ? resolveExportScope(proj, scope).shots : proj.shots;
    const visual = visualManifest(candidate as never, shots, 'font-session-1');
    const frames = scope ? [...iterateScopedExportFrames(proj, scope, 24)] : [...iterateFormalProjectFrameSchedule(proj, 24)];
    const layout = await planShotSegments(candidate as never, visual, frames, frames.length, 'renderer-1', 'encoder-1', true);
    expect(layout).toBeDefined();
    return layout!;
  };

  const full = await plan(project);
  const range = await plan(project, { kind: 'range', startMs: 1500, endMs: 6500 });
  expect(range.map(({ shotId, localStartMs, count }) => [shotId, localStartMs, count])).toEqual([
    [shot1Id, 1500, 12],
    [shot1Id, 2000, 48],
    [shot2Id, 0, 48],
    [shot2Id, 2000, 12],
  ]);
  expect(range[1]!.cacheKey).toBe(full.find(chunk => chunk.shotId === shot1Id && chunk.localStartMs === 2000)?.cacheKey);
  expect(range[2]!.cacheKey).toBe(full.find(chunk => chunk.shotId === shot2Id && chunk.localStartMs === 0)?.cacheKey);

  // Editing one frame inside Shot 1 invalidates only Shot 1's affected segment while leaving Shot 2 reusable.
  const edited = structuredClone(project);
  edited.shots[0]!.dialogues[0]!.text = '改了一个字';
  const rangeEdited = await plan(edited, { kind: 'range', startMs: 1500, endMs: 6500 });
  expect(rangeEdited[1]!.cacheKey).not.toBe(range[1]!.cacheKey);
  expect(rangeEdited[2]!.cacheKey).toBe(range[2]!.cacheKey);
});

it('absorbs a 1-2 frame bucket stub into its same-shot neighbor so aligned sibling segments keep closed-b3 reuse', async () => {
  const base = buildProject();
  const shot1Id = randomUUID();
  const shot2Id = randomUUID();
  const project = ProjectSchema.parse({
    ...base,
    shots: [
      { ...base.shots[0]!, id: shot1Id, durationMs: 6000 },
      { ...base.shots[0]!, id: shot2Id, durationMs: 4084 },
    ],
  });
  const renderSettings = configureFormalOutput({
    ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720, fps: 24, quality: 'standard', videoBitrateKbps: 4800,
  }, 'mp4');
  const buildCandidate = (scope?: { kind: 'range'; startMs: number; endMs: number }) => {
    const selectedShots = scope ? resolveExportScope(project, scope).shots : project.shots;
    const sources = collectExportPreparationMedia({ ...project, shots: selectedShots }, undefined, undefined, []);
    return {
      project, projectId: project.id, projectRoot: 'C:\\proj', cameraMode: 'static' as const,
      dirtyAtCapture: false, renderSettings,
      mediaManifest: sources.map(({ asset }) => ({
        assetId: asset.id, kind: asset.kind, sourceRelativePath: asset.relativePath,
        contentHandleId: randomUUID(), contentRelativePath: asset.relativePath,
        mimeType: asset.mimeType, sha256: asset.sha256 ?? createHash('sha256').update(asset.id).digest('hex'),
        byteLength: 100, usages: [],
      })),
      ...(scope ? { scope } : {}),
    };
  };
  const plan = async (scope?: { kind: 'range'; startMs: number; endMs: number }) => {
    const candidate = buildCandidate(scope);
    const shots = scope ? resolveExportScope(project, scope).shots : project.shots;
    const frames = scope ? [...iterateScopedExportFrames(project, scope, 24)] : [...iterateFormalProjectFrameSchedule(project, 24)];
    return planShotSegments(
      candidate as never, visualManifest(candidate as never, shots, 'font-session-1'),
      frames, frames.length, 'renderer-1', 'encoder-1', true,
    );
  };
  const full = await plan();
  const alignedRange = await plan({ kind: 'range', startMs: 1500, endMs: 10084 });
  const leadingStubRange = await plan({ kind: 'range', startMs: 1958, endMs: 6958 });
  expect(full).toBeDefined();
  expect(alignedRange).toBeDefined();
  expect(leadingStubRange).toBeDefined();
  expect(alignedRange!.every(chunk => chunk.count >= 3)).toBe(true);
  expect(leadingStubRange!.every(chunk => chunk.count >= 3)).toBe(true);
  expect(alignedRange!.find(chunk => chunk.shotId === shot1Id && chunk.localStartMs === 4000)?.cacheKey)
    .toBe(full!.find(chunk => chunk.shotId === shot1Id && chunk.localStartMs === 4000)?.cacheKey);
  expect(alignedRange!.find(chunk => chunk.shotId === shot2Id && chunk.localStartMs === 0)?.cacheKey)
    .toBe(full!.find(chunk => chunk.shotId === shot2Id && chunk.localStartMs === 0)?.cacheKey);
  expect(alignedRange!.find(chunk => chunk.shotId === shot2Id && chunk.localStartMs === 2000)?.cacheKey)
    .toBe(full!.find(chunk => chunk.shotId === shot2Id && chunk.localStartMs === 2000)?.cacheKey);
});

it('falls back to scope-wide visual identity when a shot uses a silent audioDurationMode dialogue', async () => {
  const base = buildProject();
  const extraImageId = randomUUID();
  const shot1Id = randomUUID();
  const project = ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      {
        id: extraImageId, kind: 'image', name: 'extra.png', relativePath: 'assets/extra.png',
        mimeType: 'image/png', sha256: 'd'.repeat(64), width: 64, height: 64, usage: 'uncategorized', keywords: [],
      },
    ],
    shots: [
      {
        ...base.shots[0]!, id: shot1Id, durationMs: 4000,
        layers: base.shots[0]!.layers.map((layer, idx) => idx === 1 ? { ...layer, visualEffects: { blend: 'normal', blur: 1, glow: { radius: 0, color: '#fff4ad' }, outline: { radius: 0, color: '#000000' }, feather: 0 } } : layer),
        dialogues: [
          { id: randomUUID(), text: '无声自动口型', startMs: 0, endMs: 2500, subtitleStyleId: IDS.subtitle,
            characterId: IDS.character, voiceProfileId: IDS.voiceProfile, audioDurationMode: 'manual' },
        ],
      },
      {
        ...base.shots[0]!, id: randomUUID(), durationMs: 4000,
        layers: [
          ...base.shots[0]!.layers,
          { ...base.shots[0]!.layers[0]!, id: randomUUID(), name: 'Extra', source: { kind: 'asset', assetId: extraImageId }, zIndex: 9 },
        ],
      },
    ],
  });
  const renderSettings = configureFormalOutput({
    ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720, fps: 24, quality: 'standard', videoBitrateKbps: 4800,
  }, 'mp4');
  const buildCandidate = (scope?: { kind: 'range'; startMs: number; endMs: number }) => {
    const selectedShots = scope ? resolveExportScope(project, scope).shots : project.shots;
    const sources = collectExportPreparationMedia({ ...project, shots: selectedShots }, undefined, undefined, []);
    return {
      project, projectId: project.id, projectRoot: 'C:\\proj', cameraMode: 'static' as const,
      dirtyAtCapture: false, renderSettings,
      mediaManifest: sources.map(({ asset }) => ({
        assetId: asset.id, kind: asset.kind, sourceRelativePath: asset.relativePath,
        contentHandleId: randomUUID(), contentRelativePath: asset.relativePath,
        mimeType: asset.mimeType, sha256: asset.sha256 ?? createHash('sha256').update(asset.id).digest('hex'),
        byteLength: 100, usages: [],
      })),
      ...(scope ? { scope } : {}),
    };
  };
  const fullCandidate = buildCandidate();
  const fullFrames = [...iterateFormalProjectFrameSchedule(project, 24)];
  const full = await planShotSegments(
    fullCandidate as never, visualManifest(fullCandidate as never, project.shots, 'font-session-1'),
    fullFrames, fullFrames.length, 'renderer-1', 'encoder-1', true,
  );
  const scope = { kind: 'range' as const, startMs: 0, endMs: 4000 };
  const rangeCandidate = buildCandidate(scope);
  const rangeShots = resolveExportScope(project, scope).shots;
  const rangeFrames = [...iterateScopedExportFrames(project, scope, 24)];
  const range = await planShotSegments(
    rangeCandidate as never, visualManifest(rangeCandidate as never, rangeShots, 'font-session-1'),
    rangeFrames, rangeFrames.length, 'renderer-1', 'encoder-1', true,
  );
  // Silent audioDurationMode dialogues fall back conservatively to visual.common (different across full vs range).
  expect(range![0]!.cacheKey).not.toBe(full![0]!.cacheKey);
});
