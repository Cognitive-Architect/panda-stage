import { AssetFolderRelinkRequestSchema, AssetFolderRelinkResponseSchema, AssetFolderRelinkApplySchema, AssetFolderRelinkApplyResponseSchema, GenesisHealthRequestSchema, GenesisHealthResponseSchema, GenesisRestoreRequestSchema, GenesisRestoreResponseSchema } from '../../genesis-completion-api';
import { SupplementShelfRequestSchema, SupplementShelfResponseSchema, GenesisVisualPlanRequestSchema, GenesisVisualPlanResponseSchema, GenesisVisualCommitRequestSchema, GenesisVisualCommitResponseSchema } from '../../genesis-visual-api';
import { z } from 'zod';
import { GenesisActorRequestSchema, GenesisActorResponseSchema } from '../../genesis-actor-api';
import { GenesisScriptCommitRequestSchema, GenesisScriptCommitResponseSchema, GenesisScriptCompareRequestSchema, GenesisScriptCompareResponseSchema, GenesisScriptPlanRequestSchema, GenesisScriptPlanResponseSchema } from '../../genesis-script-api';
import { IPC_CHANNELS } from '../channels';
import {
  AssetImportDroppedRequestSchema,
  AssetImportProjectRequestSchema,
  AssetImportResponseSchema,
} from '../../asset-import-api';
import {
  AssetMetadataCancelRequestSchema,
  AssetMetadataCancelResponseSchema,
  AssetMetadataRequestSchema,
  AssetMetadataResponseSchema,
} from '../../asset-metadata-api';
import {
  AssetDeleteRequestSchema,
  AssetDeleteResponseSchema,
  BatchAssetDeleteRequestSchema,
  BatchAssetDeleteResponseSchema,
} from '../../asset-delete-api';
import {
  AssetThumbnailReadRequestSchema,
  AssetThumbnailReadResponseSchema,
} from '../../asset-thumbnail-api';
import {
  AssetCanvasImageReadRequestSchema,
  AssetCanvasImageReadResponseSchema,
} from '../../asset-canvas-image-api';
import {
  AssetDialogueSilenceRequestSchema,
  RetakeAudioRequestSchema, RetakeAudioResponseSchema,
  AssetPreviewAudioInfoResponseSchema,
  AssetPreviewAudioReadRequestSchema,
  AssetPreviewAudioReadResponseSchema,
} from '../../asset-preview-audio-api';
import {
  MouthPoseAnalysisCancelSchema,
  MouthPoseAnalysisRequestSchema,
  MouthPoseAnalysisResponseSchema,
} from '../../mouth-pose-analysis-api';
import { DialogueSilenceIntervalsSchema } from '../../dialogue-silence';
import { LocalDialogueRequestSchema, LocalDialogueResponseSchema } from '../../local-dialogue-timing';
import type { InvokeContract } from '../invoke-contract';

/**
 * Raster-asset, audio and imported-asset contracts.
 *
 * Two channels keep a non-object response on purpose: mouth-pose cancel
 * replies with nothing (`z.void()`), and dialogue silence is nullable because
 * Main answers `null` for an unusable request instead of failing the invoke.
 */
export const assetsInvoke = {
  createGenesisActor: {
    channel: IPC_CHANNELS.GENESIS_CREATE_ACTOR,
    request: GenesisActorRequestSchema,
    response: GenesisActorResponseSchema,
  },
  genesisHealth: { channel: IPC_CHANNELS.GENESIS_HEALTH, request: GenesisHealthRequestSchema, response: GenesisHealthResponseSchema },
  assetFolderRelinkPlan: { channel: IPC_CHANNELS.ASSET_FOLDER_RELINK_PLAN, request: AssetFolderRelinkRequestSchema, response: AssetFolderRelinkResponseSchema },
  assetFolderRelinkApply: { channel: IPC_CHANNELS.ASSET_FOLDER_RELINK_APPLY, request: AssetFolderRelinkApplySchema, response: AssetFolderRelinkApplyResponseSchema },
  genesisRestore: { channel: IPC_CHANNELS.GENESIS_RESTORE_ASSET, request: GenesisRestoreRequestSchema, response: GenesisRestoreResponseSchema },
  planGenesisVisual: { channel: IPC_CHANNELS.GENESIS_PLAN_VISUAL, request: GenesisVisualPlanRequestSchema, response: GenesisVisualPlanResponseSchema },
  commitGenesisVisual: { channel: IPC_CHANNELS.GENESIS_COMMIT_VISUAL, request: GenesisVisualCommitRequestSchema, response: GenesisVisualCommitResponseSchema },
  supplementShelf: { channel: IPC_CHANNELS.GENESIS_SUPPLEMENT_SHELF, request: SupplementShelfRequestSchema, response: SupplementShelfResponseSchema },
  planGenesisScript: {
    channel: IPC_CHANNELS.GENESIS_PLAN_SCRIPT,
    request: GenesisScriptPlanRequestSchema,
    response: GenesisScriptPlanResponseSchema,
  },
  compareGenesisScript: { channel: IPC_CHANNELS.GENESIS_COMPARE_SCRIPT, request: GenesisScriptCompareRequestSchema, response: GenesisScriptCompareResponseSchema },
  commitGenesisScript: {
    channel: IPC_CHANNELS.GENESIS_COMMIT_SCRIPT,
    request: GenesisScriptCommitRequestSchema,
    response: GenesisScriptCommitResponseSchema,
  },
  choose: {
    channel: IPC_CHANNELS.ASSET_IMPORT_CHOOSE,
    request: AssetImportProjectRequestSchema,
    response: AssetImportResponseSchema,
  },
  importDropped: {
    channel: IPC_CHANNELS.ASSET_IMPORT_DROPPED,
    request: AssetImportDroppedRequestSchema,
    response: AssetImportResponseSchema,
  },
  refreshMetadata: {
    channel: IPC_CHANNELS.ASSET_METADATA_REFRESH,
    request: AssetMetadataRequestSchema,
    response: AssetMetadataResponseSchema,
  },
  cancelMetadata: {
    channel: IPC_CHANNELS.ASSET_METADATA_CANCEL,
    request: AssetMetadataCancelRequestSchema,
    response: AssetMetadataCancelResponseSchema,
  },
  remove: {
    channel: IPC_CHANNELS.ASSET_DELETE,
    request: AssetDeleteRequestSchema,
    response: AssetDeleteResponseSchema,
  },
  removeBatch: {
    channel: IPC_CHANNELS.ASSET_DELETE_BATCH,
    request: BatchAssetDeleteRequestSchema,
    response: BatchAssetDeleteResponseSchema,
  },
  displayImage: {
    channel: IPC_CHANNELS.ASSET_DISPLAY_IMAGE,
    request: AssetThumbnailReadRequestSchema.required().extend({ purpose: z.enum(['thumbnail', 'canvas']) }),
    response: z.union([
      z.object({ status: z.literal('ready'), url: z.string().regex(/^panda-asset:\/\/display\/[0-9a-f-]{36}$/u) }).strict(),
      z.object({ status: z.enum(['unsupported', 'stale']) }).strict(),
    ]),
  },
  readThumbnail: {
    channel: IPC_CHANNELS.ASSET_THUMBNAIL_READ,
    request: AssetThumbnailReadRequestSchema,
    response: AssetThumbnailReadResponseSchema,
  },
  readCanvasImage: {
    channel: IPC_CHANNELS.ASSET_CANVAS_IMAGE_READ,
    request: AssetCanvasImageReadRequestSchema,
    response: AssetCanvasImageReadResponseSchema,
  },
  readAudio: {
    channel: IPC_CHANNELS.ASSET_PREVIEW_AUDIO_READ,
    request: AssetPreviewAudioReadRequestSchema,
    response: AssetPreviewAudioReadResponseSchema,
  },
  prepareRetakeAudio: {
    channel: IPC_CHANNELS.ASSET_PREVIEW_RETAKE_AUDIO,
    request: RetakeAudioRequestSchema,
    response: RetakeAudioResponseSchema,
  },
  getAudioInfo: {
    channel: IPC_CHANNELS.ASSET_PREVIEW_AUDIO_INFO,
    request: AssetPreviewAudioReadRequestSchema,
    response: AssetPreviewAudioInfoResponseSchema,
  },
  recognizeDialogue: {
    channel: IPC_CHANNELS.ASSET_DIALOGUE_RECOGNITION,
    request: LocalDialogueRequestSchema,
    response: LocalDialogueResponseSchema,
  },
  analyzeMouthPoses: {
    channel: IPC_CHANNELS.ASSET_MOUTH_POSE_ANALYSIS,
    request: MouthPoseAnalysisRequestSchema,
    response: MouthPoseAnalysisResponseSchema,
  },
  cancelMouthPoseAnalysis: {
    channel: IPC_CHANNELS.ASSET_MOUTH_POSE_CANCEL,
    request: MouthPoseAnalysisCancelSchema,
    response: z.void(),
  },
  analyzeDialogueSilence: {
    channel: IPC_CHANNELS.ASSET_DIALOGUE_SILENCE,
    request: AssetDialogueSilenceRequestSchema,
    response: DialogueSilenceIntervalsSchema.nullable(),
  },
} as const satisfies Record<string, InvokeContract>;
