import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createRehearsalDraftStore } from '../../src/main/ipc/desktop-automation-rehearsal-drafts';
import { LayerMotionService } from '../../src/domain/services/LayerMotionService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ShotService } from '../../src/domain/services/ShotService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FlaEmbeddedVideoService } from '../../src/main/services/FlaEmbeddedVideoService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { flaVideoFrameAssetKey } from '../../src/shared/fla-video-clock';
import type { Project, VideoAsset } from '../../src/domain';
import type { RetainedRehearsalPreview } from '../../src/shared/desktop-automation-rehearsal-api';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

const gif = Buffer.from('R0lGODlhCAAIAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAAQAAACwAAAAACAAIAAAIDwABCBxIsKDBgwgTKkwYEAAh+QQBDAABACwAAAAACAAIAIEAgAAAAAAAAAAAAAAIDwABCBxIsKDBgwgTKkwYEAAh+QQBBAABACwAAAAACAAIAIEAAP8AAAAAAAAAAAAIDwABCBxIsKDBgwgTKkwYEAA7', 'base64');
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

it('reopens a retained variable-clock video after real same-name replacement, decodes its old sample and derives a private candidate', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'retained-video-'));
  const root = path.join(dir, 'story.pandastage');
  const projects = new ProjectService();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const ffmpeg = new FFmpegAdapter(process.platform === 'win32' ? {
    ffmpegPath: path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe'),
    ffprobePath: path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe'),
  } : {});
  let decoder = new FlaEmbeddedVideoService({ ffmpegAdapter: ffmpeg });
  let preview: Project | undefined, media: RetainedRehearsalPreview | undefined;
  const senderFrame = { routingId: 2 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, (project, _shotId, _range, _geometry, retained) => {
        preview = project; media = retained; return true;
      });
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
  let close = () => {};
  const connect = async () => {
    close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
      retainedVideoDecoder: decoder, getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const file = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    return desktopAutomationSocket(path.join(dir, file));
  };
  const browser = (channel: string, command: unknown) =>
    ipc.handle.mock.calls.filter(([name]) => name === channel).at(-1)![1]({ sender, senderFrame }, command);
  try {
    const initial = await projects.create(root, { name: '项目' });
    const shotOnly = new ShotService().create(initial.project, { name: '原镜', durationMs: 1000 });
    const shotId = shotOnly.shots[0]!.id;
    const video: VideoAsset & { sha256: string } = { id: randomUUID(), kind: 'video', name: '参考', relativePath: 'assets/reference.gif',
      mimeType: 'image/gif', width: 8, height: 8, sha256: hash(gif), durationMs: 170,
      videoTiming: { codec: 'gif', timeBase: { numerator: 1, denominator: 100 }, startTick: 0, endTick: 17, presentationTicks: [0, 1, 13], hasAudio: false } };
    const file = path.join(root, video.relativePath);
    await writeFile(file, gif);
    const project: Project = { ...shotOnly, assets: [video], shots: [{ ...shotOnly.shots[0]!, layers: [{
      id: randomUUID(), name: '视频', source: { kind: 'video', assetId: video.id }, x: 0, y: 0,
      scaleX: 1, scaleY: 1, rotationDeg: 0, depth: 0, opacity: 1, visible: true, locked: false, anchor: 'center', zIndex: 0, flipX: false,
    }] }] };
    await projects.save(root, project);
    const expected = await decoder.readSampleFrame({ projectRoot: root, asset: video, sampleIndex: 0 });
    expect(expected.ok).toBe(true);
    if (!expected.ok) throw new Error(expected.message);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    let run = await connect();
    const state = async () => (await run('query', { target: { kind: 'project' } })).data;
    const submit = async (action: { kind: string; [key: string]: unknown }) => {
      const { session, revision } = await state();
      return (await run('rehearsal', { session, action: { ...action, ...(['derive', 'preview'].includes(action.kind) ? {} : { expectedRevision: revision }) } })).data;
    };
    const begin = await submit({ kind: 'start', goal: '留存旧视频', shotIds: [shotId], variants: [{
      label: '原候选', operations: [{ name: 'shot.rename', shotId, title: '已采纳镜' }],
    }] });
    expect((await submit({ kind: 'list-drafts' })).total).toBe(0);
    const confirmed = await submit({ kind: 'confirm', setId: begin.setId, candidateId: begin.candidates[0].id });
    expect(confirmed).toMatchObject({ status: 'confirmed', pinnedVideoCount: 1, missingVideoIds: [] });
    // A cached video digest alone is insufficient to authorize a different range/clock.
    const store = createRehearsalDraftStore(dir, decoder);
    const originalDraft = await store.get(project.id, root, confirmed.retainedDraftId);
    const wrongTiming = { ...video, videoTiming: { ...video.videoTiming, presentationTicks: [0, 2, 13] } };
    const wrongDraft = { ...originalDraft, id: randomUUID(), videos: [wrongTiming] };
    expect(await store.retain(project.id, root, wrongDraft)).toBe('stored');
    expect(await store.inspect(project.id, root, wrongDraft.id)).toMatchObject({ missingVideoIds: [video.id] });
    await expect(store.readImage(project.id, root, wrongDraft.id, flaVideoFrameAssetKey(video.id, 0), video.sha256)).rejects.toThrow('unavailable');
    await store.discard(project.id, root, wrongDraft.id);
    const replacement = Buffer.from(gif); replacement[13] = 17;
    await writeFile(file, replacement);
    const newVideo = { ...video, sha256: hash(replacement), durationMs: 85,
      videoTiming: { ...video.videoTiming, timeBase: { numerator: 1, denominator: 200 } } };
    await projects.save(root, { ...editorProjectStore.getSnapshot()!.project, assets: [newVideo] });
    close(); await decoder.dispose(); decoder = new FlaEmbeddedVideoService({ ffmpegAdapter: ffmpeg });
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    run = await connect();
    const { session, revision } = await state();
    const resumed = await browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, { name: 'rehearsal', session,
      action: { kind: 'resume', draftId: confirmed.retainedDraftId, expectedRevision: revision } });
    expect(resumed).toMatchObject({ ok: true, data: { status: 'resumed', pinnedVideoCount: 1, missingVideoIds: [] } });
    const draft = resumed.data;
    expect(await browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, { name: 'rehearsal', session,
      action: { kind: 'preview', setId: draft.setId, candidateId: draft.candidate.id, shotId } })).toMatchObject({ ok: true });
    expect(preview?.assets[0]).toMatchObject({ sha256: video.sha256, videoTiming: video.videoTiming });
    expect(media?.videoIds.has(video.id)).toBe(true);
    expect(media?.historicalVideoUnavailable).toBe(false);
    const read = (sha256: string, sampleIndex = 0, draftId = confirmed.retainedDraftId) =>
      browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_IMAGE, { session, revision, draftId, assetId: flaVideoFrameAssetKey(video.id, sampleIndex), sha256 });
    const oldSample = await read(video.sha256);
    expect(oldSample).toMatchObject({ ok: true, mimeType: 'image/png' });
    expect(oldSample.bytes).toEqual(expected.bytes);
    const newSample = await decoder.readSampleFrame({ projectRoot: root, asset: newVideo, sampleIndex: 0 });
    expect(newSample.ok).toBe(true);
    if (!newSample.ok) throw new Error(newSample.message);
    expect(newSample.bytes).not.toEqual(expected.bytes);
    expect(await read(newVideo.sha256)).toMatchObject({ ok: false });
    expect(await read(video.sha256, 99)).toMatchObject({ ok: false });
    const paste = vi.spyOn(LayerMotionService.prototype, 'pastePoseSnapshot');
    let derived;
    try {
      derived = await submit({ kind: 'derive', setId: draft.setId, candidateId: draft.candidate.id,
        variant: { label: '历史派生', operations: [
          { name: 'layer.keyframe', shotId, layerId: project.shots[0]!.layers[0]!.id,
            edit: { kind: 'upsert', timeMs: 125, values: { 'transform.offsetX': 10 } } },
          { name: 'shot.rename', shotId, title: '继续旧演法' },
        ] } });
      expect(paste.mock.calls[0]?.[0].assets[0]).toMatchObject({ sha256: video.sha256, videoTiming: video.videoTiming });
    } finally { paste.mockRestore(); }
    const child = await submit({ kind: 'retain', setId: draft.setId, candidateId: derived.candidate.id });
    expect(child).toMatchObject({ status: 'retained', pinnedVideoCount: 1, missingVideoIds: [] });
    expect(await submit({ kind: 'confirm', setId: draft.setId, candidateId: derived.candidate.id })).toMatchObject({ status: 'conflict' });
    expect(await readFile(file)).toEqual(replacement);
    expect(editorProjectStore.getSnapshot()!.project.assets[0]?.sha256).toBe(newVideo.sha256);
    await submit({ kind: 'discard-draft', draftId: confirmed.retainedDraftId });
    expect(await read(video.sha256, 0, child.draftId)).toMatchObject({ ok: true, bytes: expected.bytes });
    const [draftScope] = await readdir(path.join(dir, 'rehearsal-drafts'));
    const frozenFile = path.join(dir, 'rehearsal-drafts', draftScope!, 'images', video.sha256);
    expect(await readFile(frozenFile)).toEqual(gif);
    await writeFile(frozenFile, replacement);
    expect(await read(video.sha256, 0, child.draftId)).toMatchObject({ ok: false });
    const missing = await submit({ kind: 'resume', draftId: child.draftId });
    expect(missing).toMatchObject({ status: 'resumed', missingVideoIds: [video.id], pinnedVideoCount: 0 });
    await submit({ kind: 'discard-draft', draftId: child.draftId });
    await expect(readFile(frozenFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await read(video.sha256, 0, child.draftId)).toMatchObject({ ok: false });
  } finally { close(); await decoder.dispose(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true }); }
}, 25_000);
