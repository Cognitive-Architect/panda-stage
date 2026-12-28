import { useEffect, useMemo, useState } from 'react';
import { readShotTake } from '../../domain/services/RehearsalChanges';
import type { z } from 'zod';
import type { CharacterActionEvent, Project, Shot } from '../../domain/models';
import { DirectorIntentLabels, type DirectorStyleComparison, type IntentInput } from '../../shared/director-intent-rehearsal-api';
import type { DesktopRehearsalSchema } from '../../shared/desktop-automation-api';
import { resolveEffectiveRig, activeRiglessAppearance } from '../../domain/selectors/layerCharacterAppearance';
import { Button } from '../ui';
import type { WorkbenchPerformanceScope } from '../../shared/desktop-automation-series-api';
import { SeriesPerformanceSearchPanel } from './SeriesPerformanceSearchPanel';
import { captureStyleOccurrence, locateStyleOccurrence, needsExplicitStyleScope, type DirectorReceipt } from '../../shared/desktop-automation-director-api';
import { editorialSequence } from '../../domain/selectors/editorialClock';
import { editorialReviewOccurrences } from '../../shared/rehearsal-editorial-observation';

type Action = z.infer<typeof DesktopRehearsalSchema>['action'];
type Variant = Extract<IntentInput['plan'], { kind: 'intent' }>['variants'][number];
type Reading = keyof typeof DirectorIntentLabels;
const readings = Object.keys(DirectorIntentLabels) as Reading[];
type Candidate = { id: string; label: string; blindLabel?: string; observation?: { saw: string; unclear: string }; changed: number };
type InputRow = { actionId: string; purpose: string; concealment: string; delay: number; reveal: number; intensity: number;
  second?: Reading; secondExpressionId?: string; microKind: 'keep' | 'still' | 'slower' | 'prop'; microEvent: string; propLayerId: string; propAssetId: string };
const blank: InputRow = { actionId: '', purpose: '', concealment: '', delay: 0, reveal: 0, intensity: 1,
  microKind: 'keep', microEvent: '', propLayerId: '', propAssetId: '' };

type ReferenceChoice = { selection: DirectorStyleComparison['selection']; token: string; label: string };
function DirectorStyleReference({ scope, choose }: { scope: WorkbenchPerformanceScope; choose(value?: ReferenceChoice): void }) {
  const [links, setLinks] = useState<{ seriesId: string; episodeId: string; label: string }[]>();
  const [index, setIndex] = useState(0);
  const [error, setError] = useState('');
  const { projectRoot, projectId, openInstanceId, revision } = scope;
  useEffect(() => {
    let active = true;
    const command = { name: 'series.continuity', action: 'performance-context', seriesId: 'local', projectId } as const;
    void window.pandaStage.project.seriesPerformance({ editor: { projectRoot, projectId, openInstanceId, revision }, command })
      .then(response => {
        if (!active) return;
        if (response.ok) setLinks(response.data.links as NonNullable<typeof links>);
        else setError(response.message);
      }, failure => { if (active) setError(String(failure)); });
    return () => { active = false; };
  }, [projectRoot, projectId, openInstanceId, revision]);
  const link = links?.[index];
  return <>
    {error && <p role="alert">{error}</p>}
    {links?.length === 0 && <p>本工程未关联系列，只作本地风格试演。</p>}
    {links && links.length > 1 && <label>对照系列<select value={index} onChange={event => { setIndex(Number(event.target.value)); choose(); }}>
      {links.map((row, i) => <option key={row.seriesId} value={i}>{row.label}</option>)}</select></label>}
    {link && <SeriesPerformanceSearchPanel key={link.seriesId + ':' + link.episodeId} editor={{ ...scope, episodeId: link.episodeId }}
      seriesId={link.seriesId} episodeId={link.episodeId} permissionEpoch={0} onSourceInvalidated={() => choose()} onChooseReference={choose} />}
  </>;
}

export function DirectorIntentControls({ project, shot: native, characters, assets, directorStyles, comparisonScope, revision, blocked, dispatch, session }: {
  session?: { sessionId: string; projectId: string; instanceId: number };
  project?: Project; shot: Shot; characters: Project['characters']; assets: Project['assets']; directorStyles?: Project['directorStyles']; comparisonScope?: WorkbenchPerformanceScope; revision: number; blocked: boolean;
  dispatch: (task: (run: (action: Action) => Promise<Record<string, unknown>>) => Promise<void>) => void;
}) {
  const [selectedEvent, setEvent] = useState('');
  const [dialogue, setDialogue] = useState('');
  const [mode, setMode] = useState<'intent' | 'wait' | 'style-camera' | 'style-sound' | 'style-gaze' | 'style-scene'>('intent');
  const [cameraTime, setCameraTime] = useState('');
  const [replaceReviewId, setReplaceReviewId] = useState('');
  const [oldStyles, setOldStyles] = useState<{ reviewId: string; title: string; styleChoice: NonNullable<DirectorReceipt['styleChoice']> }[]>([]);
  const [oldStyleCursor, setOldStyleCursor] = useState<string | null | undefined>();
  const [oldStyleError, setOldStyleError] = useState('');
  const [loadReviews, setLoadReviews] = useState(false);

  const [inheritedZoom, setInheritedZoom] = useState('');
  const [inheritedStyleId, setInheritedStyleId] = useState('');
  const [exceptionZoom, setExceptionZoom] = useState('');
  const [gazeLayer, setGazeLayer] = useState('');
  const [gazeTarget, setGazeTarget] = useState('');
  const [gazeOrigin, setGazeOrigin] = useState('');
  const [gazeHead, setGazeHead] = useState<string[]>([]);
  const [gazeEyes, setGazeEyes] = useState<string[]>([]);
  const [gazeCue, setGazeCue] = useState('');
  const [gazeHold, setGazeHold] = useState('12');
  const [gazeTravel, setGazeTravel] = useState('8');
  const [gazeEyeTravel, setGazeEyeTravel] = useState('4');
  const [reactionClip, setReactionClip] = useState('');
  const [reactionLine, setReactionLine] = useState('');
  const [reactionStart, setReactionStart] = useState('');
  const [reactionEnd, setReactionEnd] = useState('');
  const [exceptionDelay, setExceptionDelay] = useState('');
  const [reference, setReference] = useState<ReferenceChoice>();
  const [relationship, setRelationship] = useState<'callback' | 'avoid-repeat'>('callback');
  const [referenceNote, setReferenceNote] = useState('');
  const [gazeReference, setGazeReference] = useState<ReferenceChoice>();
  const [gazeReferenceNote, setGazeReferenceNote] = useState('');
  const [gazeRelationship, setGazeRelationship] = useState<'callback' | 'avoid-repeat'>('callback');
  const [referenceChecked, setReferenceChecked] = useState(false);
  const [keptChannel, setKeptChannel] = useState<'gaze' | 'sound'>();

  const [rows, setRows] = useState<Partial<Record<Reading, InputRow>>>({});
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [opened, setOpened] = useState('');
  const [notes, setNotes] = useState<Record<string, { saw: string; unclear: string }>>({});
  const [saved, setSaved] = useState<string[]>([]);
  const [choices, setChoices] = useState<Candidate[]>();
  const [setId, setGroup] = useState('');
  const [missing, setMissing] = useState(0);
  const [unavailable, setUnavailable] = useState<number[]>([]);
  const [revealed, setRevealed] = useState(false);
  const [reason, setReason] = useState('');
  const [receipt, setReceipt] = useState('');
  const [reviewOccurrenceId, setReviewOccurrenceId] = useState('');
  const [startOccurrenceId, setStartOccurrenceId] = useState('');
  const reviewSequence = project && editorialSequence(project);
  const appearances = useMemo(() => mode.startsWith('style-') && project && reviewSequence
    ? editorialReviewOccurrences(project, native.id) : [], [mode, project, reviewSequence, native.id]);
  const takes = project?.shotTakes?.find(row => row.shotId === native.id);
  const chooseScope = mode.startsWith('style-') && project && needsExplicitStyleScope(project, native.id);
  const target = chooseScope ? appearances.find(row => row.id === startOccurrenceId) : undefined;
  const privateOccurrence = target && reviewSequence && { sequenceId: reviewSequence.id, occurrenceId: target.id,
    takeId: target.takeId ?? takes?.activeId ?? null };
  const scopeReady = !chooseScope || startOccurrenceId === 'source' || !!privateOccurrence;
  const shot = useMemo(() => {
    const take = target?.takeId && takes?.takes.find(row => row.id === target.takeId);
    return take ? readShotTake(native, take.overrides) : native;
  }, [target, takes, native]);
  const event = shot.timelineEvents.find(row => row.type === 'character-action' && row.id === selectedEvent);
  const layer = shot.layers.find(row => row.id === event?.layerId && row.source.kind === 'character' && !row.locked);
  const actorId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const actor = characters.find(row => row.id === actorId);
  const props = shot.layers.filter(row => row.id !== shot.backgroundLayerId && !row.locked && row.source.kind === 'asset');
  const rowFor = (reading: Reading) => rows[reading] ?? { ...blank, reveal: event?.startMs ?? 0 };
  function update(reading: Reading, value: Partial<InputRow>) {
    setRows(current => ({ ...current, [reading]: { ...rowFor(reading), ...value } }));
  }
  function beat(reading: Reading, row: InputRow) {
    return { layerId: layer!.id, purpose: row.purpose, concealment: row.concealment, revealMs: row.reveal,
      curve: [{ timeMs: row.reveal, mood: reading, intensity: row.intensity },
        ...(row.second && row.reveal + 100 < shot.durationMs ? [{ timeMs: row.reveal + 100, mood: row.second, intensity: row.intensity * 0.6, expressionId: row.secondExpressionId || undefined }] : [])] };
  }
  const isReady = !!event && !!actor && !!dialogue && (mode === 'wait' ? !!rowFor('suspicion').purpose.trim() :
    readings.every(reading => rowFor(reading).purpose.trim())) && (mode === 'intent' && !start && !end || !!start && !!end && Number(start) < Number(end));
  const styleCamera = mode === 'style-camera';
  // Use the same durable director-review list as the history workbench. No
  // user-supplied receipt body enters the renderer or the formal style switch.
  useEffect(() => {
    if (!mode.startsWith('style-') || !loadReviews || !session) return;
    let live = true;
    const afterReviewId = oldStyleCursor;
    if (afterReviewId === null) return;
    void window.pandaStage.desktopAutomation.rehearsal({ name: 'director.review', session, expectedRevision: revision,
      action: { kind: 'list', limit: 20, ...(afterReviewId && { afterReviewId }) } }).then(result => {
      if (!live) return;
      setLoadReviews(false);
      if (!result.ok) { setOldStyleError(result.message); return; }
      const rows = (result.data.reviews as typeof oldStyles | undefined) ?? [];
      setOldStyles(current => [...current, ...rows.filter(row => row.styleChoice?.shotId === shot.id &&
        !current.some(old => old.reviewId === row.reviewId))]);
      setOldStyleCursor(typeof result.data.nextReviewId === 'string' ? result.data.nextReviewId : null);
      setOldStyleError('');
    }).catch(() => { if (live) { setLoadReviews(false); setOldStyleError('无法读取旧风格。'); } });
    return () => { live = false; };
  }, [mode, loadReviews, session, revision, oldStyleCursor, shot.id]);

  const styleScene = mode === 'style-scene';
  const styleSound = mode === 'style-sound' || styleScene, styleGaze = mode === 'style-gaze' || styleScene, styleBlind = styleCamera || styleSound || styleGaze;
  const styleScope = { shotId: shot.id, startMs: Number(styleCamera ? cameraTime : reactionStart),
    endMs: Number(styleCamera ? cameraTime : reactionEnd) };
  const previousStyleOptions = oldStyles.filter(({ styleChoice: choice }) => {
    if (choice.shotId !== shot.id || choice.mode !== mode || choice.startMs !== styleScope.startMs ||
        choice.endMs !== styleScope.endMs) return false;
    const at = choice.occurrence;
    if (privateOccurrence ? !at || at.sequenceId !== privateOccurrence.sequenceId || at.occurrenceId !== privateOccurrence.occurrenceId ||
      at.takeId !== privateOccurrence.takeId || at.takeId === at.nativeTakeId : at?.takeId && at.takeId !== at.nativeTakeId) return false;
    const gaze = choice.gazeLocation, sound = choice.soundLocation;
    if (styleGaze && (!gaze || gaze.layerId !== gazeLayer || gaze.targetLayerId !== gazeTarget ||
        gaze.originPartId !== gazeOrigin || gaze.cueFrame !== Number(gazeCue))) return false;
    return !styleSound || (styleScene && !sound) || sound?.clipId === reactionClip && sound.anchorDialogueId === reactionLine;
  });
  const previousStyle = previousStyleOptions.find(row => row.reviewId === replaceReviewId);
  const occurrenceOptions = project && reviewSequence && styleBlind && choices && revealed
    ? appearances.flatMap(row => {
      const requested = { shotId: shot.id, sequenceId: reviewSequence.id, occurrenceId: row.id };
      if (privateOccurrence) return row.id === privateOccurrence.occurrenceId ? [{ ...row, requested, canAdopt: true }] : [];
      const location = locateStyleOccurrence(project, styleScope, requested);
      return location ? [{ ...row, requested, canAdopt: !!captureStyleOccurrence(project, styleScope, requested) }] : [];
    }) : [];
  const reviewOccurrence = occurrenceOptions.find(row => row.id === (privateOccurrence?.occurrenceId ?? reviewOccurrenceId));
  const soundTarget = shot.audioClips.find(row => row.id === reactionClip);
  const soundAnchor = shot.dialogues.find(row => row.id === reactionLine);
  const gazeActors = shot.layers.filter(layer => !layer.locked && layer.source.kind === 'character' &&
    characters.some(character => character.id === (layer.source.kind === 'character' ? layer.source.characterId : '') &&
      character.mode === 'adaptive-parts' && !activeRiglessAppearance(character, layer)));
  const gazeActorLayer = gazeActors.find(row => row.id === gazeLayer);
  const gazeActor = characters.find(row => row.id === (gazeActorLayer?.source.kind === 'character' ? gazeActorLayer.source.characterId : '') && row.mode === 'adaptive-parts');
  const gazeRig = gazeActor?.mode === 'adaptive-parts' && gazeActorLayer ? resolveEffectiveRig(gazeActor, gazeActorLayer) : undefined;
  const gazeParts = gazeRig?.parts.filter(part => part.visible && !gazeRig.bitmapSkins?.some(row => row.partId === part.partId) &&
    !gazeRig.vectorSkins?.some(row => row.partId === part.partId)) ?? [];
  const gazeTargets = shot.layers.filter(row => row.id !== shot.backgroundLayerId && (row.source.kind === 'asset' || row.source.kind === 'animation'));
  const manualKeys = shot.camera?.mode === 'manual' && !shot.camera.overrides?.length && !shot.sharedSceneLink
    ? shot.camera.keys.filter(row => !row.dialogueAnchorId) : [];
  const pickedKey = manualKeys.find(row => String(row.timeMs) === cameraTime);
  const inheritedStyle = directorStyles?.find(row => row.id === inheritedStyleId);
  const zooms = [inheritedStyleId ? inheritedStyle?.cameraZoom ?? NaN : Number(inheritedZoom), Number(exceptionZoom)];
  const cameraReady = !!pickedKey && zooms.every(zoom => Number.isFinite(zoom) && zoom >= 0.01 && zoom <= 20 && (previousStyle || zoom !== pickedKey.zoom))
    && zooms[0] !== zooms[1];
  const segmentReady = !!inheritedStyle && !!reactionStart.trim() && !!reactionEnd.trim() &&
    Number.isSafeInteger(Number(reactionStart)) && Number.isSafeInteger(Number(reactionEnd)) &&
    Number(reactionStart) >= 0 && Number(reactionStart) < Number(reactionEnd) && Number(reactionEnd) <= shot.durationMs &&
    !!exceptionDelay.trim() && Number.isSafeInteger(Number(exceptionDelay)) && Number(exceptionDelay) >= 0 &&
    Number(exceptionDelay) <= 3000 && Number(exceptionDelay) !== inheritedStyle.reactionMs && (!reference || !!referenceNote.trim());

  const soundReady = segmentReady && !!reactionLine && !!reactionClip;
  const gazeReady = !!shot.camera && segmentReady && !!gazeActor && !!gazeTarget && !!gazeOrigin && !!gazeCue.trim() &&
    [gazeCue, gazeHold, gazeTravel, gazeEyeTravel].every(value => value.trim() && Number.isFinite(Number(value))) &&
    Number.isSafeInteger(Number(gazeCue)) && Number(gazeCue) >= 0 && Number.isSafeInteger(Number(gazeHold)) &&
    Number(gazeHold) >= 1 && Number(gazeHold) <= 100 && Number(gazeTravel) >= 0 && Number(gazeTravel) <= 200 &&
    Number(gazeEyeTravel) >= 0 && Number(gazeEyeTravel) <= 200;
  return <details><summary>导演意图试演与盲看</summary>
    {!choices ? <>
      <label>排练<select value={mode} onChange={e => setMode(e.target.value === 'wait' ? 'wait' : e.target.value === 'style-camera' ? 'style-camera' : e.target.value === 'style-sound' ? 'style-sound' : e.target.value === 'style-gaze' ? 'style-gaze' : e.target.value === 'style-scene' ? 'style-scene' : 'intent')}>
        <option value="intent">同句五种真实意图</option><option value="wait">只推迟一个动作，试五档对视</option>
        <option value="style-camera">同一镜头：自由、继承、破例</option><option value="style-sound">局部反应声：自由、继承、破例</option><option value="style-gaze">局部目光：自由、继承、破例</option><option value="style-scene">同段声画：逐项取舍</option></select></label>
      {chooseScope && <label>试演范围<select value={startOccurrenceId} onChange={event => {
        setStartOccurrenceId(event.target.value); setReplaceReviewId('');
      }}>
        <option value="">选择出场</option>
        {appearances.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
        <option value="source">源镜头（所有引用）</option>
      </select></label>}
      {styleCamera ? <>
        <label>手动机位关键帧<select value={cameraTime} onChange={e => { setCameraTime(e.target.value); setReplaceReviewId(''); }}>
          <option value="">选择不带对白锚点的关键帧</option>
          {manualKeys.map(key => <option key={key.timeMs} value={String(key.timeMs)}>{key.timeMs} ms · 原倍率 {key.zoom}</option>)}
        </select></label>
        {session && pickedKey && <details><summary>切换已采纳的机位风格（保留后手修）</summary>
          <Button disabled={blocked || loadReviews || oldStyleCursor === null} onClick={() => setLoadReviews(true)}>
            {oldStyles.length ? '读更多正式回执' : '读取已采纳风格'}
          </Button>
          {oldStyleError && <p role="alert">{oldStyleError}</p>}
          <label>旧风格<select aria-label="旧机位风格" value={replaceReviewId} onChange={event => setReplaceReviewId(event.target.value)}>
            <option value="">新试演，不切换旧风格</option>
            {previousStyleOptions.map(row => <option key={row.reviewId} value={row.reviewId}>{row.title} · {row.styleChoice.label}</option>)}
          </select></label>
          {previousStyle && <p>只撤此刻仍属旧风格的倍率；有冲突时原手修不动。</p>}
        </details>}
        <label>继承依据<select value={inheritedStyleId} onChange={e => setInheritedStyleId(e.target.value)}>
          <option value="">本次手填倍率</option>
          {directorStyles?.map(row => <option key={row.id} value={row.id}>{row.name} · 倍率 {row.cameraZoom}</option>)}
        </select></label>
        {inheritedStyleId ? <p>仅借已保存规则的倍率 {inheritedStyle?.cameraZoom ?? '已不可用'}，不推断其他风格或更改默认。</p> :
          <label>继承倍率<input type="number" min="0.01" step="0.05" max="20" value={inheritedZoom} onChange={e => setInheritedZoom(e.target.value)} /></label>}
        <label>破例倍率<input type="number" min="0.01" step="0.05" max="20" value={exceptionZoom} onChange={e => setExceptionZoom(e.target.value)} /></label>
        <p>只试这一关键帧的倍率及其相邻插值。台词、声音和表演保持原样。</p>
        <Button disabled={blocked || !scopeReady || !cameraReady} onClick={() => dispatch(async run => {
          const data = await run({ kind: 'style-camera-start', expectedRevision: revision, shotId: shot.id,
            ...(privateOccurrence && { privateOccurrence }),
            timeMs: Number(cameraTime), inheritedZoom: zooms[0]!, exceptionZoom: zooms[1]!,
            ...(inheritedStyle && { inheritedStyleId: inheritedStyle.id }), ...(previousStyle && { replaceReviewId: previousStyle.reviewId }) });
          setGroup(String(data.setId)); setChoices(data.candidates as Candidate[]); setMissing(0);
          setOpened(''); setRest();
          if (previousStyle?.styleChoice.occurrence) setReviewOccurrenceId(previousStyle.styleChoice.occurrence.occurrenceId);
        })}>生成机位盲比</Button>
      </> : styleSound || styleGaze ? <>
        <label>已保存反应节拍<select value={inheritedStyleId} onChange={event => setInheritedStyleId(event.target.value)}>
          <option value="">选择本地导演规则</option>{directorStyles?.map(row => <option key={row.id} value={row.id}>{row.name} · {row.reactionMs} ms</option>)}
        </select></label>
        {styleGaze ? <>
          {!shot.camera && <p role="status">先在当前镜头保存明确机位模式，再试演局部目光；不修改全局机位偏好。</p>}
          <label>目光演员<select value={gazeLayer} onChange={event => { setGazeLayer(event.target.value); setGazeOrigin(''); setGazeEyes([]); setGazeHead([]); }}>
            <option value="">选择分件演员</option>{gazeActors.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
          <label>目光目标<select value={gazeTarget} onChange={event => setGazeTarget(event.target.value)}>
            <option value="">选择道具</option>{gazeTargets.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
          <label>头部参考<select value={gazeOrigin} onChange={event => { setGazeOrigin(event.target.value); setGazeHead([]); setGazeEyes([]); }}>
            <option value="">选择头部</option>{gazeParts.map(row => <option key={row.partId} value={row.partId}>{row.displayName ?? row.partId}</option>)}</select></label>
          {gazeOrigin && <details><summary>目光部件与幅度</summary>
            <label>其他随头部件<select multiple value={gazeHead} onChange={event => setGazeHead(Array.from(event.target.selectedOptions, row => row.value))}>
              {gazeParts.filter(row => row.partId !== gazeOrigin && !gazeEyes.includes(row.partId)).map(row => <option key={row.partId} value={row.partId}>{row.displayName ?? row.partId}</option>)}</select></label>
            <label>独立眼睛<select multiple value={gazeEyes} onChange={event => setGazeEyes(Array.from(event.target.selectedOptions, row => row.value))}>
              {gazeParts.filter(row => row.partId !== gazeOrigin && !gazeHead.includes(row.partId)).map(row => <option key={row.partId} value={row.partId}>{row.displayName ?? row.partId}</option>)}</select></label>
            <label>头部移动像素<input type="number" min={0} max={200} value={gazeTravel} onChange={event => setGazeTravel(event.target.value)} /></label>
            <label>眼睛移动像素<input type="number" min={0} max={200} value={gazeEyeTravel} onChange={event => setGazeEyeTravel(event.target.value)} /></label>
          </details>}
          <label>反应线索（帧）<input type="number" min={0} value={gazeCue} onChange={event => setGazeCue(event.target.value)} /></label>
          <label>目光停留帧数<input type="number" min={1} max={100} value={gazeHold} onChange={event => setGazeHold(event.target.value)} /></label>
        </> : null}{styleSound && <><label>反应所依据的对白录音<select value={reactionLine} onChange={event => setReactionLine(event.target.value)}>
          <option value="">选择原声</option>{shot.dialogues.filter(row => row.audioClipId || row.voiceSplice).map(row => <option key={row.id} value={row.id}>{row.text}</option>)}
        </select></label>
        <label>局部反应声<select value={reactionClip} onChange={event => setReactionClip(event.target.value)}>
          <option value="">选择已有独立音效</option>{shot.audioClips.filter(row => row.role === 'sfx' && !row.muted && row.volume > 0 &&
            !shot.effectCues?.some(cue => cue.audioClipIds.includes(row.id) || cue.driver.kind === 'audio' && cue.driver.id === row.id))
            .map(row => <option key={row.id} value={row.id}>{row.name} · {row.startMs} ms</option>)}
        </select></label>
        </>}
        <label>局部戏段起点 (ms)<input type="number" min={0} value={reactionStart} onChange={event => setReactionStart(event.target.value)} /></label>
        <label>局部戏段终点 (ms)<input type="number" min={0} max={shot.durationMs} value={reactionEnd} onChange={event => setReactionEnd(event.target.value)} /></label>
        {session && (!styleSound || reactionLine && reactionClip) && (!styleGaze || gazeLayer && gazeTarget) && <details>
          <summary>{styleGaze ? '切换已采纳风格' : '切换已采纳的反应声风格（保留后手修）'}</summary>
          <Button disabled={blocked || loadReviews || oldStyleCursor === null} onClick={() => setLoadReviews(true)}>
            {oldStyles.length ? '读更多正式回执' : '读取已采纳风格'}
          </Button>
          {oldStyleError && <p role="alert">{oldStyleError}</p>}
          <label>旧风格<select aria-label={styleScene ? '旧声画风格' : styleGaze ? '旧目光风格' : '旧反应声风格'} value={previousStyle?.reviewId ?? ''} onChange={event => setReplaceReviewId(event.target.value)}>
            <option value="">新试演，不切换旧风格</option>
            {previousStyleOptions.map(row => <option key={row.reviewId} value={row.reviewId}>{row.title} · {row.styleChoice.label}</option>)}
          </select></label>
          {previousStyle && !styleGaze && <p>仅切换旧反应声拥有的时点；冲突时不改后手修或原录音。</p>}
        </details>}
        <label>破例反应延迟 (ms)<input type="number" min={0} max={3000} value={exceptionDelay} onChange={event => setExceptionDelay(event.target.value)} /></label>
        {comparisonScope && <DirectorStyleReference scope={comparisonScope} choose={value => { setReference(value); setReferenceNote(''); }} />}
        {reference ? <>
          <p>选定原戏：{reference.label}</p><label>本次取舍<select value={relationship} onChange={event => setRelationship(event.target.value === 'avoid-repeat' ? 'avoid-repeat' : 'callback')}>
            <option value="callback">有意回扣</option><option value="avoid-repeat">避免重复</option></select></label>
          <label>本次与旧戏的区别<input maxLength={140} value={referenceNote} onChange={event => setReferenceNote(event.target.value)} /></label>
          <Button variant="secondary" onClick={() => { setReference(undefined); setReferenceNote(''); }}>清除原戏对照</Button>
        </> : <p>未选已认可原戏；只试本地明确规则，不认作近期相似戏核对。</p>}
        {styleScene && comparisonScope && <details><summary>另选目光对照（可选）</summary>
          <DirectorStyleReference scope={comparisonScope} choose={value => { setGazeReference(value); setGazeReferenceNote(''); }} />
          {gazeReference ? <>
            <p>目光来源：{gazeReference.label}</p>
            <label>目光取舍<select value={gazeRelationship} onChange={event => setGazeRelationship(event.target.value === 'avoid-repeat' ? 'avoid-repeat' : 'callback')}>
              <option value="callback">有意回扣</option><option value="avoid-repeat">避免重复</option></select></label>
            <label>目光与原戏区别<input value={gazeReferenceNote} maxLength={140} onChange={event => setGazeReferenceNote(event.target.value)} /></label>
            <Button variant="secondary" onClick={() => { setGazeReference(undefined); setGazeReferenceNote(''); }}>清除目光单独来源</Button>
          </> : <p>未另选时沿用上面同一对照（或均仅本地规则）。</p>}
        </details>}
        {styleScene ? <p>同段试演原版、完整继承、只改变一个节拍、只保留目光或只保留声音。选择已盲看的实际版本，不会改原机位、演员定义或长期规则。</p>
          : styleGaze ? <p>只借所选规则的反应延迟，以选定线索帧安排局部目光，保持原机位、声音和其他表演不动。</p>
          : <p>只借所选规则的反应延迟，从原声实际退出点移动一个已有音效，保持宽窄机位、原声和其他表演不动。</p>}
        <Button disabled={blocked || !scopeReady || !(styleScene ? gazeReady && soundReady && (!gazeReference || !!gazeReferenceNote.trim()) : styleGaze ? gazeReady : soundReady)} onClick={() => dispatch(async run => {
          if (!inheritedStyle) return;
          const comparison = reference && { selection: reference.selection, token: reference.token, relationship, note: referenceNote.trim() };
          const gazeComparison = styleScene && gazeReference ? { selection: gazeReference.selection, token: gazeReference.token, relationship: gazeRelationship, note: gazeReferenceNote.trim() } : comparison;
          const common = { shotId: shot.id, segment: { startMs: Number(reactionStart), endMs: Number(reactionEnd) },
            inheritedStyleId: inheritedStyle.id, inheritedReactionMs: inheritedStyle.reactionMs, exceptionDelayMs: Number(exceptionDelay) };
          const gaze = { ...common, layerId: gazeLayer, targetLayerId: gazeTarget, originPartId: gazeOrigin, headPartIds: [gazeOrigin, ...gazeHead], eyePartIds: gazeEyes,
            cueFrame: Number(gazeCue), holdFrames: Number(gazeHold), headTravel: Number(gazeTravel), eyeTravel: Number(gazeEyeTravel),
            ...(gazeComparison && { comparison: gazeComparison }) };
          const sound = { ...common, dialogueId: reactionLine, clipId: reactionClip, ...(comparison && { comparison }) };
          const replace = { ...(previousStyle && { replaceReviewId: previousStyle.reviewId }), ...(privateOccurrence && { privateOccurrence }) };
          const data = await run(styleScene ? { kind: 'style-scene-start', expectedRevision: revision, shotId: shot.id, sound, gaze, ...replace }
            : styleGaze ? { kind: 'style-gaze-start', expectedRevision: revision, ...gaze, ...replace }
            : { kind: 'style-sound-start', expectedRevision: revision, ...sound, ...replace });
          setGroup(String(data.setId)); setChoices(data.candidates as Candidate[]); setMissing(0); setOpened(''); setRest();
          if (previousStyle?.styleChoice.occurrence) setReviewOccurrenceId(previousStyle.styleChoice.occurrence.occurrenceId);
          setReferenceChecked(data.comparisonStatus === 'approved-scene-checked');
          setKeptChannel(data.keptStyleChannel === 'sound' || data.keptStyleChannel === 'gaze' ? data.keptStyleChannel : undefined);
        })}>{styleScene ? '生成同段声画盲比' : styleGaze ? '生成局部目光盲比' : '生成局部反应声盲比'}</Button>
      </> : <>
      <label>固定录音<select value={dialogue} onChange={e => setDialogue(e.target.value)}>
        <option value="">选择已录制对白</option>{shot.dialogues.filter(row => row.audioClipId).map(row => <option key={row.id} value={row.id}>{row.text}</option>)}
      </select></label>
      <label>可编辑动作<select value={selectedEvent} onChange={e => { setEvent(e.target.value); setRows({}); }}>
        <option value="">选择唯一允许挪动的动作</option>{shot.timelineEvents.filter(row => row.type === 'character-action').map(row =>
          <option key={row.id} value={row.id}>{shot.layers.find(item => item.id === row.layerId)?.name} · {row.name ?? '动作'} · {row.startMs} ms</option>)}
      </select></label>
      <label>可借段起点 (ms)<input type="number" min={0} value={start} onChange={e => setStart(e.target.value)} /></label>
      <label>可借段终点 (ms)<input type="number" min={0} max={shot.durationMs} value={end} onChange={e => setEnd(e.target.value)} /></label>
      {(mode === 'intent' ? readings : ['suspicion'] as const).map(reading => {
        const row = rowFor(reading);
        return <fieldset key={reading}><legend>{mode === 'wait' ? '等待中的意图' : DirectorIntentLabels[reading]}</legend>
          <label>真正目的<input maxLength={140} value={row.purpose} onChange={e => update(reading, { purpose: e.target.value })} /></label>
          <label>表面掩饰<input maxLength={140} value={row.concealment} onChange={e => update(reading, { concealment: e.target.value })} /></label>
          <label>露馅节拍 (ms)<input type="number" min={0} max={shot.durationMs - 1} value={row.reveal} onChange={e => update(reading, { reveal: Number(e.target.value) })} /></label>
          {mode === 'intent' && <>
            <label>使用角色动作<select value={row.actionId} onChange={e => update(reading, { actionId: e.target.value })}>
              <option value="">沿用原动作</option>{actor?.actions?.filter(item => !('instanceScope' in item && item.instanceScope)).map(item =>
                <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            <label>迟到反应 (ms)<input type="number" min={0} max={3000} value={row.delay} onChange={e => update(reading, { delay: Number(e.target.value) })} /></label>
            <label>露馅重音<input type="number" min={0} max={1} step={0.1} value={row.intensity} onChange={e => update(reading, { intensity: Number(e.target.value) })} /></label>
            <label>后续混合情绪<select value={row.second ?? ''} onChange={e => update(reading, { second: e.target.value as Reading || undefined, secondExpressionId: undefined })}>
              <option value="">无</option>{readings.filter(id => id !== reading).map(id => <option key={id} value={id}>{DirectorIntentLabels[id]}</option>)}</select></label>
            {row.second && <label>后续使用本演员表情<select value={row.secondExpressionId ?? ''}
              onChange={e => update(reading, { secondExpressionId: e.target.value })}>
              <option value="">只记录为导演提示</option>{actor?.expressions?.map(item =>
                <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
            <label>微动作<select value={row.microKind} onChange={e => update(reading, { microKind: e.target.value as InputRow['microKind'] })}>
              <option value="keep">不改</option><option value="still">静住</option><option value="slower">降频</option><option value="prop">换独立道具</option>
            </select></label>
            {(row.microKind === 'still' || row.microKind === 'slower') && <label>单独微动作<select value={row.microEvent} onChange={e => update(reading, { microEvent: e.target.value })}>
              <option value="">请选择</option>{shot.timelineEvents.filter((item): item is CharacterActionEvent => item.type === 'character-action' && item.layerId === layer?.id && item.id !== event?.id)
                .map(item => <option key={item.id} value={item.id}>{item.name ?? '动作'} · {item.startMs} ms</option>)}</select></label>}
            {row.microKind === 'prop' && <>
              <label>独立道具<select value={row.propLayerId} onChange={e => update(reading, { propLayerId: e.target.value })}><option value="">选择道具图层</option>
                {props.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
              <label>替代原件<select value={row.propAssetId} onChange={e => update(reading, { propAssetId: e.target.value })}><option value="">选择已有道具图片</option>
                {assets.filter(item => item.kind === 'image' && item.usage === 'prop').map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            </>}
          </>}
        </fieldset>;
      })}
      <Button disabled={blocked || !isReady} onClick={() => dispatch(async run => {
        const plan: IntentInput['plan'] = mode === 'wait' ? { kind: 'wait', beat: beat('suspicion', rowFor('suspicion')) } :
          { kind: 'intent', variants: readings.map(intent => {
            const row = rowFor(intent);
            const micro: Variant['micro'] = row.microKind === 'keep' ? undefined : row.microKind === 'prop' ?
              { kind: 'prop', layerId: row.propLayerId, assetId: row.propAssetId } : row.microKind === 'still' ?
                { kind: 'still', eventId: row.microEvent } : { kind: 'slower', eventId: row.microEvent, playbackRate: 0.5 };
            return { intent, beat: beat(intent, row), actionId: row.actionId || undefined, delayMs: row.delay, micro };
          }) };
        const data = await run({ kind: 'intent-start', expectedRevision: revision, shotId: shot.id, dialogueId: dialogue, eventId: selectedEvent,
          plan, borrow: start && end ? [{ startMs: Number(start), endMs: Number(end) }] : undefined });
        setGroup(String(data.setId)); setChoices(data.candidates as Candidate[]); setMissing(Number(data.countUnavailable));
        setOpened(''); setRest();
      })}>生成匿名候选</Button>
      </>}
    </> : <>
      <p>{revealed ? '导演原速复看后手动采纳；系统不打分。' : styleBlind ?
        '只隐藏版本名，保留原声和字幕。看完再写观察。' : '隐藏版本名、提示、字幕与声音。看完再写观察。'}</p>
      {styleScene && keptChannel && <p role="status">{keptChannel === 'sound' ? '声音已手修，仅比较目光' : '目光已手修，仅比较声音'}</p>}
      {revealed && styleScene && gazeReference && <p>{referenceChecked ? '已核对目光来源 ' + gazeReference.label + ' · ' + gazeReferenceNote : '目光来源未核对'}</p>}
      {revealed && (styleSound || styleGaze) && <p>{referenceChecked && reference ? (styleScene && gazeReference ? '已核对声音来源 ' : '已核对原戏 ') + reference.label + ' · ' +
        (relationship === 'callback' ? '有意回扣' : '避免重复') + ' · ' + referenceNote : styleScene && gazeReference ?
          '声音仅使用本地反应节拍，未选声音旧戏。' : '本次只有本地反应节拍，未核对旧戏。'}</p>}
      {missing > 0 && <p>{revealed ? `无法在允许段安排 ${unavailable.map(delay => delay / 1000 + ' 秒').join('、')}，已保留可排的短版。` :
        `有 ${missing} 个等待时长排不进允许区间；不挪动其他人的表演。`}</p>}
      {revealed && styleBlind && !privateOccurrence && occurrenceOptions.length > 0 && <label>风格采纳范围<select aria-label="风格采纳出镜" value={reviewOccurrenceId}
        disabled={blocked || !!receipt || !!(styleCamera && previousStyle)} onChange={event => setReviewOccurrenceId(event.target.value)}>
        <option value="">采纳源镜头（适用所有引用）</option>
        {occurrenceOptions.map(row => <option key={row.id} value={row.id}>{row.label} · {row.canAdopt ? '可指定采纳' : '仅定位，重复出镜'}</option>)}
      </select></label>}
      {reviewOccurrence && <p>确切出镜：{reviewOccurrence.label} · 源戏段 {styleScope.startMs}–{styleScope.endMs} ms
        {styleSound && soundTarget && <> · 反应声「{soundTarget.name}」{soundTarget.startMs}–{soundTarget.endMs} ms
          {soundAnchor && <> · 锚定对白「{soundAnchor.text}」{soundAnchor.voiceSplice && <> · {soundAnchor.voiceSplice.clips.length} 段原声</>}</>}</>}
        {!reviewOccurrence.canAdopt && '。仅改这次出场，请在试演前指定范围。'}</p>}
      {choices.map(row => {
        const answer = notes[row.id] ?? { saw: '', unclear: '' };
        return <fieldset key={row.id}><legend>{revealed && row.blindLabel ? row.blindLabel + ' · ' + row.label : row.label}</legend>
          <Button disabled={blocked} onClick={() => dispatch(async run => {
            await run({ kind: 'preview', setId, candidateId: row.id, shotId: shot.id }); setOpened(row.id);
          })}>{revealed ? '原速试听并复看' : styleBlind ? '原速盲看' : '原速静音盲看'}</Button>
          {!revealed && opened === row.id && <>
            <label>{styleBlind ? '观众先注意到了什么？' : '看出谁在装、何时露馅？'}<input maxLength={240} value={answer.saw}
              onChange={e => setNotes(old => ({ ...old, [row.id]: { ...answer, saw: e.target.value } }))} /></label>
            <label>哪里不清楚？<input maxLength={240} value={answer.unclear}
              onChange={e => setNotes(old => ({ ...old, [row.id]: { ...answer, unclear: e.target.value } }))} /></label>
            <Button disabled={blocked || !answer.saw.trim() || !answer.unclear.trim()} onClick={() => dispatch(async run => {
              await run({ kind: 'intent-note', setId, candidateId: row.id, expectedRevision: revision, ...answer });
              setSaved(old => old.includes(row.id) ? old : [...old, row.id]);
            })}>记下盲看感受</Button>
          </>}
          {!revealed && saved.includes(row.id) && <p>观察已记录。</p>}
          {revealed && <>
            <p>{row.observation?.saw}；不清楚：{row.observation?.unclear}</p>
            <Button disabled={blocked || !reason.trim() || !row.changed || !!receipt || !!reviewOccurrenceId && !reviewOccurrence?.canAdopt && !(styleCamera && previousStyle?.styleChoice.occurrence?.occurrenceId === reviewOccurrenceId)} onClick={() => dispatch(async run => {
              const result = await run({ kind: 'confirm', setId, candidateId: row.id, expectedRevision: revision, directorNote: reason,
                ...(chooseScope && startOccurrenceId === 'source' && { styleSourceWide: true as const }), ...(styleCamera && previousStyle?.styleChoice.occurrence
                  ? { reviewOccurrence: { shotId: shot.id, sequenceId: previousStyle.styleChoice.occurrence.sequenceId, occurrenceId: previousStyle.styleChoice.occurrence.occurrenceId } }
                  : reviewOccurrence?.canAdopt && { reviewOccurrence: reviewOccurrence.requested }) });
              setReceipt(result.status === 'retention-incomplete' ? '保存候选证据不完整，未采纳。' : result.changed ? '已采纳到可编辑镜头。' : '本次没有写入正式镜头。');
            })}>采纳此版</Button>
          </>}
        </fieldset>;
      })}
      {revealed && <label>导演采纳理由<input maxLength={160} value={reason} onChange={e => setReason(e.target.value)} /></label>}
      {!revealed && <Button disabled={blocked || saved.length !== choices.length} onClick={() => dispatch(async run => {
        const data = await run({ kind: 'intent-reveal', setId, expectedRevision: revision });
        setChoices(data.candidates as Candidate[]); setUnavailable(data.unavailableWaitsMs as number[]); setRevealed(true);
      })}>{styleSound ? '揭示反应声方案' : styleCamera ? '揭示机位方案' : '揭示导演意图'}</Button>}
      {receipt && <p role="status">{receipt}</p>}
      <Button disabled={blocked} onClick={() => dispatch(async run => {
        await run({ kind: 'release', setId }); setChoices(undefined); setRest();
      })}>结束这组试演</Button>
    </>}
  </details>;
  function setRest() {
    setReviewOccurrenceId(''); setSaved([]); setNotes({}); setRevealed(false); setUnavailable([]); setReason(''); setReceipt('');
  }
}
