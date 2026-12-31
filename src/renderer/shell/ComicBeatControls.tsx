import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { z } from 'zod';
import type { Project } from '../../domain/models/project';
import type { Shot } from '../../domain/models/shot';
import { ComicListenerEnsembleSchema, ComicListenerTrialAuthorizationSchema, type ComicListenerEnsemble, type ComicListenerLocalReceipt, type ComicListenerOccurrenceProjection, type ComicListenerTrialAuthorization, type ComicListenerEventTrigger, type ComicPerfCue } from '../../domain/models/comicPerfCue';
import { canMuteComicEffect, comicInnerVoiceClip } from '../../domain/services/ComicPerfCueService';
import type { DesktopRehearsalSchema } from '../../shared/desktop-automation-api';
import { comicListenerOccurrenceSource } from '../../domain/services/ComicListenerOccurrenceService';
import { stagePickEditingScope, listShotOccurrences } from '../../domain/services/StagePickService';
import { characterTemplateHeadParts } from '../../domain/services/CharacterMotionTemplateService';
import { resolveLayerCharacter } from '../../domain/selectors/layerCharacterAppearance';
import { Button } from '../ui';
import { directorReceiptScope } from './directorReceiptChecks';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';

type Action = z.infer<typeof DesktopRehearsalSchema>['action'];
type Run = (action: Action) => Promise<Record<string, unknown>>;
type Candidate = { id: string; version: number; label: string; changed: number; comicListenerEnsemble?: ComicListenerEnsemble;
  comicListenerLocal?: ComicListenerLocalReceipt; blockedExpressions?: string[]; comicListenerOccurrence?: ComicListenerOccurrenceProjection };
export type ComicListenerObservationGroup = { setId: string; revision: number; candidates: Candidate[] };

// Keep only the receipt coordinates across shot switches. The native set
// owns both the candidate and the read-only acceptance record.
type PendingOccurrence = { setId: string; candidateId: string; revision: number; projection: ComicListenerOccurrenceProjection; inFlight: boolean };
const pendingOccurrences = new Map<string, PendingOccurrence>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
function trackOccurrence(scope: string, attempt?: PendingOccurrence) {
  if (attempt) pendingOccurrences.set(scope, attempt);
  else pendingOccurrences.delete(scope);
  listeners.forEach(listener => listener());
}

/** One explicit comic beat, three native rehearsal versions on the same shot clock. */
export function ComicBeatControls({ shot, project, characters = [], revision, blocked, dispatch, release, onObserveGroup, session }: {
  shot: Shot; project?: Project; characters?: Project['characters']; revision: number; blocked: boolean; dispatch: (task: (run: Run) => Promise<void>) => void; release: (setId: string) => Promise<void>;
  onObserveGroup?: (group: ComicListenerObservationGroup | undefined) => void;
  session?: z.infer<typeof DesktopRehearsalSchema>['session'];
}) {
  const [soundSelection, setSoundSelection] = useState('');
  const [reeditId, setReeditId] = useState('');
  const [reactionId, setReaction] = useState('');
  const [listenLineId, setListenLine] = useState('');
  const [knowledge, setKnowledge] = useState<NonNullable<ComicPerfCue['listenerGaze']>['knowledge'] | ''>('');
  const [gaze, setGaze] = useState({ listener: '', target: '', head: '', eye: '', hold: 4, travel: 4 });
  const [listenReactionId, setListenReaction] = useState('');
  const [ensemble, setEnsemble] = useState<{ revision: number; members: ComicListenerEnsemble['members'] }>();
  const [privateAppearance, setPrivateAppearance] = useState('');
  const [ensembleOffset, setEnsembleOffset] = useState(0);
  const [silentListener, setSilentListener] = useState('');

  const [expression, setExpression] = useState({ listener: '', face: '', hold: 4, beforeEnd: 0 });
  const [effects, setEffects] = useState<string[]>([]);
  const [dialogueId, setDialogue] = useState('');
  const [visualDialogueId, setVisualDialogue] = useState('');
  const [hideSubtitle, setHideSubtitle] = useState(false);
  const [muteVoice, setMuteVoice] = useState(false);
  const [visual, setVisual] = useState('');
  const [visualVisible, setVisualVisible] = useState(false);
  const [token, setToken] = useState('');
  const [offsetFrames, setOffset] = useState(0);
  const [durationFrames, setDuration] = useState(1);
  const [performanceMode, setPerformanceMode] = useState(false);
  const [actorLayer, setActorLayer] = useState('');
  const [face, setFace] = useState('');
  const [mouth, setMouth] = useState<'keep' | 'freeze-rest'>('keep');
  const [overlayScope, setOverlayScope] = useState<'eyes' | 'style' | 'spirit'>('spirit');
  const [group, setGroup] = useState<{ id: string; revision: number; candidates: Candidate[]; listenerTrial?: boolean; listenerAuthorization?: ComicListenerTrialAuthorization; soundTrial?: boolean; ensembleTrial?: true }>();
  const [localObservationId, setLocalObservationId] = useState<string>();
  const [seen, setSeen] = useState<string[]>([]);
  const [notice, setNotice] = useState('');
  const [partial, setPartial] = useState<string>();
  const life = useRef(true);
  const owned = useRef<{ id: string; release: (setId: string) => Promise<void> } | undefined>(undefined);
  const scope = session && directorReceiptScope(session, shot.id);
  const pending = useSyncExternalStore(subscribe, () => scope ? pendingOccurrences.get(scope) : undefined);
  useEffect(() => {
    life.current = true;
    return () => {
      life.current = false;
      const group = owned.current;
      owned.current = undefined;
      if (group && (!scope || pendingOccurrences.get(scope)?.setId !== group.id)) void group.release(group.id).catch(() => undefined);
    };
  }, [scope]);
  useEffect(() => {
    if (!onObserveGroup) return;
    if (group?.ensembleTrial && group.revision === revision) {
      const rows = group.candidates.filter(candidate => candidate.changed && (localObservationId
        ? candidate.id === localObservationId : !candidate.comicListenerLocal));
      if (rows.length) onObserveGroup({ setId: group.id, revision, candidates: rows });
    }
    return () => onObserveGroup(undefined);
  }, [group, localObservationId, revision, onObserveGroup]);
  const soundScope = project && stagePickEditingScope(project, shot.id);
  const soundOptions = (shot.effectCues ?? []).flatMap(cue => cue.audioClipIds.flatMap(id => {
    const clip = shot.audioClips.find(row => row.id === id && row.role === 'sfx');
    return clip ? [{ cue, clip, key: cue.id + ':' + clip.id }] : [];
  }));
  const selectedSound = soundOptions.find(row => row.key === soundSelection);
  const actualOccurrence = soundScope?.occurrences[0];
  const soundScopeReady = soundScope && (!soundScope.sequenceId || soundScope.occurrences.length === 1 &&
    actualOccurrence?.rate === 1 && !actualOccurrence.reverse && actualOccurrence.sourceInMs === 0 && actualOccurrence.sourceOutMs === shot.durationMs);
  const line = shot.dialogues.find(row => row.id === dialogueId);
  const visualLine = shot.dialogues.find(row => row.id === visualDialogueId);
  const voiceClip = line && comicInnerVoiceClip(shot, line.id);
  const canMuteVoice = !!voiceClip && !voiceClip.muted && voiceClip.volume > 0;
  const availableEffects = shot.audioClips.filter(clip => !clip.muted && clip.volume > 0 && canMuteComicEffect(shot, clip.id));
  const appearances = project ? listShotOccurrences(project, shot.id) : [];
  const selectedAppearance = appearances.find(row => row.occurrenceId === privateAppearance);
  const privateScope = selectedAppearance && project ? { sequenceId: selectedAppearance.sequenceId, occurrenceId: selectedAppearance.occurrenceId,
    takeId: selectedAppearance.takeId ?? null, sourceFps: project.fps, privateOccurrence: true as const } : undefined;
  let reactionShot = shot;
  let privateAvailable = false;
  if (privateScope && project) {
    try { reactionShot = comicListenerOccurrenceSource(project, shot.id, privateScope).span.shot; privateAvailable = true; }
    catch { /* unsupported appearance remains explicitly selected, never source fallback */ }
  }
  const listenLine = reactionShot.dialogues.find(row => row.id === listenLineId);
  const eventOptions: Array<{ key: string; label: string; trigger: ComicListenerEventTrigger; layerId?: string }> = [
    ...reactionShot.timelineEvents.flatMap(event => event.type === 'character-action' || event.type === 'move' ? [{
      key: 'action:' + event.id, label: '动作 · ' + (reactionShot.layers.find(layer => layer.id === event.layerId)?.name ?? '') + ' · ' + event.startMs + ' ms',
      trigger: { kind: 'action' as const, eventId: event.id }, layerId: event.layerId,
    }] : []),
    ...reactionShot.audioClips.flatMap(clip => clip.role === 'sfx' && !clip.muted && clip.volume > 0 ? [
      { key: 'sfx-start:' + clip.id, label: '拟音起点 · ' + clip.name + ' · ' + clip.startMs + ' ms',
        trigger: { kind: 'sfx' as const, clipId: clip.id, anchor: 'clip-start' as const } },
      ...(clip.syncPointSourceMs !== undefined && clip.syncPointSourceMs >= clip.offsetMs && clip.syncPointSourceMs < clip.offsetMs + clip.endMs - clip.startMs ? [{
        key: 'sfx-sync:' + clip.id, label: '拟音指定响点 · ' + clip.name + ' · ' + (clip.startMs + clip.syncPointSourceMs - clip.offsetMs) + ' ms',
        trigger: { kind: 'sfx' as const, clipId: clip.id, anchor: 'sync-point' as const },
      }] : []),
    ] : []),
  ];
  const selectedTrigger = eventOptions.find(row => row.key === listenLineId);
  const triggerInput = listenLine?.speakerLayerId ? { dialogueId: listenLine.id } : selectedTrigger ? { eventTrigger: selectedTrigger.trigger } : undefined;
  const triggerLayer = listenLine?.speakerLayerId ?? selectedTrigger?.layerId;
  const listenerChoices = reactionShot.timelineEvents.filter(row => (row.type === 'character-action' ||
    row.type === 'expression' && !!listenLine && row.comicCue?.cue.dialogueId === listenLine.id) && !!triggerInput &&
    triggerLayer !== row.layerId && reactionShot.layers.some(layer => layer.id === row.layerId && !layer.locked && layer.source.kind === 'character'));
  const listenerReaction = listenerChoices.find(row => row.id === listenReactionId);
  const gazeActors = project ? reactionShot.layers.flatMap(layer => {
    const actor = resolveLayerCharacter(project, layer);
    if (layer.locked || layer.id === triggerLayer || actor?.mode !== 'adaptive-parts') return [];
    const heads = characterTemplateHeadParts(actor, layer);
    return heads.length ? [{ layer, actor, heads }] : [];
  }) : [];
  const gazeActor = gazeActors.find(row => row.layer.id === gaze.listener);
  const expressionActors = project ? reactionShot.layers.flatMap(layer => {
    const actor = resolveLayerCharacter(project, layer);
    return !layer.locked && layer.id !== triggerLayer && actor && (actor.mode === 'single-image' || actor.mode === 'composite' || actor.mode === 'adaptive-parts' && actor.faceBinding) && actor.expressions?.length
      ? [{ layer, actor }] : [];
  }) : [];
  const expressionActor = expressionActors.find(row => row.layer.id === expression.listener);
  const expressionReady = !!expressionActor?.actor.expressions?.some(row => row.id === expression.face) && Number.isInteger(expression.hold) && expression.hold > 0 && expression.hold <= 120;
  const beforeEndFrames = listenLine ? expression.beforeEnd : 0;
  const expressionTrialReady = expressionReady && Number.isInteger(beforeEndFrames) && beforeEndFrames >= 0 && beforeEndFrames <= 120;
  const gazeTargets = reactionShot.layers.filter(layer => layer.id !== reactionShot.backgroundLayerId &&
    (layer.source.kind === 'asset' || layer.source.kind === 'animation'));
  const knowledgeLabels = { saw: '已看见', heard: '已听见', misread: '误解', pretends: '假装知道', unaware: '尚不知情' } as const;
  const trialModeReady = !privateAppearance && !!triggerInput && !!knowledge && (!!listenerReaction || expressionTrialReady || !!gazeActor && !!gaze.target && !!gaze.head && !!gaze.eye);
  const members = ensemble?.members ?? [];
  const ensembleEditable = !ensemble || ensemble.revision === revision;
  const addMember = (member: ComicListenerEnsemble['members'][number]) => {
    setEnsemble(previous => ({ revision, members: [...(previous?.members ?? []), member].sort((a, b) =>
      (a.channel === 'none' ? Infinity : a.offsetFrames) - (b.channel === 'none' ? Infinity : b.offsetFrames)) }));
  };
  const ensembleScope = privateAppearance ? (privateAvailable ? privateScope : undefined) : project && soundScope ? { sequenceId: soundScope.sequenceId,
    occurrenceId: actualOccurrence?.occurrenceId ?? null, takeId: soundScope.takeId, sourceFps: project.fps } : undefined;
  const ensembleInput = triggerInput && ensembleScope && ComicListenerEnsembleSchema.safeParse({
    ...triggerInput, scope: ensembleScope, members,
  });
  const canAddLook = !privateAppearance && ensembleEditable && members.length < 8 && !!knowledge && !!gazeActor && !!gaze.target &&
    !!gaze.head && !!gaze.eye && !members.some(row => row.listenerLayerId === gaze.listener) &&
    Number.isInteger(ensembleOffset) && ensembleOffset >= 0 && ensembleOffset <= 120 &&
    Number.isInteger(gaze.hold) && gaze.hold > 0 && gaze.hold <= 120 && gaze.travel > 0 && gaze.travel <= 200;
  const canAddExpression = ensembleEditable && members.length < 8 && !!knowledge && expressionReady &&
    !members.some(row => row.listenerLayerId === expression.listener) && Number.isInteger(ensembleOffset) &&
    ensembleOffset >= 0 && ensembleOffset <= 120;
  const canAddSilent = ensembleEditable && members.length < 8 && !!knowledge && !!silentListener &&
    reactionShot.layers.some(layer => layer.id === silentListener && layer.source.kind === 'character' && layer.id !== triggerLayer) &&
    !members.some(row => row.listenerLayerId === silentListener);
  const pickedReaction = shot.timelineEvents.find(row => row.type === 'character-action' && row.id === reactionId);
  const soundIds = effects.filter(id => availableEffects.some(clip => clip.id === id));
  const visualReady = !visual || !!visualLine && !!token.trim() && Number.isInteger(offsetFrames) && offsetFrames >= 0 &&
    Number.isInteger(durationFrames) && durationFrames > 0;
  const mutedVoice = !!(muteVoice && canMuteVoice);
  const hiddenSubtitle = !!line && hideSubtitle && !line.subtitleHidden;
  const hasQuietSound = soundIds.length > 0 || mutedVoice;
  const hasQuietVariant = hasQuietSound || hiddenSubtitle;
  const actor = shot.layers.find(row => row.id === actorLayer && !row.locked && row.source.kind === 'character');
  const actorId = actor?.source.kind === 'character' ? actor.source.characterId : undefined;
  const character = characters.find(row => row.id === actorId);
  const faceReady = !!character?.expressions?.some(row => row.id === face);
  const freezeAvailable = character?.mouthPoseSet?.poses.some(row => row.id === character.mouthPoseSet?.restPoseId && row.target.kind === 'mouth');
  const performanceReady = !!visualLine && !!visual && !!actor && faceReady && visualReady && (mouth === 'keep' || freezeAvailable);
  const ownedCues = shot.timelineEvents.flatMap(event =>
    (event.type === 'expression' || event.type === 'visibility') && event.comicCue?.shotId === shot.id
      ? [{ id: event.id, receipt: event.comicCue }] : []);
  const reedit = ownedCues.find(row => row.id === reeditId);
  const ready = reeditId ? !!reedit && !!token.trim() && Number.isInteger(offsetFrames) && offsetFrames >= 0 &&
    Number.isInteger(durationFrames) && durationFrames > 0 : performanceMode ? performanceReady : !!pickedReaction && visualReady;
  return <details><summary>包袱节拍 · 原版／少一拍／静默</summary>
    {pending && scope && !pending.inFlight && <div role="alert">
      本次出场的采纳结果尚未核实。
      <Button variant="secondary" disabled={blocked} onClick={() => dispatch(async run => {
        const receipt = await run({ kind: 'compare', setId: pending.setId, candidateIds: [pending.candidateId] });
        if (pendingOccurrences.get(scope) !== pending || receipt.status !== 'occurrence-listener-accepted' ||
          receipt.setId !== pending.setId || receipt.candidateId !== pending.candidateId ||
          typeof receipt.revision !== 'number' || receipt.revision <= pending.revision ||
          stableReceiptJson(receipt.projection) !== stableReceiptJson(pending.projection)) return;
        trackOccurrence(scope);
        if (owned.current?.id === pending.setId) { owned.current = undefined; setGroup(undefined); }
        if (life.current) setNotice(receipt.currentPinMatches ? '已核实本次出场的采纳。' : '已核实原采纳，当前出场已改动。');
        await release(pending.setId);
      })}>核对本次采纳</Button>
    </div>}
    {!group ? <>
      {ownedCues.length > 0 && <label>已采纳的视觉触发<select value={reeditId} onChange={event => {
        const row = ownedCues.find(item => item.id === event.target.value);
        setReeditId(event.target.value);
        if (row) { setToken(row.receipt.cue.token); setOffset(row.receipt.cue.offsetFrames); setDuration(row.receipt.cue.durationFrames); }
        else { setToken(''); setOffset(0); setDuration(1); }
      }}><option value="">新试演</option>{ownedCues.map(row => <option key={row.id} value={row.id}>
        {shot.layers.find(layer => layer.id === row.receipt.target.layerId)?.name} · {row.receipt.cue.token} · {row.receipt.cue.offsetFrames} 帧
      </option>)}</select></label>}
      {reeditId ? <>
        <label>对白触发字<input value={token} maxLength={64} onChange={event => setToken(event.target.value)} /></label>
        <label>相对对白起点（帧）<input type="number" min={0} max={1440} value={offsetFrames} onChange={event => setOffset(Number(event.target.value))} /></label>
        <label>恢复偏移（相对对白首帧）<input type="number" min={offsetFrames + 1} max={offsetFrames + 1440}
          value={offsetFrames + durationFrames} onChange={event => setDuration(Number(event.target.value) - offsetFrames)} /></label>
      </> : <>
      {characters.length > 0 && <label><input type="checkbox" checked={performanceMode} onChange={event => setPerformanceMode(event.target.checked)} />同场三种演法：原版／短暂换脸／独立叠层</label>}
      {performanceMode && <>
        <p>先在原镜头设置冷面原版；另两版只改指定触发区间，不改对白、停顿和收尾。</p>
        <label>换脸角色<select value={actorLayer} onChange={event => { setActorLayer(event.target.value); setFace(''); setMouth('keep'); }}>
          <option value="">选择可编辑角色</option>{shot.layers.filter(row => !row.locked && row.source.kind === 'character').map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
        <label>短暂整脸表情<select value={face} onChange={event => setFace(event.target.value)}>
          <option value="">选择表情</option>{character?.expressions?.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
        <label>口型方式<select value={mouth} onChange={event => setMouth(event.target.value as typeof mouth)}>
          <option value="keep">保留原口型事件</option><option value="freeze-rest" disabled={!freezeAvailable}>冻结独立嘴部为静止姿势</option></select></label>
        <label>独立叠层用途<select value={overlayScope} onChange={event => setOverlayScope(event.target.value as typeof overlayScope)}>
          <option value="spirit">灵魂出窍</option><option value="eyes">眼神独立图片</option><option value="style">画风独立图片</option></select></label>
      </>}
      {!performanceMode && <><label>略去一次反应<select value={reactionId} onChange={event => setReaction(event.target.value)}>
        <option value="">选择独立反应动作</option>{shot.timelineEvents.filter(row => row.type === 'character-action').map(row =>
          <option key={row.id} value={row.id}>{shot.layers.find(layer => layer.id === row.layerId)?.name} · {row.name || '动作'} · {row.startMs}–{row.endMs} ms</option>)}
      </select></label>
      <fieldset><legend>静默版只关闭指定声音（可选）</legend>
        {!availableEffects.length && <p>没有可单独静音的音效，可继续试播反应。</p>}
        {availableEffects.map(clip => <label key={clip.id}><input type="checkbox" checked={effects.includes(clip.id)}
          onChange={event => setEffects(previous => event.target.checked ? [...previous, clip.id] : previous.filter(id => id !== clip.id))} />{clip.name} · {clip.startMs} ms</label>)}
      </fieldset>
      <label>静默版字幕／心声<select value={dialogueId} onChange={event => {
        setDialogue(event.target.value); setMuteVoice(false); setHideSubtitle(false);
      }}><option value="">保留原对白</option>{shot.dialogues.map(row => <option value={row.id} key={row.id}>{row.text.slice(0, 60)}</option>)}</select></label>
      {line && <>
        {!line.subtitleHidden && <label><input type="checkbox" checked={hideSubtitle} onChange={event => setHideSubtitle(event.target.checked)} />静默版隐藏此句字幕</label>}
        {canMuteVoice && <label><input type="checkbox" checked={muteVoice} onChange={event => setMuteVoice(event.target.checked)} />静默版关闭此句独立心声／旁白</label>}
      </>}
      </>}
      <label>{performanceMode ? '两版共用触发对白' : '少一拍版画面参照'}<select value={visualDialogueId} onChange={event => {
        setVisualDialogue(event.target.value); setVisual(''); setToken('');
      }}><option value="">保留原画面节拍</option>{shot.dialogues.map(row => <option value={row.id} key={row.id}>{row.text.slice(0, 60)}</option>)}</select></label>
      {visualLine && <>
        <label>{performanceMode ? '独立叠层图片' : '少一拍版画面线索'}<select value={visual} onChange={event => setVisual(event.target.value)}>
          <option value="">保留画面线索</option>{shot.layers.filter(layer => !layer.locked && layer.id !== shot.backgroundLayerId && layer.source.kind === 'asset')
            .map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
        </select></label>
        {visual && <><label>画面线索处理<select value={visualVisible ? 'show' : 'hide'} onChange={event => setVisualVisible(event.target.value === 'show')}>
          <option value="hide">暂时隐藏</option><option value="show">提前显示</option>
        </select></label><label>对白触发字<input value={token} maxLength={64} onChange={event => setToken(event.target.value)} /></label>
          <label>相对对白起点（帧）<input type="number" min={0} max={1440} value={offsetFrames} onChange={event => setOffset(Number(event.target.value))} /></label>
          <label>{performanceMode ? '恢复偏移（相对对白首帧）' : '隐藏持续（帧）'}<input type="number" min={performanceMode ? offsetFrames + 1 : 1} max={performanceMode ? offsetFrames + 1440 : 1440}
            value={performanceMode ? offsetFrames + durationFrames : durationFrames} onChange={event => setDuration(Number(event.target.value) - (performanceMode ? offsetFrames : 0))} /></label></>}
      </>}
      </>}
      <Button disabled={blocked || !ready} onClick={() => dispatch(async run => {
        const omit: ComicPerfCue = { omitReactionEventId: reactionId, ...(visual && visualLine && {
          cue: { dialogueId: visualLine.id, token: token.trim(), offsetFrames, durationFrames },
          target: { kind: 'visibility' as const, layerId: visual, visible: visualVisible },
        }) };
        const quiet: ComicPerfCue = { ...(soundIds.length ? { muteEffects: soundIds } : {}),
          ...(line && (hiddenSubtitle || mutedVoice) && {
            linePresentation: { dialogueId: line.id, ...(hiddenSubtitle ? { subtitleHidden: true } : {}),
              ...(mutedVoice ? { muteInnerVoice: true as const } : {}) },
          }) };
        const sharedCue = { dialogueId: visualDialogueId, token: token.trim(), offsetFrames, durationFrames };
        const data = await run({ kind: 'start', goal: '独立比较反应节拍', shotIds: [shot.id], expectedRevision: revision,
          variants: reedit ? [{ label: 'B · 重编所选触发', operations: [{ name: 'shot.comic-cue', shotId: shot.id,
            input: { reeditCueId: reedit.id, cue: { ...reedit.receipt.cue, token: token.trim(), offsetFrames, durationFrames },
              target: reedit.receipt.target } }] }] : performanceMode ? [
            { label: 'B · 短暂整脸换表情', operations: [{ name: 'shot.comic-cue', shotId: shot.id,
              input: { cue: sharedCue, target: { kind: 'expression', layerId: actorLayer, expressionId: face, mouth } } }] },
            { label: overlayScope === 'spirit' ? 'C · 灵魂出窍独立叠层' : 'C · 独立图片变化', operations: [{ name: 'shot.comic-cue', shotId: shot.id,
              input: { cue: sharedCue, target: { kind: 'visibility', layerId: visual, visible: visualVisible, scope: overlayScope } } }] },
          ] : [{ label: 'B · 少一拍', operations: [{ name: 'shot.comic-cue', shotId: shot.id, input: omit }] },
            ...(hasQuietVariant ? [{ label: hasQuietSound ? 'C · 静默' : 'C · 仅字幕调整', operations: [{ name: 'shot.comic-cue' as const, shotId: shot.id, input: quiet }] }] : []),
            ...(omit.target ? [{ label: 'D · 仅采纳少一拍反应（其他内容不变）', operations: [{
              name: 'shot.comic-cue' as const, shotId: shot.id, input: { omitReactionEventId: reactionId },
            }] }] : [])] });
        const id = String(data.setId);
        if (!life.current) { await release(id); return; }
        owned.current = { id, release };
        setGroup({ id, revision, candidates: data.candidates as Candidate[] });
        setSeen([]); setNotice(''); setPartial(undefined);
      })}>{reeditId ? '比较新触发与原版' : performanceMode ? '同场试播三种演法' : (hasQuietVariant ? '试播三版' : '试播两版') + (visual && visualLine ? '及仅反应' : '')}</Button>
      {project && <details><summary>指定音效响点三版</summary>
        <label>已绑定的动作音效<select value={soundSelection} onChange={event => setSoundSelection(event.target.value)}>
          <option value="">选择明确的已授权音效</option>{soundOptions.map(({ cue, clip, key }) => <option key={key} value={key}>{cue.name} · {clip.name} · {clip.syncPointSourceMs === undefined ? '缺片内响点' : clip.syncPointSourceMs + 'ms'}{cue.lockedAudioClipIds?.includes(clip.id) ? ' · 锁定' : ''}</option>)}
        </select></label>
        {!soundScopeReady && <p>当前出场与演法不唯一、变速或片段裁切，不能试演。</p>}
        <p>同画面、同原声底：提前三帧、正拍、仅静音所选音效。原版另供参照，不在此采纳。</p>
        <Button disabled={blocked || !selectedSound || !soundScopeReady || selectedSound.clip.syncPointSourceMs === undefined || !!selectedSound.cue.lockedAudioClipIds?.includes(selectedSound.clip.id)}
          onClick={() => dispatch(async run => {
            if (!selectedSound || !soundScopeReady || !soundScope) return;
            const source = { cueId: selectedSound.cue.id, clipId: selectedSound.clip.id, takeId: soundScope.takeId,
              ...(actualOccurrence && { sequenceId: actualOccurrence.sequenceId, occurrenceId: actualOccurrence.occurrenceId }) };
            const variants = [{ mode: 'early-three', label: '提前三帧' }, { mode: 'on-beat', label: '正拍' }, { mode: 'mute', label: '仅该音效静音' }] as const;
            const data = await run({ kind: 'start', goal: '同画面指定音效响点试听', shotIds: [shot.id], expectedRevision: revision,
              variants: variants.map(({ mode, label }) => ({ label, operations: [{ name: 'shot.comic-cue' as const, shotId: shot.id,
                input: { soundTrial: { ...source, mode } } }] })) });
            const id = String(data.setId);
            if (!life.current) { await release(id); return; }
            owned.current = { id, release };
            setGroup({ id, revision, candidates: data.candidates as Candidate[], soundTrial: true });
            setSeen([]); setNotice(''); setPartial(undefined);
          })}>试听三个响点方案</Button>
      </details>}
      <details><summary>听者反应三版</summary>
        {appearances.length > 0 && <label>反应出场<select value={privateAppearance} onChange={event => {
          setPrivateAppearance(event.target.value); setEnsemble(undefined); setListenLine(''); setListenReaction('');
          setKnowledge(''); setExpression(previous => ({ ...previous, listener: '', face: '' }));
          setGaze(previous => ({ ...previous, listener: '', target: '', head: '', eye: '' }));
        }}><option value="">独立完整源镜</option>{appearances.map(row => <option key={row.occurrenceId} value={row.occurrenceId}>第 {row.index} 次出场 · 私有演法</option>)}</select></label>}
        {privateAppearance && !privateAvailable && <p>此出场的演法、变速或保护关系不支持独立换脸，保留原版。</p>}
        {privateAvailable && <p>本次出场仅试演整脸换表情，其它出场与原镜保持。</p>}
        <label>触发对白原声／动作／拟音<select value={listenLineId} onChange={event => { setListenLine(event.target.value); setEnsemble(undefined); setSilentListener(''); setListenReaction(''); setKnowledge(''); setExpression(previous => ({ ...previous, listener: '', face: '', beforeEnd: 0 })); setGaze(previous => ({ ...previous, listener: '', target: '', head: '', eye: '' })); }}>
          <option value="">选择明确触发</option>{reactionShot.dialogues.filter(row => row.speakerLayerId && row.audioClipId && !row.voiceSplice).map(row =>
            <option key={row.id} value={row.id}>{row.text.slice(0, 60)}</option>)}
          {eventOptions.map(row => <option key={row.key} value={row.key}>{row.label}</option>)}</select></label>
        <label>作者知情标记<select value={knowledge} onChange={event => setKnowledge(event.target.value as typeof knowledge)}>
          <option value="">明确听者知情状态</option>{Object.entries(knowledgeLabels).map(([value, label]) =>
            <option key={value} value={value}>{label}</option>)}</select></label>
        <label>独立听者动作<select value={listenReactionId} onChange={event => {
          setListenReaction(event.target.value); setExpression(previous => ({ ...previous, listener: '', face: '' })); setGaze(previous => ({ ...previous, listener: '', target: '', head: '', eye: '' }));
        }}>
          <option value="">选择触发首帧已编排的独立反应</option>{listenerChoices.map(row => <option key={row.id} value={row.id}>
            {shot.layers.find(layer => layer.id === row.layerId)?.name} · {row.type === 'character-action' ? row.name || '动作' : '表情'} · {row.startMs}–{row.endMs} ms</option>)}</select></label>
        {project && gazeActors.length > 0 && <details><summary>独立眼神 / 停顿</summary>
          <label>听者<select value={gaze.listener} onChange={event => {
            setListenReaction(''); setExpression(previous => ({ ...previous, listener: '', face: '' })); setGaze(previous => ({ ...previous, listener: event.target.value, target: '', head: '', eye: '' }));
          }}><option value="">选择分件角色</option>{gazeActors.map(row => <option key={row.layer.id} value={row.layer.id}>{row.layer.name}</option>)}</select></label>
          {gazeActor && <>
            <label>目光目标<select value={gaze.target} onChange={event => setGaze(previous => ({ ...previous, target: event.target.value }))}>
              <option value="">选择实际道具</option>{gazeTargets.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
            <label>头部参考<select value={gaze.head} onChange={event => setGaze(previous => ({ ...previous, head: event.target.value, eye: '' }))}>
              <option value="">选择头部</option>{gazeActor.heads.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
            <label>独立眼睛<select value={gaze.eye} onChange={event => setGaze(previous => ({ ...previous, eye: event.target.value }))}>
              <option value="">选择可编辑通道</option><option value="head-only">无独立瞳孔 · 偏头</option>
              {gazeActor.actor.parts.filter(part => part.visible && part.partId !== gaze.head &&
                part.partId !== gazeActor.actor.faceBinding?.targetPartId && !gazeActor.actor.faceBinding?.replacePartIds.includes(part.partId))
                .map(part => <option key={part.partId} value={part.partId}>{part.displayName || '普通部件'}</option>)}</select></label>
            <label>持续帧数<input type="number" min={1} max={120} value={gaze.hold} onChange={event => setGaze(previous => ({ ...previous, hold: Number(event.target.value) }))} /></label>
            <label>移动幅度（像素）<input type="number" min={1} max={200} value={gaze.travel} onChange={event => setGaze(previous => ({ ...previous, travel: Number(event.target.value) }))} /></label>
          </>}
        </details>}
        {expressionActors.length > 0 && <details><summary>独立听者表情</summary>
          <label>表情听者<select value={expression.listener} onChange={event => {
            setListenReaction(''); setGaze(previous => ({ ...previous, listener: '', target: '', head: '', eye: '' }));
            setExpression(previous => ({ ...previous, listener: event.target.value, face: '' }));
          }}><option value="">选择可独立换脸角色</option>{expressionActors.map(row => <option key={row.layer.id} value={row.layer.id}>{row.layer.name}</option>)}</select></label>
          {expressionActor && <><label>听者表情<select value={expression.face} onChange={event => setExpression(previous => ({ ...previous, face: event.target.value }))}>
            <option value="">选择实际表情</option>{expressionActor.actor.expressions?.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
            <label>表情持续帧数<input type="number" min={1} max={120} value={expression.hold} onChange={event => setExpression(previous => ({ ...previous, hold: Number(event.target.value) }))} /></label>
            {listenLine && !privateAppearance && <label>句尾提前帧数（独立试演，0 为句首）<input type="number" min={0} max={120}
              value={expression.beforeEnd} onChange={event => setExpression(previous => ({ ...previous, beforeEnd: Number(event.target.value) }))} /></label>}</>}
        </details>}
        {project && triggerInput && <details><summary>多人共同节拍</summary>
          <p>用上方明确知情及表情、眼神／偏头设置加入听者；不参与者保留原编排。不同帧数决定先后。</p>
          <label>反应偏移（帧）<input type="number" min={0} max={120} value={ensembleOffset}
            onChange={event => setEnsembleOffset(Number(event.target.value))} /></label>
          <Button variant="secondary" disabled={blocked || !canAddLook} onClick={() => {
            if (!canAddLook || !knowledge) return;
            const selection = { listenerLayerId: gaze.listener, targetLayerId: gaze.target, originPartId: gaze.head,
              knowledge, holdFrames: gaze.hold, travel: gaze.travel, offsetFrames: ensembleOffset };
            addMember(gaze.eye === 'head-only' ? { ...selection, channel: 'head' } : { ...selection, channel: 'gaze', eyePartId: gaze.eye });
          }}>加入所选眼神／偏头</Button>
          <Button variant="secondary" disabled={blocked || !canAddExpression} onClick={() => {
            if (canAddExpression && knowledge) addMember({ channel: 'expression', listenerLayerId: expression.listener,
              expressionId: expression.face, holdFrames: expression.hold, offsetFrames: ensembleOffset, knowledge });
          }}>加入所选整脸换表情</Button>
          <Button variant="secondary" disabled={blocked || !!privateAppearance || !ensembleEditable || members.length >= 8 || !knowledge ||
            listenerReaction?.type !== 'character-action' || members.some(row => row.listenerLayerId === listenerReaction.layerId) ||
            !Number.isInteger(ensembleOffset) || ensembleOffset < 0 || ensembleOffset > 120} onClick={() => {
              if (knowledge && listenerReaction?.type === 'character-action') addMember({ channel: 'reaction', listenerLayerId: listenerReaction.layerId,
                eventId: listenerReaction.id, knowledge, offsetFrames: ensembleOffset });
            }}>加入所选头部动作</Button>
          <label>不参与者<select value={silentListener} onChange={event => setSilentListener(event.target.value)}>
            <option value="">选择保留原表演者</option>{reactionShot.layers.filter(layer => layer.source.kind === 'character' && layer.id !== triggerLayer)
              .map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}</select></label>
          <Button variant="secondary" disabled={blocked || !canAddSilent} onClick={() => {
            if (canAddSilent && knowledge) { addMember({ channel: 'none', listenerLayerId: silentListener, knowledge }); setSilentListener(''); }
          }}>加入不参与者</Button>
          {members.map(member => <div key={member.listenerLayerId}>
            <span>{shot.layers.find(layer => layer.id === member.listenerLayerId)?.name ?? '已失效听者'} · {knowledgeLabels[member.knowledge]} · {
              member.channel === 'none' ? '保留原版' : (member.channel === 'expression' ? '整脸换表情' : member.channel === 'gaze' ? '眼神' : member.channel === 'reaction' ? '头部动作' : '偏头') + ' · 晚 ' + member.offsetFrames + ' 帧'}</span>
            <Button variant="secondary" disabled={blocked} onClick={() => setEnsemble(previous => {
              const next = previous?.members.filter(row => row.listenerLayerId !== member.listenerLayerId) ?? [];
              return next.length ? { revision: previous!.revision, members: next } : undefined;
            })}>移除</Button>
          </div>)}
          {!ensembleEditable && <p>原现场已改动，请移除旧声明并重新选定通道。</p>}
          {members.length >= 2 && new Set(members.flatMap(member => member.channel === 'none' ? [] : [member.offsetFrames])).size < 2 &&
            <p>当前没有不同的反应先后。可试演这一版；比较顺序时为至少两名听者设置不同帧数。</p>}
          <Button disabled={blocked || !ensembleEditable || !ensembleInput || !ensembleInput.success} onClick={() => dispatch(async run => {
            if (!ensembleEditable || !ensembleInput || !ensembleInput.success) return;
            const first = ensembleInput.data;
            const offsets = first.members.flatMap(member => member.channel === 'none' ? [] : [member.offsetFrames]).reverse();
            let index = 0;
            const reversed: ComicListenerEnsemble = { ...first, members: first.members.map(member => member.channel === 'none' ? member :
              { ...member, offsetFrames: offsets[index++]! }).sort((a, b) =>
                (a.channel === 'none' ? Infinity : a.offsetFrames) - (b.channel === 'none' ? Infinity : b.offsetFrames)) };
            const distinct = first.members.some(member => member.channel !== 'none' && reversed.members.some(row =>
              row.listenerLayerId === member.listenerLayerId && row.channel !== 'none' && row.offsetFrames !== member.offsetFrames));
            const variants = [{ label: '多人反应候选', input: first }, ...(distinct ? [{ label: '反向反应候选', input: reversed }] : [])];
            const data = await run({ kind: 'start', goal: '同一节拍的有序多人反应', shotIds: [shot.id], expectedRevision: revision,
              variants: variants.map(({ label, input }) => ({ label, operations: [{ name: 'shot.comic-cue' as const, shotId: shot.id, input: {
                listenerEnsemble: input,
              } }] })) });
            const id = String(data.setId);
            if (!life.current) { await release(id); return; }
            owned.current = { id, release };
            setGroup({ id, revision, candidates: data.candidates as Candidate[], ensembleTrial: true });
            setLocalObservationId(undefined); setSeen([]); setNotice(''); setPartial(undefined);
          })}>试演多人反应</Button>
        </details>}
        <p>{listenerReaction ? '原编排、晚两帧、略去所选反应。' : expressionReady ? (beforeEndFrames > 0 ? '原版、句尾前换脸、晚两帧换脸，随后恢复。' : '原版、立即换脸、停顿两帧再换脸，随后恢复。') : '保留原版、立即看向目标、停顿两帧再看。'} 只调整指定通道；不猜剧情。</p>
        <Button disabled={blocked || !trialModeReady} onClick={() => dispatch(async run => {
          if (!triggerInput || !knowledge) return;
          const inputs: ComicPerfCue[] = listenerReaction ? (['delay-two', 'omit'] as const).map(mode => ({
            listenerReaction: { ...triggerInput, listenerLayerId: listenerReaction.layerId, eventId: listenerReaction.id, knowledge, mode },
          })) : expressionTrialReady ? (['immediate', 'pause-two'] as const).map(mode => ({ listenerExpression: {
            ...triggerInput, listenerLayerId: expression.listener, expressionId: expression.face, holdFrames: expression.hold,
            ...(beforeEndFrames > 0 && { beforeEndFrames }), knowledge, mode,
          } })) : (['immediate', 'pause-two'] as const).map(mode => ({ listenerGaze: {
            ...triggerInput, listenerLayerId: gaze.listener, targetLayerId: gaze.target, originPartId: gaze.head,
            ...(gaze.eye !== 'head-only' && { eyePartId: gaze.eye }), knowledge, holdFrames: gaze.hold, travel: gaze.travel, mode,
          } }));
          const data = await run({ kind: 'start', goal: '比较明确听者反应节奏 · 作者标记：' + knowledgeLabels[knowledge], shotIds: [shot.id], expectedRevision: revision,
            variants: inputs.map((input, index) => ({ label: String(index + 1), operations: [
              { name: 'shot.comic-cue' as const, shotId: shot.id, input },
            ] })) });
          const id = String(data.setId);
          if (!life.current) { await release(id); return; }
          const candidates = [...data.candidates as Candidate[]];
          // Blind comparison presentation only; native IDs retain ownership.
          for (let index = candidates.length - 1; index > 0; index--) {
            const other = Math.floor(Math.random() * (index + 1));
            [candidates[index], candidates[other]] = [candidates[other]!, candidates[index]!];
          }
          owned.current = { id, release };
          const authorization = ComicListenerTrialAuthorizationSchema.safeParse(data.comicListenerTrial);
          setGroup({ id, revision, candidates: candidates.map((candidate, index) => ({ ...candidate, label: `方案 ${index + 1}` })),
            listenerTrial: true, ...(authorization.success && { listenerAuthorization: authorization.data }) });
          setSeen([]); setNotice(''); setPartial(undefined);
        })}>匿名比较三版</Button>
      </details>
    </> : <>
      <p>同一镜头起止与原时钟。试播不写工程；不自动选择版本。</p>
      {group.listenerTrial && <p data-testid="comic-listener-authorization">作者知情：{group.listenerAuthorization?.selection.knowledge
        ? knowledgeLabels[group.listenerAuthorization.selection.knowledge] : '未标记（旧试演）'}</p>}
      {group.soundTrial && <p>请先关闭当前试听窗口，再切换方案或结束试演。</p>}
      {group.ensembleTrial && localObservationId && <Button variant="secondary" disabled={blocked}
        onClick={() => setLocalObservationId(undefined)}>返回多人方案对照</Button>}
      {group.candidates.map(candidate => <div key={candidate.id}>
        <span>{candidate.label}</span>
        {!!candidate.comicListenerEnsemble && !candidate.comicListenerLocal && <div>
          {candidate.comicListenerEnsemble.members.map(member => member.channel === 'none'
            ? <span key={member.listenerLayerId}>{shot.layers.find(layer => layer.id === member.listenerLayerId)?.name} · 保留原版</span>
            : candidate.blockedExpressions?.includes(member.listenerLayerId)
            ? <span key={member.listenerLayerId}>{shot.layers.find(layer => layer.id === member.listenerLayerId)?.name} · 表情、口型或手修检查未通过，保留原版</span>
            : <Button key={member.listenerLayerId} variant="secondary" disabled={blocked || revision !== group.revision}
            onClick={() => dispatch(async run => {
              const data = await run({ kind: 'comic-listener-local', setId: group.id, candidateId: candidate.id,
                candidateVersion: candidate.version, expectedRevision: group.revision, listenerLayerId: member.listenerLayerId, channel: member.channel });
              if (!life.current) return;
              const local = data.candidate as Candidate;
              setGroup(previous => previous?.id === group.id ? { ...previous, candidates: previous.candidates.some(row => row.id === local.id)
                ? previous.candidates : [...previous.candidates, local] } : previous);
              setLocalObservationId(local.id);
            })}>仅试演 {shot.layers.find(layer => layer.id === member.listenerLayerId)?.name} · {
              member.channel === 'expression' ? '整脸换表情' : member.channel === 'gaze' ? '眼神' : member.channel === 'head' ? '偏头' : '头部动作'} · 晚 {member.offsetFrames} 帧</Button>)}
        </div>}
        <Button variant="secondary" disabled={blocked || revision !== group.revision} onClick={() => dispatch(async run => {
          const result = await run({ kind: 'preview', setId: group.id, candidateId: candidate.id, shotId: shot.id,
            currentCandidate: { revision: group.revision, version: candidate.version } });
          setPartial(undefined);
          if (result.status === 'previewed') setSeen(previous => [...previous, candidate.id]);
        })}>原速带声回看</Button>
        {!group.soundTrial && (candidate.changed > 0 || group.listenerTrial) && <Button disabled={blocked || revision !== group.revision || !seen.includes(candidate.id) || !!(pending && candidate.comicListenerOccurrence)}
          onClick={() => dispatch(async run => {
            if (group.listenerTrial && candidate.changed === 0) {
              await run({ kind: 'release', setId: group.id });
              if (owned.current?.id === group.id) owned.current = undefined;
              if (life.current) { setNotice('保留原版。'); setGroup(undefined); }
              return;
            }
            const attempt = candidate.comicListenerOccurrence && { setId: group.id, candidateId: candidate.id,
              revision: group.revision, projection: candidate.comicListenerOccurrence, inFlight: true };
            if (scope && attempt) {
              if (pendingOccurrences.has(scope)) return;
              trackOccurrence(scope, attempt);
              setNotice('');
            }
            let result: Record<string, unknown>;
            try {
              result = await run({ kind: 'confirm', setId: group.id, candidateId: candidate.id, expectedRevision: group.revision,
                ...(partial === candidate.id ? { acceptPartialMedia: true } : {}) });
            } catch (error) {
              if (scope && attempt) {
                if (!(error instanceof Error && 'outcomeUnknown' in error && error.outcomeUnknown === false)) {
                  trackOccurrence(scope, { ...attempt, inFlight: false });
                  return;
                }
                trackOccurrence(scope);
                if (!life.current) await release(group.id);
              }
              throw error;
            }
            if (scope && attempt) {
              if (result.status === 'confirmed' && (result.candidateId !== attempt.candidateId ||
                typeof result.revision !== 'number' || result.revision <= attempt.revision ||
                stableReceiptJson(result.comicListenerOccurrence) !== stableReceiptJson(attempt.projection))) {
                trackOccurrence(scope, { ...attempt, inFlight: false });
                return;
              }
              trackOccurrence(scope);
              if (!life.current) { await release(group.id); return; }
            }
            if (result.status === 'confirmed') {
              await run({ kind: 'release', setId: group.id });
              if (owned.current?.id === group.id) owned.current = undefined;
              if (!life.current) return;
              setNotice(result.changed ? '已采纳这一演法，可用撤销恢复原版。' : '无变化，正式镜头保持原样。');
              setGroup(undefined);
            } else if (result.status === 'retention-incomplete') {
              if (candidate.comicListenerLocal || candidate.comicListenerEnsemble?.scope.privateOccurrence) {
                setSeen(previous => previous.filter(id => id !== candidate.id));
                setNotice('候选的来源尚未核对完整，保留原版，请恢复原素材并重新试演。');
                return;
              }
              setPartial(candidate.id);
              setNotice('部分历史媒体未能留存（缺图 ' + (Array.isArray(result.missingImageIds) ? result.missingImageIds.length : 0) +
                '，缺音 ' + (Array.isArray(result.missingAudioIds) ? result.missingAudioIds.length : 0) +
                '，未冻结 ' + Number(result.unfrozenMediaCount ?? 0) +
                (result.mediaScopeIncomplete ? '，素材覆盖清单不完整' : '') +
                (Number(result.omittedImageCount ?? 0) ? '，另有 ' + Number(result.omittedImageCount) + ' 张图片未列入' : '') + '）。尚未采纳；可先取消，或明确接受仅按当前可用素材采纳。');
            } else setNotice(String(result.message ?? '候选未采纳，保留原版。'));
          })}>{partial === candidate.id ? '接受缺件并采纳' : '采纳此版'}</Button>}
        {partial === candidate.id && <Button variant="secondary" disabled={blocked} onClick={() => setPartial(undefined)}>先不采纳</Button>}
      </div>)}
      <Button variant="secondary" disabled={blocked || pending?.setId === group.id} onClick={() => dispatch(async run => {
        await run({ kind: 'release', setId: group.id }); if (owned.current?.id === group.id) owned.current = undefined; setGroup(undefined); setSeen([]); setPartial(undefined);
      })}>保留原版／结束试演</Button>
    </>}
    {notice && <div role="status">{notice}</div>}
  </details>;
}
