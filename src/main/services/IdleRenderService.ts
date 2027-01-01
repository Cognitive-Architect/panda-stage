import { randomUUID } from 'node:crypto';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Project } from '../../domain/models';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs } from '../../domain/timeline/frame-grid';
import { isAutomaticSpeechDisabled } from '../../domain/models/speechPerformance';
import { resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import { deliveryPicture } from '../../shared/export-delivery';
import type { IdleRenderAction, IdleRenderPlan, IdleShotHints } from '../../shared/export-idle';
import { computePrewarmSavingsReport } from './ProductionCacheManager';
import type { ExportIdleStatus } from '../../shared/export-resources';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../shared/export-output-profile';
import { ExportPreparationService, type ExportPreparationServiceOptions } from './ExportPreparationService';
import type { RetainedIdleSegment } from './export-independent-mp4';
import type { ExportService, IdleProgress, IdleRenderResult, IdlePredictionEvent } from './ExportService';

type Identity = { root: string; projectId: string; instanceId: number };
type Target = Identity & { revision: number };
type Focus = NonNullable<IdleShotHints['focus']>;
type Work = Target & { plan: IdleRenderPlan; predictionLimit?: number; nearby?: Focus[] };
type Render = (work: Work, signal: AbortSignal, progress: IdleProgress) => Promise<IdleRenderResult>;
const idleRendererDisposers = new WeakMap<Render, () => Promise<void> | void>();
type Phase = 'waiting' | 'preparing' | 'rendering' | 'paused' | IdleRenderResult['status'] | 'failed';
type ScopeEvidence = {
  shot: Project['shots'][number];
  clock: { id: string; durationMs: number }[];
  catalog: Omit<Project, 'shots' | 'updatedAt'>;
};
type AttemptTiming = {
  finishedAttemptMs: number; interruptedAttemptMs: number; skippedOrFailedMs: number; lastInterruptDrainMs?: number;
};
type Prediction = { pending: Map<number, IdlePredictionEvent>; hitSlots: number; hitFrames: number; unusedSlots: number; unusedFrames: number };
type PressureSample = { memoryBytes: number | null; diskBytes: number | null };
export const LOW_IDLE_DISK_BYTES = 512 * 1024 ** 2;
/** Adaptive low-load pre-render memory hysteresis thresholds (#2710): start/resume >= 4 GiB, pause < 3 GiB. */
export const ADAPTIVE_IDLE_MEMORY_START_BYTES = 4 * 1024 ** 3;
export const ADAPTIVE_IDLE_MEMORY_PAUSE_BYTES = 3 * 1024 ** 3;

export interface IdleAdaptiveOptions {
  /** Free memory threshold to pause active/pending background pre-render (default legacy 512 MiB; adaptive mode 3 GiB). */
  readonly lowMemoryBytes?: number;
  /** Free memory threshold to start/resume after pressure hold (default legacy 768 MiB; adaptive mode 4 GiB). */
  readonly recoverMemoryBytes?: number;
  /** Default enabled state (adaptive mode defaults to true, user may toggle off). */
  readonly defaultEnabled?: boolean;
  /** Consecutive failures before tripping circuit breaker to prevent infinite background retries (default 2). */
  readonly maxConsecutiveFailures?: number;
  /** Optional persistence callback when the user toggles background pre-render on or off (#2722 Q20). */
  readonly onUserEnabledChange?: (enabled: boolean) => void;
}

export interface IdlePrewarmTelemetry {
  readonly enabled: boolean;
  readonly maxConcurrentTasks: 1;
  readonly maxWorkers: 1;
  readonly consecutiveFailures: number;
  readonly circuitBreakerOpen: boolean;
  readonly prewarmMs: number;
  readonly deliveryHitSlots: number;
  readonly deliveryHitFrames: number;
  readonly foregroundInterruptions: number;
  readonly lastInterruptDrainMs: number | null;
  readonly memoryBytes: number | null;
  readonly diskBytes: number | null;
  readonly pressureState: PressureState | 'unmeasured';
}

type PressureState = 'normal' | 'low-memory' | 'low-disk' | 'unknown' | 'recovering';
type Task = Work & {
  recent?: Focus[];
  dialogue?: Pick<Project['shots'][number], 'id' | 'dialogues' | 'audioClips'>;
  changedLine?: string;
  manualPaused?: boolean;
  pressure?: PressureSample & { state: PressureState };
  pressureHeld?: boolean;
  lastPressureAt?: number;
  pressureChecking?: boolean;
  pressureReclaimed?: boolean;
  reclaimed?: ExportIdleStatus['reclaimed'];
  pressureSequence?: number;
  prediction?: Prediction;
  phase: Phase; interruptions: number; completedFrames: number; totalFrames: number;
  preparingScope?: IdleRenderPlan['scope']; waitingRecordingShots?: number;
  result?: IdleRenderResult; reason?: string; evidence?: ScopeEvidence; retainedFrames?: number; checkpointIdentity?: string;
  timing: AttemptTiming; interruptedAt?: number; sealedSegments?: readonly RetainedIdleSegment[];
};
const sealedFrameCount = (task: Task) => task.sealedSegments?.reduce((sum, range) =>
  sum + range.endFrameExclusive - range.fromFrame, 0) ?? 0;
export const BALANCED_IDLE_ACTIVITY_MS = 4_000;
const idleMs = { quiet: 18_000, balanced: BALANCED_IDLE_ACTIVITY_MS, full: 400 };
const skip = (reason: string): IdleRenderResult => ({ status: 'skipped', reason, totalFrames: 0,
  renderedFrames: 0, encoderInputFrames: 0, encodedReuseFrames: 0, elapsedMs: 0 });

const same = (a: Identity, b: Identity) =>
  a.root === b.root && a.projectId === b.projectId && a.instanceId === b.instanceId;

/** One opt-in plan for the current editor instance. No queue, output path or saved state. */
export class IdleRenderService {
  private task?: Task;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: AbortController;
  private foreground?: Identity;
  private reclaiming = false;
  private reclaimGeneration = 0;
  private userEnabled: boolean;
  private consecutiveFailures = 0;
  private circuitBreakerOpen = false;
  private readonly cancelledOpenInstances = new Set<string>();
  private readonly lowMemoryBytes: number;
  private readonly recoverMemoryBytes: number;
  private readonly maxConsecutiveFailures: number;

  private instanceKey(identity: Identity): string {
    return `${identity.root}\0${identity.projectId}\0${identity.instanceId}`;
  }

  constructor(private readonly render: Render,
    private readonly canStart: (mode: NonNullable<IdleRenderPlan['mode']>) => boolean,
    private readonly getSnapshot?: ExportPreparationServiceOptions['getCurrentProjectSnapshot'],
    private readonly samplePressure?: () => Promise<PressureSample>,
    private readonly reclaimPressure?: (target: Identity, canContinue: () => boolean) => Promise<{ expiredCandidates: number; cacheBytes?: number } | undefined>,
    private readonly visualReuse?: { readonly invalidated: boolean },
    private readonly adaptive?: IdleAdaptiveOptions) {
    const MiB = 1024 * 1024;
    this.lowMemoryBytes = adaptive?.lowMemoryBytes ?? 512 * MiB;
    this.recoverMemoryBytes = adaptive?.recoverMemoryBytes ?? Math.max(768 * MiB, this.lowMemoryBytes);
    this.userEnabled = adaptive?.defaultEnabled ?? true;
    this.maxConsecutiveFailures = Math.max(1, adaptive?.maxConsecutiveFailures ?? 2);
  }

  /** User-controlled toggle for default-enabled adaptive background pre-render (#2710, #2722 Q20). */
  setUserEnabled(enabled: boolean): void {
    const changed = this.userEnabled !== enabled;
    this.userEnabled = enabled;
    if (changed) {
      try { this.adaptive?.onUserEnabledChange?.(enabled); } catch { /* preference save is best-effort */ }
    }
    if (!enabled) {
      if (this.task && (this.task.phase === 'waiting' || this.task.phase === 'preparing' || this.task.phase === 'rendering')) {
        if (this.task.phase === 'preparing' || this.task.phase === 'rendering') {
          this.preserveInterruptedPrefix(this.task);
        }
        this.task.phase = 'paused';
        this.task.reason = 'user-disabled';
      }
      this.interrupt();
    } else {
      this.circuitBreakerOpen = false;
      this.consecutiveFailures = 0;
      if (this.task && this.task.phase === 'paused' && this.task.reason === 'user-disabled' && !this.task.manualPaused) {
        this.task.phase = 'waiting';
        this.task.reason = undefined;
        this.arm();
      }
    }
  }

  /** Automatically schedule low-impact balanced pre-render when a project opens or settles (#2722 Q19-Q20). */
  autoScheduleOnOpen(target: Target): void {
    // Always propagate project/revision changes to existing tasks first so project switches
    // clear stale foreground/task bindings and edits invalidate stale revisions even while paused/disabled.
    if (this.task) {
      this.changed(target.root, target.projectId, target.instanceId, target.revision);
    } else if (this.foreground?.root === target.root &&
        (this.foreground.projectId !== target.projectId || this.foreground.instanceId !== target.instanceId)) {
      this.foreground = undefined;
    }
    if (!this.userEnabled || this.circuitBreakerOpen) return;
    if (this.cancelledOpenInstances.has(this.instanceKey(target))) return;
    if (this.task && same(this.task, target)) {
      return;
    }
    const snapshot = this.getSnapshot?.(target.root);
    if (snapshot && snapshot.project.shots.length === 0) return;
    this.command(target, {
      kind: 'schedule',
      scope: { kind: 'project' },
      mode: 'balanced',
      hints: { followEditor: true },
    });
  }

  isUserEnabled(): boolean {
    return this.userEnabled;
  }

  getTelemetry(): IdlePrewarmTelemetry {
    const task = this.task;
    return {
      enabled: this.userEnabled,
      maxConcurrentTasks: 1,
      maxWorkers: 1,
      consecutiveFailures: this.consecutiveFailures,
      circuitBreakerOpen: this.circuitBreakerOpen,
      prewarmMs: task
        ? task.timing.finishedAttemptMs + task.timing.interruptedAttemptMs + task.timing.skippedOrFailedMs
        : 0,
      deliveryHitSlots: task?.prediction?.hitSlots ?? 0,
      deliveryHitFrames: task?.prediction?.hitFrames ?? 0,
      foregroundInterruptions: task?.interruptions ?? 0,
      lastInterruptDrainMs: task?.timing.lastInterruptDrainMs ?? null,
      memoryBytes: task?.pressure?.memoryBytes ?? null,
      diskBytes: task?.pressure?.diskBytes ?? null,
      pressureState: task?.pressure?.state ?? 'unmeasured',
    };
  }

  /** Defer only proven pending automatic on-stage dialogue in ordinary project
   * plans. Keep one native contiguous range, its original timeline clock and
   * the usual frozen media/segment verification. Explicit scopes remain usable. */
  private recordingScope(work: Work): { scope?: IdleRenderPlan['scope']; waiting: number } | undefined {
    const { plan } = work;
    if (plan.scope.kind !== 'project' || plan.output?.audio === false || plan.edition?.mutedRoles?.includes('dialogue')) return;
    const snapshot = this.getSnapshot?.(work.root);
    if (!snapshot || snapshot.openInstanceId !== work.instanceId || snapshot.revision !== work.revision ||
        snapshot.project.id !== work.projectId || snapshot.project.activeEditorialSequenceId) return;
    const { shots, shotFinals } = snapshot.project;
    // Shared scenes/compositions have a separate performance projection. Do
    // not infer recording readiness from their unprojected source rows.
    if (shots.some(shot => shot.sharedSceneLink || shot.projectedCompositionId)) return;
    const finalized = new Set(shotFinals?.map(item => item.shotId));
    const runs: { startMs: number; endMs: number; shotIds: string[] }[] = [];
    let waiting = 0, cursor = 0, run: typeof runs[number] | undefined;
    for (const shot of shots) {
      const pending = !finalized.has(shot.id) && shot.dialogues.some(line =>
        line.startMs < line.endMs && !line.audioClipId && !isAutomaticSpeechDisabled(line) &&
        Boolean(resolveDialogueSpeakerLayer(shot, line)));
      if (pending) {
        waiting++;
        run = undefined;
      } else {
        if (!run) { run = { startMs: cursor, endMs: cursor, shotIds: [] }; runs.push(run); }
        run.endMs = cursor + shot.durationMs;
        run.shotIds.push(shot.id);
      }
      cursor += shot.durationMs;
    }
    if (!waiting) return;
    // A range starts a new output grid. Advance to an exact global-frame
    // millisecond (within one second) so its samples agree with whole-film
    // delivery rather than warming a differently rounded set of poses.
    const fps = plan.output?.fps ?? DEFAULT_EXPORT_OUTPUT_CONFIGURATION.fps;
    const alignedRuns = runs.flatMap(row => {
      let frame = exportFrameIndexAtOrAfter(row.startMs, fps);
      while ((frame * 1000) % fps) frame++;
      const startMs = exportFrameTimeMs(frame, fps);
      return startMs < row.endMs ? [{ ...row, startMs }] : [];
    });
    const later = new Set(plan.hints?.later);
    const focus = plan.hints?.focus?.shotId;
    const priority = [...(plan.hints?.first ?? []), ...(focus && !later.has(focus) ? [focus] : [])];
    const prioritized = priority.flatMap(id => alignedRuns.find(row => row.shotIds.includes(id)) ?? [])[0];
    const ordinary = alignedRuns.filter(row => row.shotIds.some(id => !later.has(id)));
    const selected = prioritized ?? (ordinary.length ? ordinary : alignedRuns).reduce<typeof runs[number] | undefined>((best, row) =>
      !best || row.endMs - row.startMs > best.endMs - best.startMs ? row : best, undefined);
    return { waiting, ...(selected && { scope: { kind: 'range', startMs: selected.startMs, endMs: selected.endMs } }) };
  }

  private scopeEvidence(work: Work, revision: number): ScopeEvidence | undefined {
    const { scope, edition } = work.plan;
    if (scope.kind !== 'shot' || edition) return undefined;
    const snapshot = this.getSnapshot?.(work.root);
    if (!snapshot || snapshot.openInstanceId !== work.instanceId || snapshot.revision !== revision ||
        snapshot.project.id !== work.projectId || snapshot.project.activeEditorialSequenceId) return undefined;
    const { shots, ...catalog } = snapshot.project;
    Reflect.deleteProperty(catalog, 'updatedAt');
    const shot = shots.find(row => row.id === scope.shotId);
    if (!shot || shot.sharedSceneLink || shot.projectedCompositionId ||
        shot.layers.some(({ source, contactPasses }) => contactPasses?.length ||
          !['asset', 'character', 'control'].includes(source.kind))) return undefined;
    return { shot, clock: shots.map(({ id, durationMs }) => ({ id, durationMs })), catalog };
  }

  private focusedShot(task: Task) {
    const hints = task.plan.hints;
    if (!hints?.followEditor || !hints.focus) return;
    const snapshot = this.getSnapshot?.(task.root);
    if (snapshot?.openInstanceId !== task.instanceId || snapshot.project.id !== task.projectId ||
        snapshot.revision !== task.revision) return;
    return snapshot.project.shots.find(shot => shot.id === hints.focus?.shotId);
  }

  private noteDialogue(task: Task) {
    const prior = task.dialogue;
    const shot = this.focusedShot(task);
    if (!shot || prior?.id !== shot.id) task.changedLine = undefined;
    if (shot && prior?.id === shot.id) {
      const oldLines = new Map(prior.dialogues.map(line => [line.id, line]));
      const oldClips = new Map(prior.audioClips.map(clip => [clip.id, clip]));
      const newClips = new Map(shot.audioClips.map(clip => [clip.id, clip]));
      const changed = shot.dialogues.find(line => !isDeepStrictEqual(oldLines.get(line.id), line) ||
        (line.audioClipId && !isDeepStrictEqual(oldClips.get(line.audioClipId), newClips.get(line.audioClipId))));
      if (changed) task.changedLine = changed.id;
    }
    task.dialogue = shot && { id: shot.id, dialogues: shot.dialogues, audioClips: shot.audioClips };
  }

  private nearbyFrames(task: Task): Focus[] {
    const focus = task.plan.hints?.focus;
    const shot = this.focusedShot(task);
    if (!focus || !shot) return [];
    const nearby: Focus[] = [];
    const add = (timeMs: number) => nearby.push({ shotId: shot.id, timeMs: Math.max(0, timeMs) });
    const line = shot.dialogues.find(line => line.id === task.changedLine);
    if (line) { add(line.startMs); add(line.endMs - 1); }
    const boundaries = shot.layers.flatMap(layer => [
      ...(layer.endEffectorLocks ?? []).flatMap(lock => lock.activeRange ? [lock.activeRange.startMs, lock.activeRange.endMs] : []),
      ...(layer.contactPasses ?? []).flatMap(pass => {
        const { handoffTiming: handoff, catchTiming: caught, seatTiming: seat } = pass;
        const inside = handoff ? [handoff.first.graspFrame, handoff.second.graspFrame, handoff.leadSwitchFrame,
          handoff.first.releaseFrame, handoff.second.releaseFrame] : caught ? [caught.frame, caught.releaseFrame]
          : seat ? [seat.sitFrame, seat.releaseFrame] : [];
        return [pass.startMs, pass.endMs, ...inside.flatMap(frame => frame === undefined ? [] : [frameTimeMs(frame)])];
      }),
    ]);
    const edge = boundaries.sort((a, b) => Math.abs(a - focus.timeMs) - Math.abs(b - focus.timeMs))[0];
    if (edge !== undefined) {
      const fps = task.plan.output?.fps ?? DEFAULT_EXPORT_OUTPUT_CONFIGURATION.fps;
      const frame = frameIndexForTimeMs(edge, fps);
      add(frameTimeMs(frame - 1, fps)); add(frameTimeMs(frame + 1, fps));
    }
    if (task.recent?.some(point => point.shotId === shot.id) && task.recent[0]) nearby.push(task.recent[0]);
    return nearby;
  }

  command(target: Target, action: IdleRenderAction) {
    if (action.kind === 'set-enabled') this.setUserEnabled(action.enabled);
    if (action.kind === 'schedule') {
      this.cancelledOpenInstances.delete(this.instanceKey(target));
      this.cancelTask();
      this.circuitBreakerOpen = false;
      this.consecutiveFailures = 0;
      this.task = { ...target, plan: action, phase: this.userEnabled ? 'waiting' : 'paused',
        ...(this.userEnabled ? {} : { reason: 'user-disabled' }),
        completedFrames: 0, totalFrames: 0, interruptions: 0,
        timing: { finishedAttemptMs: 0, interruptedAttemptMs: 0, skippedOrFailedMs: 0 },
        ...(action.scope.kind === 'project' && action.hints?.followEditor && { prediction: {
          pending: new Map(), hitSlots: 0, hitFrames: 0, unusedSlots: 0, unusedFrames: 0,
        } }) };
      this.noteDialogue(this.task);
      this.arm();
    }
    const task = this.task;
    if (!task || !same(task, target)) {
      // Only the adaptive controller offers an idle switch. Legacy observers
      // use the exact inactive receipt when an instance expires or changes.
      return { phase: 'inactive' as const,
        ...((this.adaptive || action.kind === 'set-enabled' || !this.userEnabled) && { enabled: this.userEnabled }) };
    }
    if (action.kind === 'cancel') {
      this.cancelledOpenInstances.add(this.instanceKey(target));
      this.cancelTask();
      return { phase: 'cancelled' as const, enabled: this.userEnabled };
    }
    if (action.kind === 'focus' && task.plan.hints?.followEditor) {
      const previous = task.plan.hints.focus;
      if (previous?.shotId !== action.focus.shotId) {
        this.expirePredictions(task, event => event.shotId !== action.focus.shotId);
        if (previous) task.recent = [previous, ...(task.recent ?? []).slice(0, 3)];
      }
      task.plan = { ...task.plan, hints: { ...task.plan.hints, focus: action.focus } };
      if (previous?.shotId !== action.focus.shotId) this.noteDialogue(task);
      if (task.phase === 'preparing' || task.phase === 'rendering') this.activity();
    }
    if (action.kind === 'pause') {
      if (task.phase === 'preparing' || task.phase === 'rendering') this.preserveInterruptedPrefix(task);
      task.manualPaused = true;
      task.phase = 'paused';
      this.interrupt();
    } else if (action.kind === 'resume' && task.phase === 'paused') {
      if (this.userEnabled) {
        task.manualPaused = false;
        this.circuitBreakerOpen = false;
        this.consecutiveFailures = 0;
        if (task.revision !== target.revision) {
          this.expirePredictions(task);
          task.evidence = task.retainedFrames = task.checkpointIdentity = task.sealedSegments = undefined;
          task.preparingScope = task.waitingRecordingShots = undefined;
          this.preserveInterruptedPrefix(task);
        }
        task.revision = target.revision;
        task.reason = undefined;
        task.phase = 'waiting';
        this.arm();
      }
    }
    const telemetry = this.getTelemetry();
    return { phase: task.phase, revision: task.revision, mode: task.plan.mode ?? 'balanced', scope: task.plan.scope,
      enabled: telemetry.enabled, telemetry,
      ...(action.kind === 'status' && action.comparison && { savings: computePrewarmSavingsReport({
        ...action.comparison, prewarmCostMs: telemetry.prewarmMs, deliveryHitCount: telemetry.deliveryHitSlots,
        deliveryHitFrames: telemetry.deliveryHitFrames,
      }) }),
      ...(task.plan.hints && { hints: task.plan.hints }),
      ...(task.preparingScope && { preparingScope: task.preparingScope }),
      ...(task.waitingRecordingShots && { waitingRecordingShots: task.waitingRecordingShots }),
      completedFrames: task.completedFrames, totalFrames: task.totalFrames, interruptions: task.interruptions,
      timing: { ...task.timing },
      ...(task.pressure && { pressure: task.pressure }),
      ...(task.reclaimed && { reclaimed: task.reclaimed }),
      ...(task.prediction && { prediction: {
        limit: this.predictionLimit(task), pendingSlots: task.prediction.pending.size,
        hitSlots: task.prediction.hitSlots, hitFrames: task.prediction.hitFrames,
        unusedSlots: task.prediction.unusedSlots, unusedFrames: task.prediction.unusedFrames,
      } }),
      ...(task.evidence && task.retainedFrames !== undefined && { journaledPrefixFrames: task.retainedFrames }),
      ...(task.sealedSegments?.length && { sealedSegmentProgress: {
        revision: task.revision, verifiedFrames: sealedFrameCount(task),
        ranges: [...task.sealedSegments].sort((a, b) => a.fromFrame - b.fromFrame),
        basis: 'last-native-cache-verification' as const,
      } }),
      ...(task.result && { result: task.result }), ...(task.reason && { reason: task.reason }) };
  }

  changed(root: string, projectId: string, instanceId: number | null, revision: number) {
    if (this.foreground?.root === root &&
        (this.foreground.projectId !== projectId || this.foreground.instanceId !== instanceId)) this.foreground = undefined;
    const task = this.task;
    if (!task || root !== task.root) return;
    if (task.projectId !== projectId || task.instanceId !== instanceId) { this.cancelTask(); return; }
    if (task.revision !== revision) {
      this.expirePredictions(task);
      task.sealedSegments = undefined;
      task.preparingScope = task.waitingRecordingShots = undefined;
    }
    task.revision = revision;
    this.noteDialogue(task);
    // Preparation still requires the exact revision. Active attempts and stopped
    // prefixes remain eligible only when the scoped Shot, clock and shared inputs agree.
    const sameScope = task.evidence && isDeepStrictEqual(task.evidence, this.scopeEvidence(task, revision));
    if (sameScope && (task.phase === 'rendering' || task.phase === 'ready' ||
        ((task.phase === 'waiting' || task.phase === 'paused') && task.retainedFrames))) return;
    if (!sameScope) task.retainedFrames = task.sealedSegments = undefined;
    if (!sameScope || !task.retainedFrames) {
      task.evidence = undefined;
      task.completedFrames = task.totalFrames = 0;
    }
    task.result = undefined;
    if (task.phase === 'paused') return;
    task.reason = undefined;
    task.phase = 'waiting';
    this.activity();
  }

  /** The current raster can no longer use results admitted by the old route. */
  rendererInvalidated() {
    const task = this.task;
    if (!task) return;
    this.expirePredictions(task);
    task.evidence = task.retainedFrames = task.checkpointIdentity = task.sealedSegments = undefined;
    task.completedFrames = task.totalFrames = 0;
    task.preparingScope = task.waitingRecordingShots = undefined;
    task.result = undefined;
    if (task.phase !== 'paused') {
      task.reason = undefined;
      task.phase = 'waiting';
      this.activity();
    }
  }

  /** Unlike a single input event, silent playback can occupy the stage for
   * longer than any idle delay. Hold the plan until that transport releases. */
  setForeground(target: Identity, active: boolean) {
    if (active) {
      if (this.foreground && same(this.foreground, target)) return;
      this.foreground = target;
    } else {
      if (!this.foreground || !same(this.foreground, target)) return;
      this.foreground = undefined;
    }
    if (this.task && same(this.task, target)) this.activity();
  }

  activity() {
    this.reclaimGeneration++;
    const task = this.task;
    if (!task || !['waiting', 'preparing', 'rendering'].includes(task.phase)) return;
    if (task.phase === 'preparing' || task.phase === 'rendering') this.preserveInterruptedPrefix(task);
    task.phase = 'waiting';
    this.interrupt();
    this.arm();
  }

  // A slot is a prediction only after the native encoder actually seals it.
  // Record consumption only on a verified foreground slot read (not a lookup
  // or focus hint). Unused means the prediction window closed without that
  // observed benefit; it doesn't assert the underlying bytes were deleted.
  private predictionLimit(task: Task) {
    const prediction = task.prediction;
    if (!prediction || task.pressureHeld || this.visualReuse?.invalidated) return 0;
    const excess = Math.max(0, prediction.unusedSlots - prediction.hitSlots);
    return excess >= 2 ? 0 : excess === 1 ? 1 : 2;
  }

  private expirePredictions(task: Task, predicate: (event: IdlePredictionEvent) => boolean = () => true) {
    const prediction = task.prediction;
    if (!prediction) return;
    for (const [slot, event] of prediction.pending) if (predicate(event)) {
      prediction.pending.delete(slot);
      prediction.unusedSlots++;
      prediction.unusedFrames += event.frames;
    }
  }

  predictionSlot(event: IdlePredictionEvent) {
    const task = this.task;
    const prediction = task?.prediction;
    if (!task || !prediction) return;
    const scoped = same(task, { root: event.projectRoot, projectId: event.projectId, instanceId: event.openInstanceId }) &&
      task.revision === event.revision;
    const previous = prediction.pending.get(event.slot);
    const exact = previous && previous.key === event.key && previous.digest === event.digest;
    if (event.kind === 'foreground-read') {
      if (scoped && exact && previous.shotId === event.shotId && previous.frames === event.frames) {
        prediction.pending.delete(event.slot);
        prediction.hitSlots++;
        prediction.hitFrames += event.frames;
      }
      return;
    }
    if (previous && !exact) this.expirePredictions(task, row => row.slot === event.slot);
    if (event.kind === 'predicted-write' && event.shotId && scoped && task.phase === 'rendering' &&
        task.plan.hints?.focus?.shotId === event.anchorShotId && !prediction.pending.has(event.slot) && prediction.pending.size < this.predictionLimit(task))
      prediction.pending.set(event.slot, event);
  }

  private preserveInterruptedPrefix(task: Task) {
    // Encoder input or a rendered frame alone is not an interruption checkpoint.
    task.completedFrames = Math.max(task.evidence ? task.retainedFrames ?? 0 : 0, sealedFrameCount(task));
  }

  clearing(root: string, projectId: string, all: boolean) {
    const task = this.task;
    if (task && (all || (task.root === root && task.projectId === projectId))) this.cancelTask();
  }

  stop() {
    this.foreground = undefined;
    this.cancelTask();
  }

  private cancelTask() {
    this.interrupt();
    this.task = undefined;
    // An in-flight reader owns its snapshot until render() has drained.
    if (!this.running) void Promise.resolve(idleRendererDisposers.get(this.render)?.()).catch(() => undefined);
  }

  private interrupt() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.running && !this.running.signal.aborted) {
      if (this.task) {
        this.task.interruptions++;
        this.task.interruptedAt = performance.now();
      }
      this.running.abort();
    }
  }

  // Sample only at existing idle admission and render progress events.
  // Unknown telemetry never masquerades as zero capacity. Reserve more space
  // on recovery than on entry; explicit foreground/export is not throttled.
  private async checkPressure(task: Task, current = () => true): Promise<boolean> {
    if (!this.samplePressure) return true;
    const sequence = task.pressureSequence = (task.pressureSequence ?? 0) + 1;
    const observed = await this.samplePressure().catch(() => ({ memoryBytes: null, diskBytes: null }));
    if (this.task !== task || task.pressureSequence !== sequence || !current()) return false;
    const valid = (value: number | null) => value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const memoryBytes = valid(observed.memoryBytes), diskBytes = valid(observed.diskBytes);
    const MiB = 1024 * 1024;
    const isStartGate = !this.running;
    const diskRecovering = task.pressureHeld && diskBytes !== null && diskBytes < 768 * MiB;
    const memRecovering =
      memoryBytes !== null &&
      (task.pressureHeld || (isStartGate && this.recoverMemoryBytes > this.lowMemoryBytes)) &&
      (memoryBytes < this.recoverMemoryBytes ||
        (this.recoverMemoryBytes === ADAPTIVE_IDLE_MEMORY_START_BYTES && memoryBytes === this.recoverMemoryBytes));
    const state: PressureState = memoryBytes === null || diskBytes === null ? 'unknown'
      : diskBytes < LOW_IDLE_DISK_BYTES ? 'low-disk'
      : memoryBytes < this.lowMemoryBytes ? 'low-memory'
      : diskRecovering || memRecovering ? 'recovering'
      : 'normal';
    task.pressure = { memoryBytes, diskBytes, state };
    task.pressureHeld = state !== 'normal';
    if (state === 'normal') task.pressureReclaimed = false;
    return !task.pressureHeld;
  }

  private async reclaimAfterDrain(task: Task) {
    if (!this.reclaimPressure || this.task !== task || this.running || this.reclaiming ||
        task.phase !== 'waiting' || task.pressure?.state !== 'low-disk' || task.pressureReclaimed ||
        (this.foreground && same(this.foreground, task)) || !this.canStart(task.plan.mode ?? 'balanced')) return;
    this.reclaiming = true;
    task.pressureReclaimed = true;
    const generation = this.reclaimGeneration, sequence = task.pressureSequence;
    const canContinue = () => this.task === task && this.reclaiming && !this.running && task.phase === 'waiting' &&
      this.reclaimGeneration === generation && task.pressureSequence === sequence && task.pressure?.state === 'low-disk' &&
      !(this.foreground && same(this.foreground, task)) && this.canStart(task.plan.mode ?? 'balanced');
    try {
      const result = await this.reclaimPressure(task, canContinue);
      if (result) {
        const cacheBytes = (task.reclaimed?.cacheBytes ?? 0) + (result.cacheBytes ?? 0);
        task.reclaimed = { expiredCandidates: (task.reclaimed?.expiredCandidates ?? 0) + result.expiredCandidates,
          cacheBytes, cacheStatus: cacheBytes ? 'removed-owned-pixels' :
            result.cacheBytes === undefined ? 'unsupported-no-exclusive-owner' : 'not-removed' };
        // User input can preempt cleanup between the expired candidates and the pixels.
        if (!result.cacheBytes && !canContinue()) task.pressureReclaimed = false;
      } else task.pressureReclaimed = false;
    } catch { /* No verified cleanup result; do not endlessly retry disk work. */ }
    finally { this.reclaiming = false; }
  }

  private arm() {
    const task = this.task;
    if (!this.userEnabled || this.circuitBreakerOpen || !task || this.running || this.reclaiming || task.phase !== 'waiting' ||
        (this.foreground && same(this.foreground, task))) return;
    clearTimeout(this.timer);
    // A lost GPU disables the persistent raster cache for this session.
    // Skip before staging media. An unfinished startup probe can still recover.
    if (this.visualReuse?.invalidated) {
      task.phase = 'skipped';
      task.result = skip('gpu-lost');
      return;
    }
    const mode = task.plan.mode ?? 'balanced';
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.task !== task || task.phase !== 'waiting') return;
      if (!this.canStart(mode)) { this.arm(); return; }
      if (!this.samplePressure) { void this.run(task); return; }
      // A late probe cannot admit a replaced task or overlap another attempt.
      void this.checkPressure(task).then(async safe => {
        if (this.task !== task || task.phase !== 'waiting' || this.running || this.timer ||
            (this.foreground && same(this.foreground, task))) return;
        if (!safe || !this.canStart(mode)) { await this.reclaimAfterDrain(task); this.arm(); return; }
        void this.run(task);
      });
    }, idleMs[mode]);
    this.timer.unref?.();
  }

  private async run(task: Task) {
    const controller = this.running = new AbortController();
    const { signal } = controller;
    const startedAt = performance.now();
    let finished = false;
    task.interruptedAt = undefined;
    task.phase = 'preparing';
    task.reason = undefined;
    task.result = undefined;
    try {
      const { root, projectId, instanceId, revision, plan } = task;
      const predictionLimit = Math.max(0, this.predictionLimit(task) - (task.prediction?.pending.size ?? 0));
      const work = { root, projectId, instanceId, revision, plan, predictionLimit, nearby: this.nearbyFrames(task) };
      const recording = this.recordingScope(work);
      task.preparingScope = recording?.scope;
      task.waitingRecordingShots = recording?.waiting;
      task.sealedSegments = undefined; // Every new attempt must recheck the slots.
      if (recording && !recording.scope) {
        task.phase = 'skipped';
        task.result = skip('awaiting-recording');
        task.completedFrames = task.totalFrames = 0;
        task.evidence = task.retainedFrames = task.checkpointIdentity = undefined;
        return;
      }
      if (recording?.scope) work.plan = { ...plan, scope: recording.scope };
      const evidence = this.scopeEvidence(work, revision);
      if (!evidence || !isDeepStrictEqual(task.evidence, evidence)) task.retainedFrames = undefined;
      task.evidence = evidence;
      this.preserveInterruptedPrefix(task);
      const result = await this.render(work, signal, (completed, total, retained, resume, sealedSegments) => {
        if (signal.aborted || this.task !== task) return;
        // ExportService reports only after the candidate is frozen. The first
        // capture can already be in flight with no completed frames or writes.
        task.phase = 'rendering';
        if (this.samplePressure && !task.pressureChecking && (task.lastPressureAt === undefined || performance.now() - task.lastPressureAt >= 2000)) {
          task.lastPressureAt = performance.now();
          task.pressureChecking = true;
          void this.checkPressure(task, () => this.running === controller && !signal.aborted && task.phase === 'rendering').then(safe => {
            if (!safe && this.task === task && this.running === controller && !signal.aborted &&
                task.phase === 'rendering') this.activity();
          }).finally(() => { task.pressureChecking = false; });
        }
        if (sealedSegments !== undefined) task.sealedSegments = sealedSegments;
        if (completed === 0 && retained === undefined && sealedSegments === undefined) return;
        // Refeeding the encoder starts at zero. Keep only the already verified
        // prefix that still belongs to this attempt and survived cache checks.
        const carried = resume && task.checkpointIdentity === resume.identity && task.totalFrames === total
          ? Math.min(task.retainedFrames ?? 0, resume.limit) : 0;
        task.checkpointIdentity = resume?.identity;
        task.retainedFrames = retained === undefined ? undefined : Math.max(retained, carried);
        task.completedFrames = Math.max(completed, task.retainedFrames ?? 0, sealedFrameCount(task));
        task.totalFrames = total;
      });
      if (signal.aborted || this.task !== task) return;
      if (result.reason === 'busy') {
        task.phase = 'waiting';
        return;
      }
      // Complete scoped work is only partial completion of the requested project.
      task.phase = recording?.scope && result.status === 'ready' ? 'partial' : result.status;
      task.result = recording?.scope && result.status === 'ready'
        ? { ...result, status: 'partial', reason: 'awaiting-recording' } : result;
      finished = result.status === 'ready' || result.status === 'partial';
      // Whole-track hits can return ready without entering the frame loop.
      if (result.status === 'ready') task.completedFrames = result.totalFrames;
      if (result.status === 'skipped') {
        task.completedFrames = 0;
        task.retainedFrames = task.sealedSegments = undefined;
      }
      task.totalFrames = result.totalFrames;
      if (finished) {
        this.consecutiveFailures = 0;
        this.circuitBreakerOpen = false;
      }
    } catch {
      if (!signal.aborted && this.task === task) {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
          this.circuitBreakerOpen = true;
          task.phase = 'paused';
          task.reason = 'circuit-breaker-open';
        } else {
          task.phase = 'failed';
          task.reason = 'preparation-or-render-failed';
        }
      }
    } finally {
      if (this.task === task) {
        const end = performance.now();
        const elapsedMs = Math.round(end - startedAt);
        if (signal.aborted) {
          task.timing.interruptedAttemptMs += elapsedMs;
          if (task.interruptedAt !== undefined) task.timing.lastInterruptDrainMs = Math.round(end - task.interruptedAt);
        } else if (finished) {
          task.timing.finishedAttemptMs += elapsedMs;
        } else {
          task.timing.skippedOrFailedMs += elapsedMs;
        }
      }
      if (this.task !== task) await Promise.resolve(idleRendererDisposers.get(this.render)?.()).catch(() => undefined);
      this.running = undefined;
      await this.reclaimAfterDrain(task);
      this.arm();
    }
  }
}

/** The private selection must never replace the editor's open export dialog.
 * Reuse the exact same preparation checks and the one foreground renderer. */
export function idleRenderer(options: ExportPreparationServiceOptions, service: Pick<ExportService, 'renderIdle'>): Render {
  let cached: {
    readonly key: string;
    readonly preparation: ExportPreparationService;
    readonly directory: string;
    readonly snapshotId: string;
  } | undefined;
  const disposeCached = async () => {
    const prev = cached;
    cached = undefined;
    if (!prev) return;
    try { await prev.preparation.dispose(); } finally { await rmdir(prev.directory).catch(() => undefined); }
  };

  const render: Render = async ({ root, projectId, instanceId, revision, plan, predictionLimit, nearby }, signal, progress) => {
    const snapshot = options.getCurrentProjectSnapshot(root);
    if (!snapshot || snapshot.project.id !== projectId || snapshot.openInstanceId !== instanceId ||
        snapshot.revision !== revision) {
      await disposeCached();
      return skip('stale-project');
    }
    signal.throwIfAborted();
    const { project, dirty } = snapshot;
    const reuseKey = JSON.stringify([
      root, projectId, instanceId, revision, dirty, plan.scope, plan.dialogueSilence ?? null,
      plan.cameraMode ?? 'static', plan.output ?? DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
    ]);
    if (cached && cached.key !== reuseKey) {
      await disposeCached();
    }
    if (!cached) {
      const preparation = new ExportPreparationService(options);
      const attemptId = randomUUID();
      const cancel = () => preparation.cancel(attemptId);
      const directory = await mkdtemp(path.join(tmpdir(), 'ps-idle-'));
      signal.addEventListener('abort', cancel, { once: true });
      let kept = false;
      try {
        signal.throwIfAborted();
        const context = { projectRoot: root, projectId, openInstanceId: instanceId };
        const selected = await preparation.selectOutput({ ...context, projectName: project.name, videoFormat: 'mp4' },
          path.join(directory, 'warm.mp4'), undefined, true);
        if (selected.status !== 'selected') return skip('selection-unavailable');
        signal.throwIfAborted();
        const prepared = await preparation.prepare({ ...context, project, dirty, revision, attemptId,
          selectionId: selected.selectionId, scope: plan.scope, dialogueSilence: plan.dialogueSilence, cameraMode: plan.cameraMode ?? 'static',
          output: plan.output ?? DEFAULT_EXPORT_OUTPUT_CONFIGURATION });
        if (prepared.status !== 'PREPARATION_READY') return skip('preflight-unavailable');
        signal.throwIfAborted();
        cached = { key: reuseKey, preparation, directory, snapshotId: prepared.candidate.snapshotId };
        kept = true;
      } finally {
        signal.removeEventListener('abort', cancel);
        if (!kept) {
          try { await preparation.dispose(); } finally { await rmdir(directory).catch(() => undefined); }
        }
      }
    }

    const activeCache = cached;
    if (!activeCache) return skip('preflight-unavailable');
    let input;
    try {
      input = await activeCache.preparation.acquireCandidateForExport(activeCache.snapshotId, true);
    } catch {
      await disposeCached();
      return skip('preflight-unavailable');
    }
    let completed = false;
    try {
      signal.throwIfAborted();
      const cut = plan.edition ? { ...input, candidate: { ...input.candidate,
        project: deliveryPicture(input.candidate.project, plan.edition) } } : input;
      const result = await service.renderIdle(cut, signal, progress, nearby?.length ? { ...plan.hints, nearby } : plan.hints, predictionLimit);
      completed = result.status === 'ready' || result.status === 'skipped';
      return result;
    } finally {
      if (completed) {
        await activeCache.preparation.finalizeCandidateExport(activeCache.snapshotId).catch(() => undefined);
        await disposeCached();
      } else {
        await activeCache.preparation.retainCandidateForRetry(activeCache.snapshotId).catch(async () => {
          await disposeCached();
        });
      }
    }
  };
  idleRendererDisposers.set(render, disposeCached);
  return render;
}
