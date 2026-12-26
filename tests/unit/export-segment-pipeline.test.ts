import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { planIndependentMp4Segments, planShotSegments, runIndependentMp4 } from '../../src/main/services/export-independent-mp4';
import { visualManifest } from '../../src/main/services/export-visual-inputs';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { iterateFormalProjectFrameSchedule, iterateScopedExportFrames, resolveExportScope } from '../../src/shared/export-types';
import { buildProject, IDS } from './domain/testProject';

function exportSegments(badSegment?: string, drawingWorkers?: () => number) {
  const finished: string[] = [];
  const started: string[] = [];
  let peak = 0;
  let encoding = 0;
  let peakEncoders = 0;
  const layout = ['a', 'b', 'c'].map((name, from) => ({ from, name, count: 1, cacheKey: name }));
  const join = vi.fn(async () => { finished.push('join'); });
  const result = runIndependentMp4({
    layout, directory: '.', cacheRoot: '.', outputPath: 'result', drawingWorkers,
    cachePlan: { slotLimit: 0, writes: 0 },
    profile: { width: 2, height: 2, fps: 24, raw: true },
    signal: new AbortController().signal, verifyRoute: () => true,
    fs: { cleanupFinalOutputStaging: vi.fn(async () => {}) },
    adapter: {
      async encodeIndependentMp4Segment({ outputPath }, stream) {
        started.push(path.basename(outputPath));
        peak = Math.max(peak, started.length - finished.length);
        peakEncoders = Math.max(peakEncoders, ++encoding);
        stream.resume();
        await setImmediate();
        encoding--;
      },
      async inspectIndependentMp4(file) {
        const name = path.basename(file);
        await setImmediate();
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
  return { result, finished, join, peak: () => peak, peakEncoders: () => peakEncoders };
}

it('renders the next segment while the last one drains, keeping at most two in flight', async () => {
  const run = exportSegments();
  await run.result;
  expect(run.peak()).toBe(2);
  expect(run.finished).toEqual(['a', 'b', 'c', 'join', 'result']);
});

it.each([2, 3])('limits overlapping encoders with %i active drawing windows', async workers => {
  const run = exportSegments(undefined, () => workers);
  await run.result;
  expect(run.peakEncoders()).toBe(1);
  // Verification and retention can still overlap the following encoder.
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
  const verifiedSegments = new Map<string, import('../../src/main/services/export-independent-mp4').SegmentDecoderProof>();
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
    expect((await build('first', 2)).segmentEvidence.segments).toMatchObject([
      { bytes: 13, outcome: 'encoded', retention: 'retained-written' },
    ]);
    const again = await build('again', 2);
    expect(again.encodedFramesReused).toBe(1);
    expect(again.segmentEvidence.segments).toMatchObject([{ bytes: 13, outcome: 'retained', retention: 'retained-read' }]);
    expect(checked.splice(0)).toEqual(['one.mp4', 'track.mp4', 'track.mp4']);
    await build('fresh', 2, new Map());
    await build('other-size', 4);
    expect(checked.splice(0)).toEqual(['one.mp4', 'track.mp4', 'one.mp4', 'track.mp4']);
    await writeFile(path.join(root, 'segments', '0', 'silent.track'), 'encoded wrong');
    const replaced = await build('replaced', 2);
    expect(replaced.encodedFramesReused).toBe(0);
    expect(replaced.segmentEvidence.segments).toMatchObject([{ estimated: 'retained', outcome: 'encoded', redrawReason: 'checkpoint-unavailable' }]);
    expect(checked).toEqual(['one.mp4', 'track.mp4']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function plan(project: ReturnType<typeof buildProject>, scope?: { kind: 'range'; startMs: number; endMs: number },
  onPose?: Parameters<typeof planShotSegments>[8]) {
  const shots = scope ? resolveExportScope(project, scope).shots : project.shots;
  const sources = collectExportPreparationMedia({ ...project, shots }, undefined, undefined, []);
  const renderSettings = configureFormalOutput({
    ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720, fps: 24, quality: 'standard', videoBitrateKbps: 4800,
  }, 'mp4');
  const candidate = {
    project, projectId: project.id, projectRoot: 'C:\\project', cameraMode: 'static', dirtyAtCapture: false,
    renderSettings, scope,
    mediaManifest: sources.map(({ asset }) => ({
      assetId: asset.id, kind: asset.kind, sourceRelativePath: asset.relativePath,
      contentHandleId: randomUUID(), contentRelativePath: asset.relativePath,
      mimeType: asset.mimeType, sha256: asset.sha256 ?? createHash('sha256').update(asset.id).digest('hex'),
      byteLength: 100, usages: [],
    })),
  } as unknown as Parameters<typeof planShotSegments>[0];
  const frames = scope ? [...iterateScopedExportFrames(project, scope, 24)] : [...iterateFormalProjectFrameSchedule(project, 24)];
  const layout = await planShotSegments(candidate, visualManifest(candidate, shots, 'font-session-1'),
    frames, frames.length, 'renderer-1', 'encoder-1', true, undefined, onPose);
  expect(layout).toBeDefined();
  return layout!;
}

it('recognizes the same drawing across shots without sharing its range key', async () => {
  const project = buildProject();
  const first = project.shots[0]!;
  const second = { ...structuredClone(first), id: randomUUID() };
  project.shots = [first, second];
  const drawing = new Map<string, { range: string; local: string }>();
  await plan(project, undefined, (id, time, range, local) => {
    if (time === 0) drawing.set(id, { range, local });
  });
  expect(drawing.get(first.id)?.local).toMatch(/^local:pose:/);
  expect(drawing.get(second.id)?.local).toEqual(drawing.get(first.id)?.local);
  expect(drawing.get(second.id)?.range).not.toEqual(drawing.get(first.id)?.range);
});

it('does not treat the same image with two different blur effects as one drawing', async () => {
  const project = buildProject();
  const first = project.shots[0]!;
  const second = { ...structuredClone(first), id: randomUUID() };
  project.shots = [first, second];
  for (const shot of project.shots) {
    shot.layers[1]!.effectStack = [{
      id: randomUUID(), enabled: true, settings: { kind: 'blur', radius: shot === first ? 2 : 12 },
    }];
  }
  const drawing = vi.fn();
  const layout = await plan(project, undefined, drawing);
  expect(drawing).not.toHaveBeenCalled();
  expect(layout[0]!.cacheKey).not.toBe(layout.at(-1)!.cacheKey);
});

it('invalidates an episode segment when a single authored image frame changes inside a range', async () => {
  const project = buildProject();
  const first = project.shots[0]!;
  first.durationMs = 4000;
  project.shots = [first, { ...structuredClone(first), id: randomUUID() }];
  const prop = first.layers[1]!;
  prop.visualEffects = { blend: 'normal', blur: 1, glow: { radius: 0, color: '#fff4ad' },
    outline: { radius: 0, color: '#000000' }, feather: 0 };
  prop.shotMotion = { tracks: [{
    target: { kind: 'layer', layerId: prop.id }, property: 'transform.offsetX',
    keys: [0, 2000, 2042, 2083].map(timeMs => ({ timeMs, value: timeMs === 2042 ? 20 : 0, interpolationToNext: 'step' })),
  }] };
  const scope = { kind: 'range' as const, startMs: 1500, endMs: 6500 };
  const full = await plan(ProjectSchema.parse(project));
  const before = await plan(ProjectSchema.parse(project), scope);
  expect(before[1]!.cacheKey).toBe(full[1]!.cacheKey);
  // At 24 fps the sample at 2041 ms displays the image key authored at 2042 ms.
  prop.shotMotion.tracks[0]!.keys[2]!.value = 220;
  const after = await plan(ProjectSchema.parse(project), scope);
  expect(after.map((chunk, i) => chunk.cacheKey === before[i]!.cacheKey)).toEqual([true, false, true, true]);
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

  // Editing a subtitle inside Shot 1 invalidates only Shot 1's affected segment while leaving Shot 2 reusable.
  const edited = structuredClone(project);
  edited.shots[0]!.dialogues[0]!.text = '改了一个字';
  const rangeEdited = await plan(edited, { kind: 'range', startMs: 1500, endMs: 6500 });
  expect(rangeEdited[1]!.cacheKey).not.toBe(range[1]!.cacheKey);
  expect(rangeEdited[2]!.cacheKey).toBe(range[2]!.cacheKey);
});

it('keeps 1-2 frame edge stubs within encoder bounds without disturbing other aligned segments', async () => {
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
  const full = await plan(project);
  const alignedRange = await plan(project, { kind: 'range', startMs: 1500, endMs: 10084 });
  const leadingStubRange = await plan(project, { kind: 'range', startMs: 1958, endMs: 6958 });
  for (const layout of [full, alignedRange, leadingStubRange]) {
    expect(layout.every(chunk => chunk.count >= 3 && chunk.count <= 48)).toBe(true);
  }
  expect(leadingStubRange.reduce((count, chunk) => count + chunk.count, 0)).toBe(120);
  // Starting off-grid yields 3999 ms here, so this is not a 4000 ms cache hit.
  for (const chunk of leadingStubRange) {
    expect(chunk.localStartMs).toBe(1958 + Math.floor(chunk.from * 1000 / 24) - (chunk.shotId === shot2Id ? 6000 : 0));
  }
  expect(alignedRange.find(chunk => chunk.shotId === shot1Id && chunk.localStartMs === 4000)?.cacheKey)
    .toBe(full.find(chunk => chunk.shotId === shot1Id && chunk.localStartMs === 4000)?.cacheKey);
  expect(alignedRange.find(chunk => chunk.shotId === shot2Id && chunk.localStartMs === 0)?.cacheKey)
    .toBe(full.find(chunk => chunk.shotId === shot2Id && chunk.localStartMs === 0)?.cacheKey);
  expect(alignedRange.find(chunk => chunk.shotId === shot2Id && chunk.localStartMs === 2000)?.cacheKey)
    .toBe(full.find(chunk => chunk.shotId === shot2Id && chunk.localStartMs === 2000)?.cacheKey);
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
  const full = await plan(project);
  const range = await plan(project, { kind: 'range', startMs: 0, endMs: 4000 });
  // Silent audioDurationMode dialogues fall back conservatively to visual.common (different across full vs range).
  expect(range[0]!.cacheKey).not.toBe(full[0]!.cacheKey);
});

it.each([
  { expected: 'write-budget', slotLimit: 192, writes: 0, bytes: 10, blocked: false },
  { expected: 'slot-budget', slotLimit: 0, writes: 10, bytes: 10, blocked: false },
  { expected: 'size-limit', slotLimit: 192, writes: 10, bytes: 2097153, blocked: false },
  { expected: 'write-failed', slotLimit: 192, writes: 10, bytes: 10, blocked: true },
])('records actual segment bytes and $expected without failing valid delivery', async ({ expected, slotLimit, writes, bytes, blocked }) => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-segment-evidence-'));
  try {
    const directory = path.join(root, 'job');
    await mkdir(directory);
    if (blocked) {
      await mkdir(path.join(root, 'segments', '0'), { recursive: true });
      await writeFile(path.join(root, 'segments', '0', 'silent.track.pending'), 'existing writer');
    }
    const result = await runIndependentMp4({
      layout: [{ name: 'one.mp4', from: 0, count: 1, cacheKey: 'one' }], directory, cacheRoot: root,
      outputPath: path.join(directory, 'track.mp4'), cachePlan: { slotLimit, writes },
      profile: { width: 2, height: 2, fps: 24, videoBitrateKbps: 6500 },
      signal: new AbortController().signal, verifyRoute: () => true, fs: { cleanupFinalOutputStaging: async () => {} },
      adapter: {
        async encodeIndependentMp4Segment({ outputPath }, stream) { stream.resume(); await writeFile(outputPath, Buffer.alloc(bytes)); },
        async inspectIndependentMp4(_file, profile) { profile.observeVideoBitrateKbps?.(6400); return 'decoder'; },
        async joinIndependentMp4Segments() {},
      },
      async render(io) { expect(await io.skip(0)).toBe(false); await io.write(0, new Uint8Array(16)); },
    });
    expect(result.segmentEvidence).toMatchObject({ targetVideoBitrateKbps: 6500, segments: [
      { bytes, averageVideoBitrateKbps: 6400, outcome: 'encoded', retention: expected },
    ] });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('explains actual prior non-retention and source/segment boundary changes only with comparable receipt evidence', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-segment-history-'));
  try {
    const first = { shotId: IDS.shot, localStartMs: 0, sourceShotStartMs: 0, cameraKey: 'a'.repeat(64),
      clockKey: 'b'.repeat(64), boundaryDrawingKey: 'c'.repeat(64) };
    const build = async (name: string, writes: number, previousEvidence?: import('../../src/shared/export-production-check').ExportSegmentEvidence,
      basis = first, from = 0, key = 'identity') => {
      const directory = path.join(root, name);
      await mkdir(directory);
      return runIndependentMp4({
        layout: [{ name: 'one.mp4', from, count: 1, cacheKey: key, shotId: IDS.shot, comparisonBasis: basis }],
        directory, cacheRoot: root, outputPath: path.join(directory, 'track.mp4'),
        cachePlan: { slotLimit: 192, writes }, previousEvidence,
        profile: { width: 2, height: 2, fps: 24, videoBitrateKbps: 6500 },
        signal: new AbortController().signal, verifyRoute: () => true, fs: { cleanupFinalOutputStaging: async () => {} },
        adapter: {
          async encodeIndependentMp4Segment({ outputPath }, stream) { stream.resume(); await writeFile(outputPath, 'bytes'); },
          async inspectIndependentMp4() { return 'decoder'; }, async joinIndependentMp4Segments() {},
        },
        async render(io) { if (!await io.skip(from)) await io.write(from, new Uint8Array(16)); },
      });
    };
    const initial = await build('not-retained', 0);
    expect(initial.segmentEvidence.segments[0]).toMatchObject({ retention: 'write-budget' });
    expect(initial.segmentEvidence.segments[0]?.history).toBeUndefined();
    const retried = await build('retried', 1, initial.segmentEvidence);
    expect(retried.segmentEvidence.segments[0]?.history).toMatchObject({
      previousRetention: 'write-budget', differences: ['previous-not-retained'],
    });
    await rm(path.join(root, 'segments', '0', 'silent.track'));
    const missing = await build('lost-index', 1, retried.segmentEvidence);
    expect(missing.segmentEvidence.segments[0]?.history?.differences).toEqual(['previous-retained-not-indexed']);
    const changed = await build('new-boundary', 1, missing.segmentEvidence, {
      ...first, sourceShotStartMs: 50, clockKey: 'd'.repeat(64), boundaryDrawingKey: 'e'.repeat(64),
    }, 0, 'new-key');
    expect(changed.segmentEvidence.segments[0]?.history?.differences).toEqual([
      'output-cut-position', 'segment-boundary-clock', 'boundary-drawing',
    ]);
    const unrelated = await build('unrelated-range', 1, changed.segmentEvidence, {
      ...first, localStartMs: 100,
    }, 0, 'unrelated');
    expect(unrelated.segmentEvidence.segments[0]?.history).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('marks a legacy fixed-size group with comparison identity only if every frame belongs to one native shot', async () => {
  const base = buildProject(), secondId = randomUUID();
  const project = ProjectSchema.parse({ ...base, shots: [
    { ...base.shots[0]!, durationMs: 1000, dialogues: [], audioClips: [], timelineEvents: [] },
    { ...base.shots[0]!, id: secondId, durationMs: 3000, dialogues: [], audioClips: [], timelineEvents: [] },
  ] });
  const candidate = { project, projectId: project.id, projectRoot: 'C:\\project', dirtyAtCapture: false,
    cameraMode: 'static', renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, fps: 24 }, 'mp4'),
    mediaManifest: [],
  } as unknown as Parameters<typeof planShotSegments>[0];
  const frames = [...iterateFormalProjectFrameSchedule(project, 24)];
  const layout = await planIndependentMp4Segments({ candidate, media: [] } as Parameters<typeof planIndependentMp4Segments>[0],
    frames, frames.length, 'renderer', 'encoder');
  expect(layout).toHaveLength(2);
  expect(layout![0]?.comparisonBasis).toBeUndefined();
  expect(layout![1]?.comparisonBasis).toMatchObject({ shotId: secondId, localStartMs: 1000, sourceShotStartMs: 1000 });
  expect(layout!.every(chunk => chunk.shotId === undefined)).toBe(true); // no change to legacy matching
});

it.each(['complete', 'failure', 'cancel', 'renderer change', 'input failure'] as const)(
  'prepares the next RGB input without sending pixels before the previous exit (%s)', async outcome => {
    const controller = new AbortController();
    let valid = true;
    const events: string[] = [];
    const join = vi.fn(async () => {});
    const result = runIndependentMp4({
      layout: ['a', 'b'].map((name, from) => ({ from, count: 1, name, cacheKey: name })),
      directory: '.', cacheRoot: '.', outputPath: 'result', drawingWorkers: () => 2,
      cachePlan: { slotLimit: 0, writes: 0 },
      profile: { width: 2, height: 2, fps: 24, raw: true, rgb24: true },
      signal: controller.signal, verifyRoute: () => valid,
      fs: { cleanupFinalOutputStaging: vi.fn(async () => {}) },
      adapter: {
        async encodeIndependentMp4Segment({ outputPath }, stream) {
          const name = path.basename(outputPath);
          events.push('prepare ' + name);
          if (name === 'b' && stream instanceof PassThrough && (outcome === 'complete' || outcome === 'input failure')) {
            stream.cork();
            // Hold the first write across the probe's launch turn.
            void setImmediate().then(() => setImmediate()).then(() => setImmediate()).then(() => {
              if (outcome === 'input failure') stream.destroy(new Error('Next input failed'));
              else stream.uncork();
            });
          }
          stream.on('data', () => events.push('pixels ' + name));
          await new Promise<void>(resolve => stream.once('close', resolve));
          if (name === 'a') {
            await setImmediate();
            if (outcome === 'cancel') controller.abort();
            if (outcome === 'renderer change') valid = false;
            if (outcome === 'failure') throw new Error('Previous encoder failed');
          }
          events.push('exit ' + name);
        },
        async inspectIndependentMp4(file) {
          if (path.basename(file) === 'a') events.push('inspect a');
          return 'same decoder';
        },
        joinIndependentMp4Segments: join,
      },
      async render(io) {
        for (const index of [0, 1]) {
          expect(await io.skip(index)).toBe(false);
          await io.write(index, new Uint8Array(12));
        }
      },
    });
    if (outcome === 'complete') {
      await result;
      expect(events.filter(step => step !== 'inspect a')).toEqual(['prepare a', 'pixels a', 'prepare b', 'exit a', 'pixels b', 'exit b']);
      expect(events.indexOf('inspect a')).toBeGreaterThan(events.indexOf('pixels b'));
      expect(join).toHaveBeenCalledOnce();
    } else {
      await expect(result).rejects.toThrow();
      expect(events).toContain('prepare b');
      expect(events).not.toContain('pixels b');
      expect(events).toContain('exit b');
      if (outcome === 'input failure') expect(events).toContain('inspect a');
      else expect(events).not.toContain('inspect a');
      expect(join).not.toHaveBeenCalled();
    }
  },
);
