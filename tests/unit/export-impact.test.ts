import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema, type Project } from '../../src/domain';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { EncodedExportCheckpoint } from '../../src/main/services/export-encoded-checkpoint';
import { encodedTrack, frameCheckpointIdentity } from '../../src/main/services/export-frame-checkpoint';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { applyDialogueVoiceSplice } from '../../src/domain/services/DialogueVoiceSplice';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { matchSegmentSlots, planShotSegments, segmentSchedule } from '../../src/main/services/export-independent-mp4';
import { planDirectBatchSegments } from '../../src/main/services/export-direct-batch';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { visualManifest } from '../../src/main/services/export-visual-inputs';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { iterateFormalProjectFrameSchedule, resolveDirectBatchBitrateKbps } from '../../src/shared/export-types';
import { ExportService } from '../../src/main/services/ExportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ExportVisualIntermediate } from '../../src/main/services/export-visual-intermediate';
import { buildProject, IDS } from './domain/testProject';

function sample() {
  const base = new DialogueService().createMany(buildProject(), { shotId: IDS.shot, pointTimeMs: 0,
    lines: [{ characterId: IDS.character, text: '早上好' }] });
  const first = base.shots[0]!;
  first.durationMs = 4000;
  first.dialogues[0]!.endMs = 1200;
  first.dialogues[0]!.autoSpeechDisabled = true;
  // A second, independent shot with no visible character.
  return ProjectSchema.parse({ ...base, shots: [first, { ...first, id: randomUUID(), dialogues: [],
    layers: first.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, visible: false } : layer) }] });
}

async function plan(project: Project, changeAsset?: string, fonts = 'original', projectRoot = 'test-root') {
  const candidate = { project, projectId: project.id, projectRoot, dirtyAtCapture: false,
    cameraMode: 'static', renderSettings: configureFormalOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, 'mp4'),
    mediaManifest: project.assets.map(asset => ({ assetId: asset.id, kind: asset.kind,
      mimeType: asset.mimeType, sha256: (changeAsset === asset.id ? 'b' : 'a').repeat(64) })),
  } as FrozenExportInput['candidate'];
  const frames = [...iterateFormalProjectFrameSchedule(project, candidate.renderSettings.fps)];
  const result = await planShotSegments(candidate, visualManifest(candidate, project.shots, fonts), frames, frames.length, 'gpu', 'encoder', true);
  expect(result).toHaveLength(4);
  return result!;
}

it('estimates the actual direct segment keys on reopen without drawing or mixing in FFmpeg keys', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-direct-estimate-'));
  try {
    const project = sample();
    const media = project.assets.map(a => ({ assetId: a.id, kind: a.kind, mimeType: a.mimeType,
      bytes: encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(90) }) }));
    const renderSettings = configureFormalOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, 'mp4');
    const candidate = { project, projectId: project.id, projectRoot: root, dirtyAtCapture: false,
      cameraMode: 'static', renderSettings,
      mediaManifest: media.map(({ bytes, ...row }) => ({ ...row, sha256: createHash('sha256').update(bytes).digest('hex') })),
    } as FrozenExportInput['candidate'];
    const frames = [...iterateFormalProjectFrameSchedule(project, renderSettings.fps)];
    const encoder = 'direct-webcodecs-h264-v2:' + resolveDirectBatchBitrateKbps(renderSettings);
    const rows = await planDirectBatchSegments({ candidate, media } as unknown as FrozenExportInput,
      project.shots, frames, frames.length, JSON.stringify(['renderer', 'canvas']), encoder, 'same fonts');
    expect(rows?.every(row => row.cacheable)).toBe(true);
    const file = path.join(root, 'source');
    await writeFile(file, 'abc');
    for (const row of rows!) {
      const folder = path.join(root, 'segments', String(row.segmentIndex));
      await mkdir(folder, { recursive: true });
      await new EncodedExportCheckpoint(folder, row.cacheKey).retain(file, new AbortController().signal);
    }
    const never = vi.fn(async () => { throw new Error('preflight must not render'); });
    const renderer = { visualCacheIdentity: 'canvas', supportsRawRgba: true, loadProbe: never, loadFormal: never,
      renderFrame: never, encodeDirectVideoBatch: never, cancelJob: () => false };
    const adapter = new FFmpegAdapter();
    vi.spyOn(adapter, 'getResumeEncoderIdentity').mockResolvedValue('ffmpeg');
    const storage = new ExportVisualIntermediate(root);
    storage.initializeIdentity('renderer', 'same fonts');
    const service = new ExportService(renderer, new FileSystemService(root), adapter, storage);
    expect(await service.estimateReuse(candidate)).toMatchObject({ route: 'segments', encodedReuseFrames: frames.length,
      encoderInputFrames: 0, ranges: [] });
    const changed = structuredClone(candidate);
    changed.project.shots[0]!.dialogues[0]!.text = '换词';
    const revised = await service.estimateReuse(changed);
    expect(revised.status === 'estimated' && revised.ranges.map(row => row.shotId)).toEqual([IDS.shot]);
    const fallback = new ExportService({ ...renderer, encodeDirectVideoBatch: undefined },
      new FileSystemService(root), adapter, storage);
    const other = await fallback.estimateReuse(candidate);
    expect(other.status === 'estimated' && other.encoderInputFrames > 0).toBe(true);
    const visual = visualManifest(candidate, project.shots, 'same fonts');
    if (visual.reason) throw new Error(visual.reason);
    const track = frameCheckpointIdentity(candidate, visual, JSON.stringify(['renderer', 'canvas']), 'rgba', true);
    await mkdir(storage.checkpointDirectory, { recursive: true });
    await encodedTrack(storage.checkpointDirectory, track, encoder).retain(file, new AbortController().signal);
    expect(await service.estimateReuse(candidate)).toMatchObject({ route: 'track', encoderInputFrames: 0 });
    expect(never).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('invalidates only the segment containing changed picture samples when moving an expression two frames', async () => {
  const project = sample();
  const shot = project.shots[0]!;
  // Keep one-second direct segments rather than short-delivery subdivisions.
  project.shots[1]!.durationMs = 5000;
  const cue = { id: randomUUID(), type: 'expression' as const, layerId: IDS.layerChar, startMs: 542, endMs: 542, expressionId: IDS.expressionAngry };
  shot.timelineEvents = [cue];
  const media = project.assets.map((a, i) => ({ assetId: a.id, kind: a.kind, mimeType: a.mimeType,
    bytes: encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(60 * (i + 1)) }) }));
  const candidate = (project: Project) => ({ project, projectId: project.id, projectRoot: 'test-root', dirtyAtCapture: false,
    cameraMode: 'static', renderSettings: configureFormalOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, 'mp4'),
    mediaManifest: media.map(({ bytes, ...row }) => ({ ...row, sha256: createHash('sha256').update(bytes).digest('hex') })),
  }) as FrozenExportInput['candidate'];
  const direct = async (p: Project) => {
    const frames = [...iterateFormalProjectFrameSchedule(p, 24)];
    const input = { candidate: candidate(p), media } as unknown as FrozenExportInput;
    return (await planDirectBatchSegments(input, p.shots, frames, frames.length, 'gpu', 'encoder', 'same fonts'))!;
  };
  const prior = await direct(project);
  const moved = structuredClone(project);
  moved.shots[0]!.timelineEvents = [{ ...cue, id: randomUUID(), startMs: 458, endMs: 458 }];
  const next = await direct(moved);
  expect(next.every(row => row.cacheable)).toBe(true);
  expect(next.length).toBeGreaterThan(2);
  expect(next.filter((chunk, i) => chunk.cacheKey !== prior[i]!.cacheKey).map(chunk => chunk.from)).toEqual([0]);
  expect(next[0]?.count).toEqual(24);
  const delayed = structuredClone(moved);
  delayed.shots[0]!.timelineEvents = [{ ...cue, startMs: 1083, endMs: 1083 }];
  const crossing = await direct(delayed);
  expect(crossing.filter((chunk, i) => chunk.cacheKey !== prior[i]!.cacheKey).map(chunk => chunk.from)).toEqual([0, 24]);
});

it('reuses only unchanged bitmap drawing keys and keeps the cold plan after a camera or subtitle edit', async () => {
  const project = sample();
  for (const shot of project.shots) {
    shot.layers = shot.layers.filter(layer => layer.source.kind === 'asset');
    shot.camera = { mode: 'manual', keys: [
      { timeMs: 0, centerX: 900, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
      { timeMs: 3000, centerX: 1010, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
    ] };
  }
  const media = project.assets.map(a => ({ assetId: a.id, kind: a.kind, mimeType: a.mimeType,
    bytes: encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(90) }) }));
  const previous = new Map<string, string>();
  async function direct(cache?: Map<string, string>, fonts = 'same') {
    const p = structuredClone(project);
    const candidate = { project: p, projectId: p.id, projectRoot: 'test-root', dirtyAtCapture: false,
      cameraMode: 'static', renderSettings: configureFormalOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, 'mp4'),
      mediaManifest: media.map(({ bytes, ...row }) => ({ ...row, sha256: createHash('sha256').update(bytes).digest('hex') })) };
    const frames = [...iterateFormalProjectFrameSchedule(p, 24)];
    return (await planDirectBatchSegments({ candidate, media } as unknown as FrozenExportInput, p.shots,
      frames, frames.length, 'gpu', 'encoder', fonts, undefined, cache))!.map(row => row.cacheKey);
  }
  const before = await direct(previous);
  expect(previous.size).toBe(before.length);
  const reads = vi.spyOn(previous, 'get');
  expect(await direct(previous)).toEqual(before);
  expect(reads.mock.results.filter(r => r.value)).toHaveLength(before.length);
  reads.mockClear();
  project.shots[0]!.dialogues[0]!.text = '换一句';
  const caption = await direct(previous);
  expect(caption).toEqual(await direct());
  expect(caption[0]).not.toBe(before[0]);
  expect(reads.mock.results.filter(r => r.value)).toHaveLength(before.length / 2);
  reads.mockClear();
  project.shots[0]!.camera!.keys[0]!.centerX += 30;
  const moved = await direct(previous);
  expect(moved).toEqual(await direct());
  expect(moved[0]).not.toBe(caption[0]);
  expect(reads.mock.results.filter(r => r.value)).toHaveLength(before.length / 2);
  expect(await direct(previous, 'new')).toEqual(await direct(undefined, 'new'));
});

it('keeps the same encoded shots when a saved review drawing is added', async () => {
  const project = sample();
  const original = (await plan(project)).map(row => row.cacheKey);
  const marked = ProjectSchema.parse({ ...project, shots: project.shots.map((shot, i) => i ? shot : {
    ...shot, reviewMarks: [{ id: randomUUID(), timeMs: 125, tool: 'ellipse',
      points: [{ x: 100, y: 160 }, { x: 210, y: 278 }], text: '落点往右一点' }],
  }) });
  expect((await plan(marked)).map(row => row.cacheKey)).toEqual(original);
});

it('shares pictures with a muted copy without ignoring speech timing, captions or output size', async () => {
  const project = sample();
  const shot = project.shots[0]!;
  const assetId = randomUUID();
  project.assets.push({ id: assetId, kind: 'audio', name: '问候', relativePath: 'voice.wav', mimeType: 'audio/wav',
    durationMs: 1200, sha256: 'e'.repeat(64) });
  const clip = { id: randomUUID(), name: '问候', assetId, role: 'dialogue' as const, startMs: 0, endMs: 1200, offsetMs: 0, volume: 1 };
  shot.audioClips = [clip];
  shot.dialogues[0]!.audioClipId = clip.id;
  const candidate = (audio: boolean, width = 1920) => ({
    project, projectId: project.id, projectRoot: 'test', dirtyAtCapture: false, cameraMode: 'static',
    renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width, audio }, 'mp4'),
    mediaManifest: [...project.assets.map(asset => ({ assetId: asset.id, kind: asset.kind, mimeType: asset.mimeType,
      sha256: 'c'.repeat(64) })), ...(audio ? [{ assetId, kind: 'audio', sha256: 'e'.repeat(64) }] : [])],
  } as FrozenExportInput['candidate']);
  async function keys(input: FrozenExportInput['candidate']) {
    const visual = visualManifest(input, project.shots, 'fonts');
    if (visual.reason) throw new Error(visual.reason);
    const frames = [...iterateFormalProjectFrameSchedule(project, input.renderSettings.fps)];
    const layout = await planShotSegments(input, visual, frames, frames.length, 'gpu', 'encoder', true);
    return [frameCheckpointIdentity(input, visual, 'gpu', 'rgba', true), ...layout!.map(c => c.cacheKey)];
  }
  const baseline = await keys(candidate(true));
  expect(await keys(candidate(false))).toEqual(baseline);
  const silence = { [assetId]: { sha256: 'e'.repeat(64), intervals: [[0, 1200] as [number, number]] } };
  expect((await keys({ ...candidate(false), dialogueSilence: silence }))[0]).not.toBe(baseline[0]);
  expect((await keys(candidate(false, 1280)))[0]).not.toBe(baseline[0]);
  shot.dialogues[0]!.text = '改字幕';
  expect((await keys(candidate(false)))[0]).not.toBe(baseline[0]);
});

it('separates cached pictures if the formal splice performance stops at zero clip gain', async () => {
  const project = sample();
  const [assetId, replacementId] = [randomUUID(), randomUUID()];
  project.assets.push(...[assetId, replacementId].map((id, index) => ({
    id, kind: 'audio' as const, name: '录音 ' + index, relativePath: index + '.wav',
    mimeType: 'audio/wav', durationMs: 1200, sha256: (index ? 'd' : 'c').repeat(64),
  })));
  project.characters[0]!.mouthOpenAssetId = IDS.assetChar2;
  const shot = project.shots[0]!;
  const dialogue = shot.dialogues[0]!;
  const clip = { id: randomUUID(), name: '问候', assetId, role: 'dialogue' as const,
    startMs: 0, endMs: 1200, offsetMs: 0, volume: 1 };
  shot.audioClips = [clip];
  dialogue.audioClipId = clip.id;
  delete dialogue.autoSpeechDisabled;
  const spliced = applyDialogueVoiceSplice(ProjectSchema.parse(project), {
    shotId: shot.id, dialogueId: dialogue.id, label: '补录',
    selected: { startMs: 300, endMs: 500 }, replacement: { assetId: replacementId, startMs: 100, endMs: 300 },
  }, 'fixed');
  const replacementClipId = spliced.shots[0]!.dialogues[0]!.voiceSplice!.replacementClipId;
  const adjustGain = (volume: number) => {
    const edited = structuredClone(spliced);
    edited.shots[0]!.audioClips.find(clip => clip.id === replacementClipId)!.volume = volume;
    return ProjectSchema.parse(edited);
  };
  const muted = adjustGain(0), quieter = adjustGain(0.2);
  const mouth = (doc: Project) => evaluateExportShotAtTime(doc, doc.shots[0]!, 310)
    .layers.find(layer => layer.id === IDS.layerChar)?.mouthOverrideAssetId;
  expect(mouth(spliced)).toBe(IDS.assetChar2);
  expect(mouth(quieter)).toBe(IDS.assetChar2);
  expect(mouth(muted)).not.toBe(IDS.assetChar2);
  const key = (project: Project) => {
    const candidate = { project, projectId: project.id, projectRoot: '/example', dirtyAtCapture: false, cameraMode: 'static',
      mediaManifest: project.assets.map(asset => ({ assetId: asset.id, kind: asset.kind, mimeType: asset.mimeType, sha256: 'a'.repeat(64) })),
      renderSettings: configureFormalOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, 'mp4'),
    } as FrozenExportInput['candidate'];
    const visual = visualManifest(candidate, project.shots, 'fonts');
    if (visual.reason) throw new Error(visual.reason);
    return frameCheckpointIdentity(candidate, visual, 'gpu', 'rgba', true);
  };
  expect(key(quieter)).toBe(key(spliced));
  expect(key(muted)).not.toBe(key(spliced));
});

it('renders approved shots first in the background, retaining authored clocks, layout and reuse keys', async () => {
  const base = sample();
  const final = base.shots[1]!;
  const project = editShotApproval(base, final.id, 'finalize');
  const previous = await plan(base);
  const current = await plan(project);
  expect(current.map(c => c.cacheKey)).toEqual(previous.map(c => c.cacheKey));
  expect(current.map(c => Boolean(c.priority))).toEqual([false, false, true, true]);
  const frames = () => iterateFormalProjectFrameSchedule(project, DEFAULT_EXPORT_OUTPUT_CONFIGURATION.fps);
  const original = [...frames()];
  const background = segmentSchedule(current, frames, true);
  const rendered = [...background.frames()];
  expect(background.layout.map(chunk => chunk.shotId)).toEqual([final.id, final.id, IDS.shot, IDS.shot]);
  expect(rendered[0]?.shotId).toBe(final.id);
  expect(rendered.sort((a, b) => a.frameIndex - b.frameIndex)).toEqual(original);
  const hints = { first: [IDS.shot], later: [final.id], focus: { shotId: final.id, timeMs: 2300 } };
  const manual = segmentSchedule(current, frames, true, hints);
  expect(manual.layout.map(chunk => chunk.shotId)).toEqual([IDS.shot, IDS.shot, final.id, final.id]);
  const focus = segmentSchedule(current, frames, true, { focus: hints.focus });
  expect(focus.layout[0]).toEqual(current[3]);
  expect([...focus.frames()][0]).toEqual(original[current[3]!.from]);
  expect([...focus.frames()].sort((a, b) => a.frameIndex - b.frameIndex)).toEqual(original);
  const returning = segmentSchedule(current, frames, true, {
    focus: { shotId: IDS.shot, timeMs: 0 }, nearby: [hints.focus, { shotId: IDS.shot, timeMs: 2300 }],
  }, 2);
  expect(returning.layout).toEqual([current[0], current[3], current[1], current[2]]);
  expect([...returning.frames()].sort((a, b) => a.frameIndex - b.frameIndex)).toEqual(original);
  const predicted = segmentSchedule(current, frames, true, { focus: { shotId: IDS.shot, timeMs: 0 } }, 2);
  expect(predicted.predictions?.map(chunk => chunk.from)).toEqual([current[2]!.from]);
  expect(predicted.layout.map(chunk => chunk.from)).toEqual([current[0]!.from, current[2]!.from, current[3]!.from, current[1]!.from]);
  expect(segmentSchedule(current, frames, true, { ...hints, focus: { shotId: IDS.shot, timeMs: 0 } }, 2).predictions).toEqual([]);
  expect(segmentSchedule(current, frames, false, hints).layout).toBe(current);
  const foreground = segmentSchedule(current, frames, false);
  expect(foreground.layout).toEqual(previous.map((chunk, i) => i < 2 ? chunk : { ...chunk, priority: true }));
  expect([...foreground.frames()]).toEqual(original);

  const root = await mkdtemp(path.join(tmpdir(), 'panda-approved-'));
  try {
    const match = await matchSegmentSlots(root, current, true, 1);
    expect(match.matches.map(item => item.slot)).toEqual([-1, -1, 0, -1]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('localizes captions and changed source images, ignoring invisible edits and display names', async () => {
  const source = sample();
  const original = await plan(source);
  const diff = async (project: Project, asset?: string) => (await plan(project, asset))
    .flatMap((item, i) => item.cacheKey === original[i]!.cacheKey ? [] : [i]);
  const edited = structuredClone(source);
  edited.name = '改名';
  edited.shots[0]!.name = '第一场';
  edited.shots[0]!.layers[0]!.name = '远景';
  edited.shots[1]!.layers[2]!.x += 35;
  expect(await diff(edited)).toEqual([]);
  edited.shots[0]!.dialogues[0]!.text = '晚上好';
  expect(await diff(edited)).toEqual([0]);
  expect(await diff(source, IDS.assetChar)).toEqual([0, 1]);
  expect(await diff(source, IDS.assetBg)).toEqual([0, 1, 2, 3]);
  const fontChange = await plan(source, undefined, 'new-fonts');
  expect(fontChange.flatMap((entry, i) => entry.cacheKey === original[i]!.cacheKey ? [] : [i])).toEqual([0]);
});

it('reuses actual drawings across episodes without treating source identifiers as proof of content', async () => {
  const first = sample();
  const original = (await plan(first)).map(item => item.cacheKey);
  const identities = new Map<string, string>();
  const second = ProjectSchema.parse(JSON.parse(JSON.stringify(first, (_, value) => {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/iu.test(value)) return value;
    if (!identities.has(value)) identities.set(value, randomUUID());
    return identities.get(value);
  })));
  expect(second.id).not.toBe(first.id);
  expect(second.shots[0]!.id).not.toBe(first.shots[0]!.id);
  const keys = async (asset?: string) => (await plan(second, asset, 'original', 'new-root')).map(item => item.cacheKey);
  expect(await keys()).toEqual(original);
  const other = second.shots[0]!.layers[0]!.source;
  if (other.kind !== 'asset') throw new Error('Expected image');
  expect(await keys(other.assetId)).not.toEqual(original);
  second.shots[0]!.dialogues[0]!.subtitleAnchorY = 0.25;
  expect((await keys()).map((key, i) => key === original[i])).toEqual([false, true, true, true]);
});

it('reserves later cache hits first when a new shot displaces an older one', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-reorder-'));
  try {
    const project = sample();
    const prop = project.shots[1]!.layers[1]!;
    prop.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: prop.id }, property: 'transform.offsetX',
      keys: [0, 2000].map(timeMs => ({ timeMs, value: timeMs / 30, interpolationToNext: 'step' })) }] };
    const original = await plan(project);
    const { matches } = await matchSegmentSlots(root, original, true);
    const file = path.join(root, 'source');
    await writeFile(file, 'abc');
    for (const { slot, key } of matches) {
      const folder = path.join(root, 'segments', String(slot));
      await mkdir(folder, { recursive: true });
      await new EncodedExportCheckpoint(folder, key).retain(file, new AbortController().signal);
    }
    // Reorders in the editor produce a new immutable project snapshot.
    const reordered = await plan({ ...project, shots: [...project.shots].reverse() });
    const found = await matchSegmentSlots(root, reordered, true);
    expect(found.matches.map(m => m.hit && m.slot)).toEqual([2, 3, 0, 1]);
    reordered[0]!.cacheKey = 'new content';
    const moved = await matchSegmentSlots(root, reordered, true);
    expect(moved.matches.map(m => m.hit && m.slot)).toEqual([false, 3, 0, 1]);
    expect(moved.matches[0]!.slot).not.toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reuses an earlier identical segment even if there is no disk allowance', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-repeat-'));
  try {
    const { matches } = await matchSegmentSlots(root, await plan(sample()), true, 0);
    expect(matches.map(item => item.hit)).toEqual([false, false, false, true]);
    expect(matches.every(item => item.slot === -1)).toBe(true);
    expect(matches[0]).toMatchObject({ miss: 'slot-budget' });
    expect(matches[3]).toMatchObject({ hit: true, repeatOf: 2 });
    expect(matches[3]).not.toHaveProperty('miss');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
