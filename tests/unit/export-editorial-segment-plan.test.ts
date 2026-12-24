import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ProjectSchema } from '../../src/domain';
import { planEditorialSegmentQualification } from '../../src/main/services/export-editorial-segment-plan';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION, ExportRenderSettingsSchema } from '../../src/shared/export-output-profile';
import { ExportReuseEstimateSchema } from '../../src/shared/export-production-check';
import { iterateScopedExportFrames } from '../../src/shared/export-types';
import { mapProjectTime } from '../../src/domain/selectors/projectTime';
import { buildProject } from './domain/testProject';

it('qualifies exact global output samples across repeated source, reverse trim and transition, without authorizing reuse', async () => {
  const base = buildProject(), sequenceId = randomUUID();
  const shot = { ...base.shots[0]!, durationMs: 4000, dialogues: [], audioClips: [], timelineEvents: [],
    layers: base.shots[0]!.layers.filter(layer => layer.source.kind === 'asset') };
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const project = ProjectSchema.parse({ ...base, shots: [shot], activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: 'Test sequence', occurrences: [
      { id: ids[0], shotId: shot.id, sourceInMs: 17, sourceOutMs: 1111 },
      { id: ids[1], shotId: shot.id, sourceInMs: 31, sourceOutMs: 1511, reverse: true, rate: 1.25,
        transitionIn: { kind: 'dissolve', durationMs: 301 } },
      { id: ids[2], shotId: shot.id, sourceInMs: 17, sourceOutMs: 1111 },
    ] }] });
  const scope = { kind: 'sequence', sequenceId } as const;
  const candidate = { project, projectId: project.id, projectRoot: '/test', dirtyAtCapture: false,
    cameraMode: 'static', scope, renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, fps: 24 }, 'mp4'),
    mediaManifest: project.assets.filter(asset => asset.kind === 'image').map(asset =>
      ({ kind: 'image', assetId: asset.id, mimeType: asset.mimeType, sha256: 'a'.repeat(64) })),
  } as unknown as FrozenExportInput['candidate'];
  const plan = async (input = candidate) => {
    const result = await planEditorialSegmentQualification(input, 'renderer', 'encoder', 'fonts');
    if (result?.status !== 'planned') throw new Error(JSON.stringify(result));
    expect(ExportReuseEstimateSchema.safeParse({ status: 'unavailable', reason: 'no-segment-plan', editorialPlan: result }).success).toBe(true);
    return result;
  };
  const result = await plan();
  const frames = [...iterateScopedExportFrames(project, scope, 24)];
  expect(result.totalFrames).toBe(frames.length);
  expect(result.rows.flatMap(row => frames.slice(row.fromFrame, row.endFrameExclusive))).toEqual(frames);
  expect(result.rows.map(row => row.occurrenceId)).toEqual([ids[0], ids[1], ids[1], ids[2]]);
  for (const row of result.rows) {
    expect(row.firstSourceMs).toBe(frames[row.fromFrame]!.shotLocalTimeMs);
    expect(row.lastSourceMs).toBe(frames[row.endFrameExclusive - 1]!.shotLocalTimeMs);
    expect(row.reason).toBe('editorial-route-unverified');
  }
  const blend = result.rows[1]!;
  expect(blend.outgoingOccurrenceId).toBe(ids[0]);
  expect(blend.reverse).toBe(true);
  expect(blend.firstSourceMs).toBeGreaterThan(blend.lastSourceMs);
  expect(mapProjectTime(project, frames[blend.fromFrame]!.sourceTimeMs!).transition?.outgoingOccurrenceId).toBe(ids[0]);
  expect(result.rows[0]!.dependencyKey).not.toBe(result.rows[3]!.dependencyKey);
  const resized = await plan({ ...candidate, renderSettings: ExportRenderSettingsSchema.parse({ ...candidate.renderSettings, width: candidate.renderSettings.width + 2 }) });
  expect(resized.rows[0]!.dependencyKey).not.toBe(result.rows[0]!.dependencyKey);
  const changed = structuredClone(candidate);
  changed.mediaManifest[0]!.sha256 = 'b'.repeat(64);
  expect((await plan(changed)).rows[1]!.dependencyKey).not.toBe(blend.dependencyKey);
  const neverRender = async () => { throw new Error('preflight must not render'); };
  const service = new ExportService({ loadProbe: neverRender, loadFormal: neverRender, renderFrame: neverRender, cancelJob: () => false } satisfies FrameRenderer,
    new FileSystemService('/test/never-written'));
  const receipt = await service.estimateReuse(candidate);
  expect(receipt).toMatchObject({ status: 'unavailable', editorialPlan: { status: 'planned', totalFrames: frames.length,
    rows: result.rows.map(row => ({ fromFrame: row.fromFrame, endFrameExclusive: row.endFrameExclusive,
      eligibility: 'not-eligible', reason: 'missing-route-identity' })) } });
  const unverified = await plan({ ...candidate, dirtyAtCapture: true });
  expect(unverified.rows.every(row => row.eligibility === 'not-eligible' && !row.dependencyKey)).toBe(true);
});
