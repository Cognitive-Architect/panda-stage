/// <reference types="vite/client" />

import type { ExportPreparationResponse } from '../shared/export-preparation-types';
import type {
  ExportCancelRenderRequest,
  ExportEncodeAacRequest,
  ExportEncodeAacResult,
  ExportEncodeVideoBatchRequest,
  ExportVideoSegmentDelivery,
  ExportEncodeVideoBatchResult,
  PngBatchMessage,
  ExportEncodePngBatchResult,
  ExportFormalLoaded,
  ExportFrameFailed,
  ExportFrameCapture,
  HiddenExportLoadFormalRequest,
  ExportLoadProbeRequest,
  ExportProbeLoaded,
  ExportRenderFrameRequest,
} from '../shared/export-types';
import type {
  FlaWorkerError,
  FlaWorkerProgress,
  FlaWorkerResult,
  FlaWorkerStartRequest,
} from '../shared/fla-import-api';
import type { HiddenReadyResponse } from '../shared/ipc/contracts';
import type { PandaStageBridge } from '../shared/ipc/panda-stage-bridge';

/**
 * Window surface of the renderer.
 *
 * `pandaStage` is the derived bridge type: its methods, arguments and results
 * come from the invoke contracts in `src/shared/ipc/invoke/`, so this file no
 * longer restates roughly two hundred lines of signatures or imports the
 * schemas behind them. The dedicated windows below are separate preload
 * entries with their own capabilities and only reference the domain payload
 * types they actually receive.
 */
declare global {
  interface Window {
    __pandaStageIssue816Acceptance?: {
      lastAttemptId: string | null;
      lastMainResponse: ExportPreparationResponse | null;
      inspect: () => Promise<unknown> | unknown;
      saveCurrentProject: () => Promise<unknown>;
      editUnsavedFixture: (subtitleText?: string) => Promise<unknown> | unknown;
      setExportScenario: (
        scenario: 'baseline' | 'audio' | 'multi-shot' | 'no-background',
      ) => Promise<unknown>;
      reopenSamePath: () => Promise<unknown>;
      prepare: () => Promise<unknown>;
    };
    readonly pandaStagePort: import('../shared/ipc/window-port').WindowPort;
    pandaStage: PandaStageBridge;
    pandaStageFlaParser: {
      ready: () => void;
      onStart: (callback: (request: FlaWorkerStartRequest) => void) => () => void;
      onCancel: (callback: (sessionId: string) => void) => () => void;
      progress: (payload: FlaWorkerProgress) => void;
      result: (payload: FlaWorkerResult) => void;
      error: (payload: FlaWorkerError) => void;
    };
    pandaStageHidden: {
      ready: () => Promise<HiddenReadyResponse>;
      onLoadProbe: (
        callback: (request: ExportLoadProbeRequest) => void,
      ) => () => void;
      onLoadFormal: (
        callback: (request: HiddenExportLoadFormalRequest) => void,
      ) => () => void;
      probeLoaded: (payload: ExportProbeLoaded) => void;
      formalLoaded: (payload: ExportFormalLoaded) => void;
      onRenderFrame: (
        callback: (request: ExportRenderFrameRequest) => void,
      ) => () => void;
      onCancelExport: (
        callback: (request: ExportCancelRenderRequest) => void,
      ) => () => void;
      frameReady: (payload: ExportFrameCapture<HTMLCanvasElement>) => number | Promise<number> | undefined;
      frameFailed: (payload: ExportFrameFailed) => void;
      onEncodeAac?: (callback: (request: ExportEncodeAacRequest) => void) => () => void;
      aacEncoded?: (payload: ExportEncodeAacResult) => void;
      onEncodeVideoBatch?: (callback: (request: ExportEncodeVideoBatchRequest) => void) => () => void;
      videoSegment?: (payload: ExportVideoSegmentDelivery) => Promise<boolean>;
      videoBatchEncoded?: (payload: ExportEncodeVideoBatchResult) => void;
      onEncodePngBatch?: (callback: (request: PngBatchMessage) => void) => () => void;
      pngBatchEncoded?: (payload: ExportEncodePngBatchResult) => void;
    };
  }
}

export {};
