import { IPC_CHANNELS } from '../channels';
import {
  FlaCancelRequestSchema,
  FlaCancelResponseSchema,
  FlaInspectRequestSchema,
  FlaInspectionResponseSchema,
  FlaRasterPreviewRequestSchema,
  FlaRasterPreviewResponseSchema,
} from '../../fla-import-api';
import {
  FlaSoundCancelRequestSchema,
  FlaSoundImportRequestSchema,
  FlaSoundPreviewRequestSchema,
  FlaSoundPreviewResponseSchema,
  FlaSoundTimelineImportRequestSchema,
  FlaSoundTimelineImportResponseSchema,
} from '../../fla-sound-api';
import { FlaVideoImportRequestSchema, FlaVideoImportResponseSchema, FlaVideoPreviewRequestSchema, FlaVideoPreviewResponseSchema, FlaVideoPreviewCancelSchema } from '../../fla-video-api';
import { FlaAssetCommitRequestSchema, FlaAssetCommitResponseSchema } from '../../fla-asset-commit-api';
import {
  FlaRenderableTargetCatalogRequestSchema,
  FlaRenderableTargetCatalogResponseSchema,
  FlaStaticSnapshotCancelRequestSchema,
  FlaStaticSnapshotCancelResponseSchema,
  FlaStaticSnapshotCommitRequestSchema,
  FlaStaticSnapshotCommitResponseSchema,
  FlaStaticSnapshotPreviewRequestSchema,
  FlaStaticSnapshotPreviewResponseSchema,
} from '../../fla-static-snapshot-api';
import {
  FlaFrameSequenceCancelRequestSchema,
  FlaFrameSequenceCancelResponseSchema,
  FlaFrameSequenceCommitRequestSchema,
  FlaFrameSequenceCommitResponseSchema,
  FlaFrameSequenceRequestSchema,
  FlaFrameSequenceResponseSchema,
} from '../../fla-frame-sequence-api';
import {
  FlaPartInvalidateRequestSchema,
  FlaPartInvalidateResponseSchema,
  FlaPartPreviewCancelRequestSchema,
  FlaPartPreviewCancelResponseSchema,
  FlaPartPreviewRequestSchema,
  FlaPartPreviewResponseSchema,
  FlaPartRefetchRequestSchema,
  FlaPartRefetchResponseSchema,
} from '../../fla-part-preview-api';
import {
  FlaCharacterCreateRequestSchema,
  FlaCharacterCreateResponseSchema,
  FlaCharacterCreateStatusRequestSchema,
  FlaCharacterCreateStatusResponseSchema,
} from '../../fla-character-create-api';
import {
  FlaGraphicInstanceCommitRequestSchema,
  FlaGraphicInstanceCommitResponseSchema,
} from '../../fla-graphic-instance-api';
import { AssetImportResponseSchema } from '../../asset-import-api';
import type { InvokeContract } from '../invoke-contract';

/**
 * FLA import, snapshot, frame-sequence, character and Graphic contracts.
 *
 * These channels carry real sessions, budgets, cancellations and commit
 * receipts, but the transport shape is uniformly `request -> response`; the
 * C01-C services stay the owners of the work behind them.
 */
export const flaInvoke = {
  inspectChoose: {
    channel: IPC_CHANNELS.FLA_INSPECT_CHOOSE,
    request: FlaInspectRequestSchema,
    response: FlaInspectionResponseSchema,
  },
  cancel: {
    channel: IPC_CHANNELS.FLA_CANCEL,
    request: FlaCancelRequestSchema,
    response: FlaCancelResponseSchema,
  },
  previewSound: {
    channel: IPC_CHANNELS.FLA_SOUND_PREVIEW,
    request: FlaSoundPreviewRequestSchema,
    response: FlaSoundPreviewResponseSchema,
  },
  cancelSoundPreview: {
    channel: IPC_CHANNELS.FLA_SOUND_CANCEL,
    request: FlaSoundCancelRequestSchema,
    response: FlaCancelResponseSchema,
  },
  importSound: {
    channel: IPC_CHANNELS.FLA_SOUND_IMPORT,
    request: FlaSoundImportRequestSchema,
    response: AssetImportResponseSchema,
  },
  importSceneSoundTimeline: {
    channel: IPC_CHANNELS.FLA_SOUND_IMPORT_TIMELINE,
    request: FlaSoundTimelineImportRequestSchema,
    response: FlaSoundTimelineImportResponseSchema,
  },
  previewVideo: {
    channel: IPC_CHANNELS.FLA_VIDEO_PREVIEW,
    request: FlaVideoPreviewRequestSchema,
    response: FlaVideoPreviewResponseSchema,
  },
  cancelVideoPreview: {
    channel: IPC_CHANNELS.FLA_VIDEO_PREVIEW_CANCEL,
    request: FlaVideoPreviewCancelSchema,
    response: FlaCancelResponseSchema,
  },
  importVideo: {
    channel: IPC_CHANNELS.FLA_VIDEO_IMPORT,
    request: FlaVideoImportRequestSchema,
    response: FlaVideoImportResponseSchema,
  },
  previewRaster: {
    channel: IPC_CHANNELS.FLA_PREVIEW_RASTER,
    request: FlaRasterPreviewRequestSchema,
    response: FlaRasterPreviewResponseSchema,
  },
  commitSelected: {
    channel: IPC_CHANNELS.FLA_COMMIT_SELECTED,
    request: FlaAssetCommitRequestSchema,
    response: FlaAssetCommitResponseSchema,
  },
  staticSnapshotCatalog: {
    channel: IPC_CHANNELS.FLA_SNAPSHOT_CATALOG,
    request: FlaRenderableTargetCatalogRequestSchema,
    response: FlaRenderableTargetCatalogResponseSchema,
  },
  staticSnapshotPreview: {
    channel: IPC_CHANNELS.FLA_SNAPSHOT_PREVIEW,
    request: FlaStaticSnapshotPreviewRequestSchema,
    response: FlaStaticSnapshotPreviewResponseSchema,
  },
  staticSnapshotCommit: {
    channel: IPC_CHANNELS.FLA_SNAPSHOT_COMMIT,
    request: FlaStaticSnapshotCommitRequestSchema,
    response: FlaStaticSnapshotCommitResponseSchema,
  },
  staticSnapshotCancel: {
    channel: IPC_CHANNELS.FLA_SNAPSHOT_CANCEL,
    request: FlaStaticSnapshotCancelRequestSchema,
    response: FlaStaticSnapshotCancelResponseSchema,
  },
  partPreview: {
    channel: IPC_CHANNELS.FLA_PART_PREVIEW,
    request: FlaPartPreviewRequestSchema,
    response: FlaPartPreviewResponseSchema,
  },
  partPreviewCancel: {
    channel: IPC_CHANNELS.FLA_PART_PREVIEW_CANCEL,
    request: FlaPartPreviewCancelRequestSchema,
    response: FlaPartPreviewCancelResponseSchema,
  },
  partRefetch: {
    channel: IPC_CHANNELS.FLA_PART_REFETCH,
    request: FlaPartRefetchRequestSchema,
    response: FlaPartRefetchResponseSchema,
  },
  partInvalidate: {
    channel: IPC_CHANNELS.FLA_PART_INVALIDATE,
    request: FlaPartInvalidateRequestSchema,
    response: FlaPartInvalidateResponseSchema,
  },
  createCharacterFromParts: {
    channel: IPC_CHANNELS.FLA_CHARACTER_CREATE,
    request: FlaCharacterCreateRequestSchema,
    response: FlaCharacterCreateResponseSchema,
  },
  getCharacterCreateStatus: {
    channel: IPC_CHANNELS.FLA_CHARACTER_CREATE_STATUS,
    request: FlaCharacterCreateStatusRequestSchema,
    response: FlaCharacterCreateStatusResponseSchema,
  },
  frameSequenceRender: {
    channel: IPC_CHANNELS.FLA_FRAME_SEQUENCE_RENDER,
    request: FlaFrameSequenceRequestSchema,
    response: FlaFrameSequenceResponseSchema,
  },
  frameSequenceCancel: {
    channel: IPC_CHANNELS.FLA_FRAME_SEQUENCE_CANCEL,
    request: FlaFrameSequenceCancelRequestSchema,
    response: FlaFrameSequenceCancelResponseSchema,
  },
  frameSequenceCommit: {
    channel: IPC_CHANNELS.FLA_FRAME_SEQUENCE_COMMIT,
    request: FlaFrameSequenceCommitRequestSchema,
    response: FlaFrameSequenceCommitResponseSchema,
  },
  commitGraphicInstance: {
    channel: IPC_CHANNELS.FLA_GRAPHIC_INSTANCE_COMMIT,
    request: FlaGraphicInstanceCommitRequestSchema,
    response: FlaGraphicInstanceCommitResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
