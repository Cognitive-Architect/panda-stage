import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { EpisodeRequirementGapSchema, EpisodeShotGapSchema } from '../../shared/episode-compile-sheet';
import { MAX_EPISODE_PREPARATION_ITEMS } from '../../shared/episode-production';
import { ProductionSavedSlotSchema, ProductionScriptSchema, type ProductionRecoveryBlocker, type ProductionScriptUnit } from '../../shared/structured-script-input';
import type { DirectorUnitRevision } from '../../shared/desktop-automation-revision-api';
import type { DirectorReceipt } from '../../shared/desktop-automation-director-api';
import { applyRehearsalChanges, invertRehearsalChanges, readRehearsalValue } from '../../domain/services/RehearsalChanges';
import { animationTargetIdentity, ShotMotionSchema } from '../../domain/models/animationCore';
import { observeDirectorRootTrackEvidence, observeDirectorUnitTarget } from '../../domain/services/observeDirectorUnitTarget';
import { verifyPortableClaimTarget, type PortableProductionProgress } from '../services/portable-project-seal';
import { PortableClaimOriginSchema, portableRootKeyScope, portableTargetOperationId, type PortableRootKeyContinuation } from '../services/portable-production-continuation';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import type { Project } from '../../domain/models/project';
import type { DesktopAutomationResult, DesktopExportCommand } from '../../shared/desktop-automation-api';
import { PROJECT_FILE_NAME } from '../services/ProjectFileSystemService';
import { ProjectService } from '../services/ProjectService';
import { ProjectOperationCoordinator } from '../services/ProjectOperationCoordinator';
import { readBoundedJsonFile, writeDurableJsonFile } from '../services/fla-commit-primitives';

const maxBytes = 512 * 1024;
const UnitState = z.enum(['pending', 'in-flight', 'unknown', 'failed', 'cancelled', 'settled']);
const FileIdentity = z.strictObject({ size: z.string(), mtime: z.string(), ctime: z.string(), inode: z.string(), device: z.string() });
const Proof = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('no-change') }),
  z.strictObject({ kind: z.literal('director-no-change'), targetEvidence: z.string().regex(/^[0-9a-f]{64}$/u) }),
  z.strictObject({ kind: z.literal('director-root-no-change'), targetEvidence: z.string().regex(/^[0-9a-f]{64}$/u) }),
  z.strictObject({ kind: z.literal('director'), reviewId: z.uuid(), sessionId: z.uuid(), instanceId: z.number(),
    beforeRevision: z.number(), afterRevision: z.number() }),
  z.strictObject({ kind: z.literal('shots'), ids: z.array(z.uuid()).min(1).max(64) }),
  z.strictObject({ kind: z.literal('copy'), root: z.string(), projectId: z.uuid(), jobId: z.uuid(),
    identity: FileIdentity, contentDigest: z.string().regex(/^[0-9a-f]{64}$/u) }),
  z.strictObject({ kind: z.literal('export'), file: z.string(), identity: FileIdentity, jobId: z.uuid(),
    sourceDigest: z.string().regex(/^[0-9a-f]{64}$/u).optional(), nativeJobId: z.uuid().optional() }),
]);
export type ProductionRecoveryProof = z.infer<typeof Proof>;
const UnitId = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u);
const Step = z.object({
  id: UnitId, status: z.enum(['succeeded', 'partial', 'failed', 'blocked', 'unknown', 'cancelled', 'running']),
  revision: z.number().int().nonnegative().optional(),
  shotIds: z.array(z.uuid()).max(64).optional(),
  shotAliases: z.record(UnitId, z.uuid()).optional(),
  slotAliases: z.record(UnitId, ProductionSavedSlotSchema).optional(),
  directorReviewId: z.uuid().optional(),
  copyJobId: z.uuid().optional(), exportJobId: z.uuid().optional(),
});
export type ProductionRecoveryStep = z.infer<typeof Step>;
const journalSchema = z.strictObject({
  version: z.literal(1), operationId: z.uuid(), generation: z.uuid().optional(), signature: z.string(),
  root: z.string(), projectId: z.uuid(), baseRevision: z.number().int().nonnegative(),
  // This is an explicitly retained plan and checkpoint, not an executable disk queue.
  plan: ProductionScriptSchema.refine(plan => typeof plan !== 'string'),
  status: z.enum(['active', 'stopped', 'cancelled']),
  portableClaim: PortableClaimOriginSchema.optional(),
  units: z.array(z.strictObject({ id: UnitId, state: UnitState,
    step: Step.optional(), proof: Proof.optional(), takeOwner: z.uuid().nullable().optional(), baselineDigest: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    original: z.strictObject({ requestId: z.uuid().optional(), jobId: z.uuid().optional() }).optional(),
    directorDispatch: z.strictObject({ sessionId: z.uuid(), instanceId: z.int().nonnegative(),
      beforeRevision: z.int().nonnegative() }).optional(),
    exportDispatch: z.strictObject({ sessionId: z.uuid(), instanceId: z.int().nonnegative(),
      revision: z.int().nonnegative(), sourceDigest: z.string().regex(/^[0-9a-f]{64}$/u) }).optional(),
  })).min(1).max(32),
}).refine(({ plan, units }) => typeof plan !== 'string' && plan.units.length === units.length &&
  new Set(units.map(row => row.id)).size === units.length && units.every((row, index) =>
    plan.units[index]?.id === row.id && (!row.step || row.step.id === row.id)), 'Production checkpoint does not match its original unit plan.');
export type ProductionRecoveryJournal = z.infer<typeof journalSchema>;
const projects = new ProjectService();

export async function productionRoot(projectRoot: string) {
  const root = await realpath(projectRoot);
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

// A live runtime and a reopened read-only observer can own different store
// instances for the same checkpoint file. Serialize the exact file's native
// reads with atomic publication (Windows cannot always replace an open file).
const productionCheckpointOperations = new ProjectOperationCoordinator();
const checkpointKey = (file: string) => {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

// An episode create has no existing project revision or renderer plan. Keep
// its original admission in the same local production-recovery owner, without
// retaining the source paths or making a persisted request executable.
const rejectedPreparation = z.strictObject({
  preparedMedia: z.array(z.strictObject({
    key: z.string().max(64), kind: z.enum(['image', 'audio', 'video']), sha256: z.hash('sha256'),
    durationMs: z.int().positive().optional(),
  })).max(MAX_EPISODE_PREPARATION_ITEMS),
  gaps: z.strictObject({
    omittedDetails: z.int().positive().optional(),
    requirements: z.array(EpisodeRequirementGapSchema).optional(), shotIssues: z.array(EpisodeShotGapSchema).optional(),
    pendingMouthAnalysis: z.array(z.int().positive()).optional(),
    missingRecordings: z.array(z.int().positive()), shotKeys: z.array(z.string().max(64)),
    unverifiedAuthorizationRefs: z.array(z.int().min(1).max(128)).max(128).optional(),
    pendingDeliveryChecks: z.array(z.int().min(1).max(32)).max(32).optional(),
    failedMedia: z.array(z.strictObject({ key: z.string(), sourceName: z.string(), code: z.string() })).optional(),
  }),
});
export type RejectedPreparation = z.infer<typeof rejectedPreparation>;
const actorDraft = z.strictObject({ index: z.int().nonnegative(), id: z.uuid(), digest: z.hash('sha256'), publicationMs: z.int().nonnegative().optional() });
export type ActorDraft = z.infer<typeof actorDraft>;
const partialEpisode = z.strictObject({ id: z.uuid(), digest: z.hash('sha256') });
export type PartialEpisode = z.infer<typeof partialEpisode>;
const episodeCompileCheckpointSchema = z.strictObject({
  version: z.literal(1), operationId: z.uuid(), hash: z.string().regex(/^[0-9a-f]{64}$/u),
  destination: z.string().min(1), projectId: z.uuid().optional(),
  kind: z.enum(['compile', 'legacy']).optional(), legacyRetryable: z.literal(true).optional(),
  partialEpisode: partialEpisode.optional(),
  actorDrafts: z.array(actorDraft).max(MAX_EPISODE_PREPARATION_ITEMS).optional(),
  cancelled: z.literal(true).optional(),
  rejected: rejectedPreparation.optional(),
});
type EpisodeCompileCheckpoint = z.infer<typeof episodeCompileCheckpointSchema>;
export interface EpisodeCompileRecoveryStore {
  read(operationId: string): Promise<EpisodeCompileCheckpoint | null>;
  reserve(checkpoint: EpisodeCompileCheckpoint): Promise<void>;
  bindProject(operationId: string, hash: string, destination: string, projectId: string, kind?: 'compile' | 'legacy'): Promise<void>;
  markCancelled(operationId: string, hash: string, destination: string): Promise<void>;
  retainRejected(operationId: string, hash: string, destination: string, rejected: RejectedPreparation): Promise<void>;
  setLegacyRetryable(operationId: string, hash: string, destination: string, retryable: boolean, actorDrafts?: ActorDraft[], partialEpisode?: PartialEpisode): Promise<void>;
}

export function createProductionRecoveryStore(userData: string) {
  function file(operationId: string) {
    return path.join(userData, 'production-recovery', z.uuid().parse(operationId) + '.json');
  }
  const compileFile = (operationId: string) => path.join(userData, 'production-recovery', 'episode-compile', z.uuid().parse(operationId) + '.json');
  const episodeCompile: EpisodeCompileRecoveryStore = {
    read: operationId => {
      const target = compileFile(operationId);
      return productionCheckpointOperations.runExclusive(checkpointKey(target), async () => {
        const record = await readBoundedJsonFile(target, maxBytes, episodeCompileCheckpointSchema, 'Episode compile checkpoint');
        if (record && record.operationId !== operationId) throw Error('Episode compile checkpoint identity mismatch.');
        return record;
      });
    },
    reserve: checkpoint => {
      const record = episodeCompileCheckpointSchema.parse(checkpoint);
      const targetPath = compileFile(record.operationId);
      return productionCheckpointOperations.runExclusive(checkpointKey(targetPath), () =>
        writeDurableJsonFile(record, { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
          maxBytes, label: 'Episode compile checkpoint', replaceExisting: false }));
    },
    bindProject: (operationId, hash, destination, projectId, kind = 'compile') => {
      const targetPath = compileFile(operationId);
      return productionCheckpointOperations.runExclusive(checkpointKey(targetPath), async () => {
        const prior = await readBoundedJsonFile(targetPath, maxBytes, episodeCompileCheckpointSchema, 'Episode compile checkpoint');
        if (!prior || (prior.kind ?? 'compile') !== kind || prior.operationId !== operationId || prior.hash !== hash || prior.destination !== destination ||
            (kind === 'legacy' && prior.projectId && prior.projectId !== projectId))
          throw Error('Episode compile checkpoint identity mismatch.');
        if (prior.projectId === projectId) return;
        const record = episodeCompileCheckpointSchema.parse({ ...prior, projectId });
        await writeDurableJsonFile(record, { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
          maxBytes, label: 'Episode compile checkpoint' });
      });
    },
    retainRejected: (operationId, hash, destination, rejected) => {
      const targetPath = compileFile(operationId);
      return productionCheckpointOperations.runExclusive(checkpointKey(targetPath), async () => {
        const prior = await readBoundedJsonFile(targetPath, maxBytes, episodeCompileCheckpointSchema, 'Episode compile checkpoint');
        if (!prior || prior.kind === 'legacy' || prior.operationId !== operationId || prior.hash !== hash ||
            prior.destination !== destination || prior.projectId || prior.cancelled || prior.rejected)
          throw Error('Episode compile checkpoint identity mismatch.');
        const record = episodeCompileCheckpointSchema.parse({ ...prior, rejected });
        // Expanded diagnostics can outgrow the submitted sheet. Preserve the source
        // versions and affected shots even when only a prefix of details will fit.
        const gaps = record.rejected!.gaps;
        const size = () => Buffer.byteLength(JSON.stringify(record)) + 1;
        if (size() > maxBytes) {
          const count = () => (gaps.requirements?.length ?? 0) + (gaps.shotIssues?.length ?? 0);
          gaps.omittedDetails = count();
          let excess = size() - maxBytes;
          for (const list of [gaps.shotIssues, gaps.requirements]) {
            while (list?.length && excess > 0) {
              excess -= Buffer.byteLength(JSON.stringify(list.pop())) + (list.length ? 1 : 0);
            }
          }
          gaps.omittedDetails -= count();
        }
        await writeDurableJsonFile(record, {
          targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp', maxBytes, label: 'Episode compile checkpoint' });
      });
    },
    markCancelled: (operationId, hash, destination) => {
      const targetPath = compileFile(operationId);
      return productionCheckpointOperations.runExclusive(checkpointKey(targetPath), async () => {
        const prior = await readBoundedJsonFile(targetPath, maxBytes, episodeCompileCheckpointSchema, 'Episode compile checkpoint');
        if (!prior || prior.kind === 'legacy' || prior.operationId !== operationId || prior.hash !== hash || prior.destination !== destination)
          throw Error('Episode compile checkpoint identity mismatch.');
        await writeDurableJsonFile({ ...prior, cancelled: true }, { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
          maxBytes, label: 'Episode compile checkpoint' });
      });
    },
    setLegacyRetryable: (operationId, hash, destination, retryable, actorDrafts, partialEpisode) => {
      const targetPath = compileFile(operationId);
      return productionCheckpointOperations.runExclusive(checkpointKey(targetPath), async () => {
        const prior = await readBoundedJsonFile(targetPath, maxBytes, episodeCompileCheckpointSchema, 'Episode compile checkpoint');
        if (!prior || prior.kind !== 'legacy' || prior.operationId !== operationId || prior.hash !== hash || prior.destination !== destination)
          throw Error('Episode production checkpoint identity mismatch.');
        const record = episodeCompileCheckpointSchema.parse({ ...prior, ...(actorDrafts && { actorDrafts }), ...(partialEpisode && { partialEpisode }), legacyRetryable: retryable ? true : undefined });
        await writeDurableJsonFile(record, { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
          maxBytes, label: 'Episode compile checkpoint' });
      });
    },
  };
  return {
    episodeCompile,
    read: async (operationId: string) => {
      const targetPath = file(operationId);
      return productionCheckpointOperations.runExclusive(checkpointKey(targetPath), async () => {
        const result = await readBoundedJsonFile(targetPath, maxBytes, journalSchema, 'Production recovery checkpoint');
        if (result && result.operationId !== operationId) throw Error('Production recovery identity mismatch.');
        return result;
      });
    },
    write: (journal: ProductionRecoveryJournal, createOnly = false) => {
      const targetPath = file(journal.operationId);
      // Freeze this call's exact checkpoint before it queues behind other I/O.
      const snapshot = journalSchema.parse(journal);
      return productionCheckpointOperations.runExclusive(checkpointKey(targetPath), () =>
        writeDurableJsonFile(snapshot, { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
          maxBytes, label: 'Production recovery checkpoint', ...(createOnly && { replaceExisting: false }) }));
    },
  };
}

export async function productionOutputIdentity(file: string): Promise<z.infer<typeof FileIdentity>> {
  const entry = await lstat(file, { bigint: true });
  if (!entry.isFile() || entry.size === 0n) throw Error('Formal output is missing or not a regular file.');
  return { size: String(entry.size), mtime: String(entry.mtimeNs), ctime: String(entry.ctimeNs),
    inode: String(entry.ino), device: String(entry.dev) };
}

export async function savedProductionProject(root: string, projectId: string) {
  const { project } = await projects.openReadOnly(root);
  if (project.id !== projectId) throw Error('Original saved Project no longer matches.');
  return project;
}

export function recoveryAliasesExist(step: ProductionRecoveryStep, project: Project) {
  const shots = new Map(project.shots.map(shot => [shot.id, shot]));
  return Object.values(step.shotAliases ?? {}).every(id => shots.has(id)) &&
    Object.values(step.slotAliases ?? {}).every(({ shotId, layerId, binding }) => {
      const source = shots.get(shotId)?.layers.find(layer => layer.id === layerId)?.source;
      if (binding.kind === 'cast') return source?.kind === 'character' && source.characterId === binding.characterId &&
        source.expressionId === binding.expressionId && project.characters.some(actor => actor.id === binding.characterId);
      if (binding.kind === 'image') return source?.kind === 'asset' && source.assetId === binding.assetId &&
        project.assets.some(asset => asset.id === binding.assetId && asset.kind === 'image');
      return source?.kind === 'animation' && source.animationId === binding.animationId &&
        project.animations.some(animation => animation.id === binding.animationId);
    });
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify([value])).digest('hex');

type ExportRequest = Extract<DesktopExportCommand, { name: 'export.prepare' | 'observe.clip' }>;
const exportCheckpoint = z.strictObject({
  version: z.literal(1), jobId: z.uuid(), projectId: z.uuid(), revision: z.int().nonnegative(),
  signature: z.string().regex(/^[a-f0-9]{64}$/u), status: z.enum(['unknown', 'failed', 'cancelled', 'completed']),
  nativeJobId: z.uuid().optional(), file: z.string().optional(), publishedFileIdentity: z.string().optional(),
  completedFrames: z.int().nonnegative().optional(), totalFrames: z.int().nonnegative().optional(),
});
type ExportCheckpoint = z.infer<typeof exportCheckpoint>;

/** Local receipts only. Nothing on disk here can start, retry or redirect an export. */
export function createDesktopExportRecovery(userData: string) {
  const file = (jobId: string) => path.join(userData, 'production-recovery', 'exports', z.uuid().parse(jobId) + '.json');
  const signature = (command: ExportRequest, root: string) => digest([checkpointKey(root), stableReceiptJson(command)]);
  const write = (entry: ExportCheckpoint, createOnly = false) => {
    const targetPath = file(entry.jobId);
    return productionCheckpointOperations.runExclusive(checkpointKey(targetPath), () =>
      writeDurableJsonFile(exportCheckpoint.parse(entry), { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
        maxBytes, label: 'Export checkpoint', ...(createOnly && { replaceExisting: false }) }));
  };
  return {
    ticket(command: ExportRequest, root: string) {
      const base = { version: 1 as const, jobId: command.jobId, projectId: command.session.projectId,
        signature: signature(command, root), revision: command.expectedRevision };
      return {
        reserve: () => write({ ...base, status: 'unknown' }, true),
        restart: () => write({ ...base, status: 'unknown' }),
        settle: (result: Omit<ExportCheckpoint, keyof typeof base>) => write({ ...base, ...result }),
      };
    },
    async lookup(jobId: string, original?: { command: ExportRequest; root: string }, withholdPath = false): Promise<DesktopAutomationResult | undefined> {
      const target = file(jobId);
      try {
        const stored = await productionCheckpointOperations.runExclusive(checkpointKey(target), () =>
          readBoundedJsonFile(target, maxBytes, exportCheckpoint, 'Export checkpoint'));
        if (!stored) return;
        if (stored.jobId !== jobId) throw Error('Export checkpoint identity mismatch.');
        if (original && signature(original.command, original.root) !== stored.signature)
          return { ok: false, code: 'INVALID_REQUEST', message: 'This jobId belongs to a different export. Check job.status for the original job.' };
        const { projectId, revision, nativeJobId, completedFrames, totalFrames } = stored;
        let status = stored.status;
        if (status === 'completed') {
          const stat = stored.file && stored.publishedFileIdentity && stored.nativeJobId
            ? await productionOutputIdentity(stored.file).catch(() => undefined) : undefined;
          if (!stat || [stat.device, stat.inode, stat.size, stat.mtime, stat.ctime].join(':') !== stored.publishedFileIdentity)
            status = 'unknown';
        }
        return { ok: true, data: { jobId, projectId, revision, nativeJobId, completedFrames, totalFrames,
          jobType: 'export', status, phase: status, recovered: true, snapshotAvailable: false,
          nextActions: status === 'failed' ? ['export.prepare'] : ['job.status'],
          ...(status === 'completed' && (withholdPath ? { pathWithheld: true } : { outputPath: stored.file })),
          ...(status === 'failed' && { recovery: 'Resolve the original failure and prepare again with a new jobId.' }),
          ...(status === 'unknown' && { recovery: 'Check the original desktop job and published output. Do not automatically repeat this export.' }),
        } };
      } catch {
        return { ok: false, code: 'UNAVAILABLE', message: 'The original export receipt cannot be checked. Do not repeat the export.' };
      }
    },
  };
}
export type DesktopExportRecovery = ReturnType<typeof createDesktopExportRecovery>;
export const productionExportSourceDigest = (project: Project) => digest(project);

/** A proved no-op still depends on the selected result being durable. */
export function productionDirectorNoChangeProof(evidence: unknown, revision: DirectorUnitRevision): ProductionRecoveryProof | undefined {
  const observed = z.object({ before: z.string(), after: z.string(),
    rootNoChangeEvidence: z.string().regex(/^[0-9a-f]{64}$/u).optional() }).safeParse(evidence);
  if (!observed.success || observed.data.before !== observed.data.after) return undefined;
  if (revision.target.kind === 'root-key') {
    return observed.data.rootNoChangeEvidence
      ? { kind: 'director-root-no-change', targetEvidence: observed.data.rootNoChangeEvidence } : undefined;
  }
  return { kind: 'director-no-change', targetEvidence: digest(observed.data.after) };
}

// Titles are shared across alternate takes. Dialogue and keys belong to
// the selected take; null is the explicit identity of a Shot without takes.
export function productionRevisionTakeOwner(project: Project, revision: DirectorUnitRevision) {
  if (revision.target.kind === 'shot-title') return undefined;
  return project.shotTakes?.find(set => set.shotId === revision.shotId)?.activeId ?? null;
}

// Hash the declared native write target, not the Project/revision. Other
// dialogues and metadata may legitimately change while the editor is offline.
export function productionRevisionBaseline(project: Project, revision: DirectorUnitRevision): string | undefined {
  const { target, shotId } = revision;
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot || shot.sharedSceneLink) return undefined;
  if (target.kind === 'shot-title') return digest(shot.name);
  const takeOwner = productionRevisionTakeOwner(project, revision);
  if (target.kind === 'dialogue-text') {
    const line = shot.dialogues.find(row => row.id === target.dialogueId);
    return line && digest([takeOwner, line.text, line.audioClipId, line.preparedAudio,
      shot.dialogueAnchors?.filter(row => row.dialogueId === line.id) ?? []]);
  }
  const layer = shot.layers.find(row => row.id === target.layerId);
  if (!layer || target.timeMs >= shot.durationMs) return undefined;
  const base = {
    'transform.offsetX': layer.x, 'transform.offsetY': layer.y, 'transform.rotationDeg': layer.rotationDeg,
    'transform.scaleX': layer.scaleX, 'transform.scaleY': layer.scaleY,
  }[target.property];
  return digest([takeOwner, layer.source, base, layer.shotMotion?.tracks.filter(track =>
    track.target.kind === 'layer' && track.property === target.property) ?? []]);
}

export async function productionCopyProof(root: string, projectId: string, jobId: string): Promise<Extract<ProductionRecoveryProof, { kind: 'copy' }>> {
  const canonical = await productionRoot(root);
  const file = path.join(canonical, PROJECT_FILE_NAME);
  const identity = await productionOutputIdentity(file);
  const project = await savedProductionProject(canonical, projectId);
  if (digest(await productionOutputIdentity(file)) !== digest(identity)) throw Error('The native copy changed during verification.');
  return { kind: 'copy', root: canonical, projectId, jobId, identity, contentDigest: digest(project) };
}

export function productionRestartState(status: ProductionRecoveryJournal['status'],
  units: readonly { state: string; step?: ProductionRecoveryStep }[], eligibleCount: number): 'cancelled' | 'unknown' | 'interrupted' | 'completed' | 'partial' {
  if (status === 'cancelled') return 'cancelled';
  if (units.some(row => row.state === 'unknown')) return 'unknown';
  if (eligibleCount) return 'interrupted';
  return units.every(row => row.state === 'verified' && row.step?.status === 'succeeded') ? 'completed' : 'partial';
}

/** Older native receipts record first motion creation as a whole object. A
 * proved root-key write that creates only its declared track can be checked
 * (and projected back) at that track without removing later sibling tracks. */
function directorRecoveryChanges(receipt: DirectorReceipt, revision?: DirectorUnitRevision): DirectorReceipt['changes'] {
  if (revision?.target.kind !== 'root-key') return receipt.changes;
  const { layerId, property } = revision.target;
  const root = [{ field: 'shots' }, { id: revision.shotId }, { field: 'layers' },
    { id: layerId }, { field: 'shotMotion' }];
  return receipt.changes.map(change => {
    if (change.before !== undefined || JSON.stringify(change.path) !== JSON.stringify(root)) return change;
    const motion = ShotMotionSchema.safeParse(change.after);
    if (!motion.success || Object.keys(motion.data).some(key => key !== 'tracks') || motion.data.tracks.length !== 1) return change;
    const track = motion.data.tracks[0]!;
    if (track.target.kind !== 'layer' || track.target.layerId !== layerId || track.property !== property) return change;
    return { ...change, path: [...change.path, { field: 'tracks' },
      { track: animationTargetIdentity(track.target) + '/' + property }], after: track };
  });
}

export async function verifyProductionRecoveryProof(proof: ProductionRecoveryProof, project: Project,
  readDirector: (reviewId: string) => Promise<DirectorReceipt>, revision?: DirectorUnitRevision): Promise<boolean> {
  try {
    switch (proof.kind) {
      case 'no-change': return !revision; // Legacy revision no-ops lack durable target evidence.
      case 'director-root-no-change': return !!revision && proof.targetEvidence === observeDirectorRootTrackEvidence(project, revision);
      case 'director-no-change': return !!revision && revision.target.kind !== 'root-key' &&
        proof.targetEvidence === digest(observeDirectorUnitTarget(project, revision));
      case 'director': {
        const receipt = await readDirector(proof.reviewId);
        const capture = receipt.capture;
        return receipt.changes.length > 0 && capture?.sessionId === proof.sessionId && capture.instanceId === proof.instanceId &&
          capture.beforeRevision === proof.beforeRevision && capture.afterRevision === proof.afterRevision &&
          directorRecoveryChanges(receipt, revision).every(change => {
            const current = readRehearsalValue(project, change.path);
            return change.after === undefined ? current.value === undefined : current.found && digest(current.value) === digest(change.after);
          });
      }
      case 'shots': return proof.ids.every(id =>
        project.shots.some(shot => shot.id === id) && project.genesisScriptSources?.some(source => source.shots.some(shot => shot.shotId === id)));
      case 'copy': {
        const current = await productionCopyProof(proof.root, proof.projectId, proof.jobId);
        return current.root === proof.root && current.contentDigest === proof.contentDigest &&
          digest(current.identity) === digest(proof.identity);
      }
      case 'export': return (await productionExportEvidence(proof, project)) === 'verified-file';
    }
  } catch {
    return false; // Missing evidence cannot make one of the writes eligible to replay.
  }
}

async function productionExportEvidence(proof: Extract<ProductionRecoveryProof, { kind: 'export' }>, project: Project) {
  const file = await productionOutputIdentity(proof.file).catch(() => undefined);
  if (!file || Object.entries(file).some(([key, value]) => proof.identity[key as keyof typeof file] !== value))
    return 'file-unavailable' as const;
  return proof.sourceDigest === productionExportSourceDigest(project)
    ? 'verified-file' as const : 'historical-file' as const;
}

type DependencyReceipt = Pick<ProductionRecoveryStep, 'status' | 'shotAliases' | 'slotAliases'> &
  { importedMedia?: { assetId: string; kind: string } };

const ownAlias = <T,>(values: Record<string, T> | undefined, id: string) =>
  values && Object.hasOwn(values, id) ? values[id] : undefined;

/** Resolve exactly the declared native product for both inspection and
 * dispatch. A partial receipt is not blanket success for other operations. */
export function productionUnitInputs(unit: ProductionScriptUnit,
  read: (id: string) => DependencyReceipt | undefined) {
  const observe = 'observe' in unit ? unit.observe : undefined;
  const observedShot = observe && ownAlias(read(observe.unitId)?.shotAliases, observe.shotAlias);
  const requiredSlots = ('slotReferences' in unit ? unit.slotReferences ?? [] : []).map(ref => ({
    ref, slot: ownAlias(read(ref.unitId)?.slotAliases, ref.alias),
  }));
  const requiredAudio = ('audioFromUnit' in unit ? Object.entries(unit.audioFromUnit ?? {}) : [])
    .map(([ordinal, id]) => ({ ordinal, id, media: read(id)?.importedMedia }));
  const missingSlot = requiredSlots.find(item => !item.slot);
  const missingAudio = requiredAudio.find(item => item.media?.kind !== 'audio');
  const dependency = unit.dependsOn?.find(id => {
    const status = read(id)?.status;
    return status !== 'succeeded' && !(status === 'partial' &&
      ((id === observe?.unitId && observedShot) || requiredSlots.some(item => item.ref.unitId === id && item.slot)));
  });
  return { observedShot, requiredSlots, requiredAudio, missingSlot, missingAudio, dependency };
}

/** Read-only view shared with the native series rough-cut checklist. */
export async function inspectProductionRestart(journal: ProductionRecoveryJournal, project: Project,
  readDirector: (reviewId: string) => Promise<DirectorReceipt>) {
    const steps = new Map<string, ProductionRecoveryStep>();
    const plan = typeof journal.plan === 'string' ? [] : journal.plan.units;
    const revisions = new Map(plan.flatMap(unit => 'revise' in unit ? [[unit.id, unit.revise] as const] : []));
    const receipts = new Map<string, Promise<DirectorReceipt>>();
    const receipt = (id: string) => {
      const existing = receipts.get(id);
      if (existing) return existing;
      const pending = Promise.resolve().then(() => readDirector(id));
      receipts.set(id, pending);
      return pending;
    };
    // The Main-owned Director file is written before the journal can mark the
    // unit settled. Recover that exact proof, never a matching saved value by
    // itself, if interruption left the original dispatch without a final stamp.
    const originalRows = await Promise.all(journal.units.map(async row => {
      const unit = plan.find(item => item.id === row.id);
      const exportProof = row.proof?.kind === 'export' ? row.proof : undefined;
      const exportDispatch = row.exportDispatch;
      // The formal job may have published and recorded its evidence before
      // the enclosing unit's final stamp. Only the original recorded job,
      // destination and captured version can recover that result.
      if (exportProof?.sourceDigest) {
        const key = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
        const destination = unit && 'exportMedia' in unit ? unit.exportMedia.outputPath : undefined;
        const match = destination && (key(exportProof.file) === key(destination) ||
          await Promise.all([realpath(exportProof.file), realpath(destination)])
            .then(([a, b]) => key(a) === key(b), () => false));
        if (!match || !exportProof.nativeJobId || !exportDispatch || exportProof.jobId !== row.original?.jobId ||
            exportProof.sourceDigest !== exportDispatch.sourceDigest ||
            (row.state === 'settled' && (row.step?.exportJobId !== exportProof.jobId || row.step.revision !== exportDispatch.revision))) {
          return { ...row, state: 'unknown' as const, proof: undefined };
        }
        if (row.state === 'in-flight' || row.state === 'unknown' || row.state === 'cancelled') {
          const step: ProductionRecoveryStep = { id: row.id, status: 'succeeded',
            revision: exportDispatch.revision, exportJobId: exportProof.jobId };
          return { ...row, state: 'settled' as const, proof: exportProof, step };
        }
      }

      const revision = revisions.get(row.id);
      const reviewId = row.original?.requestId;
      const dispatch = row.directorDispatch;
      if (!revision || !reviewId || !dispatch || (row.state !== 'in-flight' && row.state !== 'unknown')) return row;
      const saved = await receipt(reviewId).catch(() => undefined);
      const afterRevision = dispatch.beforeRevision + 1;
      if (!saved?.capture || saved.id !== reviewId || saved.revisionOf || saved.shotIds.length !== 1 ||
          saved.shotIds[0] !== revision.shotId || saved.capture.sessionId !== dispatch.sessionId ||
          saved.capture.instanceId !== dispatch.instanceId || saved.capture.beforeRevision !== dispatch.beforeRevision ||
          saved.capture.afterRevision !== afterRevision) return row;
      const proof: ProductionRecoveryProof = { kind: 'director', reviewId, ...dispatch, afterRevision };
      const step: ProductionRecoveryStep = { id: row.id, status: 'succeeded', revision: afterRevision,
        shotIds: saved.shotIds, directorReviewId: reviewId };
      // Keep the original dispatch metadata and let the same saved native target
      // and take-owner verification below determine whether it counts as settled.
      return { ...row, state: 'settled' as const, proof, step };
    }));
    // The original plan is topological. Only explicitly declared ancestors
    // can supply a successor's expected write (never an unrelated sibling).
    const dependencies = new Map<string, ReadonlySet<string>>();
    for (const unit of plan) {
      const ancestors = new Set(unit.dependsOn);
      for (const id of unit.dependsOn ?? []) {
        for (const ancestor of dependencies.get(id) ?? []) ancestors.add(ancestor);
      }
      dependencies.set(unit.id, ancestors);
    }
    // A root key can change interpolation throughout its track, which is the
    // scope hashed by productionRevisionBaseline. Key time is not that scope.
    const writeScope = (write: DirectorUnitRevision) => {
      const { shotId, target } = write;
      if (target.kind === 'shot-title') return digest([shotId, target.kind]);
      if (target.kind === 'dialogue-text') return digest([shotId, target.kind, target.dialogueId]);
      return digest([shotId, target.kind, target.layerId, target.property]);
    };
    async function withoutVerifiedWrites(revision: DirectorUnitRevision, include: (id: string) => boolean) {
      const wanted = writeScope(revision);
      let baseline = project;
      // Reverse authenticated writes in this baseline scope on an in-memory projection
      // only. The real current Project is never altered by restart inspection.
      for (const row of [...originalRows].reverse()) {
        if (!include(row.id)) continue;
        const write = revisions.get(row.id);
        if (!write || writeScope(write) !== wanted || row.state !== 'settled' ||
            row.step?.status !== 'succeeded' || row.proof?.kind !== 'director' ||
            row.takeOwner !== productionRevisionTakeOwner(project, write) ||
            !await verifyProductionRecoveryProof(row.proof, baseline, receipt, write)) continue;
        const proof = await receipt(row.proof.reviewId);
        const reversed = applyRehearsalChanges(baseline, invertRehearsalChanges(directorRecoveryChanges(proof, write)));
        if (reversed.conflicts.length) return undefined;
        baseline = reversed.project;
      }
      return baseline;
    }
    const units = await Promise.all(originalRows.map(async row => {
      const revision = revisions.get(row.id);
      if (row.state === 'pending' && revision) {
        const original = row.baselineDigest
          ? await withoutVerifiedWrites(revision, id => dependencies.get(row.id)?.has(id) === true) : undefined;
        const conflict = !original || row.baselineDigest !== productionRevisionBaseline(original, revision);
        if (conflict) {
          steps.set(row.id, { id: row.id, status: 'blocked' });
          return { id: row.id, state: 'unknown' as const,
            conflict: row.baselineDigest ? 'target-changed' as const : 'baseline-unavailable' as const };
        }
      }
      const ownerMatches = !revision || row.takeOwner === productionRevisionTakeOwner(project, revision);
      const proofProject = revision && row.state === 'settled' && (row.proof?.kind === 'director' || row.proof?.kind === 'director-no-change' || row.proof?.kind === 'director-root-no-change') && ownerMatches
        ? await withoutVerifiedWrites(revision, id => dependencies.get(id)?.has(row.id) === true) : project;
      const exportEvidence = row.proof?.kind === 'export' ? await productionExportEvidence(row.proof, project) : undefined;
      const verified = row.state === 'settled' && row.step && row.proof && ownerMatches && proofProject &&
        recoveryAliasesExist(row.step, project) && (exportEvidence ? exportEvidence === 'verified-file'
          : await verifyProductionRecoveryProof(row.proof, proofProject, receipt, revision));
      // Only records validated by the original native writer are ever seeded.
      const prior = row.step;
      const state = verified ? 'verified' as const : row.state === 'settled' || row.state === 'in-flight' ? 'unknown' as const : row.state;
      if (state === 'verified' && prior) steps.set(row.id, prior);
      else if (state !== 'pending') steps.set(row.id, { id: row.id,
        status: state === 'verified' ? 'unknown' : state });
      const output = row.proof?.kind === 'copy' ? { kind: 'copy', projectRoot: row.proof.root, jobId: row.proof.jobId }
        : row.proof?.kind === 'export' ? { kind: 'export', outputPath: row.proof.file, jobId: row.proof.jobId } : undefined;
      return { id: row.id, state, ...(verified && prior ? { step: prior, ...(output ? { output } : {}) } : {}),
        ...(exportEvidence && { exportEvidence }),
        ...(row.original ? { original: row.original } : {}) };

    }));
    const planned = new Map(plan.map(unit => [unit.id, unit]));
    const canContinue = new Set<string>();
    const conditional: string[] = [];
    const blocked = new Map<string, ProductionRecoveryBlocker>();
    const candidates = plan.flatMap(unit => {
      if (units.find(row => row.id === unit.id)?.state !== 'pending') return [];
      const inputs = productionUnitInputs(unit, id => steps.get(id) ?? (canContinue.has(id) ? { status: 'succeeded' } : undefined));
      // A pending producer is not a receipt. Include only explicitly
      // declared matching products in the conditional dispatch envelope.
      // The live dispatcher still resolves every input against actual steps.
      const missingSlot = inputs.requiredSlots.find(({ ref, slot }) => {
        if (slot) return false;
        const producer = planned.get(ref.unitId);
        return !unit.dependsOn?.includes(ref.unitId) || !canContinue.has(ref.unitId) || !producer ||
          !('script' in producer) || ownAlias(producer.slotAliases, ref.alias)?.kind !== ref.target.kind;
      });
      const dependency = inputs.missingAudio?.id ??
        ('observe' in unit && !inputs.observedShot ? unit.observe.unitId : inputs.dependency);
      const reason: ProductionRecoveryBlocker | undefined = missingSlot
        ? { kind: 'missing-slot', unitId: missingSlot.ref.unitId, alias: missingSlot.ref.alias }
        : dependency ? { kind: 'dependency', unitId: dependency } : undefined;
      if (reason) {
        blocked.set(unit.id, reason);
        return [];
      }
      if (unit.dependsOn?.some(id => canContinue.has(id))) conditional.push(unit.id);
      canContinue.add(unit.id);
      return [unit.id];
    });
    const eligible = journal.status === 'cancelled' ? [] : candidates;
    return { data: { operationId: journal.operationId, baseRevision: journal.baseRevision, durable: true,
      ...(journal.portableClaim && { portableClaim: journal.portableClaim }),
      status: productionRestartState(journal.status, units, eligible.length),
      units: units.map(row => {
        const blockedBy = blocked.get(row.id);
        return { ...row, ...(blockedBy && { blockedBy }) };
      }),
      eligible, conditional: journal.status === 'cancelled' ? [] : conditional }, steps };
}

/** Selected native checkpoint projection, never a copied executable plan or
 * journal. External result paths, signatures, and dispatch credentials stay
 * in the original recovery owner. The recipient must authorize new work. */
export async function capturePortableProductionProgress(store: ReturnType<typeof createProductionRecoveryStore>,
  operationId: string, root: string, project: Project, revision: number,
  readDirector: (reviewId: string) => Promise<DirectorReceipt>): Promise<PortableProductionProgress> {
  const journal = await store.read(operationId);
  if (!journal || journal.root !== await productionRoot(root) || journal.projectId !== project.id ||
      journal.status === 'active' || typeof journal.plan === 'string' || !('units' in journal.plan))
    throw Error('Select an existing stopped production checkpoint for this saved Project.');
  const checkpointDigest = digest(journal);
  const evidence = await inspectProductionRestart(journal, project, readDirector);
  const plan = journal.plan.units;
  const units: PortableProductionProgress['units'] = evidence.data.units.map((row, index) => {
    const unit = plan[index]!;
    const inputs = productionUnitInputs(unit, id => evidence.steps.get(id));
    const step = 'step' in row ? row.step : undefined;
    const original = journal.units[index]?.original;
    const assets = [...Object.values(step?.slotAliases ?? {}), ...inputs.requiredSlots.flatMap(item => item.slot ? [item.slot] : [])]
      .flatMap(slot => slot.binding.kind === 'image' ? [slot.binding.assetId] : []);
    const state = row.state === 'verified' ? step?.status === 'succeeded' ? 'verified' : 'partial'
      : row.state === 'pending' ? (journal.status === 'cancelled' ? 'cancelled' : 'unstarted') : row.state;
    let continuation: PortableRootKeyContinuation | undefined;
    const savedUnit = journal.units[index]!;
    if (!journal.portableClaim && state === 'unstarted' && !original && !savedUnit.directorDispatch &&
        !savedUnit.exportDispatch && !savedUnit.step && !savedUnit.proof &&
        journal.status === 'stopped' && evidence.data.eligible.includes(unit.id) &&
        'revise' in unit && unit.revise.target.kind === 'root-key' && savedUnit.takeOwner === null && savedUnit.baselineDigest) {
      const scope = portableRootKeyScope(project, unit.revise);
      const selected = unit.revise.candidates.find(candidate => candidate.id === unit.revise.select);
      const baselineDigest = productionRevisionBaseline(project, unit.revise);
      if (scope && baselineDigest && typeof selected?.value === 'number') {
        const intent = { shotId: unit.revise.shotId, layerId: unit.revise.target.layerId,
          timeMs: unit.revise.target.timeMs, property: unit.revise.target.property,
          value: selected.value, baselineDigest, ...scope };
        if (!unit.dependsOn?.length && baselineDigest === savedUnit.baselineDigest) {
          continuation = { kind: 'numeric-root-key', ...intent };
        } else if (unit.dependsOn?.length === 1) {
          // Extend only the exact same native bitmap prop with one already
          // settled authored producer. The existing restart owner verified
          // its receipt (including the predecessor's write when computing
          // the successor baseline). Export a narrow proof, never the plan,
          // dispatch authority or an instruction to execute the producer.
          const id = unit.dependsOn[0]!;
          const priorUnit = plan.find(candidate => candidate.id === id);
          const priorRow = journal.units.find(candidate => candidate.id === id);
          const priorEvidence = evidence.data.units.find(candidate => candidate.id === id);
          if (priorUnit && 'revise' in priorUnit && !priorUnit.dependsOn?.length &&
              priorRow?.state === 'settled' && priorRow.takeOwner === null &&
              (priorRow.proof?.kind === 'director' || priorRow.proof?.kind === 'director-root-no-change') &&
              priorEvidence?.state === 'verified' && evidence.steps.get(id)?.status === 'succeeded' &&
              priorUnit.revise.shotId === intent.shotId && priorUnit.revise.target.kind === 'root-key' &&
              priorUnit.revise.target.layerId === intent.layerId &&
              (priorUnit.revise.target.property !== intent.property || priorUnit.revise.target.timeMs !== intent.timeMs)) {
            const priorSelected = priorUnit.revise.candidates.find(candidate => candidate.id === priorUnit.revise.select);
            const trackDigest = observeDirectorRootTrackEvidence(project, priorUnit.revise);
            if (trackDigest && typeof priorSelected?.value === 'number') {
              continuation = { kind: 'dependent-root-key', ...intent, producer: {
                unitId: id, timeMs: priorUnit.revise.target.timeMs, property: priorUnit.revise.target.property,
                value: priorSelected.value, trackDigest } };
            }
          }
        }
        if (continuation) assets.push(scope.assetId);
      }
    }
    return { id: row.id, dependsOn: unit.dependsOn ?? [], state, ...(original && { original }), ...(continuation && { continuation }),
      assetIds: [...new Set([...assets, ...('script' in unit ? Object.values(unit.audioByOrdinal ?? {})
        .flatMap(audio => audio.audioAssetId && project.assets.some(asset => asset.id === audio.audioAssetId) ? [audio.audioAssetId] : []) : [])])],
      ...(row.blockedBy && { sourceBlocker: row.blockedBy }) };
  });
  const after = await store.read(operationId);
  if (!after || digest(after) !== checkpointDigest) throw Error('Production checkpoint changed while sealing.');
  return { operationId, originProjectId: project.id, sourceRevision: revision, sourceStatus: journal.status,
    checkpointDigest, planDigest: digest(journal.plan), units };
}

/** A new local authorization creates only the existing native stopped
 * recovery journal; the native production.resume performs the actual edit.
 * No claimed operation is executed by sealing, receiving, or claiming. */
export async function claimPortableProductionUnit(store: ReturnType<typeof createProductionRecoveryStore>, service: ProjectService,
  request: { projectRoot: string; projectId: string; sha256: string; sourceOperationId: string; sourceUnitId: string; authorize: 'claim-unstarted-unit' }) {
  const operationId = portableTargetOperationId(request.projectId, request.sourceOperationId, request.sourceUnitId);
  if (operationId === request.sourceOperationId || request.authorize !== 'claim-unstarted-unit') throw Error('Explicit target authorization is required.');
  return service.withSavedSnapshot(request.projectRoot, async document => {
    if (document.project.id !== request.projectId) throw Error('The receiving Project identity changed.');
    const root = await productionRoot(document.projectRoot);
    const prior = await store.read(operationId);
    if (prior) {
      if (prior.projectId !== request.projectId || prior.root !== root || prior.portableClaim?.sourceOperationId !== request.sourceOperationId ||
          prior.portableClaim.sourceUnitId !== request.sourceUnitId || prior.portableClaim.packageSha256 !== request.sha256)
        throw Error('The original target claim belongs to different evidence.');
      return { operationId, portableClaim: prior.portableClaim, status: 'already-claimed', wroteProject: false, authorization: 'target-local-claim-only',
        next: 'query-target-operation-only' };
    }
    const claim = await verifyPortableClaimTarget(document.projectRoot, document.project, request.sha256, request.sourceOperationId, request.sourceUnitId);
    if (claim.operationId !== operationId || productionRevisionTakeOwner(document.project, claim.unit.revise) !== null ||
        productionRevisionBaseline(document.project, claim.unit.revise) !== claim.baselineDigest) throw Error('The receiving revision baseline changed.');
    const journal: ProductionRecoveryJournal = { version: 1, operationId, root, projectId: request.projectId,
      signature: digest(['portable-claim', request.projectId, claim.origin, claim.unit]), baseRevision: 0, status: 'stopped',
      portableClaim: claim.origin, plan: { units: [claim.unit] },
      units: [{ id: claim.unit.id, state: 'pending', baselineDigest: claim.baselineDigest, takeOwner: null }] };
    await store.write(journal, true);
    return { operationId, portableClaim: claim.origin, status: 'claimed-unstarted', wroteProject: false, authorization: 'target-local-claim-only',
      next: 'explicit-production-resume' };
  });
}

/** Reconcile the retained receiver evidence immediately before resuming an
 * unstarted claimed native unit, including the actual selected media bytes.
 * A previously executed/unknown unit is never made pending by this check. */
export async function verifyPortableClaimResume(service: ProjectService, root: string, journal: ProductionRecoveryJournal) {
  if (!journal.portableClaim || journal.units.length !== 1 || journal.units[0]?.state !== 'pending' ||
      journal.units[0].original || journal.units[0].directorDispatch || journal.units[0].proof) throw Error('No unstarted claimed unit.');
  const origin = journal.portableClaim;
  return service.withSavedSnapshot(root, async document => {
    if (document.project.id !== journal.projectId || await productionRoot(document.projectRoot) !== journal.root)
      throw Error('The receiving Project identity changed.');
    const claim = await verifyPortableClaimTarget(document.projectRoot, document.project, origin.packageSha256, origin.sourceOperationId, origin.sourceUnitId);
    if (claim.operationId !== journal.operationId || stableReceiptJson(claim.origin) !== stableReceiptJson(origin) ||
        stableReceiptJson({ units: [claim.unit] }) !== stableReceiptJson(journal.plan) ||
        claim.baselineDigest !== journal.units[0]?.baselineDigest ||
        productionRevisionBaseline(document.project, claim.unit.revise) !== claim.baselineDigest ||
        productionRevisionTakeOwner(document.project, claim.unit.revise) !== null)
      throw Error('The original claimed revision or dependency evidence changed.');
  });
}
