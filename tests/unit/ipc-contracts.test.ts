import { describe, expect, it } from 'vitest';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import {
  AppPingRequestSchema,
  AppPingResponseSchema,
  HiddenReadyRequestSchema,
  HiddenReadyResponseSchema,
} from '../../src/shared/ipc/contracts';
import {
  ExportCancelRequestSchema,
  ExportJobUpdateSchema,
  ExportRevealOutputRequestSchema,
  FullProbeExportRequestSchema,
} from '../../src/shared/export-types';
import {
  AssetCanvasImageReadRequestSchema,
  AssetCanvasImageReadResponseSchema,
  CANVAS_IMAGE_MAX_BYTES,
} from '../../src/shared/asset-canvas-image-api';
import {
  AssetPreviewAudioInfoResponseSchema,
  AssetPreviewAudioReadRequestSchema,
  AssetPreviewAudioReadResponseSchema,
  ASSET_PREVIEW_AUDIO_MAX_BYTES,
} from '../../src/shared/asset-preview-audio-api';
import {
  NativeCloseSyncRequestSchema,
  NativeCloseSyncResponseSchema,
} from '../../src/shared/native-close-sync';
import {
  RecoveryDiscardResponseSchema,
  RecoverySelectionRequestSchema,
} from '../../src/shared/recovery-api';

describe('IPC channel registry', () => {
  it('requests recovery only by export job ID, never by caller-supplied path', () => {
    const jobId = '20000000-0000-4000-8000-000000000001';
    expect(ExportRevealOutputRequestSchema.safeParse({ jobId, openRecovery: true }).success).toBe(true);
    expect(ExportRevealOutputRequestSchema.safeParse({ jobId, openRecovery: true, path: '/other' }).success).toBe(false);
    expect(ExportRevealOutputRequestSchema.safeParse({ jobId, openRecovery: true, openFile: true }).success).toBe(false);
  });

  it('keeps every channel unique and namespaced', () => {
    const channels = Object.values(IPC_CHANNELS);

    expect(new Set(channels).size).toBe(channels.length);
    expect(channels).toEqual([
      'app:ping',
      'app:editor-modules-loaded',
      'app:editor-services-ready',
      'fla:actor-static-text',
      'arsenal:decode-animated-image',
      'hidden:ready',
      'export:load-probe',
      'export:probe-loaded',
      'export:load-formal',
      'export:formal-loaded',
      'export:render-frame',
      'export:frame-ready',
      'export:frame-failed',
      'export:encode-aac',
      'export:encode-aac-result',
      'export:encode-video-batch',
      'export:video-segment',
      'export:encode-video-batch-result',
      'export:encode-png-batch',
      'export:encode-png-batch-result',
      'export:cancel-render',
      'export:start-formal',
      'export:cancel-job',
      'export:reveal-output',
      'export:job-update',
      'export:resources',
      'export:series-delivery',
      'export:queue',
      'export-preparation:pin-review',
      'export-preparation:probe',
      'export-preparation:select-output',
      'export-preparation:start',
      'export-preparation:cancel',
      'export-preparation:discard',
      'export-preparation:snapshot-status',
      'project:create',
      'project:series-performance',
      'project:series-production',
      'project:create-at',
      'project:save-template',
      'project:save-copy',
      'project:cancel-upgrade',
      'project:inspect-template',
      'project:choose-directory',
      'project:open-folder',
      'project:confirm-switch',
      'project:open',
      'project:save',
      'asset-import:choose',
      'genesis:create-actor',
      'genesis:asset-health',
      'genesis:restore-asset',
      'assets:folder-relink-plan',
      'assets:folder-relink-apply',
      'genesis:plan-visual',
      'genesis:commit-visual',
      'genesis:supplement-shelf',
      'genesis:plan-script',
      'genesis:compare-script',
      'genesis:commit-script',
      'asset-import:dropped',
      'project-resource-library:published',
      'project-resource-library:native',
      'project-resource-import:choose',
      'project-resource-import:visual',
      'project-resource-import:preview',
      'project-resource-import:apply',
      'project-resource-import:appearance-read',
      'project-resource-import:appearance-plan',
      'project-resource-import:appearance-apply',
      'asset-metadata:refresh',
      'asset-metadata:cancel',
      'asset:delete',
      'asset:delete-batch',
      'asset:display-image',
      'asset-thumbnail:read',
      'asset-canvas-image:read',
      'asset-canvas-image:source-changes',
      'asset-preview-audio:read',
      'asset-preview-audio:retake',
      'asset-preview-audio:info',
      'asset-preview-audio:dialogue-recognition',
      'asset-preview-audio:mouth-pose-analysis',
      'asset-preview-audio:mouth-pose-cancel',
      'asset-preview-audio:dialogue-silence',
      'recent-projects:list',
      'recent-projects:open',
      'recent-projects:remove',
      'recent-projects:relocate',
      'recent-projects:cleanup',
      'autosave:track',
      'autosave:update',
      'autosave:update-shots',
      'autosave:stop',
      'autosave:error',
      'native-close:sync-request',
      'native-close:sync-response',
      'recovery:detect',
      'recovery:restore',
      'recovery:ignore',
      'recovery:discard',
      'recovery:copy-protected',
      'recovery:historical-notes',
      'fla:inspect-choose',
      'fla:inspection-started',
      'fla:cancel',
      'fla:preview-raster',
      'fla:sound-preview',
      'fla:sound-cancel',
      'fla:sound-import',
      'fla:sound-import-timeline',
      'fla:video-preview',
      'fla:video-preview-cancel',
      'fla:video-import',
      'fla:commit-selected',
      'fla:worker-ready',
      'fla:worker-start',
      'fla:worker-cancel',
      'fla:worker-progress',
      'fla:worker-result',
      'fla:worker-error',
      'fla:snapshot-catalog',
      'fla:snapshot-preview',
      'fla:snapshot-commit',
      'fla:snapshot-cancel',
      'fla:snapshot-renderer-ready',
      'fla:snapshot-render',
      'fla:snapshot-render-cancel',
      'fla:snapshot-render-result',
      'fla:snapshot-render-error',
      'fla:part-preview',
      'fla:part-preview-cancel',
      'fla:part-refetch',
      'fla:part-invalidate',
      'fla:character-create',
      'fla:character-create-status',
      'fla:frame-sequence-render',
      'fla:frame-sequence-cancel',
      'fla:frame-sequence-commit',
      'fla:frame-sequence-progress',
      'fla:graphic-instance-commit',
      'desktop-automation:rehearsal-audio',
      'desktop-automation:rehearsal-image',
      'desktop-automation:rehearsal',
      'desktop-automation:project-handoff',
      'desktop-automation:status',
      'desktop-automation:request',
      'desktop-automation:rehearsal-observation-control',
      'desktop-automation:rehearsal-playback-tail',
      'desktop-automation:rehearsal-playback-control',
      'desktop-automation:response',
      'desktop-automation:changed',
      'desktop-automation:import',
      'autorig:runtime-status',
      'autorig:import-layered-psd',
      'autorig:prepare-image',
      'autorig:start-image-job',
      'autorig:retry-job',
      'autorig:edit-draft',
      'autorig:inspect-draft',
      'autorig:apply-image',
      'autorig:materialize-split',
      'autorig:replace-split-part',
      'autorig:generate-bitmap-skin',
      'autorig:job-cancel',
    ]);
  });
});

describe('IPC contracts', () => {
  it('validates native-close synchronization request and response payloads', () => {
    expect(
      NativeCloseSyncRequestSchema.parse({ requestId: 'close-1' }),
    ).toEqual({ requestId: 'close-1' });
    expect(
      NativeCloseSyncResponseSchema.parse({
        ok: false,
        requestId: 'close-1',
        error: 'Autosave update failed.',
      }),
    ).toEqual({
      ok: false,
      requestId: 'close-1',
      error: 'Autosave update failed.',
    });
    expect(
      NativeCloseSyncResponseSchema.safeParse({
        ok: true,
        requestId: 'close-1',
        error: 'must not be present',
      }).success,
    ).toBe(false);
  });

  it('validates the strict canvas-image request and response boundary', () => {
    const request = {
      projectRoot: 'C:\\demo.pandastage',
      assetId: '10000000-0000-4000-8000-000000000002',
      sha256: 'a'.repeat(64),
    };
    expect(AssetCanvasImageReadRequestSchema.parse(request)).toEqual(request);
    expect(
      AssetCanvasImageReadRequestSchema.safeParse({
        ...request,
        sourcePath: 'C:\\outside.png',
      }).success,
    ).toBe(false);
    expect(
      AssetCanvasImageReadResponseSchema.safeParse({
        ok: true,
        status: 'ready',
        assetId: request.assetId,
        mimeType: 'image/png',
        width: 2,
        height: 2,
        byteLength: 2,
        bytes: new Uint8Array([1]),
      }).success,
    ).toBe(false);
    expect(CANVAS_IMAGE_MAX_BYTES).toBe(64 * 1024 * 1024);
  });

  it('validates the strict preview-audio request and response boundary', () => {
    const request = {
      projectRoot: 'C:\\demo.pandastage',
      assetId: '10000000-0000-4000-8000-000000000002',
      sha256: 'a'.repeat(64),
    };
    expect(AssetPreviewAudioReadRequestSchema.parse(request)).toEqual(request);
    expect(AssetPreviewAudioReadRequestSchema.parse({ ...request, expectedByteLength: 2 }))
      .toMatchObject({ expectedByteLength: 2 });
    expect(
      AssetPreviewAudioReadRequestSchema.safeParse({
        ...request,
        sourcePath: 'C:\\outside.wav',
      }).success,
    ).toBe(false);
    expect(
      AssetPreviewAudioReadResponseSchema.safeParse({
        ok: true,
        status: 'ready',
        assetId: request.assetId,
        mimeType: 'audio/wav',
        byteLength: 2,
        bytes: new Uint8Array([1]),
      }).success,
    ).toBe(false);
    expect(AssetPreviewAudioInfoResponseSchema.parse({
      ok: true,
      status: 'ready',
      assetId: request.assetId,
      mimeType: 'audio/wav',
      byteLength: 2,
    })).toMatchObject({ ok: true, byteLength: 2 });
    expect(AssetPreviewAudioInfoResponseSchema.safeParse({
      ok: true,
      status: 'ready',
      assetId: request.assetId,
      mimeType: 'audio/wav',
      byteLength: 2,
      bytes: new Uint8Array([1, 2]),
    }).success).toBe(false);
    expect(ASSET_PREVIEW_AUDIO_MAX_BYTES).toBe(64 * 1024 * 1024);
  });

  it('accepts only the empty app ping request', () => {
    expect(AppPingRequestSchema.parse({})).toEqual({});
    expect(AppPingRequestSchema.safeParse({ command: 'fs.read' }).success).toBe(
      false,
    );
  });

  it('validates the pong response', () => {
    expect(
      AppPingResponseSchema.parse({ message: 'pong', receivedAtMs: 123 }),
    ).toEqual({ message: 'pong', receivedAtMs: 123 });
    expect(
      AppPingResponseSchema.safeParse({ message: 'unexpected', receivedAtMs: 123 })
        .success,
    ).toBe(false);
  });

  it('validates both sides of the hidden ready handshake', () => {
    expect(
      HiddenReadyRequestSchema.parse({
        role: 'hidden-renderer',
        loadedAtMs: 456,
      }),
    ).toEqual({ role: 'hidden-renderer', loadedAtMs: 456 });
    expect(
      HiddenReadyResponseSchema.parse({
        acknowledged: true,
        role: 'hidden-renderer',
      }),
    ).toEqual({ acknowledged: true, role: 'hidden-renderer' });
  });

  it('rejects hidden ready payloads with extra capabilities', () => {
    expect(
      HiddenReadyRequestSchema.safeParse({
        role: 'hidden-renderer',
        loadedAtMs: 456,
        execute: 'child_process',
      }).success,
    ).toBe(false);
  });

  it('validates strict full-export, cancellation, and state payloads', () => {
    const jobId = '00000000-0000-4000-8000-000000000000';
    expect(
      FullProbeExportRequestSchema.parse({
        projectDirectory: 'C:\\熊猫 项目',
        audioClips: [
          {
            clipId: '70000000-0000-4000-8000-000000000660',
            assetId: '10000000-0000-4000-8000-000000000660',
            role: 'dialogue',
            sourcePath: 'C:\\熊猫 项目\\音轨.wav',
            startMs: 400,
            endMs: 3_000,
            offsetMs: 0,
            volume: 1,
          },
        ],
        outputPath: 'C:\\熊猫 输出\\成片.mp4',
        durationMs: 3_000,
        fps: 24,
        overwrite: true,
      }).projectDirectory,
    ).toContain('熊猫');
    expect(ExportCancelRequestSchema.parse({ jobId })).toEqual({ jobId });
    expect(
      ExportJobUpdateSchema.parse({
        jobId,
        attemptId: '00000000-0000-4000-8000-000000000001',
        snapshotId: '00000000-0000-4000-8000-000000000002',
        status: 'cancelling',
        phase: 'encoding',
        completedFrames: 72,
        totalFrames: 72,
        error: null,
        originalError: 'original media error',
        cleanupError: 'temporary directory lock',
      }),
    ).toMatchObject({
      status: 'cancelling',
      attemptId: '00000000-0000-4000-8000-000000000001',
      snapshotId: '00000000-0000-4000-8000-000000000002',
      originalError: 'original media error',
      cleanupError: 'temporary directory lock',
    });
    expect(
      ExportJobUpdateSchema.safeParse({
        jobId,
        attemptId: 'not-a-uuid',
        status: 'running',
        phase: 'rendering',
        completedFrames: 0,
        totalFrames: 72,
        error: null,
      }).success,
    ).toBe(false);
    expect(
      ExportCancelRequestSchema.safeParse({ jobId, command: 'taskkill /f' })
        .success,
    ).toBe(false);
  });

  it('validates strict recovery:discard selection and response payloads (#1611 R06)', () => {
    const request = {
      projectRoot: 'C:\\demo.pandastage',
      recoveryFilePath:
        'C:\\demo.pandastage\\recovery\\10000000-0000-4000-8000-000000000001.1796551539397.recovery.json',
    };
    expect(RecoverySelectionRequestSchema.parse(request)).toEqual(request);
    expect(
      RecoverySelectionRequestSchema.safeParse({
        ...request,
        force: true,
      }).success,
    ).toBe(false);
    expect(
      RecoveryDiscardResponseSchema.parse({ ok: true, discarded: true }),
    ).toEqual({ ok: true, discarded: true });
    expect(
      RecoveryDiscardResponseSchema.safeParse({
        ok: true,
        discarded: false,
      }).success,
    ).toBe(false);
  });
});
