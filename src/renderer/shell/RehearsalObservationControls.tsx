import { OcclusionPictureReferenceSchema, type OcclusionPictureReference } from '../../domain/models/reviewMark';
import { isReviewMarkOnlyChange, recordRetainedOcclusionPicture } from '../../domain/services/ReviewMarkService';
import { ExportRasterWorkSchema } from '../../shared/export-production-check';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { editFollowMethodLibrary, followMethodProcedure, readFollowMethodLibrary } from '../../domain/services/FollowMethodLibrary';
import type { FollowMethodAction } from '../../domain/models/rehearsalFollowMethod';
import { EditorialRangeSupportSchema, formatEditorialFrameSpan, type editorialReviewTargets, type editorialContinuityChoices, type editorialContinuityDetailChoices } from '../../shared/rehearsal-editorial-observation';
import { DEFAULT_OBSERVATION_OUTPUT_SIZE, MAX_PROJECT_REHEARSAL_FRAMES, ObservationReachProbeSchema, ObservationSamplesSchema, observationRegionFits } from '../../shared/desktop-frame-observation';
import { performancePictureFrames, AuthoredReviewIssueLabels, AuthoredReviewIssueSchema, EditorialReviewClueSchema, EditorialReviewEvidenceSchema, ReviewPixelRegionSchema, RehearsalAuditGroupSchema, RehearsalAuditReportSchema, RehearsalOcclusionRuleSchema, RehearsalGripRuleSchema, type AuthoredReviewSource, type RehearsalAuditFinding, type RehearsalAuditLocator, type RehearsalAuditReport } from '../../shared/rehearsal-observation-audit';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { z } from 'zod';
import type { DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { RehearsalFollowMethodSchema, type ObserveRehearsalAction, type RehearsalObservationControl } from '../../shared/desktop-automation-rehearsal-api';
import { FootContactPhaseSchema } from '../../domain/models/effectCue';
import { footContactPhaseLabel } from '../../domain/services/EffectCueService';
import { Button } from '../ui';
import './rehearsalObservationControls.css';

const ObservedContact = z.object({
  markerId: z.uuid(), shotId: z.uuid(), layerId: z.uuid(), timeMs: z.int().nonnegative(),
  side: z.enum(['left', 'right']), occurrence: z.int().positive(), phase: FootContactPhaseSchema, origin: z.string(),
  source: z.object({ version: z.string(), frame: z.int().nonnegative(), fps: z.number().positive() }),
  placements: z.array(z.object({ eventId: z.uuid(), actionId: z.uuid(), sourceFrameIndex: z.int(), sourceFrameTimeMs: z.int(),
    loopIndex: z.int(), instanceEditable: z.boolean(), atLandingEndpoint: z.literal(true).optional(), keyedPartIds: z.array(z.uuid()), keyedBoneIds: z.array(z.uuid()) })),
  audio: z.array(z.object({ id: z.uuid(), timeMs: z.int().nonnegative() })), camera: z.array(z.int().nonnegative()),
});
export type ObservedContactTarget = z.infer<typeof ObservedContact>;
export type ContactJump = { kind: 'contact' } | { kind: 'action'; eventId: string } |
  { kind: 'audio'; id: string } | { kind: 'camera'; timeMs: number };
const ReachRun = z.object({ startFrame: z.int(), endFrame: z.int() });
const ReachReadout = z.object({
  basis: z.literal('authored-torso-box'), visibility: z.literal('unknown-not-measured'), probe: ObservationReachProbeSchema,
  coverageWindow: z.object({ startFrame: z.int(), endFrame: z.int(), expectedFrames: z.int(), measuredFrames: z.int(),
    missingFrames: z.array(ReachRun) }).nullable().optional(),
  outsideIntervals: z.array(ReachRun.extend({ startMs: z.int(), endMs: z.int(), durationMs: z.number() })).optional(),
  peakOutsideSample: z.object({ frameIndex: z.int().nullable(), shotTimeMs: z.int(), protrusionPx: z.number().nullable() }).nullable(),
});
const ObservationReceipt = z.object({
  jobId: z.uuid().optional(),
  revision: z.int().nonnegative(),
  status: z.enum(['running', 'completed', 'partial', 'failed', 'cancelled']),
  screeningSettlement: z.enum(['settling', 'durable', 'outcome-unknown']).optional(),
  playbackAvailable: z.boolean(),
  prefixPlaybackFrames: z.array(z.int().nonnegative()).optional(),
  prefixAudioUnavailable: z.literal(true).optional(),
  progress: z.object({ basis: z.literal('main-admission-to-verified-artifacts'), observationId: z.uuid().optional(),
    clientPresentation: z.literal('not-observed-by-main'),
    firstReadableFrameMs: z.number().nonnegative().optional(), targetReadableMs: z.number().nonnegative().optional(),
    prioritiesReadableMs: z.number().nonnegative().optional(), openingPicturesReadableMs: z.number().nonnegative().optional(),
    openingSoundReadyMs: z.number().nonnegative().optional(), firstPlayableMs: z.number().nonnegative().optional(),
    firstAudiblePlayableMs: z.number().nonnegative().optional(), fullReadyMs: z.number().nonnegative().optional(),
    settledMs: z.number().nonnegative().optional(),
    queuedMs: z.number().nonnegative().optional(), projectionMs: z.number().nonnegative().optional(),
    visualProofMs: z.number().nonnegative().optional(), pictureFreezeMs: z.number().nonnegative().optional(),
    pictureCaptureMs: z.number().nonnegative().optional(), pictureVerifyMs: z.number().nonnegative().optional(),
    publicationMs: z.number().nonnegative().optional(),
    sourceSelectionMs: z.number().nonnegative().optional(),
    pictureStages: z.array(z.object({ candidateId: z.uuid(), stage: z.enum(['target', 'priority', 'prefix', 'intermediate', 'remainder']),
      requestedFrames: z.int().nonnegative(), keyFramesChecked: z.int().nonnegative(), proofMs: z.number().nonnegative().optional(),
      freezeMs: z.number().nonnegative().optional(), captureMs: z.number().nonnegative().optional(),
      verifyMs: z.number().nonnegative().optional(), frozenBuilds: z.int().nonnegative().optional(),
      frozenReuses: z.int().nonnegative().optional() })).optional(),
    soundtrackStages: z.array(z.object({ candidateId: z.uuid(), stage: z.enum(['opening', 'full']),
      outcome: z.enum(['mixed', 'reused', 'unavailable']), sourceVerifyMs: z.number().nonnegative().optional(),
      preparationMs: z.number().nonnegative().optional(), sourcePreparationMs: z.number().nonnegative().optional(),
      mixMs: z.number().nonnegative().optional(), pcmVerifyMs: z.number().nonnegative().optional(),
      filePublishMs: z.number().nonnegative().optional() })).optional(),
    lanes: z.array(z.object({ candidateId: z.uuid(), targetPngReadableMs: z.number().nonnegative().optional(),
      openingSoundReadyMs: z.number().nonnegative().optional(), openingSound: z.enum(['verified-waveform', 'explicit-silent', 'unavailable']).optional() })).optional(),
  }).optional(),
  beatPreview: z.object({ status: z.enum(['pending', 'available', 'unavailable', 'full-context']),
    reason: z.enum(['anchor-unverified', 'outside-context', 'short-window-budget', 'frames-missing', 'sound-unavailable', 'publication-failed', 'retained-evidence-lost', 'stale-observation', 'cancelled', 'not-planned']).optional(),
    startFrame: z.int().nonnegative().optional(), endFrame: z.int().nonnegative().optional(),
    lanes: z.array(z.object({ candidateId: z.uuid(), driverMs: z.number(), onsetMs: z.number(), tailEndMs: z.number(), sound: z.enum(['scheduled', 'silent']) })).optional(),
  }).optional(),
  queued: z.boolean().optional(),
  reusableFollowMethod: RehearsalFollowMethodSchema.optional(),
  methodTrial: z.literal('preview-only').optional(),
  priorityFrames: z.array(z.int().nonnegative()).optional(),
  priorityFramesReady: z.boolean().optional(),
  flatMotionReuse: z.object({ status: z.enum(['checking', 'verified', 'fresh', 'invalidated']),
    reason: z.enum(['no-equivalent-frames', 'original-media-not-verified', 'renderer-epoch-not-verified']).optional() }).optional(),
  sheetError: z.string().optional(),
  editorialReview: EditorialReviewClueSchema.optional(),
  editorialSupport: EditorialRangeSupportSchema.optional(),
  reviewGroups: z.array(RehearsalAuditGroupSchema).optional(),
  candidates: z.array(z.object({ id: z.uuid(), label: z.string(), completedFrames: z.int(), totalFrames: z.int(),
    retainedFrameCount: z.int().nonnegative().optional(),
    rasterWork: ExportRasterWorkSchema.extend({ acceptedCaptures: z.int().nonnegative() }).optional(),
    verifiedMotionFrames: z.int().positive().optional(), reusedFrames: z.int().nonnegative().optional(),
    error: z.string().optional(), audioError: z.string().optional(), alignment: z.object({ contacts: z.array(ObservedContact),
      unmatchedCandidate: z.array(ObservedContact), unmatchedReference: z.array(ObservedContact) }).optional(),
    followFallbackFrames: z.array(z.int().nonnegative()).optional(),
    version: z.int().positive().optional(), geometry: z.object({ reach: ReachReadout.optional() }).optional(), editorialEvidence: EditorialReviewEvidenceSchema.optional(), audit: RehearsalAuditReportSchema.optional(),
    missing: z.array(z.object({ startFrame: z.int(), endFrame: z.int() })) })),
});
type Receipt = z.infer<typeof ObservationReceipt>;
const verifiedMotionCandidate = (receipt: Receipt, candidateId: string) =>
  receipt.status === 'completed' && receipt.candidates.some(row => row.id === candidateId && row.verifiedMotionFrames && !row.missing.length);
type ObservationEntry = { action: ObserveRehearsalAction; receipt: Receipt; submittedAt?: number; receiptOrder?: number; statusError?: string; controlError?: string; expired?: true; originSupport?: Receipt['editorialSupport'] };
// Order responses by when status was requested, not when a prior file read began.
function applyReceipt(entry: ObservationEntry, next: Receipt, order: number): ObservationEntry {
  if (order <= (entry.receiptOrder ?? 0) || next.revision !== entry.receipt.revision ||
      (next.jobId !== undefined && next.jobId !== entry.action.jobId) ||
      (entry.action.continuous?.previewInitialPlayback === 'target' && next.status !== 'cancelled' &&
        JSON.stringify(next.priorityFrames) !== JSON.stringify(entry.action.continuous.priorityFrames)) ||
      (entry.receipt.status !== 'running' && next.status === 'running')) return entry;
  return { ...entry, receipt: next, receiptOrder: order, statusError: undefined };
}

/** Same Main observation timings are useful on demand; never infer actual
 * presentation or hearing from an artifact's readiness. */
function ObservationStageTimings({ receipt }: { receipt: Receipt }) {
  const timings = receipt.progress!;
  const ms = (value: number | undefined) => value === undefined ? '—' : Math.round(value) + ' ms';
  return <details data-observation-job={timings.observationId ?? receipt.jobId}>
    <summary>观察阶段统计</summary>
    <p>自 Main 受理：目标 PNG 齐 {ms(timings.targetReadableMs)} · 节拍画格齐 {ms(timings.openingPicturesReadableMs)} · 各版节拍同期声准备 {ms(timings.openingSoundReadyMs)} · 可播文件 {ms(timings.firstPlayableMs)} · 完整就绪 {ms(timings.fullReadyMs)}</p>
    {timings.lanes?.map(lane => <p key={lane.candidateId}>{receipt.candidates.find(row => row.id === lane.candidateId)?.label ?? '候选'} · 目标 PNG {ms(lane.targetPngReadableMs)} · {lane.openingSound === 'explicit-silent' ? '明确静音' : lane.openingSound === 'verified-waveform' ? '同期声文件已核验' : lane.openingSound === 'unavailable' ? '同期声不可用' : '同期声待核对'} {ms(lane.openingSoundReadyMs)}</p>)}
    {timings.queuedMs !== undefined && <p>Main 累计分阶段（不相加）：排队 {ms(timings.queuedMs)} · 投影 {ms(timings.projectionMs)} · 画面复用证明 {ms(timings.visualProofMs)} · 冻结 {ms(timings.pictureFreezeMs)} · 捕获/写盘 {ms(timings.pictureCaptureMs)} · 画格核验 {ms(timings.pictureVerifyMs)} · 发布 {ms(timings.publicationMs)}</p>}
    {timings.sourceSelectionMs !== undefined && <p>受理前候选匹配：{ms(timings.sourceSelectionMs)}</p>}
    {timings.pictureStages?.map((stage, index) => <p key={stage.candidateId + ':' + stage.stage + ':' + index}>
      {receipt.candidates.find(row => row.id === stage.candidateId)?.label ?? '候选'} · {stage.stage === 'target' ? '目标画格' : stage.stage === 'prefix' ? '邻帧与短窗' : stage.stage === 'remainder' ? '后台余段' : '邻帧'} · 请求 {stage.requestedFrames} 格、检查 {stage.keyFramesChecked} 格画面键
      {(stage.frozenBuilds !== undefined || stage.frozenReuses !== undefined) &&
        ' · 冻结输入新建 ' + (stage.frozenBuilds ?? 0) + ' 次、复用 ' + (stage.frozenReuses ?? 0) + ' 次'}
      {' · '}{[['复用证明', stage.proofMs], ['冻结', stage.freezeMs], ['捕获/写盘', stage.captureMs], ['画格核验', stage.verifyMs]]
        .filter(([, value]) => value !== undefined).map(([label, value]) => label + ' ' + ms(value as number)).join(' · ')}
    </p>)}
    {timings.soundtrackStages?.map((stage, index) => <p key={stage.candidateId + ':' + stage.stage + ':' + index}>
      {receipt.candidates.find(row => row.id === stage.candidateId)?.label ?? '候选'} · {stage.stage === 'opening' ? '短片' : '整段'} · {stage.outcome === 'mixed' ? '重新混音' : stage.outcome === 'reused' ? '复用同期声' : '同期声不可用'}
      {' · '}{[['源字节核验', stage.sourceVerifyMs], ['冻结准备', stage.preparationMs], ['源准备', stage.sourcePreparationMs],
        ['混音', stage.mixMs], ['PCM 核验', stage.pcmVerifyMs], ['文件发布', stage.filePublishMs]]
        .filter(([, value]) => value !== undefined).map(([label, value]) => label + ' ' + ms(value as number)).join(' · ')}
    </p>)}
    <p>客户端画布、媒体时钟与掉帧见同一观察的回放统计；不等于实际显示或导演听感。</p>
  </details>;
}

const PriorityPreview = z.object({
  jobId: z.uuid(), frameIndex: z.int().nonnegative(), rows: z.array(z.object({
    id: z.uuid(), version: z.int().positive(), width: z.int().positive(), height: z.int().positive(), label: z.string(), pngBase64: z.string(),
  })).min(1).max(5),
  missingRows: z.array(z.object({ id: z.uuid(), version: z.int().positive(), label: z.string(),
    reason: z.enum(['missing', 'unavailable']) })).max(5).optional(),
});

type PictureMarkerSource = { jobId: string; frameIndex: number; id: string; version: number; label: string };

function PriorityPresentation({ value, laneOrder, eyeMarker, submittedAt }: {
  value: z.infer<typeof PriorityPreview>; laneOrder: readonly string[]; submittedAt?: number;
  eyeMarker?: { width: number; height: number; mark: (region: string, kind: 'eye' | 'hand' | 'mouth', source: PictureMarkerSource) => void };
}) {
  const [marker, setMarker] = useState<{ id: string; kind: 'eye' | 'hand' | 'mouth'; first?: { x: number; y: number } }>();

  const surface = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const [decoded, setDecoded] = useState<ReadonlySet<string>>(new Set());
  const decodeEpochs = useRef(new Map<string, number>());
  const decodeSerial = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; decodeEpochs.current.clear(); }; }, []);
  const mountedAt = useRef(performance.now());
  const submissionToMountMs = submittedAt === undefined ? undefined : Math.max(0, mountedAt.current - submittedAt);
  const [decodedAtMs, setDecodedAtMs] = useState<number>();
  const [viewportAtMs, setViewportAtMs] = useState<number>();
  const [presented, setPresented] = useState(false);
  useEffect(() => {
    if (!value.missingRows?.length && decoded.size === value.rows.length)
      setDecodedAtMs(prior => prior ?? Math.round(performance.now() - mountedAt.current));
  }, [decoded, value.rows.length, value.missingRows]);
  useEffect(() => {
    if (value.missingRows?.length || loaded.size !== value.rows.length) return;
    let first = 0, second = 0;
    const visible = () => document.visibilityState === 'visible' && !!surface.current &&
      Array.from(surface.current.querySelectorAll('img')).every(img => {
        const box = img.getBoundingClientRect();
        return img.isConnected && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0 &&
          box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 &&
          box.left < window.innerWidth && box.top < window.innerHeight &&
          getComputedStyle(img).visibility === 'visible' &&
          (typeof img.checkVisibility !== 'function' || img.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
      });
    const check = () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
      setPresented(false);
      if (!visible()) return;
      first = window.requestAnimationFrame(() => {
        if (visible()) second = window.requestAnimationFrame(() => {
          if (visible()) {
            setPresented(true);
            setViewportAtMs(prior => prior ?? Math.round(performance.now() - mountedAt.current));
          }
        });
      });
    };
    check();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('scroll', check, true);
    window.addEventListener('resize', check);
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('scroll', check, true);
      window.removeEventListener('resize', check);
    };
  }, [loaded, value.rows.length, value.missingRows]);
  return <section aria-label="优先画格呈现状态" data-observation-job={value.jobId} data-observation-frame={value.frameIndex}
    data-observation-viewport-opportunity={presented ? "observed" : "unknown"}
    data-observation-timing-basis="priority-component-mount"
    data-observation-decode-ms={!value.missingRows?.length && decoded.size === value.rows.length ? decodedAtMs : undefined}
    data-observation-viewport-opportunity-ms={presented ? viewportAtMs : undefined}
    data-observation-submit-to-decode-ms={submissionToMountMs !== undefined && decodedAtMs !== undefined &&
      !value.missingRows?.length && decoded.size === value.rows.length ? Math.round(submissionToMountMs + decodedAtMs) : undefined}
    data-observation-submit-to-viewport-opportunity-ms={submissionToMountMs !== undefined && presented && viewportAtMs !== undefined
      ? Math.round(submissionToMountMs + viewportAtMs) : undefined}>
    <span role="status">{presented ? '全部优先画格已加载，视口相交并经过绘制机会（裁剪、遮挡和实际显示未核验）'
      : 'Main 画格已可读；客户端呈现未证实'} · 客户端明确解码 {decoded.size}/{value.rows.length} 张；不等于实际显示。</span>
    {submissionToMountMs !== undefined && <details><summary>客户端画格耗时</summary><p>自提交（含等待和打开优先画格）：明确解码齐 {decodedAtMs !== undefined && !value.missingRows?.length && decoded.size === value.rows.length ? Math.round(submissionToMountMs + decodedAtMs) + ' ms' : '—'} · 视口绘制机会 {presented && viewportAtMs !== undefined ? Math.round(submissionToMountMs + viewportAtMs) + ' ms' : '—'}；物理显示未知。</p></details>}
    <div ref={surface} className="rehearsal-priority-previews" aria-label={'F' + value.frameIndex + ' 版本对照'}>
      {laneOrder.map(id => {
        const row = value.rows.find(item => item.id === id);
        const missing = value.missingRows?.find(item => item.id === id);
        if (!row) return missing ? <figure key={id} data-observation-lane={missing.id} data-observation-version={missing.version} data-observation-availability={missing.reason}><p role="status">{missing.reason === 'unavailable' ? '画格不可传输' : '缺失画格'} · F{value.frameIndex}</p><figcaption>{missing.label}</figcaption></figure> : null;
        return <figure key={row.id} data-observation-lane={row.id} data-observation-version={row.version}
          data-observation-availability="readable" data-observation-decode={decoded.has(row.id) ? "decoded" : "unknown"}>
          <img src={'data:image/png;base64,' + row.pngBase64} alt={row.label + ' · F' + value.frameIndex}
          onClick={event => {
            if (marker?.id !== row.id || !eyeMarker || !loaded.has(row.id)) return;
            const image = event.currentTarget, bounds = image.getBoundingClientRect();
            if (!bounds.width || !bounds.height || image.naturalWidth !== row.width || image.naturalHeight !== row.height ||
                row.width * eyeMarker.height !== row.height * eyeMarker.width) return;
            const x = (event.clientX - bounds.left) / bounds.width * eyeMarker.width;
            const y = (event.clientY - bounds.top) / bounds.height * eyeMarker.height;
            if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > eyeMarker.width || y < 0 || y > eyeMarker.height) return;
            if (!marker.first) { setMarker({ id: row.id, kind: marker.kind, first: { x, y } }); return; }
            const left = Math.round(Math.min(x, marker.first.x)), top = Math.round(Math.min(y, marker.first.y));
            const right = Math.round(Math.max(x, marker.first.x)), bottom = Math.round(Math.max(y, marker.first.y));
            if (right <= left || bottom <= top) return;
            eyeMarker.mark([left, top, right - left, bottom - top].join(','), marker.kind,
              { jobId: value.jobId, frameIndex: value.frameIndex, id: row.id, version: row.version, label: row.label });
            setMarker(undefined);
          }}
          onLoad={event => {
            const image = event.currentTarget;
            if (image.naturalWidth !== row.width || image.naturalHeight !== row.height) return;
            setLoaded(prior => new Set([...prior, row.id]));
            const generation = ++decodeSerial.current;
            decodeEpochs.current.set(row.id, generation);
            setDecoded(prior => new Set([...prior].filter(id => id !== row.id)));
            const source = image.currentSrc || image.src;
            try {
              if (typeof image.decode === 'function') void image.decode().then(() => {
                if (!mounted.current || decodeEpochs.current.get(row.id) !== generation || !image.isConnected ||
                    (image.currentSrc || image.src) !== source || image.naturalWidth !== row.width || image.naturalHeight !== row.height) return;
                setDecoded(prior => new Set([...prior, row.id]));
              }).catch(() => undefined);
            } catch { /* Load alone is not an explicit decode receipt. */ }
          }}
          onError={() => {
            decodeEpochs.current.set(row.id, ++decodeSerial.current);
            setPresented(false); setLoaded(prior => new Set([...prior].filter(id => id !== row.id)));
            setDecoded(prior => new Set([...prior].filter(id => id !== row.id)));
          }} />
          <figcaption>{row.label}</figcaption>
          {eyeMarker && loaded.has(row.id) && row.width * eyeMarker.height === row.height * eyeMarker.width &&
            <><Button variant="secondary" onClick={() => setMarker(marker?.id === row.id && marker.kind === 'eye' ? undefined : { id: row.id, kind: 'eye' })}>
              {marker?.id === row.id && marker.kind === 'eye' ? '取消标注眼框' : '在 ' + row.label + ' 图上标注眼框'}</Button>
              <Button variant="secondary" onClick={() => setMarker(marker?.id === row.id && marker.kind === 'hand' ? undefined : { id: row.id, kind: 'hand' })}>
                {marker?.id === row.id && marker.kind === 'hand' ? '取消标注手框' : '在 ' + row.label + ' 图上标注手框'}</Button>
              <Button variant="secondary" onClick={() => setMarker(marker?.id === row.id && marker.kind === 'mouth' ? undefined : { id: row.id, kind: 'mouth' })}>
                {marker?.id === row.id && marker.kind === 'mouth' ? '取消标注嘴框' : '在 ' + row.label + ' 图上标注嘴框'}</Button></>}
          {marker?.id === row.id && <span role="status">{marker.first ? '点选另一角' : marker.kind === 'hand' ? '点选手框一角' : marker.kind === 'mouth' ? '点选嘴框一角' : '点选眼框一角'}</span>}
        </figure>;
      })}
    </div>
  </section>;
}

const REVIEW_PAGE_SIZE = 50;
const auditSourceOption = (source: AuthoredReviewSource) => source.kind + ':' + source.id;

const AUDIT_LABEL: Record<RehearsalAuditFinding['code'], string> = {
  'off-canvas': '锚点出画', 'invisible-layer': '图层不可见', 'missing-asset': '未求出素材', 'parent-fallback': '装配回退',
  'layer-overlap': '锚点接近', 'support-drift': '固定支撑点位移', 'loop-seam': '循环端点骨点偏差', 'contact-sound-clock': '接触声时序偏移', 'joint-step': '连续骨点位移疑点',
};
function AuditReadout({ report, jump, referenceJump, performanceReferenceJump, eyeReferenceJump, selectAuditPicture, auditPictureAvailable, approvePicture, problemPicture, locatePicture, preferredFrame }: { report: RehearsalAuditReport;
  problemPicture?: (frame: number) => void; locatePicture?: (frame: number) => void; preferredFrame?: number;
  approvePicture?: (frame: number) => void;
  selectAuditPicture?: (frame: number) => void; auditPictureAvailable?: (frame: number) => boolean;
  jump?: (finding: RehearsalAuditLocator) => void; referenceJump?: (finding: RehearsalAuditLocator) => void; performanceReferenceJump?: (finding: RehearsalAuditLocator) => void; eyeReferenceJump?: (finding: RehearsalAuditLocator) => void }) {
  const format = (ranges: RehearsalAuditReport['missingFrames']) => ranges.map(({ startFrame, endFrame }) =>
    startFrame === endFrame ? 'F' + startFrame : 'F' + startFrame + '–F' + endFrame).join('、');
  const slideApplied = report.intentionalSlideStatus === 'applied' && !!report.intentionalSlide?.boneId &&
    report.intentionalSlide.boneId === report.supportEvidence?.boneId && report.intentionalSlide.layerId === report.supportEvidence?.layerId;
  return <details><summary>审片疑点 · {report.findings.length + report.omittedFindings + report.authoredNotes.length + (report.performanceReview?.eye?.peak ? 1 : 0) + (report.performanceReview?.grip?.peak ? 1 : 0) + (report.soundLevelEvidence?.railSamples ? 1 : 0)} 项</summary>
    <p>留有画格：{format(report.retainedFrames) || '无'}。成像、遮挡和听感未自动检查。</p>
    {report.pictureEvidence && (() => {
      const evidence = report.pictureEvidence;
      const change = evidence.changes[0];
      return <section aria-label="原景像素对照">
        <p>同帧像素对照 · {format(evidence.compared) || '没有可核验的配对帧'}。像素差不等于穿帮。</p>
        {evidence.unexamined.length > 0 && <p>像素未查：{format(evidence.unexamined)}。</p>}
        {change && <p>{evidence.firstChangeCertainInRange ? '窗口首个像素差' : '现有证据首个像素差'} F{change.frame}
          {' · '}{change.changedPixels} 像素，原景 {change.bounds.x},{change.bounds.y} / {change.bounds.width}×{change.bounds.height}
          {referenceJump && <Button variant="secondary" onClick={() => referenceJump({ timeMs: change.timeMs,
            layerIds: evidence.locationLayerId ? [evidence.locationLayerId] : [] })}>回到原版同帧</Button>}
        </p>}
      </section>;
    })()}
    {report.performanceReview?.eye && (() => {
      const eye = report.performanceReview.eye, peak = eye.peak;
      const retained = peak && report.retainedFrames.some(range => peak.frame >= range.startFrame && peak.frame <= range.endFrame);
      const exactFrames = eye.outputScope?.exclusiveFrames ?? [];
      const reviewFrames = eye.peakPictureFrames?.map(row => row.frame) ?? (preferredFrame !== undefined ? [preferredFrame] : []);
      const links = reviewFrames.filter(frame => exactFrames.includes(frame) && report.retainedFrames.some(range => frame >= range.startFrame && frame <= range.endFrame));
      return <section aria-label="眼部遮挡几何疑点">
        <p>{eye.outputScope ? '指定出镜 · 作品帧钟 · ' : ''}{eye.input.regionKind === 'hand' ? '手部' : eye.input.regionKind === 'mouth' ? '嘴部' : '眼部'}遮挡几何疑点（非像素裁判） · {{ clear: '未见几何疑点', occluded: '发现几何疑点', unverified: '未能核对' }[eye.status]}</p>
        <p>已核几何：{eye.checkedRanges.map(range => 'F' + range.firstFrame + '–F' + range.lastFrame).join('、') || '无'}。</p>
        {eye.input.ignoredFrames?.length ? <p>声明故意遮眼 F{eye.input.ignoredFrames.join('、F')}；实际几何相叠但略过提示 F{eye.ignoredFrames.join('、F') || '无'}。</p> : null}
        {!!eye.intentionalOcclusionFrames?.length && <p>已认可的原框遮挡 F{eye.intentionalOcclusionFrames.join('、F')}：仅解除对应几何提示，保留实际像素核对和其余疑点。</p>}
        {eye.unverifiedRanges.map(range => <p key={range.firstFrame}>未查 F{range.firstFrame}–F{range.lastFrame}：{range.reason}</p>)}
        {peak && <p>峰帧 F{peak.frame} · {(peak.overlapRatio * 100).toFixed(1)}% 几何眼框相叠
          {jump && retained && <Button variant="secondary" onClick={() => jump({ timeMs: peak.timeMs, layerIds: [eye.input.occluderLayerId, eye.input.subjectLayerId] })}>定位遮挡峰帧</Button>}{eyeReferenceJump && <Button variant="secondary" onClick={() => eyeReferenceJump({ timeMs: peak.timeMs, layerIds: [eye.input.occluderLayerId, eye.input.subjectLayerId] })}>回原版同帧</Button>}{!retained && ' · 对应成像缺失'}</p>}
        {!eye.contourSamples?.length && <p>真实轮廓未知；原生像素下的普通刚性图像才可自动核对。</p>}
        {eye.contourSamples?.map(sample => <p key={sample.frame}>F{sample.frame} · 实际成像与刚性素材透明轮廓核对：
          遮盖 {sample.coveredPixels} 像素，露出 {sample.exposedPixels} 像素，未知 {sample.unknownPixels} 像素。
          {approvePicture && sample.nativeMarkClock === 'off-grid' && '此画格未与原生批注帧对齐，不能关联批注。'}
          {approvePicture && sample.nativeMarkClock === undefined && '尚未核实此画格与原生批注帧对齐，不能关联批注。'}
          {approvePicture && sample.nativeMarkClock === 'exact' && eye.input.regionKind !== 'hand' && <Button variant="secondary" onClick={() => approvePicture(sample.frame)}>记录此框有意遮挡并关联留档</Button>}
          {approvePicture && sample.nativeMarkClock === 'exact' && eye.input.regionKind === 'hand' && !sample.coveredPixels && !sample.unknownPixels && sample.exposedPixels > 0 &&
            <Button variant="secondary" onClick={() => approvePicture(sample.frame)}>记下此可见手框用于握点返工</Button>}</p>)}
        {(problemPicture || locatePicture) && links.map(frame => <p key={'link-' + frame}>F{frame} · 所选出场与原框
          {problemPicture && <Button variant="secondary" onClick={() => problemPicture(frame)}>{locatePicture ? '记下返修框并定位' : '记下返修框'}</Button>}
          {locatePicture && <Button variant="secondary" onClick={() => locatePicture(frame)}>定位此出场与对象</Button>}</p>)}
        {eye.peakPictureFrames?.length ? <div>
          <p>峰帧与邻帧留档（{eye.contourSamples?.length ? '未核部分仍未知，请对照实际画格' : '像素是否挡眼仍未知，请对照实际画格'}）</p>
          {eye.peakPictureFrames.map(frame => {
            const available = report.retainedFrames.some(range => frame.frame >= range.startFrame && frame.frame <= range.endFrame);
            return <p key={frame.frame}>F{frame.frame} · {available ? '已留档' : '缺帧'}
              {selectAuditPicture && auditPictureAvailable?.(frame.frame) ? <Button variant="secondary" onClick={() => selectAuditPicture(frame.frame)}>选择 F{frame.frame} 留档对照</Button>
                : !auditPictureAvailable?.(frame.frame) ? ' · 无可读取的对照画格' : null}
              {available && jump && frame.frame !== peak?.frame &&
                <Button variant="secondary" onClick={() => jump({ timeMs: frame.timeMs, layerIds: [eye.input.occluderLayerId, eye.input.subjectLayerId] })}>定位 F{frame.frame} 邻帧</Button>}</p>;
          })}
        </div> : null}
      </section>;
    })()}
    {report.performanceReview?.grip && (() => {
      const grip = report.performanceReview.grip, peak = grip.peak;
      const retained = peak && report.retainedFrames.some(range => peak.frame >= range.startFrame && peak.frame <= range.endFrame);
      const layers = [grip.input.handPoint.layerId, grip.input.propPoint.layerId];
      return <section aria-label="握持滑动疑点">
        <p>握持滑动（舞台世界握点，非像素裁判） · [F{grip.input.gripStartFrame}, F{grip.input.releaseFrame}) ·
          {{ clear: '未见新增滑动', 'slip-detected': '发现新增滑动', 'partial-unverifiable': '部分未核', unverifiable: '未能核对' }[grip.status]}</p>
        {grip.input.intentionalOffsetFrames?.length ? <p>声明故意偏移 F{grip.input.intentionalOffsetFrames.join('、F')}；不抹去实际测量。</p> : null}
        {grip.unverifiableRanges.map(({ firstFrame, lastFrame, reason }) => <p key={firstFrame}>
          未查 F{firstFrame}–F{lastFrame}：{reason}
          {auditPictureAvailable?.(firstFrame) ? selectAuditPicture &&
            <Button variant="secondary" onClick={() => selectAuditPicture(firstFrame)}>查看未核握点 F{firstFrame}</Button>
            : ' · 首帧无留档'}</p>)}
        {peak && <p>峰帧 F{peak.frame} · 新增偏移 {peak.addedSlipPx.toFixed(1)} px
          {jump && retained && <Button variant="secondary" onClick={() => jump({ timeMs: peak.timeMs, layerIds: layers })}>定位握持峰帧</Button>}
          {performanceReferenceJump && <Button variant="secondary" onClick={() => performanceReferenceJump({ timeMs: peak.timeMs, layerIds: layers })}>回参考版同帧</Button>}{!retained && ' · 对应成像缺失'}</p>}
      </section>;
    })()}
    {report.outsideSelection.length > 0 && <p>窗口以外未查：{format(report.outsideSelection)}。</p>}
    {report.geometryIncomplete && <p>部分求值缺帧或对象不全，疑点仅代表现有证据。
      {!!report.geometryUnchecked?.length && ' 未核几何：' + format(report.geometryUnchecked)}</p>}
    {report.loopSeamEvidence && (() => {
      const evidence = report.loopSeamEvidence;
      const result = evidence.result;
      return <p>循环端点骨点（非像素或速度连续性） F{evidence.startFrame} → F{evidence.endFrame}：
        {result.status === 'checked' ? result.distance.toFixed(1) + ' px' :
          '未查 F' + result.missingFrames.join('、F')}。
        {jump && result.status === 'checked' && [result.start, result.end].map(point =>
          <Button key={point.frame} variant="secondary" onClick={() => jump({
            timeMs: point.timeMs, layerIds: [evidence.layerId], boneId: evidence.boneId,
          })}>定位 F{point.frame} 循环端点</Button>)}
      </p>;
    })()}
    {report.jointContinuityEvidence?.map(evidence => <section key={evidence.ruleId} aria-label="相邻骨点测量">
      <p>相邻帧骨点位移（舞台世界坐标，非像素／动作意图判定）· {evidence.checked.length} 对已查 · 上限 {evidence.maxStepPx} px
        {evidence.unchecked.length > 0 && ' · 未查相邻对的后一帧：' + format(evidence.unchecked)}</p>
      {evidence.peak && <p>峰值 F{evidence.peak.before.frame} → F{evidence.peak.after.frame} · {evidence.peak.distance.toFixed(1)} px
        {jump && [evidence.peak.before, evidence.peak.after].map(point =>
          <Button key={point.frame} variant="secondary" onClick={() => jump({
            timeMs: point.timeMs, layerIds: [evidence.layerId], boneId: evidence.boneId,
          })}>定位 F{point.frame} 骨点</Button>)}
      </p>}
      {evidence.checked.length > 0 && <details><summary>已查相邻对</summary><ul>{evidence.checked.map(pair =>
        <li key={pair.after.frame}>F{pair.before.frame} → F{pair.after.frame} · {pair.distance.toFixed(1)} px{pair.intentional && ' · 有意差异（测值保留）：'+pair.intentional}</li>)}</ul></details>}
    </section>)}
    {report.supportUnchecked.length > 0 && <p>支撑未查：{format(report.supportUnchecked)}。</p>}
    {report.stagedOverlap && <p>有意相叠：{report.stagedOverlap.reason}。只略过两层的几何锚点接近提示：
      {format(report.stagedOverlap.excluded) || '未见相符的已查画格'}。不代表实际遮挡通过。</p>}
    {report.intentionalSlide && <p>{format([report.intentionalSlide])} {slideApplied
      ? '为所选骨点的有意滑行，仅豁免固定支撑规则。'
      : '有意滑行声明未核对到本次支撑骨点或时段，不作为当前豁免。'}</p>}
    {report.supportEvidence && (() => {
      const evidence = report.supportEvidence, peak = evidence.peakChecked;
      return <section aria-label="支撑骨点测量">
        <p>舞台世界骨点（非脚底像素）· {evidence.samples.filter(row => row.status === 'checked').length} 帧固定支撑测量，
          {evidence.samples.filter(row => row.status === 'intentional').length} 帧有意滑行仍留测量，
          {evidence.samples.filter(row => row.status === 'missing').length} 帧未核验。</p>
        {peak && <p>非豁免已测峰值 F{peak.frame} · {peak.distance.toFixed(1)} px
          {jump && <Button variant="secondary" onClick={() => jump({ timeMs: peak.timeMs,
            layerIds: [evidence.layerId], boneId: evidence.boneId })}>定位支撑峰值</Button>}</p>}
        <details><summary>逐帧骨点坐标</summary><ul>{evidence.samples.map(row => <li key={row.frame}>F{row.frame}
          {row.status === 'missing' ? ' · 未核验：' + (row.reason === 'frame-missing' ? '画格缺失' : '骨点不可用') + (row.intentional ? '（有意段）' : '') :
            ' · ' + (row.status === 'intentional' ? (report.intentionalSlide && !slideApplied ? '历史有意滑行记录，需重新核对' : '有意滑行') : '固定支撑测量') + ' (' + row.x.toFixed(1) + ',' + row.y.toFixed(1) + ')'}</li>)}</ul></details>
      </section>;
    })()}
    {report.contactClockEvidence && <p>源事件 {report.contactClockEvidence.driverTimeMs} ms → {report.contactClockEvidence.syncPointMs === undefined
      ? `音效起点 ${report.contactClockEvidence.clipStartMs} ms`
      : `标记响点 ${report.contactClockEvidence.syncPointMs} ms（音效起点 ${report.contactClockEvidence.clipStartMs} ms）`}。
      {report.contactClockEvidence.lanePcm === 'retained-not-listened' ? '本版实际混音留档，未核对单独音效贡献或听感。' : '无已核验本版混音。'}</p>}
    {report.soundClock === 'unavailable' && <p>请检查接触声关联和响点是否在片段内。</p>}
    {report.soundReview === 'available-not-listened' && <p>已取同期声音，可播放对照；听感仍待核对。</p>}
    {report.soundLevelEvidence ? (() => {
      const level = report.soundLevelEvidence, first = level.firstRail;
      return <p>同期声 PCM16 实测 {level.startMs}–{level.endMs} ms · 满幅样本 {level.railSamples} 个
        {level.railSamples > 0 ? '（削波疑点，非成因判断）' : level.peakMagnitude === 0 ? ' · 整段样本全零（可能有意静音）' : ' · 未达数字满幅'}。
        {first && <> 首见 F{first.frame} · 样本 {first.sampleTimeMs} ms
          {jump && <Button variant="secondary" onClick={() => jump({ timeMs: first.timeMs, layerIds: [] })}>定位满幅画格</Button>}</>}
      </p>;
    })() : report.soundReview === 'available-not-listened' && <p>同期声电平未核验。</p>}
    <ul>{report.findings.map(finding => <li key={[finding.code, ...finding.layerIds, finding.boneId, finding.ruleId, finding.clipId].join(':')}>
      {finding.firstCertainInRange ? '窗口首见 ' : '留档首见 '}F{finding.frame} · {AUDIT_LABEL[finding.code]}
      {finding.distance !== undefined && ' · 舞台位移 ' + finding.distance.toFixed(1) + ' px'}
      {finding.actualOffsetMs !== undefined && ' · 排程偏移 ' + finding.actualOffsetMs + ' ms，预期 ' + finding.expectedOffsetMs + ' ms'}
      {jump && <Button variant="secondary" onClick={() => jump({
        timeMs: finding.timeMs, layerIds: finding.layerIds, clipId: finding.clipId,
        ...(finding.boneId && { boneId: finding.boneId }),
      })}>{finding.boneId ? finding.code === 'joint-step' ? '定位骨点帧' : '定位支撑帧' : '回跳'}</Button>}
    </li>)}</ul>
    {report.authoredNotes.length > 0 && <ul aria-label="人工记录">{report.authoredNotes.map((note, index) => <li key={index}>
      人工 · F{note.frame} · {AuthoredReviewIssueLabels[note.category]}：{note.text}
      {!note.retainedFrame && ' · 本次对应画格缺失'}
      {note.evidence && <span> · {note.evidence.picture === 'retained-not-inspected' ? '留有成像，未自动检查' : '对应成像缺失'}
        {note.evidence.sound === 'lane-retained-not-listened' ? ' · 同版混音留档，未自动试听' : ' · 无可核验同期声'}
        {note.evidence.sourceSound === 'unverified' && ' · 未核验指定声音源'}
        {note.evidence.reference && (note.evidence.reference.picture === 'retained-not-inspected' ? ' · 同帧原版留档' : ' · 原版同帧缺失')}
      </span>}
      {note.region && ' · 原景区域 ' + note.region.x + ',' + note.region.y + ' / ' + note.region.width + '×' + note.region.height}
      {note.possibleCause && ' · 人工推测：' + note.possibleCause}
      {note.sourceStatus === 'unavailable' && ' · 未核到对应源对象，不跳转'}
      {jump && note.retainedFrame && note.timeMs !== undefined && (!note.source || note.sourceStatus === 'resolved') && <Button variant="secondary" onClick={() => jump({
        timeMs: note.timeMs!, layerIds: note.layerId ? [note.layerId] : [], source: note.source,
      })}>回到记录</Button>}
      {referenceJump && note.evidence?.reference?.picture === 'retained-not-inspected' &&
        note.evidence.reference.timeMs !== undefined && <Button variant="secondary" onClick={() => referenceJump({ timeMs: note.evidence!.reference!.timeMs!, layerIds: [] })}>回到记录原版同帧</Button>}
    </li>)}</ul>}
    {report.omittedFindings > 0 && <p>另有 {report.omittedFindings} 项超出本页。</p>}
  </details>;
}

function computeCutWindow(total: number, fps: number, first: number, after: number, cursorFrame: number, targetSeconds: number) {
  const count = Math.min(total, targetSeconds * fps, MAX_PROJECT_REHEARSAL_FRAMES);
  if (total <= count) {
    return { startFrame: 0, endFrame: total - 1, pose: Math.max(0, Math.min(total - 1, cursorFrame)) };
  }
  // For a short Shot/occurrence include both cuts; for a longer one center on
  // the cursor, and at a long sequence's tail play the remaining span rather
  // than pulling backward to fill the full window.
  const middle = after - first < count ? Math.floor((first + after) / 2) : Math.max(0, Math.min(total - 1, cursorFrame));
  const startFrame = Math.max(0, middle - Math.floor(count / 2));
  const endFrame = Math.min(total - 1, startFrame + count - 1);
  const pose = Math.max(startFrame, Math.min(endFrame, cursorFrame));
  return { startFrame, endFrame, pose };
}

type AdjacentShot = { id: string; label: string; frameCount: number };
interface GripMarkChoice { id: string; name: string; start?: { x: number; y: number } }

function gripMarkLabel(mark: GripMarkChoice, marks: readonly GripMarkChoice[]) {
  const same = marks.filter(row => row.name === mark.name);
  if (same.length < 2) return mark.name;
  const location = mark.start ? ' (' + Math.round(mark.start.x) + ', ' + Math.round(mark.start.y) + ')' : '';
  return mark.name + ' ' + (same.indexOf(mark) + 1) + location;
}

const emptyPerformanceDraft = {
  scope: '', eyeLayer: '', subject: '', region: '', ignored: '',
  handLayer: '', handMark: '', handPart: '', handPoint: '',
  propLayer: '', propMark: '', propPart: '', propPoint: '',
  gripStart: '', release: '', occluded: '', intentional: '',
};

function selectedGripPoint(layerId: string, markId: string, partId: string, [x, y]: number[]) {
  return markId ? { layerId, markId } : { layerId, partId, x, y };
}

export interface RehearsalObservationControlsProps {
  setId: string;
  shotId: string;
  revision: number;
  session: RehearsalObservationControl['session'];
  candidates: readonly { id: string; label: string; version?: number }[];
  reachBones?: readonly { key: string; label: string; layerId: string; boneId: string }[];
  currentFrame: number;
  targetFollowingDisabled?: boolean;
  frameCount: number;
  output: NonNullable<ObserveRehearsalAction['output']>;
  stageSize?: { width: number; height: number };
  followTargets?: NonNullable<NonNullable<ObserveRehearsalAction['continuous']>['follow']>['targets'];
  adjacentShots?: { previous?: AdjacentShot; next?: AdjacentShot };
  projectWindow?: { first: number; after: number; total: number; fps: number };
  editorialObservation?: { id: string; label: string; frameCount: number; fps?: number;
    reviewOccurrences?: readonly { id: string; label: string; first: number; last: number; takeId?: string }[];
    continuityDetails?: (rule:NonNullable<z.infer<typeof EditorialReviewClueSchema>['continuity']>,frame:number) => ReturnType<typeof editorialContinuityDetailChoices>;
    continuityChoices?: (occurrenceId:string,frame:number,actorLayerId:string) => ReturnType<typeof editorialContinuityChoices>;
    reviewTargets?: (occurrenceId: string, frame: number, takeId: string | null, layerId?: string) => ReturnType<typeof editorialReviewTargets>;
    beatAnchors?: (occurrenceId: string) => readonly { cueId: string; clipId: string; label: string }[] };
  contactLayers?: readonly { id: string; label: string }[];
  auditSources?: readonly (AuthoredReviewSource & { label: string })[];
  auditLayers?: readonly { id: string; label: string; grips?: readonly GripMarkChoice[] }[];
  soundChecks?: readonly { cueId: string; clipId: string; label: string }[];
  jumpToAudit?: (shotId: string, finding: RehearsalAuditLocator, revision: number, candidateId: string, observedCandidateVersion?: number) => void;
  jumpToEyeLocation?: (picture: OcclusionPictureReference, saved?: { before: EditorProjectSnapshot; after: EditorProjectSnapshot; markId: string }) => void;
  jumpToEditorialClue?: (sequenceId: string, clue: z.infer<typeof EditorialReviewClueSchema>, revision: number, expectedTakeId?: string | null, endpointShotId?: string) => void;
  declareAirborne?: (sequenceId: string, clue: z.infer<typeof EditorialReviewClueSchema>, revision: number, expectedTakeId: string | null) => void;
  jumpToContact?: (target: ObservedContactTarget, kind: ContactJump, receiptRevision: number) => void;
  shortlistActions?: readonly { label: string; action: ObserveRehearsalAction }[];
  comicBeatGroup?: boolean;
  comicBeatComparison?: NonNullable<ObserveRehearsalAction['continuous']>;
  screeningOnly?: boolean;
  submit: (action: ObserveRehearsalAction) => Promise<DesktopAutomationResult>;
}

/** The director, not the shared crop ratios, decides whether a saved counterexample applies. */
function FollowAdviceConfirmation({ condition, advice, disabled }: { condition: string; advice: string; disabled: boolean }) {
  const [confirmed, setConfirmed] = useState(false);
  return <div>
    <label><input type="checkbox" checked={confirmed} disabled={disabled}
      onChange={event => setConfirmed(event.currentTarget.checked)} />确认本轮符合条件：{condition}</label>
    {confirmed
      ? <p role="status">此轮已标遮挡：{advice}。可手标、跳过或保留原景。</p>
      : <p>适用情境待核；可不采用此提醒。</p>}
  </div>;
}

export function RehearsalObservationControls({
  setId, shotId, revision, session, candidates, currentFrame, targetFollowingDisabled, frameCount, output: defaultOutput, stageSize, followTargets, adjacentShots, projectWindow, editorialObservation, contactLayers, soundChecks, auditSources, auditLayers, reachBones, jumpToAudit, jumpToEditorialClue, jumpToEyeLocation, declareAirborne, jumpToContact, shortlistActions, comicBeatGroup, comicBeatComparison, screeningOnly, submit,
}: RehearsalObservationControlsProps) {
  const [first, setFirst] = useState(currentFrame);
  const [last, setLast] = useState(Math.min(frameCount - 1, currentFrame + 18));
  const [editorialDraft, setEditorialDraft] = useState<{ sequenceId: string; first: string; last: string }>();
  const editorial = editorialObservation;
  const { sessionId, projectId, instanceId } = session;
  const scope = JSON.stringify([sessionId, projectId, instanceId, revision, setId, shotId]);
  const clueScope = JSON.stringify([scope, editorial?.id]);
  const [clueBinding, setClueBinding] = useState<{ scope: string; occurrenceId: string; takeId: string | null }>();
  const clueSelection = clueBinding?.scope === clueScope && editorial?.reviewOccurrences?.find(row =>
    row.id === clueBinding.occurrenceId && (row.takeId ?? null) === clueBinding.takeId);
  const clueOccurrence = clueSelection ? clueSelection.id : '';
  const [clueFrame, setClueFrame] = useState('');
  const [clueCategory, setClueCategory] = useState<'binding' | 'timing' | 'composition'>('composition');
  const [clueNote, setClueNote] = useState('');
  const [clueExpectation, setClueExpectation] = useState('');
  const [clueLayer, setClueLayer] = useState('');
  const [clueSource, setClueSource] = useState('');
  const [clueAirborne, setClueAirborne] = useState(false);
  const [deformation, setDeformation] = useState({bone:'', limit:'', start:'', end:''});
  const resetDeformation=()=>setDeformation({bone:'',limit:'',start:'',end:''});
  const [continuityChoice, setContinuityChoice] = useState('');
  const [seamDetailsDraft, setSeamDetailsDraft] = useState({prop:'',head:'',target:'',leftOwner:'selected-actor' as 'selected-actor'|'unowned',
    rightOwner:'selected-actor' as 'selected-actor'|'unowned',leftAxis:'',rightAxis:'',
    exemption:'' as ''|'joint-displacement'|'prop-displacement'|'grip-offset'|'ownership'|'gaze-heading'});
  const resetSeamDetails=()=>setSeamDetailsDraft({prop:'',head:'',target:'',leftOwner:'selected-actor',rightOwner:'selected-actor',leftAxis:'',rightAxis:'',exemption:''});
  const [cluePage, setCluePage] = useState(0);
  const clueAppearance = clueSelection || undefined;
  const requestedClueFrame = clueFrame.trim() ? Number(clueFrame) : NaN;
  const frameInAppearance = clueAppearance && Number.isSafeInteger(requestedClueFrame) &&
    requestedClueFrame >= clueAppearance.first && requestedClueFrame <= clueAppearance.last;
  const clueTargets = frameInAppearance && clueAppearance && editorial?.reviewTargets?.(
    clueAppearance.id, requestedClueFrame, clueAppearance.takeId ?? null, clueLayer || undefined);
  const clueSources = clueTargets ? clueTargets.sources : [];
  const clueNative = clueSources.find(row => auditSourceOption(row) === clueSource);
  const maxCluePage = Math.max(0, Math.ceil(clueSources.length / REVIEW_PAGE_SIZE) - 1);
  const visibleCluePage = Math.min(cluePage, maxCluePage);
  const clueOptions = clueSources.slice(visibleCluePage * REVIEW_PAGE_SIZE, (visibleCluePage + 1) * REVIEW_PAGE_SIZE);
  if (clueNative && !clueOptions.includes(clueNative)) clueOptions.unshift(clueNative);
  const seamChoices=frameInAppearance&&clueOccurrence&&clueLayer ? editorial?.continuityChoices?.(clueOccurrence,requestedClueFrame,clueLayer)??[] : [];
  const seamChoiceKey=(entry:NonNullable<typeof seamChoices>[number])=>JSON.stringify([clueScope,requestedClueFrame,entry.value]);
  const seam=seamChoices.find(entry=>seamChoiceKey(entry)===continuityChoice);
  const details=seam&&editorial?.continuityDetails?.(seam.value,requestedClueFrame);
  const detailKey=(value:{left:unknown,right:unknown})=>JSON.stringify([continuityChoice,value.left,value.right]);
  const seamProp=details?.props.find(row=>detailKey(row)===seamDetailsDraft.prop);
  const head=details?.heads.find(row=>detailKey(row)===seamDetailsDraft.head);
  const target=details?.targets.find(row=>detailKey(row)===seamDetailsDraft.target);
  const gazeRequested=!!(seamDetailsDraft.head||seamDetailsDraft.target||seamDetailsDraft.leftAxis||seamDetailsDraft.rightAxis);
  const leftAxis=seamDetailsDraft.leftAxis.trim()?Number(seamDetailsDraft.leftAxis):NaN;
  const rightAxis=seamDetailsDraft.rightAxis.trim()?Number(seamDetailsDraft.rightAxis):NaN;
  const seamDetailValid=!seam||(!seamDetailsDraft.prop||seamProp)&&(!gazeRequested||head&&target&&Number.isFinite(leftAxis)&&Number.isFinite(rightAxis));
  const seamValue=seam&&{
    left:{...seam.value.left,...(seamProp&&{prop:{...seamProp.left,expectedOwner:seamDetailsDraft.leftOwner}}),
      ...(head&&target&&{gaze:{headBoneId:head.left,targetLayerId:target.left,axisDeg:leftAxis}})},
    right:{...seam.value.right,...(seamProp&&{prop:{...seamProp.right,expectedOwner:seamDetailsDraft.rightOwner}}),
      ...(head&&target&&{gaze:{headBoneId:head.right,targetLayerId:target.right,axisDeg:rightAxis}})},
    ...(seamDetailsDraft.exemption&&{intentionalJump:{metric:seamDetailsDraft.exemption,reason:clueNote}}),
  };
  const clue = EditorialReviewClueSchema.safeParse({
    occurrenceId: clueOccurrence, frame: requestedClueFrame, category: clueCategory,
    expectation: clueExpectation, note: clueNote, layerId: clueLayer || undefined,
    source: clueNative && { kind: clueNative.kind, id: clueNative.id },
    continuity: seamValue,
    technique: deformation.bone ? {kind:'intentional-deformation',rule:{kind:'joint-step',boneId:deformation.bone,maxStepPx:Number(deformation.limit)},startOffsetMs:Number(deformation.start),endOffsetMs:Number(deformation.end)} : clueAirborne && clueLayer && clueNative?.kind === 'timeline-event' ? { kind: 'intentional-airborne' } : undefined,
  });
  const clueValid = clue.success && seamDetailValid && frameInAppearance && (!editorial?.reviewTargets || clueTargets) &&
    (!deformation.bone || (clueTargets && clueTargets.deformationBones?.some(row=>row.id===deformation.bone) && deformation.limit.trim() && deformation.start.trim() && deformation.end.trim())) && (!clueSource || clueNative) && (!clueLayer || clueTargets && clueTargets.layers.some(row => row.id === clueLayer));
  const [seqOccBinding, setSeqOccBinding] = useState<{ scope: string; occurrenceId: string }>();
  const seqOccurrences = editorial?.reviewOccurrences ?? [];
  const selectedSeqOccurrence = (seqOccBinding?.scope === clueScope
    ? seqOccurrences.find(row => row.id === seqOccBinding.occurrenceId) : undefined) ?? seqOccurrences.find(row => row.id === comicBeatComparison?.editorialOccurrenceId) ?? seqOccurrences[0];
  const manualOccurrence = editorial?.fps ? selectedSeqOccurrence : undefined;
  const comicSelectionScope = comicBeatGroup ? JSON.stringify(candidates.map(candidate => [candidate.id, candidate.version])) : '';
  const targetScope = JSON.stringify([clueScope, manualOccurrence?.id, manualOccurrence?.takeId, comicSelectionScope]);
  const [targetDraft, setTargetDraft] = useState<{ scope: string; frame: string }>();
  const targetText = targetDraft?.scope === targetScope ? targetDraft.frame : String(comicBeatComparison?.editorialSequenceId ? comicBeatComparison.priorityFrames?.[0] ?? manualOccurrence?.first ?? 0 : manualOccurrence?.first ?? 0);
  const targetFrame = targetText.trim() ? Number(targetText) : NaN;
  const targetValid = !!manualOccurrence && Number.isSafeInteger(targetFrame) &&
    targetFrame >= manualOccurrence.first && targetFrame <= manualOccurrence.last;
  const sequenceStart = manualOccurrence?.first ?? 0;
  const sequenceRange = editorialDraft?.sequenceId === editorial?.id && editorialDraft
    ? editorialDraft : { first: String(sequenceStart), last: String(Math.max(0, Math.min((editorial?.frameCount ?? 0) - 1, sequenceStart + 23))) };
  const firstInSequence = Number(sequenceRange.first), lastInSequence = Number(sequenceRange.last);
  const outsideOccurrence = manualOccurrence && (manualOccurrence.first > lastInSequence || manualOccurrence.last < firstInSequence);
  const editorialInvalid = outsideOccurrence || !editorial || !sequenceRange.first.trim() || !sequenceRange.last.trim() ||
    !Number.isSafeInteger(firstInSequence) || !Number.isSafeInteger(lastInSequence) ||
    firstInSequence < 0 || lastInSequence < firstInSequence || lastInSequence >= editorial.frameCount || lastInSequence - firstInSequence >= MAX_PROJECT_REHEARSAL_FRAMES;
  const [choice, updateChoice] = useState<{ scope: string; ids: ReadonlySet<string> | null }>();
  const currentChoice = choice?.scope === comicSelectionScope ? choice.ids : null;
  const setChoice = (ids: ReadonlySet<string> | null) => updateChoice({ scope: comicSelectionScope, ids });
  const [format, setFormat] = useState<'default' | '720p' | 'native'>('default');
  const [cropWidth, setCropWidth] = useState<number>();
  const [cropHeight, setCropHeight] = useState<number>();
  const output: NonNullable<ObserveRehearsalAction['output']> = format === '720p' ? { width: 1280, height: 720 } : format === 'native' && stageSize ? stageSize : defaultOutput;
  const followWidth = cropWidth ?? Math.max(2, Math.round(output.width * .38));
  const followHeight = cropHeight ?? Math.max(2, Math.round(output.height * .42));
  const followInvalid = Boolean(followTargets?.length && (!Number.isInteger(followWidth) || followWidth < 2 || followWidth > output.width ||
    !Number.isInteger(followHeight) || followHeight < 2 || followHeight > output.height));

  const [reachTip, setReachTip] = useState('');
  const [reachTorso, setReachTorso] = useState('');
  const [reachOffset, setReachOffset] = useState('');
  const [reachBox, setReachBox] = useState('');
  const [reachOmit, setReachOmit] = useState('');
  const tipBone = reachBones?.find(row => row.key === reachTip);
  const torsoBone = reachBones?.find(row => row.key === reachTorso);
  const numbers = (value: string) => value.split(/[,，]/u).map(row => row.trim() ? Number(row) : NaN);
  const [tipX, tipY] = numbers(reachOffset), [boxX, boxY, boxW, boxH] = numbers(reachBox);
  const reachProbe = ObservationReachProbeSchema.safeParse({ tip: tipBone && { layerId: tipBone.layerId, boneId: tipBone.boneId, x: tipX, y: tipY },
    torsoBox: torsoBone && { layerId: torsoBone.layerId, boneId: torsoBone.boneId, x: boxX, y: boxY, width: boxW, height: boxH } });
  const reachWindow = ObservationSamplesSchema.safeParse({ kind: 'reach-window', startFrame: first, endFrame: last,
    omitFrames: reachOmit.trim() ? numbers(reachOmit) : undefined });
  const [requestedJobId, setJobId] = useState<string>();
  // A deliberate comic comparison can target its authored beat without moving
  // the timeline. Its authority ends as soon as live position or lanes change.
  const presetContext = JSON.stringify([scope, comicSelectionScope, currentFrame, targetFollowingDisabled]);
  const [presetTarget, setPresetTarget] = useState<{ jobId: string; context: string }>();
  useLayoutEffect(() => {
    if (presetTarget && presetTarget.context !== presetContext) setPresetTarget(undefined);
  }, [presetTarget, presetContext]);
  const [contactLayerId, setContactLayerId] = useState('');
  const [followMethodText, setFollowMethodText] = useState('');
  const [methodCondition, setMethodCondition] = useState('');
  const [methodOccludedAdvice, setMethodOccludedAdvice] = useState('');
  const [methodNotice, setMethodNotice] = useState('');
  const methodSnapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  const methodWritable = methodSnapshot?.project.id === projectId && methodSnapshot.revision === revision &&
    editorProjectStore.getProjectInstanceId() === instanceId;
  const methodLibrary = methodWritable && methodSnapshot ? readFollowMethodLibrary(methodSnapshot.project) : undefined;
  function saveMethodDecision(action: FollowMethodAction) {
    if (!methodWritable || !methodSnapshot || editorProjectStore.getSnapshot() !== methodSnapshot ||
        editorProjectStore.getProjectInstanceId() !== instanceId) {
      setMethodNotice('工程已经变化，请重新打开排练再决定方法。'); return;
    }
    try {
      const updated = editFollowMethodLibrary(methodSnapshot.project, action);
      if (updated.project !== methodSnapshot.project)
        editorProjectStore.editProject(() => updated.project, '保存三版跟拍方法选择');
      setMethodNotice('方法选择已保存；未启动观察或修改任何演法。');
    } catch (error) { setMethodNotice(error instanceof Error ? error.message : '无法保存方法。'); }
  }

  const [occludedFrameText, setOccludedFrameText] = useState('');
  const [manualFollow, setManualFollow] = useState<{ scope: string; byCandidate: Record<string, string> }>();

  const requestOrder = useRef(0);
  const [history, setHistory] = useState<{ scope: string; entries: ObservationEntry[] }>();
  const [busy, setBusy] = useState(false);
  const [readingPriority, setReadingPriority] = useState(false);
  const [priorityError, setPriorityError] = useState<{ binding: string; message: string }>();
  const [preview, setPreview] = useState<{ scope: string; binding: string; value: z.infer<typeof PriorityPreview> }>();
  const [submissionError, setSubmissionError] = useState<{ scope: string; message: string }>();
  const [supportKey, setSupportKey] = useState('');
  const [loopSeam, setLoopSeam] = useState(false);
  const [jointContinuity, setJointContinuity] = useState(false);
  const [jointStepLimit, setJointStepLimit] = useState('8');
  const [additionalJointKeys, setAdditionalJointKeys] = useState<string[]>([]);
  const [intentionalSlide, setIntentionalSlide] = useState(false);
  const [soundKey, setSoundKey] = useState(comicBeatComparison?.beatAnchor ? comicBeatComparison.beatAnchor.cueId + ':' + comicBeatComparison.beatAnchor.clipId : '');
  const [beatTail, setBeatTail] = useState(comicBeatComparison?.beatAnchor?.tailMs?.toString() ?? '');
  const previousComicSelection = useRef(comicSelectionScope);
  useLayoutEffect(() => {
    if (previousComicSelection.current === comicSelectionScope) return;
    previousComicSelection.current = comicSelectionScope;
    if (!comicBeatGroup) return;
    const beat = comicBeatComparison?.beatAnchor;
    setSoundKey(beat ? beat.cueId + ':' + beat.clipId : '');
    setBeatTail(beat?.tailMs?.toString() ?? '');
  }, [comicBeatGroup, comicSelectionScope, comicBeatComparison]);
  const [overlapDraft, setOverlapDraft] = useState({ scope: '', first: '', second: '', reason: '' });
  const [expectedOffset, setExpectedOffset] = useState(0);
  const [noteCategory, setNoteCategory] = useState<keyof typeof AuthoredReviewIssueLabels>('seam');
  const [note, setNote] = useState('');
  const [cause, setCause] = useState('');
  const [noteSource, setNoteSource] = useState('');
  const [pictureCandidate, setPictureCandidate] = useState('');
  const [pictureLayer, setPictureLayer] = useState('');
  const [pictureRegion, setPictureRegion] = useState('');
  const [performanceDraft, setPerformanceDraft] = useState(emptyPerformanceDraft);
  const [noteFrame, setNoteFrame] = useState(currentFrame);
  const [noteCandidate, setNoteCandidate] = useState('');
  const chosen = candidates.filter((candidate, i) => currentChoice ? currentChoice.has(candidate.id) : i < 2);
  const pickedSource = auditSources?.find(row => row.kind + ':' + row.id === noteSource);
  const regionValues = pictureRegion.trim().split(/[,，]/u).map(text => text.trim() === '' ? NaN : Number(text));
  const regionParsed = ReviewPixelRegionSchema.safeParse({ x: regionValues[0], y: regionValues[1], width: regionValues[2], height: regionValues[3] });
  const region = regionValues.length === 4 && regionParsed.success && observationRegionFits(regionParsed.data, output.width, output.height)
    ? regionParsed.data : undefined;
  const pictureInvalid = (!!pictureCandidate && !chosen.some(row => row.id === pictureCandidate)) || (!!pictureRegion.trim() && !region);
  const noteInvalid = !!note.trim() && (!Number.isInteger(noteFrame) || noteFrame < first || noteFrame > last ||
    (!!noteCandidate && !chosen.some(candidate => candidate.id === noteCandidate)));
  const support = followTargets?.find(target => target.boneId && target.layerId + ':' + target.boneId === supportKey);
  const jointOtherTargets = [...new Map((followTargets ?? []).filter(target => target.boneId &&
    target.layerId + ':' + target.boneId !== supportKey).map(target => [target.layerId + ':' + target.boneId, target])).values()];
  const jointTargetSelection = support?.boneId
    ? [support, ...jointOtherTargets.filter(target => additionalJointKeys.includes(target.layerId + ':' + target.boneId))] : [];
  const stepLimit = Number(jointStepLimit);
  const invalidJoint = !!support && jointContinuity &&
    (!Number.isFinite(stepLimit) || stepLimit <= 0 || stepLimit > 1000 || jointTargetSelection.length > 4);

  const sound = soundChecks?.find(item => item.cueId + ':' + item.clipId === soundKey);
  const occurrenceBeats = manualOccurrence && editorial?.beatAnchors ? editorial.beatAnchors(manualOccurrence.id) : undefined;
  // Preserve the lawful source-Shot contact audit choices. A source-only
  // cue remains explicitly labelled; the occurrence planner will not infer
  // a match on a different Take.
  const beatOptions = occurrenceBeats ? [...occurrenceBeats, ...(soundChecks ?? []).filter(row =>
    !occurrenceBeats.some(beat => beat.cueId === row.cueId && beat.clipId === row.clipId))
    .map(row => ({ ...row, label: '源镜 · ' + row.label }))] : soundChecks;
  const beatSound = beatOptions?.find(item => item.cueId + ':' + item.clipId === soundKey);
  const beatTailMs = beatTail.trim() ? Number(beatTail) : undefined;
  const beatTailInvalid = !!beatSound && beatTailMs !== undefined && (!Number.isInteger(beatTailMs) || beatTailMs <= 0 || beatTailMs > 30_000);
  const beatAnchor = beatSound && !beatTailInvalid ? { cueId: beatSound.cueId, clipId: beatSound.clipId, ...(beatTailMs !== undefined && { tailMs: beatTailMs }) } : undefined;
  const overlapScope = JSON.stringify([scope, shotId, first, last, output.width, output.height, chosen.map(row => [row.id, row.version]), targetScope, targetFrame]);
  const perf = performanceDraft.scope === overlapScope ? performanceDraft : { ...emptyPerformanceDraft, scope: overlapScope };
  const [pictureMarker, setPictureMarker] = useState<{ binding: string; source: PictureMarkerSource; editorial: boolean; stale?: true }>();
  const setPerf = (key: keyof typeof perf, value: string) => {
    setPerformanceDraft({ ...perf, [key]: value,
      ...(key === 'handLayer' && { handMark: '', handPart: '', handPoint: '' }),
      ...(key === 'propLayer' && { propMark: '', propPart: '', propPoint: '' }) });
    if (key === 'region') { setPictureMarker(undefined); setRegionKindDraft(undefined); }
  };
  const [regionKindDraft, setRegionKindDraft] = useState<{ scope: string; kind: 'eye' | 'hand' | 'mouth' }>();
  const regionKind = regionKindDraft?.scope === overlapScope ? regionKindDraft.kind : undefined;
  const optionalNumbers = (value: string) => value.trim() ? numbers(value) : [];
  const regionParts = optionalNumbers(perf.region), hand = optionalNumbers(perf.handPoint), prop = optionalNumbers(perf.propPoint);
  const wantsEye = Boolean(perf.eyeLayer || perf.subject || perf.region || perf.ignored);
  const wantsGrip = Boolean(perf.handLayer || perf.handPart || perf.handPoint || perf.propLayer || perf.propPart || perf.propPoint ||
    perf.gripStart || perf.release || perf.occluded || perf.intentional);
  const eyeRule = RehearsalOcclusionRuleSchema.safeParse({ occluderLayerId: perf.eyeLayer, subjectLayerId: perf.subject,
    eyeRegion: { x: regionParts[0], y: regionParts[1], width: regionParts[2], height: regionParts[3] }, eyeRegionSpace: 'display', ...(regionKind && { regionKind }), ignoredFrames: optionalNumbers(perf.ignored) });
  const handMarks = auditLayers?.find(row => row.id === perf.handLayer)?.grips ?? [];
  const propMarks = auditLayers?.find(row => row.id === perf.propLayer)?.grips ?? [];
  const handValid = perf.handMark ? handMarks.some(mark => mark.id === perf.handMark) : hand.length === 2;
  const propValid = perf.propMark ? propMarks.some(mark => mark.id === perf.propMark) : prop.length === 2;
  const gripRule = RehearsalGripRuleSchema.safeParse({ referenceId: setId,
    handPoint: selectedGripPoint(perf.handLayer, perf.handMark, perf.handPart, hand),
    propPoint: selectedGripPoint(perf.propLayer, perf.propMark, perf.propPart, prop),
    gripStartFrame: perf.gripStart.trim() ? Number(perf.gripStart) : first, releaseFrame: perf.release.trim() ? Number(perf.release) : last + 1,
    occludedFrames: optionalNumbers(perf.occluded), intentionalOffsetFrames: optionalNumbers(perf.intentional) });
  const performanceInvalid = (wantsEye && (!eyeRule.success || regionParts.length !== 4 ||
      optionalNumbers(perf.ignored).some(frame => frame < first || frame > last))) ||
    (wantsGrip && (!gripRule.success || !handValid || !propValid || !chosen.length ||
      gripRule.data.gripStartFrame < first || gripRule.data.releaseFrame > last + 1));
  const overlap = overlapDraft.scope === overlapScope ? overlapDraft : { scope: overlapScope, first: '', second: '', reason: '' };
  const overlapRequested = Boolean(overlap.first || overlap.second || overlap.reason.trim());
  const overlapValid = overlap.first !== overlap.second && Boolean(overlap.reason.trim()) &&
    [overlap.first, overlap.second].every(id => auditLayers?.some(layer => layer.id === id));
  const allEntries = history?.scope === scope ? history.entries : [];
  // Same rehearsal owner, different exact visible subset. Keep every
  // accepted job in the existing bounded history and expose only jobs for
  // the current candidates; returning to full/local resumes its own status.
  const entries = comicBeatGroup ? allEntries.filter(entry => entry.action.candidateIds.every(id =>
    id === setId || candidates.some(candidate => candidate.id === id &&
      (!entry.action.candidateVersions || entry.action.candidateVersions.some(row => row.id === id && row.version === candidate.version))))) : allEntries;
  const jobId = comicBeatGroup && !entries.some(entry => entry.action.jobId === requestedJobId)
    ? entries.at(-1)?.action.jobId : requestedJobId;
  const selected = entries.find(entry => entry.action.jobId === jobId);
  const expired = selected?.expired;
  const receipt = expired ? undefined : selected?.receipt;
  const acceptedAction = selected?.action;
  const running = receipt?.status === 'running';
  const firstValid = Number.isInteger(first) && first >= 0 && first < frameCount;
  const invalid = !firstValid || !Number.isInteger(last) || last >= frameCount || last < first || last - first >= 24;

  const updateEntry = useCallback((id: string, change: (entry: ObservationEntry) => ObservationEntry) =>
    setHistory(previous => previous?.scope !== scope ? previous : ({
      ...previous, entries: previous.entries.map(entry => entry.action.jobId === id && !entry.expired ? change(entry) : entry),
    })), [scope]);

  const markExpired = useCallback((id: string) => {
    updateEntry(id, entry => ({ ...entry, expired: true }));
    setPreview(previous => previous?.scope === scope && previous.value.jobId === id ? undefined : previous);
  }, [scope, updateEntry]);

  useEffect(() => {
    if (!jobId || !running) return;
    const update = (change: (entry: ObservationEntry) => ObservationEntry) =>
      updateEntry(jobId, entry => entry.receipt.status === 'running' ? change(entry) : entry);
    let disposed = false;
    let timer: number;
    let transportDelay = 300;
    const retry = (message: string) => {
      if (disposed) return;
      update(entry => ({ ...entry, statusError: message }));
      transportDelay = Math.min(2000, transportDelay * 2);
      timer = window.setTimeout(poll, transportDelay);
    };
    const poll = async () => {
      const order = ++requestOrder.current;
      try {
        const result = await window.pandaStage.desktopAutomation.rehearsalObservationControl({
          operation: 'status', jobId, session: { sessionId, projectId, instanceId }, expectedRevision: revision,
        });
        if (disposed) return;
        if (!result.ok) {
          if (result.code === 'NOT_FOUND') markExpired(jobId);
          else retry(result.message);
          return;
        }
        const next = ObservationReceipt.parse(result.data);
        if (screeningOnly && (next.jobId !== jobId || next.revision !== revision)) {
          retry('原观察回执的任务或版本不匹配。'); return;
        }
        transportDelay = 300;
        if (targetQueued.current?.jobId === jobId && next.jobId === jobId && !next.queued)
          targetQueued.current = undefined;
        updateEntry(jobId, entry => applyReceipt(entry, next, order));
        if (next.status === 'running') timer = window.setTimeout(poll, 300);
      } catch {
        retry('暂时无法读取观察状态，正在重试。');
      }
    };
    timer = window.setTimeout(poll, 300);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [jobId, running, sessionId, projectId, instanceId, revision, updateEntry, markExpired, screeningOnly]);

  async function checkExpired(id: string) {
    const order = ++requestOrder.current;
    // Individual playback/priority files can go missing while the job and its other frames remain valid.
    try {
      const result = await window.pandaStage.desktopAutomation.rehearsalObservationControl({
        operation: 'status', jobId: id, session, expectedRevision: revision,
      });
      if (!result.ok) {
        if (result.code === 'NOT_FOUND') markExpired(id);
        return;
      }
      const next = ObservationReceipt.parse(result.data);
      updateEntry(id, entry => applyReceipt(entry, next, order));
    } catch { /* An unavailable status channel does not establish expiry. */ }
  }

  // Only an explicitly requested target-local comparison follows scrubbing.
  // Keep one latest not-yet-submitted intent, with at most one admission IPC
  // in flight. Main retains the actual observation work and its ownership.
  const targetIntent = useRef<{ mode: 'project' | 'editorial'; context: string; key: string; generation: number } | undefined>(undefined);
  const targetGeneration = useRef(0);
  const pendingTarget = useRef<{ action: ObserveRehearsalAction; generation: number } | undefined>(undefined);
  const targetAdmission = useRef(false);
  const targetRaf = useRef<number | undefined>(undefined);
  const targetQueued = useRef<{ context: string; jobId: string } | undefined>(undefined);
  const clearTargetIntent = () => {
    targetIntent.current = undefined;
    ++targetGeneration.current;
    pendingTarget.current = undefined;
    targetQueued.current = undefined;
    if (targetRaf.current !== undefined) window.cancelAnimationFrame(targetRaf.current);
    targetRaf.current = undefined;
  };
  useLayoutEffect(() => () => {
    targetIntent.current = undefined;
    ++targetGeneration.current;
    pendingTarget.current = undefined;
    targetQueued.current = undefined;
    if (targetRaf.current !== undefined) window.cancelAnimationFrame(targetRaf.current);
  }, []);

  async function perform(action: ObserveRehearsalAction, verifySource?: () => Promise<boolean>, originSupport?: Receipt['editorialSupport'], target?: { generation: number; context: string }) {
    const current = () => !target || targetIntent.current?.generation === target.generation;
    if (!target) {
      if (busy) return;
      clearTargetIntent();
    }
    if (!current()) return;
    setBusy(true);
    setSubmissionError(undefined);
    try {
      if (shortlistActions !== undefined) {
        if (!shortlistActions.length) throw Error('当前初选已变化，请重新核对候选。');
        const versions = action.candidateIds.map(id => ({ id, version: action.continuous && id === setId ? 1 :
          candidates.find(row => row.id === id)?.version }));
        if (versions.some(row => row.version === undefined) || action.candidateVersions?.some((row, index) =>
          row.id !== versions[index]?.id || row.version !== versions[index]?.version))
          throw Error('初选候选版本已变化，请重新初选。');
        action = { ...action, candidateVersions: versions as { id: string; version: number }[] };
      }
      if (verifySource && !await verifySource()) return;
      const submittedAt = performance.now();
      const replacement = target && targetQueued.current?.context === target.context ? targetQueued.current.jobId : undefined;
      if (target) targetQueued.current = undefined;
      let response = await submit(replacement ? { ...action, continuous: { ...action.continuous!, replaceQueuedJobId: replacement } } : action);
      // A queue status may have changed since admission (started, completed,
      // shared, or retired). The latest valid intent still needs admission;
      // do not cancel an admitted background context on a failed replacement.
      if (replacement && !response.ok && response.code === 'INVALID_REQUEST' && current()) response = await submit(action);
      if (!response.ok) {
        if (!current()) return;
        setSubmissionError({ scope, message: response.message });
        const source = action.continuous?.retryOf ?? action.continuous?.reuseOf;
        if (source && (response.code === 'INVALID_REQUEST' || response.code === 'NOT_FOUND')) void checkExpired(source);
        return;
      }
      const receipt = ObservationReceipt.parse(response.data);
      if (target && (receipt.revision !== action.expectedRevision ||
          receipt.jobId !== undefined && receipt.jobId !== action.jobId ||
          JSON.stringify(receipt.priorityFrames) !== JSON.stringify(action.continuous?.priorityFrames)))
        throw Error('目标观察回执不匹配。');
      if (target && receipt.queued && receipt.status === 'running' && targetIntent.current?.context === target.context)
        targetQueued.current = { context: target.context, jobId: action.jobId };
      if (!current() && targetIntent.current?.context !== target?.context) return;
      // An admitted older running context remains intentionally inspectable
      // in history; it must never become the current target result.
      if (!current()) revokedTargetViewers.current.add(action.jobId);
      setHistory(previous => ({ scope, entries: [
        ...(previous?.scope === scope ? previous.entries.slice(-11) : []), { action, receipt, submittedAt, ...(originSupport ? { originSupport } : {}) },
      ] }));
      if (current()) setJobId(action.jobId);
    } catch { if (current()) setSubmissionError({ scope, message: '无法开始观察，请重新选择画格。' }); }
    finally { setBusy(false); }
  }

  const selectedCandidates = [setId, ...chosen.map(candidate => candidate.id)];
  const follow = followTargets?.length && !followInvalid ? { width: followWidth, height: followHeight, targets: followTargets } : undefined;
  const alignFootContactLayerId = contactLayers?.some(layer => layer.id === contactLayerId) ? contactLayerId : undefined;
  const parsedMethod = (() => {
    try { return RehearsalFollowMethodSchema.safeParse(JSON.parse(followMethodText)); }
    catch { return undefined; }
  })();
  const trialActor = followTargets?.find(point => point.layerId === alignFootContactLayerId && point.boneId);
  const occludedNames = occludedFrameText.trim() ? occludedFrameText.trim().split(/[,，、\s]+/u) : [];
  const occludedFrames = occludedNames.map(Number);
  const trialBlocked = busy || invalid || selectedCandidates.length !== 3 || !parsedMethod?.success ||
    occludedFrames.length > 24 ||
    occludedNames.some((name, i) => !/^\d+$/u.test(name) || occludedFrames[i]! < first || occludedFrames[i]! > last) ||
    new Set(occludedFrames).size !== occludedFrames.length;
  // These are output pixels for this exact actor, revision and comparison, not reusable method inputs.
  const manualScope = JSON.stringify([scope, shotId, output.width, output.height, selectedCandidates, trialActor]);
  const adviceScope = JSON.stringify([scope, first, last, output, chosen.map(row => [row.id, row.version]), trialActor, occludedFrames]);
  const manualText = manualFollow?.scope === manualScope ? manualFollow.byCandidate : {};
  const tracks: NonNullable<NonNullable<NonNullable<ObserveRehearsalAction['continuous']>['methodTrial']>['tracks']> = [];
  let manualInvalid = false;
  for (const candidateId of selectedCandidates) {
    const frames: typeof tracks[number]['frames'] = [];
    for (const row of (manualText[candidateId] ?? '').split(/\r?\n/u)) {
      if (!row.trim()) continue;
      const parts = row.trim().split(/[,，\s]+/u);
      const [frameIndex, x, y] = parts.map(Number) as [number, number, number];
      if (parts.length !== 3 || parts.some(part => !/^\d+(?:\.\d+)?$/u.test(part)) ||
          !occludedFrames.includes(frameIndex) || frames.some(frame => frame.frameIndex === frameIndex) ||
          !(x >= 0 && x < output.width && y >= 0 && y < output.height)) {
        manualInvalid = true;
        break;
      }
      frames.push({ frameIndex, points: [{ x, y }] });
    }
    if (frames.length) tracks.push({ candidateId, frames });
  }

  function trialFollowMethod(skipFollow: boolean) {
    if (trialBlocked || !parsedMethod?.success || (!skipFollow && (!trialActor || manualInvalid))) return;
    return perform({
      kind: 'observe', setId, shotId, jobId: crypto.randomUUID(), expectedRevision: revision,
      candidateIds: selectedCandidates, output,
      continuous: { startFrame: first, endFrame: last, methodTrial: {
        method: parsedMethod.data, ...(skipFollow ? {} : { target: trialActor, ...(tracks.length && { tracks }) }), occludedFrames,
      } },
    });
  }
  const priorRange = acceptedAction?.continuous;
  const overlapStart = priorRange ? Math.max(first, priorRange.startFrame) : first;
  const overlapEnd = priorRange ? Math.min(last, priorRange.endFrame) : last;
  const canReuseGroup = Boolean(receipt && !running && !invalid && !followInvalid && chosen.length && acceptedAction?.shotId === shotId &&
    priorRange && !priorRange.editorialSequenceId && !priorRange.projectTimeline && !priorRange.audit && !priorRange.flatMotionReuse && overlapStart <= overlapEnd &&
    acceptedAction.output?.width === output.width && acceptedAction.output?.height === output.height &&
    priorRange.alignFootContactLayerId === alignFootContactLayerId && JSON.stringify(priorRange.follow) === JSON.stringify(follow) &&
    receipt.candidates.some(row => row.completedFrames > 0 && selectedCandidates.includes(row.id) &&
      Array.from({ length: overlapEnd - overlapStart + 1 }, (_, i) => overlapStart + i).some(frame =>
        !row.missing.some(range => frame >= range.startFrame && frame <= range.endFrame))) &&
    (priorRange.startFrame !== first || priorRange.endFrame !== last ||
      acceptedAction.candidateIds.length !== selectedCandidates.length ||
      selectedCandidates.some(id => !acceptedAction.candidateIds.includes(id))));

  const motionTarget = !invalid && !followTargets?.length && !alignFootContactLayerId && chosen.length === 1
    ? chosen[0] : undefined;
  const motionEvidence = priorRange?.flatMotionReuse;
  const motionSource = acceptedAction && motionTarget && motionEvidence && receipt?.status === 'completed' &&
    receipt.revision === revision && acceptedAction.expectedRevision === revision && acceptedAction.setId === setId &&
    acceptedAction.shotId === shotId && acceptedAction.candidateIds.length === 1 &&
    acceptedAction.candidateIds[0] === motionEvidence.candidateId && motionEvidence.candidateId !== motionTarget.id &&
    !priorRange.audit && !priorRange.follow && !priorRange.alignFootContactLayerId &&
    priorRange.startFrame === first && priorRange.endFrame === last &&
    acceptedAction.output?.width === output.width && acceptedAction.output?.height === output.height &&
    verifiedMotionCandidate(receipt, motionEvidence.candidateId)
    ? { jobId: acceptedAction.jobId, candidateId: motionEvidence.candidateId } : undefined;
  const motionBinding = motionSource && motionTarget && JSON.stringify([scope, shotId, motionSource.jobId, motionSource.candidateId,
    motionTarget.id, first, last, output.width, output.height, currentFrame]);
  const latestMotionBinding = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    latestMotionBinding.current = motionBinding;
    return () => { latestMotionBinding.current = undefined; };
  }, [motionBinding]);

  async function verifyFlatMotionSource(source: NonNullable<typeof motionSource>, binding: string) {
    // A settled history entry is not live proof. Recheck Main ownership and
    // renderer epoch before sending a command that might otherwise render anew.
    const order = ++requestOrder.current;
    const gone = () => setSubmissionError({ scope, message: '旧版画格依据已失效，没有开始取帧。请重新留存依据。' });
    const unavailable = () => setSubmissionError({ scope, message: '暂时无法核验旧版画格，没有开始取帧。' });
    try {
      const result = await window.pandaStage.desktopAutomation.rehearsalObservationControl({
        operation: 'status', jobId: source.jobId, session, expectedRevision: revision,
      });
      if (latestMotionBinding.current !== binding) return false;
      if (!result.ok) {
        if (result.code === 'NOT_FOUND' || result.code === 'REVISION_CONFLICT' || result.code === 'STALE_SESSION') {
          markExpired(source.jobId);
          gone();
        } else unavailable();
        return false;
      }
      const next = ObservationReceipt.parse(result.data);
      if (next.jobId !== source.jobId || next.revision !== revision) {
        markExpired(source.jobId);
        gone();
        return false;
      }
      updateEntry(source.jobId, entry => applyReceipt(entry, next, order));
      if (verifiedMotionCandidate(next, source.candidateId)) return true;
      gone();
      return false;
    } catch {
      if (latestMotionBinding.current === binding) unavailable();
      return false;
    }
  }

  function startFlatMotion(borrow: boolean) {
    if (!motionTarget || (borrow && (!motionSource || !motionBinding))) return;
    const source = borrow ? motionSource : undefined;
    return perform({
      kind: 'observe', setId, shotId, jobId: crypto.randomUUID(), expectedRevision: revision,
      candidateIds: [motionTarget.id], output,
      continuous: { startFrame: first, endFrame: last, previewInitialPlayback: true,
        ...(Number.isInteger(currentFrame) && currentFrame >= first && currentFrame <= last
          ? { priorityFrames: [currentFrame] } : {}),
        ...(source && { reuseOf: source.jobId }),
        flatMotionReuse: { candidateId: motionTarget.id, ...(source && { sourceCandidateId: source.candidateId }) },
      },
    }, source && motionBinding ? () => verifyFlatMotionSource(source, motionBinding) : undefined);
  }

  function start(context?: { shot: AdjacentShot; edge: 'previous' | 'next' }, audit = false, reuseOf?: string) {
    if ((reuseOf && expired) || (!context && (invalid || followInvalid || (!audit && !chosen.length)))) return;
    const from = context ? context.edge === 'previous' ? Math.max(0, context.shot.frameCount - 12) : 0 : first;
    const to = context ? Math.min(context.shot.frameCount - 1, from + 11) : last;
    if (to < from || (audit && (globalMarkerInvalid || performanceInvalid || (overlapRequested && !overlapValid) || ((loopSeam || jointContinuity) && !!support && to === from) || invalidJoint))) return;
    const rules = audit ? {
      ...(wantsEye && eyeRule.success && { eyeOcclusion: eyeRule.data }),
      ...(wantsGrip && gripRule.success && { gripSlip: gripRule.data }),
      ...(overlapRequested && overlapValid && { stagedOverlap: { layerIds: [overlap.first, overlap.second] as [string, string],
        startFrame: from, endFrame: to, reason: overlap.reason.trim() } }),
      ...(support?.boneId && loopSeam && from < to ? { loopSeam: { layerId: support.layerId, boneId: support.boneId, startFrame: from, endFrame: to } } : {}),
      ...(jointContinuity && jointTargetSelection.length && from < to ? { jointContinuity: jointTargetSelection.flatMap(target =>
        target.boneId ? [{ layerId: target.layerId, boneId: target.boneId, startFrame: from, endFrame: to, maxStepPx: stepLimit }] : []) } : {}),
      ...(support?.boneId && !loopSeam && !jointContinuity ? { fixedSupport: { layerId: support.layerId, boneId: support.boneId, startFrame: from, endFrame: to },
        ...(intentionalSlide ? { intentionalSlide: { layerId: support.layerId, boneId: support.boneId, startFrame: from, endFrame: to } } : {}) } : {}),
      ...(sound ? { contactSound: { cueId: sound.cueId, clipId: sound.clipId, expectedOffsetMs: expectedOffset } } : {}),
      ...(note.trim() ? { notes: [{ candidateId: noteCandidate || setId, frame: noteFrame, category: noteCategory, text: note.trim(),
        ...(pickedSource && { source: { kind: pickedSource.kind, id: pickedSource.id } }),
        ...(region && { region }), ...(cause.trim() && { possibleCause: cause.trim() }) }] } : {}),
      ...(pictureCandidate ? { pictureComparison: { referenceId: setId, candidateId: pictureCandidate,
        ...(region && { region }), ...(pictureLayer && { locationLayerId: pictureLayer }) } } : {}),
    } : undefined;
    return perform({
      kind: 'observe', setId, shotId: context?.shot.id ?? shotId, jobId: crypto.randomUUID(), expectedRevision: revision,
      candidateIds: context ? [setId] : selectedCandidates,
      continuous: { startFrame: from, endFrame: to, ...(rules && { audit: rules }),
        ...(!context && !audit && !alignFootContactLayerId && { previewInitialPlayback: true }),
        ...(!context && Number.isInteger(currentFrame) && currentFrame >= from && currentFrame <= to
          ? { priorityFrames: [currentFrame] } : {}),
        ...(!context && alignFootContactLayerId && { alignFootContactLayerId }),
        ...(!context && follow && { follow }),
        ...(reuseOf && { reuseOf }),
      }, output,
    });
  }

  function buildCut(targetLocal = false): ObserveRehearsalAction | undefined {
    if (!projectWindow || targetLocal && beatTailInvalid) return;
    const { first, after, total, fps } = projectWindow;
    const { startFrame, endFrame, pose } = computeCutWindow(total, fps, first, after, first + currentFrame, 5);
    return { kind: 'observe', setId, shotId, jobId: crypto.randomUUID(), expectedRevision: revision,
      candidateIds: selectedCandidates, output, continuous: {
        projectTimeline: true, startFrame, endFrame, priorityFrames: [pose], previewInitialPlayback: targetLocal ? 'target' : true,
        ...(targetLocal && beatAnchor && { beatAnchor }),
      } };
  }

  function buildEditorialCut(targetSeconds: 3 | 5, targetLocal = false): ObserveRehearsalAction | undefined {
    if (!editorial?.fps || !selectedSeqOccurrence || editorial.frameCount <= 0 || !targetValid || targetLocal && beatTailInvalid) return;
    const { first, last } = selectedSeqOccurrence;
    const { startFrame, endFrame, pose } = computeCutWindow(
      editorial.frameCount, editorial.fps, first, last + 1, targetFrame, targetSeconds,
    );
    return { kind: 'observe', setId, shotId, jobId: crypto.randomUUID(), expectedRevision: revision,
      candidateIds: selectedCandidates, output, continuous: {
        editorialSequenceId: editorial.id, editorialOccurrenceId: selectedSeqOccurrence.id,
        startFrame, endFrame, priorityFrames: [pose, pose - 1, pose + 1].filter(frame => frame >= startFrame && frame <= endFrame), previewInitialPlayback: targetLocal ? 'target' : true,
        ...(targetLocal && beatAnchor && { beatAnchor }),
      } };
  }

  // Context changes (including candidate version, occurrence, source anchor
  // and project generation) disarm following, never silently observe another
  // creative choice. A new explicit target action can arm the new context.
  const targetContext = (mode: 'project' | 'editorial') => JSON.stringify([scope, mode, output, selectedCandidates, targetFollowingDisabled,
    candidates.map(row => [row.id, row.version]), beatAnchor, beatTailInvalid,
    mode === 'project' ? projectWindow : [editorial?.id, editorial?.fps, editorial?.frameCount, selectedSeqOccurrence]]);
  const targetKey = (mode: 'project' | 'editorial') => JSON.stringify([targetContext(mode), mode === 'project' ? currentFrame : targetFrame]);

  async function flushTarget() {
    const pending = pendingTarget.current, intent = targetIntent.current;
    if (targetAdmission.current || !pending || !intent || pending.generation !== intent.generation) return;
    pendingTarget.current = undefined;
    targetAdmission.current = true;
    try { await perform(pending.action, undefined, undefined, intent); }
    finally {
      targetAdmission.current = false;
      if (pendingTarget.current && targetRaf.current === undefined) {
        targetRaf.current = window.requestAnimationFrame(() => { targetRaf.current = undefined; void flushTarget(); });
      }
    }
  }
  function armTarget(mode: 'project' | 'editorial', action: ObserveRehearsalAction) {
    if (targetFollowingDisabled) return;
    clearTargetIntent();
    const generation = ++targetGeneration.current;
    targetIntent.current = { mode, context: targetContext(mode), key: targetKey(mode), generation };
    pendingTarget.current = { action, generation };
    void flushTarget();
  }
  useLayoutEffect(() => {
    const intent = targetIntent.current;
    if (!intent) return;
    if (intent.context !== targetContext(intent.mode)) { clearTargetIntent(); return; }
    const key = targetKey(intent.mode);
    if (key === intent.key) return;
    const generation = ++targetGeneration.current;
    targetIntent.current = { ...intent, key, generation };
    const action = intent.mode === 'project' ? buildCut(true) : buildEditorialCut(5, true);
    pendingTarget.current = action ? { action, generation } : undefined;
    if (targetRaf.current === undefined) targetRaf.current = window.requestAnimationFrame(() => {
      targetRaf.current = undefined;
      void flushTarget();
    });
  });
  function watchCut(targetLocal = false) {
    const action = buildCut(targetLocal);
    if (action) return targetLocal ? armTarget('project', action) : perform(action);
  }
  function watchEditorialCut(targetSeconds: 3 | 5, targetLocal = false) {
    const action = buildEditorialCut(targetSeconds, targetLocal);
    if (action) return targetLocal ? armTarget('editorial', action) : perform(action);
  }

  function retry() {
    if (expired || !acceptedAction?.continuous || acceptedAction.continuous.editorialSequenceId ||
        acceptedAction.expectedRevision !== revision) return;
    return perform({ ...acceptedAction, jobId: crypto.randomUUID(),
      continuous: { ...acceptedAction.continuous, reuseOf: undefined, retryOf: acceptedAction.jobId } });
  }

  const [prioritySelection, setPrioritySelection] = useState<{ jobId: string; frame: number; audit?: true }>();
  const priorityOptions = receipt?.priorityFrames ?? [];
  const auditFrames = [...new Set(receipt?.candidates.flatMap(row =>
    performancePictureFrames(row.audit?.performanceReview)) ?? [])];
  const auditSelected = !!prioritySelection?.audit && prioritySelection.jobId === jobId && auditFrames.includes(prioritySelection.frame);
  const selectedPriorityFrame = prioritySelection && prioritySelection.jobId === jobId &&
    (auditSelected || priorityOptions.includes(prioritySelection.frame)) ? prioritySelection.frame : priorityOptions[0];
  const laneReadable = (frame: number, row: Receipt['candidates'][number]) =>
    row.completedFrames > 0 && !row.missing.some(range => frame >= range.startFrame && frame <= range.endFrame);
  const actionPriority = acceptedAction?.continuous?.priorityFrames?.[0];
  const editorialPriority = acceptedAction?.continuous?.editorialSequenceId;
  const expectedPose = editorialPriority ? targetFrame
    : presetTarget && presetTarget.jobId === jobId && presetTarget.context === presetContext ? actionPriority
    : acceptedAction?.continuous?.projectTimeline && projectWindow ? projectWindow.first + currentFrame : currentFrame;
  const expectedLanes = acceptedAction?.continuous?.flatMotionReuse
    ? [motionTarget?.id] : acceptedAction?.shotId !== shotId ? [setId] : selectedCandidates;
  const scopeApplicable = acceptedAction && receipt &&
    (!editorialPriority || (editorialPriority === editorial?.id && targetValid)) &&
    acceptedAction.candidateIds.length === expectedLanes.length &&
    acceptedAction.candidateIds.every((id, index) => id === expectedLanes[index]) &&
    (!acceptedAction.continuous?.editorialOccurrenceId || acceptedAction.continuous.editorialOccurrenceId === manualOccurrence?.id) &&
    (acceptedAction.output ?? DEFAULT_OBSERVATION_OUTPUT_SIZE).width === output.width &&
    (acceptedAction.output ?? DEFAULT_OBSERVATION_OUTPUT_SIZE).height === output.height &&
    receipt.candidates.every(row => row.id === setId || candidates.some(candidate =>
      candidate.id === row.id && (candidate.version === undefined || candidate.version === row.version)));
  const priorityApplicable = scopeApplicable && actionPriority === expectedPose;
  const auditApplicable = scopeApplicable && auditSelected && !running && !!acceptedAction?.continuous?.audit;
  const priorityFrame = (priorityApplicable && !auditSelected || auditApplicable) && selectedPriorityFrame !== undefined &&
    (auditApplicable ? receipt?.candidates.some(row => row.audit?.retainedFrames.some(range =>
      selectedPriorityFrame >= range.startFrame && selectedPriorityFrame <= range.endFrame))
      : receipt?.priorityFramesReady || receipt?.candidates.some(row => laneReadable(selectedPriorityFrame, row)))
    ? selectedPriorityFrame : undefined;
  // Scope includes selection history and precision as well as the observed frame.
  // A→B→A must not resurrect an asynchronous read from the first A.
  const priorityContextBinding = JSON.stringify([scope, jobId, selectedPriorityFrame, auditSelected, currentFrame, output, acceptedAction?.output,
    acceptedAction?.continuous?.follow, targetScope, targetFrame, selectedCandidates,
    candidates.map(row => [row.id, row.version]), receipt?.candidates.map(row => [row.id, row.version])]);
  const priorityBinding = JSON.stringify([priorityContextBinding, priorityFrame,
    receipt?.candidates.map(row => priorityFrame !== undefined && laneReadable(priorityFrame, row))]);
  useLayoutEffect(() => setPriorityError(undefined), [priorityContextBinding]);
  // Revoke only an opened target-local viewer as its original selection
  // loses authority. Full saved context and the running capture are retained.
  const revokedTargetViewers = useRef(new Set<string>());
  const targetViewer = useRef<{ binding: string; jobId: string; session: typeof session; revision: number } | undefined>(undefined);
  const targetPreviewApplicable = priorityApplicable && !targetFollowingDisabled && !beatTailInvalid &&
    JSON.stringify(acceptedAction?.continuous?.beatAnchor) === JSON.stringify(beatAnchor);
  const targetViewerBinding = targetPreviewApplicable ? JSON.stringify([scope, jobId, actionPriority, targetFrame, expectedPose, beatAnchor,
    editorialPriority, acceptedAction?.continuous?.editorialOccurrenceId, output, expectedLanes, candidates.map(row => [row.id, row.version])]) : undefined;
  const revokeTargetViewer = useCallback(() => {
    const viewer = targetViewer.current;
    if (!viewer) return;
    targetViewer.current = undefined;
    revokedTargetViewers.current.add(viewer.jobId);
    void window.pandaStage.desktopAutomation.rehearsalObservationControl({
      operation: 'invalidate-target-preview', jobId: viewer.jobId, session: viewer.session, expectedRevision: viewer.revision,
    }).catch(() => { /* Main also expires viewers against their retained scope. */ });
  }, []);
  useLayoutEffect(() => {
    if (targetViewer.current && targetViewer.current.binding !== targetViewerBinding) revokeTargetViewer();
  }, [targetViewerBinding, revokeTargetViewer]);
  useLayoutEffect(() => () => revokeTargetViewer(), [revokeTargetViewer]);
  const priorityGeneration = useRef(0);
  const latestPriority = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    latestPriority.current = priorityBinding;
    priorityGeneration.current++;
    setPreview(undefined);
    setReadingPriority(false);
    return () => { latestPriority.current = undefined; priorityGeneration.current++; };
  }, [priorityBinding]);
  const shownPreview = !expired && priorityFrame !== undefined && preview?.scope === scope &&
    preview.binding === priorityBinding && preview.value.jobId === jobId ? preview.value : undefined;
  // The coordinates can be reused later only as a separately entered common
  // ROI. Image-derived coordinates belong to the exact retained lane and job.
  const markerBinding = JSON.stringify([overlapScope, stageSize, jobId, currentFrame,
    editorialPriority ? selectedPriorityFrame : undefined, receipt?.candidates.map(row => [row.id, row.version])]);
  useLayoutEffect(() => {
    setPictureMarker(prior => prior && !prior.stale && prior.binding !== markerBinding ? { ...prior, stale: true } : prior);
  }, [markerBinding]);
  const markerCurrent = pictureMarker && !pictureMarker.stale && pictureMarker.binding === markerBinding &&
    !expired && scopeApplicable && pictureMarker.source.jobId === jobId &&
    receipt?.candidates.some(row => row.id === pictureMarker.source.id && row.version === pictureMarker.source.version);
  const globalMarkerInvalid = wantsEye && !!pictureMarker && (!markerCurrent || pictureMarker.editorial);
  const editorialMarkerCurrent = markerCurrent && pictureMarker?.editorial && pictureMarker.source.frameIndex === targetFrame;
  const explicitComparison = chosen.find(row => row.id === pictureCandidate);
  const editorialComparison = pictureMarker && editorialMarkerCurrent && pictureMarker.source.id !== setId
    ? chosen.find(row => row.id === pictureMarker.source.id &&
      (row.version === undefined || row.version === pictureMarker.source.version))
    : !pictureMarker || editorialMarkerCurrent
      ? explicitComparison ?? (chosen.length === 1 ? chosen[0] : undefined) : undefined;
  const editorialVersions = pictureMarker && editorialMarkerCurrent
    ? selectedCandidates.flatMap(id => {
      const version = receipt?.candidates.find(row => row.id === id)?.version;
      return version === undefined ? [] : [{ id, version }];
    }) : undefined;
  const editorialMarkerInvalid = !!pictureMarker && (!editorialMarkerCurrent ||
    editorialVersions?.length !== selectedCandidates.length);
  async function showPriority() {
    if (shownPreview) { setPreview(undefined); return; }
    if (!jobId || expired || priorityFrame === undefined || readingPriority || !acceptedAction || !receipt) return;
    const generation = ++priorityGeneration.current;
    const current = () => latestPriority.current === priorityBinding && priorityGeneration.current === generation;
    setReadingPriority(true);
    setPriorityError(undefined);
    try {
      const result = await window.pandaStage.desktopAutomation.rehearsalObservationControl({
        operation: 'read-priority', jobId, session, expectedRevision: revision, frameIndex: priorityFrame,
      });
      if (!current()) return;
      if (!result.ok) {
        setPriorityError({ binding: priorityContextBinding, message: result.message });
        if (result.code === 'NOT_FOUND') void checkExpired(jobId);
        return;
      }
      const value = PriorityPreview.parse(result.data);
      const returned = [...value.rows, ...(value.missingRows ?? [])];
      const actual = new Map(returned.map(row => [row.id, row]));
      const valid = value.jobId === jobId && value.frameIndex === priorityFrame &&
        actual.size === returned.length && actual.size === acceptedAction.candidateIds.length &&
        acceptedAction.candidateIds.every(id => {
          const row = actual.get(id), candidate = receipt.candidates.find(item => item.id === id);
          // Priority PNGs are retained full output; following crops only affect playback.
          const dimensions = acceptedAction.output ?? DEFAULT_OBSERVATION_OUTPUT_SIZE;
          return row && candidate?.version === row.version &&
            ('reason' in row || (row.width === dimensions.width && row.height === dimensions.height));
        });
      if (!valid) { setPriorityError({ binding: priorityContextBinding, message: '优先画格的版本或数量已变化，请重新读取。' }); return; }
      setPreview({ scope, binding: priorityBinding, value });
    } catch { if (current()) setPriorityError({ binding: priorityContextBinding, message: '优先画格暂时无法打开。' }); }
    finally { if (current()) setReadingPriority(false); }
  }

  async function approveOcclusionPicture(frameIndex: number, candidateVersion: number, action: 'approve' | 'problem' | 'locate' = 'approve') {
    if (!jobId || expired || !scopeApplicable || busy) return;
    const generation = priorityGeneration.current;
    const snapshot = editorProjectStore.getSnapshot();
    const eye = receipt?.candidates.find(row => row.id === setId && row.version === candidateVersion)?.audit?.performanceReview?.eye;
    const outputScope = eye?.outputScope;
    if (!snapshot || snapshot.project.id !== projectId || snapshot.revision !== revision ||
      editorProjectStore.getProjectInstanceId() !== instanceId || !eye || !outputScope?.exclusiveFrames.includes(frameIndex)) return;
    try {
      const result = await window.pandaStage.desktopAutomation.rehearsalObservationControl({
        operation: 'read-occlusion-picture', jobId, session, expectedRevision: revision,
        candidateId: setId, candidateVersion, frameIndex, ...(action !== 'approve' && { problem: true }),
      });
      if (!result.ok) throw Error(result.message);
      const picture = OcclusionPictureReferenceSchema.parse(result.data);
      if (latestPriority.current !== priorityBinding || priorityGeneration.current !== generation ||
        picture.jobId !== jobId || picture.projectId !== projectId || picture.revision !== revision || picture.shotId !== shotId ||
        picture.candidateId !== setId || picture.candidateVersion !== candidateVersion || picture.frame !== frameIndex ||
        picture.sequenceId !== outputScope.sequenceId || picture.occurrenceId !== outputScope.occurrenceId || picture.takeId !== outputScope.takeId ||
        picture.subjectLayerId !== eye.input.subjectLayerId || picture.occluderLayerId !== eye.input.occluderLayerId ||
        picture.regionKind !== eye.input.regionKind || !(['x', 'y', 'width', 'height'] as const).every(key => picture.region[key] === eye.input.eyeRegion[key]) ||
        editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instanceId) return;
      if (action === 'locate') { jumpToEyeLocation?.(picture); return; }
      const saved = editorProjectStore.editProject(project => recordRetainedOcclusionPicture(project, picture, action === 'problem' ? 'problem' : picture.regionKind === 'hand' ? 'visible-hand' : 'occlusion'), {
        label: action === 'problem' ? '记录真实画格返修批注' : picture.regionKind === 'hand' ? '记录可见手框与真实留档' : '记录有意遮挡与真实留档',
        guard: { snapshot, projectInstanceId: instanceId, onStale: () => Error('工程已变化，请重新观察。') },
      });
      // The old observation scope is invalid as soon as the mark increments
      // revision. Only carry this exact author-selected picture through its
      // own mark-only commit, using the returned canonical project.
      if (action === 'problem' && jumpToEyeLocation) {
        const after = editorProjectStore.getSnapshot();
        const marks = saved.shots.find(shot => shot.id === picture.shotId)?.reviewMarks?.filter(mark =>
          stableReceiptJson(mark.retainedProblem?.retainedPicture) === stableReceiptJson(picture)) ?? [];
        if (after?.project !== saved || editorProjectStore.getProjectInstanceId() !== instanceId ||
          after.revision !== snapshot.revision + (saved === snapshot.project ? 0 : 1) || marks.length !== 1 ||
          !isReviewMarkOnlyChange(snapshot.project, after.project, shotId)) return;
        jumpToEyeLocation(picture, { before: snapshot, after, markId: marks[0]!.id });
      }
    } catch (error) {
      if (latestPriority.current === priorityBinding && priorityGeneration.current === generation)
        updateEntry(jobId, entry => ({ ...entry, controlError: error instanceof Error ? error.message : '无法关联此留档。' }));
    }
  }

  async function control(operation: 'open' | 'open-target-preview' | 'cancel') {
    if (!jobId || expired) return;
    if (operation === 'cancel') { clearTargetIntent(); revokeTargetViewer(); }
    const targetOpen = operation === 'open-target-preview' || operation === 'open' && !receipt?.playbackAvailable &&
      acceptedAction?.continuous?.previewInitialPlayback === 'target';
    if (targetOpen && (!targetPreviewApplicable || revokedTargetViewers.current.has(jobId))) return;
    if (targetOpen && targetViewerBinding) {
      targetViewer.current = { binding: targetViewerBinding, jobId, session, revision };
    }
    const order = ++requestOrder.current;
    try {
      const result = await window.pandaStage.desktopAutomation.rehearsalObservationControl({
        operation: targetOpen ? 'open-target-preview' : operation, jobId, session, expectedRevision: revision,
      });
      if (targetOpen && targetViewer.current?.binding !== targetViewerBinding) return;
      if (!result.ok) {
        if (result.code === 'NOT_FOUND' && operation === 'cancel') markExpired(jobId);
        else {
          updateEntry(jobId, entry => ({ ...entry, controlError: result.message }));
          if (result.code === 'NOT_FOUND') void checkExpired(jobId);
        }
      } else {
        const next = operation === 'cancel' ? ObservationReceipt.parse(result.data) : undefined;
        updateEntry(jobId, entry => ({ ...(next ? applyReceipt(entry, next, order) : entry), controlError: undefined }));
      }
    } catch { updateEntry(jobId, entry => ({ ...entry, controlError: '无法操作这次观察。' })); }
  }

  if (screeningOnly) return <section aria-label="累计预算正式观察">
    <p>仅执行已核对初选给出的精确观察窗口。无自动取图或补取。</p>
    {shortlistActions?.map(({ label, action }) => <Button key={label}
      disabled={busy || !action.screening || action.setId !== setId || action.expectedRevision !== revision ||
        action.shotId !== shotId || !action.candidateVersions?.every(row => candidates.some(candidate =>
          candidate.id === row.id && candidate.version === row.version))}
      onClick={() => void perform({ ...action, jobId: crypto.randomUUID() })}>{label}</Button>)}
    {entries.length > 1 && <label>原观察任务<select value={jobId} disabled={busy} onChange={event => { clearTargetIntent(); setJobId(event.target.value); }}>
      {entries.map(({ action, receipt: recorded }, i) => <option key={action.jobId} value={action.jobId}>
        第 {i + 1} 组 · {recorded.screeningSettlement === 'durable' ? '已结算' : recorded.status === 'running' ? '待结算' : '结果待核验'}
      </option>)}
    </select></label>}
    {running && <p role="status">{receipt?.screeningSettlement === 'settling' ? '画格取得结束，原观察预算正在持久结算。' : '原任务正在等待或取得画格。'}</p>}
    {receipt && !running && acceptedAction && receipt.screeningSettlement === 'durable' &&
      <p role="status">原观察预算已持久结算；可核对原任务。</p>}
    {receipt && !running && acceptedAction && receipt.screeningSettlement !== 'durable' &&
      <p role="alert">取帧状态与预算结算不同：原观察预算结果待核验。请使用“核对原观察任务”，不要重新提交。原任务编号：{acceptedAction.jobId}</p>}
    {receipt && !running && acceptedAction && !acceptedAction.continuous && receipt.candidates.length === acceptedAction.candidateVersions?.length &&
      acceptedAction.candidateVersions?.every(version => receipt.candidates.some(row => row.id === version.id && row.version === version.version)) &&
      <p role="status">原任务已核对可读画格 {receipt.candidates.reduce((n, row) => n + (row.retainedFrameCount ?? 0), 0)} 张；未人工查看。</p>}
    {receipt?.playbackAvailable && <Button onClick={() => void control('open')}>播放原任务对照</Button>}
    {running && acceptedAction?.continuous && <Button onClick={() => void control('cancel')}>停止原任务</Button>}
    {submissionError?.scope === scope && <p role="alert">{submissionError.message}</p>}
  </section>;

  return <section className="rehearsal-continuous" aria-label="连续对照">
    {!!reachBones?.length && <details><summary>几何外伸与缺帧</summary>
      <p>按校准骨点与躯干矩形求值，不传图，不代表实际轮廓或可见比例。</p>
      <label>指尖骨点<select value={reachTip} disabled={busy} onChange={e => setReachTip(e.target.value)}>
        <option value="">选择指尖</option>{reachBones.map(bone => <option key={bone.key} value={bone.key}>{bone.label}</option>)}
      </select></label>
      <label>指尖局部坐标<input value={reachOffset} disabled={busy} placeholder="x,y" onChange={e => setReachOffset(e.target.value)} /></label>
      <label>躯干骨点<select value={reachTorso} disabled={busy} onChange={e => setReachTorso(e.target.value)}>
        <option value="">选择躯干</option>{reachBones.map(bone => <option key={bone.key} value={bone.key}>{bone.label}</option>)}
      </select></label>
      <label>躯干局部框（排除手臂）<input value={reachBox} disabled={busy} placeholder="x,y,宽,高" onChange={e => setReachBox(e.target.value)} /></label>
      <label>暂不测的帧（可选）<input value={reachOmit} disabled={busy} placeholder="120,122" onChange={e => setReachOmit(e.target.value)} /></label>
      <Button variant="secondary" disabled={busy || invalid || !reachProbe.success || !reachWindow.success || numbers(reachOffset).length !== 2 ||
        numbers(reachBox).length !== 4 || !chosen.length || reachWindow.data.kind !== 'reach-window'}
        onClick={() => { if (!reachProbe.success || !reachWindow.success || reachWindow.data.kind !== 'reach-window') return;
          void perform({ kind: 'observe', setId, shotId, jobId: crypto.randomUUID(), expectedRevision: revision,
            candidateIds: selectedCandidates, samples: reachWindow.data, delivery: 'geometry', reachProbe: reachProbe.data }); }}>只测几何外伸</Button>
    </details>}

    {comicBeatComparison && <Button disabled={busy || !candidates.length || candidates.some(row => row.version === undefined)}
      onClick={() => {
        setChoice(null);
        if (comicBeatComparison.editorialOccurrenceId) {
          setSeqOccBinding({ scope: clueScope, occurrenceId: comicBeatComparison.editorialOccurrenceId });
          const appearance = seqOccurrences.find(row => row.id === comicBeatComparison.editorialOccurrenceId);
          const boundScope = JSON.stringify([clueScope, appearance?.id, appearance?.takeId, comicSelectionScope]);
          setTargetDraft({ scope: boundScope, frame: String(comicBeatComparison.priorityFrames?.[0] ?? appearance?.first ?? 0) });
        }
        const beat = comicBeatComparison.beatAnchor;
        setSoundKey(beat ? beat.cueId + ':' + beat.clipId : '');
        setBeatTail(beat?.tailMs?.toString() ?? '');
        const comparisonJobId = crypto.randomUUID();
        if (!comicBeatComparison.editorialSequenceId) setPresetTarget({ jobId: comparisonJobId, context: presetContext });
        void perform({ kind: 'observe', setId, shotId, jobId: comparisonJobId, expectedRevision: revision,
          candidateIds: [setId, ...candidates.map(row => row.id)],
          candidateVersions: [{ id: setId, version: 1 }, ...candidates.map(row => ({ id: row.id, version: row.version! }))],
          continuous: comicBeatComparison, output });
      }}>原版与候选共同节拍对照</Button>}
    {shortlistActions?.length ? <section aria-label="初选后续正式观察">
      <p>按初选给出的精确候选版本与画格取证；不自动开始，不把声画采样当作审片结论。</p>
      {shortlistActions.map(({ label, action }) => <Button key={label} disabled={busy || action.setId !== setId ||
        action.expectedRevision !== revision || action.shotId !== shotId || !action.candidateVersions?.every(row =>
          candidates.some(candidate => candidate.id === row.id && candidate.version === row.version))}
        onClick={() => void perform({ ...action, jobId: crypto.randomUUID() })}>{label}</Button>)}
    </section> : null}
    <div className="rehearsal-continuous-controls">
      <label>起始帧 <input type="number" min={0} max={frameCount - 1} value={Number.isNaN(first) ? '' : first}
        onChange={event => setFirst(event.target.valueAsNumber)} disabled={busy} /></label>
      <label>结束帧 <input type="number" min={firstValid ? first : 0}
        max={firstValid ? Math.min(frameCount - 1, first + 23) : frameCount - 1} value={Number.isNaN(last) ? '' : last}
        onChange={event => setLast(event.target.valueAsNumber)} disabled={busy} /></label>
      {!!contactLayers?.length && <label>落脚对齐 <select value={contactLayerId} disabled={busy}
        onChange={event => setContactLayerId(event.target.value)}><option value="">不对齐</option>
        {contactLayers.map(layer => <option key={layer.id} value={layer.id}>{layer.label}</option>)}
      </select></label>}
      <Button onClick={() => void start()} disabled={busy || !chosen.length || invalid || followInvalid}>连续对照</Button>
      {!!beatOptions?.length && <label>关联拟音 <select aria-label="关联拟音" value={beatSound ? soundKey : ''} disabled={busy}
        onChange={event => { setSoundKey(event.target.value); setBeatTail(''); }}><option value="">不指定响点</option>
        {beatOptions.map(({ cueId, clipId, label }) =>
          <option key={cueId + ':' + clipId} value={cueId + ':' + clipId}>{label}</option>)}
      </select></label>}
      {beatSound && <label>必要尾音（毫秒） <input type="number" min={1} max={30000} placeholder="全部尾音" value={beatTail} disabled={busy}
        onChange={event => setBeatTail(event.target.value)} /></label>}
      {projectWindow && projectWindow.after > projectWindow.first && <>
        <Button variant="secondary" onClick={() => void watchCut(true)} disabled={busy || targetFollowingDisabled || !chosen.length || beatTailInvalid}>先看当前拍附近</Button>
        <Button variant="secondary" onClick={() => void watchCut()} disabled={busy || !chosen.length}>
          {projectWindow.total >= 5 * projectWindow.fps && 5 * projectWindow.fps <= MAX_PROJECT_REHEARSAL_FRAMES ? '连看 5 秒' : '连看前后'}
        </Button></>}
      {canReuseGroup && <Button disabled={busy} onClick={() => void start(undefined, false, acceptedAction?.jobId)}>
        复用原组画格
      </Button>}
      {motionTarget && (motionSource
        ? <Button variant="secondary" disabled={busy} onClick={() => void startFlatMotion(true)}>沿用相同画格</Button>
        : <Button variant="secondary" disabled={busy} onClick={() => void startFlatMotion(false)}>留存此版画格依据</Button>)}
      {entries.length > 1 && <label>观察任务 <select value={jobId} disabled={busy}
        onChange={event => { clearTargetIntent(); setJobId(event.target.value); }}>
        {entries.map(({ action, expired }, index) => <option key={action.jobId} value={action.jobId}>
          第 {index + 1} 组 · {action.continuous?.editorialSequenceId ? '作品序列 · ' : action.continuous?.projectTimeline ? '全片 · ' : ''}F{action.continuous?.startFrame}–{action.continuous?.endFrame}{expired && ' · 已过期'}
        </option>)}
      </select></label>}
      {acceptedAction?.continuous?.previewInitialPlayback === 'target' && !targetPreviewApplicable &&
        <span role="status">旧目标观察（非当前落点）；已停止旧目标试听，仍可查看完整上下文。</span>}
      {receipt?.queued && running && <span role="status">已受理，等待取帧</span>}
      {receipt && running && !receipt.queued && !receipt.candidates.length && <span role="status">已受理</span>}
      {running && <Button onClick={() => void control('cancel')}>停止取帧</Button>}
      {auditSelected && <Button variant="secondary" onClick={() => setPrioritySelection(undefined)}>
        {priorityOptions.length ? '返回优先画格' : '退出疑点留档选择'}</Button>}
      {priorityApplicable && !auditSelected && priorityOptions.length > 1 && <label>优先画格 <select aria-label="优先画格" value={selectedPriorityFrame}
        onChange={event => jobId && setPrioritySelection({ jobId, frame: Number(event.target.value) })}>
        {priorityOptions.map(frame => <option key={frame} value={frame}>F{frame}</option>)}</select></label>}
      {priorityFrame !== undefined && !shownPreview && <span role="status">{auditApplicable ? '可查看疑点画格。' : receipt?.priorityFramesReady
        ? 'Main 优先画格已可读；客户端尚未确认呈现。' : '部分优先画格可读；其余画格尚未齐全。'}</span>}
      {(shownPreview || priorityFrame !== undefined) && <Button disabled={readingPriority} onClick={() => void showPriority()}>
        {shownPreview ? '收起优先画格' : '查看 F' + priorityFrame + ' 对照'}
      </Button>}
      {(receipt?.playbackAvailable || (receipt?.prefixPlaybackFrames?.length &&
        (acceptedAction?.continuous?.previewInitialPlayback !== 'target' || targetPreviewApplicable && !revokedTargetViewers.current.has(jobId!)))) ?
        <Button onClick={() => void control('open')}>{receipt.playbackAvailable ? '播放对照'
          : acceptedAction?.continuous?.previewInitialPlayback === 'target' ? '播放目标附近' : receipt.prefixAudioUnavailable ? '静音看开头' : '先看开头'}</Button> : null}
      {receipt?.playbackAvailable && receipt.prefixPlaybackFrames?.length && acceptedAction?.continuous?.beatAnchor &&
        targetPreviewApplicable && !revokedTargetViewers.current.has(jobId!) &&
        <Button variant="secondary" onClick={() => void control('open-target-preview')}>重看节拍短片</Button>}
      {receipt?.beatPreview?.status === 'available' && targetPreviewApplicable && !revokedTargetViewers.current.has(jobId!) && <span role="status">节拍范围 F{receipt.beatPreview.startFrame}–F{receipt.beatPreview.endFrame}；
        {receipt.beatPreview.lanes?.some(lane => lane.sound === 'silent')
          ? '明确静音的拟音：' + receipt.beatPreview.lanes.filter(lane => lane.sound === 'silent').map(lane => receipt.candidates.find(row => row.id === lane.candidateId)?.label ?? '候选').join('、') + '。'
          : '同期声已备妥。'}需原速试听。</span>}
      {receipt?.beatPreview?.status === 'full-context' && <span role="status">节拍需要完整选段，保留完整播放。</span>}
      {receipt?.beatPreview?.status === 'unavailable' && <span role="status">{({
        'anchor-unverified': '所选拟音和动作接点尚不能核实。', 'outside-context': '所选响点或尾音超出完整选段。',
        'short-window-budget': '必要尾音需要更长选段。', 'frames-missing': '共同节拍画格不全。',
        'sound-unavailable': '同期声未能核实，并非静音。', 'publication-failed': '局部播放未能生成。',
        'retained-evidence-lost': '局部声画已失效。', 'stale-observation': '工程或观察范围已失效。',
        'cancelled': '观察已停止。', 'not-planned': '节拍计划未能完成。',
      })[receipt.beatPreview.reason ?? 'publication-failed']} 可查看目标静帧或完整选段。</span>}
      {receipt?.progress && acceptedAction?.continuous?.beatAnchor && <ObservationStageTimings receipt={receipt} />}
      {receipt?.prefixAudioUnavailable && !receipt.playbackAvailable &&
        <span role="status">开头同期声已失效。</span>}
      {receipt && !running && !priorRange?.editorialSequenceId &&
        (receipt.status !== 'completed' || receipt.candidates.some(row => row.missing.length > 0)) &&
        <Button disabled={busy} onClick={() => void retry()}>补取缺帧</Button>}
      {editorial && <details><summary>跨切对照 · {editorial.label}</summary>
        <p>作品序列帧从 0 开始。一次最多 {MAX_PROJECT_REHEARSAL_FRAMES} 帧，可按选定出镜跨切连看。</p>
        {editorial.fps && selectedSeqOccurrence && <div className="rehearsal-continuous-controls">
          {seqOccurrences.length > 1 && <label>出镜 <select aria-label="序列出镜" value={selectedSeqOccurrence.id} disabled={busy}
            onChange={event => {
              const selected = seqOccurrences.find(row => row.id === event.target.value);
              if (!selected) return;
              setSeqOccBinding({ scope: clueScope, occurrenceId: selected.id });
              if (selected.first > lastInSequence || selected.last < firstInSequence) setEditorialDraft(undefined);
            }}>
            {seqOccurrences.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
          </select></label>}
          {editorial.frameCount >= 3 * editorial.fps && <Button variant="secondary" disabled={busy || !chosen.length || !targetValid}
            onClick={() => void watchEditorialCut(3)}>连看 3 秒</Button>}
          <Button variant="secondary" disabled={busy || targetFollowingDisabled || !chosen.length || !targetValid || beatTailInvalid}
            onClick={() => void watchEditorialCut(5, true)}>先看目标附近</Button>
          <Button variant="secondary" disabled={busy || !chosen.length || !targetValid}
            onClick={() => void watchEditorialCut(5)}>
            {editorial.frameCount >= 5 * editorial.fps
              ? 5 * editorial.fps <= MAX_PROJECT_REHEARSAL_FRAMES ? '连看 5 秒' : '连看 ' + MAX_PROJECT_REHEARSAL_FRAMES + ' 帧'
              : '连看余段'}
          </Button>
        </div>}
        <label>序列起始帧 <input type="number" min={0} max={editorial.frameCount - 1} value={sequenceRange.first}
          onChange={event => setEditorialDraft({ ...sequenceRange, sequenceId: editorial.id, first: event.target.value })} disabled={busy} /></label>
        <label>序列结束帧 <input type="number" min={0} max={editorial.frameCount - 1} value={sequenceRange.last}
          onChange={event => setEditorialDraft({ ...sequenceRange, sequenceId: editorial.id, last: event.target.value })} disabled={busy} /></label>
        {manualOccurrence && <label>目标序列帧 <input type="number" min={manualOccurrence.first} max={manualOccurrence.last} value={targetText}
          onChange={event => setTargetDraft({ scope: targetScope, frame: event.target.value })}
          disabled={busy && !(targetAdmission.current && targetIntent.current?.mode === 'editorial' &&
            targetIntent.current.context === targetContext('editorial'))} /></label>}
        {outsideOccurrence && <span role="status">选段需包含所选出镜的画格。</span>}
        <Button disabled={busy || !chosen.length || editorialInvalid} onClick={() => void perform({
          kind: 'observe', setId, shotId, jobId: crypto.randomUUID(), expectedRevision: revision, candidateIds: selectedCandidates, output,
          continuous: { editorialSequenceId: editorial.id,
            ...(manualOccurrence && { editorialOccurrenceId: manualOccurrence.id }),
            startFrame: firstInSequence, endFrame: lastInSequence,
            ...(lastInSequence - firstInSequence + 1 > 12 ? { previewInitialPlayback: true } : {}) },
        })}>跨切连续对照</Button>
        {!!editorial.reviewOccurrences?.length && <details>
          <summary>指定出镜疑点</summary>
          <p>选择实际出镜与疑点帧。取前后邻帧、原版及所选候选，按正式混音试听，不更改工程。</p>
          <label>疑点出镜 <select value={clueOccurrence} onChange={event => {
            const appearance = editorial.reviewOccurrences?.find(row => row.id === event.target.value);
            setClueBinding(appearance ? { scope: clueScope, occurrenceId: appearance.id, takeId: appearance.takeId ?? null } : undefined);
            setClueLayer(''); setClueSource(''); setClueAirborne(false); resetDeformation(); setCluePage(0); setContinuityChoice(''); resetSeamDetails();
            setClueFrame(appearance ? String(appearance.first) : '');
          }} disabled={busy}><option value="">选择实际出镜</option>
            {editorial.reviewOccurrences.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>
          <label>疑点序列帧 <input type="number" min={clueAppearance?.first} max={clueAppearance?.last} value={clueFrame}
            onChange={event => {
              setClueFrame(event.target.value); setClueSource(''); setClueAirborne(false); resetDeformation(); setCluePage(0); setContinuityChoice(''); resetSeamDetails();
            }} disabled={busy || !clueAppearance} /></label>
          <label>核对层次 <select value={clueCategory} onChange={event => {
            const category = event.target.value;
            if (category === 'binding' || category === 'timing' || category === 'composition') setClueCategory(category);
          }} disabled={busy}><option value="binding">编辑目标与绑定</option><option value="timing">段落接触与时序</option>
            <option value="composition">实播构图与遮挡</option></select></label>
          {clueTargets && <p>本次出镜源时刻：{clueTargets.sourceTimeMs} ms。</p>}
          {clueTargets && !!clueTargets.layers.length && <label>疑点对象 <select value={clueLayer} onChange={event => {
            setClueLayer(event.target.value); setClueSource(''); setClueAirborne(false); resetDeformation(); setCluePage(0); setContinuityChoice(''); resetSeamDetails();
          }} disabled={busy}>
            <option value="">不指定图层</option>{clueTargets.layers.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}</select></label>}
          {seamChoices.length > 0 && <label>切前后关节 <select value={seam?continuityChoice:''} disabled={busy}
            onChange={event=>{setContinuityChoice(event.target.value);resetSeamDetails();}}>
            <option value="">不检查关节连续性</option>{seamChoices.map(entry=><option key={seamChoiceKey(entry)} value={seamChoiceKey(entry)}>{entry.label}</option>)}
          </select></label>}
          {seam && <details><summary>道具与校准头向（可选）</summary>
            {!!details?.props.length && <label>切前后道具与握点 <select value={seamProp?seamDetailsDraft.prop:''} disabled={busy}
              onChange={event=>setSeamDetailsDraft(prev=>({...prev,prop:event.target.value,exemption:''}))}>
              <option value="">不检查道具</option>{details.props.map(row=><option key={detailKey(row)} value={detailKey(row)}>{row.label}</option>)}
            </select></label>}
            {seamProp && (['leftOwner','rightOwner'] as const).map(side=><label key={side}>{side==='leftOwner'?'切前':'切后'}预期绑定
              <select value={seamDetailsDraft[side]} disabled={busy}
                onChange={event=>setSeamDetailsDraft(prev=>({...prev,[side]:event.target.value==='unowned'?'unowned':'selected-actor'}))}>
                <option value="selected-actor">随指定角色</option><option value="unowned">已释放（无父级）</option>
              </select></label>)}
            {!!details?.heads.length&&!!details.targets.length&&<>
              <label>校准头部 <select value={head?seamDetailsDraft.head:''} disabled={busy}
                onChange={event=>setSeamDetailsDraft(prev=>({...prev,head:event.target.value,exemption:'',...(!event.target.value&&{target:'',leftAxis:'',rightAxis:''})}))}>
                <option value="">不检查头向</option>{details.heads.map(row=><option key={detailKey(row)} value={detailKey(row)}>{row.label}</option>)}
              </select></label>
              {head&&<><label>切前后明确目标 <select value={target?seamDetailsDraft.target:''} disabled={busy}
                onChange={event=>setSeamDetailsDraft(prev=>({...prev,target:event.target.value}))}>
                <option value="">选择目标</option>{details.targets.map(row=><option key={detailKey(row)} value={detailKey(row)}>{row.label}</option>)}
              </select></label>
              {(['leftAxis','rightAxis'] as const).map(side=><label key={side}>{side==='leftAxis'?'切前':'切后'}头部局部正向角（度）
                <input type="number" min={-360} max={360} value={seamDetailsDraft[side]} disabled={busy}
                  onChange={event=>setSeamDetailsDraft(prev=>({...prev,[side]:event.target.value}))}/></label>)}</>}
            </>}
            <label>故意跳切仅豁免 <select value={seamDetailsDraft.exemption} disabled={busy}
              onChange={event=>setSeamDetailsDraft(prev=>({...prev,exemption:event.target.value as typeof prev.exemption}))}>
              <option value="">不豁免</option><option value="joint-displacement">关节跳位</option>
              {seamProp&&<><option value="prop-displacement">道具跳位</option><option value="grip-offset">握点偏移</option><option value="ownership">持有或释放状态</option></>}
              {head&&target&&<option value="gaze-heading">校准头向</option>}
            </select></label>
            {seamDetailsDraft.exemption&&<p>理由填写在疑点记录；其他差异仍保留。</p>}
          </details>}
          {clueOptions.length > 0 && <label>疑点原生事件 <select value={clueSource} onChange={event => {
            setClueSource(event.target.value); setClueAirborne(false); resetDeformation();
          }} disabled={busy}>
            <option value="">只核定位</option>{clueOptions.map(row => <option key={auditSourceOption(row)} value={auditSourceOption(row)}>
              {row.label}</option>)}</select></label>}
          {maxCluePage > 0 && <div>
            <Button variant="secondary" disabled={busy || visibleCluePage === 0}
              onClick={() => setCluePage(visibleCluePage - 1)}>上一页事件</Button>
            <span> {visibleCluePage + 1} / {maxCluePage + 1} </span>
            <Button variant="secondary" disabled={busy || visibleCluePage === maxCluePage}
              onClick={() => setCluePage(visibleCluePage + 1)}>下一页事件</Button>
          </div>}
          {clueLayer && clueNative?.kind === 'timeline-event' && <label><input type="checkbox" checked={clueAirborne}
            onChange={event => { setClueAirborne(event.target.checked); resetDeformation(); }} disabled={busy} />该事件内是故意腾空</label>}
          {clueNative?.kind==='timeline-event' && clueTargets && !!clueTargets.deformationBones?.length && <>
            <label>有意关节逐帧位移规则 <select value={deformation.bone} disabled={busy} onChange={event=>{
              setClueAirborne(false); setDeformation(prev=>({...prev,bone:event.target.value}));}}>
              <option value="">不声明位移规则</option>{clueTargets.deformationBones.map(row=><option key={row.id} value={row.id}>{row.label}</option>)}
            </select></label>
            {deformation.bone && <>
              <label>位移阈值 px <input type="number" min="0" value={deformation.limit} onChange={event=>setDeformation(prev=>({...prev,limit:event.target.value}))}/></label>
              <label>事件内开始偏移 ms <input type="number" min="0" value={deformation.start} onChange={event=>setDeformation(prev=>({...prev,start:event.target.value}))}/></label>
              <label>事件内结束偏移 ms（不含） <input type="number" min="1" value={deformation.end} onChange={event=>setDeformation(prev=>({...prev,end:event.target.value}))}/></label>
            </>}
          </>}
          <label>预期 <input value={clueExpectation} maxLength={180} onChange={event => setClueExpectation(event.target.value)} disabled={busy}/></label>
          <label>疑点记录 <input value={clueNote} maxLength={180} onChange={event => setClueNote(event.target.value)} disabled={busy}/></label>
          {declareAirborne && (clueAirborne || deformation.bone) && <Button variant="secondary" disabled={busy || !clueValid} onClick={() => {
            if (clue.success && clueValid && clueAppearance) declareAirborne(editorial.id, clue.data, revision, clueAppearance.takeId ?? null);
          }}>{deformation.bone ? "保存本次出镜有意关节位移声明" : "保存本次出镜故意腾空声明"}</Button>}
          <Button disabled={busy || !chosen.length || !clueValid} onClick={() => {
            if (!clue.success || !clueValid) return;
            void perform({ kind: 'observe', setId, shotId, jobId: crypto.randomUUID(), expectedRevision: revision,
              candidateIds: selectedCandidates, output, continuous: { editorialSequenceId: editorial.id,
                editorialReview: clue.data, startFrame: Math.max(0, clue.data.frame - 1), endFrame: Math.min(editorial.frameCount - 1, clue.data.frame + 1) } });
          }}>定位疑点并比较邻帧</Button>
          {jumpToEditorialClue && <Button variant="secondary" disabled={busy || !clueValid} onClick={() => {
            if (clue.success && clueValid && clueAppearance) {
              jumpToEditorialClue(editorial.id, clue.data, revision, clueAppearance.takeId ?? null);
            }
          }}>在当前序列定位疑点</Button>}
          {clueBinding && !clueSelection && <p role="status">作品版本已变，请重新选择实际出镜。</p>}
          {jumpToEditorialClue && <p>当前序列打开在指定画格并暂停，不表示已核查；原版及候选的冻结邻帧仍用上方对照。</p>}
        </details>}
      </details>}
      {adjacentShots?.previous && <Button disabled={busy}
        onClick={() => void start({ shot: adjacentShots.previous!, edge: 'previous' })}>查看前镜原版</Button>}
      {adjacentShots?.next && <Button disabled={busy}
        onClick={() => void start({ shot: adjacentShots.next!, edge: 'next' })}>查看后镜原版</Button>}
    </div>
    <details><summary>观察画面设置</summary>
      <div className="rehearsal-continuous-controls">
        <label>原景分辨率 <select value={format} disabled={busy}
          onChange={event => setFormat(z.enum(['default', '720p', 'native']).parse(event.currentTarget.value))}>
          <option value="default">{defaultOutput.width}×{defaultOutput.height}（默认）</option>
          <option value="720p">1280×720</option>
          {stageSize && (defaultOutput.width !== stageSize.width || defaultOutput.height !== stageSize.height) &&
            <option value="native">{stageSize.width}×{stageSize.height}（原生像素）</option>}
        </select></label>
        {!!followTargets?.length && <>
          <label>跟拍框宽 <input type="number" min={2} max={output.width} disabled={busy}
            value={Number.isNaN(followWidth) ? '' : followWidth} onChange={event => setCropWidth(event.currentTarget.valueAsNumber)} /></label>
          <label>跟拍框高 <input type="number" min={2} max={output.height} disabled={busy}
            value={Number.isNaN(followHeight) ? '' : followHeight} onChange={event => setCropHeight(event.currentTarget.valueAsNumber)} /></label>
          {(cropWidth !== undefined || cropHeight !== undefined) && <Button variant="secondary" disabled={busy}
            onClick={() => { setCropWidth(undefined); setCropHeight(undefined); }}>跟拍框恢复默认</Button>}
        </>}
      </div>
      {followInvalid && <span role="alert">跟拍框须在原景尺寸内，宽高至少 2 像素。</span>}
    </details>
    <details><summary>借用三版跟拍方法</summary>
      <p>只带跟拍框比例和对照方式，不带演员、步态或旧画格。试用不改工程和长期默认。</p>
      {receipt?.reusableFollowMethod && <Button variant="secondary" disabled={busy}
        onClick={() => setFollowMethodText(JSON.stringify(receipt.reusableFollowMethod))}>取本次已核验的方法</Button>}
      <label>方法文本<textarea maxLength={512} value={followMethodText} disabled={busy}
        onChange={event => setFollowMethodText(event.target.value)} /></label>
      {followMethodText.trim() && !parsedMethod?.success && <p role="alert">无法识别此版本的方法文本。</p>}
      <label>我已确认遮挡的帧（逗号分隔）<input maxLength={180} value={occludedFrameText} disabled={busy}
        onChange={event => setOccludedFrameText(event.target.value)} /></label>
      <p>选原版和两个演法。在「落脚对齐」选本镜演员并绑定本演员的跟拍骨点；已标遮挡的帧保留原景，可补手标再试。</p>
      {!trialBlocked && trialActor && (occludedFrames.length > 0 || Object.values(manualText).some(value => value.trim())) && <details>
        <summary>为遮挡帧补手标（可选）</summary>
        <p>每行填「帧号 X Y」，坐标从 {output.width}×{output.height} 原景左上角算。只填已标遮挡的帧；留空就保留原景。</p>
        {[{ id: setId, label: '原版' }, ...chosen].map(row => <label key={row.id}>{row.label} 手标
          <textarea maxLength={1500} value={manualText[row.id] ?? ''} onChange={event => {
            const value = event.currentTarget.value;
            setManualFollow(previous => ({ scope: manualScope,
              byCandidate: { ...(previous?.scope === manualScope ? previous.byCandidate : {}), [row.id]: value } }));
          }} />
        </label>)}
        {manualInvalid && <p role="alert">请删除或更正无效手标：每个版本的帧号须在已标遮挡列表内且不重复，坐标须落在原景内。</p>}
      </details>}
      <Button variant="secondary" disabled={trialBlocked || !trialActor || manualInvalid} onClick={() => void trialFollowMethod(false)}>按新演员试用</Button>
      <Button variant="secondary" disabled={trialBlocked} onClick={() => void trialFollowMethod(true)}>跳过跟拍，试原景三版</Button>
      {receipt?.methodTrial && <p role="status">本次仅试用，收益未测。</p>}
      {methodWritable && <details><summary>工程内方法选择与回退</summary>
        <p>条件：{followMethodProcedure.inputs.join('、')}。{followMethodProcedure.expected}</p>
        <p>步骤：{followMethodProcedure.steps.join('；')}。{followMethodProcedure.fallback}</p>
        {methodLibrary?.active && <div>
          <strong>已明确启用：{methodLibrary.active.condition}</strong>
          <Button variant="secondary" disabled={busy} onClick={() => setFollowMethodText(JSON.stringify(methodLibrary.active!.method))}>载入启用方法</Button>
          <Button variant="secondary" disabled={busy} onClick={() => saveMethodDecision({ kind: 'disable', activeId: methodLibrary.active!.id })}>停用并保留回退</Button>
        </div>}
        {methodLibrary?.paused && <Button variant="secondary" disabled={busy}
          onClick={() => saveMethodDecision({ kind: 'resume', pausedId: methodLibrary.paused!.id })}>恢复停用方法</Button>}
        {methodLibrary?.previous && <Button variant="secondary" disabled={busy}
          onClick={() => saveMethodDecision({ kind: 'restore', previousId: methodLibrary.previous!.id })}>恢复上一认可方法</Button>}
        {methodLibrary?.proposal ? <div>
          <strong>{methodLibrary.proposal.trialApproved ? '已获准试用：' : '待确认猜想：'}{methodLibrary.proposal.condition}</strong>
          {methodLibrary.proposal.trialApproved ? <>
            <Button variant="secondary" disabled={busy} onClick={() => setFollowMethodText(JSON.stringify(methodLibrary.proposal!.method))}>载入获准试用方法</Button>
            <Button disabled={busy} onClick={() => saveMethodDecision({ kind: 'activate', proposalId: methodLibrary.proposal!.id })}>明确启用此方法</Button>
          </> : <Button variant="secondary" disabled={busy}
            onClick={() => saveMethodDecision({ kind: 'approve-trial', proposalId: methodLibrary.proposal!.id })}>批准试用（不启用）</Button>}
          <Button variant="secondary" disabled={busy} onClick={() => saveMethodDecision({ kind: 'discard', proposalId: methodLibrary.proposal!.id })}>放弃猜想</Button>
        </div> : <>
          <label>适用条件<input maxLength={200} value={methodCondition} onChange={e => setMethodCondition(e.target.value)} /></label>
          <label>遇到遮挡时的提醒（可选）<input maxLength={200} value={methodOccludedAdvice} onChange={e => setMethodOccludedAdvice(e.target.value)} /></label>
          <Button variant="secondary" disabled={busy || !parsedMethod?.success || !methodCondition.trim()} onClick={() => {
            if (parsedMethod?.success) saveMethodDecision({ kind: 'propose', method: parsedMethod.data, condition: methodCondition,
              ...(methodOccludedAdvice.trim() && { occludedAdvice: methodOccludedAdvice }) });
          }}>仅保留方法猜想</Button>
        </>}
        {occludedFrames.length > 0 && parsedMethod?.success && [methodLibrary?.active, methodLibrary?.proposal?.trialApproved ? methodLibrary.proposal : undefined]
          .filter(record => record?.occludedAdvice && JSON.stringify(record.method) === JSON.stringify(parsedMethod.data))
          .map(record => <FollowAdviceConfirmation key={JSON.stringify([adviceScope, record!.id, record!.condition, record!.occludedAdvice])}
            condition={record!.condition} advice={record!.occludedAdvice!} disabled={trialBlocked || !trialActor} />)}
        <p>保存方法会更新工程修订，旧候选不会自动执行或写入。</p>
        {methodNotice && <p role="status">{methodNotice}</p>}
      </details>}

    </details>
    {!expired && priorityError?.binding === priorityContextBinding && <span role="alert">{priorityError.message}</span>}
    {shownPreview && acceptedAction && <PriorityPresentation key={priorityBinding} value={shownPreview} laneOrder={acceptedAction.candidateIds}
      submittedAt={selected?.submittedAt}
      eyeMarker={stageSize && acceptedAction.shotId === shotId && scopeApplicable && !!auditLayers?.length && !busy && !acceptedAction.region &&
        !acceptedAction.continuous?.follow && !acceptedAction.continuous?.projectTimeline &&
        (!acceptedAction.continuous?.editorialSequenceId || acceptedAction.continuous.editorialOccurrenceId === manualOccurrence?.id && priorityFrame === targetFrame) &&
        acceptedAction.output?.fit !== 'crop' ? { ...stageSize, mark: (region, kind, source) => {
          if (latestPriority.current !== priorityBinding || source.jobId !== jobId || source.frameIndex !== priorityFrame ||
              !receipt?.candidates.some(row => row.id === source.id && row.version === source.version)) return;
          setPerformanceDraft({ ...perf, region });
          setRegionKindDraft({ scope: overlapScope, kind });
          setPictureMarker({ binding: markerBinding, source, editorial: !!editorialPriority });
        } } : undefined} />}
    <details><summary>审片疑点</summary>
      {!!followTargets?.some(target => target.boneId) && <label>本段审查骨点
        <select value={support ? supportKey : ''} onChange={event => { setSupportKey(event.target.value); setIntentionalSlide(false); setAdditionalJointKeys([]); }} disabled={busy}>
          <option value="">不查骨点</option>{followTargets.map((target, index) => target.boneId &&
            <option key={target.layerId + ':' + target.boneId} value={target.layerId + ':' + target.boneId}>跟拍骨点 {index + 1}</option>)}
        </select></label>}
      {support && <label><input type="checkbox" disabled={busy} checked={loopSeam}
        onChange={event => { setLoopSeam(event.target.checked); if (event.target.checked) setJointContinuity(false); }} />明示本段循环端点骨点应重合（不查固定支撑）</label>}
      {support && <label><input type="checkbox" disabled={busy} checked={jointContinuity}
        onChange={event => { setJointContinuity(event.target.checked); if (event.target.checked) setLoopSeam(false); }} />按相邻帧查骨点位移（不查固定支撑）</label>}
      {support && jointContinuity && <>
        <label>逐帧位移上限（px）<input type="number" min="0.1" max="1000" step="0.1" value={jointStepLimit}
          onChange={event => setJointStepLimit(event.target.value)} disabled={busy} /></label>
        {jointOtherTargets.map((target, index) => {
          const key = target.layerId + ':' + target.boneId;
          const checked = additionalJointKeys.includes(key);
          return <label key={key}><input type="checkbox" checked={checked} disabled={busy || !checked && jointTargetSelection.length >= 4}
            onChange={event => setAdditionalJointKeys(old => event.target.checked ? [...old, key] : old.filter(value => value !== key))} />
            同时检查另一跟拍骨点 {index + 1}</label>;
        })}
      </>}
      {support && !loopSeam && !jointContinuity && <label><input type="checkbox" disabled={busy} checked={intentionalSlide}
        onChange={event => setIntentionalSlide(event.target.checked)} />本段有意滑行</label>}
      {!!auditLayers && auditLayers.length > 1 && <details><summary>允许本段两层有意相叠</summary>
        {(['first', 'second'] as const).map((key, index) => <label key={key}>第 {index + 1} 层
          <select value={overlap[key]} disabled={busy} onChange={event => setOverlapDraft({ ...overlap, [key]: event.currentTarget.value })}>
            <option value="">选择图层</option>
            {auditLayers.map(layer => <option key={layer.id} value={layer.id}>{layer.label}</option>)}
          </select></label>)}
        <label>相叠理由<input maxLength={120} value={overlap.reason} disabled={busy}
          onChange={event => setOverlapDraft({ ...overlap, reason: event.currentTarget.value })} /></label>
        {overlapRequested && !overlapValid && <p role="alert">须选择两个不同图层并填写理由。</p>}
      </details>}
      {!!auditLayers && auditLayers.length > 1 && <details><summary>眼部遮挡及握持滑动</summary>
        {([['eyeLayer', '遮挡物'], ['subject', '眼部角色'], ['handLayer', '手所在图层'], ['propLayer', '道具图层']] as const).map(([key, label]) =>
          <label key={key}>{label}<select value={perf[key]} disabled={busy} onChange={event => setPerf(key, event.currentTarget.value)}>
            <option value="">不指定</option>{auditLayers.map(layer => <option key={layer.id} value={layer.id}>{layer.label}</option>)}
          </select></label>)}
        {([['handMark', '手上标记', handMarks], ['propMark', '道具标记', propMarks]] as const).map(([key, label, marks]) =>
          (marks.length > 0 || perf[key]) && <label key={key}>{label}<select value={perf[key]} disabled={busy}
            onChange={event => setPerf(key, event.currentTarget.value)}>
            <option value="">手动标点</option>
            {perf[key] && !marks.some(mark => mark.id === perf[key]) && <option value={perf[key]} disabled>标记已失效</option>}
            {marks.map(mark => <option key={mark.id} value={mark.id}>{gripMarkLabel(mark, marks)}</option>)}
          </select></label>)}
        {([['region', '眼框舞台显示坐标 x,y,宽,高', '120,80,32,16'], ['ignored', '故意遮眼帧（逗号分隔）', ''],
          ['handPart', '手部件 ID', ''], ['handPoint', '手握点（部件归一化 x,y）', '0.5,0.5'],
          ['propPart', '道具部件 ID', ''], ['propPoint', '道具握点（部件归一化 x,y）', '0.5,0.5'],
          ['gripStart', '握住帧（含，默认窗口首帧）', String(first)], ['release', '松手帧（不含，默认窗口尾帧之后）', String(last + 1)],
          ['occluded', '已知遮挡帧（逗号分隔）', ''], ['intentional', '故意偏移帧（保留测量）', '']] as const).filter(([key]) =>
            !(perf.handMark && (key === 'handPart' || key === 'handPoint')) &&
            !(perf.propMark && (key === 'propPart' || key === 'propPoint'))).map(([key, label, placeholder]) =>
          <label key={key}>{label}<input value={perf[key]} placeholder={placeholder} maxLength={200} disabled={busy}
            onChange={event => setPerf(key, event.currentTarget.value)} /></label>)}
        {pictureMarker && <p role={markerCurrent ? 'status' : 'alert'}>{markerCurrent
          ? pictureMarker.source.label + ' · F' + pictureMarker.source.frameIndex + ' 图上标注' +
            (editorialComparison && pictureMarker.editorial ? ' · 与原版对照：' + editorialComparison.label : '')
          : '标注来源已变化，请重新在画格上标注或手动填写共用区域。'}</p>}
        {manualOccurrence && editorial && !editorialComparison && !editorialMarkerInvalid &&
          <p>原版或共用框请在「与原版逐帧比像素」选择对照候选。</p>}
        {manualOccurrence && editorial && <Button variant="secondary" disabled={busy || !targetValid || !eyeRule.success || !editorialComparison || editorialMarkerInvalid ||
          !stageSize || output.width * stageSize.height !== output.height * stageSize.width || output.fit === 'crop'}
          onClick={() => {
            if (!stageSize || !eyeRule.success || !targetValid || !editorialComparison || editorialMarkerInvalid) return;
            const eye = eyeRule.data.eyeRegion;
            const x = Math.floor(eye.x * output.width / stageSize.width), y = Math.floor(eye.y * output.height / stageSize.height);
            const width = Math.ceil((eye.x + eye.width) * output.width / stageSize.width) - x;
            const height = Math.ceil((eye.y + eye.height) * output.height / stageSize.height) - y;
            const roi = { x, y, width, height };
            if (!observationRegionFits(roi, output.width, output.height)) return;
            const startFrame = Math.max(manualOccurrence.first, targetFrame - 1), endFrame = Math.min(manualOccurrence.last, targetFrame + 1);
            void perform({ kind: 'observe', setId, shotId, jobId: crypto.randomUUID(), expectedRevision: revision,
              candidateIds: selectedCandidates, output,
              ...(editorialVersions && { candidateVersions: editorialVersions }),
              continuous: { editorialSequenceId: editorial.id,
                editorialOccurrenceId: manualOccurrence.id, startFrame, endFrame, priorityFrames: [targetFrame],
                audit: { eyeOcclusion: { ...eyeRule.data, ignoredFrames: [] },
                  pictureComparison: { referenceId: setId, candidateId: editorialComparison.id, region: roi } } } });
          }}>查所选出镜眼框与真实画格</Button>}
        {performanceInvalid && <p role="alert">请选择有效的图层、框或握点及窗口；握持比较至少需一个候选。</p>}
      </details>}
      {sound && <label>预期声画偏移（毫秒） <input type="number" min={-20000} max={20000} disabled={busy}
        value={Number.isNaN(expectedOffset) ? '' : expectedOffset} onChange={event => setExpectedOffset(event.target.valueAsNumber)} /></label>}
      <label>与原版逐帧比像素<select value={pictureCandidate} onChange={event => setPictureCandidate(event.target.value)} disabled={busy}>
        <option value="">不比像素</option>
        {chosen.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      </select></label>
      <label>原景区域（x,y,宽,高；留空整图）
        <input value={pictureRegion} placeholder="120,80,320,240" maxLength={45} disabled={busy}
          onChange={event => setPictureRegion(event.target.value)} />
      </label>
      {pictureCandidate && auditLayers?.length ? <label>回跳时选中的对象（不归因）
        <select value={pictureLayer} onChange={event => setPictureLayer(event.target.value)} disabled={busy}>
          <option value="">只回到时间</option>{auditLayers.map(layer => <option key={layer.id} value={layer.id}>{layer.label}</option>)}
        </select>
      </label> : null}
      <details><summary>记下已看片的疑点</summary>
        <label>版本 <select value={noteCandidate} onChange={event => setNoteCandidate(event.target.value)} disabled={busy}>
          <option value="">原版</option>{chosen.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.label}</option>)}
        </select></label>
        <label>问题<select value={noteCategory} onChange={event => setNoteCategory(AuthoredReviewIssueSchema.parse(event.target.value))}
          disabled={busy}>
          {Object.entries(AuthoredReviewIssueLabels).map(([category, label]) => <option value={category} key={category}>{label}</option>)}
        </select></label>
        <label>原景帧 <input type="number" min={firstValid ? first : 0} max={last} value={Number.isNaN(noteFrame) ? '' : noteFrame}
          onChange={event => setNoteFrame(event.target.valueAsNumber)} disabled={busy} /></label>
        <label>观察记录 <input maxLength={180} value={note} onChange={event => setNote(event.target.value)} disabled={busy} /></label>
        {auditSources?.length ? <label>精确源位置<select value={noteSource} onChange={event => setNoteSource(event.target.value)} disabled={busy}>
          <option value="">只记录画格</option>{auditSources.map(row =>
            <option key={row.kind + ':' + row.id} value={row.kind + ':' + row.id}>{row.label}</option>)}
        </select></label> : null}
        <label>疑似起因（人工选填）<input maxLength={180} value={cause} onChange={event => setCause(event.target.value)} disabled={busy} /></label>
      </details>
      <Button variant="secondary" disabled={busy || invalid || followInvalid || noteInvalid || pictureInvalid || globalMarkerInvalid || performanceInvalid || (overlapRequested && !overlapValid) || ((loopSeam || jointContinuity) && !!support && first === last) || invalidJoint ||
        (!!sound && (!Number.isInteger(expectedOffset) || Math.abs(expectedOffset) > 20000))}
        onClick={() => void start(undefined, true)}>取帧并查疑点</Button>
    </details>
    <div className="rehearsal-continuous-controls" aria-label="观察的候选">
      <span>原版</span>
      {candidates.map(candidate => <label key={candidate.id}><input type="checkbox"
        checked={chosen.some(row => row.id === candidate.id)}
        disabled={busy || (chosen.length >= 4 && !chosen.some(row => row.id === candidate.id))}
        onChange={event => {
          const next = new Set(chosen.map(row => row.id));
          if (event.target.checked) next.add(candidate.id); else next.delete(candidate.id);
          setChoice(next);
        }} />{candidate.label}</label>)}
    </div>
    {receipt?.reviewGroups?.length ? <details><summary>同源疑点 · {receipt.reviewGroups.length} 组</summary>
      {receipt.reviewGroups.map(group => <details key={group.id}>
        <summary>{{ support: '同一脚部支撑', loop: '同一循环骨点', joint: '相同相邻骨点位移规则', sound: '同一接触声', layer: '同一画面对象', note: '人工独立记录' }[group.kind]} · {group.entries.length} 条</summary>
        {group.entries.map((entry, index) => <p key={entry.candidateId + ':' + entry.frame + ':' + index}>
          {entry.label} · F{entry.frame} · {entry.message}
          {entry.observedRun && entry.observedRun.endFrame !== entry.observedRun.startFrame &&
            ' · 连续留档 F' + entry.observedRun.startFrame + '–F' + entry.observedRun.endFrame}
          {entry.observedRun?.peak && ' · 峰值 ' + entry.observedRun.peak.distance.toFixed(1) + ' px'}
          {entry.missingFrames.length + entry.supportUnchecked.length + entry.outsideSelection.length + (entry.geometryUnchecked?.length ?? 0) + (entry.jointUnchecked?.length ?? 0) > 0 && ' · 含未查范围（见留档）'}
          {entry.retained && entry.timeMs !== undefined && receipt.editorialReview?.technique?.kind!=='intentional-deformation' && jumpToAudit &&
            <Button variant="secondary" onClick={() => jumpToAudit(group.shotId,
              { timeMs: entry.timeMs!, layerIds: entry.layerIds, clipId: group.clipId, source: entry.source,
                ...(group.boneId && { boneId: group.boneId }) }, receipt.revision, entry.candidateId,
                receipt.candidates.find(row => row.id === entry.candidateId)?.version)}>{group.boneId ? '定位支撑帧' : '回跳'}</Button>}
        </p>)}
      </details>)}
    </details> : null}
    {!running && motionEvidence && receipt?.flatMotionReuse?.status === 'invalidated' &&
      <p role="status">渲染环境已变化，旧画格不再作为依据。</p>}
    {!running && motionEvidence && receipt?.flatMotionReuse?.status === 'fresh' &&
      <p role="status">未能核验可沿用的画格，按当前版本尝试重新取帧。
        {receipt.flatMotionReuse.reason && ({ 'no-equivalent-frames': '没有可证明等价的留存画格。',
          'original-media-not-verified': '原素材未能重新核验。',
          'renderer-epoch-not-verified': '渲染器环境已变化或不可核验。' })[receipt.flatMotionReuse.reason]}</p>}
    {!running && receipt?.status === 'completed' && motionEvidence && !motionEvidence.sourceCandidateId &&
      !receipt.candidates.some(row => row.id === motionEvidence.candidateId && row.verifiedMotionFrames) &&
      <p role="status">画格已取，但当前镜头或渲染环境不能留存动作复用依据。</p>}
    {receipt?.editorialReview && <p>F{receipt.editorialReview.frame} · {receipt.editorialReview.note}。预期：{receipt.editorialReview.expectation}。
      {' '}{({ binding: '绑定不等于可见。', timing: '记录时点不等于实际听感。', composition: '对象存在不等于最终可见，需人工查看画格。' })[receipt.editorialReview.category]}
      {' '}{receipt.playbackAvailable ? '打开播放对照可看前后邻帧。' : '还没有可打开的播放对照；缺失可从同一出镜重取。'}</p>}
    {receipt?.editorialReview && receipt.revision === revision && priorRange?.editorialSequenceId &&
      priorRange.editorialSequenceId === editorial?.id && priorRange.editorialReview &&
      jumpToEditorialClue && !running && <Button variant="secondary" disabled={busy}
        onClick={() => jumpToEditorialClue(priorRange.editorialSequenceId!, priorRange.editorialReview!, receipt.revision)}>
        在当前序列定位本次疑点
      </Button>}
    {receipt && <ul aria-live="polite">
      {receipt.candidates.map((row, i) => <li key={i}>{row.label}：{row.completedFrames}/{row.totalFrames}
        {!running && motionEvidence?.candidateId === row.id && row.verifiedMotionFrames
          ? ' · 可核验画格依据 ' + row.verifiedMotionFrames + ' 帧' : ''}
        {!running && motionEvidence?.candidateId === row.id && receipt.flatMotionReuse?.status === 'verified' &&
          row.reusedFrames !== undefined && ' · 已沿用 ' + row.reusedFrames + ' 帧'}
        {!running && row.rasterWork && <details><summary>本版有回执子任务的取图路径（{row.rasterWork.measured}/{row.rasterWork.acceptedCaptures} 次接受画格已记录）</summary>
          <p>绘制：整面 {row.rasterWork.paint.full ?? 0} · 裁剪绘制 {row.rasterWork.paint.clipped ?? 0} · 未重绘 {row.rasterWork.paint.unchanged ?? 0} · 未知 {row.rasterWork.paint.unknown ?? 0}。裁剪绘制不代表跳过场景遍历。</p>
          <p>合成：整景后裁 {row.rasterWork.composition['observation-crop'] ?? 0} · 对齐区域合成 {row.rasterWork.composition['aligned-region'] ?? 0} · 未知合成 {row.rasterWork.composition.unknown ?? 0}；读回：全 RAW {row.rasterWork.readback['full-raw'] ?? 0} · 差量 RAW {row.rasterWork.readback['patch-raw'] ?? 0} · 无变化 RAW {row.rasterWork.readback['unchanged-raw'] ?? 0} · PNG 取图编码 {row.rasterWork.readback.png ?? 0}。</p>
          {row.rasterWork.fullReadFallbacks !== undefined && <p>拒绝不匹配的差量后完整读回 {row.rasterWork.fullReadFallbacks} 次 · 未接受差量 {row.rasterWork.rejectedPatchBytes ?? 0} 字节。完整读回不等于整景重绘。</p>}
        </details>}
        {row.error ? ' · ' + row.error : ''}{row.audioError ? ' · ' + row.audioError : ''}
        {!!row.followFallbackFrames?.length && ' · 未定位或跳过：' +
          row.followFallbackFrames.map(frame => 'F' + frame).join('、') + '（保留原景，可手标）'}
        {!running && row.missing.length > 0 && ' · 缺 ' + row.missing.map(range =>
          range.startFrame === range.endFrame ? 'F' + range.startFrame : 'F' + range.startFrame + '–F' + range.endFrame).join('、') + ' 帧'}
        {!running && row.geometry?.reach && (() => {
          const reach = row.geometry.reach;
          const coverage = reach.coverageWindow;
          return <div><p>校准框外伸（非实际轮廓）· 已测 {coverage?.measuredFrames ?? row.completedFrames}/{coverage?.expectedFrames ?? row.totalFrames} 帧；可见比例未知</p>
            {!!coverage?.missingFrames.length && <p>未覆盖：{coverage.missingFrames.map(gap => 'F' + gap.startFrame + '–F' + gap.endFrame).join('、')}</p>}
            {reach.outsideIntervals?.map(run => <p key={run.startFrame}>外伸 F{run.startFrame}–F{run.endFrame} · {run.durationMs} ms</p>)}
            {reach.peakOutsideSample && <p>已测峰值 {reach.peakOutsideSample.protrusionPx?.toFixed(2)} px · F{reach.peakOutsideSample.frameIndex}
              {jumpToAudit && (row.id === setId || row.version !== undefined && candidates.some(candidate => candidate.id === row.id && candidate.version === row.version)) &&
                <Button variant="secondary" disabled={busy} onClick={() => jumpToAudit(shotId, {
                  timeMs: reach.peakOutsideSample!.shotTimeMs, layerIds: [reach.probe.tip.layerId], boneId: reach.probe.tip.boneId,
                }, receipt.revision, row.id, row.version)}>定位峰值</Button>}</p>}
          </div>;
        })()}
        {!running && row.editorialEvidence && <p>
          {row.editorialEvidence.position ? '核对位置：作品 ' + row.editorialEvidence.position.timeMs + ' ms / 源镜 ' +
            row.editorialEvidence.position.sourceTimeMs + ' ms' : '未定位到同一实际出镜'}
          {' · '}{({ matched: '原生定位已核对', unavailable: '缺同一对象或事件依据', 'not-requested': '未指定对象或事件' })[row.editorialEvidence.authored]}
          {row.editorialEvidence.technique && (' · ' + (row.editorialEvidence.technique.recorded ? '已保存声明 · ' : '') + ({
            'declared-in-window': row.editorialEvidence.technique.kind === 'intentional-miss'
              ? '有意漏接（导演声明、实际接触未核验），其他疑点仍需核对' : row.editorialEvidence.technique.kind==='intentional-deformation' ? '指定关节位移声明（仅限规则及窗口）' : '故意腾空（导演声明），其他疑点仍需核对',
            'outside-window': '不在声明时段',
            unavailable: row.editorialEvidence.technique.kind === 'intentional-miss'
              ? '缺少同一接手人、手骨及道具握点的原生依据' : row.editorialEvidence.technique.kind==='intentional-deformation' ? '未核实声明或原生关节依据' : '无同一演员的明确腾空事件依据',
          })[row.editorialEvidence.technique.status])}
          {row.editorialEvidence.technique?.deformation && (' · 原生关节位移 '+
            row.editorialEvidence.technique.deformation.distancePx.toFixed(2)+' px · '+
            ({'within-limit':'阈值内',difference:'差异待核',intentional:'有意差异（实测保留）'})[row.editorialEvidence.technique.deformation.status])}
          {row.editorialEvidence.technique?.reason && (' · 原声明：' + row.editorialEvidence.technique.reason)}
          {row.editorialEvidence.techniqueSamples && (' · 邻帧声明：' + row.editorialEvidence.techniqueSamples.map(sample =>
            'F' + sample.frame + ' ' + ({ 'declared-in-window': '有意声明', 'outside-window': '窗外',
              'outside-occurrence': '其他出镜', unavailable: '未知', 'frame-missing': '缺帧' })[sample.status]).join('；') + '（不豁免其他检查）')}
          {row.editorialEvidence.continuity && (' · 相邻出镜场景坐标核对：' +
            (row.editorialEvidence.continuity.status === 'unavailable' ? row.editorialEvidence.continuity.reason ?? '未核实' :
              (row.editorialEvidence.continuity.status === 'difference' ? '有差异待导演核对' : row.editorialEvidence.continuity.status === 'intentional-jump' ? '本项故意跳切' : '在指定容差内') +
              '；关节位移 ' + row.editorialEvidence.continuity.jointDistancePx?.toFixed(2) + ' px' +
              (row.editorialEvidence.continuity.gripOffsetDeltaPx === undefined ? '' :
                '；握点相对关节差 ' + row.editorialEvidence.continuity.gripOffsetDeltaPx.toFixed(2) + ' px')) +
            '（非实际接触或听感证明）')}
          {row.editorialEvidence.continuity?.differences?.length ? ' · 待核：' +
            row.editorialEvidence.continuity.differences.map(metric => ({
              'joint-displacement':'关节跳位','prop-displacement':'道具跳位','grip-offset':'握点偏移','ownership':'持有或释放状态','gaze-heading':'校准头向',
            })[metric]).join('、') : null}
          {row.editorialEvidence.continuity?.exempted && (' · 局部豁免：' + row.editorialEvidence.continuity.exempted.reason + '（其他差异不豁免）')}
          {row.editorialEvidence.continuity?.left?.gaze && row.editorialEvidence.continuity.right?.gaze &&
            ' · 校准头向距目标：' + row.editorialEvidence.continuity.left.gaze.headingErrorDeg.toFixed(1) + '° → ' +
            row.editorialEvidence.continuity.right.gaze.headingErrorDeg.toFixed(1) + '°（非眼睛像素判断）'}
          {row.editorialEvidence.continuity?.left?.prop && row.editorialEvidence.continuity.right?.prop &&
            ' · 道具绑定：' + [row.editorialEvidence.continuity.left.prop.owner,row.editorialEvidence.continuity.right.prop.owner]
              .map(owner => ({'selected-actor':'随指定角色','other-layer':'随其他图层','unowned':'无父级'})[owner]).join(' → ') +
              '（非接触证明）'}
          {row.editorialEvidence.continuity && priorRange?.editorialSequenceId && priorRange.editorialReview?.continuity &&
            receipt.revision === revision && priorRange.editorialSequenceId === editorial?.id && row.id === setId &&
            (['left', 'right'] as const).map(side => {
              const endpoint = row.editorialEvidence?.continuity?.[side];
              const selected = priorRange.editorialReview!.continuity![side];
              return endpoint && jumpToEditorialClue && <Button key={side} variant="secondary" disabled={busy}
                onClick={() => jumpToEditorialClue(priorRange.editorialSequenceId!, {
                  occurrenceId: endpoint.occurrenceId, frame: endpoint.frame, layerId: selected.actorLayerId,
                  category: 'binding', expectation: priorRange.editorialReview!.expectation, note: priorRange.editorialReview!.note,
                }, receipt.revision, endpoint.takeId, endpoint.shotId)}>{side === 'left' ? '切前' : '切后'} F{endpoint.frame} · 源镜 {endpoint.sourceTimeMs} ms</Button>;
            })}
          {' · '}{row.editorialEvidence.picture === 'retained' ? '邻帧已取得，未判断构图' : '画格不全'}
          {' · '}{({ 'retained-not-listened': '同期声可试听，未判断听感', unavailable: '缺可核验同期声', 'not-captured': '未取得同期声' })[row.editorialEvidence.sound]}
        </p>}
        {!running && row.audit && <AuditReadout report={row.audit}
          approvePicture={row.id === setId && row.version && scopeApplicable && !expired && !busy && row.audit.performanceReview?.eye?.outputScope
            ? frame => void approveOcclusionPicture(frame, row.version!) : undefined}
          problemPicture={row.id === setId && row.version && scopeApplicable && !expired && !busy && row.audit.performanceReview?.eye?.outputScope
            ? frame => void approveOcclusionPicture(frame, row.version!, 'problem') : undefined}
          locatePicture={jumpToEyeLocation && row.id === setId && row.version && scopeApplicable && !expired && !busy && row.audit.performanceReview?.eye?.outputScope
            ? frame => void approveOcclusionPicture(frame, row.version!, 'locate') : undefined}
          preferredFrame={acceptedAction?.continuous?.priorityFrames?.[0]}
          selectAuditPicture={scopeApplicable && !expired && jobId ? frame => setPrioritySelection({ jobId, frame, audit: true }) : undefined}
          auditPictureAvailable={frame => receipt.candidates.some(candidate => candidate.audit?.retainedFrames.some(range => frame >= range.startFrame && frame <= range.endFrame))}
          jump={receipt.editorialReview?.technique?.kind==='intentional-deformation'
            ? (jumpToEditorialClue && acceptedAction?.continuous?.editorialSequenceId && editorial?.fps ? finding=>{
              const frame=Math.round(finding.timeMs*editorial.fps!/1000);
              jumpToEditorialClue(acceptedAction.continuous!.editorialSequenceId!,{...receipt.editorialReview!,frame},receipt.revision,row.editorialEvidence?.position?.takeId??null);
            }:undefined)
            : jumpToAudit && !row.audit.performanceReview?.eye?.outputScope ? finding =>
              jumpToAudit(row.audit!.shotId, finding, receipt.revision, row.id, row.version) : undefined}
          referenceJump={row.audit.pictureEvidence && jumpToAudit && !row.audit.performanceReview?.eye?.outputScope ? finding =>
            jumpToAudit(row.audit!.shotId, finding, receipt.revision, row.audit!.pictureEvidence!.referenceId,
              receipt.candidates.find(candidate => candidate.id === row.audit!.pictureEvidence!.referenceId)?.version) : undefined}
          eyeReferenceJump={row.id !== setId && row.audit.performanceReview?.eye?.peak && !row.audit.performanceReview.eye.outputScope && jumpToAudit &&
            receipt.candidates.find(candidate => candidate.id === setId)?.audit?.retainedFrames.some(range =>
              row.audit!.performanceReview!.eye!.peak!.frame >= range.startFrame && row.audit!.performanceReview!.eye!.peak!.frame <= range.endFrame) ? finding =>
              jumpToAudit(row.audit!.shotId, finding, receipt.revision, setId, receipt.candidates.find(candidate => candidate.id === setId)?.version) : undefined}
          performanceReferenceJump={row.audit.performanceReview?.grip?.referenceVersion && jumpToAudit &&
            receipt.candidates.find(candidate => candidate.id === row.audit!.performanceReview!.grip!.input.referenceId)?.audit?.retainedFrames.some(range =>
              row.audit!.performanceReview!.grip!.peak && row.audit!.performanceReview!.grip!.peak!.frame >= range.startFrame &&
              row.audit!.performanceReview!.grip!.peak!.frame <= range.endFrame) ? finding =>
            jumpToAudit(row.audit!.shotId, finding, receipt.revision, row.audit!.performanceReview!.grip!.input.referenceId,
              row.audit!.performanceReview!.grip!.referenceVersion) : undefined} />}
        {!running && row.alignment && <details><summary>落脚与关联位置</summary>
          <ul>{row.alignment.contacts.map(contact => <li key={contact.markerId}>
            {contact.side === 'left' ? '左脚' : '右脚'} {contact.occurrence} · {footContactPhaseLabel[contact.phase]} · {contact.timeMs} ms
            {contact.origin !== 'manual' && ' · 参考 F' + contact.source.frame + ' / ' + contact.source.fps + ' fps'}
            {(contact.origin === 'inferred' || row.alignment!.unmatchedCandidate.some(item => item.markerId === contact.markerId)) && ' · 未配对'}
            <Button variant="secondary" onClick={() => jumpToContact?.(contact, { kind: 'contact' }, receipt.revision)}>回跳</Button>
            {contact.placements.map(placement => <Button key={placement.eventId} variant="secondary"
              onClick={() => jumpToContact?.(contact, { kind: 'action', eventId: placement.eventId }, receipt.revision)}>
              {!placement.atLandingEndpoint && placement.instanceEditable && placement.keyedPartIds.length + placement.keyedBoneIds.length === 1 ? '源键' : '动作位置'} F{placement.sourceFrameIndex}
            </Button>)}
            {contact.audio.map(clip => <Button key={clip.id} variant="secondary"
              onClick={() => jumpToContact?.(contact, { kind: 'audio', id: clip.id }, receipt.revision)}>声音 {clip.timeMs} ms</Button>)}
            {contact.camera.map(timeMs => <Button key={timeMs} variant="secondary"
              onClick={() => jumpToContact?.(contact, { kind: 'camera', timeMs }, receipt.revision)}>运镜 {timeMs} ms</Button>)}
          </li>)}</ul>
          {row.alignment.unmatchedReference.length > 0 && <span>{row.alignment.unmatchedReference.length} 个原版落脚未配对</span>}
        </details>}
      </li>)}
    </ul>}
    {!running && priorRange?.editorialSequenceId && receipt?.editorialSupport?.blockedRanges.length ? (() => {
      const blocked = receipt.editorialSupport.blockedRanges;
      const usable = receipt.editorialSupport.usableRanges.filter(range => range.containsTargetShot);
      return <div className="rehearsal-continuous-controls" role="status">
        <span>暂不支持：{blocked.slice(0, 3).map(range => range.message).join('；')}{blocked.length > 3 ? ' 等' : ''}</span>
        {usable.map(range => <Button key={range.startFrame + ':' + range.endFrame} variant="secondary" disabled={busy || !chosen.length}
          onClick={() => void perform({
            kind: 'observe', setId, shotId, jobId: crypto.randomUUID(), expectedRevision: revision, candidateIds: selectedCandidates, output,
            continuous: {
              editorialSequenceId: priorRange.editorialSequenceId,
              ...(priorRange.editorialOccurrenceId ? { editorialOccurrenceId: priorRange.editorialOccurrenceId } : {}),
              startFrame: range.startFrame, endFrame: range.endFrame,
              ...(range.endFrame - range.startFrame + 1 > 12 ? { previewInitialPlayback: true } : {}),
            },
          }, undefined, receipt.editorialSupport)}>查看可用片段 {formatEditorialFrameSpan(range.startFrame, range.endFrame)}</Button>)}
      </div>;
    })() : (!expired && !running && priorRange?.editorialSequenceId && selected?.originSupport?.blockedRanges.length ? <div className="rehearsal-continuous-controls" role="status">
      <span>原选段暂不支持：{selected.originSupport.blockedRanges.slice(0, 3).map(range => range.message).join('；')}{selected.originSupport.blockedRanges.length > 3 ? ' 等' : ''}</span>
    </div> : null)}
    {submissionError?.scope === scope && <p role="alert">{submissionError.message}</p>}
    {expired ? <p role="alert">此观察已过期，请重新观察。</p> : <>
      {selected?.statusError && <p role="alert">{selected.statusError}</p>}
      {(selected?.controlError ?? receipt?.sheetError) && <p role="alert">{selected?.controlError ?? receipt?.sheetError}</p>}
    </>}
  </section>;
}
