import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { z } from 'zod';
import type { Shot } from '../../domain/models/shot';
import type { Project } from '../../domain/models/project';
import { exportFrameIndexAtOrAfter, frameTimeMs } from '../../domain/timeline/frame-grid';
import { DesktopRehearsalSchema, type DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { MAX_GRID_CANDIDATES, RehearsalBatchGridSchema, RehearsalBatchRankingSchema, ScreeningObservationBudgetSchema, ScreeningObservationEvidenceSchema, type ObserveRehearsalAction } from '../../shared/desktop-automation-rehearsal-api';
import { missingScreeningObservation } from '../../shared/screening-observation-coverage';
import { RehearsalObservationControls } from './RehearsalObservationControls';
import { Button, useConfirmDialog } from '../ui';

type Action = z.infer<typeof DesktopRehearsalSchema>['action'];
type Session = z.infer<typeof DesktopRehearsalSchema>['session'];
type Ranked = { revision: number; setId: string; recommendations: { id: string; label: string; version: number; reason: string }[]; ranking: { screening: { id: string; label: string; decision: string }[]; measurement: { newMeasurements: number; reusedMeasurements: number; stopReason?: string }; diversity?: { status: string; unfilledSlots: number; missingDirections?: number }; observationProposal: { stages?: { observation?: { pixelCheckedIds?: string[]; pixelPartialIds?: string[]; pixelMissingIds?: string[]; keyframeRequest?: unknown } }; nextKeyframe?: { action: unknown }; continuousSound?: { action?: unknown; status: string } } } };
type Run = (action: Action) => Promise<Record<string, unknown>>;
type Row = { id: string; label: string; status: 'pending' | 'ready' | 'failed' | 'released'; attempts: number; error?: string; producerVersion?: string; confirmedRevision?: number;
  gridRow: { number: number; sourceNumber?: number; parameters: { label: string; value: number | string }[] } };
type Page = { setId: string; revision: number; baselineDigest: string; total: number; ready: number; pending: number;
  failed: number; released: number; mediaEvidence?: string; rows: Row[]; nextOffset: number | null };

const BudgetView = z.object({ imageLimit: z.int().positive(), timeLimitMs: z.int().positive(),
  reservedPictures: z.int().nonnegative(), acquiredPictures: z.int().nonnegative(),
  elapsedMs: z.number().nonnegative(), stopReason: z.string(),
  invalidatedCandidateIds: z.array(z.uuid()).optional(),
  jobs: z.array(z.object({ jobId: z.uuid(), status: z.string(), shotId: z.uuid().optional(),
    frameIndexes: z.array(z.int().nonnegative()).optional(), continuous: z.boolean().optional(), observationScope: z.hash('sha256').optional(),
    candidateVersions: z.array(z.object({ id: z.uuid(), version: z.int().positive() })).optional(),
    evidence: ScreeningObservationEvidenceSchema.optional() })).max(120) });
const SavedPlans = z.array(z.object({ receiptId: z.uuid(), setId: z.uuid(), goal: z.string(),
  generation: z.int().positive().optional(), ready: z.int().nonnegative(), pending: z.int().nonnegative(),
  status: z.enum(['checkpoint', 'historical-only', 'newer-or-unknown']),
  compactable: z.array(z.object({ receiptId: z.uuid(), requestDigest: z.hash('sha256') })).optional(),
  archiveRequestDigest: z.hash('sha256').optional(),
  discardable: z.array(z.object({ receiptId: z.uuid(), requestDigest: z.hash('sha256') })).optional() }));
type Budget = z.infer<typeof BudgetView>;
type SavedPlan = z.infer<typeof SavedPlans>[number];
const reasonLabel: Record<string, string> = { 'image-budget': '累计画格已到上限', 'time-budget': '累计耗时已到上限',
  'outcome-unknown': '原任务尚未核验，不允许重放', ready: '可按原候选继续', 'measurement-count': '本轮测量次数已达上限',
  'measurement-time': '本轮测量时间已达上限', 'sufficient-benefit': '已达到明确收益阈值',
  'no-improvement': '最佳误差未再降低，已暂停。' };

const PAGE = 20;
const values = (text: string) => text.split(/[,，]/u).map(value => value.trim() ? Number(value) : NaN);
const statusLabel = { pending: '等待', ready: '就绪', failed: '失败', released: '预览已释放' };

type CastingConfirmation = { session: Session; setId: string; candidateId: string; revision: number;
  producerVersion: string; number: number; inFlight: boolean };
// Same live project/session/shot only. Component remount must not erase an
// unresolved native write or release the candidate needed to inspect it.
const castingConfirmationChecks = new Map<string, CastingConfirmation>();
const castingConfirmationListeners = new Set<() => void>();
const subscribeCastingConfirmation = (listener: () => void) => {
  castingConfirmationListeners.add(listener);
  return () => { castingConfirmationListeners.delete(listener); };
};
function publishCastingConfirmation(scope: string, value?: CastingConfirmation) {
  if (value) castingConfirmationChecks.set(scope, value);
  else castingConfirmationChecks.delete(scope);
  castingConfirmationListeners.forEach(listener => listener());
}
const castingConfirmationScope = (session: Session | undefined, shotId: string) =>
  session && JSON.stringify([session.projectId, session.instanceId, session.sessionId, shotId]);

export function BatchGridControls({ shot, fps, revision, disabled, dispatch, release, session, submitObservation, characters = [], assets = [] }: {
  shot: Shot; fps: number; revision: number; disabled: boolean;
  characters?: Project['characters']; assets?: Project['assets'];
  dispatch(task: (run: Run) => Promise<void>): void;
  release(setId: string): Promise<void>;
  session?: Session;
  submitObservation?: (action: ObserveRehearsalAction) => Promise<DesktopAutomationResult>;
}) {
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const layers = shot.layers.filter(layer => !layer.locked && layer.source.kind === 'asset' && layer.id !== shot.backgroundLayerId);
  const [layerId, setLayerId] = useState(layers[0]?.id ?? '');
  const roleLayers = shot.layers.filter(layer => !layer.locked && layer.source.kind === 'character');
  const [roleLayer, setRoleLayer] = useState(roleLayers[0]?.id ?? '');
  const [actors, setActors] = useState<Record<string, string>>({});
  const [actionEnd, setActionEnd] = useState('8');
  const [props, setProps] = useState<string[]>([]);
  const [castEnabled, setCastEnabled] = useState(false);
  const [skinEnabled, setSkinEnabled] = useState(false);
  const skinLayers = roleLayers.filter(layer => layer.source.kind === 'character' &&
    characters.some(actor => actor.id === (layer.source.kind === 'character' ? layer.source.characterId : '') &&
      actor.mode !== 'composite' && actor.appearanceStatus !== 'placeholder' && (actor.skins?.length ?? 0) >= 2) &&
    !shot.timelineEvents.some(event => event.type === 'character-skin' && event.layerId === layer.id));
  const [skinLayerId, setSkinLayerId] = useState(skinLayers[0]?.id ?? '');
  const [skinSelection, setSkinSelection] = useState<{ key: string; ids: string[] }>();
  const skinLayer = skinLayers.find(layer => layer.id === skinLayerId);
  const skinActorId = skinLayer?.source.kind === 'character' ? skinLayer.source.characterId : undefined;
  const skinActor = characters.find(actor => actor.id === skinActorId);
  const skinKey = JSON.stringify([skinLayerId, skinActorId]);
  const skins = skinSelection?.key === skinKey ? skinSelection.ids : [];
  const approvedSkins = skinActor && skinActor.mode !== 'composite' ? skinActor.skins?.filter(skin => skins.includes(skin.id)).map(skin => skin.id) ?? [] : [];
  const [lockedLayerIds, setLockedLayerIds] = useState<string[]>([]);
  const exactLocks = lockedLayerIds.filter(id => shot.layers.some(layer => layer.id === id));
  const [sceneEnabled, setSceneEnabled] = useState(false);
  const [sceneAssets, setSceneAssets] = useState<string[]>([]);
  const sceneLayer = shot.layers.find(layer => layer.id === shot.backgroundLayerId && !layer.locked && layer.source.kind === 'asset');
  const sceneSourceId = sceneLayer?.source.kind === 'asset' ? sceneLayer.source.assetId : undefined;
  const sceneSource = assets.find(asset => asset.kind === 'image' && asset.id === sceneSourceId);
  const sceneOptions = sceneSource?.kind === 'image' && sceneSource.sha256 ? assets.filter(asset =>
    asset.kind === 'image' && asset.usage === 'background' && !!asset.sha256 && asset.sha256 !== sceneSource.sha256 &&
    asset.width === sceneSource.width && asset.height === sceneSource.height) : [];
  const approvedScenes = sceneOptions.filter(asset => sceneAssets.includes(asset.id)).map(asset => asset.id);
  const [propEnabled, setPropEnabled] = useState(false);
  const approvedActors = Object.keys(actors).flatMap(id => characters.some(actor => actor.id === id && actor.appearanceStatus !== 'placeholder') ? [id] : []);
  const source = layers.find(layer => layer.id === layerId)?.source;
  const propSource = source?.kind === 'asset' ? source.assetId : undefined;
  const approvedProps = props.filter(id => id !== propSource && assets.some(asset => asset.id === id && asset.kind === 'image' && asset.sha256));
  const [reviewedRow, setReviewedRow] = useState<string>();
  const confirmationScope = castingConfirmationScope(session, shot.id);
  const confirmation = useSyncExternalStore(subscribeCastingConfirmation, () => confirmationScope ? castingConfirmationChecks.get(confirmationScope) : undefined);
  const [frame, setFrame] = useState('0');
  const [x, setX] = useState('0,20,40');
  const [y, setY] = useState('0,10');
  const [mode, setMode] = useState<'all' | 'uniform' | 'random' | 'focus'>('all');
  const [count, setCount] = useState('4');
  const [seed, setSeed] = useState('1');
  const [focusRow, setFocusRow] = useState('1');
  const [page, setPage] = useState<Page>();
  const [rank, setRank] = useState<Ranked>();
  const [rankRequest, setRankRequest] = useState<string>();
  const [budgetEnabled, setBudgetEnabled] = useState(false);
  const [observationNeighbors, setObservationNeighbors] = useState(false);
  const [imageLimit, setImageLimit] = useState('24'), [timeLimit, setTimeLimit] = useState('60');
  const [benefit, setBenefit] = useState(''), [measurementTime, setMeasurementTime] = useState('');
  const [patience, setPatience] = useState('');
  const [savedPlans, setSavedPlans] = useState<SavedPlan[]>();
  const [savedReceipt, setSavedReceipt] = useState<{ id: string; generation?: number }>();
  const [budgetView, setBudgetView] = useState<Budget>();
  const [pendingJob, setPendingJob] = useState<string>();
  const [resumeNotice, setResumeNotice] = useState<string>();
  const [historicalBudget, setHistoricalBudget] = useState<Budget>();
  const submittedJob = useRef<string | undefined>(undefined);
  const knownRejectedJob = useRef<string | undefined>(undefined);
  const validBudget = savedReceipt && ScreeningObservationBudgetSchema.safeParse({
    receiptId: savedReceipt.id, imageLimit: Number(imageLimit), timeLimitMs: Number(timeLimit) * 1000,
  });
  const [targetX, setTargetX] = useState('500'), [targetY, setTargetY] = useState('600');
  const [weight, setWeight] = useState('1');
  const [soundChoice, setSoundChoice] = useState(''), [soundOffset, setSoundOffset] = useState('0'), [soundWeight, setSoundWeight] = useState('1');
  const sounds = (shot.effectCues ?? []).flatMap(cue => cue.audioClipIds.flatMap(clipId => {
    const clip = shot.audioClips.find(row => row.id === clipId && !row.muted && row.volume > 0);
    return clip ? [{ cueId: cue.id, clipId, label: cue.name + ' · ' + clip.name }] : [];
  }));
  const sound = sounds.find(row => row.cueId + ':' + row.clipId === soundChoice);
  const ranking = RehearsalBatchRankingSchema.safeParse({ allPrepared: true, maxNewMeasurements: 12,
    ...(observationNeighbors && { observationNeighbors: true }),
    ...(benefit.trim() && { stopAtError: Number(benefit) }), ...(measurementTime.trim() && { maxMeasurementMs: Number(measurementTime) }),
    ...(budgetEnabled && patience.trim() && { stopAfterNoImprovement: Number(patience) }),
    geometry: { shotId: shot.id, layerId, frameIndex: Number(frame), target: { x: Number(targetX), y: Number(targetY) }, scalePx: 10, weight: Number(weight) },
    ...(sound && { sound: { shotId: shot.id, cueId: sound.cueId, clipId: sound.clipId, expectedOffsetMs: Number(soundOffset), scaleMs: 10, weight: Number(soundWeight) } }),
  });
  const rankingSignature = ranking.success ? JSON.stringify(ranking.data) : undefined;
  const [offset, setOffset] = useState(0);
  const alive = useRef(true);
  const registering = useRef(false);
  const owned = useRef<{ id: string; release: (setId: string) => Promise<void> } | undefined>(undefined);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const group = owned.current;
      owned.current = undefined;
      if (group && (!confirmationScope || castingConfirmationChecks.get(confirmationScope)?.setId !== group.id))
        void group.release(group.id).catch(() => undefined);
    };
  }, []);
  const timeMs = frame.trim() ? frameTimeMs(Number(frame), fps) : -1;
  const sampling = mode === 'all' ? undefined : mode === 'uniform'
    ? { kind: mode, count: Number(count) } : mode === 'random'
      ? { kind: mode, count: Number(count), seed: Number(seed) }
      : { kind: mode, count: Number(count), seed: Number(seed), focusRow: Number(focusRow) };
  const actionEndMs = frameTimeMs(Number(actionEnd), fps);
  const grid = RehearsalBatchGridSchema.safeParse({ version: 1, labelPrefix: skinEnabled ? '批准具名造型试演' : castEnabled ? '批准选角试演' : '图片位移试演',
    axes: [
      ...(castEnabled ? [{ kind: 'casting-role', label: '演员', shotId: shot.id, layerId: roleLayer,
        values: approvedActors, choices: approvedActors.map(id => ({ id, characterId: id,
          ...(actors[id] && { action: { actionId: actors[id], startMs: timeMs, endMs: actionEndMs } }) })) }] : []),
      ...(skinEnabled ? [{ kind: 'casting-skin', label: '衣着', shotId: shot.id, layerId: skinLayer?.id,
        characterId: skinActor?.id, values: approvedSkins }] : []),
      ...(sceneEnabled ? [{ kind: 'artwork-source', label: '背景', shotId: shot.id, layerId: sceneLayer?.id, originalAssetId: sceneSourceId, sceneBackground: true, values: approvedScenes }] : []),
      ...(propEnabled ? [{ kind: 'artwork-source', label: '道具', shotId: shot.id, layerId,
        originalAssetId: propSource, values: approvedProps }] : []),
      ...((!(castEnabled || skinEnabled || sceneEnabled) || x.trim()) && layers.some(layer => layer.id === layerId) ? [{ kind: 'layer-root-key', label: '横向偏移',
        shotId: shot.id, layerId, timeMs, property: 'transform.offsetX', values: values(x) }] : []),
      ...(y.trim() && layers.some(layer => layer.id === layerId) ? [{ kind: 'layer-root-key', label: '纵向偏移',
        shotId: shot.id, layerId, timeMs, property: 'transform.offsetY', values: values(y) }] : []),
    ], sampling });
  const canStart = grid.success && Number.isSafeInteger(Number(frame)) && Number(frame) >= 0 && timeMs < shot.durationMs &&
    (!castEnabled || roleLayers.some(layer => layer.id === roleLayer) &&
      (!approvedActors.some(id => !!actors[id]) || actionEndMs > timeMs && actionEndMs <= shot.durationMs)) &&
    (!skinEnabled || !!skinLayer && !!skinActor && approvedSkins.length >= 2) &&
    (castEnabled || skinEnabled || sceneEnabled || layers.some(layer => layer.id === layerId)) &&
    exactLocks.length === lockedLayerIds.length && exactLocks.length <= 29 &&
    !grid.data.axes.some(axis => 'layerId' in axis && exactLocks.includes(axis.layerId)) &&
    (!propEnabled || !!propSource) && (!sceneEnabled || !!sceneLayer && approvedScenes.length >= 2) && (mode === 'all' || count.trim() && (mode === 'uniform' || seed.trim()) &&
      (mode !== 'focus' || focusRow.trim()));

  async function read(run: Run, setId: string, nextOffset: number) {
    const result = await run({ kind: 'batch-status', setId, offset: nextOffset, limit: PAGE });
    if (alive.current) { setPage(result as unknown as Page); setOffset(nextOffset); }
  }
  function start() {
    if (disabled || !canStart || !grid.success || page || registering.current || owned.current ||
        confirmationScope && castingConfirmationChecks.has(confirmationScope)) return;
    const planId = crypto.randomUUID();
    dispatch(async run => {
      if (registering.current || owned.current || !alive.current) return;
      registering.current = true;
      try {
        const admitted = await run({ kind: 'start-batch', planId, expectedRevision: revision, goal: (skinEnabled || sceneEnabled) ? '批准具名造型与场景陈设网格' : castEnabled ? '批准角色道具配方网格' : '普通图片位移网格', shotIds: [shot.id], grid: grid.data,
          lockedPaths: [...['audioClips', ...(!castEnabled ? ['dialogues'] : []), ...(shot.camera ? ['camera'] : [])].map(field => [{ field: 'shots' }, { id: shot.id }, { field }]),
            ...exactLocks.map(id => [{ field: 'shots' }, { id: shot.id }, { field: 'layers' }, { id }])] });
        if (admitted.status !== 'batch-registered' || admitted.setId !== planId) throw Error('批量登记回执不匹配。');
        const group = { id: planId, release };
        // The native reservation already exists even if its status page has
        // not returned. The old shot owns it, never the next mounted shot.
        if (!alive.current) { await group.release(group.id); return; }
        owned.current = group;
        // Keep the confirmed reservation visible if its first page fails.
        // It remains explicitly releasable and the page can be fetched again.
        setPage({ ...admitted, rows: [], nextOffset: null } as unknown as Page);
        setOffset(0);
        try { await read(run, planId, 0); }
        catch (error) { if (alive.current) throw error; }

      } finally { registering.current = false; }
    });
  }

  function settleCastingConfirmation(attempt: CastingConfirmation, outcome: 'confirmed' | 'rejected' | 'unknown') {
    if (!confirmationScope || castingConfirmationChecks.get(confirmationScope) !== attempt) return;
    if (outcome === 'unknown') {
      const waiting = { ...attempt, inFlight: false };
      publishCastingConfirmation(confirmationScope, waiting);
      if (alive.current) { setResumeNotice('采纳结果尚未核实，请补查原回执；不会重复写入。'); }
      return;
    }
    publishCastingConfirmation(confirmationScope);
    if (alive.current) {
      setReviewedRow(undefined);
      setResumeNotice(outcome === 'confirmed' ? '已明确采纳本次方案；不会重放。' : '本次已明确拒绝；未改正式工程，请重新预览。');
    }
    if (outcome === 'confirmed' || !alive.current) {
      if (owned.current?.id === attempt.setId) owned.current = undefined;
      if (alive.current) { setPage(undefined); setRank(undefined); setSavedReceipt(undefined); setBudgetView(undefined); setPendingJob(undefined); setBudgetEnabled(false); }
      void release(attempt.setId).catch(() => undefined);
    }
  }
  async function adoptCasting(row: Row) {
    if (!page || !session || !confirmationScope || !row.producerVersion || castingConfirmationChecks.has(confirmationScope)) return;
    const attempt: CastingConfirmation = { session, setId: page.setId, candidateId: row.id, revision: page.revision,
      producerVersion: row.producerVersion, number: row.gridRow.number, inFlight: true };
    if (!await requestConfirm({ title: '采纳本次选角方案', description: '只改当前镜头的明确候选，不修改系列默认角色。', confirmLabel: '采纳方案' }) ||
        !alive.current || castingConfirmationChecks.has(confirmationScope) || owned.current?.id !== attempt.setId) return;
    publishCastingConfirmation(confirmationScope, attempt);
    let submitted = false;
    dispatch(async () => {
      submitted = true;
      try {
        const reply = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: attempt.session,
          action: { kind: 'confirm', setId: attempt.setId, candidateId: attempt.candidateId, expectedRevision: attempt.revision } });
        if (!reply.ok) {
          settleCastingConfirmation(attempt, reply.outcomeUnknown || reply.code === 'TIMEOUT' || reply.code === 'UNAVAILABLE' ? 'unknown' : 'rejected');
        } else if (reply.data.status === 'confirmed' && reply.data.candidateId === attempt.candidateId &&
            typeof reply.data.revision === 'number' && reply.data.revision >= attempt.revision) {
          settleCastingConfirmation(attempt, 'confirmed');
        } else if (['retention-incomplete', 'conflict', 'authorization-required', 'adoption-blocked'].includes(String(reply.data.status)) &&
            (reply.data.candidateId === attempt.candidateId || reply.data.status === 'retention-incomplete' &&
             reply.data.retainedDraftId === attempt.candidateId && reply.data.revision === attempt.revision)) settleCastingConfirmation(attempt, 'rejected');
        else settleCastingConfirmation(attempt, 'unknown');
      } catch { settleCastingConfirmation(attempt, 'unknown'); }
    });
    if (!submitted) settleCastingConfirmation(attempt, 'rejected');
  }
  function recoverCastingConfirmation() {
    const attempt = confirmationScope && castingConfirmationChecks.get(confirmationScope);
    if (!attempt || attempt.inFlight) return;
    dispatch(async run => {
      const receipt = await run({ kind: 'batch-status', setId: attempt.setId, offset: attempt.number - 1, limit: 1 });
      const row = Array.isArray(receipt.rows) ? receipt.rows[0] as Row | undefined : undefined;
      if (receipt.status === 'batch-status' && receipt.setId === attempt.setId && receipt.revision === attempt.revision &&
          row?.id === attempt.candidateId && row.producerVersion === attempt.producerVersion &&
          typeof row.confirmedRevision === 'number' && row.confirmedRevision >= attempt.revision) {
        settleCastingConfirmation(attempt, 'confirmed');
      } else if (alive.current) setResumeNotice('原采纳仍不可核对；保留原候选，不重复提交。');
    });
  }

  function update(action: Action) {
    if (disabled || confirmation || !page || page.revision !== revision) return;
    dispatch(async run => { await run(action); setRankRequest(undefined); await read(run, page.setId, offset); });
  }
  if (!layers.length && !roleLayers.length && !page && !confirmation) return null;
  const frozen = disabled || Boolean(page);
  const stale = Boolean(page && page.revision !== revision);
  const currentRank = rank?.setId === page?.setId && rank?.revision === revision ? rank : undefined;
  const proposal = currentRank?.ranking.observationProposal;
  const budgetAllowed = !disabled && !stale && (!budgetEnabled || !!validBudget?.success && !pendingJob && (!budgetView || budgetView.stopReason === 'ready'));
  const checkedKeyframes = new Set(proposal?.stages?.observation?.pixelCheckedIds ?? []);
  const partialKeyframes = new Set(proposal?.stages?.observation?.pixelPartialIds ?? []);
  const missingKeyframes = new Set(proposal?.stages?.observation?.pixelMissingIds ?? []);
  const observationActions = session && proposal && rankRequest === rankingSignature ? [
    { label: '取初选关键画格', action: proposal.stages?.observation?.keyframeRequest ?? proposal.nextKeyframe?.action },
    { label: '取初选接触声连续窗口', action: proposal.continuousSound?.action },
  ].flatMap(row => {
    if (!row.action || typeof row.action !== 'object') return [];
    const parsed = DesktopRehearsalSchema.safeParse({ name: 'rehearsal', session, action: { ...row.action, jobId: session.sessionId } });
    if (!parsed.success || parsed.data.action.kind !== 'observe') return [];
    let action: ObserveRehearsalAction | undefined = parsed.data.action;
    if (budgetEnabled) {
      const remaining = missingScreeningObservation(action, budgetView ?? { jobs: [] }, fps, shot.durationMs,
        budgetView ? budgetView.stopReason === 'ready' ? budgetView.imageLimit - budgetView.reservedPictures : 0 : Number(imageLimit));
      if (row.label === '取初选关键画格') {
        checkedKeyframes.clear(); remaining.checkedIds.forEach(id => checkedKeyframes.add(id));
        partialKeyframes.clear(); remaining.partialIds.forEach(id => partialKeyframes.add(id));
        missingKeyframes.clear(); remaining.missingIds.forEach(id => missingKeyframes.add(id));
      }
      action = remaining.action;
    }
    return budgetAllowed && action ? [{ label: row.label, action: { ...action,
      ...(budgetEnabled && validBudget?.success && { screening: validBudget.data }) } }] : [];
  }) : [];
  function screen(maxNewMeasurements: number) {
    if (disabled || !page || stale || !ranking.success || !rankingSignature || budgetEnabled && (pendingJob || submittedJob.current)) return;
    dispatch(async run => {
      const id = budgetEnabled ? crypto.randomUUID() : undefined;
      if (id) { setSavedReceipt(undefined); setRankRequest(undefined); }
      const result = await run({ kind: 'batch-shortlist', setId: page.setId, limit: 5,
        ranking: { ...ranking.data, maxNewMeasurements }, ...(id && { retainScreening: { receiptId: id, expectedRevision: revision } }) });
      if (!alive.current) return;
      setResumeNotice(undefined);
      setRank(result as unknown as Ranked); setRankRequest(rankingSignature);
      if (id && result.screeningReceiptId === id && result.restartCheckpoint === 'retained') {
        setSavedReceipt({ id });
        const recalled = await run({ kind: 'batch-screening-recall', receiptId: id, expectedRevision: revision });
        if (alive.current) applyRecall(recalled, id);
      } else if (id) setResumeNotice('当前初选不能留存为可恢复计划，未取得观察授权。');
    });
  }
  function applyRecall(data: Record<string, unknown>, receiptId: string) {
    const generation = z.object({ generation: z.int().positive().optional() }).safeParse(data.receipt);
    setSavedReceipt({ id: receiptId, generation: generation.success ? generation.data.generation : undefined });
    const parsed = BudgetView.safeParse(data.observationBudget);
    if (parsed.success) {
      setBudgetView(parsed.data);
      setImageLimit(String(parsed.data.imageLimit)); setTimeLimit(String(parsed.data.timeLimitMs / 1000));
      setPendingJob(parsed.data.jobs.find(job => job.status === 'outcome-unknown')?.jobId);
    } else if (data.observationBudget === undefined) setBudgetView(undefined);
  }
  async function readSaved(run: Run) {
    const data = await run({ kind: 'batch-screening-list', shotId: shot.id, expectedRevision: revision });
    if (alive.current) setSavedPlans(SavedPlans.parse(data.rows));
  }
  function listSaved() {
    dispatch(readSaved);
  }
  function compactSaved(plan: SavedPlan, current = false) {
    const selected = current && plan.archiveRequestDigest ?
      [{ receiptId: plan.receiptId, requestDigest: plan.archiveRequestDigest }] : plan.compactable;
    if (disabled || !selected?.length || plan.status === 'newer-or-unknown') return;
    dispatch(async run => {
      try {
        for (const old of selected) {
          if (!alive.current) return;
          await run({ kind: 'batch-screening-discard', receiptId: old.receiptId, expectedRevision: revision,
            requestDigest: old.requestDigest, archiveOnly: true });
        }
      } finally { if (alive.current) await readSaved(run); }
    });
  }
  async function discardSaved(plan: SavedPlan) {
    if (disabled || !plan.discardable?.length || plan.status === 'newer-or-unknown') return;
    const selected = plan.discardable;
    if (!await requestConfirm({ title: '清理旧初选历史', danger: true, confirmLabel: '清理旧历史',
      description: `清理 ${selected.length} 条已被替代且未被观察引用的旧回执内容；当前计划、累计预算和原编号保护不变。` }) || !alive.current) return;
    dispatch(async run => {
      try {
        for (const old of selected) {
          if (!alive.current) return;
          await run({ kind: 'batch-screening-discard', receiptId: old.receiptId, expectedRevision: revision,
            requestDigest: old.requestDigest });
        }
      } finally { if (alive.current) await readSaved(run); }
    });
  }

  function restoreSaved(plan: SavedPlan) {
    if (disabled || page || registering.current || owned.current) return;
    dispatch(async run => {
      if (registering.current || owned.current || !alive.current) return;
      registering.current = true;
      try {
        const historical = await run({ kind: 'batch-screening-recall', receiptId: plan.receiptId, expectedRevision: revision });
        if (!alive.current) return;
        const saved = z.object({ ranking: RehearsalBatchRankingSchema,
          measurement: z.object({ stopReason: z.string().optional() }).optional() }).safeParse(historical.receipt);
        const authorizedSound = saved.success ? saved.data.ranking.sound : undefined;
        if (!saved.success || saved.data.ranking.geometry.shotId !== shot.id ||
            saved.data.ranking.geometry.scalePx !== 10 || saved.data.ranking.sound && saved.data.ranking.sound.scaleMs !== 10 ||
            saved.data.ranking.diversity || !saved.data.ranking.allPrepared ||
            authorizedSound && !sounds.some(sound => sound.cueId === authorizedSound.cueId && sound.clipId === authorizedSound.clipId) ||
            !layers.some(layer => layer.id === saved.data.ranking.geometry.layerId)) {
          setResumeNotice('此历史计划不适合当前图片网格；未重新绑定。');
          return;
        }
        const data = await run({ kind: 'batch-screening-recall', receiptId: plan.receiptId, expectedRevision: revision, verifyResume: true });
        if (!alive.current) {
          if (data.resumeStatus === 'verified-restored-continuation-candidate') await release(plan.setId);
          return;
        }
        const live = data.candidateAvailability === 'verified-current-grid' && data.resumeStatus === 'verified-restored-continuation-candidate';
        if (!live) {
          setResumeNotice('原计划未取得本工作台可接管的工程与素材授权；留存记录只能回看。');
          return;
        }
        const group = { id: plan.setId, release };
        owned.current = group;
        setPage({ setId: plan.setId, revision, baselineDigest: '', total: plan.ready + plan.pending,
          ready: plan.ready, pending: plan.pending, failed: 0, released: 0, rows: [], nextOffset: null });
        setBudgetEnabled(true); applyRecall(data, plan.receiptId);
        const r = saved.data.ranking;
        setObservationNeighbors(!!r.observationNeighbors);
        setLayerId(r.geometry.layerId); setFrame(String(r.geometry.frameIndex)); setTargetX(String(r.geometry.target.x));
        setTargetY(String(r.geometry.target.y)); setWeight(String(r.geometry.weight));
        setBenefit(r.stopAtError === undefined ? '' : String(r.stopAtError));
        setPatience(r.stopAfterNoImprovement === undefined ? '' : String(r.stopAfterNoImprovement));
        setMeasurementTime(r.maxMeasurementMs === undefined ? '' : String(r.maxMeasurementMs));
        setSoundChoice(r.sound ? r.sound.cueId + ':' + r.sound.clipId : '');
        if (r.sound) { setSoundOffset(String(r.sound.expectedOffsetMs)); setSoundWeight(String(r.sound.weight)); }
        const reason = saved.data.measurement?.stopReason;
        setResumeNotice(reason && reasonLabel[reason] ? reasonLabel[reason] : '已核对原计划，可重排已有结果。');
        await read(run, plan.setId, 0);
      } finally { registering.current = false; }
    });
  }
  function reconcile() {
    if (!savedReceipt || !pendingJob) return;
    const id = pendingJob;
    dispatch(async run => {
      let data: Record<string, unknown>;
      try { data = await run({ kind: 'batch-screening-observation', receiptId: savedReceipt.id, jobId: id, expectedRevision: revision }); }
      catch (error) {
        // No journal row after an explicit, settled pre-admission rejection
        // is safe to clear; unknown/transport failures stay blocked.
        if (knownRejectedJob.current !== id) throw error;
        const recalled = await run({ kind: 'batch-screening-recall', receiptId: savedReceipt.id, expectedRevision: revision });
        const actual = BudgetView.safeParse(recalled.observationBudget);
        if (actual.success && actual.data.jobs.some(job => job.jobId === id) ||
            !actual.success && recalled.observationBudget !== undefined) throw error;
        if (alive.current) {
          if (actual.success) setBudgetView(actual.data);
          setPendingJob(actual.success ? actual.data.jobs.find(job => job.status === 'outcome-unknown')?.jobId : undefined);
          submittedJob.current = undefined; knownRejectedJob.current = undefined;
        }
        return;
      }
      if (!alive.current) return;
      const parsed = BudgetView.parse(data); setBudgetView(parsed);
      setPendingJob(parsed.jobs.find(job => job.status === 'outcome-unknown')?.jobId);
      submittedJob.current = undefined; knownRejectedJob.current = undefined;
    });
  }
  const submitBudgeted = submitObservation && (async (action: ObserveRehearsalAction): Promise<DesktopAutomationResult> => {
    if (!budgetEnabled) return submitObservation(action);
    if (!budgetAllowed || submittedJob.current || !action.screening || action.screening.receiptId !== savedReceipt?.id)
      return { ok: false, code: 'REVISION_CONFLICT', message: '尚未核准本轮累计观察，或已有任务待核验。' };
    submittedJob.current = action.jobId;
    setPendingJob(action.jobId);
    // Even an uncertain submission can have consumed budget. Only the
    // original job's Main reconciliation releases this local guard.
    const response = await submitObservation(action);
    if (!response.ok && !response.outcomeUnknown && response.screeningAdmission?.jobId === action.jobId && response.screeningAdmission.status === 'not-admitted')
      knownRejectedJob.current = action.jobId;
    return response;
  });
  return <details>
    <summary>图片位移批量试演</summary>
    {!page && <><Button disabled={disabled} onClick={listSaved}>查看留存初选</Button>
      {savedPlans?.map(plan => <div key={plan.receiptId}><span>{plan.goal} · 就绪 {plan.ready} · 待准备 {plan.pending} · {plan.status === 'checkpoint' ? '可核对' : '仅历史'}</span>
        <Button disabled={disabled} onClick={() => dispatch(async run => {
          const data = await run({ kind: 'batch-screening-recall', receiptId: plan.receiptId, expectedRevision: revision });
          const parsed = BudgetView.safeParse(data.observationBudget);
          if (alive.current) { setHistoricalBudget(parsed.success ? parsed.data : undefined); setResumeNotice('历史回执不授权取图。'); }
        })}>查看历史</Button>
        <Button disabled={disabled || plan.status !== 'checkpoint'} onClick={() => restoreSaved(plan)}>核对并恢复</Button>
        {!!plan.compactable?.length && <Button disabled={disabled || plan.status === 'newer-or-unknown'}
          onClick={() => compactSaved(plan)}>收纳 {plan.compactable.length} 条旧回执</Button>}
        {plan.archiveRequestDigest && <Button disabled={disabled || plan.status === 'newer-or-unknown'}
          onClick={() => compactSaved(plan, true)}>收纳此计划回执</Button>}
        {!!plan.discardable?.length && <Button disabled={disabled || plan.status === 'newer-or-unknown'}
          onClick={() => { void discardSaved(plan); }}>清理 {plan.discardable.length} 条旧历史</Button>}</div>)}
      {historicalBudget && <p role="status">历史预约 {historicalBudget.reservedPictures}/{historicalBudget.imageLimit} 张，核验 {historicalBudget.acquiredPictures} 张，耗时 {Math.round(historicalBudget.elapsedMs)} 毫秒。{reasonLabel[historicalBudget.stopReason] ?? historicalBudget.stopReason}。未核验当前文件是否仍可播放。</p>}</>}
    {resumeNotice && <p role="status">{resumeNotice}</p>}
    {confirmation && <><p>原选角采纳待核对，不重复写入。</p><Button disabled={disabled || confirmation.inFlight} onClick={recoverCastingConfirmation}>补查原选角采纳回执</Button></>}
    <p>按当前镜头原生帧排列明确参数；仅生成私有候选，不改正式工程、对白或声音。</p>
    <fieldset disabled={frozen}>
      {roleLayers.length > 0 && <details><summary>批准演员与动作配方</summary>
        <label><input type="checkbox" checked={castEnabled} onChange={event => setCastEnabled(event.currentTarget.checked)} />加入选角轴</label>
        {castEnabled && <><label>角色图层<select value={roleLayer} onChange={event => setRoleLayer(event.target.value)}>
          {roleLayers.map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
        </select></label>
        {characters.filter(actor => actor.appearanceStatus !== 'placeholder').map(actor => <div key={actor.id}>
          <label><input type="checkbox" checked={actor.id in actors} onChange={event => { const checked = event.currentTarget.checked; setActors(current => {
            const next = { ...current }; if (checked) next[actor.id] = ''; else delete next[actor.id]; return next;
          }); }} />{actor.name}</label>
          {actor.id in actors && <label>明确动作<select aria-label={actor.name + '动作'} value={actors[actor.id]} onChange={event => { const value = event.target.value; setActors(current => ({ ...current, [actor.id]: value })); }}><option value="">仅换角，不猜动作</option>{actor.actions?.map(action => <option key={action.id} value={action.id}>{action.name}</option>)}</select></label>}
        </div>)}
        {approvedActors.some(id => !!actors[id]) && <label>动作结束原生帧<input type="number" min={1} value={actionEnd} onChange={event => setActionEnd(event.target.value)} /></label>}
        </>}
      </details>}
      {(skinLayers.length > 0 || skinEnabled) && <details><summary>批准具名衣着</summary>
        <label><input type="checkbox" checked={skinEnabled} onChange={event => setSkinEnabled(event.currentTarget.checked)} />加入衣着轴</label>
        {skinEnabled && <>
          <label>换装成员<select aria-label="换装成员" value={skinLayer?.id ?? ''} onChange={event => { setSkinLayerId(event.target.value); setSkinSelection(undefined); }}>
            <option value="">选择可换装成员</option>{skinLayers.map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
          </select></label>
          {skinActor && skinActor.mode !== 'composite' && skinActor.skins?.map(skin => <label key={skin.id}>
            <input type="checkbox" checked={approvedSkins.includes(skin.id)} onChange={event => { const checked = event.currentTarget.checked;
              setSkinSelection({ key: skinKey, ids: checked ? [...skins, skin.id] : skins.filter(id => id !== skin.id) }); }} />{skin.name}</label>)}
          <small>只换当前实例的已登记具名皮肤；已有局部覆盖仍然保留，不替换角色或共享原件。已有换肤时间事件的成员不参与整段换装。</small>
        </>}
      </details>}
      {(skinEnabled || sceneEnabled || lockedLayerIds.length > 0) && <details><summary>锁住本轮不改的已选成员和陈设</summary>
        {shot.layers.map(layer => <label key={layer.id}><input type="checkbox" checked={lockedLayerIds.includes(layer.id)}
          disabled={!lockedLayerIds.includes(layer.id) && lockedLayerIds.length >= 29}
          onChange={event => { const checked = event.currentTarget.checked; setLockedLayerIds(current => checked ? [...current, layer.id] : current.filter(id => id !== layer.id)); }}
          />{layer.name}</label>)}
      </details>}
      {(!!shot.backgroundLayerId || sceneEnabled) && <details><summary>批准场景背景</summary>
        <label><input type="checkbox" checked={sceneEnabled} onChange={event => setSceneEnabled(event.currentTarget.checked)} />加入背景轴</label>
        {sceneEnabled && <>
          {!sceneLayer && <small>背景未登记为普通图片或已锁定；请先由导演明确解锁符合条件的背景。</small>}
          {sceneOptions.map(asset => <label key={asset.id}><input type="checkbox" checked={approvedScenes.includes(asset.id)}
            onChange={event => { const checked = event.currentTarget.checked; setSceneAssets(current => checked ?
              [...current, asset.id] : current.filter(id => id !== asset.id)); }} />{asset.name}</label>)}
          <small>只比较当前镜头已登记同尺寸背景画稿及明确选择的演员造型；原定位、机位及其他图层不改。画风、阵营适配由导演看片核对。</small>
        </>}
      </details>}
      {layers.length > 0 && <details><summary>批准道具画稿</summary>
        <label><input type="checkbox" checked={propEnabled} onChange={event => setPropEnabled(event.currentTarget.checked)} />加入道具轴</label>
        {propEnabled && assets.filter(asset => asset.kind === 'image' && !!asset.sha256 && asset.id !== propSource).map(asset =>
          <label key={asset.id}><input type="checkbox" checked={props.includes(asset.id)} onChange={event => { const checked = event.currentTarget.checked; setProps(current =>
            checked ? [...current, asset.id] : current.filter(id => id !== asset.id)); }} />{asset.name}</label>)}
      </details>}
      <label>图片<select value={layerId} onChange={event => setLayerId(event.target.value)}>
        {layers.map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
      </select></label>
      <label>原生帧<input type="number" min={0} value={frame} onChange={event => setFrame(event.target.value)} /></label>
      <label>横向偏移值（逗号分隔）<input value={x} onChange={event => setX(event.target.value)} /></label>
      <label>纵向偏移值（留空为单轴）<input value={y} onChange={event => setY(event.target.value)} /></label>
      <label>取样方式<select value={mode} onChange={event => setMode(event.target.value as typeof mode)}>
        <option value="all">完整网格</option><option value="uniform">均匀取样</option>
        <option value="random">固定种子随机</option><option value="focus">重点加密</option>
      </select></label>
      {mode !== 'all' && <label>取样数量<input type="number" min={1} max={100} value={count} onChange={event => setCount(event.target.value)} /></label>}
      {(mode === 'random' || mode === 'focus') && <label>种子<input type="number" min={0} max={0xffffffff} value={seed} onChange={event => setSeed(event.target.value)} /></label>}
      {mode === 'focus' && <label>原网格重点编号<input type="number" min={1} max={100} value={focusRow} onChange={event => setFocusRow(event.target.value)} /></label>}
      {!canStart && <p>请提供镜头内准确帧、每轴不同的有限数值，合计不超过 100 个组合。</p>}
      <Button disabled={frozen || !canStart || !!confirmation} onClick={start}>登记批量计划</Button>
    </fieldset>
    {page && <section aria-label="批量计划结果">
      <p>{page.mediaEvidence === 'actual-file-digests' ? '已记录登记时实际素材字节摘要，重建前重新核验；仍须通过正式预览核对画音。' : '实际素材版本未完整核对，原编号仅为计划记录，不能认作可精确重建。'}<br />请求 {page.total}；就绪 {page.ready}；等待 {page.pending}；失败 {page.failed}；已释放 {page.released}。</p>
      {stale && <p>工程修订已变化；以下仅为原计划记录。结束整组后可重新登记。</p>}
      <details><summary>计划与基线编号</summary><p>{page.setId} · {page.baselineDigest}</p></details>
      <Button disabled={disabled || stale || !page.rows.some(row => row.status === 'pending')} onClick={() => update({
        kind: 'batch-advance', setId: page.setId, expectedRevision: revision,
        candidateIds: page.rows.filter(row => row.status === 'pending').slice(0, 8).map(row => row.id),
      })}>推进本页最多八项</Button>
      <details><summary>初选与正式观察</summary>
        <label>目标舞台 X<input type="number" value={targetX} onChange={event => setTargetX(event.target.value)} /></label>
        <label>目标舞台 Y<input type="number" value={targetY} onChange={event => setTargetY(event.target.value)} /></label>
        <label>几何权重<input type="number" min="0.01" max="100" value={weight} onChange={event => setWeight(event.target.value)} /></label>
        {!!sounds.length && <><label>接触声音<select value={soundChoice} onChange={event => setSoundChoice(event.target.value)}>
          <option value="">不查接触声</option>{sounds.map(row => <option key={row.cueId + ':' + row.clipId} value={row.cueId + ':' + row.clipId}>{row.label}</option>)}
        </select></label>{sound && <><label>预期相对毫秒<input type="number" value={soundOffset} onChange={event => setSoundOffset(event.target.value)} /></label>
          <label>声时钟权重<input type="number" min="0.01" max="100" value={soundWeight} onChange={event => setSoundWeight(event.target.value)} /></label></>}</>}
        <label><input type="checkbox" checked={budgetEnabled} disabled={disabled || !!savedReceipt || !!pendingJob || !!budgetView}
          onChange={event => setBudgetEnabled(event.currentTarget.checked)} />留存初选并启用累计观察预算</label>
        {budgetEnabled && <>
          <label>累计画格上限<input type="number" min={1} max={120} value={imageLimit} disabled={!!budgetView || !!pendingJob}
            onChange={event => setImageLimit(event.target.value)} /></label>
          <label>累计观察秒数<input type="number" min={0.001} max={600} value={timeLimit} disabled={!!budgetView || !!pendingJob}
            onChange={event => setTimeLimit(event.target.value)} /></label>
          <label>本轮测量毫秒上限（可选）<input type="number" min={0} max={10000} value={measurementTime} onChange={event => setMeasurementTime(event.target.value)} /></label>
          <label>足够收益：误差不高于（可选）<input type="number" min={0} max={100000} value={benefit} onChange={event => setBenefit(event.target.value)} /></label>
          <label>连续几版无改善时暂停（可选）<input type="number" min={1} max={MAX_GRID_CANDIDATES - 1} value={patience} onChange={event => setPatience(event.target.value)} /></label>
          {savedReceipt && <p>原初选已留存{savedReceipt.generation !== undefined && ' · 第 ' + savedReceipt.generation + ' 轮'}；每次观察仍须明确点击。</p>}
          {budgetView && <p role="status">预约 {budgetView.reservedPictures}/{budgetView.imageLimit} 张，核验 {budgetView.acquiredPictures} 张；已核任务 {Math.round(budgetView.elapsedMs)} 毫秒 / {budgetView.timeLimitMs} 毫秒。{reasonLabel[budgetView.stopReason] ?? budgetView.stopReason}。历史字节摘要不表示当前还能播放或实际听过。</p>}
          {pendingJob && <><p role="status">原观察任务待核验；不会自动再取图。</p><Button disabled={disabled || stale} onClick={reconcile}>核对原观察任务</Button></>}
        </>}
        <label><input type="checkbox" checked={observationNeighbors} disabled={disabled || !!pendingJob}
          onChange={event => setObservationNeighbors(event.currentTarget.checked)} />同时检查前后相邻画格</label>
        <Button disabled={disabled || stale || !!pendingJob || !ranking.success || !targetX.trim() || !targetY.trim() || !page.ready}
          onClick={() => screen(12)}>按本轮预算初选</Button>
        <Button disabled={disabled || stale || !!pendingJob || !ranking.success || !currentRank && !savedReceipt} onClick={() => screen(0)}>仅重排已有实测</Button>
        {currentRank && <>
          {rankRequest !== rankingSignature && <p>参数已变化；以下为上轮结果，重新初选后才提供新观察建议。</p>}
          <p>新增测量 {currentRank.ranking.measurement.newMeasurements}；复用测量 {currentRank.ranking.measurement.reusedMeasurements}。未查声画不计通过。{currentRank.ranking.measurement.stopReason && reasonLabel[currentRank.ranking.measurement.stopReason]}
            {currentRank.ranking.diversity?.missingDirections !== undefined ? '实际缺少方向 ' + currentRank.ranking.diversity.missingDirections : '本位移网格未声明表演方向，不证明五种不同方向。'}</p>
          <ul>{currentRank.ranking.screening.map(row => <li key={row.id}>{row.label} · {row.decision}</li>)}</ul>
          {budgetEnabled && rankRequest === rankingSignature && checkedKeyframes.size > 0 && <p>本轮 {checkedKeyframes.size} 个方案的关键画格已核验，不重复取得。</p>}
          {budgetEnabled && rankRequest === rankingSignature && (partialKeyframes.size > 0 || missingKeyframes.size > 0) &&
            <p>部分已有画格 {partialKeyframes.size} 个方案；尚缺证据 {missingKeyframes.size} 个方案。</p>}
          {proposal?.continuousSound && !proposal.continuousSound.action && <p>{proposal.continuousSound.status === 'retained-bytes-not-listened' ? '本轮带声窗口已有核验字节，未人工试听。' : '带声窗口未获建议：' + proposal.continuousSound.status}</p>}
          {session && submitObservation && <RehearsalObservationControls
            setId={page.setId} shotId={shot.id} revision={revision} session={session}
            candidates={currentRank.recommendations} currentFrame={Number(frame)} frameCount={exportFrameIndexAtOrAfter(shot.durationMs, fps)}
            output={{ width: 960, height: 540 }} shortlistActions={observationActions} screeningOnly={budgetEnabled} submit={submitBudgeted ?? submitObservation} />}
        </>}
      </details>
      {page.rows.map(row => <div key={row.gridRow.number}>
        <p>方案 {row.gridRow.number}{row.gridRow.sourceNumber !== undefined && '（原网格 ' + row.gridRow.sourceNumber + '）'} ·
          {' ' + row.gridRow.parameters.map(item => item.label + ' ' + (characters.find(actor => actor.id === item.value)?.name ?? assets.find(asset => asset.id === item.value)?.name ?? item.value)).join(' / ')} · {statusLabel[row.status]}{row.error && '：' + row.error}</p>
        {row.status === 'ready' && <>
          <Button disabled={disabled || stale} onClick={() => dispatch(async run => {
            const result = await run({ kind: 'preview', setId: page.setId, candidateId: row.id, shotId: shot.id });
            if (result.status === 'previewed') setReviewedRow(row.id);
          })}>预览方案 {row.gridRow.number}</Button>
          {row.producerVersion && reviewedRow === row.id && <Button disabled={disabled || stale || !!confirmation}
            onClick={() => void adoptCasting(row)}>采纳方案 {row.gridRow.number}</Button>}
          <Button disabled={disabled || stale} onClick={() => update({ kind: 'release', setId: page.setId, candidateId: row.id })}>释放方案 {row.gridRow.number} 预览</Button>
        </>}
        {row.status === 'failed' && <Button disabled={disabled || stale} onClick={() => update({ kind: 'batch-advance',
          setId: page.setId, expectedRevision: revision, candidateIds: [row.id], retryFailed: true })}>重试方案 {row.gridRow.number}</Button>}
        {row.status === 'released' && <Button disabled={disabled || stale} onClick={() => update({ kind: 'batch-rebuild',
          setId: page.setId, expectedRevision: revision, expectedBaseline: page.baselineDigest, number: row.gridRow.number })}>重建方案 {row.gridRow.number}</Button>}
      </div>)}
      <Button disabled={disabled} onClick={() => dispatch(run => read(run, page.setId, offset))}>刷新本页</Button>
      <Button disabled={disabled || offset === 0} onClick={() => dispatch(run => read(run, page.setId, Math.max(0, offset - PAGE)))}>上一页</Button>
      <Button disabled={disabled || page.nextOffset === null} onClick={() => dispatch(run => read(run, page.setId, page.nextOffset!))}>下一页</Button>
      <Button disabled={disabled || !!confirmation} onClick={() => dispatch(async () => {
        const group = owned.current;
        if (group?.id !== page.setId) return;
        owned.current = undefined;
        try { await group.release(group.id); }
        catch (failure) { if (alive.current) owned.current = group; throw failure; }
        if (alive.current) { setPage(undefined); setRank(undefined); setResumeNotice(undefined); setSavedReceipt(undefined); setBudgetView(undefined); setPendingJob(undefined); setBudgetEnabled(false); submittedJob.current = undefined; knownRejectedJob.current = undefined; }
      })}>结束整组（不再可重建）</Button>
    </section>}
    {confirmDialog}
  </details>;
}
