import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { buildFormalExportAudioMixPlan } from '../../src/domain/export-audio-mix-plan';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { selectExportAudioGroups } from '../../src/domain/selectors/editorialMix';
import { planEditorialTransitionChoice, commitEditorialTransitionChoice } from '../../src/domain/services/EditorialTransitionChoiceService';
import { resolveExportScope } from '../../src/shared/export-types';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { ProjectService } from '../../src/main/services/ProjectService';
import { buildProject, IDS } from '../unit/domain/testProject';
const run = promisify(execFile);

it.skipIf(process.env.PANDA_STAGE_REAL_MIX !== '1')('keeps the actual chosen crosscut sound across save, reverse, and restore', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-transition-sound-'));
  const ffmpegPath = process.env.PANDA_STAGE_FFMPEG_PATH ?? 'ffmpeg';
  try {
    const root = path.join(folder, 'choice.pandastage'), disk = new ProjectService();
    const native = await disk.create(root, { name: '声画' });
    const sourcePath = path.join(root, 'assets', 'sound.wav');
    await run(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.125:s=48000:d=1', sourcePath]);
    const adapter = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.env.PANDA_STAGE_FFPROBE_PATH ?? 'ffprobe' });
    const project = buildProject();
    const [left, right, last, sequenceId, assetId, cross, other] = Array.from({ length: 7 }, () => randomUUID()) as string[];
    const base = ProjectSchema.parse({ ...project, id: native.project.id,
      assets: [...project.assets, { id: assetId, kind: 'audio', name: '击掌', relativePath: 'assets/sound.wav', mimeType: 'audio/wav', durationMs: 1000 }],
      editorialSequences: [{ id: sequenceId, name: '正片', occurrences: [left, right, last].map(id => ({ id, shotId: IDS.shot,
        sourceInMs: 0, sourceOutMs: 1000 })), audioMix: { clips: [{ id: other, assetId, name: '独立声', bus: 'effects',
        startMs: 2200, endMs: 2300, gain: 1, offsetMs: 0 }] } }] });
    const plan = planEditorialTransitionChoice(base, { sequenceId: sequenceId!, outgoingId: left!, incomingId: right!,
      transition: { kind: 'dissolve', durationMs: 160 }, trigger: { kind: 'sound', note: '击掌跨镜' },
      clip: { id: cross!, assetId: assetId!, name: '跨镜声', bus: 'effects', startMs: 790, endMs: 1060, gain: 1, offsetMs: 0 } });
    const adopted = commitEditorialTransitionChoice(base, plan.choice, false).project;
    await disk.save(root, adopted);
    const saved = (await disk.open(root)).project;
    const receipt = saved.editorialSequences![0]!.transitionChoices![0]!;
    const reversed = commitEditorialTransitionChoice(saved, receipt.choice, true).project;
    const restored = commitEditorialTransitionChoice(reversed, receipt.choice, false).project;
    async function render(model: typeof saved, name: string) {
      const view = editorialView(model, sequenceId), scope = resolveExportScope(view, { kind: 'sequence', sequenceId: sequenceId! });
      const clips = selectExportAudioGroups(view, scope).flatMap(group => group.clips.map(clip => ({
        clipId: clip.id, assetId: clip.assetId, role: clip.role, sourcePath, startMs: clip.startMs + group.startMs - scope.startMs,
        endMs: clip.endMs + group.startMs - scope.startMs, offsetMs: clip.offsetMs, volume: clip.volume,
      })));
      const file = path.join(folder, name + '.wav');
      await adapter.renderObservationSoundtrack(buildFormalExportAudioMixPlan(scope.durationMs, clips), file, new AbortController().signal);
      return (await run(ffmpegPath, ['-v', 'error', '-i', file, '-ac', '1', '-ar', '48000', '-f', 's16le', '-'],
        { encoding: 'buffer', maxBuffer: 1_000_000 })).stdout;
    }
    const [a, r, b] = await Promise.all([render(saved, 'adopted'), render(reversed, 'reversed'), render(restored, 'restored')]);
    const at = (pcm: Buffer, ms: number) => pcm.readInt16LE(ms * 96);
    expect(a).toEqual(b);
    expect([at(a, 780), at(a, 800), at(a, 1000), at(a, 1070), at(a, 2250)]).toEqual([0, 4096, 4096, 0, 4096]);
    expect([at(r, 800), at(r, 1000), at(r, 2250)]).toEqual([0, 0, 4096]);
    expect(restored.shots).toEqual(base.shots);
  } finally { await rm(folder, { recursive: true, force: true }); }
}, 30_000);
