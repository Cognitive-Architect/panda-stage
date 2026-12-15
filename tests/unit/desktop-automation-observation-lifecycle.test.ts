import { readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { createDesktopFrameObservationJobs, type RehearsalComparisonRequest } from '../../src/main/ipc/desktop-automation-frame-observation';
import * as contactSheets from '../../src/main/ipc/desktop-automation-rehearsal-observation';
import { ExportPreparationService } from '../../src/main/services/ExportPreparationService';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import type { DesktopFrameObservationCommand } from '../../src/shared/desktop-automation-api';
import { buildProject } from './domain/testProject';

type Context = {
  native: ExportService;
  observer: ReturnType<typeof createDesktopFrameObservationJobs>;
  request: DesktopFrameObservationCommand;
  comparison: RehearsalComparisonRequest;
  root: string;
  renderer: FrameRenderer;
};

async function withObservation(work: (context: Context) => Promise<void>, lightweight = true) {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-observe-life-'));
  const base = buildProject();
  const shot = { ...base.shots[0]!, backgroundLayerId: null, layers: [] };
  const project = ProjectSchema.parse({ ...base, shots: [shot], assets: [], characters: [], voiceProfiles: [] });
  const projectId = project.id, instanceId = 1, revision = 0;
  const renderer: FrameRenderer = {
    loadProbe: vi.fn(),
    loadFormal: vi.fn(async req => ({ jobId: req.jobId, acknowledged: true as const })),
    renderFrame: vi.fn(async req => {
      const bytes = Buffer.alloc(26);
      Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
      bytes.writeUInt32BE(96, 16);
      bytes.writeUInt32BE(54, 20);
      return { ...req, width: 96, height: 54, pngBytes: bytes };
    }),
    cancelJob: vi.fn(() => true),
    releaseJob: vi.fn(),
  };
  const native = new ExportService(renderer, new FileSystemService(root));
  const observer = createDesktopFrameObservationJobs({
    getJob: native.getJob.bind(native), getActiveJobId: native.getActiveJobId.bind(native),
    cancelJob: native.cancelJob.bind(native), startPngSequenceExport: native.startPngSequenceExport.bind(native),
    ...(lightweight ? { startObservationBatch: native.startObservationBatch.bind(native) } : {}),
  }, () => ({ project, revision, dirty: true, openInstanceId: instanceId }), root);
  const request: DesktopFrameObservationCommand = {
    name: 'observe.frames', jobId: randomUUID(), shotId: shot.id, expectedRevision: revision,
    session: { sessionId: randomUUID(), projectId, instanceId },
    samples: { kind: 'times', timesMs: [42, 85] }, output: { width: 96, height: 54 },
    ...(lightweight ? { mode: 'lightweight' } : {}),
  };
  const comparison: RehearsalComparisonRequest = {
    jobId: randomUUID(), setId: randomUUID(), goal: 'lifecycle', shotId: shot.id, projectRoot: root, projectId,
    instanceId, revision, baseRevision: revision, samples: request.samples, output: request.output, includeContactSheet: false,
    candidates: Array.from({ length: 5 }, (_, index) => ({
      id: randomUUID(), version: 1, label: String(index), parentIds: [], changed: 0, paths: [], project,
    })),
  };
  try { await work({ root, native, observer, request, comparison, renderer }); }
  finally { await rm(root, { force: true, recursive: true, maxRetries: 3, retryDelay: 50 }); }
}

it.each(['cancelled', 'failed'] as const)('cleans owned partial lightweight frames for a %s observation, then permits a new one', async terminal => {
  await withObservation(async ({ root, native, observer, request, comparison, renderer }) => {
    const jobId = terminal === 'cancelled' ? request.jobId : comparison.jobId;
    const render = vi.mocked(renderer.renderFrame).getMockImplementation()!;
    let sawOutput = false;
    vi.spyOn(renderer, 'renderFrame').mockImplementation(async req => {
      if (req.frameIndex === 1) {
        const parent = (await readdir(root)).find(name => name.startsWith('panda-'))!;
        const child = (await readdir(path.join(root, parent)))[0]!;
        sawOutput = (await readdir(path.join(root, parent, child))).length === 1;
        if (terminal === 'failed') throw new Error('deliberate render fault');
        expect(observer.inspect({ name: 'job.cancel', jobId })).toMatchObject({ ok: true, data: { accepted: true } });
      }
      return render(req);
    });
    expect((terminal === 'cancelled' ? observer.request(request, root) : observer.requestRehearsalComparison(comparison)).ok).toBe(true);
    await observer.whenSettled(jobId);
    expect(sawOutput).toBe(true);
    expect(observer.inspect({ name: 'job.status', jobId })).toMatchObject({ ok: true, data: { status: terminal } });
    expect(native.getActiveJobId()).toBeNull();
    expect(renderer.releaseJob).toHaveBeenCalledTimes(1);
    expect((await readdir(root)).filter(name => name.startsWith('panda-'))).toEqual([]);
    vi.mocked(renderer.renderFrame).mockImplementation(render);
    const retry = { ...request, jobId: randomUUID() };
    expect(observer.request(retry, root).ok).toBe(true);
    await observer.whenSettled(retry.jobId);
    expect(observer.inspect({ name: 'job.status', jobId: retry.jobId }))
      .toMatchObject({ ok: true, data: { status: 'completed', frames: [{ path: expect.any(String) }, { path: expect.any(String) }] } });
  });
});

it('does not adopt or remove a replacement written just after formal fallback capture', async () => {
  await withObservation(async ({ root, observer, request, renderer }) => {
    let replacement: string | undefined;
    vi.mocked(renderer.releaseJob!).mockImplementationOnce(() => {
      const dir = readdirSync(root).find(name => name.startsWith('panda-observe-'))!;
      const frameDir = path.join(root, dir, 'frames');
      replacement = path.join(frameDir, readdirSync(frameDir)[0]!);
      unlinkSync(replacement);
      writeFileSync(replacement, 'foreign replacement', { flag: 'wx' });
    });
    expect(observer.request(request, root).ok).toBe(true);
    await observer.whenSettled(request.jobId);
    expect(replacement).toBeDefined();
    expect(observer.inspect({ name: 'job.status', jobId: request.jobId })).toMatchObject({ ok: true, data: { status: 'failed' } });
    expect(await readFile(replacement!, 'utf8')).toBe('foreign replacement');
    expect(await readdir(path.dirname(replacement!))).toEqual([path.basename(replacement!)]);
  }, false);
});

it('cancels the second formal preparation instead of the completed first native job', async () => {
  await withObservation(async ({ root, native, observer, comparison, renderer }) => {
    const original = ExportPreparationService.prototype.prepare;
    const cancel = vi.spyOn(ExportPreparationService.prototype, 'cancel');
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    let leave!: () => void;
    const barrier = new Promise<void>(resolve => { leave = resolve; });
    let count = 0;
    const prepare = vi.spyOn(ExportPreparationService.prototype, 'prepare').mockImplementation(async function (this: ExportPreparationService, input, signal) {
      if (++count === 2) { entered(); await barrier; }
      return original.call(this, input, signal);
    });
    try {
      expect(observer.requestRehearsalComparison(comparison).ok).toBe(true);
      await Promise.race([waiting, observer.whenSettled(comparison.jobId)]);
      expect(count).toBe(2);
      expect(observer.inspect({ name: 'job.cancel', jobId: comparison.jobId })).toMatchObject({ ok: true, data: { accepted: true } });
      expect(cancel).toHaveBeenCalledWith((prepare.mock.calls[1]![0] as { attemptId: string }).attemptId);
      expect(prepare.mock.calls[1]![1]?.aborted).toBe(true);
      expect(renderer.cancelJob).not.toHaveBeenCalled();
    } finally {
      leave();
      await observer.whenSettled(comparison.jobId);
      prepare.mockRestore();
      cancel.mockRestore();
    }
    expect(observer.inspect({ name: 'job.status', jobId: comparison.jobId })).toMatchObject({ ok: true, data: { status: 'cancelled' } });
    expect(renderer.loadFormal).toHaveBeenCalledTimes(1);
    expect(native.getActiveJobId()).toBeNull();
    expect((await readdir(root)).filter(name => name.startsWith('panda-'))).toEqual([]);
  }, false);
});

it.each(['cancelled', 'failed'] as const)('settles a %s contact sheet without leaking owned output', async terminal => {
  await withObservation(async ({ root, native, observer, comparison }) => {
    const writeSheet = contactSheets.writeRehearsalContactSheet;
    let writtenManifest = false;
    let sheetDir = '';
    const spy = vi.spyOn(contactSheets, 'writeRehearsalContactSheet').mockImplementation(async (directory, meta, candidates, owned) => {
      sheetDir = directory;
      if (terminal === 'failed') await writeFile(path.join(directory, 'contact-sheet.html'), 'replacement output');
      return writeSheet(directory, meta, candidates, (file, identity) => {
        owned(file, identity);
        if (path.basename(file) !== 'manifest.json') return;
        writtenManifest = true;
        if (terminal === 'cancelled') {
          expect(native.getActiveJobId()).toBeNull();
          expect(observer.inspect({ name: 'job.cancel', jobId: comparison.jobId }))
            .toMatchObject({ ok: true, data: { accepted: true } });
        }
      });
    });
    try {
      expect(observer.requestRehearsalComparison({ ...comparison, includeContactSheet: true }).ok).toBe(true);
      await observer.whenSettled(comparison.jobId);
      expect(writtenManifest).toBe(true);
      expect(observer.inspect({ name: 'job.status', jobId: comparison.jobId })).toMatchObject({ ok: true, data: { status: terminal } });
      if (terminal === 'cancelled') expect((await readdir(root)).filter(name => name.startsWith('panda-'))).toEqual([]);
      else {
        expect(await readdir(sheetDir)).toEqual(['contact-sheet.html']);
        expect(await readFile(path.join(sheetDir, 'contact-sheet.html'), 'utf8')).toBe('replacement output');
      }
    } finally { spy.mockRestore(); }
  });
});
