import { CHARACTER_END_EFFECTOR_LOCK_TOLERANCE } from '../../../domain/character-end-effector-lock';
import { contactHandBones } from '../../../domain/character-semantic-slots';
import { useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import type { PropHandoff } from '../../../domain/models/propHandoff';
import { editorialView } from '../../../domain/selectors/editorialClock';
import { activeRiglessAppearance, resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { resolveLayerParentBindingAtTime } from '../../../domain/layer-parent-space';
import { HandoffReachError, planAuthoredPropCatch, planPropHandoff, readHandoffTiming } from '../../../domain/services/PropHandoffService';
import { planAssistedHandoff, type AssistedHandoff } from '../../../domain/services/HandoffReachService';
import type { HandoffReach } from '../../../domain/models/propHandoff';
import { planPropMouthAction } from '../../../domain/services/PropMouthActionService';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';
import { timelineUiStore, useTimelineCommittedTime } from '../timeline/timelineUiStore';

export function activeHandoffEdit(layer: Layer, shotId: string, timeMs: number) {
  const matches = layer.contactPasses?.filter(pass => pass.kind === 'handoff' && pass.shotId === shotId &&
    pass.layerId === layer.id && pass.startMs <= timeMs && timeMs < pass.endMs) ?? [];
  if (matches.length > 1) return { kind: 'ambiguous' as const };
  if (matches[0]?.handoffSource) return { kind: 'counterpart' as const };
  if (matches[0]?.handoffLink) return { kind: 'linked' as const, pass: matches[0], cut: matches[0].handoffLink };
  if (matches[0]?.startMs === timeMs) return { kind: 'ordinary' as const, pass: matches[0] };
  return { kind: 'unbound' as const };
}

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean;
  onPreview?: (project: Project, startMs: number, fullProject?: boolean) => void };

type ActiveEdit = ReturnType<typeof activeHandoffEdit>;
const activeAtTime = (layer: Layer, shotId: string, timeMs: number) =>
  activeHandoffEdit(layer, shotId, frameTimeMs(frameIndexForTimeMs(timeMs)));
const targetKey = (selected: ActiveEdit) => selected.kind === 'linked' || selected.kind === 'ordinary'
  ? JSON.stringify([selected.kind, selected.pass.startMs, selected.pass.endMs, selected.pass.handoffLink, selected.pass.handoffTiming])
  : selected.kind;

export function PropHandoffControl(props: Props) {
  const currentTimeMs = useTimelineCommittedTime();
  const active = activeAtTime(props.layer, props.shot.id, currentTimeMs);
  return <HandoffDraft key={targetKey(active)} {...props} active={active} currentTimeMs={currentTimeMs} />;
}

// An already aligned editor frame can still have subpixel export drift.
// Show the measured maximum alone if this contact needed no correction.
function contactGap(maximum: number, original?: number) {
  const before = original && original >= 0.005 ? original.toFixed(2) + ' → ' : '';
  return before + maximum.toFixed(2) + ' px';
}

type SavedTiming = NonNullable<ReturnType<typeof readHandoffTiming>>;
const handKey = (value: PropHandoff['first']) => value.actorId + ':' + value.handId;

function handoffDraftTiming(at: number, last: number, release: number[], switchLead: boolean, newAdjacent: boolean,
  grasp: number, switchAt: number, saved?: SavedTiming) {
  return {
    graspFrames: [saved?.first.graspFrame ?? at, at + grasp],
    ...(switchLead && { leadSwitchFrame: at + switchAt }),
    flightEndFrame: newAdjacent ? last : saved?.flightEndFrame ?? Math.min(last, at + Math.max(...release) + 4),
  };
}

function HandoffDraft({ snapshot, shot, layer, suspended, onPreview, active, currentTimeMs }: Props & {
  active: ActiveEdit; currentTimeMs: number;
}) {
  const old = active.kind === 'linked' || active.kind === 'ordinary' ? active.pass : undefined;
  const saved = old ? readHandoffTiming(snapshot.project, shot, layer, old) : undefined;
  const originalStart = old && frameIndexForTimeMs(old.startMs);
  const [settings, setSettings] = useState(() => ({
    hands: saved ? [handKey(saved.first), handKey(saved.second)] : ['', ''],
    marks: saved ? [saved.first.markId, saved.second.markId] : ['', ''],
    supportPartId: saved?.supportPartId ?? '',
    reachPosture: 'unknown' as HandoffReach['posture'], torsoPartId: '', maxOfferPx: 32,
    grasp: saved && originalStart !== undefined ? saved.second.graspFrame - originalStart : 1,
    switchAt: saved?.leadSwitchFrame !== undefined && originalStart !== undefined ? saved.leadSwitchFrame - originalStart : 2,
    release: saved && originalStart !== undefined ? [saved.first.releaseFrame - originalStart, saved.second.releaseFrame - originalStart] : [7, 10],
    inherit: saved?.depthMode === 'inherit', switchLead: saved?.leadSwitchFrame !== undefined,
    cut: false, split: false, carry: false, place: saved?.releaseMode === 'place', push: saved ? saved.releasePush ?? { x: 0, y: 0 } : { x: 8, y: -3 },
  }));
  const [plan, setPlan] = useState<{ snapshot: EditorProjectSnapshot; shotId: string; layerId: string; instance: ReturnType<typeof editorProjectStore.getProjectInstanceId>; start: number; target: string; result: ReturnType<typeof planPropHandoff> }>();
  const [catchHold, setCatchHold] = useState(4);
  const [catchRepair, setCatchRepair] = useState(false);
  const [primarySwitch, setPrimarySwitch] = useState({ hand: '', mark: '', offset: 2 });
  const [catchPreviewRequested, setCatchPreviewRequested] = useState(false);
  const [catchReviewed, setCatchReviewed] = useState(false);
  const [catchHand, setCatchHand] = useState('');
  const [catchMark, setCatchMark] = useState('');
  const [flight, setFlight] = useState({ enabled: false, frames: 6, liftPx: 60, ease: false, giver: '', cut: false });
  const changeFlight = (patch: Partial<typeof flight>) => {
    setFlight(value => ({ ...value, ...patch })); setCatchPlan(undefined); setError('');
  };
  const [catchPlan, setCatchPlan] = useState<{ snapshot: EditorProjectSnapshot; timeMs: number;
    value: ReturnType<typeof planAuthoredPropCatch> }>();
  const [mouthMarkKey, setMouthMarkKey] = useState('');
  const [mouthGripMark, setMouthGripMark] = useState('');
  const [companions, setCompanions] = useState<string[]>([]);
  const [mouthDelay, setMouthDelay] = useState(4);
  const [palmMark, setPalmMark] = useState('');
  const [holdFrames, setHoldFrames] = useState(3);
  const [holdDraft, setHoldDraft] = useState<string | null>(null);
  const [mouthOpenHold, setMouthOpenHold] = useState(2);
  const [mouthReleaseGap, setMouthReleaseGap] = useState(2);
  const [mouthFlightGap, setMouthFlightGap] = useState(4);
  const [mouthPlan, setMouthPlan] = useState<{ snapshot: EditorProjectSnapshot; timeMs: number;
    value: ReturnType<typeof planPropMouthAction> }>();
  const [error, setError] = useState<string | HandoffReachError>('');
  const [review, setAssistance] = useState<{ snapshot: EditorProjectSnapshot; trial: AssistedHandoff; time: number }>();
  const assistance = review?.snapshot === snapshot && review.time === currentTimeMs ? review.trial : undefined;
  const assetId = layer.source.kind === 'asset' ? layer.source.assetId : undefined;
  const marks = layer.contactMarks?.filter(mark => mark.kind === 'grip') ?? [];
  const choices = shot.layers.flatMap(actor => {
    if (actor.locked || actor.source.kind !== 'character') return [];
    const definitionId = actor.source.characterId;
    const character = snapshot.project.characters.find(row => row.id === definitionId);
    if (character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, actor)) return [];
    return contactHandBones(resolveEffectiveRig(character, actor)).map(bone =>
      ({ actorId: actor.id, handId: bone.id, key: actor.id + ':' + bone.id, name: actor.name + ' · ' + (bone.name ?? '手'),
        supports: character.parts.filter(part => part.partId !== bone.partId) }));
  });
  const handoffAvailable = marks.length >= 2 && new Set(choices.map(row => row.actorId)).size >= 2;
  const mouthTargets = shot.layers.flatMap(actor => {
    if (actor.locked || actor.source.kind !== 'character') return [];
    const actorMouths = actor.contactMarks?.filter(mark => mark.kind === 'mouth') ?? [];
    if (!actorMouths.length) return [];
    return actorMouths.map(mark => ({
      actorId: actor.id,
      markId: mark.id,
      key: actor.id + ':' + mark.id,
      name: actor.name + ' · ' + mark.name,
    }));
  });
  const mouthCapableChoices = [
    ...choices.filter(c => mouthTargets.some(m => m.actorId === c.actorId)),
    ...shot.layers.filter(row => mouthTargets.some(mark => mark.actorId === row.id)).map(row => ({
      actorId: row.id, mode: 'align-authored' as const, key: row.id + ':authored', name: row.name + ' · 原动作',
    })),
  ];
  const [mouthHand, setMouthHand] = useState(() => mouthCapableChoices.length === 1 ? mouthCapableChoices[0]!.key : '');
  if (!assetId || layer.locked || !marks.length || layer.id === shot.backgroundLayerId) return null;
  const actorHand = mouthCapableChoices.find(row => row.key === mouthHand);
  const authored = actorHand && 'mode' in actorHand;
  const releaseGap = authored ? Math.max(mouthReleaseGap, 1) : mouthReleaseGap;
  const companionChoices = authored ? shot.layers.filter(row => row.source.kind === 'asset' &&
    row.id !== layer.id && row.id !== shot.backgroundLayerId) : [];
  const missingCompanions = companions.filter(id => !companionChoices.some(row => row.id === id));
  const selectedMouthActorId = actorHand?.actorId;
  const proposedHold = holdDraft === null ? holdFrames : Number(holdDraft);
  const invalidHold = Boolean(authored && palmMark &&
    (!Number.isSafeInteger(proposedHold) || proposedHold < 1 || proposedHold > mouthDelay));
  const palms = authored
    ? shot.layers.find(row => row.id === selectedMouthActorId)?.contactMarks?.filter(mark => mark.kind === 'grip') ?? []
    : [];
  const filteredMouthTargets = selectedMouthActorId
    ? mouthTargets.filter(row => row.actorId === selectedMouthActorId)
    : mouthTargets;
  const mouthTarget = mouthMarkKey ? filteredMouthTargets.find(row => row.key === mouthMarkKey) : filteredMouthTargets[0];
  const gripTarget = mouthGripMark ? marks.find(mark => mark.id === mouthGripMark) : marks[0];
  const instance = editorProjectStore.getProjectInstanceId();
  const atFrame = (time: number) => frameTimeMs(frameIndexForTimeMs(time, snapshot.project.fps), snapshot.project.fps);
  const lockedCut = active.kind === 'linked' ? active.cut : undefined;
  const canPrepare = active.kind !== 'ambiguous' && active.kind !== 'counterpart' && (!old || !!saved);
  const lockedGiver = saved && shot.layers.some(actor => actor.id === saved.first.actorId && actor.locked);
  if (!lockedGiver && !choices.length && (!mouthCapableChoices.length || old || !canPrepare)) return null;
  const exactFocus = () => {
    const now = timelineUiStore.getSnapshot().currentTimeMs;
    return atFrame(now) === atFrame(currentTimeMs) && targetKey(activeAtTime(layer, shot.id, now)) === targetKey(active);
  };
  const live = () => !suspended && shotStore.getCurrentShotId() === shot.id && selectionStore.getSelectedLayerId() === layer.id &&
    editorProjectStore.getProjectInstanceId() === instance && editorProjectStore.getEditingSnapshot() === snapshot && exactFocus();
  const change = (patch: Partial<typeof settings>) => {
    setSettings(value => ({ ...value, ...patch })); setPlan(undefined); setCatchPlan(undefined); setError(''); setAssistance(undefined);
  };
  const prepare = (reach = false) => {
    if (!live() || !canPrepare) return;
    setError(''); setPlan(undefined); setAssistance(undefined);
    const first = choices.find(row => row.key === settings.hands[0]), second = choices.find(row => row.key === settings.hands[1]);
    if (!first || !second) { setError('请选择两人的手。'); return; }
    const playhead = frameIndexForTimeMs(currentTimeMs);
    const at = originalStart ?? playhead;
    const newAdjacent = !lockedCut && settings.cut;
    // Adjacent cuts use the last visible frame, not a frame exactly at the exclusive end.
    const end = newAdjacent ? shot.durationMs - 1 : shot.durationMs;
    const last = frameIndexForTimeMs(lastValidFrameTime(end));
    const next = snapshot.project.shots[snapshot.project.shots.findIndex(row => row.id === shot.id) + 1];
    const copies = next?.layers.filter(row => row.source.kind === 'asset' && row.source.assetId === assetId && row.id !== next.backgroundLayerId);
    const copy = copies?.length === 1 ? copies[0] : undefined;
    if (!lockedCut && settings.cut && (!next || !copy)) { setError('下一镜需有唯一同素材道具。'); return; }
    const boundCopy = lockedCut?.kind === 'adjacent'
      ? next?.id === lockedCut.rightShotId && next.layers.find(row => row.id === lockedCut.rightPropId) : undefined;
    if (lockedCut?.kind === 'adjacent' && (!next || !boundCopy)) { setError('原切镜的接续道具已改变。'); return; }
    const cut = lockedCut?.kind === 'adjacent' && next && boundCopy ? {
      shotId: next.id, propId: boundCopy.id, afterFrame: lockedCut.frame,
      ownerId: resolveLayerParentBindingAtTime(boundCopy, 0).parentLayerId ?? null,
      ...(lockedCut.carriedPosition && { carry: true as const }),
    } : !lockedCut && settings.cut && next && copy ? { shotId: next.id, propId: copy.id, afterFrame: last,
      ownerId: resolveLayerParentBindingAtTime(copy, 0).parentLayerId ?? null, ...(settings.carry && { carry: true as const }) } : undefined;
    const timing = handoffDraftTiming(at, last, settings.release, settings.switchLead, newAdjacent,
      settings.grasp, settings.switchAt, saved);
    const grip = (hand: typeof first, i: number) => ({ actorId: hand.actorId, handId: hand.handId,
      markId: settings.marks[i] || marks[i]!.id, graspFrame: timing.graspFrames[i]!, releaseFrame: at + settings.release[i]! });
    const sequence = snapshot.project.editorialSequences?.find(row => row.id === snapshot.project.activeEditorialSequenceId);
    const occurrences = sequence?.occurrences.filter(row => row.shotId === shot.id);
    if (!lockedCut && settings.split && (!sequence || occurrences?.length !== 1)) { setError('请在作品序列里选择本镜头的唯一出镜。'); return; }
    const editorialCut = lockedCut?.kind === 'editorial' ? { sequenceId: lockedCut.sequenceId,
      occurrenceId: lockedCut.leftOccurrenceId, frame: lockedCut.frame }
      : !lockedCut && settings.split && sequence && occurrences?.[0] ? { sequenceId: sequence.id,
      occurrenceId: occurrences[0].id, frame: timing.leadSwitchFrame ?? at + Math.min(...settings.release) } : undefined;
    const input: PropHandoff = {
      propId: layer.id, first: grip(first, 0), second: grip(second, 1), ...(cut && { cut }), ...(editorialCut && { editorialCut }),
      leadSwitchFrame: timing.leadSwitchFrame, flightEndFrame: timing.flightEndFrame,
      ...(settings.place ? { releaseMode: 'place', ...(settings.supportPartId && { supportPartId: settings.supportPartId }) }
        : { releasePush: settings.push }),
      depthMode: settings.inherit ? 'inherit' : 'preserve',
    };
    try {
      const trial = reach ? planAssistedHandoff(snapshot.project, shot.id, input, {
        posture: settings.reachPosture, torsoPartId: settings.torsoPartId || undefined, maxOfferPx: settings.maxOfferPx,
      }) : undefined;
      if (trial) setAssistance({ snapshot, trial, time: currentTimeMs });
      if (trial?.status === 'constraint') { setError(trial.message); return; }
      setPlan({ snapshot, shotId: shot.id, layerId: layer.id, instance, start: frameTimeMs(playhead), target: targetKey(active),
        result: trial?.plan ?? planPropHandoff(snapshot.project, shot.id, input) });
    }
    catch (cause) { setError(cause instanceof HandoffReachError ? cause : cause instanceof Error ? cause.message : '无法准备交接。'); }
  };
  const prepareCatch = () => {
    const receiver = choices.find(row => row.key === catchHand);
    if (!live() || old || !canPrepare || !receiver) return;
    const frame = frameIndexForTimeMs(currentTimeMs);
    setPlan(undefined); setCatchPlan(undefined); setError('');
    setCatchPreviewRequested(false); setCatchReviewed(false);
    const incoming = choices.find(row => row.key === primarySwitch.hand);
    if (!flight.enabled && catchRepair && primarySwitch.hand) {
      if (!incoming) { setError('接手已失效，请重新选择接手或明确选择不切换。'); return; }
      if (incoming.key === receiver.key) { setError('接手不能与原主握持手相同，请重新选择接手。'); return; }
    }
    const startFrame = frame - flight.frames;
    const sequence = snapshot.project.editorialSequences?.find(row => row.id === snapshot.project.activeEditorialSequenceId);
    const occurrences = sequence?.occurrences.filter(row => row.shotId === shot.id);
    if (flight.enabled && flight.cut && (!sequence || occurrences?.length !== 1)) {
      setError('请在作品序列中选择本镜头的唯一出镜。'); return;
    }
    try {
      setCatchPlan({ snapshot, timeMs: atFrame(currentTimeMs), value: planAuthoredPropCatch(snapshot.project, shot.id, {
        propId: layer.id, receiverId: receiver.actorId, handId: receiver.handId,
        markId: catchMark || marks[0]!.id, frame, releaseFrame: frame + catchHold,
        ...(!flight.enabled && catchRepair && { holdRepair: { intent: 'continuous-grip' as const,
          ...(incoming && { primarySwitch: { receiverId: incoming.actorId, handId: incoming.handId,
            markId: primarySwitch.mark || marks[0]!.id, frame: frame + primarySwitch.offset } }) } }),
        ...(flight.enabled && { flight: { startFrame, liftPx: flight.liftPx,
          speedMode: flight.ease ? 'ease-in-out' as const : 'constant' as const, releaseFromActorId: flight.giver || undefined,
          ...(flight.cut && sequence && occurrences?.[0] && { editorialCut: { sequenceId: sequence.id, occurrenceId: occurrences[0].id,
            frame: startFrame + Math.ceil(flight.frames / 2) } }) } }),
      }) });
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法准备接住。'); }
  };
  const caught = catchPlan?.snapshot === snapshot && catchPlan.timeMs === atFrame(currentTimeMs) ? catchPlan.value : undefined;
  const prepareMouth = () => {
    if (!live() || old || !canPrepare || !actorHand || !mouthTarget || !gripTarget || invalidHold) {
      setError('请选择带有嘴边标记的角色和动作。');
      return;
    }
    const graspFrame = frameIndexForTimeMs(currentTimeMs, snapshot.project.fps);
    const mouthFrame = graspFrame + mouthDelay;
    const openEndFrame = mouthFrame + mouthOpenHold;
    const releaseFrame = openEndFrame + releaseGap;
    const flightEndFrame = releaseFrame + mouthFlightGap;
    setPlan(undefined); setCatchPlan(undefined); setMouthPlan(undefined); setError('');
    if (authored && palmMark) {
      setHoldFrames(proposedHold);
      setHoldDraft(null);
    }
    try {
      setMouthPlan({
        snapshot,
        timeMs: atFrame(currentTimeMs),
        value: planPropMouthAction(snapshot.project, shot.id, {
          propId: layer.id,
          actorId: actorHand.actorId,
          gripMarkId: gripTarget.id,
          mouthMarkId: mouthTarget.markId,
          graspFrame,
          mouthFrame,
          openEndFrame,
          releaseFrame,
          ...('mode' in actorHand
            ? { mode: actorHand.mode, companionIds: companions,
              ...(palmMark ? { palmHold: { markId: palmMark, releaseFrame: graspFrame + proposedHold } } : {}) }
            : { handId: actorHand.handId, flightEndFrame }),
        }),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法准备嘴边开壳。');
    }
  };
  const mouthed = mouthPlan?.snapshot === snapshot && mouthPlan.timeMs === atFrame(currentTimeMs) &&
    mouthPlan.value.propId === layer.id ? mouthPlan.value : undefined;
  const held = mouthed && 'palmHold' in mouthed ? mouthed.palmHold : undefined;
  const controlScope = [snapshot.project.id, editorProjectStore.getProjectInstanceId(), shot.id, layer.id].join(':');
  const result = plan?.snapshot === snapshot && plan.shotId === shot.id && plan.layerId === layer.id &&
    plan.instance === instance && plan.start === atFrame(currentTimeMs) && plan.target === targetKey(active) ? plan : undefined;
  return <details className="animation-curve-fields prop-handoff-control">
    <summary>{handoffAvailable || lockedGiver ? '双人道具争抢与交接' : choices.length ? '道具接住' : '道具与嘴边'}</summary>
    <fieldset disabled={suspended}>
      {lockedGiver && <div role="status">原递物人已锁定，保留原演法。
        {onPreview && <Button variant="secondary" onClick={() => {
          if (live()) onPreview(snapshot.project, frameTimeMs(saved.second.graspFrame), false);
        }}>回看原动作 · F{saved.second.graspFrame}</Button>}
      </div>}
      {handoffAvailable && <>
      {settings.hands.map((value, index) => <div key={index}>
        <label>{index ? '接手人物' : '起手人物'}<select value={value} onChange={event => {
          const picked = event.currentTarget.value;
          change({ hands: settings.hands.map((item, i) => index === i ? picked : item), ...(index && { supportPartId: '', torsoPartId: '' }) });
        }}><option value="">选择手</option>{choices.map(row => <option key={row.key} value={row.key}>{row.name}</option>)}</select></label>
        <label>{index ? '接手握点' : '起手握点'}<select value={settings.marks[index] || marks[index]!.id} onChange={event => {
          const picked = event.currentTarget.value;
          change({ marks: settings.marks.map((item, i) => index === i ? picked : item) });
        }}>{marks.map(mark => <option key={mark.id} value={mark.id}>{mark.name}</option>)}</select></label>
        <NumericField label={index ? '接手者松手间隔帧' : '起手者松手间隔帧'}
          scrubLabel={index ? '拖动调节接手者松手间隔帧' : '拖动调节起手者松手间隔帧'} scope={controlScope + ':release:' + index} value={String(settings.release[index])}
          min={2} max={120} step={1} onCommit={value => change({ release: settings.release.map((item, i) => i === index ? Math.round(value) : item) })} />
      </div>)}
      <NumericField label="接手间隔帧" scrubLabel="拖动调节接手间隔帧" scope={controlScope + ':grasp'}
        value={String(settings.grasp)} min={0} max={119} step={1} onCommit={v => change({ grasp: Math.round(v) })} />
      {settings.switchLead && <NumericField label="换手间隔帧" scrubLabel="拖动调节换手间隔帧" scope={controlScope + ':switch'}
        value={String(settings.switchAt)} min={0} max={119} step={1} onCommit={v => change({ switchAt: Math.round(v) })} />}
      {old && !saved && <p role="status">旧编排参数无法核实；未准备替换。请按原始参数从自动化入口重排。</p>}
      {lockedCut && <p>重排已采用的交接，沿用原切点 F{lockedCut.frame}；松手间隔从原起拍算起。
        {lockedCut.kind === 'adjacent' && (lockedCut.carriedPosition ? '采纳时会重算下一镜原有接续键。' : '下一镜只核对，不写入。')}</p>}
      {([['switchLead', '争抢中由接手者主导'], ['inherit', '随主导者改变前后关系'], ['cut', settings.place ? '核对下一镜道具衔接' : '核对下一镜飞出衔接'], ['split', '在交接处新建独立镜头切点']] as const).filter(([key]) => !lockedCut || key !== 'cut' && key !== 'split').map(([key, label]) =>
        <label key={key}><input type="checkbox" checked={settings[key]} onChange={event => change({ [key]: event.currentTarget.checked })} />{label}</label>)}
      {!lockedCut && settings.cut && <label><input type="checkbox" checked={settings.carry}
        onChange={event => change({ carry: event.currentTarget.checked })} />{settings.place ? '在下一镜未编排的同道具写入位置接续' : '在下一镜未编排的同道具写入飞出接续'}</label>}
      <label><input type="checkbox" checked={settings.place}
        onChange={event => change({ place: event.currentTarget.checked })} />在松手位置放稳</label>
      {settings.place && <label>松手后支撑<select value={settings.supportPartId}
        onChange={event => change({ supportPartId: event.currentTarget.value })}>
        <option value="">原地放稳</option>
        {choices.find(c => c.key === settings.hands[1])?.supports.map(part =>
          <option value={part.partId} key={part.partId}>随接手者 · {part.displayName}</option>)}
      </select></label>}
      {!settings.place && (['x', 'y'] as const).map(axis => <NumericField key={axis} label={axis === 'x' ? '横向推出' : '纵向推出'}
        scrubLabel={axis === 'x' ? '拖动调节横向推出' : '拖动调节纵向推出'} scope={controlScope + ':push:' + axis} value={String(settings.push[axis])}
        min={-100} max={100} step={1} onCommit={value => change({ push: { ...settings.push, [axis]: value } })} />)}
      {active.kind === 'ambiguous' && <p role="alert">播放头同时命中多段交接，未选择或覆盖任何旧段。</p>}
      {active.kind === 'counterpart' && <p role="status">这里是接续镜头；请从原镜头的交接道具重排。</p>}
      <Button variant="secondary" disabled={!canPrepare} onClick={() => prepare()}>从播放头检查握持与脱手</Button>
      {!lockedCut && !settings.cut && !settings.split && <details>
        <summary>够不到时试近取</summary>
        <label>接手者姿势<select value={settings.reachPosture}
          onChange={e => change({ reachPosture: e.currentTarget.value as HandoffReach['posture'] })}>
          <option value="unknown">保持原姿</option><option value="seated">坐姿</option><option value="standing">站姿</option>
        </select></label>
        {settings.reachPosture === 'seated' && <label>前倾上身<select value={settings.torsoPartId}
          onChange={e => change({ torsoPartId: e.currentTarget.value })}>
          <option value="">不前倾</option>
          {choices.find(c => c.key === settings.hands[1])?.supports.filter(p => p.partId !== settings.supportPartId).map(part =>
            <option value={part.partId} key={part.partId}>{part.displayName}</option>)}
        </select></label>}
        <NumericField label="最多递近（像素）" scrubLabel="拖动调整递近距离" scope={controlScope + ':offer'}
          value={String(settings.maxOfferPx)} min={0} max={120} step={1} onCommit={value => change({ maxOfferPx: value })} />
        <Button variant="secondary" disabled={!canPrepare} onClick={() => prepare(true)}>按顺序试近取</Button>
        {assistance?.attempts.map((attempt, i) => <div key={i}>
          {attempt.step} · {attempt.message}
          {attempt.status === 'reached' ? ' · 可接' : attempt.frame !== undefined &&
            ' · F' + attempt.frame + ' 差 ' + attempt.residual?.toFixed(1) + ' px'}
        </div>)}
        {assistance?.attempts[0]?.frame !== undefined && onPreview && <Button variant="secondary" onClick={() => {
          if (live()) onPreview(snapshot.project, frameTimeMs(assistance.attempts[0]!.frame!), false);
        }}>回看原动作 · F{assistance.attempts[0].frame}</Button>}
      </details>}
      {result && <>
        <output>{result.result.changes.map(row => row.frame + ' 帧 ' + row.name).join(' → ')}
          {result.result.transfer && ' · 下一镜衔接已核对'}
          {result.result.split && ' · 作品序列已排入独立接续镜头'}</output>
        <details><summary>交接节点</summary>
          {result.result.checkpoints.map(row => <div key={row.label}>F{row.frame} · {row.label}</div>)}
        </details>
        {onPreview && <Button variant="secondary" onClick={() => {
          if (!live()) return;
          const { project, split, transfer } = result.result;
          onPreview(split ? editorialView(project, split.sequenceId) : project, result.start, Boolean(split || transfer));
        }}>预览</Button>}
        <Button onClick={() => {
          if (!live()) return;
          try { editorProjectStore.updateProject(result.result.project, '采纳双人道具交接'); setPlan(undefined); }
          catch (cause) { setError(cause instanceof Error ? cause.message : '未采纳。'); }
        }}>采纳交接</Button>
      </>}
      </>}
      {!old && canPrepare && choices.length > 0 && <details><summary>用已编好的飞行接住／生成弧线</summary>
        <label><input type="checkbox" checked={flight.enabled} onChange={event => changeFlight({ enabled: event.target.checked })} />从起点生成接住弧线</label>
        {flight.enabled && <>
          <label>脱手人物<select value={flight.giver} onChange={event => changeFlight({ giver: event.target.value })}>
            <option value="">原本无人持有</option>{shot.layers.filter(row => row.source.kind === 'character').map(row =>
              <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
          <NumericField label="飞行帧数（接住前）" scrubLabel="拖动调节飞行帧数" scope={controlScope + ':catch-flight'}
            value={String(flight.frames)} min={1} max={288} step={1} onCommit={value => changeFlight({ frames: Math.round(value) })} />
          <NumericField label="弧线抬高量" scrubLabel="拖动调节弧线抬高量" scope={controlScope + ':catch-lift'}
            value={String(flight.liftPx)} min={0} max={8192} step={1} onCommit={liftPx => changeFlight({ liftPx })} />
          <label><input type="checkbox" checked={flight.ease} onChange={event => changeFlight({ ease: event.target.checked })} />飞行缓入缓出</label>
          <label><input type="checkbox" checked={flight.cut} onChange={event => changeFlight({ cut: event.target.checked })} />在飞行中点建独立切镜</label>
        </>}
        {!flight.enabled && <label><input type="checkbox" checked={catchRepair} onChange={event => {
          setCatchRepair(event.target.checked); setCatchPlan(undefined); setCatchReviewed(false); setCatchPreviewRequested(false);
        }} />仅修复指定握持区的位移，保留放手后自由轨迹</label>}
        <label>接住手骨<select value={catchHand} onChange={event => { setCatchHand(event.target.value); setCatchPlan(undefined); }}>
          <option value="">选择手</option>{choices.map(row => <option key={row.key} value={row.key}>{row.name}</option>)}
        </select></label>
        <label>接住握点<select value={catchMark || marks[0]!.id} onChange={event => { setCatchMark(event.target.value); setCatchPlan(undefined); }}>
          {marks.map(mark => <option key={mark.id} value={mark.id}>{mark.name}</option>)}
        </select></label>
        {!flight.enabled && catchRepair && <>
          <label>交接后主握持手<select value={primarySwitch.hand} onChange={event => {
            setPrimarySwitch(value => ({ ...value, hand: event.target.value })); setCatchPlan(undefined); setError('');
          }}><option value="">不切换</option>{primarySwitch.hand &&
                !choices.some(row => row.key === primarySwitch.hand && row.key !== catchHand) &&
                <option disabled value={primarySwitch.hand}>{primarySwitch.hand === catchHand ? '与原主握持手相同，请重新选择' : '原接手已失效，请重新选择'}</option>}
            {choices.filter(row => row.key !== catchHand).map(row =>
              <option key={row.key} value={row.key}>{row.name}</option>)}</select></label>
          {primarySwitch.hand && <>
            <label>接手握点<select value={primarySwitch.mark || marks[0]!.id} onChange={event => {
              setPrimarySwitch(value => ({ ...value, mark: event.target.value })); setCatchPlan(undefined);
            }}>{marks.map(mark => <option key={mark.id} value={mark.id}>{mark.name}</option>)}</select></label>
            <NumericField label="接住后第几帧交接并释放原主握点" scrubLabel="拖动调节交接帧" scope={controlScope + ':catch-switch'}
              value={String(primarySwitch.offset)} min={1} max={23} step={1} onCommit={offset => {
                setPrimarySwitch(value => ({ ...value, offset: Math.round(offset) })); setCatchPlan(undefined);
              }} />
          </>}
        </>}
        <NumericField label="握持帧数" scrubLabel="拖动调节握持帧数" scope={controlScope + ':catch-hold'}
          value={String(catchHold)} min={1} max={24} step={1} onCommit={value => {
            setCatchHold(Math.round(value)); setCatchPlan(undefined);
          }} />
        <Button variant="secondary" disabled={!catchHand} onClick={prepareCatch}>{flight.enabled ? '生成并检查接住弧线' : catchRepair ? '检查局部握持修复' : '检查播放头的接住点'}</Button>
        {caught && <>
          <output>F{caught.frame} 接住 · F{caught.releaseFrame} 放手 · 握持最大偏差 {caught.maxHoldGapPx.toFixed(2)} px</output>
          {caught.holdRepair?.primarySwitch && <p>F{caught.holdRepair.primarySwitch.frame} 原主握点释放并交给所选接手</p>}
          {caught.holdRepair && <p>仅原生几何候选，需看实际素材，无自动遮挡或有意滑落判定。</p>}
          {onPreview && <Button variant="secondary" onClick={() => {
            if (live()) {
              onPreview(caught.split ? editorialView(caught.project, caught.split.sequenceId) : caught.project,
                caught.split?.startSequenceTime ?? (caught.generatedFlight ? frameTimeMs(caught.generatedFlight.startFrame) : Math.max(0, atFrame(currentTimeMs) - 400)),
                !!caught.split);
              if (caught.holdRepair) { setCatchPreviewRequested(true); setCatchReviewed(false); }
            }
          }}>预览接住</Button>}
          {caught.holdRepair && <label><input type="checkbox" disabled={!catchPreviewRequested} checked={catchReviewed}
            onChange={event => setCatchReviewed(event.target.checked)} />已看片确认无未知遮挡／有意滑落</label>}
          <Button disabled={!!caught.holdRepair && !catchReviewed} onClick={() => {
            if (!live() || caught.holdRepair && !catchReviewed) return;
            try { editorProjectStore.updateProject(caught.project, caught.holdRepair ? '采纳局部握持修复' : caught.generatedFlight ? '采纳飞行接住' : '采纳已对齐的道具接住'); setCatchPlan(undefined); }
            catch (cause) { setError(cause instanceof Error ? cause.message : '未采纳。'); }
          }}>采纳接住</Button>
        </>}
      </details>}
      {!old && canPrepare && mouthCapableChoices.length > 0 && <details className="prop-mouth-action" data-testid="prop-mouth-action-panel">
        <summary>{authored ? '原动作贴合嘴边' : '拿到嘴边开壳并放开'}</summary>
        <label>持物方式<select value={actorHand?.key ?? ''} onChange={event => {
          setMouthHand(event.target.value); setMouthMarkKey(''); setPalmMark(''); setHoldDraft(null); setMouthPlan(undefined); setCompanions([]); setError('');
        }}>
          {!actorHand && <option value="">{mouthHand ? '请重选动作' : '选择动作'}</option>}{mouthCapableChoices.map(row =>
            <option key={row.key} value={row.key}>{row.name}</option>)}
        </select></label>
        <label>嘴边标记<select value={mouthTarget?.key ?? ''} onChange={event => { setMouthMarkKey(event.target.value); setMouthPlan(undefined); }}>
          {!mouthTarget && <option value="">请重选嘴边标记</option>}
          {filteredMouthTargets.map(row => <option key={row.key} value={row.key}>{row.name}</option>)}
        </select></label>
        <label>道具握点<select value={gripTarget?.id ?? ''} onChange={event => { setMouthGripMark(event.target.value); setMouthPlan(undefined); }}>
          {!gripTarget && <option value="">请重选握点</option>}
          {marks.map(mark => <option key={mark.id} value={mark.id}>{mark.name}</option>)}
        </select></label>
        {authored && (palms.length > 0 || palmMark) && <label>跟随握点
          <select aria-label="跟随握点" value={palmMark} onChange={event => {
            setPalmMark(event.currentTarget.value); setHoldDraft(null); setMouthPlan(undefined); setError('');
          }}>
            <option value="">沿用原轨迹</option>
            {palmMark && !palms.some(mark => mark.id === palmMark) && <option value={palmMark}>请重选握点</option>}
            {palms.map(mark => <option key={mark.id} value={mark.id}>{mark.name}</option>)}
          </select>
        </label>}
        {authored && palmMark && <NumericField label="托住帧数" scrubLabel="拖动调节托住帧数" scope={controlScope + ':palm-hold'}
          value={holdDraft ?? String(holdFrames)} committedValue={String(holdFrames)} min={1} max={mouthDelay} step={1}
          onTextChange={value => { setHoldDraft(value); setMouthPlan(undefined); setError(''); }}
          onCancel={() => { setHoldDraft(null); setMouthPlan(undefined); }}
          onCommit={value => {
            setHoldFrames(Math.round(value)); setHoldDraft(null); setMouthPlan(undefined); setError('');
          }} />}
        {invalidHold && <span role="alert">托住帧数请输入 1 至 {mouthDelay} 的整数。</span>}
        <NumericField label="到嘴边间隔帧" scrubLabel="拖动调节到嘴边间隔帧" scope={controlScope + ':mouth-delay'}
          value={String(mouthDelay)} min={1} max={60} step={1} onCommit={value => { setMouthDelay(Math.round(value)); setMouthPlan(undefined); }} />
        <NumericField label="开壳停留帧" scrubLabel="拖动调节开壳停留帧" scope={controlScope + ':mouth-open'}
          value={String(mouthOpenHold)} min={0} max={24} step={1} onCommit={value => { setMouthOpenHold(Math.round(value)); setMouthPlan(undefined); }} />
        <NumericField label={authored ? '接回原动作间隔帧' : '放开间隔帧'} scrubLabel={authored ? "拖动调节接回间隔帧" : "拖动调节放开间隔帧"} scope={controlScope + ':mouth-release'}
          value={String(releaseGap)} min={authored ? 1 : 0} max={24} step={1} onCommit={value => { setMouthReleaseGap(Math.round(value)); setMouthPlan(undefined); }} />
        {!authored && <NumericField label="放开后飞行帧" scrubLabel="拖动调节放开后飞行帧" scope={controlScope + ':mouth-flight'}
          value={String(mouthFlightGap)} min={1} max={24} step={1} onCommit={value => { setMouthFlightGap(Math.round(value)); setMouthPlan(undefined); }} />}
        {authored && missingCompanions.length > 0 && <Button variant="secondary" onClick={() => {
          setCompanions(companions.filter(id => !missingCompanions.includes(id))); setMouthPlan(undefined); setError('');
        }}>移除失效的随动层（{missingCompanions.length}）</Button>}
        {companionChoices.length > 0 && <details><summary>同步移动（{companions.length}）</summary>
          {companionChoices.map(row => <label key={row.id}><input type="checkbox" checked={companions.includes(row.id)}
            disabled={row.locked && !companions.includes(row.id)}
            onChange={event => {
              setCompanions(event.target.checked ? [...companions, row.id] : companions.filter(id => id !== row.id));
              setMouthPlan(undefined); setError('');
            }} />{row.name}{row.locked ? '（已锁定）' : ''}</label>)}
        </details>}
        <Button variant="secondary" disabled={!actorHand || !mouthTarget || !gripTarget || invalidHold} onClick={prepareMouth}>检查嘴边开壳</Button>
        {mouthed && <output>
          {held && <>{held.departure === 'separated' ? '离手' : '结束跟手'} F{held.releaseFrame} · 跟手偏差 {
            contactGap(Math.max(held.maxEditGapPx, held.maxExportGapPx), held.maxOriginalGapPx)} · </>}
          碰嘴 F{mouthed.shellOpenFrame} · 最大偏差 {
            contactGap(mouthed.maxMouthGapPx, 'maxOriginalGapPx' in mouthed ? mouthed.maxOriginalGapPx : undefined)}
          {held?.departure === 'still-touching' && '，原轨迹仍贴手，请调整抛出位置'}
          {held?.departure === 'unverified' && '，看不清手心，请复查离手帧'}
          {held?.departure === 'actor-follows' && '，角色跟着道具，请检查挂接'}
          {held?.attachedAfterRelease && '，离手后仍挂在角色上，如需独立飞行请解除挂接'}
          {'unchanged' in mouthed && mouthed.unchanged && '，本次未移动图层'}
          {'maxExportGapPx' in mouthed && Math.max(mouthed.maxExportGapPx, held?.maxExportGapPx ?? 0) > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE && '，请复查快速动作的导出画面'}</output>}
        {mouthed && !('unchanged' in mouthed && mouthed.unchanged) && <>
          {onPreview && <Button variant="secondary" onClick={() => {
            if (live()) onPreview(mouthed.project, atFrame(currentTimeMs));
          }}>预览开壳</Button>}
          <Button onClick={() => {
            if (!live()) return;
            try { editorProjectStore.updateProject(mouthed.project, '采纳嘴边开壳动作'); setMouthPlan(undefined); }
            catch (cause) { setError(cause instanceof Error ? cause.message : '未采纳。'); }
          }}>采纳开壳</Button>
        </>}
      </details>}
      {error && <p role="alert">{typeof error === 'string' ? error : error.message}</p>}
      {error instanceof HandoffReachError && error.shotId === shot.id && error.propId === layer.id && onPreview &&
        <Button variant="secondary" onClick={() => {
          if (live()) onPreview(snapshot.project, frameTimeMs(error.frame), false);
        }}>回看原动作 · F{error.frame}</Button>}
    </fieldset>
  </details>;
}
