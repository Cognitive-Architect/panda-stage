import { AssetImportResponseSchema } from './asset-import-api';
import { ImageSequenceImport, VideoAudioImport, VideoFramesImport } from './library-image-sequence-api';
import { LibraryMediaSelection, ArsenalTransferReportSchema, FlaLibraryOperationSchema, FlaLibraryResultSchema } from './fla-library-api';
import { MuseSearchRequestSchema, MuseSearchResultSchema } from './muse-search-api';
import { z } from 'zod';
import { ProjectResourceImportChooseRequestSchema, ProjectResourceImportChooseResponseSchema } from './project-resource-import-api';
import { ResourceLibraryResourceKindSchema, ResourceLibraryModeSchema, NativeResourceLibraryKindSchema } from '../domain/models/importProvenance';
export type { ResourceLibraryResourceKind } from '../domain/models/importProvenance';
export const TrialPartSelectionSchema = z.strictObject({
  shotId: z.uuid(), layerId: z.uuid(), partIds: z.array(z.uuid()).min(1).max(200).refine(ids => new Set(ids).size === ids.length),
  hidePartIds: z.array(z.uuid()).max(200).refine(ids => new Set(ids).size === ids.length).default([]),
  frameMs: z.number().int().nonnegative(),
});
export type TrialPartSelection = z.infer<typeof TrialPartSelectionSchema>;
export const TrialPublicationPreviewSchema = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/u), characterId: z.uuid(), characterName: z.string(), selection: TrialPartSelectionSchema,
  previousVersionId: z.uuid().nullable(),
  addedParts: z.array(z.strictObject({ partId: z.uuid(), name: z.string(), sourceId: z.string(), assetId: z.uuid(), assetName: z.string(), semanticSlot: z.string().nullable().optional(), boneIds: z.array(z.uuid()) })),
  hiddenParts: z.array(z.strictObject({ partId: z.uuid(), name: z.string() })),
  dependencyCount: z.number().int().nonnegative(),
  versionChanges: z.array(z.strictObject({ partId: z.uuid(), name: z.string(), status: z.enum(['added', 'changed', 'removed']) })).max(400),
});
export type TrialPublicationPreview = z.infer<typeof TrialPublicationPreviewSchema>;
const TrialPublication = z.strictObject({ selection: TrialPartSelectionSchema, expectedDigest: TrialPublicationPreviewSchema.shape.digest });
export const ResourceLibraryVersionSchema = z.strictObject({ id: z.uuid(), publishedAt: z.iso.datetime(), requestId: z.uuid().optional(),
  review: z.enum(['pending', 'approved', 'rejected']).optional(), previousVersionId: z.uuid().optional(), trial: TrialPublicationPreviewSchema.optional(), reviewedDigest: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  /** Known source denials are portable constraints, never transferable permission grants. */
  restrictedArtworkUses: z.array(z.strictObject({ assetId: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    use: z.enum(['project-use', 'adaptation']) })).max(4096).optional() });
export const ResourceLibraryEntrySchema = z.strictObject({
  id: z.uuid(), kind: ResourceLibraryResourceKindSchema, name: z.string().trim().min(1).max(200),
  category: z.string().trim().max(80), tags: z.array(z.string().trim().min(1).max(60)).max(24),
  favorite: z.boolean(), retired: z.boolean().optional(), sourceProjectId: z.uuid(), definitionId: z.uuid(),
  versions: z.array(ResourceLibraryVersionSchema).min(1),
});
export type ResourceLibraryEntry = z.infer<typeof ResourceLibraryEntrySchema>;
export type ResourceLibraryVersion = z.infer<typeof ResourceLibraryVersionSchema>;
export const usableLibraryVersion = (version: ResourceLibraryVersion) => version.review === undefined || version.review === 'approved';
export const defaultLibraryVersion = (entry?: ResourceLibraryEntry) => entry?.versions.filter(usableLibraryVersion).at(-1);
export const automaticLibraryVersion = (entry?: ResourceLibraryEntry) => {
  const version = defaultLibraryVersion(entry);
  return version?.review === undefined ? version : undefined;
};
export const ResourceLibraryFiltersSchema = z.strictObject({
  search: z.string().trim().max(200).optional(), category: z.string().trim().max(80).optional(),
  tag: z.string().trim().max(60).optional(), favoriteOnly: z.boolean().optional(), includeRetired: z.boolean().optional(),
});
export const ResourceLibraryPatchSchema = ResourceLibraryEntrySchema.pick({
  name: true, category: true, tags: true, favorite: true, retired: true,
}).partial();
const MuseRow = { searchId: z.uuid(), rowKey: z.string().min(1).max(4096) };
const MuseOpenHistory = z.strictObject({ kind: z.literal('muse-open-history'), ...MuseRow, frameMs: z.int().nonnegative() });
const MuseOpenLibraryUse = z.strictObject({
  kind: z.literal('muse-open-library-use'), ...MuseRow,
  useIndex: z.int().min(0).max(9),
});
const MuseSearch = z.strictObject({ kind: z.literal('muse-search'), search: MuseSearchRequestSchema });
const Browse = z.strictObject({ kind: z.literal('browse'), filters: ResourceLibraryFiltersSchema.optional() });
const Publish = z.strictObject({ kind: z.literal('publish'),
  characterId: z.uuid(), entryId: z.uuid().optional(), pendingReview: z.literal(true).optional(), category: ResourceLibraryEntrySchema.shape.category.optional(),
  tags: ResourceLibraryEntrySchema.shape.tags.optional(), requestId: z.uuid().optional(), trial: TrialPublication.optional() });
const TrialPreview = z.strictObject({ kind: z.literal('trial-preview'), characterId: z.uuid(), selection: TrialPartSelectionSchema });
const PublishResource = Publish.omit({ kind: true, characterId: true, pendingReview: true, trial: true }).extend({
  kind: z.literal('publish-resource'), resource: z.strictObject({ kind: ResourceLibraryResourceKindSchema, id: z.uuid() }),
});
const ResourcePreview = z.strictObject({ kind: z.literal('resource-preview'), resource: PublishResource.shape.resource,
  offset: z.int().nonnegative().optional() });
export const ResourcePackagePreviewSchema = z.strictObject({
  resource: PublishResource.shape.resource, name: z.string(), sourceName: z.string(),
  metadataBytes: z.int().nonnegative(), availableAssetBytes: z.int().nonnegative(),
  total: z.int().nonnegative(), missing: z.int().nonnegative(), unverified: z.int().nonnegative(), restricted: z.int().nonnegative(),
  offset: z.int().nonnegative(), assets: z.array(z.strictObject({ assetId: z.uuid(), name: z.string(), relativePath: z.string(),
    availability: z.enum(['available','missing','unverified']), bytes: z.int().nonnegative().optional(),
    distribution: z.enum(['allowed','restricted','unknown']) })).max(48),
});
export type ResourcePackagePreview = z.infer<typeof ResourcePackagePreviewSchema>;
const DecideVersion = z.strictObject({ kind: z.literal('decide-version'), entryId: z.uuid(), versionId: z.uuid(),
  decision: z.enum(['approved', 'rejected']) });
const Edit = z.strictObject({ kind: z.literal('edit'), entryId: z.uuid(), patch: ResourceLibraryPatchSchema });
const Select = z.strictObject({ kind: z.literal('select'), entryId: z.uuid(), versionId: z.uuid().optional(), mode: ResourceLibraryModeSchema.optional() });
export const LibraryCharacterShotScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('episode') }),
  z.strictObject({ kind: z.literal('series') }),
  z.strictObject({ kind: z.literal('shot'), shotId: z.uuid() }),
  z.strictObject({ kind: z.literal('instance'), shotId: z.uuid(), layerId: z.uuid() }),
  z.strictObject({ kind: z.literal('selected-shots'), shotIds: z.array(z.uuid()).min(1).max(32) }),
]);
const LibraryCharacterShotImpactSchema = z.strictObject({
  scope: LibraryCharacterShotScopeSchema,
  registryAvailable: z.boolean().optional(), knownProjectCount: z.number().int().nonnegative().optional(), unavailableProjectCount: z.number().int().nonnegative().optional(),
  rows: z.array(z.strictObject({
    shotId: z.uuid(), shotName: z.string(), layerId: z.uuid(), layerName: z.string(), projectId: z.uuid().optional(), projectName: z.string().optional(), currentProject: z.boolean().optional(), block: z.string().optional(),
    motionEventCount: z.int().nonnegative(), parts: z.array(z.strictObject({
      sourcePartId: z.uuid(), localPartId: z.uuid().nullable(), name: z.string(), skinId: z.uuid().optional(),
      status: z.enum(['available', 'missing-local-image', 'blocked']), reason: z.string().optional(),
      artwork: z.strictObject({ originalAssetId: z.uuid(), replacementAssetId: z.uuid() }).optional(),
      sharedOriginalReferences: z.int().nonnegative().optional(),
    })),
  })),
});
const Sync = z.strictObject({ kind: z.literal('sync'), characterId: z.uuid(), versionId: z.uuid().optional(), impactScope: LibraryCharacterShotScopeSchema.optional(), proposalPartId: z.uuid().optional(), partMap: z.record(z.uuid(), z.uuid()).optional(),
  selectedArtwork: z.strictObject({ sha256: z.hash('sha256'), libraryItemName: z.string().min(1).max(500) }).optional(),
  resetSlots: z.array(z.strictObject({ sourcePartId: z.uuid(), skinId: z.uuid().optional() })).max(200).optional(),
});
export const ResourceLibrarySyncPreviewSchema = z.strictObject({
  characterId: z.uuid(), entryId: z.uuid(), installedVersionId: z.uuid(), availableVersionId: z.uuid(),
  mode: z.enum(['follow', 'frozen', 'independent']),
  occurrenceImpact: LibraryCharacterShotImpactSchema.optional(),
  verifiedArtworkProposal: z.strictObject({
    status: z.literal('verified-read-only'), revision: z.int().nonnegative(),
    shotId: z.uuid(), layerId: z.uuid(), sourcePartId: z.uuid(), localPartId: z.uuid(),
    original: z.strictObject({ id: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/u) }),
    replacement: z.strictObject({ id: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/u) }),
  }).optional(),
  structuralChange: z.boolean(), bonesBaselineId: z.uuid().optional(), changes: z.array(z.strictObject({
    sourcePartId: z.uuid(), localPartId: z.uuid().nullable(), skinId: z.uuid().optional(), name: z.string(), baselineVersionId: z.uuid(),
    status: z.enum(['unchanged', 'update', 'local-override', 'conflict']), reason: z.string().optional(),
  })),
});
const Inspect = z.strictObject({ kind: z.literal('inspect-installation'), installationId: z.uuid() });
const Upgrade = Inspect.extend({ kind: z.literal('sync-installation') });
export const ResourceLibraryInstallationPreviewSchema = z.strictObject({
  installationId: z.uuid(), entryId: z.uuid(), kind: NativeResourceLibraryKindSchema, mode: ResourceLibraryModeSchema,
  installedVersionId: z.uuid(), availableVersionId: z.uuid().nullable(), localChanged: z.boolean(),
  canUpgrade: z.boolean(), reason: z.string().optional(), localPresent: z.boolean(), sourceAvailable: z.boolean(), retired: z.boolean(), name: z.string(),
});
const PurgePlan = z.strictObject({ kind: z.literal('purge-plan'), entryId: z.uuid(), versionId: z.uuid() });
const Purge = PurgePlan.extend({ kind: z.literal('purge'), confirmPermanent: z.literal(true) });
export const ResourceLibraryPurgePlanSchema = z.strictObject({
  entryId: z.uuid(), versionId: z.uuid(), retired: z.boolean(), knownProjectCount: z.number().int().nonnegative(),
  registryAvailable: z.boolean(), activeSelection: z.boolean(), unavailableProjectCount: z.number().int().nonnegative(), canPurge: z.boolean(),
  references: z.array(z.strictObject({ projectName: z.string(), characterName: z.string(), mode: z.enum(['follow', 'frozen']) })),
});
export const ResourceLibraryOperationSchema = z.discriminatedUnion('kind', [Browse, Publish, TrialPreview, PublishResource, ResourcePreview, DecideVersion, Edit, Select, Sync, Inspect, Upgrade, PurgePlan, Purge, MuseSearch, MuseOpenHistory, MuseOpenLibraryUse]);
const NativeScope = { libraryToken: z.uuid() };
const MediaScope = ProjectResourceImportChooseRequestSchema.pick({ projectRoot: true, openInstanceId: true, baseRevision: true })
  .required().extend({ projectId: z.uuid() });
export const ArsenalVisualWorkloadSchema = z.enum(['normal', 'light', 'paused']);
export type ArsenalVisualWorkload = z.infer<typeof ArsenalVisualWorkloadSchema>;
export const ArsenalVisualDevicePreferenceSchema = z.enum(['cpu', 'gpu-preferred']);
export type ArsenalVisualDevicePreference = z.infer<typeof ArsenalVisualDevicePreferenceSchema>;
export const ResourceLibraryNativeRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('choose') }),
  z.strictObject({ kind: z.literal('resume') }),
  z.strictObject({ kind: z.literal('arsenal-cache'), ...NativeScope, action: z.enum(['status', 'choose', 'configure', 'clear', 'cancel-clear', 'choose-knowledge', 'cancel-knowledge', 'initialize-knowledge-queue', 'recover-knowledge-queue', 'choose-results', 'cancel-results']),
    budgetMiB: z.int().min(16).max(192).optional(), visualWorkload: ArsenalVisualWorkloadSchema.optional(), visualDevicePreference: ArsenalVisualDevicePreferenceSchema.optional() }),
  z.strictObject({ kind: z.literal('shelf-transfer'), ...NativeScope, mode: z.enum(['backup', 'restore', 'relocate']),
    adoptDossier: z.uuid().optional(),
    plan: z.uuid().optional(), apply: z.boolean().optional(), includeKnowledge: z.boolean().optional(), knowledgeOnly: z.boolean().optional(), ids: z.array(z.uuid()).min(1).optional(),
    knowledgeHandoff: z.literal(true).optional(), knowledgeDossierIds: z.array(z.hash('sha256')).min(1).max(48).refine(ids => new Set(ids).size === ids.length).optional(),
    sampleOffset: z.int().nonnegative().optional(), issueOffset: z.int().nonnegative().optional(), knowledgeSourceOffset: z.int().nonnegative().optional() }),
  LibraryMediaSelection.extend({ kind: z.literal('media-import'), ...NativeScope, scope: MediaScope,
    videoFrames: VideoFramesImport.optional(), videoAudio: VideoAudioImport.optional() }),
  z.strictObject({ kind: z.literal('sequence-import'), ...NativeScope, scope: MediaScope, imageSequence: ImageSequenceImport }),
  z.strictObject({ kind: z.literal('shelf-open'), ...NativeScope, plan: z.uuid() }),
  Browse.extend(NativeScope),
  z.strictObject({ kind: z.literal('fla-symbols'), ...NativeScope, operation: FlaLibraryOperationSchema }),
  MuseSearch.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  MuseOpenHistory.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  MuseOpenLibraryUse.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  Publish.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  TrialPreview.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  PublishResource.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  ResourcePreview.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  Edit.extend(NativeScope),
  DecideVersion.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  PurgePlan.extend(NativeScope),
  Purge.extend(NativeScope),
  Select.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  Sync.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  Inspect.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
  Upgrade.extend({ ...NativeScope, scope: ProjectResourceImportChooseRequestSchema }),
]);
export type ResourceLibraryOperation = z.infer<typeof ResourceLibraryOperationSchema>;
export const ResourceLibraryNativeResponseSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('cancelled') }),
  z.strictObject({ status: z.literal('error'), message: z.string().max(1000) }),
  z.strictObject({ status: z.literal('catalog'), libraryToken: z.uuid(), directoryName: z.string(), offline: z.literal(true).optional(), resultsUnavailable: z.literal(true).optional(),
    entries: z.array(ResourceLibraryEntrySchema) }),
  z.strictObject({ status: z.literal('muse-opened') }),
  z.strictObject({ status: z.literal('media-import'), result: AssetImportResponseSchema }),
  z.strictObject({ status: z.literal('fla-symbols'), result: FlaLibraryResultSchema }),
  z.strictObject({ status: z.literal('shelf-transfer'), plan: z.uuid(), label: z.string(), report: ArsenalTransferReportSchema }),
  z.strictObject({ status: z.literal('arsenal-cache'), cacheDirectory: z.string(), activeDirectory: z.string(), knowledgeDirectory: z.string(),
    knowledgeQueueInitializationAvailable: z.boolean().optional(), knowledgeQueueRecoveryAvailable: z.boolean().optional(), knowledgePending: z.string().optional(), knowledgeUnavailable: z.boolean().optional(), knowledgeFailure: z.string().optional(), knowledgeResidual: z.string().optional(), resultDirectory: z.string().optional(),
    resultPending: z.string().optional(), resultUnavailable: z.boolean().optional(), resultFailure: z.string().optional(), resultResidual: z.string().optional(),
    budgetMiB: z.int(), activeBudgetMiB: z.int(), existingBytes: z.int().nonnegative().nullable(), overBudget: z.boolean(), unavailable: z.boolean(), restartRequired: z.boolean(), clearPending: z.boolean(), clearDirectory: z.string().optional(),
    diskPressure: z.enum(['normal', 'low', 'unknown']).optional(), diskAvailableBytes: z.int().nonnegative().nullable().optional(),
    visualWorkload: ArsenalVisualWorkloadSchema.optional(), visualFileLimit: z.int().nonnegative().optional(), visualDevice: z.enum(['cpu', 'unknown']).optional(), visualDevicePreference: ArsenalVisualDevicePreferenceSchema.optional() }),
  z.strictObject({ status: z.literal('muse-history-stale'), message: z.string().max(1000) }),
  z.strictObject({ status: z.literal('muse-history-unavailable'), message: z.string().max(1000) }),
  z.strictObject({ status: z.literal('muse-frame'), image: z.string().max(32 * 1024 * 1024)
    .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u) }),
  z.strictObject({ status: z.literal('muse-search'), museSearch: MuseSearchResultSchema }),
  z.strictObject({ status: z.literal('entry'), entry: ResourceLibraryEntrySchema }),
  z.strictObject({ status: z.literal('trial-preview'), trialPreview: TrialPublicationPreviewSchema }),
  z.strictObject({ status: z.literal('resource-preview'), resourcePreview: ResourcePackagePreviewSchema }),
  z.strictObject({ status: z.literal('source'), selection: ProjectResourceImportChooseResponseSchema, sync: ResourceLibrarySyncPreviewSchema.optional() }),
  z.strictObject({ status: z.literal('installation'), installation: ResourceLibraryInstallationPreviewSchema }),
  z.strictObject({ status: z.literal('sync-plan'), sync: ResourceLibrarySyncPreviewSchema, retired: z.boolean().optional() }),
  z.strictObject({ status: z.literal('purge-plan'), plan: ResourceLibraryPurgePlanSchema }),
  z.strictObject({ status: z.literal('purged'), entryId: z.uuid(), entry: ResourceLibraryEntrySchema.nullable(), residual: z.boolean() }),
]);
export type ResourceLibraryNativeRequest = z.infer<typeof ResourceLibraryNativeRequestSchema>;
export type ResourceLibraryNativeResponse = z.infer<typeof ResourceLibraryNativeResponseSchema>;
