import { cp, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { createRequire } from 'node:module';
import { Readable, Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import type { Project } from '../../src/domain/models/project';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import type { RetainedRehearsalPreview } from '../../src/shared/desktop-automation-rehearsal-api';
import { ShotService } from '../../src/domain/services/ShotService';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';

it('explicitly keeps a native Project draft across a server restart without exposing or editing the Project', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'rehearsal-draft-wire-'));
  const root = path.join(dir, 'story.pandastage');
  const copy = path.join(dir, 'copy.pandastage');
  const projects = new ProjectService();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  let preview: Project | undefined;
  let mediaSource: RetainedRehearsalPreview | undefined;
  const senderFrame = { routingId: 2 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, (project, _shotId, _range, _geometry, retained) => {
        preview = project;
        mediaSource = retained;
        return true;
      });
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false,
        navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
  let close: () => void = () => undefined;
  const connect = async () => {
    close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const file = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    return desktopAutomationSocket(path.join(dir, file));
  };
  try {
    const initial = await projects.create(root, { name: '原始工程' });
    const shotOnly = new ShotService().create(initial.project, { name: '原镜头', durationMs: 3000 });
    const oldPng = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
    const newPng = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(180) });
    const assetId = randomUUID();
    const asset = { kind: 'image' as const, id: assetId, name: '同名背景', relativePath: 'assets/background.png',
      mimeType: 'image/png' as const, width: 2, height: 2, usage: 'background' as const, keywords: [], sha256: createHash('sha256').update(oldPng).digest('hex') };
    const backgroundId = randomUUID();
    const wav = (sample: number) => {
      const bytes = Buffer.alloc(1644);
      bytes.write('RIFF'); bytes.writeUInt32LE(1636, 4); bytes.write('WAVEfmt ', 8);
      bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
      bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28);
      bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36);
      bytes.writeUInt32LE(1600, 40); bytes.writeInt16LE(sample, 44);
      return bytes;
    };
    const oldWav = wav(500);
    const newWav = wav(-1000);
    const audio = { id: randomUUID(), kind: 'audio' as const, name: '同期对白', relativePath: 'assets/dialogue.wav',
      mimeType: 'audio/wav', durationMs: 100, sha256: createHash('sha256').update(oldWav).digest('hex') };
    const separateWav = wav(800);
    const separateAudio = { ...audio, id: randomUUID(), name: '尚未放入的音效', relativePath: 'assets/unused.wav',
      sha256: createHash('sha256').update(separateWav).digest('hex') };
    const project: Project = { ...shotOnly, assets: [asset, audio, separateAudio], shots: [{ ...shotOnly.shots[0]!,
      audioClips: [{ id: randomUUID(), name: '同期音效', assetId: audio.id, role: 'sfx', startMs: 0, endMs: 100,
        offsetMs: 0, volume: 1 }],
      backgroundLayerId: backgroundId, layers: [{ id: backgroundId, name: '背景', source: { kind: 'asset', assetId },
        x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, depth: 0, opacity: 1, visible: true, locked: false, anchor: 'center', zIndex: 0, flipX: false }],
    }] };
    const assetFile = path.join(root, asset.relativePath);
    await mkdir(path.dirname(assetFile), { recursive: true });
    await writeFile(assetFile, oldPng);
    const audioFile = path.join(root, audio.relativePath);
    await writeFile(audioFile, oldWav);
    await writeFile(path.join(root, separateAudio.relativePath), separateWav);
    const shotId = project.shots[0]!.id;
    await projects.save(root, project);
    const documentFile = path.join(root, 'project.json');
    const saved = await readFile(documentFile);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    let run = await connect();
    const readState = async () => (await run('query', { target: { kind: 'project' } })).data;
    const submit = async (action: object) => {
      const { session, revision } = await readState();
      return (await run('rehearsal', { session, action: { ...action, ...('kind' in action && (action.kind === 'derive' || action.kind === 'combine') ? {} : { expectedRevision: revision }) } })).data;
    };
    const submitTimed = async (action: object) => {
      const { session, revision } = await readState();
      const file = path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!);
      const { runDesktopAutomationCli } = createRequire(import.meta.url)('../../scripts/panda-live.cjs') as {
        runDesktopAutomationCli(args: string[], output: Writable, input: Readable): Promise<number>;
      };
      let lines = '';
      const output = new Writable({ write(chunk, _encoding, done) { lines += String(chunk); done(); } });
      const input = Readable.from([JSON.stringify({ id: 'timed', timings: true,
        command: { name: 'rehearsal', session, action: { ...action, expectedRevision: revision } },
      }) + '\n']);
      expect(await runDesktopAutomationCli(['--session-file', file, 'stream'], output, input)).toBe(0);
      return JSON.parse(lines);
    };
    const started = await submitTimed({ kind: 'start', goal: '保留一个草稿', shotIds: [shotId], variants: [
      { label: '备选标题', operations: [{ name: 'shot.rename', shotId, title: '候选镜头' },
        { name: 'camera.edit', shotId, edit: { kind: 'mode', mode: 'manual' } }] },
      { label: '不兼容备选', operations: [{ name: 'shot.rename', shotId, title: '另一标题' }] },
    ] });
    expect(started).toMatchObject({ result: { ok: true }, timing: {
      rehearsalPhasesMs: { candidateRendererRoundTrip: expect.any(Number) },
    } });
    const begin = started.result.data;
    const browser = (channel: string, command: unknown) => {
      const matches = ipc.handle.mock.calls.filter(([name]) => name === channel);
      return matches.at(-1)![1]({ sender, senderFrame }, command);
    };
    const byWorkbench = async (action: { kind: string; [key: string]: unknown }) => {
      const { session, revision } = await readState();
      return browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, { name: 'rehearsal', session, action: action.kind === 'preview' ? action : { ...action, expectedRevision: revision } });
    };
    expect(await byWorkbench({ kind: 'list-drafts' })).toMatchObject({ ok: true, data: { summaries: [] } });
    const draftId = randomUUID();
    const retain = { kind: 'retain', setId: begin.setId, candidateId: begin.candidates[0].id, draftId };
    const { session, revision } = await readState();
    const descriptor = JSON.parse(await readFile(path.join(dir, (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!), 'utf8'));
    // Lose the first reply deliberately: drain bytes without decoding/revealing the receipt.
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: descriptor.port });
      socket.setTimeout(3000, () => socket.destroy(new Error('Draft wire request timed out')));
      socket.once('error', reject);
      socket.once('connect', () => socket.write(JSON.stringify({ protocol: descriptor.protocol, credential: descriptor.credential,
        command: { name: 'rehearsal', session, action: { ...retain, expectedRevision: revision } } }) + '\n'));
      socket.once('end', resolve);
      socket.resume();
    });
    const draftsDirectory = path.join(dir, 'rehearsal-drafts');
    const [draftScope] = await readdir(draftsDirectory);
    const storedFile = path.join(draftsDirectory, draftScope!, draftId + '.json');
    const stored = JSON.parse(await readFile(storedFile, 'utf8'));
    expect(stored.changes).toEqual(expect.arrayContaining([expect.objectContaining({ before: '原镜头', after: '候选镜头' })]));
    const storedCamera = stored.changes.find((change: { path: Array<{ field?: string }> }) => change.path.some(part => part.field === 'camera'));
    expect(storedCamera).toMatchObject({ after: { mode: 'manual' } });
    expect(storedCamera).not.toHaveProperty('before');
    expect(stored).not.toHaveProperty('project');
    expect(stored).not.toHaveProperty('assets');

    const retained = await submit(retain);
    expect(retained).toMatchObject({ status: 'retained', draftId, revision: begin.revision, reused: true });
    expect(retained).not.toHaveProperty('retainedDraft');
    await expect(submit({ ...retain, candidateId: begin.candidates[1].id })).rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    expect((await readdir(path.dirname(storedFile))).sort()).toEqual([draftId + '.json', 'images'].sort());
    expect(JSON.parse(await readFile(storedFile, 'utf8'))).toEqual(stored);
    const oldClient = await submit({ kind: 'retain', setId: begin.setId, candidateId: begin.candidates[1].id });
    expect(oldClient).toMatchObject({ status: 'retained', draftId: expect.any(String), reused: false });
    await submit({ kind: 'discard-draft', draftId: oldClient.draftId });
    expect(await readFile(documentFile)).toEqual(saved);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    // Same Project UUID copied elsewhere may not borrow the draft. Restart the server
    // so the success path also proves that neither renderer session nor memory is sufficient.
    close();
    await cp(root, copy, { recursive: true });
    editorProjectStore.open(copy, (await projects.openReadOnly(copy)).project);
    run = await connect();
    await expect(submit({ kind: 'resume', draftId: retained.draftId })).rejects.toMatchObject({ stdout: expect.stringContaining('NOT_FOUND') });

    const later = { ...project, name: '保留后来人工编辑' };
    await projects.save(root, later);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const resumed = await submit({ kind: 'resume', draftId: retained.draftId });
    expect(resumed).toMatchObject({ status: 'resumed', candidate: { version: 2, parentIds: [begin.candidates[0].id] } });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.name).toBe('原镜头');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    editorProjectStore.editProject(current => ({ ...current, shots: current.shots.map(shot => ({ ...shot, name: '不同的人工精修' })) }), '人工编辑');
    const historical = await submit({ kind: 'resume', draftId: retained.draftId });
    expect(historical).toMatchObject({ status: 'resumed', rebaseConflicts: expect.any(Array) });
    expect(historical.rebaseConflicts).not.toHaveLength(0);
    const historyState = await readState();
    expect(await browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, { name: 'rehearsal', session: historyState.session,
      action: { kind: 'preview', setId: historical.setId, candidateId: historical.candidate.id, shotId },
    })).toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(preview?.shots[0]?.name).toBe('候选镜头');
    // A retained take can still contribute its camera after the director edits the title.
    const handEdit = editorProjectStore.getSnapshot()!;
    const pickBoth = { kind: 'combine', setId: historical.setId, label: '镜名和运镜',
      picks: [{ candidateId: historical.candidate.id, paths: historical.candidate.paths }] };
    expect(await byWorkbench(pickBoth)).toMatchObject({ ok: true, data: { historicalOnly: true, appliedCount: 2 } });
    const cameraOnly = await byWorkbench({ ...pickBoth, conflictPolicy: 'skip-conflicts' });
    expect(cameraOnly).toMatchObject({ ok: true, data: { appliedCount: 1, historicalOnly: false,
      skippedConflicts: [[{ field: 'shots' }, { id: shotId }, { field: 'name' }]], candidate: { changed: 1 } } });
    expect(editorProjectStore.getSnapshot()).toBe(handEdit);
    expect(await byWorkbench({ kind: 'confirm', setId: historical.setId, candidateId: cameraOnly.data.candidate.id }))
      .toMatchObject({ ok: true, data: { status: 'confirmed', changed: true } });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]).toMatchObject({ name: '不同的人工精修', camera: { mode: 'manual' } });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(handEdit.project);
    expect(editorProjectStore.getSnapshot()!.dirty).toBe(true);
    const different = await submit({ kind: 'derive', setId: historical.setId, candidateId: historical.candidate.id,
      variant: { label: '从旧版继续', operations: [{ name: 'shot.rename', shotId, title: '旧版的派生候选' }] } });
    expect(await submit({ kind: 'confirm', setId: different.setId, candidateId: different.candidate.id }))
      .toMatchObject({ status: 'conflict' });
    const fork = await submit({ kind: 'retain', setId: different.setId, candidateId: different.candidate.id });
    expect(fork).toMatchObject({ status: 'retained', fullScopedBaseline: true });
    close();
    run = await connect();
    const resumedFork = await submit({ kind: 'resume', draftId: fork.draftId });
    expect(resumedFork).toMatchObject({ status: 'resumed', rebaseConflicts: expect.any(Array) });
    const forkState = await readState();
    expect(await browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, { name: 'rehearsal', session: forkState.session,
      action: { kind: 'preview', setId: resumedFork.setId, candidateId: resumedFork.candidate.id, shotId },
    })).toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(preview?.shots[0]?.name).toBe('旧版的派生候选');
    expect(await submit({ kind: 'confirm', setId: resumedFork.setId, candidateId: resumedFork.candidate.id }))
      .toMatchObject({ status: 'conflict' });
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.name).toBe('不同的人工精修');
    expect(editorProjectStore.undo()).toBe(true);
    const resumedAgain = await submit({ kind: 'resume', draftId: retained.draftId });
    const timedConfirm = await submitTimed({ kind: 'confirm', setId: resumedAgain.setId, candidateId: resumedAgain.candidate.id });
    expect(timedConfirm.result.ok).toBe(true);
    const phaseNames = ['prepareRendererRoundTrip', 'liveArtworkCheck', 'retainAndVerify', 'commitRendererRoundTrip'];
    const phases = timedConfirm.timing.rehearsalPhasesMs;
    expect(Object.keys(phases)).toEqual(phaseNames);
    for (const phase of phaseNames) expect(phases[phase]).toBeGreaterThanOrEqual(0);
    expect(phaseNames.reduce((sum, phase) => sum + phases[phase], 0)).toBeLessThanOrEqual(timedConfirm.timing.mainMs);
    const confirmed = timedConfirm.result.data;
    expect(confirmed).toMatchObject({ status: 'confirmed', changed: true, retainedDraftId: expect.any(String),
      directorReviewStatus: 'recorded', directorReviewId: expect.any(String) });
    expect(editorProjectStore.getSnapshot()!.project).toMatchObject({ name: later.name, shots: [{ name: '候选镜头', camera: { mode: 'manual' } }] });
    const changedImage = { ...asset, sha256: createHash('sha256').update(newPng).digest('hex') };
    await writeFile(assetFile, newPng);
    const changedAudio = { ...audio, sha256: createHash('sha256').update(newWav).digest('hex') };
    await writeFile(audioFile, newWav);
    await projects.save(root, { ...editorProjectStore.getSnapshot()!.project, assets: [changedImage, changedAudio, separateAudio] });
    close();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    run = await connect();
    const { data: reopened } = await byWorkbench({ kind: 'resume', draftId: confirmed.retainedDraftId });
    expect(reopened).toMatchObject({ status: 'resumed', candidate: { label: '备选标题' }, missingImageIds: [] });
    expect(await byWorkbench({ kind: 'list-drafts' })).toMatchObject({ ok: true, data: { summaries: expect.arrayContaining([
      expect.objectContaining({ id: confirmed.retainedDraftId, label: '备选标题', retainedForConfirmation: true }),
    ]) } });
    const reopenedState = await readState();
    expect(await browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, { name: 'rehearsal',
      session: reopenedState.session, action: { kind: 'preview', setId: reopened.setId, candidateId: reopened.candidate.id, shotId },
    })).toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(preview?.assets.find(row => row.id === asset.id)?.sha256).toBe(asset.sha256);
    expect(preview?.assets.find(row => row.id === audio.id)?.sha256).toBe(audio.sha256);
    const readRetainedAudio = (sha256: string) => browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_AUDIO, {
      session: reopenedState.session, revision: reopenedState.revision, draftId: confirmed.retainedDraftId,
      assetId: audio.id, sha256,
    });
    const historicalAudio = await readRetainedAudio(audio.sha256);
    expect(historicalAudio).toMatchObject({ ok: true, mimeType: 'audio/wav' });
    expect(Buffer.from(historicalAudio.bytes)).toEqual(oldWav);
    expect(await readRetainedAudio(changedAudio.sha256)).toMatchObject({ ok: false });
    expect(await readFile(audioFile)).toEqual(newWav);
    const oldImage = await browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_IMAGE, {
      session: reopenedState.session, revision: reopenedState.revision, draftId: confirmed.retainedDraftId,
      assetId, sha256: asset.sha256,
    });
    expect(oldImage.ok).toBe(true);
    expect(Buffer.from(oldImage.bytes)).toEqual(Buffer.from(oldPng));
    expect(await readFile(assetFile)).toEqual(Buffer.from(newPng));
    const [fromTitle, fromCamera] = await Promise.all([
      submit({ kind: 'derive', setId: reopened.setId, candidateId: reopened.candidate.id,
        variant: { label: '排练标题', operations: [{ name: 'shot.rename', shotId, title: '合版标题' }] } }),
      submit({ kind: 'derive', setId: reopened.setId, candidateId: reopened.candidate.id,
        variant: { label: '排练运镜', operations: [{ name: 'camera.edit', shotId, edit: { kind: 'mode', mode: 'speaker-focus' } }] } }),
    ]);
    const combined = await submit({ kind: 'combine', setId: reopened.setId, label: '合版',
      picks: [
        { candidateId: fromTitle.candidate.id, paths: [fromTitle.candidate.paths.find((row: Array<{ field?: string }>) => row.at(-1)?.field === 'name')] },
        { candidateId: fromCamera.candidate.id, paths: [fromCamera.candidate.paths.find((row: Array<{ field?: string }>) => row.some(part => part.field === 'camera'))] },
      ],
    });
    expect(combined).toMatchObject({ appliedCount: 2, candidate: { changed: 2 } });
    const beforeCombineConfirm = editorProjectStore.getSnapshot();
    const savedBeforeCombineConfirm = await readFile(documentFile);
    expect(await byWorkbench({ kind: 'preview', setId: combined.setId, candidateId: combined.candidate.id, shotId }))
      .toMatchObject({ ok: true, data: { status: 'previewed', pinnedAudioCount: 1 } });
    expect(mediaSource?.draftId).toBe(confirmed.retainedDraftId);
    expect(preview?.assets.find(row => row.id === assetId)?.sha256).toBe(asset.sha256);
    expect(preview?.assets.find(row => row.id === audio.id)?.sha256).toBe(audio.sha256);
    expect(await submit({ kind: 'confirm', setId: combined.setId, candidateId: combined.candidate.id,
      acceptPartialMedia: true })).toMatchObject({ status: 'conflict', mediaChangedIds: expect.arrayContaining([assetId, audio.id]) });
    expect(editorProjectStore.getSnapshot()).toBe(beforeCombineConfirm);
    expect(await readFile(documentFile)).toEqual(savedBeforeCombineConfirm);

    const addedSound = await submit({ kind: 'derive', setId: reopened.setId, candidateId: reopened.candidate.id,
      variant: { label: '新加入的音效', operations: [{ name: 'audio.place', shotId, assetId: separateAudio.id,
        role: 'sfx', startMs: 100, endMs: 200 }] } });
    const mixed = await submit({ kind: 'combine', setId: reopened.setId, label: '新旧音效合版',
      picks: [
        { candidateId: fromTitle.candidate.id, paths: [fromTitle.candidate.paths.find((row: Array<{ field?: string }>) => row.at(-1)?.field === 'name')] },
        { candidateId: addedSound.candidate.id, scope: { collections: ['audioClips'] } },
      ],
    });
    expect(await byWorkbench({ kind: 'preview', setId: mixed.setId, candidateId: mixed.candidate.id, shotId }))
      .toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(mediaSource).toMatchObject({
      draftId: confirmed.retainedDraftId, historicalAudioIds: new Set([audio.id]),
      liveAudioIds: new Set([separateAudio.id]), historicalAudioUnavailable: false,
    });
    expect(preview?.assets.find(row => row.id === audio.id)?.sha256).toBe(audio.sha256);
    expect(preview?.assets.find(row => row.id === separateAudio.id)?.sha256).toBe(separateAudio.sha256);

    const withoutAudio = await submit({ kind: 'derive', setId: reopened.setId, candidateId: reopened.candidate.id,
      variant: { label: '不使用旧对白', operations: [{ name: 'audio.edit', shotId, clipId: project.shots[0]!.audioClips[0]!.id,
        edit: { kind: 'remove' } }] } });
    const reduced = await submit({ kind: 'combine', setId: reopened.setId, label: '无旧对白合版',
      picks: [
        { candidateId: fromTitle.candidate.id, paths: [fromTitle.candidate.paths.find((row: Array<{ field?: string }>) => row.at(-1)?.field === 'name')] },
        { candidateId: withoutAudio.candidate.id, scope: { collections: ['audioClips'] } },
      ],
    });
    expect(await byWorkbench({ kind: 'preview', setId: reduced.setId, candidateId: reduced.candidate.id, shotId }))
      .toMatchObject({ ok: true, data: { status: 'previewed', pinnedAudioCount: 0 } });
    expect(await submit({ kind: 'confirm', setId: reduced.setId, candidateId: reduced.candidate.id }))
      .toMatchObject({ status: 'conflict', mediaChangedIds: [assetId] });
    expect(editorProjectStore.getSnapshot()).toBe(beforeCombineConfirm);

    // The same-name replacement can also change the direct layer reference,
    // even if the prior image still exists in the library.
    const replacementId = randomUUID();
    const beforeReplacement = editorProjectStore.getSnapshot()!.project;
    const replacement = { ...changedImage, id: replacementId };
    const replacementProject = { ...beforeReplacement, assets: [changedImage, replacement, changedAudio, separateAudio],
      shots: beforeReplacement.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => ({
        ...layer, source: { kind: 'asset' as const, assetId: replacementId },
      })) })) };
    await projects.save(root, replacementProject);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const afterReplacement = await readState();
    const recovered = await submit({ kind: 'resume', draftId: confirmed.retainedDraftId });
    expect(await browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, { name: 'rehearsal',
      session: afterReplacement.session, action: { kind: 'preview', setId: recovered.setId, candidateId: recovered.candidate.id, shotId },
    })).toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(preview?.shots[0]?.layers[0]?.source).toEqual({ kind: 'asset', assetId });
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.layers[0]?.source).toEqual({ kind: 'asset', assetId: replacementId });
    const derived = await submit({ kind: 'derive', setId: recovered.setId, candidateId: recovered.candidate.id,
      variant: { label: '继续改这一项', operations: [{ name: 'shot.rename', shotId, title: '新版本' }] } });
    expect(derived.candidate).toMatchObject({ changed: 1, label: '继续改这一项' });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.name).toBe('候选镜头');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    // A corrupt cached version is not relabeled as a preserved image and no
    // current version is substituted when an old preview asks for those bytes.
    const redBlob = path.join(draftsDirectory, draftScope!, 'images', asset.sha256);
    await writeFile(redBlob, 'not the archived PNG');
    const damaged = await submit({ kind: 'resume', draftId: confirmed.retainedDraftId });
    expect(damaged).toMatchObject({ status: 'resumed', missingImageIds: [assetId] });
    expect(await browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_IMAGE, {
      session: afterReplacement.session, revision: afterReplacement.revision, draftId: confirmed.retainedDraftId,
      assetId, sha256: asset.sha256,
    })).toMatchObject({ ok: false, error: { code: 'ASSET_CANVAS_IMAGE_SOURCE_MISSING' } });
    // A new candidate requires an explicit decision when its actual source
    // cannot be preserved; the warning must precede the formal edit.
    await unlink(assetFile);
    const incomplete = await submit({ kind: 'start', goal: '缺件', shotIds: [shotId], variants: [
      { label: '缺件候选', operations: [{ name: 'shot.rename', shotId, title: '缺件后采纳' }] },
    ] });
    const accept = { kind: 'confirm', setId: incomplete.setId, candidateId: incomplete.candidates[0].id };
    expect(await submit(accept)).toMatchObject({ status: 'retention-incomplete', missingImageIds: [replacementId] });
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.name).toBe('候选镜头');
    expect(await submit({ ...accept, acceptPartialMedia: true })).toMatchObject({ status: 'confirmed', changed: true,
      missingImageIds: [replacementId] });
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.name).toBe('缺件后采纳');

    expect(await byWorkbench({ kind: 'discard-draft', draftId: retained.draftId,
      expectedSource: { candidateId: begin.candidates[0].id, candidateVersion: 2 } }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const remaining = await submit({ kind: 'list-drafts' });
    expect(remaining.summaries).toContainEqual(expect.objectContaining({ id: retained.draftId, source: stored.source }));
    expect(await byWorkbench({ kind: 'discard-draft', draftId: retained.draftId, expectedSource: stored.source }))
      .toMatchObject({ ok: true, data: { status: 'discarded' } });
    await expect(submit({ kind: 'resume', draftId: retained.draftId })).rejects.toMatchObject({ stdout: expect.stringContaining('NOT_FOUND') });

    // A delta-only draft must restore the original binding, even though the
    // full Shot baseline exceeds the retention budget and A is still in the library.
    const largePng = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(123) });
    const largeAsset = { ...asset, sha256: createHash('sha256').update(largePng).digest('hex') };
    const large = {
      ...project, assets: [largeAsset], shots: [{ ...project.shots[0]!, audioClips: [],
        timelineMarkers: Array.from({ length: 250 }, (_, i) => ({
          id: randomUUID(), timeMs: i * 4, name: '制作节拍'.repeat(30),
        })),
      }],
    };
    await writeFile(assetFile, largePng);
    await projects.save(root, large);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const largeStart = await submit({ kind: 'start', goal: '大镜头保留旧背景', shotIds: [shotId], variants: [
      { label: '大镜头候选', operations: [{ name: 'shot.rename', shotId, title: '留存时的标题' },
        { name: 'camera.edit', shotId, edit: { kind: 'mode', mode: 'manual' } }] },
    ] });
    const delta = await submit({ kind: 'retain', setId: largeStart.setId, candidateId: largeStart.candidates[0].id });
    expect(delta).toMatchObject({ status: 'retained', fullScopedBaseline: false, missingImageIds: [] });
    const liveReplacement = { ...replacement, relativePath: 'assets/replacement.png' };
    await writeFile(path.join(root, liveReplacement.relativePath), newPng);
    // A live edit between preview and first retention cannot silently change
    // the candidate. Exercise both storage modes through a real reopen.
    const firstRetentions = [];
    for (const markers of [[], large.shots[0]!.timelineMarkers]) {
      const base = { ...large, shots: large.shots.map(shot => ({ ...shot, timelineMarkers: markers })) };
      editorProjectStore.open(root, base);
      const take = await submit({ kind: 'start', goal: '保留预览背景', shotIds: [shotId], variants: [
        { label: '只改标题', operations: [{ name: 'shot.rename', shotId, title: '预览标题' }] },
      ] });
      const target = { setId: take.setId, candidateId: take.candidates[0].id };
      editorProjectStore.editProject(current => ({ ...current, assets: [largeAsset, liveReplacement],
        shots: current.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => ({
          ...layer, source: { kind: 'asset' as const, assetId: liveReplacement.id },
        })) })) }), '换正式背景');
      await projects.save(root, editorProjectStore.getSnapshot()!.project);
      expect(await byWorkbench({ kind: 'preview', ...target, shotId })).toMatchObject({ ok: true });
      expect(preview?.shots[0]?.layers[0]?.source).toEqual({ kind: 'asset', assetId });
      const first = await submit({ kind: 'retain', ...target });
      expect(first).toMatchObject({ status: 'retained', missingImageIds: [], fullScopedBaseline: !markers.length });
      firstRetentions.push(first.draftId);
    }
    close();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    run = await connect();
    for (const id of firstRetentions) {
      const restored = await submit({ kind: 'resume', draftId: id });
      const target = { setId: restored.setId, candidateId: restored.candidate.id };
      expect(await byWorkbench({ kind: 'preview', ...target, shotId })).toMatchObject({ ok: true });
      expect(preview?.shots[0]?.layers[0]?.source).toEqual({ kind: 'asset', assetId });
      expect(await submit({ kind: 'confirm', ...target }))
        .toMatchObject({ status: 'conflict', revision: 0, mediaChangedIds: [assetId] });
    }
    const fromDelta = await submit({ kind: 'resume', draftId: delta.draftId });
    expect(fromDelta).toMatchObject({ status: 'resumed', fullScopedBaseline: false, missingImageIds: [] });
    expect(await byWorkbench({ kind: 'preview', setId: fromDelta.setId, candidateId: fromDelta.candidate.id, shotId }))
      .toMatchObject({ ok: true, data: { status: 'previewed', fullScopedBaseline: false } });
    expect(preview?.shots[0]?.layers[0]?.source).toEqual({ kind: 'asset', assetId });
    expect(mediaSource?.imageIds).toEqual(new Set([assetId]));
    const deltaState = await readState();
    const archivedLargeImage = await browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_IMAGE, {
      session: deltaState.session, revision: deltaState.revision, draftId: delta.draftId,
      assetId, sha256: largeAsset.sha256,
    });
    expect(archivedLargeImage.ok).toBe(true);
    expect(Buffer.from(archivedLargeImage.bytes)).toEqual(Buffer.from(largePng));
    const renamedChild = await submit({ kind: 'derive', setId: fromDelta.setId, candidateId: fromDelta.candidate.id,
      variant: { label: '沿用旧素材修改标题', operations: [{ name: 'shot.rename', shotId, title: '后来试演的标题' }] } });
    const pickedOldTitle = await submit({ kind: 'combine', setId: fromDelta.setId, label: '合版只取标题和运镜',
      picks: [
        { candidateId: renamedChild.candidate.id, paths: [renamedChild.candidate.paths.find((row: Array<{ field?: string }>) => row.at(-1)?.field === 'name')] },
        { candidateId: fromDelta.candidate.id, paths: [fromDelta.candidate.paths.find((row: Array<{ field?: string }>) => row.some(part => part.field === 'camera'))] },
      ],
    });
    expect(pickedOldTitle).toMatchObject({ appliedCount: 2, historicalOnly: true, mediaChangedIds: [assetId],
      candidate: { changed: 2, historicalOnly: true } });
    expect(await byWorkbench({ kind: 'combine', setId: fromDelta.setId, label: '旧素材只合无冲突项',
      conflictPolicy: 'skip-conflicts', picks: [{ candidateId: fromDelta.candidate.id, paths: fromDelta.candidate.paths }] }))
      .toMatchObject({ ok: true, data: { historicalOnly: true, mediaChangedIds: [assetId] } });
    expect(await byWorkbench({ kind: 'preview', setId: fromDelta.setId, candidateId: pickedOldTitle.candidate.id, shotId }))
      .toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(preview?.shots[0]?.layers[0]?.source).toEqual({ kind: 'asset', assetId });
    expect(mediaSource?.imageIds).toEqual(new Set([assetId]));
    const beforeDirect = editorProjectStore.getSnapshot();
    const beforeDirectFile = await readFile(documentFile);
    for (const candidateId of [fromDelta.candidate.id, pickedOldTitle.candidate.id]) {
      expect(await submit({ kind: 'confirm', setId: fromDelta.setId, candidateId }))
        .toMatchObject({ status: 'conflict', revision: 0, mediaChangedIds: [assetId] });
    }
    expect(editorProjectStore.getSnapshot()).toBe(beforeDirect);
    expect(await readFile(documentFile)).toEqual(beforeDirectFile);
    // Retention across generations must not depend on whether a newer live
    // Shot now fits in the full baseline budget.
    const persistChild = (setId: string, candidateId: string) =>
      submit({ kind: 'retain', setId, candidateId });
    const largeChild = await persistChild(pickedOldTitle.setId, pickedOldTitle.candidate.id);
    expect(largeChild).toMatchObject({ status: 'retained', fullScopedBaseline: false, missingImageIds: [] });
    const live = editorProjectStore.getSnapshot()!.project;
    await projects.save(root, { ...live, shots: live.shots.map(shot => ({ ...shot, timelineMarkers: [] })) });
    close();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    run = await connect();
    const parentOfSmallChild = await submit({ kind: 'resume', draftId: delta.draftId });
    expect(parentOfSmallChild).toMatchObject({ status: 'resumed', fullScopedBaseline: false });
    const smallDerived = await submit({ kind: 'derive', setId: parentOfSmallChild.setId, candidateId: parentOfSmallChild.candidate.id,
      variant: { label: '小起点子候选', operations: [{ name: 'shot.rename', shotId, title: '后来试演的标题' }] } });
    const smallChild = await persistChild(smallDerived.setId, smallDerived.candidate.id);
    expect(smallChild).toMatchObject({ status: 'retained', fullScopedBaseline: true, missingImageIds: [] });
    const storedChild = JSON.parse(await readFile(path.join(draftsDirectory, draftScope!, smallChild.draftId + '.json'), 'utf8'));
    expect(storedChild.baselineShots[0]?.layers[0]?.source).toEqual({ kind: 'asset', assetId });
    expect(storedChild.imageLayerSources).toEqual([{ shotId, layerId: backgroundId, assetId }]);
    expect(storedChild.changes).toHaveLength(2);
    // Pre-fix full drafts persisted the live binding in the baseline but the
    // historical one in the manifest. They must also reopen with archived bytes.
    const legacyDraftId = randomUUID();
    const legacyBaseline = storedChild.baselineShots;
    legacyBaseline[0].layers[0].source = { kind: 'asset', assetId: liveReplacement.id };
    await writeFile(path.join(draftsDirectory, draftScope!, legacyDraftId + '.json'),
      JSON.stringify({ ...storedChild, id: legacyDraftId }));
    const freshSource = await submit({ kind: 'derive', setId: parentOfSmallChild.setId, candidateId: smallDerived.candidate.id,
      variant: { label: '明确换用现版素材', operations: [{ name: 'c02.batch', operation: {
        kind: 'replace-layer-source', targets: [{ shotId, layerId: backgroundId }],
        replacement: { kind: 'asset', assetId: liveReplacement.id },
      } }] } });
    expect(freshSource.candidate).toMatchObject({ changed: 3 });
    const freshChild = await persistChild(freshSource.setId, freshSource.candidate.id);
    expect(freshChild).toMatchObject({ status: 'retained', fullScopedBaseline: true, missingImageIds: [] });
    close();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    run = await connect();
    const liveBefore = editorProjectStore.getSnapshot();
    const diskBefore = await readFile(documentFile);
    const reopenedChildState = await readState();
    for (const child of [largeChild, smallChild, { draftId: legacyDraftId, fullScopedBaseline: true }]) {
      const reopenedChild = await submit({ kind: 'resume', draftId: child.draftId });
      expect(reopenedChild).toMatchObject({ status: 'resumed', fullScopedBaseline: child.fullScopedBaseline,
        candidate: { changed: 2 } });
      expect(await byWorkbench({ kind: 'preview', setId: reopenedChild.setId, candidateId: reopenedChild.candidate.id, shotId }))
        .toMatchObject({ ok: true, data: { status: 'previewed' } });
      expect(preview?.shots[0]?.layers[0]?.source).toEqual({ kind: 'asset', assetId });
      expect(mediaSource?.imageIds).toEqual(new Set([assetId]));
      const bytes = await browser(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_IMAGE, {
        session: reopenedChildState.session, revision: reopenedChildState.revision, draftId: child.draftId,
        assetId, sha256: largeAsset.sha256,
      });
      expect(bytes.ok).toBe(true);
      expect(Buffer.from(bytes.bytes)).toEqual(Buffer.from(largePng));
      expect(await submit({ kind: 'confirm', setId: reopenedChild.setId, candidateId: reopenedChild.candidate.id }))
        .toMatchObject({ status: 'conflict', revision: 0, mediaChangedIds: [assetId] });
    }
    expect(editorProjectStore.getSnapshot()).toBe(liveBefore);
    expect(editorProjectStore.getSnapshot()?.project.shots[0]?.layers[0]?.source).toEqual({ kind: 'asset', assetId: liveReplacement.id });
    expect(await readFile(documentFile)).toEqual(diskBefore);
    const reopenedFresh = await submit({ kind: 'resume', draftId: freshChild.draftId });
    expect(reopenedFresh).toMatchObject({ status: 'resumed', candidate: { changed: 3 } });
    expect(await byWorkbench({ kind: 'preview', setId: reopenedFresh.setId, candidateId: reopenedFresh.candidate.id, shotId }))
      .toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(preview?.shots[0]?.layers[0]?.source).toEqual({ kind: 'asset', assetId: liveReplacement.id });
    expect(mediaSource?.imageIds).toEqual(new Set([liveReplacement.id]));
    expect(await submit({ kind: 'confirm', setId: reopenedFresh.setId, candidateId: reopenedFresh.candidate.id }))
      .toMatchObject({ status: 'confirmed', changed: true, revision: 1 });

    const composed = await submit({ kind: 'start', goal: '跨重开核对选择来源', shotIds: [shotId],
      variants: [
        { label: '片段 A', operations: [{ name: 'shot.rename', shotId, title: '预演第六版' }] },
        { label: '片段 B', operations: [{ name: 'camera.edit', shotId, edit: { kind: 'mode', mode: 'manual' } },
          { name: 'camera.edit', shotId, edit: { kind: 'key.set', timeMs: 200, changes: { zoom: 1.5 } } }] },
      ] });
    const selection = composed.candidates.map((source: { id: string; paths: unknown[][] }) =>
      ({ candidateId: source.id, paths: source.paths }));
    const merge = await submit({ kind: 'combine', setId: composed.setId, label: '第六版', picks: selection });
    expect(await byWorkbench({ kind: 'preview', setId: merge.setId, candidateId: merge.candidate.id, shotId }))
      .toMatchObject({ ok: true, data: { status: 'previewed' } });
    const archived = await submit({ kind: 'retain', setId: merge.setId, candidateId: merge.candidate.id });
    await projects.save(root, editorProjectStore.getSnapshot()!.project);
    close();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    run = await connect();
    const resumedMerge = await submit({ kind: 'resume', draftId: archived.draftId });
    const confirmedMerge = await submit({ kind: 'confirm', setId: resumedMerge.setId, candidateId: resumedMerge.candidate.id });
    expect(confirmedMerge).toMatchObject({ status: 'confirmed', changed: true, revision: 1, directorReviewStatus: 'recorded' });
    const status = await readState();
    const detail = (await run('director.review', { session: status.session, expectedRevision: status.revision,
      action: { kind: 'detail', reviewId: confirmedMerge.directorReviewId } })).data;
    expect(JSON.stringify(detail)).toContain('片段 A');
    expect(JSON.stringify(detail)).toContain('片段 B');
    const reversalPreview = (await run('director.review', { session: status.session, expectedRevision: status.revision,
      action: { kind: 'reverse', preview: true, reviewId: confirmedMerge.directorReviewId } })).data;
    expect(reversalPreview.selections).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: '片段 A', selectionId: expect.any(String) }),
      expect.objectContaining({ label: '片段 B', selectionId: expect.any(String) }),
    ]));

    // No pre-retention: the Director's saved change conflicts first. The
    // original comparison still survives a desktop and Project reopen.
    const oldShot = editorProjectStore.getSnapshot()!.project.shots[0]!;
    const unretained = await submit({ kind: 'start', goal: '保存冲突前的候选', shotIds: [shotId], variants: [
      { label: '冲突候选', operations: [{ name: 'shot.rename', shotId, title: '冲突前原候选' }] },
    ] });
    const original = { setId: unretained.setId, candidateId: unretained.candidates[0].id };
    editorProjectStore.editProject(current => ({ ...current, shots: current.shots.map(shot => shot.id === shotId
      ? { ...shot, name: '后来手修' } : shot) }), '手修镜头');
    const manuallyEdited = editorProjectStore.getSnapshot()!;
    await projects.save(root, manuallyEdited.project);
    const protectedBytes = await readFile(documentFile);
    const undo = editorProjectStore.history.getSnapshot().undoCount;
    expect(await submit({ kind: 'confirm', ...original })).toMatchObject({ status: 'conflict' });
    const conflictDraftId = randomUUID();
    expect(await byWorkbench({ kind: 'retain', ...original, draftId: conflictDraftId })).toMatchObject({
      ok: true, data: { status: 'retained', draftId: conflictDraftId, historicalConflict: true, fullScopedBaseline: true },
    });
    expect(await submit({ kind: 'retain', ...original, draftId: conflictDraftId }))
      .toMatchObject({ status: 'retained', reused: true });
    expect(editorProjectStore.getSnapshot()).toBe(manuallyEdited);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undo);
    const archive = JSON.parse(await readFile(path.join(draftsDirectory, draftScope!, conflictDraftId + '.json'), 'utf8'));
    expect(archive.baselineShots[0]).toEqual(oldShot);
    close();
    editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    run = await connect();
    const conflict = await submit({ kind: 'resume', draftId: conflictDraftId });
    expect(conflict).toMatchObject({ status: 'resumed', historicalConflict: true, candidate: { historicalOnly: true, changed: 1 } });
    const resumedConflict = { setId: conflict.setId, candidateId: conflict.candidate.id };
    expect(await byWorkbench({ kind: 'preview', ...resumedConflict, shotId })).toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(preview?.shots.find(shot => shot.id === shotId)).toEqual({ ...oldShot, name: '冲突前原候选' });
    await expect(submit({ kind: 'confirm', ...resumedConflict })).rejects.toMatchObject({ stdout: expect.stringContaining('只用于比较') });
    expect(await byWorkbench({ kind: 'combine', setId: conflict.setId, label: '冲突留存不可重组',
      conflictPolicy: 'skip-conflicts', picks: [{ candidateId: conflict.candidate.id, paths: conflict.candidate.paths }] }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST', message: expect.stringContaining('只用于比较') });
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.name).toBe('后来手修');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(await readFile(documentFile)).toEqual(protectedBytes);
  } finally {
    close();
    await rm(dir, { force: true, recursive: true });
  }
}, 10_000);
