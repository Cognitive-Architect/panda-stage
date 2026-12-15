import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { createDesktopFrameObservationJobs } from '../../src/main/ipc/desktop-automation-frame-observation';
import { previewDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { MediaInspectionService } from '../../src/main/services/MediaInspectionService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import type { ExportLoadFormalRequest } from '../../src/shared/export-types';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { buildProject, IDS } from '../unit/domain/testProject';

const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex');

function fakePngForFrame(tag: string, timeMs: number): Uint8Array<ArrayBuffer> {
  const payload = Buffer.concat([PNG_HEADER, Buffer.from(`${tag}@${timeMs}`, 'utf8')]);
  const buf = new Uint8Array(new ArrayBuffer(payload.byteLength));
  buf.set(payload);
  return buf;
}

describe('Loop I (#1730): lightweight real-pixel observation, 5-variant rehearsal comparison, D+B merge, shared isolation & casting cards', () => {
  it('renders 5 isolated variants in same-time and independent-beat modes, merges D+B with retime/conflicts, isolates shared definitions, and settles confirm observation independently', async () => {
    const tempBase = await mkdtemp(path.join(tmpdir(), 'panda-loop1-'));
    const root = path.join(tempBase, 'scene.pandastage');
    try {
      await mkdir(root, { recursive: true });
      const base = buildProject();
      const fixturePath = 'tests/fixtures/assets/熊猫 图片.png';
      const fixturePng = await readFile(fixturePath);
      const fixtureSha = createHash('sha256').update(fixturePng).digest('hex');
      const fixtureInfo = await new MediaInspectionService().inspect(fixturePath, 'image/png');
      const normalizedAssets = base.assets.map(asset => {
        const rel = asset.relativePath.startsWith('assets/') ? asset.relativePath : `assets/${asset.relativePath}`;
        return asset.kind === 'image'
          ? { ...asset, relativePath: rel, sha256: fixtureSha, width: fixtureInfo.width, height: fixtureInfo.height }
          : { ...asset, relativePath: rel };
      });
      for (const asset of normalizedAssets) {
        if (asset.kind === 'image') {
          const target = path.join(root, asset.relativePath);
          await mkdir(path.dirname(target), { recursive: true });
          await copyFile(fixturePath, target);
        }
      }
      const charA = base.characters[0]!;
      const heroAssetId = charA.expressions![0]!.assetId!;
      const charLayerA = base.shots[0]!.layers.find(l => l.id === IDS.layerChar)!;
      const charBId = randomUUID();
      const charBExprId = randomUUID();
      const charBVoiceId = randomUUID();
      const layerBId = randomUUID();
      const sfxAssetId = randomUUID();
      const exprShockId = randomUUID();
      const project: Project = ProjectSchema.parse({
        ...base,
        assets: [
          ...normalizedAssets,
          {
            id: sfxAssetId, name: '惊吓音效', kind: 'audio', relativePath: 'assets/shock.wav',
            mimeType: 'audio/wav', durationMs: 800, metadata: { status: 'ready', warnings: [] },
          },
        ],
        voiceProfiles: [
          ...base.voiceProfiles,
          { ...base.voiceProfiles[0]!, id: charBVoiceId, characterId: charBId },
        ],
        characters: [
          ...base.characters.map(c => c.id === IDS.character ? {
            ...c,
            expressions: [
              ...(c.expressions ?? []),
              { id: exprShockId, name: '受惊', assetId: heroAssetId },
            ],
          } : c),
          {
            ...charA,
            id: charBId, name: '角色乙',
            defaultVoiceProfileId: charBVoiceId,
            defaultExpressionId: charBExprId,
            expressions: [{ id: charBExprId, name: '默认', assetId: heroAssetId }],
          },
        ],
        shots: base.shots.map(shot => ({
          ...shot,
          durationMs: 3000,
          layers: [
            ...shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, depth: 0 } : layer),
            {
              ...charLayerA,
              id: layerBId, name: '角色乙层',
              source: { kind: 'character' as const, characterId: charBId, expressionId: charBExprId },
              x: 1120, y: 540, zIndex: 2, depth: 0,
            },
          ],
        })),
      });

      editorProjectStore.open(root, project);
      const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
      const initial = editorProjectStore.getSnapshot()!;

      const run = (action: unknown) => {
        const request = DesktopAutomationRendererRequestSchema.parse({
          sessionId: session.sessionId, requestId: randomUUID(),
          deadlineMs: Date.now() + 5_000, appVersion: 'test',
          command: { name: 'rehearsal', session, action },
        });
        return executeDesktopAutomation(request, () => true);
      };

      // 1. Start 5 genuinely distinct dual-character performances (turnaround, step-back, expression, camera, SFX).
      const started = run({
        kind: 'start',
        expectedRevision: initial.revision,
        goal: '双角色受惊回头与后退五版排练',
        shotIds: [IDS.shot],
        variants: [
          {
            label: 'A-轻回头',
            operations: [
              { name: 'layer.temporal.edit', shotId: IDS.shot, layerId: IDS.layerChar, edit: { kind: 'flip.set', timeMs: 250, flipped: true } },
              { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar, edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': -40 } } },
            ],
          },
          {
            label: 'B-角色乙急退+推镜+音效',
            operations: [
              { name: 'layer.keyframe', shotId: IDS.shot, layerId: layerBId, edit: { kind: 'upsert', timeMs: 250, values: { 'transform.offsetX': 140 } } },
              { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'mode', mode: 'manual' } },
              { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'key.set', timeMs: 375, changes: { zoom: 1.25 } } },
              { name: 'audio.place', shotId: IDS.shot, assetId: sfxAssetId, role: 'sfx', startMs: 250, endMs: 750 },
            ],
          },
          {
            label: 'C-双人同时后退',
            operations: [
              { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar, edit: { kind: 'upsert', timeMs: 375, values: { 'transform.offsetX': -120 } } },
              { name: 'layer.keyframe', shotId: IDS.shot, layerId: layerBId, edit: { kind: 'upsert', timeMs: 375, values: { 'transform.offsetX': 120 } } },
            ],
          },
          {
            label: 'D-角色甲惊跳回头+表情',
            operations: [
              { name: 'layer.temporal.edit', shotId: IDS.shot, layerId: IDS.layerChar, edit: { kind: 'flip.set', timeMs: 125, flipped: true } },
              { name: 'layer.temporal.edit', shotId: IDS.shot, layerId: IDS.layerChar, edit: { kind: 'expression.set', timeMs: 125, expressionId: exprShockId } },
              { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar, edit: { kind: 'upsert', timeMs: 250, values: { 'transform.offsetX': -160, 'transform.offsetY': -30 } } },
            ],
          },
          {
            label: 'E-未采用夸张弹跳',
            operations: [
              { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar, edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': -220, 'transform.offsetY': -60 } } },
            ],
          },
        ],
      });
      if (!started.ok) throw new Error(started.message);
      expect(started.ok).toBe(true);
      const setId = started.data.setId as string;
      const candidates = started.data.candidates as Array<{ id: string; label: string; paths: unknown[][] }>;
      expect(candidates).toHaveLength(5);
      // Formal Project and History stay untouched during rehearsal.
      expect(editorProjectStore.getSnapshot()).toBe(initial);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

      // 2. Render all 5 candidates serially via formal ExportService.startObservationBatch + ObservationMediaCache.
      const loadedProjects: ExportLoadFormalRequest[] = [];
      const releaseCalls: Array<{ id: string; opts?: { keepWarmMs?: number } }> = [];
      let currentTag = '';
      const fakeRenderer: FrameRenderer = {
        loadProbe: vi.fn(),
        loadFormal: vi.fn(async (req: ExportLoadFormalRequest) => {
          loadedProjects.push(req);
          const charLayer = req.project.shots[0]!.layers.find(l => l.id === IDS.layerChar);
          const bLayer = req.project.shots[0]!.layers.find(l => l.id === layerBId);
          currentTag = JSON.stringify([charLayer?.shotMotion, bLayer?.shotMotion, req.project.shots[0]!.camera, req.project.shots[0]!.timelineEvents.length]);
          return { jobId: req.jobId, acknowledged: true as const };
        }),
        renderFrame: vi.fn(async (req) => ({
          jobId: req.jobId, frameIndex: req.frameIndex, timeMs: req.timeMs,
          shotId: req.shotId, shotLocalTimeMs: req.shotLocalTimeMs,
          width: 320, height: 180, pngBytes: fakePngForFrame(currentTag, req.shotLocalTimeMs ?? req.timeMs),
        })),
        cancelJob: vi.fn(() => true),
        prepareJob: vi.fn(async () => undefined),
        releaseJob: vi.fn((id: string, opts?: { keepWarmMs?: number }) => { releaseCalls.push({ id, opts }); }),
      };
      const exporter = new ExportService(fakeRenderer, new FileSystemService(root));
      const obs = createDesktopFrameObservationJobs(
        exporter,
        r => (r === root ? { ...editorProjectStore.getSnapshot()!, openInstanceId: session.instanceId } : null),
        root,
      );

      // 2a. Same-time observation across all 5 candidates.
      const sameTimeJobId = randomUUID();
      const observeReady = run({
        kind: 'observe', setId, candidateIds: candidates.map(c => c.id),
        shotId: IDS.shot, jobId: sameTimeJobId, expectedRevision: initial.revision,
        samples: { kind: 'times', timesMs: [125, 250, 500] },
        output: { width: 320, height: 180 },
      });
      expect(observeReady.ok).toBe(true);
      if (!observeReady.ok) throw new Error(observeReady.message);
      const cmpStart = obs.requestRehearsalComparison({
        jobId: sameTimeJobId, setId, goal: observeReady.data.goal as string,
        shotId: IDS.shot, projectRoot: root, projectId: project.id, instanceId: session.instanceId,
        revision: initial.revision, baseRevision: initial.revision,
        candidates: observeReady.data.candidates as Parameters<typeof obs.requestRehearsalComparison>[0]['candidates'],
        samples: { kind: 'times', timesMs: [125, 250, 500] },
        output: { width: 320, height: 180 },
      });
      expect(cmpStart.ok).toBe(true);
      await obs.whenSettled(sameTimeJobId);
      const cmpReceipt = obs.inspect({ name: 'job.status', jobId: sameTimeJobId });
      expect(cmpReceipt.ok).toBe(true);
      if (!cmpReceipt.ok) throw new Error(cmpReceipt.message);
      expect(cmpReceipt.data).toMatchObject({
        kind: 'rehearsal-comparison',
        status: 'completed',
        renderPath: 'lightweight-warm',
        delivery: 'png',
      });
      expect(releaseCalls.at(-1)?.opts?.keepWarmMs).toBeGreaterThan(0);
      const rehearsalData = cmpReceipt.data.rehearsal as {
        mode: string; contactSheetPath: string; manifestPath: string;
        candidates: Array<{
          id: string; label: string;
          frames: Array<{ path: string; shotTimeMs: number; anomalies: unknown[] }>;
          geometry?: { pixelCapture: boolean };
          diffFromFirst?: { changedLayerIds: string[]; cameraChanged: boolean; pixelDifferingFrames: number };
        }>;
      };
      expect(rehearsalData.mode).toBe('same-time');
      expect(rehearsalData.candidates).toHaveLength(5);
      expect(rehearsalData.candidates[1]!.diffFromFirst!.cameraChanged).toBe(true);
      expect(rehearsalData.candidates[1]!.diffFromFirst!.pixelDifferingFrames).toBe(3);
      expect(rehearsalData.candidates[0]!.geometry?.pixelCapture).toBe(false);
      const contactSheetHtml = await readFile(rehearsalData.contactSheetPath, 'utf8');
      expect(contactSheetHtml).toContain('A-轻回头');
      expect(contactSheetHtml).toContain('D-角色甲惊跳回头+表情');
      expect(JSON.parse(await readFile(rehearsalData.manifestPath, 'utf8')).candidates).toHaveLength(5);

      // 2b. Independent performance beats mode + verify ObservationMediaCache hit!
      const beatJobId = randomUUID();
      const beatStart = obs.requestRehearsalComparison({
        jobId: beatJobId, setId, goal: '独立节拍比较',
        shotId: IDS.shot, projectRoot: root, projectId: project.id, instanceId: session.instanceId,
        revision: initial.revision, baseRevision: initial.revision,
        candidates: (observeReady.data.candidates as Parameters<typeof obs.requestRehearsalComparison>[0]['candidates']).slice(0, 2),
        perCandidateSamples: [
          { candidateId: candidates[0]!.id, samples: { kind: 'times', timesMs: [250, 500] }, beatLabels: ['回头', '落位'] },
          { candidateId: candidates[1]!.id, samples: { kind: 'times', timesMs: [250, 375] }, beatLabels: ['急退', '落位'] },
        ],
        output: { width: 320, height: 180 },
      });
      expect(beatStart.ok).toBe(true);
      await obs.whenSettled(beatJobId);
      const beatReceipt = obs.inspect({ name: 'job.status', jobId: beatJobId });
      expect(beatReceipt.ok && beatReceipt.data).toMatchObject({
        status: 'completed',
        renderPath: 'lightweight-warm',
        mediaCache: { hits: expect.any(Number), misses: 0 },
      });
      const beatRehearsal = (beatReceipt.ok ? beatReceipt.data.rehearsal : null) as {
        mode: string; candidates: Array<{ frames: Array<{ beatLabel?: string; shotTimeMs: number }> }>;
      };
      expect(beatRehearsal.mode).toBe('independent-beats');
      expect(beatRehearsal.candidates[0]!.frames.map(f => f.beatLabel)).toEqual(['回头', '落位']);
      expect(beatRehearsal.candidates[1]!.frames.map(f => f.beatLabel)).toEqual(['急退', '落位']);
      expect(beatRehearsal.candidates[1]).toMatchObject({ diffFromFirst: {
        pairs: [{ firstTimeMs: 500, candidateTimeMs: 375, beatLabel: '落位' }],
        unpairedFirstTimesMs: [250], unpairedCandidateTimesMs: [250], pixelComparedFrames: 1,
      } });

      const milestoneId = randomUUID();
      const readyCandidates = (observeReady.data.candidates as Parameters<typeof obs.requestRehearsalComparison>[0]['candidates']).slice(0, 2);
      const short = readyCandidates[1]!;
      const shortDuration = 851;
      const milestoneStart = obs.requestRehearsalComparison({
        jobId: milestoneId, setId, goal: '共同里程碑', shotId: IDS.shot, projectRoot: root,
        projectId: project.id, instanceId: session.instanceId, revision: initial.revision, baseRevision: initial.revision,
        candidates: [readyCandidates[0]!, { ...short, project: { ...short.project,
          shots: short.project.shots.map(shot => shot.id === IDS.shot ? { ...shot, durationMs: shortDuration } : shot),
        } }],
        samples: { kind: 'milestones', limit: 3 }, delivery: 'geometry',
      });
      expect(milestoneStart.ok).toBe(true);
      if (!milestoneStart.ok) throw new Error(milestoneStart.message);
      const milestone = milestoneStart.data.rehearsal as {
        candidates: Array<{ geometry: { samples: { shotTimeMs: number }[] } }>;
      };
      const timesA = milestone.candidates[0]!.geometry.samples.map(sample => sample.shotTimeMs);
      expect(milestone.candidates[1]!.geometry.samples.map(sample => sample.shotTimeMs)).toEqual(timesA);
      expect(timesA).toHaveLength(3);
      expect(timesA.every(timeMs => timeMs < shortDuration)).toBe(true);
      expect(milestone.candidates[1]).toMatchObject({ durationMs: shortDuration, diffFromFirst: { pixelComparedFrames: 0 } });

      // 3. Combine D (Char A reaction + expression) + B (Char B step-back + camera + SFX) using scope + retime!
      const [, candB, candC, candD, candE] = candidates;
      const conflictCheck = run({
        kind: 'combine', setId, label: 'D+C冲突检测',
        picks: [
          { candidateId: candD!.id, scope: { layerIds: [IDS.layerChar] } },
          { candidateId: candC!.id, scope: { layerIds: [IDS.layerChar] } },
        ],
      });
      expect(conflictCheck.ok && conflictCheck.data.status).toBe('conflict');
      expect(conflictCheck.ok && (conflictCheck.data.conflictDetails as unknown[]).length).toBeGreaterThan(0);

      // 3b. Explicit resolution & skip-conflicts let non-conflicting changes proceed.
      const firstConflictPath = (conflictCheck.ok ? (conflictCheck.data.conflicts as unknown[][])[0] : [])!;
      const resolvedCombine = run({
        kind: 'combine', setId, label: 'D优先消解冲突',
        picks: [
          { candidateId: candD!.id, scope: { layerIds: [IDS.layerChar] } },
          { candidateId: candC!.id, scope: { layerIds: [IDS.layerChar, layerBId] } },
        ],
        conflictPolicy: 'skip-conflicts',
        resolutions: [{ path: firstConflictPath, winnerCandidateId: candD!.id }],
      });
      expect(resolvedCombine.ok).toBe(true);
      if (!resolvedCombine.ok) throw new Error(resolvedCombine.message);
      expect((resolvedCombine.data.resolvedConflicts as unknown[]).length).toBe(1);
      expect(resolvedCombine.data.appliedCount as number).toBeGreaterThan(0);

      const mergedDB = run({
        kind: 'combine', setId, label: 'D+B择优合成',
        picks: [
          { candidateId: candD!.id, scope: { layerIds: [IDS.layerChar] } },
          {
            candidateId: candB!.id,
            scope: { collections: ['layers', 'camera', 'audioClips'] },
            retime: { offsetMs: 125, transitionEasing: 'ease-out' },
          },
        ],
      });
      if (!mergedDB.ok) throw new Error(mergedDB.message);
      const mergedId = (mergedDB.data.candidate as { id: string }).id;

      // 4. Extract unused candidate E into native reusable motion preset + recipe without polluting Shot!
      const extracted = run({
        kind: 'extract-motion', setId, candidateId: candE!.id, expectedRevision: initial.revision,
        shotId: IDS.shot, layerId: IDS.layerChar, title: '未采用夸张受惊', startMs: 0, endMs: 500,
      });
      expect(extracted.ok && extracted.data.status).toBe('extracted');
      const afterExtract = editorProjectStore.getSnapshot()!;
      expect(afterExtract.project.shots).toEqual(initial.project.shots);

      // 5. Confirm merged D+B into formal Project in ONE undoable History entry.
      const confirmed = run({
        kind: 'confirm', setId, candidateId: mergedId, expectedRevision: afterExtract.revision,
      });
      expect(confirmed.ok && confirmed.data).toMatchObject({ status: 'confirmed', changed: true });
      const committed = editorProjectStore.getSnapshot()!;
      expect(committed.project.shots[0]!.camera?.mode).toBe('manual');
      expect(committed.project.shots[0]!.camera?.keys).toContainEqual(expect.objectContaining({ timeMs: 500, zoom: 1.25 }));
      expect(committed.project.shots[0]!.layers.find(layer => layer.id === layerBId)?.shotMotion?.tracks[0]?.keys)
        .toEqual(expect.arrayContaining([expect.objectContaining({ timeMs: 0 }), expect.objectContaining({ timeMs: 375, value: 140 })]));
      expect(committed.project.shots[0]!.audioClips).toHaveLength(1);
      expect(committed.project.shots[0]!.audioClips[0]!.startMs).toBe(375); // 250 + 125ms retime!
      expect(committed.project.shots[0]!.timelineEvents.some(e => e.type === 'flip' && e.flipped)).toBe(true);
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project).toEqual(afterExtract.project);
      expect(editorProjectStore.redo()).toBe(true);

      // 6. Shared definition isolation: requires explicit authorization to confirm!
      const sharedStart = run({
        kind: 'start', expectedRevision: editorProjectStore.getSnapshot()!.revision,
        goal: '隔离排练角色共享改名', shotIds: [IDS.shot], allowSharedDefinitions: true,
        variants: [{
          label: '共享改名',
          operations: [{ name: 'character.definition.edit', characterId: IDS.character, edit: { kind: 'rename', name: '受惊主角' } }],
        }],
      });
      expect(sharedStart.ok).toBe(true);
      if (!sharedStart.ok) throw new Error(sharedStart.message);
      const sharedSetId = sharedStart.data.setId as string;
      const sharedCand = (sharedStart.data.candidates as Array<{ id: string; sharedImpact?: { affectedShotIds: string[] } }>)[0]!;
      expect(sharedCand.sharedImpact?.affectedShotIds).toContain(IDS.shot);
      const unauth = run({
        kind: 'confirm', setId: sharedSetId, candidateId: sharedCand.id,
        expectedRevision: editorProjectStore.getSnapshot()!.revision,
      });
      expect(unauth.ok && unauth.data.status).toBe('authorization-required');
      expect(editorProjectStore.getSnapshot()!.project.characters.find(c => c.id === IDS.character)?.name).not.toBe('受惊主角');
      const auth = run({
        kind: 'confirm', setId: sharedSetId, candidateId: sharedCand.id,
        expectedRevision: editorProjectStore.getSnapshot()!.revision,
        authorizeSharedImpact: true,
      });
      expect(auth.ok && auth.data).toMatchObject({ status: 'confirmed', changed: true });
      expect(editorProjectStore.getSnapshot()!.project.characters.find(c => c.id === IDS.character)?.name).toBe('受惊主角');
    } finally {
      await rm(tempBase, { recursive: true, force: true });
    }
  });

  it('produces structured capability cards across image, audio, and inspected FLA candidates without hashing unselected files', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-casting-cards-'));
    try {
      await writeFile(path.join(dir, 'hero.fla'), Buffer.from('PK\x03\x04fake-fla'));
      const flaJobId = randomUUID();
      const result = await previewDesktopLibrary(
        {
          name: 'library.preview',
          candidates: [{ root: dir, relativePath: 'hero.fla', flaJobId }],
        },
        undefined,
        new AbortController().signal,
        undefined,
        {
          castingEvidence: id => id === flaJobId ? {
            symbolCount: 4, bitmapCount: 2, soundCount: 1, videoCount: 0,
            authoredTweens: 'unsupported', editableParts: 'unverified', renderedFrameSequence: 'unverified',
            sourceSha256: 'a'.repeat(64),
          } : null,
        },
      );
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      const [item] = result.data.results as Array<Record<string, unknown>>;
      expect(item).toMatchObject({
        status: 'ready',
        flaSummary: { flaJobId, symbolCount: 4, bitmapCount: 2, soundCount: 1, videoCount: 0 },
        capability: {
          image: 'supported',
          audio: 'supported',
          flaContents: 'supported',
          symbolContents: 'supported',
          authoredTweens: 'unsupported',
          editableParts: 'unverified',
          independentRig: 'unverified',
          motionAndAssembly: 'unverified',
          directImport: 'unverified',
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('wires rehearsal.observe, busy geometry fallback, lightweight cache/cancel, and independent confirm observeAfter over the authenticated socket', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-loop1-socket-'));
    const root = path.join(dir, 'scene.pandastage');
    const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
    let holdRender: (() => void) | undefined;
    let renderStarted: (() => void) | undefined;
    const fakeRenderer: FrameRenderer = {
      loadProbe: vi.fn(),
      loadFormal: vi.fn(async (req: ExportLoadFormalRequest) => ({ jobId: req.jobId, acknowledged: true as const })),
      renderFrame: vi.fn(async (req) => {
        renderStarted?.();
        if (holdRender) await new Promise<void>(resolve => { const prev = holdRender; holdRender = () => { prev?.(); resolve(); }; });
        return {
          jobId: req.jobId, frameIndex: req.frameIndex, timeMs: req.timeMs,
          shotId: req.shotId, shotLocalTimeMs: req.shotLocalTimeMs,
          width: 320, height: 180, pngBytes: fakePngForFrame(req.jobId, req.shotLocalTimeMs ?? req.timeMs),
        };
      }),
      cancelJob: vi.fn(() => true),
      prepareJob: vi.fn(async () => undefined),
      releaseJob: vi.fn(),
    };

    try {
      await mkdir(root, { recursive: true });
      const base = buildProject();
      const fixturePath = 'tests/fixtures/assets/熊猫 图片.png';
      const fixturePng = await readFile(fixturePath);
      const fixtureSha = createHash('sha256').update(fixturePng).digest('hex');
      const fixtureInfo = await new MediaInspectionService().inspect(fixturePath, 'image/png');
      const normalizedAssets = base.assets.map(asset => {
        const rel = asset.relativePath.startsWith('assets/') ? asset.relativePath : `assets/${asset.relativePath}`;
        return asset.kind === 'image'
          ? { ...asset, relativePath: rel, sha256: fixtureSha, width: fixtureInfo.width, height: fixtureInfo.height }
          : { ...asset, relativePath: rel };
      });
      for (const asset of normalizedAssets) {
        if (asset.kind === 'image') {
          const target = path.join(root, asset.relativePath);
          await mkdir(path.dirname(target), { recursive: true });
          await copyFile(fixturePath, target);
        }
      }
      const project = ProjectSchema.parse({
        ...base,
        assets: normalizedAssets,
        shots: base.shots.map(shot => ({
          ...shot,
          durationMs: 2000,
          layers: shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, depth: 0 } : layer),
        })),
      });
      editorProjectStore.open(root, project);
      const instanceId = editorProjectStore.getProjectInstanceId()!;
      const exporter = new ExportService(fakeRenderer, new FileSystemService(dir));
      const obs = createDesktopFrameObservationJobs(
        exporter,
        r => (r === root ? { ...editorProjectStore.getSnapshot()!, openInstanceId: instanceId } : null),
        dir,
      );

      const senderFrame = { routingId: 5 };
      const sender = {
        id: 22, mainFrame: senderFrame, isLoadingMainFrame: () => false,
        send: (_channel: string, raw: unknown) => {
          const request = DesktopAutomationRendererRequestSchema.parse(raw);
          const result = executeDesktopAutomation(request, () => true);
          if (result.ok && request.command.name === 'query') {
            result.data.desktopAvailability = {
              hasProject: true, dirty: false, paused: false, busy: false,
              navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
            };
          }
          ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
        },
      };
      const close = await startDesktopAutomation({
        ipcMain: ipc as unknown as IpcMain, cliFile: 'panda-live.cjs', userData: dir, appVersion: 'test',
        frameObservation: obs,
        getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow,
      });

      try {
        const files = await readdir(dir);
        const sessionFile = files.find(f => f.startsWith('desktop-automation-') && f.endsWith('.json'))!;
        const send = await desktopAutomationSocket(path.join(dir, sessionFile));
        const call = async ({ name, ...params }: { name: string } & Record<string, unknown>) =>
          send(name, params).catch((error: { stdout?: string }) => {
            if (error.stdout) return JSON.parse(error.stdout);
            throw error;
          });
        const info = await call({ name: 'session.info' });
        if (!info.ok) throw new Error(info.message);
        const session = { sessionId: info.data.sessionId as string, projectId: project.id, instanceId };
        const rev0 = editorProjectStore.getSnapshot()!.revision;

        // 1. Lightweight observe.frames: miss -> hit -> cancel while busy -> geometry degrades cleanly.
        const light1 = randomUUID();
        expect((await call({
          name: 'observe.frames', session, expectedRevision: rev0, shotId: IDS.shot, jobId: light1,
          samples: { kind: 'times', timesMs: [0] }, mode: 'lightweight', output: { width: 320, height: 180 },
        })).ok).toBe(true);
        await obs.whenSettled(light1);
        const light1Status = await call({ name: 'job.status', jobId: light1 });
        expect(light1Status.ok && light1Status.data).toMatchObject({
          status: 'completed', renderPath: 'lightweight-warm', mediaCache: { hits: 0 },
        });

        const light2 = randomUUID();
        expect((await call({
          name: 'observe.frames', session, expectedRevision: rev0, shotId: IDS.shot, jobId: light2,
          samples: { kind: 'times', timesMs: [250] }, mode: 'lightweight', output: { width: 320, height: 180 },
        })).ok).toBe(true);
        await obs.whenSettled(light2);
        const light2Status = await call({ name: 'job.status', jobId: light2 });
        expect(light2Status.ok && light2Status.data).toMatchObject({
          status: 'completed', renderPath: 'lightweight-warm', mediaCache: { misses: 0 },
        });
        expect((light2Status.ok ? (light2Status.data.mediaCache as { hits: number }).hits : 0)).toBeGreaterThan(0);

        // 2. Start rehearsal over socket and observe 2 variants -> verify NO raw Project leaked over socket.
        const start = await call({
          name: 'rehearsal', session,
          action: {
            kind: 'start', expectedRevision: rev0, goal: 'Socket 排练观察', shotIds: [IDS.shot],
            variants: [
              { label: '方案1', operations: [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar, edit: { kind: 'upsert', timeMs: 250, values: { 'transform.offsetX': -80 } } }] },
              { label: '方案2', operations: [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar, edit: { kind: 'upsert', timeMs: 250, values: { 'transform.offsetX': 80 } } }] },
            ],
          },
        });
        if (!start.ok) throw new Error(start.message);
        const setId = start.data.setId as string;
        const cands = start.data.candidates as Array<{ id: string }>;
        const obsJobId = randomUUID();
        const obsStart = await call({
          name: 'rehearsal', session,
          action: {
            kind: 'observe', setId, candidateIds: cands.map(c => c.id), shotId: IDS.shot,
            jobId: obsJobId, expectedRevision: rev0, samples: { kind: 'times', timesMs: [250] },
            output: { width: 320, height: 180 },
          },
        });
        expect(obsStart.ok).toBe(true);
        expect(JSON.stringify(obsStart)).not.toContain('"voiceProfiles"');
        await obs.whenSettled(obsJobId);
        const obsDone = await call({ name: 'job.status', jobId: obsJobId });
        expect(obsDone.ok && obsDone.data).toMatchObject({
          kind: 'rehearsal-comparison', status: 'completed', delivery: 'png',
        });

        // 3. Hold the formal renderer busy: pixel rehearsal.observe returns UNAVAILABLE,
        //    geometry rehearsal.observe degrades cleanly, and confirm with observeAfter STILL commits!
        const renderStartedPromise = new Promise<void>(resolve => { renderStarted = resolve; });
        holdRender = () => undefined;
        const busyJobId = randomUUID();
        expect((await call({
          name: 'observe.frames', session, expectedRevision: rev0, shotId: IDS.shot, jobId: busyJobId,
          samples: { kind: 'times', timesMs: [0] }, mode: 'lightweight', output: { width: 320, height: 180 },
        })).ok).toBe(true);
        await renderStartedPromise;

        const busyPixels = await call({
          name: 'rehearsal', session,
          action: {
            kind: 'observe', setId, candidateIds: [cands[0]!.id], shotId: IDS.shot,
            jobId: randomUUID(), expectedRevision: rev0, samples: { kind: 'times', timesMs: [250] },
          },
        });
        expect(busyPixels).toMatchObject({ ok: false, code: 'UNAVAILABLE' });

        const degradedGeo = await call({
          name: 'rehearsal', session,
          action: {
            kind: 'observe', setId, candidateIds: cands.map(c => c.id), shotId: IDS.shot,
            jobId: randomUUID(), expectedRevision: rev0, samples: { kind: 'times', timesMs: [250] },
            delivery: 'geometry',
          },
        });
        expect(degradedGeo.ok && degradedGeo.data).toMatchObject({
          kind: 'rehearsal-comparison', status: 'completed', delivery: 'geometry', renderPath: 'geometry',
        });

        const confirmWithBusyObs = await call({
          name: 'rehearsal', session,
          action: {
            kind: 'confirm', setId, candidateId: cands[0]!.id, expectedRevision: rev0,
            observeAfter: {
              shotId: IDS.shot, jobId: randomUUID(), samples: { kind: 'times', timesMs: [250] }, mode: 'lightweight',
            },
          },
        });
        expect(confirmWithBusyObs.ok && confirmWithBusyObs.data).toMatchObject({
          status: 'confirmed',
          changed: true,
          observationAfter: { status: 'failed', code: 'UNAVAILABLE' },
        });
        expect(editorProjectStore.getSnapshot()!.revision).toBe(rev0 + 1);

        // Cancel the held observation cleanly.
        const cancelled = await call({ name: 'job.cancel', jobId: busyJobId });
        expect(cancelled.ok && cancelled.data.accepted).toBe(true);
        const releaseHold = holdRender;
        holdRender = undefined;
        releaseHold?.();
        await obs.whenSettled(busyJobId);
        expect((await call({ name: 'job.status', jobId: busyJobId }))).toMatchObject({
          ok: true, data: { status: 'cancelled' },
        });
      } finally {
        close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
