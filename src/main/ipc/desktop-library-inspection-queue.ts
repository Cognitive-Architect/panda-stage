import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { KnowledgeGuard } from '../services/arsenal-knowledge-witness';
import { legacyInspectionQueueOwner } from '../services/arsenal-queue-identity';
import { z } from 'zod';
import { LibraryInspectionCandidateSchema, LibraryInspectionConsumerIdsSchema, LibrarySurveyRequestSchema, type DesktopAutomationResult, type LibraryInspectionQueueAction } from '../../shared/desktop-automation-api';
import type { createDesktopFlaInspectionJobs } from './desktop-automation-fla';
import type { ArsenalShelf } from './arsenal-shelf';
import { ArsenalSceneCueSchema, type ArsenalHandoffPresentationPins, type ArsenalInspectionHandoff, type LibraryScanCoverage } from '../../shared/fla-library-api';
import { matchesSelectedSourceSync, splitSelectedSourceVersion } from '../services/selected-source-version';
import { inspectDesktopLibrary, resolveLibrarySource, openLibraryRoot, libraryTargetCode, searchDesktopLibrary, type SymbolSource } from './desktop-automation-library';
import { stageSymbolMatcher } from '../services/fla-stage-symbols';
import { outerZipVersion } from '../services/fla-library-zip';
import { HashService } from '../services/HashService';
import { isLibraryDescendant } from './desktop-automation-library-index';
import { ProjectOperationCoordinator } from '../services/ProjectOperationCoordinator';
import { readBoundedJsonFile, writeDurableJsonFile } from '../services/fla-commit-primitives';

const Item = z.strictObject({
  id: z.uuid(), candidate: LibraryInspectionCandidateSchema, cue: ArsenalSceneCueSchema.optional(), consumerIds: LibraryInspectionConsumerIdsSchema.optional(),
  budgetRoot: z.string().min(1).max(32_767).refine(value => path.isAbsolute(value)).optional(), admitted: z.literal(true).optional(),
  state: z.enum(['pending', 'checking', 'completed', 'failed', 'retired']),
  phase: z.enum(['pinning', 'inspection', 'retaining']).optional(),
  sourceVersion: z.string().min(1).max(512).optional(),
  sourcePath: z.string().min(1).max(32_767).refine(value => path.isAbsolute(value)).optional(), jobId: z.uuid().optional(),
  previewSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(), shelfId: z.uuid().optional(),
  continuation: z.enum(['resume-exact', 'restart-item', 'retained', 'retired-unknown']).optional(),
  reason: z.string().max(120).optional(), elapsedMs: z.int().nonnegative().optional(),
});
const Budget = z.strictObject({ root: z.string().min(1).max(32_767),
  requestedRoot: z.string().min(1).max(32_767).refine(value => path.isAbsolute(value)), canonical: z.string().min(1).max(32_767)
  .refine(value => path.isAbsolute(value)), initialLimit: z.int().min(0).max(12), limit: z.int().min(0).max(12) });
type SurveyRequest = z.infer<typeof LibrarySurveyRequestSchema>;
const SurveySource = z.strictObject({
  root: z.string(), canonical: z.string().optional(), fileOffset: z.int().nonnegative(),
  nextFileOffset: z.int().nonnegative().nullable(), discovered: z.int().nonnegative(),
  parsed: z.int().nonnegative(), observedNames: z.int().nonnegative(), reusableSources: z.int().nonnegative(),
  reusedNames: z.int().nonnegative(), evidenceUnknown: z.int().nonnegative(), anomalies: z.int().nonnegative(),
  outsideWindow: z.enum(['unknown', 'none']), elapsedMs: z.int().nonnegative(), matchedRequirements: z.array(z.int().nonnegative()).max(12),
});
const SurveyReceipt = z.strictObject({ request: LibrarySurveyRequestSchema, sources: z.array(SurveySource).min(1).max(4),
  measuredInspectionSamples: z.int().nonnegative(), estimatedDurationMs: z.int().nonnegative().nullable(),
  discoveryMs: z.int().nonnegative(),
  recheck: z.array(z.strictObject({ candidate: LibraryInspectionCandidateSchema,
    reason: z.enum(['changed-version', 'new-candidate']), previousItemId: z.uuid().optional() })).max(12).optional(),
  requirementCandidates: z.array(z.strictObject({ index: z.int().min(0).max(11), candidate: LibraryInspectionCandidateSchema })).max(12).optional(),
});
type SurveyRecord = z.infer<typeof SurveyReceipt>;
type SurveySourceRecord = z.infer<typeof SurveySource>;
const Batch = z.strictObject({
  id: z.uuid(), mode: z.enum(['queued', 'cancelled', 'stopped']),
  items: z.array(Item).min(1).max(12), budgets: z.array(Budget).min(1).max(12).optional(), finishedAt: z.number().int().optional(),
  consumerRevision: z.int().nonnegative().optional(), removedConsumerIds: z.array(z.uuid()).max(144).optional(), currentConsumerId: z.uuid().optional(),
  initialCurrentConsumerId: z.uuid().optional(), manualOrder: z.literal(true).optional(), survey: SurveyReceipt.optional(),
});
const Queue = z.strictObject({ version: z.literal(1), owner: z.uuid().optional(), batches: z.array(Batch).max(16) }).refine(
  state => new Set(state.batches.map(batch => batch.id)).size === state.batches.length &&
    state.batches.every(batch => new Set(batch.items.map(item => item.id)).size === batch.items.length &&
      (!batch.budgets ? batch.items.every(item => !item.budgetRoot && !item.admitted) :
        new Set(batch.budgets.map(scope => scope.canonical)).size === batch.budgets.length &&
        batch.budgets.every(scope => scope.initialLimit <= scope.limit &&
          batch.items.filter(item => item.budgetRoot === scope.canonical && item.admitted).length <= scope.limit &&
          batch.items.some(item => item.budgetRoot === scope.canonical)) &&
        batch.items.every(item => batch.budgets!.some(scope => scope.canonical === item.budgetRoot) &&
          (item.state === 'pending' || item.state === 'retired' || !!item.admitted))) &&
      (batch.consumerRevision === undefined
        ? batch.removedConsumerIds === undefined && batch.currentConsumerId === undefined && batch.initialCurrentConsumerId === undefined &&
          batch.items.every(item => !item.consumerIds && item.state !== 'retired')
        : !!batch.removedConsumerIds && new Set(batch.removedConsumerIds).size === batch.removedConsumerIds.length &&
          batch.items.every(item => !!item.consumerIds &&
            (item.state === 'retired' ? !needed(batch, item) : item.state !== 'pending' && item.state !== 'failed' || needed(batch, item))) &&
          batch.removedConsumerIds.every(id => batch.items.some(item => item.consumerIds?.includes(id))) &&
          (!batch.initialCurrentConsumerId || batch.items.some(item => item.consumerIds?.includes(batch.initialCurrentConsumerId!))) &&
          (!batch.currentConsumerId || !batch.removedConsumerIds.includes(batch.currentConsumerId) &&
            batch.items.some(item => item.consumerIds?.includes(batch.currentConsumerId!)))) &&
      batch.items.every(item => (item.phase !== 'retaining' || !!item.sourceVersion && !!item.previewSha256) &&
        (item.state !== 'completed' || !!item.shelfId && !!item.sourceVersion && !!item.previewSha256))),
  'Invalid inspection queue identity.',
);
type QueueState = z.infer<typeof Queue>;
/** Validate a locally recovered legacy snapshot against the actual queue contract. */
export function validateInspectionQueueSnapshot(bytes: Buffer) {
  Queue.parse(JSON.parse(bytes.toString('utf8')));
}
type InspectionItem = z.infer<typeof Item>;
type InspectionBatch = z.infer<typeof Batch>;
type Jobs = ReturnType<typeof createDesktopFlaInspectionJobs>;
function consumers(batch: InspectionBatch, item: InspectionItem) {
  return item.consumerIds?.filter(id => !batch.removedConsumerIds?.includes(id));
}
function needed(batch: InspectionBatch, item: InspectionItem) {
  const refs = consumers(batch, item);
  return refs === undefined || refs.length > 0;
}
function retire(item: InspectionItem, retainUnknown = item.phase === 'retaining') {
  const failedReason = item.state === 'failed' ? item.reason : undefined;
  item.state = 'retired';
  item.reason = retainUnknown ? 'RETAIN_RESULT_UNKNOWN' : failedReason ?? 'CONSUMERS_REMOVED';
  item.continuation = retainUnknown ? 'retired-unknown' : undefined;
}

const maxBytes = 2 * 1024 * 1024;
const ok = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data });
const failed = (message: string): DesktopAutomationResult => ({ ok: false, code: 'INVALID_REQUEST', message });
const isPending = (item: InspectionItem) => item.state === 'pending' || item.state === 'checking';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** The batch owns order and durable receipts only; parsing, rendering,
 * cancellation, and retained choices remain with their existing native owners. */
export function createDesktopLibraryInspectionQueue(userData: string, jobs: Jobs, shelf: ArsenalShelf, assertDirectory: KnowledgeGuard = () => undefined,
  readQueue?: (file: string) => Promise<Buffer>,
  directoryIndex?: ReturnType<typeof import('./desktop-automation-library-index').createDesktopLibraryDirectoryIndex>,
  queueOwner?: () => string | undefined) {
  const file = path.join(userData, 'arsenal-inspection-queue-v1.json');
  const operations = new ProjectOperationCoordinator();
  const hashes = new HashService();
  let state: QueueState | undefined, closed = false, foregroundBlocked = false, pumping = false;
  let timer: NodeJS.Timeout | undefined, controller: AbortController | undefined;
  let active: { batchId: string; itemId: string } | undefined;

  // The queue writes its own atomic snapshots; any other replacement after a
  // successful read is unknown rather than authority to overwrite the file.
  const fileVersion = () => {
    const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!info) return undefined;
    if (!info.isFile() || info.nlink !== 1n) throw Error('Invalid inspection queue file.');
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
  };
  let boundVersion: string | undefined;
  const assertQueue = () => {
    assertDirectory('queue');
    if (state && fileVersion() !== boundVersion) {
      // The migration owner may create the previously never-used empty queue
      // when scheduling a move. It can only join before the first admission.
      // Instead of treating it as the old empty snapshot, reopen and verify it.
      if (!boundVersion && !state.batches.length && queueOwner?.()) state = undefined;
      else throw Error('Inspection queue changed; recover the original queue.');
    }
  };
  async function persist(next: QueueState) {
    assertQueue();
    const owner = queueOwner?.() ?? next.owner ?? randomUUID();
    if (next.owner && owner !== next.owner) throw Error('Inspection queue owner changed.');
    const snapshot = Queue.parse({ ...next, ...(owner && { owner }) });
    const baseline = fileVersion();
    let rollbackWitness: (() => void) | undefined;
    try {
      await writeDurableJsonFile(snapshot, { targetPath: file, temporaryPath: file + '.' + randomUUID() + '.tmp',
        maxBytes, label: 'Library inspection queue', beforeWrite: assertWrite, afterSync: assertWrite,
        beforePublish: () => {
          assertWrite();
          rollbackWitness = assertDirectory.recordQueue?.(Buffer.from(JSON.stringify(snapshot) + '\n'));
        } });
    } catch (error) {
      // Only a provably unpublished replacement permits restoring the old
      // checkpoint. On a process interruption an old snapshot is unknown.
      if (fileVersion() === baseline) rollbackWitness?.();
      throw error;
    }
    boundVersion = fileVersion();
    state = snapshot;
    function assertWrite() {
      assertQueue();
      if (fileVersion() !== baseline || (queueOwner?.() ?? owner) !== owner)
        throw Error('Inspection queue changed; recover the original queue.');
    }
  }
  async function load() {
    assertQueue();
    if (state) return state;
    const before = fileVersion();
    let legacyOwner: string | undefined;
    const loaded = await readBoundedJsonFile(file, maxBytes, Queue, 'Library inspection queue', async path => {
      const bytes = await (readQueue ?? readFile)(path);
      legacyOwner = legacyInspectionQueueOwner(bytes);
      return bytes;
    });
    if (fileVersion() !== before) throw Error('Inspection queue changed during read.');
    // The generic reader intentionally returns null for ENOENT. Recheck the
    // placement's queue guard before treating that as a first-time empty store.
    if (loaded) assertQueue();
    else assertDirectory('queue-missing');
    const saved: QueueState = loaded ?? { version: 1, batches: [] };
    if (loaded && !saved.owner) saved.owner = legacyOwner;
    boundVersion = before;
    let changed = false;
    for (const batch of saved.batches) {
      if (batch.mode === 'queued' && batch.items.some(isPending)) {
        batch.mode = 'stopped';
        changed = true;
      }
      for (const item of batch.items) if (item.state === 'checking') {
        // A Main restart has no live parser session. Retaining is separately
        // reconciled from the existing shelf before any new inspection.
        if (!needed(batch, item)) retire(item);
        else { item.state = 'pending'; item.continuation = item.phase === 'retaining' ? 'resume-exact' : 'restart-item'; }
        changed = true;
      }
      if (batch.consumerRevision !== undefined && !batch.items.some(isPending) && !batch.finishedAt) {
        batch.finishedAt = Date.now(); changed = true;
      }
      if (batch.mode === 'cancelled' && !batch.finishedAt) {
        // The draining process no longer exists. Preserve the cancelled
        // remainder and produce its terminal notification on reopen.
        batch.finishedAt = Date.now();
        changed = true;
      }
    }
    if (changed) await persist(saved);
    else state = saved;
    return state!;
  }
  const read = <T>(fn: (current: QueueState) => T) => operations.runExclusive(file, async () => fn(await load()));
  const change = <T>(fn: (next: QueueState) => T) => operations.runExclusive(file, async () => {
    if (closed) throw Error('Inspection queue closed.');
    const next = Queue.parse(await load());
    const result = fn(next);
    await persist(next);
    return result;
  });
  function locate(state: QueueState, batchId: string, itemId: string) {
    return state.batches.find(batch => batch.id === batchId)?.items.find(item => item.id === itemId);
  }
  const charged = (batch: InspectionBatch, canonical: string) => batch.items.filter(item => item.budgetRoot === canonical && item.admitted).length;
  function admittedByBudget(batch: InspectionBatch, item: InspectionItem) {
    if (!batch.budgets || item.admitted) return true;
    const scope = batch.budgets.find(row => row.canonical === item.budgetRoot);
    return !!scope && charged(batch, scope.canonical) < scope.limit;
  }
  const isCurrent = (batch: InspectionBatch, item: InspectionItem) =>
    !!batch.currentConsumerId && !!consumers(batch, item)?.includes(batch.currentConsumerId);
  function nextItem(batch: InspectionBatch) {
    const eligible = batch.items.filter(item => item.state === 'pending' && needed(batch, item) && admittedByBudget(batch, item));
    return eligible.find(item => isCurrent(batch, item)) ?? eligible[0];
  }
  function nextBatch(current: QueueState) {
    const eligible = current.batches.flatMap(batch => {
      const item = batch.mode === 'queued' && !batch.items.some(row => row.state === 'checking') && nextItem(batch);
      return item ? [{ batch, item }] : [];
    });
    // An explicitly placed, runnable batch is an order boundary. Automatic
    // current-shot priority may reorder the preceding automatic batches,
    // but must not jump over the director's manually positioned batch.
    const boundary = eligible.findIndex(({ batch }) => batch.manualOrder);
    const automatic = boundary === -1 ? eligible : eligible.slice(0, boundary);
    return (automatic.find(({ batch, item }) => isCurrent(batch, item)) ?? eligible[0])?.batch;
  }
  const allowedAt = (file: string, level: number) => shelf.mayPreview(file) && shelf.canOperateLexical(file, level);
  const surveyRootCurrent = (source: SurveySourceRecord) => {
    if (!source.canonical || !allowedAt(source.root, 2) || !allowedAt(source.canonical, 2)) return false;
    try { return !path.relative(realpathSync.native(source.root), source.canonical); }
    catch { return false; }
  };
  const canShowSurveySource = (source: SurveySourceRecord) => surveyRootCurrent(source) &&
    shelf.mayPreviewPath(source.canonical!, true, true) && shelf.canOperateLexical(source.canonical!, 2, undefined, true);
  function surveyStatus(survey: SurveyRecord) {
    const sources = survey.sources.map(source => {
      if (!canShowSurveySource(source)) return { outsideWindow: 'unknown' as const };
      // Historical coverage describes only the attempted name window. Offer
      // no new current-file conclusions or private names from these counts.
      return { root: source.root, fileOffset: source.fileOffset, nextFileOffset: source.nextFileOffset,
        discovered: source.discovered, parsed: source.parsed, observedNames: source.observedNames,
        reusableSources: source.reusableSources, reusedNames: source.reusedNames, evidenceUnknown: source.evidenceUnknown,
        anomalies: source.anomalies, outsideWindow: source.outsideWindow, elapsedMs: source.elapsedMs };
    });
    const allComplete = sources.every(source => source.outsideWindow === 'none');
    const current = survey.sources.every(canShowSurveySource);
    return { sources, discovered: current ? survey.sources.reduce((n, source) => n + source.discovered, 0) : 'unknown',
      anomalous: current ? survey.sources.reduce((n, source) => n + source.anomalies, 0) : 'unknown',
      requirements: survey.request.requirements?.map((requirement, index) => ({ requirement,
        status: survey.sources.some(source => canShowSurveySource(source) && source.matchedRequirements.includes(index)) ? 'name-observed' :
          current && allComplete ? 'not-found-in-name-scope' : 'unknown' })),
      missing: current && allComplete && survey.request.requirements ? survey.request.requirements.filter((_name, index) =>
        !survey.sources.some(source => source.matchedRequirements.includes(index))) : 'unknown',
      outsideWindow: current && allComplete ? 'none' : 'unknown', evidenceBasis: 'name-window-observation',
      discoveryMs: survey.discoveryMs, estimatedDurationMs: current ? survey.estimatedDurationMs : null,
      measuredInspectionSamples: current ? survey.measuredInspectionSamples : 0, estimatedExternalFee: 0,
      ...(survey.recheck && { recheck: survey.recheck.filter(row => surveyCandidateCurrent(survey, row.candidate) &&
        !state?.batches.some(batch => batch.items.some(item => isDeepStrictEqual(item.candidate, row.candidate)))) }),
      ...(survey.requirementCandidates && { requirementCandidates: survey.requirementCandidates.filter(row =>
        surveyCandidateCurrent(survey, row.candidate)).map(row => ({ requirement: survey.request.requirements?.[row.index], candidate: row.candidate })) }) };
  }
  function status(batch: InspectionBatch) {
    const completed = batch.items.filter(item => item.state === 'completed').length;
    const failures = batch.items.filter(item => item.state === 'failed').length;
    const retired = batch.items.filter(item => item.state === 'retired').length;
    const pending = batch.items.filter(isPending).length;
    const running = active?.batchId === batch.id;
    const label = !pending ? (failures ? (completed ? 'partial' : 'failed') : retired ? (completed ? 'partial' : 'cancelled') : 'completed')
      : batch.mode === 'cancelled' ? (running ? 'cancelling' : 'cancelled')
        : batch.mode === 'stopped' || (!running && batch.items.some(item => item.state === 'checking')) ? 'stopped'
          : running ? (foregroundBlocked ? 'draining' : 'running')
            : !nextItem(batch) ? 'budget-paused' : foregroundBlocked ? 'foreground-paused' : 'queued';
    const survey = batch.survey && surveyStatus(batch.survey);
    return { batchId: batch.id, status: label, total: batch.items.length, selected: batch.items.length,
      sourcePinned: batch.items.filter(item => !!item.sourceVersion).length,
      previewVerified: batch.items.filter(item => !!item.previewSha256).length,
      completed, failed: failures, pending, ...(batch.consumerRevision !== undefined && { retired, consumerRevision: batch.consumerRevision }), discovered: 'not-measured', recognized: 'unknown', actorVerified: 'unknown',
      ...(survey && { survey, discovered: survey.discovered }),
      ...(batch.budgets && { budgets: batch.budgets.map(scope => ({
        ...(allowedAt(scope.root, 1) && allowedAt(scope.canonical, 1) ? { root: scope.root } : {}),
        limit: scope.limit, admitted: charged(batch, scope.canonical),
        waiting: batch.items.filter(item => item.state === 'pending' && item.budgetRoot === scope.canonical && !admittedByBudget(batch, item)).length,
      })), estimatedExternalFee: 0, estimatedDurationMs: survey?.estimatedDurationMs ?? null }),
      ...(batch.finishedAt && (!running || !pending) && { notification: { status: label, finishedAt: batch.finishedAt, completed, failed: failures, pending,
        ...(batch.consumerRevision !== undefined && { retired }) } }),
      items: batch.items.map(item => {
        const { root, relativePath, libraryItemName, sourceTimelineIndex, frameIndex } = item.candidate;
        // The already selected canonical source survives root aliases.
        // Never realpath a possibly offline/cloud leaf just to display
        // historical progress; old checkpoints without identity fail closed.
        const lexical = path.resolve(root, relativePath);
        const allowed = !!item.sourcePath && allowedAt(lexical, 1) && allowedAt(item.sourcePath, 1);
        const visual = !!item.sourcePath && allowedAt(lexical, 2) && allowedAt(item.sourcePath, 2);
        const refs = consumers(batch, item);
        return { id: item.id, status: item.state, phase: item.phase,
          ...(refs && { needed: refs.length > 0, consumerCount: refs.length, current: !!batch.currentConsumerId && refs.includes(batch.currentConsumerId), ...(visual && { consumerIds: refs }) }),
          continuation: item.continuation ?? (item.state === 'pending' && !item.jobId ? 'not-started' : undefined),
          ...(allowed ? { relativePath, libraryItemName, sourceTimelineIndex, frameIndex, reason: item.reason,
            ...(visual && { shelfId: item.shelfId, previewSha256: item.previewSha256 }) }
            : { reason: item.sourcePath ? 'AGENT_PREVIEW_DISABLED' : item.reason ?? 'SOURCE_IDENTITY_UNVERIFIED' }) };
      }) };
  }
  function schedule(delay = 0) {
    if (closed || foregroundBlocked || pumping || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void pump().catch(() => undefined);
    }, delay);
  }
  async function patchItem(batchId: string, itemId: string, patch: Partial<InspectionItem>) {
    if (closed) return;
    await change(next => {
      const item = locate(next, batchId, itemId);
      const batch = next.batches.find(row => row.id === batchId);
      if (!item || !batch) throw Error('Inspection queue item disappeared.');
      Object.assign(item, patch);
      if ((item.state === 'pending' || item.state === 'failed') && !needed(batch, item)) retire(item);
      if (!batch.items.some(isPending) || (batch.mode === 'cancelled' && item.state !== 'checking')) batch.finishedAt = Date.now();
    });
  }
  function stillNeeded(batchId: string, itemId: string) {
    const batch = state?.batches.find(row => row.id === batchId);
    const item = batch?.items.find(row => row.id === itemId);
    return !!batch && !!item && needed(batch, item);
  }
  async function retireUnused(batchId: string, itemId: string, retainUnknown = false) {
    if (stillNeeded(batchId, itemId)) return false;
    await patchItem(batchId, itemId, { state: 'retired', reason: retainUnknown ? 'RETAIN_RESULT_UNKNOWN' : 'CONSUMERS_REMOVED',
      continuation: retainUnknown ? 'retired-unknown' : undefined });
    return true;
  }
  async function mayDispatch(batchId: string) {
    return !closed && !foregroundBlocked && await read(current =>
      current.batches.some(batch => batch.id === batchId && batch.mode === 'queued'));
  }
  async function runItem(batchId: string, item: InspectionItem) {
    const signal = (controller = new AbortController()).signal;
    const candidate = item.budgetRoot ? { ...item.candidate, root: item.budgetRoot } : item.candidate;
    const startedAt = performance.now();
    let jobId: string | undefined, previewId: string | undefined, sourceVersion = item.sourceVersion;
    let resolvedSource: string | undefined, retaining = item.phase === 'retaining';
    const lexical = path.resolve(item.candidate.root, item.candidate.relativePath);
    // Never resolve a leaf for authorization: both submitted spelling and
    // canonical resolved source must be currently L2 and preview-enabled.
    const mayPreview = (source: string) => allowedAt(lexical, 2) && allowedAt(source, 2) &&
      (!item.budgetRoot || isLibraryDescendant(item.budgetRoot, source));
    try {
      if (item.consumerIds && await retireUnused(batchId, item.id, retaining)) return;
      // The estimated source group is pinned before any leaf read/hash. An
      // alias changed since submission cannot spend its old budget elsewhere.
      if (!allowedAt(lexical, 2)) throw Error('AGENT_PREVIEW_DISABLED');
      if (item.budgetRoot && await openLibraryRoot(item.candidate.root) !== item.budgetRoot) throw Error('SOURCE_CHANGED');
      if (!allowedAt(lexical, 2)) throw Error('AGENT_PREVIEW_DISABLED');
      const resolved = await resolveLibrarySource(candidate, true, hashes, signal, mayPreview);
      if (resolved.reason || resolved.kind !== 'fla') throw Error(resolved.reason ?? 'EXPECTED_FLA');
      if (sourceVersion && sourceVersion !== resolved.selectedVersion) throw Error('SOURCE_CHANGED');
      if (item.sourcePath && item.sourcePath !== resolved.source) throw Error('SOURCE_CHANGED');
      if (item.budgetRoot && !isLibraryDescendant(item.budgetRoot, resolved.source)) throw Error('SOURCE_CHANGED');
      sourceVersion = resolved.selectedVersion;
      if (!mayPreview(resolved.source)) throw Error('AGENT_ACCESS_REQUIRED_L2');
      resolvedSource = resolved.source;
      if (item.consumerIds && await retireUnused(batchId, item.id, retaining)) return;
      if (retaining) {
        const saved = await shelf.retainedInspection(candidate.root, resolved.source, sourceVersion, candidate);
        if (saved && mayPreview(resolved.source)) {
          await patchItem(batchId, item.id, { state: 'completed', shelfId: saved.id, sourcePath: resolved.source,
            sourceVersion, continuation: 'retained', reason: undefined });
          return;
        }
        if (!mayPreview(resolved.source)) {
          throw Error('RETAIN_LOOKUP_UNAVAILABLE');
        }
      }
      await patchItem(batchId, item.id, { sourceVersion, sourcePath: resolved.source, phase: 'inspection',
        ...(item.continuation && { continuation: 'restart-item' }) });
      retaining = false;
      if (item.consumerIds && await retireUnused(batchId, item.id)) return;
      if (!await mayDispatch(batchId)) {
        await patchItem(batchId, item.id, { state: 'pending' });
        return;
      }
      if (!mayPreview(resolved.source)) throw Error('AGENT_PREVIEW_DISABLED');
      const started = await inspectDesktopLibrary({ name: 'library.inspect', ...candidate,
        resume: { id: item.id, sourceVersion } }, signal, (...args) => {
        if (closed || foregroundBlocked || !stillNeeded(batchId, item.id) || !state?.batches.some(batch => batch.id === batchId && batch.mode === 'queued')) {
          return { ok: false, code: 'UNAVAILABLE', message: 'QUEUE_PAUSED' };
        }
        if (!mayPreview(args[0])) return { ok: false, code: 'UNAVAILABLE', message: 'AGENT_PREVIEW_DISABLED' };
        if (args[0] !== resolved.source) return { ok: false, code: 'INVALID_REQUEST', message: 'SOURCE_CHANGED' };
        return jobs.start(...args);
      }, mayPreview);
      if (!started.ok) {
        if (started.code === 'UNAVAILABLE' && (started.message === 'QUEUE_PAUSED' || jobs.hasActiveInspection())) {
          await patchItem(batchId, item.id, { state: 'pending' });
          return;
        }
        throw Error(started.message === 'SOURCE_CHANGED' ? 'SOURCE_CHANGED' :
          started.message === 'AGENT_PREVIEW_DISABLED' ? 'AGENT_PREVIEW_DISABLED' : 'INSPECTION_UNAVAILABLE');
      }
      if (typeof started.data.jobId !== 'string') throw Error('INSPECTION_UNAVAILABLE');
      jobId = started.data.jobId;
      await patchItem(batchId, item.id, { jobId, continuation: item.jobId === jobId ? 'resume-exact' : item.continuation });
      let result: DesktopAutomationResult;
      do {
        if (closed) return;
        await sleep(100);
        result = jobs.symbolStatus(jobId);
      } while (result.ok && result.data.status === 'running');
      if (closed) return;
      if (result.ok && typeof result.data.previewId === 'string') previewId = result.data.previewId;
      if (!result.ok || result.data.status !== 'completed' || !previewId) throw Error('PREVIEW_UNAVAILABLE');
      if (item.consumerIds && await retireUnused(batchId, item.id)) return;
      const selected = jobs.shelfSelection(jobId, previewId);
      if (!selected || selected.sourcePath !== resolved.source || selected.frameIndex !== (candidate.frameIndex ?? 0) ||
          selected.libraryItemName !== (candidate.libraryItemName ?? '第 ' + (candidate.sourceTimelineIndex! + 1) + ' 场') ||
          selected.sourceTimelineIndex !== candidate.sourceTimelineIndex || !mayPreview(resolved.source) ||
          !await jobs.verifyLibrarySource(jobId) || !mayPreview(resolved.source)) throw Error('SELECTION_CHANGED');
      if (item.consumerIds && await retireUnused(batchId, item.id)) return;
      if (!mayPreview(resolved.source)) throw Error('AGENT_PREVIEW_DISABLED');
      const previewSha256 = createHash('sha256').update(Buffer.from(selected.pngBase64, 'base64')).digest('hex');
      await patchItem(batchId, item.id, { phase: 'retaining', previewSha256 });
      if (closed) return;
      if (item.consumerIds && !stillNeeded(batchId, item.id)) { await retireUnused(batchId, item.id); return; }
      retaining = true;
      if (!mayPreview(resolved.source)) throw Error('AGENT_PREVIEW_DISABLED');
      const retained = await shelf.run(candidate.root, { type: 'keep', jobId, previewId }, 'agent', jobs.shelfSelection.bind(jobs), mayPreview);
      if (retained.kind !== 'shelf' || !retained.items[0]) throw Error('RETAIN_UNAVAILABLE');
      await patchItem(batchId, item.id, { state: 'completed', shelfId: retained.items[0].id, elapsedMs: Math.round(performance.now() - startedAt), reason: undefined });
    } catch (error) {
      if (!closed) {
        if (retaining) {
          // An error after the durable retain boundary does not prove the
          // existing shelf transaction failed. Reconcile the exact pinned
          // source/frame card without another parser or a second write.
          const saved = resolvedSource && sourceVersion && mayPreview(resolvedSource)
            ? await shelf.retainedInspection(candidate.root, resolvedSource, sourceVersion, candidate).catch(() => undefined)
            : undefined;
          if (saved && resolvedSource && mayPreview(resolvedSource)) {
            await patchItem(batchId, item.id, { state: 'completed', shelfId: saved.id,
              sourcePath: resolvedSource, sourceVersion, continuation: 'retained', reason: undefined });
          } else await change(current => {
            const batch = current.batches.find(row => row.id === batchId);
            const retainedItem = locate(current, batchId, item.id);
            if (!batch || !retainedItem) throw Error('Inspection queue item disappeared.');
            if (!needed(batch, retainedItem)) {
              retire(retainedItem, true);
              if (!batch.items.some(isPending) || batch.mode === 'cancelled') batch.finishedAt = Date.now();
            } else {
              retainedItem.state = 'pending';
              retainedItem.continuation = 'resume-exact';
              retainedItem.reason = 'RETAIN_RESULT_UNKNOWN';
              if (batch.mode !== 'cancelled') batch.mode = 'stopped';
              batch.finishedAt = Date.now();
            }
          });
        } else {
          const message = error instanceof Error ? error.message : '';
          await patchItem(batchId, item.id, { state: 'failed',
            reason: /^[A-Z][A-Z0-9_]{1,119}$/u.test(message) ? message : 'INSPECTION_FAILED' });
        }
      }
    } finally {
      if (!closed && jobId && sourceVersion) jobs.cancelSymbol(jobId, { resumeId: item.id, sourceVersion, previewId });
      controller = undefined;
    }
  }
  async function pump() {
    if (closed || foregroundBlocked || pumping) return;
    pumping = true;
    let more = false;
    try {
      const next = await read(current => {
        const batch = nextBatch(current);
        const item = batch && nextItem(batch);
        return batch && item ? { batchId: batch.id, item } : undefined;
      });
      if (!next || closed) return;
      more = true;
      if (jobs.hasActiveInspection()) return;
      const picked = await change(current => {
        // Reorder/cancel may have arrived while loading the checkpoint.
        if (foregroundBlocked) return false;
        const first = nextBatch(current);
        const item = first && nextItem(first);
        if (first?.id !== next.batchId || item?.id !== next.item.id) return false;
        item.state = 'checking';
        // Debit once at the durable first admission, before any parser/read.
        // An interruption or an exact retry retains that admission.
        if (first.budgets) item.admitted = true;
        item.phase ??= 'pinning';
        active = { batchId: first.id, itemId: item.id };
        return true;
      });
      if (picked) await runItem(next.batchId, next.item);
    } catch {
      // Do not spin on a corrupt/full local checkpoint. A subsequent
      // explicit queue request can retry, without any new native dispatch.
      more = false;
    } finally {
      active = undefined;
      pumping = false;
      if (more) schedule(150);
    }
  }
  function setForegroundBlocked(blocked: boolean) {
    foregroundBlocked = blocked;
    if (!blocked) schedule();
  }

  async function scopes(candidates: z.infer<typeof LibraryInspectionCandidateSchema>[]) {
    const resolved = new Map<string, string>();
    const roots = new Map<string, { root: string; canonical: string; selected: number }>();
    for (const candidate of candidates) {
      let canonical = resolved.get(candidate.root);
      if (!canonical) { canonical = await openLibraryRoot(candidate.root); resolved.set(candidate.root, canonical); }
      const prior = roots.get(canonical);
      if (prior) prior.selected++;
      else roots.set(canonical, { root: candidate.root, canonical, selected: 1 });
    }
    return { resolved, roots };
  }

  async function discoverSurvey(request: SurveyRequest) {
    const started = performance.now();
    const candidates: z.infer<typeof LibraryInspectionCandidateSchema>[] = [];
    const sources: SurveySourceRecord[] = [];
    const canonicalRoots: string[] = [];
    const observations: SymbolSource[] = [];
    const requirementCandidates = new Map<number, InspectionItem['candidate']>();
    const signal = AbortSignal.timeout(25_000);
    const matchers = request.requirements?.map(stageSymbolMatcher) ?? [];
    for (const scope of request.sources) {
      const rootStarted = performance.now();
      const row: SurveySourceRecord = { root: scope.root, fileOffset: scope.fileOffset ?? 0, nextFileOffset: null,
        discovered: 0, parsed: 0, observedNames: 0, reusableSources: 0, reusedNames: 0, evidenceUnknown: 0,
        anomalies: 0, outsideWindow: 'unknown', elapsedMs: 0, matchedRequirements: [] };
      sources.push(row);
      if (!allowedAt(scope.root, 2)) continue;
      let canonical: string;
      try { canonical = await openLibraryRoot(scope.root); }
      catch { row.anomalies++; continue; }
      if (!allowedAt(canonical, 2)) continue;
      if (canonicalRoots.some(previous => previous === canonical || isLibraryDescendant(previous, canonical) || isLibraryDescendant(canonical, previous)))
        throw Error('Survey sources must not overlap.');
      canonicalRoots.push(canonical);
      row.canonical = canonical;
      const mayRead = (file: string) => {
        const relative = path.relative(canonical, file);
        return allowedAt(scope.root, 2) && allowedAt(canonical, 2) &&
          (file === canonical || isLibraryDescendant(canonical, file)) &&
          allowedAt(path.resolve(scope.root, relative), 2) && allowedAt(file, 2);
      };
      const selected: typeof candidates = [];
      try {
        const result = await searchDesktopLibrary({ name: 'library.search', roots: [canonical], scope: 'fla-stage',
          fileOffset: row.fileOffset, fileLimit: scope.fileLimit }, signal, directoryIndex, (source, symbols) => {
          observations.push(source);
          row.observedNames += symbols.length;
          const makeCandidate = (libraryItemName: string) => ({ root: scope.root, relativePath: source.relativePath,
            expectedSource: source.sourceVersion, ...(source.archiveEntry && { archiveEntry: source.archiveEntry }), libraryItemName });
          for (const [index, matcher] of matchers.entries()) {
            const match = symbols.find(matcher);
            if (!match) continue;
            if (!row.matchedRequirements.includes(index)) row.matchedRequirements.push(index);
            if (!requirementCandidates.has(index)) requirementCandidates.set(index, makeCandidate(match.libraryItemName));
          }
          // One representative per file/member in this bounded window. A
          // name hit is not a validated actor, and no preview runs here.
          const symbol = symbols.find(item => !matchers.length || matchers.some(matcher => matcher(item)));
          if (symbol) selected.push(makeCandidate(symbol.libraryItemName));
        }, undefined, (source, deadline) => mayRead(source.sourcePath) ? shelf.sourceEvidence(source, 'agent', deadline) : undefined, undefined, mayRead);
        if (result.ok) {
          const coverage = result.data.coverage as LibraryScanCoverage;
          const scan = result.data.scan as { nextFileOffset: number | null; reusedFiles: number };
          row.nextFileOffset = scan.nextFileOffset;
          row.discovered = coverage.discovered;
          row.parsed = coverage.parsed;
          row.reusableSources = coverage.visualObserved;
          row.reusedNames = scan.reusedFiles;
          row.evidenceUnknown = coverage.evidenceUnknown;
          row.anomalies = Number(result.data.diagnosticCount);
          if (coverage.outsideWindow === 'none' && !coverage.partial && !coverage.parseFailed && !coverage.unavailable)
            row.outsideWindow = 'none';
          candidates.push(...selected);
        } else row.anomalies++;
      } catch { row.anomalies++; }
      row.elapsedMs = Math.round(performance.now() - rootStarted);
    }
    // Same owner holds measured native completion times. No made-up
    // seconds-per-file: without a sample in each selected source, the total
    // is unknown. Estimate is only for the selected representatives.
    const samples = await read(current => current.batches.flatMap(batch => batch.items.filter(item => item.state === 'completed' &&
      item.elapsedMs !== undefined && !!item.sourcePath && allowedAt(item.sourcePath, 2) &&
      allowedAt(path.resolve(item.candidate.root, item.candidate.relativePath), 2)).map(item => ({
        root: path.resolve(item.budgetRoot ?? item.candidate.root), elapsedMs: item.elapsedMs!,
      }))));
    let estimate = 0, measuredInspectionSamples = 0, unknownDuration = false;
    // Recheck every observed parsed source after the final awaited work.
    // All results from an affected source become unknown, never stale names.
    for (const row of sources) {
      let unchanged = false;
      try { unchanged = !!row.canonical && allowedAt(row.root, 2) && allowedAt(row.canonical, 2) &&
        !path.relative(realpathSync.native(row.root), row.canonical) && observations.filter(item => item.root === row.canonical).every(item =>
          allowedAt(item.sourcePath, 2) && allowedAt(path.resolve(row.root, item.relativePath), 2) &&
          matchesSelectedSourceSync(path.resolve(row.root, item.relativePath), item.archiveEntry ? outerZipVersion(item.sourceVersion) : item.sourceVersion, item.sourcePath)); }
      catch { /* Unknown; fail closed. */ }
      if (!unchanged) {
        Object.assign(row, { discovered: 0, parsed: 0, observedNames: 0, reusableSources: 0, reusedNames: 0,
          evidenceUnknown: 0, anomalies: 0, outsideWindow: 'unknown', matchedRequirements: [] });
        for (let i = candidates.length - 1; i >= 0; i--) if (candidates[i]!.root === row.root) candidates.splice(i, 1);
        for (const [index, candidate] of requirementCandidates) if (candidate.root === row.root) requirementCandidates.delete(index);
      }
      const sample = samples.filter(item => item.root === row.canonical);
      const selected = candidates.filter(item => item.root === row.root).length;
      if (selected && !sample.length) unknownDuration = true;
      else if (selected) estimate += Math.round(sample.reduce((n, item) => n + item.elapsedMs, 0) / sample.length * selected);
      measuredInspectionSamples += selected ? sample.length : 0;
    }
    const receipt: SurveyRecord = { request, sources, discoveryMs: Math.round(performance.now() - started),
      measuredInspectionSamples, estimatedDurationMs: !candidates.length || unknownDuration ? null : estimate,
      requirementCandidates: [...requirementCandidates].map(([index, candidate]) => ({ index, candidate })) };
    return { receipt, candidates };
  }

  function surveyCandidateCurrent(survey: SurveyRecord, candidate: InspectionItem['candidate']) {
    const scope = survey.sources.find(row => row.root === candidate.root);
    if (!scope || !surveyRootCurrent(scope) || !candidate.expectedSource) return false;
    const lexical = path.resolve(candidate.root, candidate.relativePath), canonical = path.resolve(scope.canonical!, candidate.relativePath);
    return allowedAt(lexical, 2) && allowedAt(canonical, 2) &&
      matchesSelectedSourceSync(lexical, candidate.archiveEntry ? outerZipVersion(candidate.expectedSource) : candidate.expectedSource, canonical);
  }

  async function reviewHandoff(directory: string, batchId: string, signal: AbortSignal, coverId?: string,
    presentationPins?: ArsenalHandoffPresentationPins): Promise<ArsenalInspectionHandoff> {
    if (coverId && presentationPins) throw Error('封面必须核实原件。');
    const root = await openLibraryRoot(directory);
    const snapshot = await read(current => current.batches.find(batch => batch.id === batchId));
    if (!snapshot) throw Error('找不到指定助手批次。');
    type Row = ArsenalInspectionHandoff['rows'][number];
    type Pin = { item: InspectionItem; source: string; selectedVersion: string; candidate: NonNullable<Row['candidate']> };
    const pins = new Map<string, Pin>();
    const resolvedSources = new Map<string, Awaited<ReturnType<typeof resolveLibrarySource>>>();
    const allowed = (file: string) => shelf.mayPreview(file) && shelf.canOperateLexical(file, 2);
    const hidden = (id: string): Row => ({ id, status: 'unavailable', reason: 'restricted-or-outside' });
    const selectedItems = coverId ? snapshot.items.filter(item => item.shelfId === coverId) : snapshot.items;
    for (const item of selectedItems) {
      signal.throwIfAborted();
      if (!needed(snapshot, item)) continue;
      const { candidate } = item;
      const lexical = path.resolve(candidate.root, candidate.relativePath);
      // Only source-pinned conventional FLA in this opened library. No cloud
      // hydration, whole-directory search or trust in an unpinned failed row.
      if (!item.sourcePath || !item.sourceVersion || candidate.archiveEntry ||
          !/\.fla$/iu.test(candidate.relativePath) || !allowed(lexical) || !allowed(item.sourcePath) ||
          !isLibraryDescendant(root, item.sourcePath)) continue;
      try {
        const prior = presentationPins?.find(pin => pin.id === item.id);
        const savedVersion = splitSelectedSourceVersion(item.sourceVersion);
        if (presentationPins && (!prior || prior.sourceVersion !== savedVersion.metadata ||
          prior.sourceDigest !== savedVersion.digest || prior.frameIndex !== (candidate.frameIndex ?? 0))) continue;
        if (await openLibraryRoot(candidate.root) !== root || item.budgetRoot && item.budgetRoot !== root) continue;
        const sourceKey = JSON.stringify([lexical, candidate.expectedSource]);
        let resolved = resolvedSources.get(sourceKey);
        if (!resolved) {
          // Presentation re-authorization keeps the prior exact historical
          // pin. The existing resolver checks locality/canonical metadata;
          // only initial/manual reads and actual covers fingerprint bytes.
          resolved = await resolveLibrarySource(candidate, !presentationPins, hashes, signal, allowed);
          resolvedSources.set(sourceKey, resolved);
        }
        if (resolved.reason || resolved.kind !== 'fla' || resolved.source !== item.sourcePath ||
            resolved.selectedVersion !== (presentationPins ? savedVersion.metadata : item.sourceVersion) ||
            !allowed(lexical) || !allowed(resolved.source)) continue;
        const { metadata, digest } = savedVersion;
        if (!digest) continue;
        const name = candidate.libraryItemName ?? '第 ' + (candidate.sourceTimelineIndex! + 1) + ' 场';
        pins.set(item.id, { item, source: resolved.source, selectedVersion: item.sourceVersion,
          candidate: { relativePath: path.relative(root, resolved.source).split(path.sep).join('/'), sourceVersion: metadata,
            libraryItemName: name, code: libraryTargetCode(resolved.source, metadata, name, candidate.sourceTimelineIndex),
            ...(candidate.sourceTimelineIndex !== undefined && { sourceTimelineIndex: candidate.sourceTimelineIndex }) } });
      } catch { signal.throwIfAborted(); }
    }
    // The queue may progress during the reads. Publish only unchanged exact
    // items, rechecking grants/metadata/shelf identity synchronously at the end.
    return read<ArsenalInspectionHandoff>(current => {
      signal.throwIfAborted();
      const batch = current.batches.find(row => row.id === batchId);
      if (!batch) throw Error('助手批次已移除。');
      const rows = selectedItems.map((item): Row => {
        if (!needed(batch, item)) return { id: item.id, status: 'unavailable', reason: 'no-consumers' };
        const pin = pins.get(item.id);
        if (!pin) return !item.sourcePath ? { id: item.id, status: 'unavailable', reason: 'source-unverified' } : hidden(item.id);
        const lexical = path.resolve(item.candidate.root, item.candidate.relativePath);
        const opened = path.resolve(directory, pin.candidate.relativePath);
        if (!allowed(lexical) || !allowed(pin.source) || !allowed(opened)) return hidden(item.id);
        if (!isDeepStrictEqual(batch.items.find(row => row.id === item.id), pin.item) ||
            !matchesSelectedSourceSync(lexical, pin.selectedVersion, pin.source) ||
            !matchesSelectedSourceSync(opened, pin.selectedVersion, pin.source))
          return { id: item.id, status: 'unavailable', reason: 'source-unverified' };
        const selection = { candidate: pin.candidate, frameIndex: item.candidate.frameIndex ?? 0, ...(item.cue && { cue: item.cue }),
          sourceDigest: splitSelectedSourceVersion(pin.selectedVersion).digest };
        if (item.state === 'completed') {
          // A presentation must not turn an unchecked or changed queue row
          // into a freshly verified card. Only the existing retained card ID
          // from the authorized full receipt can remain on this board.
          if (presentationPins && presentationPins.find(prior => prior.id === item.id)?.cardId !== item.shelfId)
            return { id: item.id, status: 'unavailable', reason: 'retain-unverified', ...selection };
          try {
            const card = shelf.currentRetainedInspection(root, pin.source, pin.selectedVersion, item.candidate);
            if (card?.id === item.shelfId) return { id: item.id, status: 'retained', ...selection, card };
          } catch { /* The previously retained card is not currently verified. */ }
          return { id: item.id, status: 'unavailable', reason: 'retain-unverified', ...selection };
        }
        return { id: item.id, status: item.state === 'failed' ? 'failed' : 'pending', ...selection,
          reason: item.state === 'failed' ? 'inspection-failed' : item.phase === 'retaining' ? 'retain-unverified' :
            item.state === 'checking' ? 'checking' : 'not-started' };
      });
      const card = coverId && rows.find(row => row.card?.id === coverId)?.card;
      const cover = card ? { cardId: card.id, pngBase64: shelf.readRetainedCover(root, card.id, 'agent') } : undefined;
      // Only disclose the historical survey requirements in the same opened,
      // currently authorized directory. A multi-directory survey has no
      // per-directory requirement conclusion, nor a verified performance chain.
      const survey = !coverId && batch.survey?.request.requirements && allowed(directory) &&
        isDeepStrictEqual(batch.survey, snapshot.survey) &&
        batch.survey.sources.every(source => !!source.canonical && !path.relative(root, source.canonical) && canShowSurveySource(source))
        ? surveyStatus(batch.survey) : undefined;
      const surveyRequirements: ArsenalInspectionHandoff['surveyRequirements'] = survey?.requirements && {
        evidenceBasis: 'name-window-observation',
        // Historical matching without a currently allowed/pinned candidate is
        // not even a current name-level lead. Never publish its private identity.
        items: survey.requirements.map(row => ({ requirement: row.requirement,
          status: row.status === 'name-observed' && survey.requirementCandidates?.some(candidate => candidate.requirement === row.requirement)
            ? 'name-observed' : row.status === 'not-found-in-name-scope' ? 'not-found-in-name-scope' : 'unknown' })),
      };
      return { kind: 'inspection-handoff', batchId, rows,
        ...(presentationPins && { presentationBasis: 'retained-receipt-metadata-only' as const }),
        ...(cover && { cover }), ...(surveyRequirements && { surveyRequirements }) };
    });
  }

  return {
    setForegroundBlocked, reviewHandoff,
    async command(action: LibraryInspectionQueueAction): Promise<DesktopAutomationResult> {
      try {
        if (closed) return failed('Inspection queue closed.');
        if (action.type === 'status') return await read(current => {
          const rows = action.batchId ? current.batches.filter(batch => batch.id === action.batchId) : current.batches;
          const batches = rows.map(status);
          if (action.batchId && !batches[0]) return failed('Inspection batch not found.');
          return ok({ batches, ...(action.batchId && batches[0] && { status: batches[0].status, notification: batches[0].notification }) });
        });
        if (action.type === 'estimate') {
          const { roots } = await scopes(action.candidates);
          return ok({ selected: action.candidates.length, estimatedExternalFee: 0, estimatedDurationMs: null,
            discovered: 'not-measured', missing: 'unknown', anomalous: 'unknown',
            sources: [...roots.values()].map(({ root, selected }) => ({ root, selected })) });
        }
        if (action.type === 'survey-refresh') {
          // New versions require an explicit fresh discovery request. Never
          // replace a completed receipt or an uncertain retained transaction.
          const prior = await read(current => current.batches.find(batch => batch.id === action.batchId));
          if (!prior?.survey || active?.batchId === prior.id || prior.mode === 'queued' && nextItem(prior))
            return failed('Stop this survey before refreshing its unfinished candidates.');
          const { receipt, candidates } = await discoverSurvey(prior.survey.request);
          const logical = (a: InspectionItem['candidate'], b: InspectionItem['candidate']) =>
            a.root === b.root && a.relativePath === b.relativePath && a.archiveEntry === b.archiveEntry &&
              a.libraryItemName === b.libraryItemName && a.sourceTimelineIndex === b.sourceTimelineIndex && (a.frameIndex ?? 0) === (b.frameIndex ?? 0);
          const result = await change(current => {
            const batch = current.batches.find(value => value.id === prior.id);
            if (!batch || !isDeepStrictEqual(batch, prior) || active?.batchId === batch.id ||
                receipt.sources.some(row => row.canonical !== prior.survey!.sources.find(scope => scope.root === row.root)?.canonical)) return;
            const available = candidates.filter(candidate => surveyCandidateCurrent(receipt, candidate));
            batch.survey = receipt;
            for (const item of batch.items) {
              if (item.state !== 'failed' && item.state !== 'pending' || item.phase === 'retaining') continue;
              const fresh = available.find(candidate => logical(item.candidate, candidate));
              if (!fresh || fresh.expectedSource === item.candidate.expectedSource) continue;
              item.candidate = fresh;
              item.state = 'pending';
              Object.assign(item, { sourcePath: undefined, sourceVersion: undefined, previewSha256: undefined, shelfId: undefined,
                jobId: undefined, phase: undefined, continuation: 'restart-item', reason: undefined, elapsedMs: undefined });
              batch.finishedAt = undefined;
            }
            // Historical completed cards remain intact. Surface a new
            // explicitly selected, version-pinned submission (not an
            // automatic admission) when discovery finds a change or a new
            // representative. Never prompt replay of an uncertain retention.
            receipt.recheck = available.flatMap(candidate => {
              const sameSource = (item: InspectionItem) => item.candidate.root === candidate.root &&
                item.candidate.relativePath === candidate.relativePath && item.candidate.archiveEntry === candidate.archiveEntry;
              if (batch.items.some(item => sameSource(item) && item.phase === 'retaining' && item.state !== 'completed') ||
                  batch.items.some(item => logical(item.candidate, candidate) && candidate.expectedSource === item.candidate.expectedSource)) return [];
              const previous = batch.items.find(item => sameSource(item));
              return [{ candidate, reason: previous && previous.candidate.expectedSource !== candidate.expectedSource ?
                'changed-version' as const : 'new-candidate' as const, ...(previous && { previousItemId: previous.id }) }];
            });
            return batch;
          });
          return result ? ok({ batch: status(result) }) : failed('Survey changed during refresh.');
        }
        if (action.type === 'survey-estimate' || action.type === 'survey-submit') {
          if (action.type === 'survey-submit') {
            const prior = await read(current => current.batches.find(batch => batch.id === action.batchId));
            if (prior) return prior.survey && isDeepStrictEqual(prior.survey.request, action.survey)
              ? ok({ batch: status(prior) }) : failed('Inspection batch identity changed.');
          }
          const { receipt, candidates } = await discoverSurvey(action.survey);
          if (action.type === 'survey-estimate' || !candidates.length) return ok({ survey: surveyStatus(receipt),
            selected: candidates.filter(candidate => surveyCandidateCurrent(receipt, candidate)).length,
            candidates: candidates.filter(candidate => surveyCandidateCurrent(receipt, candidate)) });
          const result = await change(current => {
            const prior = current.batches.find(batch => batch.id === action.batchId);
            if (prior) return prior.survey && isDeepStrictEqual(prior.survey.request, action.survey) ? prior : undefined;
            if (current.batches.length >= 16) return;
            const currentCandidates = candidates.filter(candidate => surveyCandidateCurrent(receipt, candidate));
            if (!currentCandidates.length) return;
            const budgets = action.survey.sources.flatMap(scope => {
              const canonical = receipt.sources.find(row => row.root === scope.root)?.canonical;
              return canonical && currentCandidates.some(candidate => candidate.root === scope.root)
                ? [{ root: scope.root, canonical, requestedRoot: scope.root, limit: scope.limit, initialLimit: scope.limit }] : [];
            });
            const batch: InspectionBatch = { id: action.batchId, mode: 'queued', survey: receipt, budgets,
              items: currentCandidates.map(candidate => ({ id: randomUUID(), candidate, state: 'pending',
                budgetRoot: budgets.find(scope => scope.root === candidate.root)!.canonical })) };
            current.batches.push(batch);
            return batch;
          });
          if (!result) return failed('Inspection batch identity changed or queue is full.');
          schedule();
          return ok({ batch: status(result) });
        }
        const prepared = action.type === 'submit' && action.budgets ? await scopes(action.candidates) : undefined;
        let budgets: InspectionBatch['budgets'];
        if (action.type === 'submit' && action.budgets && prepared) {
          budgets = [];
          for (const scope of action.budgets) {
            const canonical = await openLibraryRoot(scope.root);
            if (!prepared.roots.has(canonical) || budgets.some(row => row.canonical === canonical ||
                isLibraryDescendant(row.canonical, canonical) || isLibraryDescendant(canonical, row.canonical)))
              return failed('Each selected, non-overlapping source needs one budget.');
            budgets.push({ root: prepared.roots.get(canonical)!.root, requestedRoot: scope.root, canonical, initialLimit: scope.limit, limit: scope.limit });
          }
          if (budgets.length !== prepared.roots.size) return failed('Each selected source needs one budget.');
          budgets.sort((a, b) => [...prepared.roots.keys()].indexOf(a.canonical) - [...prepared.roots.keys()].indexOf(b.canonical));
        }
        const topUpRoot = action.type === 'set-budget' ? await openLibraryRoot(action.root) : undefined;
        const result = await change(current => {
          if (action.type === 'submit') {
            const prior = current.batches.find(batch => batch.id === action.batchId);
            if (prior) return isDeepStrictEqual(prior.items.map(item => item.candidate), action.candidates) &&
                prior.items.every((item, index) => isDeepStrictEqual(item.cue, action.cues?.[index])) &&
                isDeepStrictEqual(prior.consumerRevision === undefined ? undefined : prior.items.map(item => item.consumerIds), action.consumerIdsByCandidate) &&
                prior.initialCurrentConsumerId === action.currentConsumerId &&
                isDeepStrictEqual(prior.budgets?.map(row => [row.canonical, row.initialLimit, path.resolve(row.requestedRoot)]),
                  budgets?.map(row => [row.canonical, row.initialLimit, path.resolve(row.requestedRoot)]))
              ? prior : failed('Inspection batch identity changed.');
            if (current.batches.length >= 16) return failed('Dismiss a settled inspection batch first.');
            const batch: InspectionBatch = { id: action.batchId, mode: 'queued',
              ...(budgets && { budgets }),
              ...(action.consumerIdsByCandidate && { consumerRevision: 0, removedConsumerIds: [], currentConsumerId: action.currentConsumerId, initialCurrentConsumerId: action.currentConsumerId }),
              items: action.candidates.map((candidate, index) => ({ id: randomUUID(), state: 'pending', candidate,
                ...(action.cues && { cue: action.cues[index]! }),
                ...(action.consumerIdsByCandidate && { consumerIds: action.consumerIdsByCandidate[index]! }),
                ...(prepared && { budgetRoot: prepared.resolved.get(candidate.root) }) })) };
            current.batches.push(batch);
            return batch;
          }
          const index = current.batches.findIndex(batch => batch.id === action.batchId);
          const batch = current.batches[index];
          if (!batch) return failed('Inspection batch not found.');
          if (action.type === 'update-consumers') {
            if (batch.consumerRevision === undefined || !batch.removedConsumerIds) return failed('This batch has no explicit consumer bindings.');
            const requested = action.removeConsumerIds ?? [];
            const initial = new Set(batch.items.flatMap(item => item.consumerIds ?? []));
            if (requested.some(id => !initial.has(id))) return failed('Unknown consumer identity.');
            const removed = new Set([...batch.removedConsumerIds, ...requested]);
            const currentConsumerId = action.currentConsumerId === undefined
              ? batch.currentConsumerId && !removed.has(batch.currentConsumerId) ? batch.currentConsumerId : undefined
              : action.currentConsumerId ?? undefined;
            if (currentConsumerId && (!initial.has(currentConsumerId) || removed.has(currentConsumerId))) return failed('Current consumer is no longer needed.');
            const unchanged = removed.size === batch.removedConsumerIds.length && currentConsumerId === batch.currentConsumerId;
            if (unchanged) return batch;
            if (action.expectedConsumerRevision !== batch.consumerRevision) return failed('Consumer revision changed.');
            const hadPending = batch.items.some(isPending);
            batch.removedConsumerIds = [...removed];
            batch.currentConsumerId = currentConsumerId;
            batch.consumerRevision++;
            for (const item of batch.items) if ((item.state === 'pending' || item.state === 'failed') && !needed(batch, item)) retire(item);
            if (hadPending && !batch.items.some(isPending)) batch.finishedAt = Date.now();
          } else if (action.type === 'set-budget') {
            // A top-up belongs to the original selected source, not whichever
            // directory an old alias points to now. Bind both the selected
            // candidate roots and the explicit budget root spelling. Permit
            // an exact canonical root or recorded spelling only.
            const sameRoot = (root: string) => !path.relative(root, action.root);
            const boundRoots = new Set([
              ...batch.items.filter(item => sameRoot(item.candidate.root)).map(item => item.budgetRoot),
              ...(batch.budgets ?? []).filter(row => sameRoot(row.requestedRoot) || sameRoot(row.canonical)).map(row => row.canonical),
            ]);
            const scope = batch.budgets?.find(row => row.canonical === topUpRoot);
            if (!scope || boundRoots.size !== 1 || !boundRoots.has(scope.canonical) || action.limit < scope.limit)
              return failed('Increase an existing selected source budget.');
            scope.limit = action.limit;
          } else if (action.type === 'move') {
            if (action.beforeId === batch.id) return batch;
            if (action.beforeId && !current.batches.some(row => row.id === action.beforeId)) return failed('Target batch not found.');
            current.batches.splice(index, 1);
            const target = action.beforeId ? current.batches.findIndex(row => row.id === action.beforeId) : current.batches.length;
            current.batches.splice(target, 0, batch);
            batch.manualOrder = true;
          } else if (action.type === 'cancel') {
            if (batch.items.some(isPending)) {
              batch.mode = 'cancelled';
              if (active?.batchId !== batch.id) batch.finishedAt = Date.now();
            }
          } else if (action.type === 'resume') {
            if (active?.batchId === batch.id) return failed('Wait for the current inspection to finish.');
            for (const item of batch.items) if ((item.state === 'failed' || item.state === 'checking') && needed(batch, item)) {
              item.state = 'pending';
              item.continuation = item.phase === 'retaining' ? 'resume-exact' : 'restart-item';
              item.reason = undefined;
            }
            if (batch.items.some(isPending)) {
              batch.mode = 'queued';
              batch.finishedAt = undefined;
            }
          } else if (action.type === 'dismiss') {
            if (active?.batchId === batch.id || (batch.mode === 'queued' && batch.items.some(isPending)))
              return failed('Cancel the batch and wait for its current item first.');
            current.batches.splice(index, 1);
            return ok({ dismissed: batch.id });
          }
          return batch;
        });
        schedule();
        // Project the durable action receipt with live grants, after the
        // asynchronous save. A preview downgrade during fsync must affect
        // this reply too, not just the next status query.
        return 'items' in result ? ok({ batch: status(result) }) : result;
      } catch { return failed('The local inspection queue could not be saved or read. Recover the original queue before retrying.'); }
    },
    close() {
      closed = true;
      clearTimeout(timer);
      controller?.abort();
    },
  };
}
