import { describe, expect, it } from 'vitest';
import {
  exportFrameRenderToken,
  isExactExportFrameDrawn,
  isExactExportFrameReady,
  isOutgoingExportFrameReady,
  readExportStageReadiness,
} from '../../src/export-renderer/export-frame-readiness';
import type { ExportRenderFrameRequest } from '../../src/shared/export-types';

const requestA: ExportRenderFrameRequest = {
  jobId: '57100000-0000-4000-8000-000000000901',
  frameIndex: 11,
  timeMs: 458,
};
const requestB: ExportRenderFrameRequest = {
  ...requestA,
  frameIndex: 12,
  timeMs: 500,
};

describe('hidden Export exact frame readiness', () => {
  it('captures the outgoing dissolve image at its own Shot time on the same output frame', () => {
    const request = { ...requestB, frameIndex: 255, timeMs: 10_625,
      shotId: '50000000-0000-4000-8000-000000000020', shotLocalTimeMs: 39 };
    const outgoing = { shotId: '50000000-0000-4000-8000-000000000019', timeMs: 5_081 };
    const stage = {
      stageReady: true, stageError: false, stageShotId: outgoing.shotId, stageTimeMs: outgoing.timeMs,
      renderToken: exportFrameRenderToken(request), drawnRenderToken: exportFrameRenderToken(request),
    };
    expect(isExactExportFrameReady(stage, request)).toBe(false);
    expect(isOutgoingExportFrameReady(stage, request, outgoing, 'explicit-sync')).toBe(true);
    const ready = (change: Partial<typeof stage>) =>
      isOutgoingExportFrameReady({ ...stage, ...change }, request, outgoing, 'explicit-sync');
    expect(ready({ stageShotId: request.shotId })).toBe(false);
    expect(ready({ stageTimeMs: request.shotLocalTimeMs })).toBe(false);
    expect(ready({ renderToken: exportFrameRenderToken(requestA) })).toBe(false);
    expect(ready({ drawnRenderToken: exportFrameRenderToken(requestA) })).toBe(false);
  });

  it('does not capture drawable fallback A and captures only committed requested frame B', () => {
    const sentFrames: ExportRenderFrameRequest[] = [];
    const tryCapture = (stage: ReturnType<typeof readExportStageReadiness>) => {
      if (isExactExportFrameReady(stage, requestB)) {
        sentFrames.push(requestB);
      }
    };

    // Frame A remains drawable while B is pending, but it is not an exact B
    // readiness signal and therefore cannot cross the hidden Export seam.
    tryCapture({
      stageReady: false,
      stageError: false,
      stageTimeMs: requestA.timeMs,
      stageShotId: null,
      renderToken: exportFrameRenderToken(requestA),
    });
    expect(sentFrames).toEqual([]);

    // Even a stale ready callback for A cannot capture B when both frames
    // happen to have the same time; the render token identifies the request.
    tryCapture({
      stageReady: true,
      stageError: false,
      stageTimeMs: requestB.timeMs,
      stageShotId: null,
      renderToken: exportFrameRenderToken(requestA),
    });
    expect(sentFrames).toEqual([]);

    // Only after B commits may the hidden renderer send B.
    tryCapture({
      stageReady: true,
      stageError: false,
      stageTimeMs: requestB.timeMs,
      stageShotId: null,
      renderToken: exportFrameRenderToken(requestB),
    });
    expect(sentFrames).toEqual([requestB]);
  });

  it('reads the Stage DOM contract without treating fallback time as readiness', () => {
    const stage = {
      dataset: {
        stageReady: 'false',
        stageError: 'false',
        stageTime: String(requestA.timeMs),
        stageRenderToken: exportFrameRenderToken(requestA),
      },
    } as unknown as HTMLElement;

    expect(isExactExportFrameReady(readExportStageReadiness(stage), requestB)).toBe(
      false,
    );
  });

  it('rejects an exact-looking frame when Stage reports an explicit error', () => {
    expect(
      isExactExportFrameReady(
        {
          stageReady: true,
          stageError: true,
          stageTimeMs: requestB.timeMs,
        stageShotId: null,
          renderToken: exportFrameRenderToken(requestB),
        },
        requestB,
      ),
    ).toBe(false);
  });

  it('requires a completed draw for the exact request before synchronous capture', () => {
    const exactReady = {
      stageReady: true,
      stageError: false,
      stageTimeMs: requestB.timeMs,
      stageShotId: null,
      renderToken: exportFrameRenderToken(requestB),
      drawnRenderToken: exportFrameRenderToken(requestA),
    };
    expect(isExactExportFrameDrawn(exactReady, requestB)).toBe(false);
    expect(
      isExactExportFrameDrawn(
        { ...exactReady, drawnRenderToken: exportFrameRenderToken(requestB) },
        requestB,
      ),
    ).toBe(true);
  });

  it('rejects a ready frame from the preceding Shot even at the same local time', () => {
    const previousShotId = '50000000-0000-4000-8000-000000000001';
    const nextShotId = '50000000-0000-4000-8000-000000000002';
    const request: ExportRenderFrameRequest = {
      ...requestB,
      timeMs: 2_001,
      shotId: nextShotId,
      shotLocalTimeMs: 1,
    };
    const previousShotReadiness = {
      stageReady: true,
      stageError: false,
      stageTimeMs: 1,
      stageShotId: previousShotId,
      renderToken: exportFrameRenderToken(request),
    };

    expect(isExactExportFrameReady(previousShotReadiness, request)).toBe(false);
    expect(
      isExactExportFrameReady(
        { ...previousShotReadiness, stageShotId: nextShotId },
        request,
      ),
    ).toBe(true);
  });
});
