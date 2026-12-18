import { useEffect, useState } from 'react';
import { z } from 'zod';
import type { DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { ObserveRehearsalAction, RehearsalObservationControl } from '../../shared/desktop-automation-rehearsal-api';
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
const ObservationReceipt = z.object({
  revision: z.int().nonnegative(),
  status: z.enum(['running', 'completed', 'partial', 'failed', 'cancelled']),
  playbackAvailable: z.boolean(),
  sheetError: z.string().optional(),
  candidates: z.array(z.object({ id: z.uuid(), label: z.string(), completedFrames: z.int(), totalFrames: z.int(),
    error: z.string().optional(), alignment: z.object({ contacts: z.array(ObservedContact),
      unmatchedCandidate: z.array(ObservedContact), unmatchedReference: z.array(ObservedContact) }).optional(),
    missing: z.array(z.object({ startFrame: z.int(), endFrame: z.int() })) })),
});
type Receipt = z.infer<typeof ObservationReceipt>;

type AdjacentShot = { id: string; label: string; frameCount: number };
export interface RehearsalObservationControlsProps {
  setId: string;
  shotId: string;
  revision: number;
  session: RehearsalObservationControl['session'];
  candidates: readonly { id: string; label: string }[];
  currentFrame: number;
  frameCount: number;
  output: { width: number; height: number };
  followTargets?: NonNullable<NonNullable<ObserveRehearsalAction['continuous']>['follow']>['targets'];
  adjacentShots?: { previous?: AdjacentShot; next?: AdjacentShot };
  contactLayers?: readonly { id: string; label: string }[];
  jumpToContact?: (target: ObservedContactTarget, kind: ContactJump, receiptRevision: number) => void;
  submit: (action: ObserveRehearsalAction) => Promise<DesktopAutomationResult>;
}

export function RehearsalObservationControls({
  setId, shotId, revision, session, candidates, currentFrame, frameCount, output, followTargets, adjacentShots, contactLayers, jumpToContact, submit,
}: RehearsalObservationControlsProps) {
  const [first, setFirst] = useState(currentFrame);
  const [last, setLast] = useState(Math.min(frameCount - 1, currentFrame + 18));
  const [choice, setChoice] = useState<ReadonlySet<string> | null>(null);
  const [jobId, setJobId] = useState<string>();
  const [contactLayerId, setContactLayerId] = useState('');
  const [storedReceipt, setReceipt] = useState<Receipt>();
  const [acceptedAction, setAcceptedAction] = useState<ObserveRehearsalAction>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const chosen = candidates.filter((candidate, i) => choice ? choice.has(candidate.id) : i < 2);
  const { sessionId, projectId, instanceId } = session;
  const receipt = storedReceipt?.revision === revision && acceptedAction?.setId === setId ? storedReceipt : undefined;
  const running = receipt?.status === 'running';
  const firstValid = Number.isInteger(first) && first >= 0 && first < frameCount;
  const invalid = !firstValid || !Number.isInteger(last) || last >= frameCount || last < first || last - first >= 24;

  useEffect(() => {
    if (!jobId || !running) return;
    let disposed = false;
    let timer: number;
    const poll = async () => {
      try {
        const result = await window.pandaStage.desktopAutomation.rehearsalObservationControl({
          operation: 'status', jobId, session: { sessionId, projectId, instanceId }, expectedRevision: revision,
        });
        if (disposed) return;
        if (!result.ok) {
          setError(result.message);
          setReceipt(undefined);
          return;
        }
        const next = ObservationReceipt.parse(result.data);
        setReceipt(next);
        if (next.status === 'running') timer = window.setTimeout(poll, 300);
      } catch {
        if (!disposed) { setError('读取观察结果失败，可重新观察。'); setReceipt(undefined); }
      }
    };
    timer = window.setTimeout(poll, 300);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [jobId, running, sessionId, projectId, instanceId, revision]);

  async function perform(action: ObserveRehearsalAction) {
    if (busy || running) return;
    setBusy(true);
    setError(undefined);
    try {
      const response = await submit(action);
      if (!response.ok) { setError(response.message); return; }
      setReceipt(ObservationReceipt.parse(response.data));
      setAcceptedAction(action);
      setJobId(action.jobId);
    } catch { setError('无法开始观察，请重新选择画格。'); }
    finally { setBusy(false); }
  }

  function start(context?: { shot: AdjacentShot; edge: 'previous' | 'next' }) {
    if (!context && (!chosen.length || invalid)) return;
    const from = context ? context.edge === 'previous' ? Math.max(0, context.shot.frameCount - 12) : 0 : first;
    const to = context ? Math.min(context.shot.frameCount - 1, from + 11) : last;
    if (to < from) return;
    return perform({
      kind: 'observe', setId, shotId: context?.shot.id ?? shotId, jobId: crypto.randomUUID(), expectedRevision: revision,
      candidateIds: context ? [setId] : [setId, ...chosen.map(candidate => candidate.id)],
      continuous: { startFrame: from, endFrame: to,
        ...(!context && contactLayers?.some(layer => layer.id === contactLayerId) ? { alignFootContactLayerId: contactLayerId } : {}), ...(!context && followTargets?.length ? {
        follow: { width: Math.max(2, Math.round(output.width * .38)), height: Math.max(2, Math.round(output.height * .42)), targets: followTargets },
      } : {}) }, output,
    });
  }

  function retry() {
    if (!acceptedAction?.continuous || acceptedAction.expectedRevision !== revision) return;
    return perform({ ...acceptedAction, jobId: crypto.randomUUID(),
      continuous: { ...acceptedAction.continuous, retryOf: acceptedAction.jobId } });
  }

  async function control(operation: 'open' | 'cancel') {
    if (!jobId) return;
    try {
      const result = await window.pandaStage.desktopAutomation.rehearsalObservationControl({
        operation, jobId, session, expectedRevision: revision,
      });
      if (!result.ok) setError(result.message);
      else if (operation === 'cancel') setReceipt(ObservationReceipt.parse(result.data));
    } catch { setError('无法操作这次观察。'); }
  }

  return <section className="rehearsal-continuous" aria-label="连续对照">
    <div className="rehearsal-continuous-controls">
      <label>起始帧 <input type="number" min={0} max={frameCount - 1} value={Number.isNaN(first) ? '' : first}
        onChange={event => setFirst(event.target.valueAsNumber)} disabled={busy || running} /></label>
      <label>结束帧 <input type="number" min={firstValid ? first : 0}
        max={firstValid ? Math.min(frameCount - 1, first + 23) : frameCount - 1} value={Number.isNaN(last) ? '' : last}
        onChange={event => setLast(event.target.valueAsNumber)} disabled={busy || running} /></label>
      {!!contactLayers?.length && <label>落脚对齐 <select value={contactLayerId} disabled={busy || running}
        onChange={event => setContactLayerId(event.target.value)}><option value="">不对齐</option>
        {contactLayers.map(layer => <option key={layer.id} value={layer.id}>{layer.label}</option>)}
      </select></label>}
      <Button onClick={() => void start()} disabled={busy || running || !chosen.length || invalid}>连续对照</Button>
      {running && <Button onClick={() => void control('cancel')}>停止取帧</Button>}
      {receipt?.playbackAvailable && <Button onClick={() => void control('open')}>播放对照</Button>}
      {receipt && !running && receipt.status !== 'completed' && <Button disabled={busy} onClick={() => void retry()}>补取缺帧</Button>}
      {adjacentShots?.previous && <Button disabled={busy || running}
        onClick={() => void start({ shot: adjacentShots.previous!, edge: 'previous' })}>查看前镜原版</Button>}
      {adjacentShots?.next && <Button disabled={busy || running}
        onClick={() => void start({ shot: adjacentShots.next!, edge: 'next' })}>查看后镜原版</Button>}
    </div>
    <div className="rehearsal-continuous-controls" aria-label="观察的候选">
      <span>原版</span>
      {candidates.map(candidate => <label key={candidate.id}><input type="checkbox"
        checked={chosen.some(row => row.id === candidate.id)}
        disabled={busy || running || (chosen.length >= 4 && !chosen.some(row => row.id === candidate.id))}
        onChange={event => {
          const next = new Set(chosen.map(row => row.id));
          if (event.target.checked) next.add(candidate.id); else next.delete(candidate.id);
          setChoice(next);
        }} />{candidate.label}</label>)}
    </div>
    {receipt && <ul aria-live="polite">
      {receipt.candidates.map((row, i) => <li key={i}>{row.label}：{row.completedFrames}/{row.totalFrames}
        {row.error ? ' · ' + row.error : ''}
        {!running && row.missing.length > 0 && ' · 缺 ' + row.missing.map(range =>
          range.startFrame === range.endFrame ? 'F' + range.startFrame : 'F' + range.startFrame + '–F' + range.endFrame).join('、') + ' 帧'}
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
    {(error ?? receipt?.sheetError) && <p role="alert">{error ?? receipt?.sheetError}</p>}
  </section>;
}
