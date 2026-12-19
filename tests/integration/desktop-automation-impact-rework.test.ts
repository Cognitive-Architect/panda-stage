import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import type { ImpactReworkLocator } from '../../src/domain/models/impactRework';
import { ProjectSchema } from '../../src/domain/models/project';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ExportQueue } from '../../src/main/services/ExportQueue';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import type { ExportService } from '../../src/main/services/ExportService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DeliveryProvenanceResultSchema } from '../../src/shared/delivery-provenance';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { CLIP, CUP_EVENT, FIRST, impactReworkFixture, NEW_SOUND, PREVIOUS_SOUND, SECOND, SEQ } from '../helpers/impactReworkFixture';

function pulse(index: number) {
  const wav = Buffer.alloc(44 + 16000 * 2 * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  wav.writeInt16LE(7000, 44 + (1602 + index) * 2);
  return wav;
}

// The publisher and probe are deterministic boundaries, not an installed video fixture.
// Main preparation, frozen provenance, digest, socket, EditorProjectStore and native save/reopen are exercised.
function exporter(): ConstructorParameters<typeof ExportQueue>[1] {
  return { getJob: () => null, getActiveJobId: () => null, startPngSequenceExport: vi.fn(), interruptIdle: async () => undefined, cancelJob: () => false,
    startFormalExport: (({ candidate }: FrozenExportInput) => ({
      jobId: randomUUID(),
      completion: writeFile(candidate.outputIntent.targetPath, 'published local test fixture').then(() => ({
        outputPath: candidate.outputIntent.targetPath, probe: { codecName: 'h264', pixelFormat: 'yuv420p', width: 1920, height: 1080, fps: 24,
          frameCount: 1092, durationSeconds: 45.5, hasAudio: true, audioCodecName: 'aac', audioSampleRate: 48000,
          audioChannels: 2, audioDurationSeconds: 45.5, audioStartSeconds: 0, formatDurationSeconds: 45.5, raw: null },
      })),
    })) as ExportService['startFormalExport'],
  };
}

it('traces a frozen 43 second output, auditions and applies an isolated take, then saves/reopens the same selection', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-impact-m48-'));
  const root = path.join(dir, '排练.pandastage');
  const service = new ProjectService();
  const queue = new ExportQueue(new ExportQueueStore(path.join(dir, 'queue'), {
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async value => ({ result: value.toString(), shouldReEncrypt: false }),
  }, { getCurrentProjectSnapshot: () => null }), exporter());
  let socket: Awaited<ReturnType<typeof startDesktopAutomation>> | undefined;
  try {
    const created = await service.create(root, { name: '排练' });
    const fixture = impactReworkFixture();
    const assets = await Promise.all(fixture.project.assets.map(async (asset, i) => {
      const relativePath = 'assets/' + path.basename(asset.relativePath);
      if (asset.kind === 'video') throw new Error('Unexpected fixture video');
      const file = path.join(root, relativePath), bytes = asset.kind === 'audio' ? pulse(i) : encodeRgbaPng({
        width: asset.width, height: asset.height, data: new Uint8Array(asset.width * asset.height * 4).fill(255 - i * 20),
      });
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      return { ...asset, relativePath, sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    const project = ProjectSchema.parse({ ...fixture.project, assets, id: created.project.id });
    const saved = await service.save(root, project, 7);
    await queue.open();
    const jobId = randomUUID();
    await queue.submit(root, { project: saved.project, revision: 7, dirty: false, openInstanceId: 12 }, {
      jobId, outputPath: path.join(dir, '旧成片.mp4'), target: { format: 'mp4', scope: { kind: 'sequence', sequenceId: SEQ } },
    });
    await vi.waitFor(async () => { const status = await queue.command({ kind: 'status', jobId }); expect(status, JSON.stringify(status)).toMatchObject({ state: 'completed', released: true }); },
      { timeout: 10000, interval: 25 });

    editor.open(root, (await service.openReadOnly(root)).project);
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    const frame = { routingId: 2 };
    const preview = vi.fn(() => true);
    const sender = { id: 12, mainFrame: frame, isLoadingMainFrame: () => false, send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, preview);
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame: frame }, { requestId: request.requestId, result });
    } };
    socket = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: dir, cliFile: 'panda-live.cjs', appVersion: 'test',
      getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
      exportQueue: { worker: queue, snapshot: () => null } });
    const descriptor = (await readdir(dir)).find(name => name.startsWith('desktop-automation-'))!;
    const send = await desktopAutomationSocket(path.join(dir, descriptor));
    const info = await send('session.info');
    if (!info.ok) throw new Error(info.message);
    const sessionId = info.data.sessionId as string;
    const trace = await send('export.queue', { sessionId, action: { kind: 'provenance', jobId, timeMs: 43_000 } });
    if (!trace.ok) throw new Error(trace.message);
    const frozen = DeliveryProvenanceResultSchema.parse(trace.data);
    if (frozen.status !== 'frozen') throw new Error('Missing frozen trace');
    expect(frozen.picture[0]).toMatchObject({ occurrenceId: SECOND, sourceTimeMs: 5000, rate: 2 });
    const archived = frozen.sound.find(row => row.origin.kind === 'occurrence' && row.origin.clipId === CLIP);
    expect(archived).toMatchObject({ assetId: PREVIOUS_SOUND });
    const datum = frozen.picture[0]!;
    const locator: ImpactReworkLocator = { ...fixture.locator, projectId: frozen.projectId, sequenceId: frozen.sequenceId,
      sequenceTimeMs: frozen.sequenceTimeMs, occurrenceId: datum.occurrenceId, sourceTimeMs: datum.sourceTimeMs,
      takeId: datum.takeId, contentSha256: datum.contentSha256, rate: datum.rate };
    const session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId() };
    const before = editor.getSnapshot()!;
    const run = (name: 'impact.rework.plan' | 'impact.rework.apply', locator: ImpactReworkLocator, edit: typeof fixture.sound | typeof fixture.slap,
      revision: number, withPreview = false) => send(name, { session, expectedRevision: revision, locator, edit,
        basis: locator.takeId === datum.takeId ? { kind: 'frozen', jobId, timeMs: 43_000 } : { kind: 'live-reviewed' },
        protected: fixture.ranges, ...(withPreview ? { preview: 'candidate' } : {}) });
    expect(await run('impact.rework.plan', locator, { ...fixture.sound, expectedAssetSha256: archived!.assetSha256 },
      before.revision, true)).toMatchObject({ ok: true, data: { status: 'planned', previewed: true, following: [] } });
    await expect(run('impact.rework.plan', { ...locator, contentSha256: 'f'.repeat(64) }, fixture.sound, before.revision))
      .rejects.toThrow('does not match the verified frozen delivery');
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ activeEditorialSequenceId: SEQ }), datum.shotId, 'project');
    expect(editor.getSnapshot()).toBe(before);
    const sound = await run('impact.rework.apply', locator, fixture.sound, before.revision);
    if (!sound.ok) throw new Error(sound.message);
    const second = sound.data.locator as ImpactReworkLocator;
    await expect(run('impact.rework.apply', locator, fixture.sound, before.revision))
      .rejects.toMatchObject({ stdout: expect.stringContaining('REVISION_CONFLICT') });
    const changed = await run('impact.rework.apply', second, { ...fixture.slap, strength: 'strong', delayFrames: 1 },
      editor.getSnapshot()!.revision);
    if (!changed.ok) throw new Error(changed.message);
    expect(changed.data.following).toEqual(expect.arrayContaining([expect.stringMatching(/5000 → 5042 ms/), '联动 · 桌上杯子']));
    const final = editor.getSnapshot()!.project;
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    expect(editor.undo()).toBe(true);
    expect(editorialClock(editor.getSnapshot()!.project).spans.find(span => span.occurrence?.id === SECOND)?.occurrence?.takeId).toBe(second.takeId);
    expect(editor.redo()).toBe(true);
    await service.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await service.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(final.shots);
    const spans = editorialClock(reopened).spans;
    expect(spans.find(span => span.occurrence?.id === FIRST)?.shot.audioClips[0]?.assetId).toBe(PREVIOUS_SOUND);
    const selected = spans.find(span => span.occurrence?.id === SECOND)!;
    expect(selected.shot.audioClips[0]).toMatchObject({ assetId: NEW_SOUND, startMs: 5042, endMs: 5242 });
    expect(selected.shot.timelineEvents.find(row => row.id === CUP_EVENT)).toMatchObject({ startMs: 5042, endMs: 5125 });
  } finally {
    socket?.();
    queue.close();
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);


it('parses the documented frozen preview, adoption and reviewed continuation through the public command schema', async () => {
  const doc = await readFile(new URL('../../docs/desktop-automation.md', import.meta.url), 'utf8');
  const section = doc.split('## 从冻结交付只返工一次出镜')[1]?.split('## ')[0];
  const raw = section?.match(/```json\r?\n([\s\S]*?)\r?\n```/u)?.[1];
  if (!raw) throw new Error('Missing impact-rework example.');
  const frozen = DesktopAutomationSocketCommandSchema.parse(JSON.parse(raw));
  if (frozen.name !== 'impact.rework.plan') throw new Error('Expected documented preview.');
  expect(frozen.basis.kind).toBe('frozen');
  expect(frozen.protected).toHaveLength(2);
  const { preview, ...accepted } = frozen;
  expect(preview).toBe('candidate');
  expect(DesktopAutomationSocketCommandSchema.parse({ ...accepted, name: 'impact.rework.apply' }).name).toBe('impact.rework.apply');
  expect(DesktopAutomationSocketCommandSchema.parse({ ...accepted, name: 'impact.rework.apply', expectedRevision: 4,
    basis: { kind: 'live-reviewed' } }).name).toBe('impact.rework.apply');
});
