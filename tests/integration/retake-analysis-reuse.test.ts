import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { AssetPreviewAudioService } from '../../src/main/services/AssetPreviewAudioService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { executeAsyncQueuedDesktopAutomation } from '../../src/renderer/shell/desktopAutomationAsyncHandlers';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { assetsInvoke } from '../../src/shared/ipc/invoke/assets';
import { buildProject, IDS } from '../unit/domain/testProject';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';

function wave(durationMs: number, silentMs: number) {
  const wav = Buffer.alloc(44 + durationMs * 48 * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48_000, 24); wav.writeUInt32LE(96_000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = silentMs * 48; i < durationMs * 48; i++) wav.writeInt16LE(Math.round(12000 * Math.sin(i / 8)), 44 + i * 2);
  return wav;
}

it('shares three pinned analyses through plan, audition and adoption across an unrelated edit', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'retake-analysis-'));
  const root = path.join(parent, 'sample.pandastage');
  try {
    await mkdir(path.join(root, 'assets'), { recursive: true });
    const audio = await Promise.all([0, 40, 80, 120].map(async silent => {
      const bytes = wave(1000, silent);
      const relativePath = 'assets/' + silent + '.wav';
      await writeFile(path.join(root, relativePath), bytes);
      return { id: randomUUID(), kind: 'audio' as const, durationMs: 1000, mimeType: 'audio/wav' as const,
        name: '台词' + silent, relativePath, sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    const base = buildProject();
    base.characters[0]!.mouthOpenAssetId = IDS.assetChar2;
    let project = ProjectSchema.parse({ ...base, assets: [...base.assets, ...audio],
      shots: Array.from({ length: 50 }, (_, i) => ({ ...base.shots[0]!, id: randomUUID(), name: '镜' + (i + 1) })) });
    const dialogue = new DialogueService();
    for (const shot of project.shots.slice(18, 21)) {
      project = dialogue.createManyTimedWithAudio(project, { shotId: shot.id, lines: [{
        characterId: IDS.character, text: '旧句', audioAssetId: audio[0]!.id, startMs: 200, endMs: 1200,
      }] }).project;
    }
    for (const shot of project.shots.slice(18, 21)) shot.dialogues[0]!.speechSteps = { kind: 'temporary' };
    const lines = project.shots.slice(18, 21).map((shot, i) => ({
      shotId: shot.id, dialogueId: shot.dialogues[0]!.id, expectedText: '旧句', text: '换录' + i,
      expectedAssetId: audio[0]!.id, assetId: audio[i + 1]!.id,
    }));
    store.open(root, project);
    const session = { sessionId: randomUUID(), instanceId: store.getProjectInstanceId(), projectId: project.id };
    const start = store.getSnapshot()!.revision;
    const adapter = new FFmpegAdapter();
    const service = new AssetPreviewAudioService({ borrowValidatedProject: () => store.getSnapshot()!.project, audioTiming: adapter, enableValidatedHashIndex: true });
    const sources: string[] = [];
    const analyze = adapter.prepareDialogueAudioBatch.bind(adapter);
    vi.spyOn(adapter, 'prepareDialogueAudioBatch').mockImplementation(async (...args) => {
      const result = await analyze(...args);
      for (const entry of result.results.values()) sources.push(entry.source);
      return result;
    });
    const analyzeMouthPoses = vi.fn();
    const readAudio = vi.fn((req: unknown) => service.read(req));
    vi.stubGlobal('window', { pandaStage: { assets: {
      prepareRetakeAudio: async (req: unknown) => assetsInvoke.prepareRetakeAudio.response.parse(
        await service.prepareRetakeAudio(assetsInvoke.prepareRetakeAudio.request.parse(req))), readAudio, analyzeMouthPoses,
    } } });
    const call = (mode: 'plan' | 'apply', extra: object = {}) => executeAsyncQueuedDesktopAutomation({
      request: DesktopAutomationRendererRequestSchema.parse({ requestId: randomUUID(), sessionId: session.sessionId,
        appVersion: 'test', deadlineMs: Date.now() + 10000,
        command: { name: 'episode.retake', lines, session, expectedRevision: start, mode, ...extra } }),
      bridge: window.pandaStage.desktopAutomation!, canCommit: () => true, canCommitLifecycle: () => true,
      getState: () => ({ previewDraft: () => true }),
    });
    expect(await call('plan')).toMatchObject({ ok: true, data: { status: 'planned' } });
    expect(await call('plan', { auditionDialogueId: lines[0]!.dialogueId })).toMatchObject({ ok: true, data: { audition: {} } });
    store.editProject(p => ({ ...p, shots: p.shots.map((s, i) => i === 0 ? { ...s, name: '另改' } : s) }), '无关改动');
    const before = store.getSnapshot()!.project;
    expect(await call('apply')).toMatchObject({ ok: true, data: { status: 'applied', durationDeltaMs: 0 } });
    expect(sources.filter(s => s !== 'cache')).toHaveLength(3);
    expect(adapter.prepareDialogueAudioBatch).toHaveBeenCalledTimes(3);
    expect(readAudio).not.toHaveBeenCalled();
    expect(analyzeMouthPoses).not.toHaveBeenCalled();
    const adopted = store.getSnapshot()!.project;
    adopted.shots.slice(18, 21).forEach((s, i) => expect(s.dialogues[0]!.speechSteps).toMatchObject({
      kind: 'recording', sha256: audio[i + 1]!.sha256,
    }));
    expect(adopted.shots.filter((_, i) => i < 18 || i > 20)).toEqual(before.shots.filter((_, i) => i < 18 || i > 20));
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(before);
    expect(store.redo()).toBe(true);
    expect((await saveAndReopenProject(adopted)).shots).toEqual(adopted.shots);
    expect(store.undo()).toBe(true);
    const revision = store.getSnapshot()!.revision;
    expect(await call('plan', { expectedRevision: revision })).toMatchObject({ ok: true, data: { status: 'planned' } });
    store.editProject(p => ({ ...p, shots: p.shots.map((shot, i) => i === 18
      ? { ...shot, audioClips: shot.audioClips.map(c => ({ ...c, playbackRate: 1.04 })) } : shot) }), '手改变速');
    expect(await call('apply', { expectedRevision: revision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(store.undo()).toBe(true);
    const selectedRevision = store.getSnapshot()!.revision;
    expect(await call('plan', { expectedRevision: selectedRevision, selectedDialogueIds: [lines[0]!.dialogueId] }))
      .toMatchObject({ ok: true });
    store.editProject(p => ({ ...p, name: '另改标题' }), '另改标题');
    expect(await call('apply', { expectedRevision: selectedRevision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    vi.mocked(adapter.prepareDialogueAudioBatch).mockImplementationOnce(async (...args) => {
      const batch = await analyze(...args);
      await writeFile(path.join(root, audio[1]!.relativePath), wave(1000, 400));
      return batch;
    });
    const stale = await call('apply', { expectedRevision: store.getSnapshot()!.revision });
    expect(stale.ok).toBe(false);
    expect(store.getSnapshot()!.project.shots[18]!.dialogues[0]!.text).toBe('旧句');
    expect(await call('plan', { expectedRevision: store.getSnapshot()!.revision })).toMatchObject({
      ok: true, data: { status: 'conflicts', conflicts: [{ dialogueId: lines[0]!.dialogueId }] },
    });
    for (const abortedReason of ['tool-missing', 'disk-error'] as const) {
      vi.mocked(adapter.prepareDialogueAudioBatch).mockResolvedValueOnce({
        results: new Map(), failed: new Map(), ffmpegSpawns: 0, tempBytesWritten: 0, abortedReason,
      });
      expect(await service.prepareRetakeAudio({ projectRoot: root,
        recordings: [{ assetId: audio[2]!.id, sha256: audio[2]!.sha256 }] })).toBeNull();
    }
    expect(sources.slice(-2)).toEqual(['cache', 'cache']);
  } finally {
    store.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(parent, { recursive: true, force: true });
  }
});
