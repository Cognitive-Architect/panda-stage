import { isNarratorDialogue } from '../../../domain/models/dialogue';
import { useContext, useState } from 'react';
import type { EditorialReveal, EditorialRevealOrderSelection, RevealPoint } from '../../../domain/models/editorialReveal';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { applyEditorialRevealOrder, planEditorialRevealOrder, inspectEditorialKnowledgeAt, inspectEditorialReveal, moveEditorialReveal, moveEditorialRevealSound, moveEditorialRevealVisual, saveEditorialReveal, type RevealLocation } from '../../../domain/services/EditorialRevealService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { GenesisScriptContext } from './GenesisScriptContext';

import { STORY_STATES as KNOWLEDGE, DISCLOSURES, STORY_FUNCTIONS } from './museStoryLabels';
type CharacterState = keyof typeof KNOWLEDGE;
const orderLabel: Record<string, string> = { 'audience-earlier': '观众先知', simultaneous: '同时', 'audience-later': '观众后知' };

function RevealOrderControls({ snapshot, sequenceId }: { snapshot: EditorProjectSnapshot; sequenceId: string }) {
  const { project } = snapshot;
  const preview = useContext(GenesisScriptContext);
  const alternatives = (project.editorialSequences ?? []).filter(row => row.id !== sequenceId && (row.reveals?.length ?? 0) >= 2);
  const target = project.editorialSequences?.find(row => row.id === sequenceId);
  const [sourceId, setSourceId] = useState('');
  const [mapping, setMapping] = useState<EditorialRevealOrderSelection['mappings']>([
    { sourceClueId: '', targetClueId: '' }, { sourceClueId: '', targetClueId: '' },
  ]);
  const [planned, setPlanned] = useState<{ result: ReturnType<typeof planEditorialRevealOrder>; snapshot: EditorProjectSnapshot }>();
  const [message, setMessage] = useState('');
  const source = alternatives.find(row => row.id === sourceId);
  const fresh = planned?.snapshot === snapshot ? planned.result : undefined;
  const selection = { sourceSequenceId: sourceId, mappings: mapping };
  const valid = !!source && mapping.every(row => row.sourceClueId && row.targetClueId) &&
    mapping[0].sourceClueId !== mapping[1].sourceClueId && mapping[0].targetClueId !== mapping[1].targetClueId;
  if (!alternatives.length || (target?.reveals?.length ?? 0) < 2) return null;
  const update = (index: number, key: 'sourceClueId' | 'targetClueId', value: string) => {
    setMapping(old => index === 0 ? [{ ...old[0], [key]: value }, old[1]] : [old[0], { ...old[1], [key]: value }]);
    setPlanned(undefined); setMessage('');
  };
  const run = (apply: boolean) => {
    try {
      if (editorProjectStore.getSnapshot() !== snapshot) throw Error('工程已变化，请重新核对。');
      if (apply) {
        if (!fresh?.changed) throw Error('请先核对当前换序。');
        const next = applyEditorialRevealOrder(project, sequenceId, selection, fresh.planDigest);
        editorProjectStore.updateProject(next.project, '只借两处独立音效揭晓顺序');
        setPlanned(undefined); setMessage('已采用顺序；可用撤销退回。');
      } else {
        setPlanned({ result: planEditorialRevealOrder(project, sequenceId, selection), snapshot });
        setMessage('');
      }
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : String(cause)); }
  };
  return <details><summary>只借两处独立音效揭晓顺序</summary>
    <label>当前工程来源序列<select value={sourceId} onChange={event => {
      setSourceId(event.target.value); setMapping([{ sourceClueId:'', targetClueId:'' }, { sourceClueId:'', targetClueId:'' }]);
      setPlanned(undefined); setMessage('');
    }}><option value="">明确选来源</option>{alternatives.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
    {source && mapping.map((row, index) => <div key={index}>
      <label>来源线索 {index + 1}<select value={row.sourceClueId} onChange={event => update(index,'sourceClueId',event.target.value)}>
        <option value="">选择来源</option>{source.reveals?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>新戏线索 {index + 1}<select value={row.targetClueId} onChange={event => update(index,'targetClueId',event.target.value)}>
        <option value="">选择对应目标</option>{target?.reveals?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
    </div>)}
    <button type="button" disabled={!valid} onClick={() => run(false)}>核对换序</button>
    {fresh && <><p>仅核对已标独立音效调度；不借旧音频、时距、画面或默认风格。</p>
      {fresh.rows.map(row => <p key={row.targetClueId}>{row.sourceName} {row.sourceTimeMs}ms → {row.targetName} {row.beforeMs} → {row.afterMs}ms</p>)}
      <button type="button" disabled={!preview} onClick={() => {
        const at = inspectEditorialReveal(fresh.project, sequenceId, fresh.rows[0]!.targetClueId).target;
        if (!at || !preview?.preview(editorialView(fresh.project, sequenceId), at.shotId, 'project',
          { width: project.width, height: project.height, fit: 'contain', startTimeMs: Math.max(0, at.atMs - 600) })) setMessage('无法试播，先关闭现有试播。');
      }}>试听换序</button>
      <button type="button" disabled={!fresh.changed} onClick={() => run(true)}>采用换序</button>
      <button type="button" onClick={() => setPlanned(undefined)}>取消换序</button>
    </>}
    {message && <p role="status">{message}</p>}
  </details>;
}

export function EditorialRevealPanel({ snapshot, sequenceId }: { snapshot: EditorProjectSnapshot; sequenceId: string }) {
  const { project } = snapshot;
  const view = editorialView(project, sequenceId), clock = editorialClock(view);
  const sequence = project.editorialSequences?.find(row => row.id === sequenceId);
  const preview = useContext(GenesisScriptContext);
  const [sourceClue, setSourceClue] = useState('');
  const [selected, setSelected] = useState('');
  const [name, setName] = useState('');
  const [targetText, setTarget] = useState('');
  const [occurrenceId, setOccurrence] = useState('');
  const [sourceTime, setSourceTime] = useState('');
  const [source, setSource] = useState('frame');
  const [actor, setActor] = useState('');
  const [state, setState] = useState<CharacterState>('saw');
  const [note, setNote] = useState('');
  const [intentional, setIntentional] = useState(false);
  const [inference, setInference] = useState(false);
  const [disclosure, setDisclosure] = useState<keyof typeof DISCLOSURES>();
  const [storyFunction, setStoryFunction] = useState<keyof typeof STORY_FUNCTIONS>();
  const [message, setMessage] = useState('');
  const [knowledgeMode, setKnowledgeMode] = useState(false);
  const [trialActor, setTrialActor] = useState('');
  const [trialOccurrence, setTrialOccurrence] = useState('');
  const [asOf, setAsOf] = useState('');
  const [knowledgeReview, setKnowledgeReview] = useState<{ snapshot: EditorProjectSnapshot; key: string;
    result: ReturnType<typeof inspectEditorialKnowledgeAt> }>();
  const span = clock.spans.find(row => row.occurrence?.id === occurrenceId && !row.occurrence.exchange?.gap);
  const clue = sequence?.reveals?.find(row => row.id === selected);
  const report = !knowledgeMode && clue ? inspectEditorialReveal(project, sequenceId, clue.id) : undefined;
  const inputInteger = (value: string) => value.trim() ? Number(value) : NaN;
  const point = (): RevealPoint => {
    const [kind, id] = source.split(':');
    if (kind === 'sequence-subtitle' && id) return { kind: 'sequence-subtitle', cueId: id };
    if (kind === 'mix' && id) return { kind: 'mix-audio', clipId: id };
    if (!span?.occurrence) throw new Error('请选择具体的镜头引用。');
    const pin = { occurrenceId: span.occurrence.id, shotId: span.occurrence.shotId };
    if (id && (kind === 'dialogue' || kind === 'narration')) return { ...pin, kind: 'dialogue', dialogueId: id, channel: kind };
    if (id && kind === 'subtitle') return { ...pin, kind: 'subtitle', dialogueId: id };
    if (id && kind === 'marker') return { ...pin, kind: 'driver', driver: { kind: 'marker', id } };
    if (id && kind === 'visual') return { ...pin, kind: 'driver', driver: { kind: 'event', id, edge: 'start' } };
    if (id && kind === 'audio') return { ...pin, kind: 'audio', clipId: id };
    return { ...pin, kind: 'frame', sourceTimeMs: inputInteger(sourceTime) };
  };
  const sourceLink = () => { const separator = sourceClue.indexOf(':'); return separator < 0 ? undefined :
    { sourceId: sourceClue.slice(0, separator), clueKey: sourceClue.slice(separator + 1) }; };
  const edit = (update: () => typeof project, result: string) => {
    try {
      if (editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变，请重试。');
      const next = update();
      if (next !== project) editorProjectStore.updateProject(next, '编辑观众揭晓与人物知情');
      setMessage(result);
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : String(cause)); }
  };
  const save = (update: () => EditorialReveal, result: string) => edit(() => saveEditorialReveal(project, sequenceId, update()), result);
  const play = (position: RevealLocation | undefined, leadIn: number) => {
    if (!position || !preview?.preview(view, position.shotId, 'project', { width: project.width, height: project.height,
      fit: 'contain', startTimeMs: Math.max(0, position.atMs - leadIn) })) setMessage('无法打开该位置，请关闭现有试播后重试。');
  };
  const locate = (resolution: { status: 'located'; location: RevealLocation } | { status: 'unresolved'; reason: string }) =>
    resolution.status === 'located' ? <button type="button" disabled={!preview} onClick={() => play(resolution.location, 0)}>
      跳到作品 {resolution.location.atMs}ms
    </button> : <span>无法核对：{resolution.reason}</span>;
  const knowledgeKey = JSON.stringify([sequenceId, clue?.id, trialActor, trialOccurrence, asOf]);
  const knowledge = knowledgeReview?.snapshot === snapshot && knowledgeReview.key === knowledgeKey ? knowledgeReview.result : undefined;
  if (knowledgeMode) return <details open>
    <summary>试演时点：只看人物已登记知情</summary>
    <button type="button" onClick={() => { setKnowledgeMode(false); setKnowledgeReview(undefined); }}>返回导演完整线索</button>
    <p>当前指定线索：{clue ? '已选择' : '请返回选择'}。这里只提供同一作品、精确镜头引用内、截至试演时点的明确人物记录。不见其他角色、未到时点、叙述者或全文线索。跨切、倒叙及未知情节不自动继承。</p>
    <label>试演人物<select aria-label="试演人物" value={trialActor} onChange={event => setTrialActor(event.target.value)}>
      <option value="">选择人物</option>{project.characters.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></label>
    <label>试演镜头引用<select aria-label="试演镜头引用" value={trialOccurrence} onChange={event => setTrialOccurrence(event.target.value)}>
      <option value="">选择引用</option>{clock.spans.map((row, i) => row.occurrence && !row.occurrence.exchange?.gap &&
        <option key={row.occurrence.id} value={row.occurrence.id}>第 {i + 1} 段 · {row.startMs}ms</option>)}
    </select></label>
    <label>试演时点（作品毫秒）<input aria-label="试演时点" type="number" min={0} max={clock.durationMs - 1} value={asOf}
      onChange={event => setAsOf(event.target.value)} /></label>
    <button type="button" disabled={!clue || !trialActor || !trialOccurrence || !Number.isSafeInteger(inputInteger(asOf)) ||
      inputInteger(asOf) < 0 || inputInteger(asOf) >= clock.durationMs}
      onClick={() => {
        if (!clue || editorProjectStore.getSnapshot() !== snapshot) { setKnowledgeReview(undefined); return; }
        setKnowledgeReview({ snapshot, key: knowledgeKey, result: inspectEditorialKnowledgeAt(project, sequenceId,
          { clueId: clue.id, characterId: trialActor, occurrenceId: trialOccurrence, atMs: inputInteger(asOf) }) });
      }}>核对该时点知情</button>
    {knowledge && <section aria-label="时点知情结果" role="status">
      {knowledge.status === 'recorded' ? <><p>已登记：{KNOWLEDGE[knowledge.state]}（非实际看片证明）</p>
        <p>同一引用内依据：作品 {knowledge.evidence.location.atMs}ms / 源 {knowledge.evidence.location.sourceTimeMs}ms</p>
        <button type="button" disabled={!preview} onClick={() => {
          const point = knowledge.evidence.location;
          if (editorProjectStore.getSnapshot() !== snapshot || !preview?.preview(view, point.shotId, 'project',
            { width: project.width, height: project.height, fit: 'contain', startTimeMs: point.atMs, startPaused: true })) {
            setKnowledgeReview(undefined);
          }
        }}>导演停在已登记依据</button></>
        : <p>未知 · 此时点没有唯一可核实的人物知情依据。</p>}
      <p>保持已保存的站位、视线与反应，不自动修改演法；需要调整时请用既有单镜头编辑。</p>
    </section>}
  </details>;
  return <details>
    <summary>线索：人物知情与观众揭晓</summary>
    <button type="button" disabled={!clue} onClick={() => {
      setKnowledgeReview(undefined); setTrialActor(actor); setTrialOccurrence(occurrenceId); setAsOf(''); setKnowledgeMode(true);
    }}>进入试演时点知情</button>
    <RevealOrderControls snapshot={snapshot} sequenceId={sequenceId} />
    <p>只检查人工标记的证据，不判断观众实际看见或听懂了什么。移动计划不会改动画面。独立显示可另行试演；显示开关不证明观众能看见，请看片核对。</p>
    <label>线索<select value={clue?.id ?? ''} onChange={event => {
      const match = sequence?.reveals?.find(row => row.id === event.target.value);
      setSourceClue(match?.sourceClue ? `${match.sourceClue.sourceId}:${match.sourceClue.clueKey}` : '');
      setSelected(event.target.value); setName(match?.name ?? ''); setTarget(match ? String(match.audienceTargetMs) : ''); setMessage('');
    }}><option value="">新线索</option>{sequence?.reveals?.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
    <label>原著线索<select value={sourceClue} onChange={event => setSourceClue(event.target.value)}>
      <option value="">未关联原著</option>{project.genesisScriptSources?.flatMap(row => row.adaptation?.clues.map(item =>
        <option key={`${row.id}:${item.key}`} value={`${row.id}:${item.key}`}>{row.adaptation!.title} · {item.text}</option>) ?? [])}</select></label>
    <label>线索名称<input value={name} onChange={event => setName(event.target.value)} maxLength={160} /></label>
    <label>观众计划揭晓（作品毫秒）<input type="number" min={0} max={clock.durationMs - 1} value={targetText}
      onChange={event => setTarget(event.target.value)} /></label>
    <label>标记的镜头引用<select value={occurrenceId} onChange={event => { setOccurrence(event.target.value); setSource('frame'); }}>
      <option value="">选择引用</option>
      {clock.spans.map((row, i) => row.occurrence && !row.occurrence.exchange?.gap &&
        <option key={row.occurrence.id} value={row.occurrence.id}>{i + 1}. {row.shot.name} · {row.startMs}ms</option>)}
    </select></label>
    <label>依据<select value={source} onChange={event => setSource(event.target.value)}>
      <option value="frame">人工标明源时刻</option>
      {span?.shot.timelineMarkers?.map(row => <option key={row.id} value={`marker:${row.id}`}>时间轴标记：{row.name}</option>)}
      {span?.shot.timelineEvents.filter(row => row.type === 'visibility' && row.visible).map(row =>
        <option key={row.id} value={`visual:${row.id}`}>独立显示：{span.shot.layers.find(item => item.id === row.layerId)?.name} · {row.startMs}ms</option>)}
      {span?.shot.dialogues.flatMap(line => [<option key={`voice:${line.id}`} value={`${isNarratorDialogue(line) ? 'narration' : 'dialogue'}:${line.id}`}>{isNarratorDialogue(line) ? '旁白' : '对白'}：{line.text}</option>,
        ...(!line.subtitleHidden && sequence?.subtitleCues === undefined ? [<option key={`subtitle:${line.id}`} value={`subtitle:${line.id}`}>字幕：{line.text}</option>] : [])])}
      {sequence?.subtitleCues?.map(row => <option key={`subtitle:${row.id}`} value={`sequence-subtitle:${row.id}`}>作品字幕：{row.text}</option>)}
      {span?.shot.audioClips.map(row => <option key={row.id} value={`audio:${row.id}`}>镜头录音：{row.name}</option>)}
      {sequence?.audioMix?.clips?.map(row => <option key={row.id} value={`mix:${row.id}`}>作品混音：{row.name}</option>)}
    </select></label>
    {source === 'frame' && <label>源镜头时刻（毫秒）<input type="number" min={0} value={sourceTime}
      onChange={event => setSourceTime(event.target.value)} /></label>}
    {!clue ? <button type="button" disabled={!name.trim()} onClick={() => {
      const id = crypto.randomUUID();
      edit(() => {
        const next = saveEditorialReveal(project, sequenceId, { id, name: name.trim(), audienceTargetMs: inputInteger(targetText),
          sourceClue: sourceLink(), happens: point(), knowledge: [], evidence: [], reactions: [] });
        setSelected(id);
        return next;
      }, '线索及事件发生点已保存。');
    }}>建立线索并记录事件发生</button> : <>
      <button type="button" disabled={JSON.stringify(sourceLink()) === JSON.stringify(clue.sourceClue)}
        onClick={() => save(() => ({ ...clue, sourceClue: sourceLink() }), '原著线索关联已更新。')}>更新原著关联</button>
      <button type="button" disabled={!name.trim() || name.trim() === clue.name}
        onClick={() => save(() => ({ ...clue, name: name.trim() }), '名称已更新。')}>更新名称</button>
      <button type="button" onClick={() => save(() => ({ ...clue, happens: point() }), '事件发生点已更新。')}>更新事件发生点</button>
      <button type="button" disabled={inputInteger(targetText) === clue.audienceTargetMs} onClick={() => {
        try {
          const result = moveEditorialReveal(project, sequenceId, clue.id, inputInteger(targetText));
          edit(() => result.project, `揭晓计划已更新，需复看 ${result.affected.length} 个已登记依赖；人物知情与源演法未改。`);
        } catch (cause) { setMessage(cause instanceof Error ? cause.message : String(cause)); }
      }}>移动观众揭晓计划</button>
      {source.startsWith('mix:') && <button type="button" onClick={() => {
        try {
          const result = moveEditorialRevealSound(project, sequenceId, clue.id, source.slice(4), inputInteger(targetText));
          edit(() => result.project, `独立音效与揭晓计划已更新，需复看 ${result.affected.length} 个已登记依赖。`);
        } catch (cause) { setMessage(cause instanceof Error ? cause.message : String(cause)); }
      }}>移动所选独立揭晓音效和计划</button>}
      <label>人物<select value={actor} onChange={event => setActor(event.target.value)}>
        <option value="">叙述者／无指定人物</option>
        {project.characters.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      {actor && <><label>知情状态<select value={state} onChange={event => setState(event.target.value as CharacterState)}>
        {Object.entries(KNOWLEDGE).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label><label><input type="checkbox" checked={inference} onChange={event => setInference(event.target.checked)} />推测，待导演判断</label></>}
      <label>依据／反应说明<input maxLength={240} value={note} onChange={event => setNote(event.target.value)} /></label>
      <button type="button" onClick={() => save(() => ({ ...clue, knowledge: [...clue.knowledge,
        actor ? { kind: 'character', characterId: actor, state, at: point(), note: note.trim() || undefined,
          inference: inference || undefined }
          : { kind: 'narrator', at: point(), note: note.trim() || undefined }] }), '知情记录已添加。')}>添加人物／叙述者记录</button>
      <label>剧情作用<select value={storyFunction ?? ''} onChange={event => setStoryFunction(event.target.value as keyof typeof STORY_FUNCTIONS || undefined)}>
        <option value="">未注明</option>{Object.entries(STORY_FUNCTIONS).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>透露程度<select value={disclosure ?? ''} onChange={event => setDisclosure(event.target.value as keyof typeof DISCLOSURES || undefined)}>
        <option value="">未核实</option>{Object.entries(DISCLOSURES).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label><input type="checkbox" checked={intentional} onChange={event => setIntentional(event.target.checked)} />刻意让观众提前知道</label>
      <button type="button" disabled={!note.trim()} onClick={() => save(() => ({ ...clue, evidence: [...clue.evidence, {
        id: crypto.randomUUID(), at: point(), note: note.trim(), storyFunction, disclosure,
        channel: ['frame','marker','visual'].includes(source.split(':')[0]!) ? 'picture' :
          source.startsWith('audio:') && span?.shot.audioClips.find(row => row.id === source.slice(6))?.role === 'sfx' ||
          source.startsWith('mix:') && sequence?.audioMix?.clips?.find(row => row.id === source.slice(4))?.bus === 'effects' ? 'sound' : undefined, disposition: intentional ? 'intentional-early' : 'review',
      }] }), '观众依据已添加。')}>添加观众依据</button>
      <button type="button" disabled={!note.trim()} onClick={() => save(() => ({ ...clue, reactions: [...clue.reactions, {
        id: crypto.randomUUID(), at: point(), note: note.trim(), characterId: actor || undefined,
        storyFunction, disclosure, disposition: intentional ? 'intentional-early' : 'review',
      }] }), '只登记这处依赖，不修改演法。')}>添加依赖反应／镜头</button>
      <details key={JSON.stringify([clue.id, clue.directorNote, clue.audienceFeedback])}>
        <summary>看片记录</summary>
        <form onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          const entry = (name: string) => String(data.get(name) ?? '').trim() || undefined;
          save(() => ({ ...clue, directorNote: entry('directorNote'), audienceFeedback: entry('audienceFeedback') }), '看片记录已更新。');
        }}>
          <label>导演判断<input name="directorNote" maxLength={240} defaultValue={clue.directorNote} /></label>
          <label>实际观众反馈<input name="audienceFeedback" maxLength={240} defaultValue={clue.audienceFeedback} /></label>
          <button type="submit">保存看片记录</button>
        </form>
      </details>
    </>}
    {report && <>
      {report.source && <><p>{report.source.title} · {report.source.version} · 原著发生 {report.source.clue.occurred} · 原著揭晓 {report.source.clue.sourceReveal} · 原改编计划 {report.source.clue.adaptationRevealMs}ms</p>
        {report.source.clue.knowledge.map((row,index) => <p key={index}>{row.actor} · 原改编 {row.atMs}ms · {row.opportunity}</p>)}
        {report.source.excerpts.map(row => <blockquote key={row.key}>{row.at.chapter} · {row.text}</blockquote>)}</>}
      {clue?.sourceClue && !report.source && <p>原著关联已缺失，不能核对。</p>}
      <p>五类已标调度：{report.channels.map(row => `${({picture:'画面',dialogue:'对白',narration:'旁白',subtitle:'字幕',sound:'音效'})[row.channel]} ${row.status === 'located' ? '有位置' : row.status === 'partial' ? '部分未知' : '未知'}`).join(' · ')}</p>
      <p>事件发生：{locate(report.happens)} <button type="button" disabled={!preview || !report.target}
        onClick={() => play(report.target, 600)}>从揭晓计划前试听</button></p>
      {report.earliest ? <p>已标最早疑似泄底：{report.earliest.note} · {report.earliest.atMs}ms
        <button type="button" disabled={!preview} onClick={() => play(report.earliest, 0)}>跳到最早泄底</button>
        <button type="button" disabled={!preview} onClick={() => play(report.earliest, 600)}>从泄底之前试听</button></p> :
        <p>未在已标依据中找到提前泄底，不代表尚未检查的素材没有泄底。</p>}
      <ul>{report.knowledge.map((row, index) => <li key={index}>
        {row.kind === 'narrator' ? '叙述者独立知情' : `${row.characterName ?? '原人物缺失'}：${KNOWLEDGE[row.state]}`}
        {row.kind === 'character' && row.inference && ' · 推测，待导演判断'}
        {row.note && ` · ${row.note}`}{row.audienceOrder && ` · ${orderLabel[row.audienceOrder]}`} {locate(row.resolution)}
        <button type="button" onClick={() => save(() => ({ ...report.clue, knowledge: report.clue.knowledge.filter((_, i) => i !== index) }),
          '知情记录已移除。')}>移除知情记录</button></li>)}</ul>
      <ul>{report.evidence.map(row => <li key={row.id}>{row.note}
        {row.storyFunction && ' · ' + STORY_FUNCTIONS[row.storyFunction]}{row.disclosure && ' · ' + DISCLOSURES[row.disclosure]}
        {row.channel === null && ' · 通道未标明'}
        {row.disposition === 'intentional-early' ? ' · 刻意提前' : row.finding === 'possible-spoiler' ? ' · 疑似泄底' : ''}
        {row.resolution.status === 'located' && row.resolution.basis === 'scheduled-subtitle' && ' · 字幕调度（请看片）'}
        {row.resolution.status === 'located' && row.resolution.basis === 'scheduled-audio' ? ' · 作品音频调度（请试听）' : ''}
        {locate(row.resolution)}
        {row.disposition === 'review' && row.at.kind === 'driver' && row.at.driver.kind === 'event' &&
          row.at.driver.edge === 'start' && <>
          <button type="button" disabled={!preview} onClick={() => {
            try {
              const trial = moveEditorialRevealVisual(project, sequenceId, clue!.id, row.id, inputInteger(targetText));
              const position = inspectEditorialReveal(trial.project, sequenceId, clue!.id).target;
              if (!position || !preview?.preview(editorialView(trial.project, sequenceId), position.shotId, 'project',
                { width: project.width, height: project.height, fit: 'contain', startTimeMs: Math.max(0, position.atMs - 600) }))
                throw new Error('无法打开候选试播，请关闭现有试播后重试。');
            } catch (cause) { setMessage(cause instanceof Error ? cause.message : String(cause)); }
          }}>试播独立显示改期</button>
          <button type="button" onClick={() => edit(() =>
            moveEditorialRevealVisual(project, sequenceId, clue!.id, row.id, inputInteger(targetText)).project,
          '已采用这次出镜的独立显示改期；原表演与录音保留，画面仍需复看。')}>采用独立显示改期</button>
        </>}
        <button type="button" onClick={() => save(() => ({ ...report.clue, evidence: report.clue.evidence.filter(item => item.id !== row.id) }),
          '观众依据已移除。')}>移除观众依据</button></li>)}</ul>
      <ul>{report.reactions.map(row => <li key={row.id}>依赖：{row.note} {locate(row.resolution)}
        {row.storyFunction && ' · ' + STORY_FUNCTIONS[row.storyFunction]}{row.disclosure && ' · ' + DISCLOSURES[row.disclosure]}
        {row.finding === 'intentional-early' ? ' · 刻意提前' : row.finding === 'possible-spoiler' ? ' · 疑似泄底' : ''}
        <button type="button" onClick={() => save(() => ({ ...report.clue, reactions: report.clue.reactions.filter(item => item.id !== row.id) }),
          '依赖已移除，未修改原演法。')}>移除依赖</button></li>)}</ul>
    </>}
    {message && <p role="status">{message}</p>}
  </details>;
}
