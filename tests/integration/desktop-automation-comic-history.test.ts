import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { rehearseComicPerfCue } from '../../src/domain/services/ComicPerfCueService';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { MainProjectAssetReader } from '../../src/main/services/ExportPreparationService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { locateComicChoiceHistory } from '../../src/shared/rehearsal-comic-history';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

it.each(['replacement', 'no-gag', 'quiet', 'changed-original', 'replacement-only', 'noncanonical-changed-original', 'noncanonical-quiet-changed', 'replacement-only-changed-during-retain'] as const)('retains the exact whole comic comparison and confirmed %s identity across disk save/reopen', async selected => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-comic-history-'));
  const root = path.join(dir, 'comic.pandastage'), projects = new ProjectService();
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 2 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, () => true);
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
  let close = () => {};
  const connect = async () => {
    close = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    return desktopAutomationSocket(path.join(dir, descriptor));
  };
  try {
    const initial = await projects.create(root, { name: '换梗历史' }), base = buildProject();
    const sourceId = randomUUID(), alternativeId = randomUUID(), layerId = randomUUID(), dialogueId = randomUUID(), effectId = randomUUID(), audioId = randomUUID();
    const files = [230, 150].map(value => encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(value) }));
    const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const images = [sourceId, alternativeId].map((id, index) => ({
      id, kind: 'image', name: index ? '替代图' : '获准原图', relativePath: 'assets/gag-' + index + '.png',
      mimeType: 'image/png', width: 2, height: 2, usage: 'background', keywords: [], sha256: hash(files[index]!),
    }));
    const audio = Buffer.alloc(1644);
    audio.write('RIFF'); audio.writeUInt32LE(1636, 4); audio.write('WAVEfmt ', 8); audio.writeUInt32LE(16, 16);
    audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22); audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28);
    audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34); audio.write('data', 36); audio.writeUInt32LE(1600, 40);
    const shot = base.shots[0]!, layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
    let project = ProjectSchema.parse({ ...base, id: initial.project.id, characters: [], voiceProfiles: [],
      assets: [...images, { id: audioId, kind: 'audio', name: '笑点声', relativePath: 'assets/sound.wav',
        mimeType: 'audio/wav', durationMs: 100, sha256: hash(audio) }],
      shots: [{ ...shot, backgroundLayerId: null, layers: [{ ...layer, id: layerId, source: { kind: 'asset', assetId: sourceId } }],
        timelineEvents: [], dialogues: [{ id: dialogueId, speakerType: 'narrator', text: '这顿我请', startMs: 500, endMs: 1000,
          subtitleStyleId: shot.defaultSubtitleStyleId }], audioClips: [{ id: effectId, assetId: audioId, name: '笑点声',
          role: 'sfx', startMs: 600, endMs: 700, offsetMs: 0, volume: 1 }] }] });
    for (const asset of images) project = recordPartSourceEvidence(project, asset.id, asset.sha256,
      { use: 'project-use', decision: 'allowed', basis: '作者授权本工程使用' });
    await mkdir(path.join(root, 'assets'), { recursive: true });
    for (const [i, asset] of images.entries()) await writeFile(path.join(root, asset.relativePath), files[i]!);
    await writeFile(path.join(root, 'assets/sound.wav'), audio);
    await projects.save(root, project);
    const document = path.join(root, 'project.json'), original = await readFile(document);
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    const before = editorProjectStore.getSnapshot()!;
    let run = await connect();
    const submit = async (action: object) => {
      const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
      return (await run('rehearsal', { session, action: { ...('kind' in action && action.kind === 'release' ? {} : { expectedRevision: revision }), ...action } })).data;
    };
    const cue = { dialogueId, token: '我请', offsetFrames: 2, durationFrames: 4 };
    const variants = [
      { label: 'B · 替代图', operations: [{ name: 'shot.artwork-return', shotId: shot.id, input: {
        originalAssetId: sourceId, replacementAssetId: alternativeId, targets: [{ layerId }], comicChoice: { purpose: '反差揭晓', cue },
      } }] },
      { label: 'C · 无梗', operations: [{ name: 'shot.comic-cue', shotId: shot.id, input: { cue, target: { kind: 'visibility', layerId, visible: false } } }] },
      { label: 'D · 静音', operations: [{ name: 'shot.comic-cue', shotId: shot.id, input: { muteEffects: [effectId] } }] },
    ];
    const replacementOnly = selected.startsWith('replacement-only');
    const noncanonical = selected.startsWith('noncanonical-');
    const started = await submit({ kind: 'start', goal: '独立现场换梗', shotIds: [shot.id],
      variants: replacementOnly ? variants.slice(0, 1) : noncanonical ? [...variants, { ...variants[2]!, label: '另一静音对照' }] : variants });
    const picked = started.candidates[selected === 'replacement' || replacementOnly ? 1 : selected === 'quiet' || selected === 'noncanonical-quiet-changed' ? 3 : 2];
    expect((await submit({ kind: 'list-drafts' })).summaries).toEqual([]);
    const confirmation = { kind: 'confirm', setId: started.setId, candidateId: picked.id };
    if (selected === 'replacement-only') {
      expect(started.limitations).toEqual([expect.stringContaining('未取得完整换梗对照')]);
      expect(await submit(confirmation)).toMatchObject({ status: 'confirmed', changed: true, comicHistoryStatus: 'unavailable' });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      const retained = (await submit({ kind: 'list-drafts' })).summaries[0];
      expect(retained).not.toHaveProperty('comicChoiceHistory');
      expect(retained).not.toHaveProperty('comicChoiceConfirmed');
      return;
    }
    if (selected === 'replacement-only-changed-during-retain') {
      // The first exact source check and freezing both read successfully. A
      // concurrent external edit after freezing must still fail live admission.
      const read = MainProjectAssetReader.prototype.read;
      let reads = 0;
      const spy = vi.spyOn(MainProjectAssetReader.prototype, 'read').mockImplementation(async function (this: MainProjectAssetReader, ...args) {
        const result = await read.apply(this, args);
        if (args[2].id === alternativeId && ++reads === 2)
          await writeFile(path.join(root, images[1]!.relativePath), files[0]!);
        return result;
      });
      try {
        await expect(submit({ ...confirmation, acceptPartialMedia: true })).rejects.toThrow();
        expect(reads).toBe(2);
        expect(editorProjectStore.getSnapshot()).toBe(before);
        expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
        expect((await submit({ kind: 'list-drafts' })).summaries[0]).not.toHaveProperty('comicChoiceConfirmed');
      } finally { spy.mockRestore(); }
      return;
    }
    if (selected === 'changed-original' || noncanonical) {
      if (noncanonical) expect(started.limitations).toEqual([expect.stringContaining('未取得完整换梗对照')]);
      // Same saved ID/hash, but different actual bytes under the original path.
      // Partial historical coverage cannot authorize the currently visible source.
      await writeFile(path.join(root, images[0]!.relativePath), files[1]!);
      const attempt = submit({ ...confirmation, acceptPartialMedia: true });
      await expect(attempt).rejects.toThrow();
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      const after = (await submit({ kind: 'list-drafts' })).summaries;
      expect(after.every((row: { comicChoiceConfirmed?: unknown }) => !row.comicChoiceConfirmed)).toBe(true);
      return;
    }
    if (selected === 'quiet') {
      await unlink(path.join(root, images[1]!.relativePath));
      expect(await submit(confirmation)).toMatchObject({ status: 'retention-incomplete', missingImageIds: [alternativeId] });
      const pending = (await submit({ kind: 'list-drafts' })).summaries[0];
      expect(pending).toMatchObject({ comicChoiceHistory: { setId: started.setId }, comicChoiceMissingImagesAtRetention: [alternativeId] });
      expect(pending).not.toHaveProperty('comicChoiceConfirmed');
      expect(editorProjectStore.getSnapshot()).toBe(before);
    }
    expect(await submit({ ...confirmation, ...(selected === 'quiet' && { acceptPartialMedia: true }) }))
      .toMatchObject({ status: 'confirmed', changed: true, comicHistoryStatus: 'recorded' });
    expect(await readFile(document)).toEqual(original);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const live = editorProjectStore.getSnapshot()!.project;
    expect(live.shots[0]!.dialogues).toEqual(before.project.shots[0]!.dialogues);
    await submit({ kind: 'release', setId: started.setId });
    await projects.save(root, live);
    close(); editorProjectStore.clear();
    editorProjectStore.open(root, (await projects.openReadOnly(root)).project);
    run = await connect();
    const list = await submit({ kind: 'list-drafts' });
    expect(list.summaries).toMatchObject([{ id: picked.id, pinnedImageCount: 2, comicChoiceHistory: {
      setId: started.setId, shotId: shot.id, layerId, choice: { purpose: '反差揭晓', cue },
      triggerMs: 583, restoreMs: 750, artwork: { before: { id: sourceId, sha256: images[0]!.sha256 }, after: { id: alternativeId, sha256: images[1]!.sha256 } },
      variants: started.candidates.map((row: { id: string; version: number }, i: number) => ({
        candidateId: row.id, version: row.version, kind: ['original', 'replacement', 'no-gag', 'quiet'][i],
        deltaDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      })),
    }, comicChoiceConfirmed: { candidateId: picked.id, candidateVersion: picked.version, afterRevision: expect.any(Number) } }]);
    expect(list.summaries[0].comicChoiceMissingImagesAtRetention).toEqual(selected === 'quiet' ? [alternativeId] : []);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(live.shots);
    const reopened = editorProjectStore.getSnapshot()!.project, history = list.summaries[0].comicChoiceHistory;
    expect(locateComicChoiceHistory(reopened, history)).toBe(583);
    if (selected === 'no-gag') {
      const originalEvents = reopened.shots[0]!.timelineEvents;
      const begin = originalEvents.find(event => event.type === 'visibility' && event.comicCue)!;
      if (begin.type !== 'visibility' || !begin.comicCue) throw Error('No owned cue after reopening');
      const reedit = { reeditCueId: begin.id, cue: { ...cue, token: '这顿', offsetFrames: 3, durationFrames: 2 }, target: begin.comicCue.target };
      const start = await submit({ kind: 'start', shotIds: [shot.id], goal: '重编已采纳触发',
        variants: [{ label: '改时', operations: [{ name: 'shot.comic-cue', shotId: shot.id, input: reedit }] }] });
      expect(editorProjectStore.getSnapshot()!.project).toEqual(reopened);
      expect(await submit({ kind: 'confirm', setId: start.setId, candidateId: start.candidates[1].id })).toMatchObject({ status: 'confirmed', changed: true });
      const retimed = editorProjectStore.getSnapshot()!.project;
      expect(retimed.shots[0]!.timelineEvents).toMatchObject([{ id: begin.id, startMs: 625, comicCue: { cue: reedit.cue } },
        { id: begin.comicCue.restoreEventId, startMs: 708 }]);
      expect(retimed.shots[0]!.audioClips).toEqual(reopened.shots[0]!.audioClips);
      expect(retimed.shots[0]!.dialogues).toEqual(reopened.shots[0]!.dialogues);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(reopened.shots);
      await submit({ kind: 'release', setId: start.setId });
      const manual = ProjectSchema.parse({ ...reopened, shots: [{ ...reopened.shots[0]!,
        timelineEvents: originalEvents.map(event => event.id === begin.id && event.type === 'visibility'
          ? { ...event, visible: !event.visible } : event) }] });
      expect(() => rehearseComicPerfCue(manual, shot.id, reedit)).toThrow(/手修/u);
      const legacy = ProjectSchema.parse({ ...reopened, shots: [{ ...reopened.shots[0]!,
        timelineEvents: originalEvents.map(event => event.id === begin.id && event.type === 'visibility'
          ? { ...event, comicCue: undefined } : event) }] });
      expect(() => rehearseComicPerfCue(legacy, shot.id, reedit)).toThrow(/生成身份/u);
      expect(() => rehearseComicPerfCue(reopened, shot.id, { ...reedit, cue: { ...cue, offsetFrames: 1000 } })).toThrow(/触发帧/u);

    }
    const changed = { ...reopened, shots: reopened.shots.map(shot => ({ ...shot, dialogues: shot.dialogues.map(line => ({ ...line, text: '不一样的我请' })) })) };
    expect(locateComicChoiceHistory(changed, history)).toBeUndefined();
    const { session, revision } = (await run('query', { target: { kind: 'project' } })).data;
    await expect(run('rehearsal', { session, action: { kind: 'resume', expectedRevision: revision, draftId: picked.id } })).rejects.toThrow();
  } finally { close(); editorProjectStore.clear(); await rm(dir, { recursive: true, force: true }); }
});
