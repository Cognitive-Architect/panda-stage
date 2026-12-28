import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { z } from 'zod';
import { LibraryInspectionCandidateSchema, LibraryInspectionConsumerIdsSchema, type DesktopAutomationResult, type LibraryInspectionQueueAction } from '../../shared/desktop-automation-api';
import type { createDesktopFlaInspectionJobs } from './desktop-automation-fla';
import type { ArsenalShelf } from './arsenal-shelf';
import type { ArsenalInspectionHandoff } from '../../shared/fla-library-api';
import { matchesSelectedSourceSync, splitSelectedSourceVersion } from '../services/selected-source-version';
import { inspectDesktopLibrary, resolveLibrarySource, openLibraryRoot, libraryTargetCode } from './desktop-automation-library';
import { HashService } from '../services/HashService';
import { isLibraryDescendant } from './desktop-automation-library-index';
import { ProjectOperationCoordinator } from '../services/ProjectOperationCoordinator';
import { readBoundedJsonFile, writeDurableJsonFile } from '../services/fla-commit-primitives';

const Item = z.strictObject({
  id: z.uuid(), candidate: LibraryInspectionCandidateSchema, consumerIds: LibraryInspectionConsumerIdsSchema.optional(),
  budgetRoot: z.string().min(1).max(32_767).refine(value => path.isAbsolute(value)).optional(), admitted: z.literal(true).optional(),
  state: z.enum(['pending', 'checking', 'completed', 'failed', 'retired']),
  phase: z.enum(['pinning', 'inspection', 'retaining']).optional(),
  sourceVersion: z.string().min(1).max(512).optional(),
  sourcePath: z.string().min(1).max(32_767).refine(value => path.isAbsolute(value)).optional(), jobId: z.uuid().optional(),
  previewSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(), shelfId: z.uuid().optional(),
  continuation: z.enum(['resume-exact', 'restart-item', 'retained', 'retired-unknown']).optional(),
  reason: z.string().max(120).optional(),
});
const Budget = z.strictObject({ root: z.string().min(1).max(32_767),
  requestedRoot: z.string().min(1).max(32_767).refine(value => path.isAbsolute(value)), canonical: z.string().min(1).max(32_767)
  .refine(value => path.isAbsolute(value)), initialLimit: z.int().min(0).max(12), limit: z.int().min(0).max(12) });
const Batch = z.strictObject({
  id: z.uuid(), mode: z.enum(['queued', 'cancelled', 'stopped']),
  items: z.array(Item).min(1).max(12), budgets: z.array(Budget).min(1).max(12).optional(), finishedAt: z.number().int().optional(),
  consumerRevision: z.int().nonnegative().optional(), removedConsumerIds: z.array(z.uuid()).max(144).optional(), currentConsumerId: z.uuid().optional(),
  initialCurrentConsumerId: z.uuid().optional(), manualOrder: z.literal(true).optional(),
});
const Queue = z.strictObject({ version: z.literal(1), batches: z.array(Batch).max(16) }).refine(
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
export function createDesktopLibraryInspectionQueue(userData: string, jobs: Jobs, shelf: ArsenalShelf, assertDirectory: () => void = () => undefined,
  readQueue?: (file: string) => Promise<Buffer>) {
  const file = path.join(userData, 'arsenal-inspection-queue-v1.json');
  const operations = new ProjectOperationCoordinator();
  const hashes = new HashService();
  let state: QueueState | undefined, closed = false, foregroundBlocked = false, pumping = false;
  let timer: NodeJS.Timeout | undefined, controller: AbortController | undefined;
  let active: { batchId: string; itemId: string } | undefined;

  async function persist(next: QueueState) {
    assertDirectory();
    const snapshot = Queue.parse(next);
    await writeDurableJsonFile(snapshot, { targetPath: file, temporaryPath: file + '.' + randomUUID() + '.tmp',
      maxBytes, label: 'Library inspection queue', beforeWrite: assertDirectory, afterSync: assertDirectory });
    state = snapshot;
  }
  async function load() {
    assertDirectory();
    if (state) return state;
    const saved = await readBoundedJsonFile(file, maxBytes, Queue, 'Library inspection queue', readQueue) ?? { version: 1 as const, batches: [] };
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
    return { batchId: batch.id, status: label, total: batch.items.length, selected: batch.items.length,
      sourcePinned: batch.items.filter(item => !!item.sourceVersion).length,
      previewVerified: batch.items.filter(item => !!item.previewSha256).length,
      completed, failed: failures, pending, ...(batch.consumerRevision !== undefined && { retired, consumerRevision: batch.consumerRevision }), discovered: 'not-measured', recognized: 'unknown', actorVerified: 'unknown',
      ...(batch.budgets && { budgets: batch.budgets.map(scope => ({
        ...(allowedAt(scope.root, 1) && allowedAt(scope.canonical, 1) ? { root: scope.root } : {}),
        limit: scope.limit, admitted: charged(batch, scope.canonical),
        waiting: batch.items.filter(item => item.state === 'pending' && item.budgetRoot === scope.canonical && !admittedByBudget(batch, item)).length,
      })), estimatedExternalFee: 0, estimatedDurationMs: null }),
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
      await patchItem(batchId, item.id, { state: 'completed', shelfId: retained.items[0].id, reason: undefined });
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

  async function reviewHandoff(directory: string, batchId: string, signal: AbortSignal, coverId?: string): Promise<ArsenalInspectionHandoff> {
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
        if (await openLibraryRoot(candidate.root) !== root || item.budgetRoot && item.budgetRoot !== root) continue;
        const sourceKey = JSON.stringify([lexical, candidate.expectedSource]);
        let resolved = resolvedSources.get(sourceKey);
        if (!resolved) {
          resolved = await resolveLibrarySource(candidate, true, hashes, signal, allowed);
          resolvedSources.set(sourceKey, resolved);
        }
        if (resolved.reason || resolved.kind !== 'fla' || resolved.source !== item.sourcePath ||
            resolved.selectedVersion !== item.sourceVersion || !allowed(lexical) || !allowed(resolved.source)) continue;
        const { metadata, digest } = splitSelectedSourceVersion(resolved.selectedVersion);
        if (!digest) continue;
        const name = candidate.libraryItemName ?? '第 ' + (candidate.sourceTimelineIndex! + 1) + ' 场';
        pins.set(item.id, { item, source: resolved.source, selectedVersion: resolved.selectedVersion,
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
        const selection = { candidate: pin.candidate, frameIndex: item.candidate.frameIndex ?? 0,
          sourceDigest: splitSelectedSourceVersion(pin.selectedVersion).digest };
        if (item.state === 'completed') {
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
      return { kind: 'inspection-handoff', batchId, rows, ...(cover && { cover }) };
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
      } catch { return failed('The local inspection queue could not be saved or read.'); }
    },
    close() {
      closed = true;
      clearTimeout(timer);
      controller?.abort();
    },
  };
}
