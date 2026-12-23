import { useLayoutEffect, useRef, useState } from 'react';
import type { Shot } from '../../../domain';
import { FootContactPhaseSchema, type FootContactEdit } from '../../../domain/models/effectCue';
import { footContactPhaseLabel, setFootContactMarker } from '../../../domain/services/EffectCueService';
import {
  isAirborneFootContactPhase,
  summarizeFootSupportTimeline,
} from '../../../domain/services/FootContactAlignment';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import type { StageHit } from '../actions/actionWorkbench';
import { timelineUiStore, useTimelineUi } from './timelineUiStore';

export type RequestFootContactPick = (layerId: string, apply: (hit: StageHit) => void) => void;

export function FootContactControls({ shot, layerId, onPick, onClose, suspended = false }: {
  shot: Shot; layerId: string; onPick: RequestFootContactPick; onClose: () => void; suspended?: boolean;
}) {
  const ui = useTimelineUi();
  const fps = editorProjectStore.getEditingSnapshot()?.project.fps;
  const maxFrame = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs - 1, fps), fps);
  const position = (state: typeof ui) => {
    const frame = Math.min(maxFrame, frameIndexForTimeMs(state.currentTimeMs, fps));
    const loop = state.playbackLoopRange;
    const range = loop
      ? { first: frameIndexForTimeMs(loop.startMs, fps), last: Math.min(maxFrame, frameIndexForTimeMs(loop.endMs, fps)) }
      : { first: frame, last: frame };
    return { frame, range };
  };
  const { frame, range } = position(ui);
  const markers = (shot.timelineMarkers ?? []).filter(row => row.footContact?.layerId === layerId);
  const supportSummary = summarizeFootSupportTimeline(shot, layerId, fps);
  const [switchIdx, setSwitchIdx] = useState(0);
  const activeSwitch = supportSummary.switches[Math.min(switchIdx, Math.max(0, supportSummary.switches.length - 1))];
  const [markerId, setMarkerId] = useState('');
  const [side, setSide] = useState<'left' | 'right'>('left');
  const [phase, setPhase] = useState<FootContactEdit['phase']>('landing');
  const [occurrence, setOccurrence] = useState(1);
  type Points = Pick<FootContactEdit, 'heel' | 'forefoot' | 'clearPoints'>;
  type DraftState = { scope: string; frame: number; points: Points; intentionalAirborne?: boolean; move?: true };
  const [draft, setDraft] = useState<DraftState>();
  const [notice, setNotice] = useState('');
  const pickSerial = useRef(0);
  const currentScope = (targetOccurrence = occurrence) => {
    const current = position(timelineUiStore.getSnapshot());
    const revision = editorProjectStore.getEditingSnapshot()?.revision;
    return JSON.stringify([editorProjectStore.getProjectInstanceId(), revision, shotStore.getCurrentShotId(),
      shot.id, layerId, markerId, targetOccurrence, current.frame, current.range.first, current.range.last]);
  };
  const scope = currentScope();
  useLayoutEffect(() => {
    pickSerial.current++;
    return () => { pickSerial.current++; };
  }, [scope, side, phase, suspended]);
  const selected = markers.find(row => row.id === markerId);
  const saved = selected?.footContact;
  const selectedFrame = selected ? frameIndexForTimeMs(selected.timeMs, fps) : undefined;
  const savedPoints: Points = saved && selectedFrame === frame ? { heel: saved.heel, forefoot: saved.forefoot } : {};
  const currentDraft = draft?.scope === scope ? draft : undefined;
  const points = currentDraft?.points ?? savedPoints;
  const staleDraft = Boolean(draft && !currentDraft);
  const targetFrame = draft?.frame ?? selectedFrame;
  const moveNeeded = selectedFrame !== undefined && selectedFrame !== frame && !currentDraft?.move;
  const moveAllowed = selectedFrame !== undefined && moveNeeded &&
    range.first <= Math.min(selectedFrame, frame) && Math.max(selectedFrame, frame) <= range.last;
  const moveWithoutPoints = Boolean(currentDraft?.move && !points.heel && !points.forefoot && !points.clearPoints);
  const phaseIsAirborne = isAirborneFootContactPhase(phase);
  const candidateAirborne = (() => {
    if (!phaseIsAirborne) return false;
    const candidateTimeMs = frameTimeMs(frame, fps);
    const candidateMarker = {
      id: markerId || '__draft__',
      name: '__draft__',
      timeMs: candidateTimeMs,
      footContact: {
        layerId,
        side,
        occurrence,
        phase,
        origin: 'manual' as const,
        source: saved?.source ?? { version: 'draft', frame, fps: fps ?? 24 },
      },
    };
    const nextMarkers = markerId
      ? (shot.timelineMarkers ?? []).map(row => row.id === markerId ? candidateMarker : row)
      : [...(shot.timelineMarkers ?? []), candidateMarker];
    return summarizeFootSupportTimeline({ ...shot, timelineMarkers: nextMarkers }, layerId, fps).supportAtFrame(frame) === 'airborne';
  })();
  const savedIntentionalAirborne = Boolean(saved?.intentionalAirborne && saved.phase === phase && phaseIsAirborne);
  const intentionalAirborne = currentDraft?.intentionalAirborne ?? savedIntentionalAirborne;
  const setPoints = (next: Points) =>
    setDraft({ scope, frame, points: next, intentionalAirborne: currentDraft?.intentionalAirborne, move: currentDraft?.move });
  const pinLabels = () => setDraft(previous => previous ?? { scope, frame, points });
  const toggleIntentionalAirborne = () => {
    if (moveNeeded || (!candidateAirborne && !intentionalAirborne)) return;
    setDraft({ scope, frame, points, intentionalAirborne: !intentionalAirborne, move: currentDraft?.move });
  };
  const changeOccurrence = (next: number) => {
    // A label-only draft can change occurrence without retargeting picked or explicitly cleared points.
    if (!markerId && currentDraft && !points.heel && !points.forefoot && !points.clearPoints &&
        currentDraft.intentionalAirborne === undefined && currentScope() === scope) {
      setDraft({ ...currentDraft, scope: currentScope(next) });
    }
    setOccurrence(next);
  };
  const pick = (point: 'heel' | 'forefoot') => {
    if (moveNeeded) return;
    const armed = ++pickSerial.current;
    onPick(layerId, hit => {
      if (armed !== pickSerial.current || currentScope() !== scope || shotStore.getCurrentShotId() !== shot.id) return;
      setPoints({ ...points, [point]: hit.point });
    });
  };
  const commit = () => {
    try {
      const snapshot = editorProjectStore.getEditingSnapshot();
      if (!snapshot || currentScope() !== scope || shotStore.getCurrentShotId() !== shot.id) return;
      if (moveNeeded || staleDraft || moveWithoutPoints) return;
      const old = selected;
      const airbornePatch = intentionalAirborne && candidateAirborne
        ? { intentionalAirborne: true as const }
        : saved?.intentionalAirborne
          ? { clearIntentionalAirborne: true }
          : {};
      const { value } = editorProjectStore.editProjectWithResult(project => {
        const { project: updated, ...value } = setFootContactMarker(project, shot.id, {
          markerId: markerId || undefined, frame, range, layerId, side, phase, occurrence, origin: 'manual',
          ...points,
          ...airbornePatch,
          source: old?.footContact?.source ?? { version: `${project.id}/${shot.id}/manual`, frame, fps: project.fps },
        });
        return { project: updated, value };
      }, '标定一次落脚');
      pickSerial.current++;
      setDraft(undefined);
      setMarkerId(value.marker.id);
      setNotice(`已标定 F${frame}；本次范围 F${value.range.first}–F${value.range.last}。`);
    } catch (error) { setNotice(error instanceof Error ? error.message : '无法标定落脚。'); }
  };
  if (suspended) return null;
  return <div className="timeline-selection-bar" role="group" aria-label="标定落脚" data-testid="foot-contact-controls">
    <span>F{frame} · F{range.first}–F{range.last}</span>
    <select aria-label="落脚标记" value={markerId} onChange={event => {
      const row = markers.find(marker => marker.id === event.target.value);
      pickSerial.current++; setDraft(undefined); setMarkerId(event.target.value); setNotice('');
      if (!row?.footContact) return;
      const contact = row.footContact;
      setSide(contact.side); setPhase(contact.phase); setOccurrence(contact.occurrence);
      timelineUiStore.seek(row.timeMs, shot.durationMs);
    }}><option value="">新落脚</option>{markers.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select>
    <select aria-label="左右脚" value={side} disabled={moveNeeded} onChange={e => {
      pinLabels(); setSide(e.target.value === 'right' ? 'right' : 'left');
    }}>
      <option value="left">左脚</option><option value="right">右脚</option>
    </select>
    <label>第 <input aria-label="动作次数" type="number" min={1} style={{ width: '4.5ch' }} value={occurrence} disabled={Boolean(markerId)}
      onChange={e => changeOccurrence(Number(e.target.value))} /> 次</label>
    <select aria-label="动作阶段" value={phase} disabled={moveNeeded} onChange={e => {
      const nextPhase = FootContactPhaseSchema.parse(e.target.value);
      setDraft({ scope, frame, points, move: currentDraft?.move,
        intentionalAirborne: isAirborneFootContactPhase(nextPhase) ? currentDraft?.intentionalAirborne : undefined });
      setPhase(nextPhase);
    }}>
      {FootContactPhaseSchema.options.map(value => <option key={value} value={value}>{footContactPhaseLabel[value]}</option>)}
    </select>
    <button type="button" className="timeline-selection-btn"
      aria-pressed={intentionalAirborne}
      disabled={moveNeeded || (!candidateAirborne && !intentionalAirborne)}
      title={candidateAirborne || intentionalAirborne ? '标记或取消双脚均离地的有意腾空' : '仅可在双脚均离地的离地/经过阶段标记'}
      onClick={toggleIntentionalAirborne}>有意离地</button>
    {targetFrame !== undefined && targetFrame !== frame && <button type="button" className="timeline-selection-btn"
      onClick={() => timelineUiStore.seek(frameTimeMs(targetFrame, fps), shot.durationMs)}>回 F{targetFrame}</button>}
    {moveAllowed && <button type="button" className="timeline-selection-btn" onClick={() => {
      pickSerial.current++;
      setDraft({ scope, frame, points: {}, move: true });
      setNotice('');
    }}>移到当前帧重标</button>}
    <button type="button" className="timeline-selection-btn" disabled={moveNeeded} onClick={() => pick('heel')}>{points.heel ? '重选鞋跟' : '点鞋跟'}</button>
    <button type="button" className="timeline-selection-btn" disabled={moveNeeded} onClick={() => pick('forefoot')}>{points.forefoot ? '重选前掌' : '点前掌'}</button>
    <button type="button" className="timeline-selection-btn" disabled={moveNeeded}
      onClick={() => { pickSerial.current++; setPoints({ clearPoints: true }); }}>点位留空</button>
    <button type="button" className="timeline-selection-btn" disabled={moveNeeded || staleDraft || moveWithoutPoints} onClick={commit}>保存标定</button>
    <button type="button" className="timeline-selection-btn" onClick={onClose}>关闭</button>
    {activeSwitch && <span role="group" aria-label="换脚时刻">
      {supportSummary.switches.length > 1 ? (
        <select aria-label="选择换脚" value={Math.min(switchIdx, supportSummary.switches.length - 1)}
          onChange={event => setSwitchIdx(Number(event.target.value))}>
          {supportSummary.switches.map((sw, idx) => <option key={`${sw.midFrame}-${idx}`} value={idx}>换脚 F{sw.midFrame}</option>)}
        </select>
      ) : <span>换脚 F{activeSwitch.midFrame}</span>}
      <button type="button" className="timeline-selection-btn" onClick={() => timelineUiStore.seek(frameTimeMs(activeSwitch.beforeFrame, fps), shot.durationMs)}>前 F{activeSwitch.beforeFrame}</button>
      <button type="button" className="timeline-selection-btn" onClick={() => timelineUiStore.seek(frameTimeMs(activeSwitch.midFrame, fps), shot.durationMs)}>中 F{activeSwitch.midFrame}</button>
      {activeSwitch.afterFrame !== undefined && <button type="button" className="timeline-selection-btn" onClick={() => timelineUiStore.seek(frameTimeMs(activeSwitch.afterFrame!, fps), shot.durationMs)}>后 F{activeSwitch.afterFrame}</button>}
    </span>}
    {moveNeeded ? <span role="status">{moveAllowed ? '播放头已移开，可返回草稿帧或在当前帧重标。' : '移帧前，请让选区包含原标记和当前帧。'}</span>
      : moveWithoutPoints ? <span role="status">请在新帧取点，或明确将点位留空。</span>
      : staleDraft ? <span role="status">选区或工程已变化，请重新点位，或将点位留空。</span>
      : notice && <span role="status">{notice}</span>}
  </div>;
}
