import { ComicInstanceControls } from './ComicInstanceControls';
import { CrowdReactionControls } from './CrowdReactionControls';
import { EnsembleRhythmControl } from './EnsembleRhythmControl';
import { EnsembleExchangeCaptureControl, EnsembleExchangeDestination } from './EnsembleExchangeControls';
import type { EnsembleExchangeRun } from '../../../domain/models/ensembleExchange';
import { EnsembleReferenceEvidence, EnsembleReferencePanel, prepareEnsembleReferenceDraft, type EnsembleReferenceDraft } from './EnsembleReferencePanel';
import { canExtractEnsembleSelection, EnsembleExtractionKinds, extractEnsembleRecipe, planEnsembleExtraction, type ExtractEnsembleInput } from '../../../domain/actions/extract-ensemble-recipe';
import { useState } from 'react';
import { actionRecipeBindingOptions, saveActionRecipe } from '../../../domain/actions/action-recipe';
import { applyEnsembleRecipe } from '../../../domain/actions/ensemble-recipe';
import { ComicOccurrenceSchema, EnsembleRecipeSchema, type EnsembleRecipe, type EnsembleRecipeRun } from '../../../domain/models/actionRecipe';
import type { Project, Shot } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { useTimelineCurrentTime } from '../timeline/timelineUiStore';
import { Button } from '../../ui';

function occurrenceChoices(shot: Shot, kind?: NonNullable<EnsembleRecipeRun['comicTrigger']>['kind']) {
  return [
    ...(!kind || kind === 'dialogue' ? shot.dialogues.flatMap(line => (['start', 'end'] as const).map(edge => ({
      value: JSON.stringify({ kind: 'dialogue', id: line.id, edge }), label: `${line.text} · ${edge === 'start' ? line.startMs : line.endMs} ms (${edge === 'start' ? '起' : '止'})`,
    }))) : []),
    ...(!kind || kind === 'event' ? shot.timelineEvents.flatMap(event => (['start', 'end'] as const).map(edge => ({
      value: JSON.stringify({ kind: 'event', id: event.id, edge }), label: `${shot.layers.find(layer => layer.id === event.layerId)?.name} · ${event.type} · ${edge === 'start' ? event.startMs : event.endMs} ms`,
    }))) : []),
    ...(!kind || kind === 'cue' ? (shot.effectCues ?? []).map(cue => ({ value: JSON.stringify({ kind: 'cue', id: cue.id }), label: `${cue.name} · ${cue.lastDriverMs} ms` })) : []),
  ];
}

function parcelTemplate(): EnsembleRecipe {
  const give = crypto.randomUUID(), receive = crypto.randomUUID();
  return EnsembleRecipeSchema.parse({
    roles: [{ id: 'giver', label: '递出者', kind: 'actor', offset: { x: -110, y: 0 } },
      { id: 'receiver', label: '接收者', kind: 'actor', offset: { x: 110, y: 0 } },
      { id: 'witness', label: '围观者', kind: 'actor' }, { id: 'parcel', label: '包裹', kind: 'prop' }],
    markers: [{ id: 'handoff', label: '交接', offsetMs: 700 }],
    steps: [{ id: crypto.randomUUID(), slot: 'giver', kind: 'preset', presetId: 'move-to', relativeTarget: { x: 0, y: 0 }, durationMs: 500 },
      { id: crypto.randomUUID(), slot: 'receiver', kind: 'preset', presetId: 'move-to', relativeTarget: { x: 0, y: 0 }, durationMs: 500 },
      { id: give, slot: 'giver', kind: 'action', preferredName: '递出', fallback: 'scale-emphasis', durationMs: 500, syncId: 'handoff' },
      { id: receive, slot: 'receiver', kind: 'action', preferredName: '接住', fallback: 'scale-emphasis', durationMs: 500, syncId: 'handoff' },
      { id: crypto.randomUUID(), slot: 'receiver', kind: 'prop', propSlot: 'parcel', syncId: 'handoff', requires: [give, receive] },
      { id: crypto.randomUUID(), slot: 'witness', kind: 'expression', preferredName: '惊讶', durationMs: 500, syncId: 'handoff' }],
  });
}

function EnsembleExtractPanel({ project, shot, onSaved }: { project: Project; shot: Shot; onSaved: (id: string) => void }) {
  const currentTimeMs = useTimelineCurrentTime();
  const [picked, setPicked] = useState<string[]>([]);
  const [reference, setReference] = useState<EnsembleReferenceDraft>();
  const capturedRoot = editorProjectStore.getEditingSnapshot()?.projectRoot;
  const [comicMode, setComicMode] = useState(false);
  const [sourceOccurrence, setSourceOccurrence] = useState('');
  const [gaze, setGaze] = useState<string[]>([]);
  const [trigger, setTrigger] = useState('');
  const [purpose, setPurpose] = useState('');
  const [roleLabels, setRoleLabels] = useState<Record<string, string>>({});
  const [knowledge, setKnowledge] = useState<Record<string, NonNullable<NonNullable<ExtractEnsembleInput['comic']>['roles'][number]['knowledge']>>>({});
  const [procedural, setProcedural] = useState<string[]>([]);
  const [events, setEvents] = useState<string[]>([]);
  const [lines, setLines] = useState<string[]>([]);
  const [cues, setCues] = useState<string[]>([]);
  const [sounds, setSounds] = useState<string[]>([]);
  const [selectParts, setSelectParts] = useState(false);
  const [kinds, setKinds] = useState<NonNullable<ExtractEnsembleInput['kinds']>>([]);
  const [continuation, setContinuation] = useState<ExtractEnsembleInput['continuation']>();
  const [name, setName] = useState('可复用多人表演');
  const [start, setStart] = useState(Math.min(shot.durationMs - 1, Math.max(0, Math.round(currentTimeMs))));
  const [end, setEnd] = useState(shot.durationMs);
  const [report, setReport] = useState<ReturnType<typeof planEnsembleExtraction>>();
  const [savedPage, setSavedPage] = useState<{ recipeId: string; report: ReturnType<typeof planEnsembleExtraction>; continuation: ExtractEnsembleInput['continuation'] }>();
  const storedRecipe = savedPage && project.actionRecipes?.find(recipe => recipe.id === savedPage.recipeId);
  const liveSavedPage = storedRecipe && savedPage && JSON.stringify(storedRecipe.ensemble) === JSON.stringify(savedPage.report.ensemble)
    ? savedPage : undefined;
  const pageSaved = !!report && liveSavedPage?.report.receipt.sourceHash === report.receipt.sourceHash &&
    liveSavedPage.report.receipt.pageStartOffset === report.receipt.pageStartOffset;
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  function clearPlan() { setReport(undefined); setSavedPage(undefined); setContinuation(undefined); setStatus(''); setError(''); }
  function cancelPreview() {
    setReport(liveSavedPage?.report);
    setContinuation(liveSavedPage?.continuation);
    if (!liveSavedPage) setSavedPage(undefined);
    setStatus(liveSavedPage ? '已保留上批已保存配方及剩余范围。' : '');
    setError('');
  }
  const action = (save: boolean, next = continuation, omissions?: ExtractEnsembleInput['omissionContinuation']) => {
    try {
      const live = editorProjectStore.getEditingSnapshot();
      if (!live || live.project !== project) throw new Error('此工程已变更，请重新预览。');
      const input = { shotId: shot.id, name, layerIds: picked, audioClipIds: sounds, startMs: start, endMs: end,
        ...(selectParts || comicMode ? { kinds } : {}),
        ...(comicMode ? { comic: { occurrence: ComicOccurrenceSchema.parse(JSON.parse(sourceOccurrence)), trigger, purpose,
          gazeIds: gaze.filter(id => shot.layers.some(row => picked.includes(row.id) && row.comicGazeOwnership?.id === id)),
          roles: picked.map(layerId => ({ layerId, label: roleLabels[layerId] ?? shot.layers.find(row => row.id === layerId)!.name, knowledge: knowledge[layerId] })),
          proceduralIds: procedural.filter(id => shot.layers.some(row => picked.includes(row.id) && row.proceduralMotion?.some(c => c.id === id))),
          eventIds: events.filter(id => shot.timelineEvents.some(row => row.id === id && picked.includes(row.layerId))),
          dialogueIds: lines.filter(id => shot.dialogues.some(row => row.id === id && !!row.speakerLayerId && picked.includes(row.speakerLayerId))), cueIds: cues } } : {}), ...(next ? { continuation: next } : {}),
        ...(omissions ? { omissionContinuation: omissions } : {}),
        ...(save && report ? { expectedSourceHash: report.receipt.sourceHash } : {}),
        ...(reference ? { reference: prepareEnsembleReferenceDraft(project, picked, reference) } : {}) };
      if (!save) {
        setReport(planEnsembleExtraction(project, input));
        setContinuation(next);
        setStatus('');
      }
      else {
        const change = editorProjectStore.editProjectWithResult(current => {
          const { project: next, ...result } = extractEnsembleRecipe(current, input);
          return { project: next, value: result };
        }, '提取可带到下一集的多人配方');
        setReport(change.value);
        setSavedPage({ recipeId: change.value.recipeId, report: change.value, continuation: next });
        onSaved(change.value.recipeId);
        setStatus(change.value.receipt.remaining ? '本批已存入工程，仍有剩余范围可续取。原表演未更改。'
          : '本批配方已存入工程；可在全局资源库选择「表演配方」发布。原表演未更改。');
      }
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法提取表演。'); }
  };
  return <details>
    <summary>从现有多人表演提取</summary>
    <form className="animation-curve-fields" onSubmit={event => { event.preventDefault(); action(false); }}>
      <label>提取名称<input value={name} onChange={event => { setName(event.target.value); clearPlan(); }} /></label>
      <label>起点 ms<input type="number" min={0} max={shot.durationMs} value={start}
        onChange={event => { setStart(Number(event.target.value)); clearPlan(); }} /></label>
      <label>终点 ms<input type="number" min={0} max={shot.durationMs} value={end}
        onChange={event => { setEnd(Number(event.target.value)); clearPlan(); }} /></label>
      {shot.layers.filter(layer => layer.id !== shot.backgroundLayerId && layer.source.kind !== 'control').map(layer => <label key={layer.id}>
        <input type="checkbox" checked={picked.includes(layer.id)} onChange={event => {
          setPicked(event.target.checked ? [...picked, layer.id] : picked.filter(id => id !== layer.id)); clearPlan();
        }} />{layer.name}</label>)}
      {shot.audioClips.filter(clip => clip.role !== 'dialogue' || selectParts && kinds.includes('dialogue') && kinds.includes('sound')).map(clip => <label key={clip.id}>
        <input type="checkbox" checked={sounds.includes(clip.id)} onChange={event => {
          setSounds(event.target.checked ? [...sounds, clip.id] : sounds.filter(id => id !== clip.id)); clearPlan();
        }} />{clip.role === 'dialogue' ? '对白录音（仅支持完整对齐的原音量）' : '声音'}：{clip.name}</label>)}
      {capturedRoot && !comicMode && <EnsembleReferencePanel project={project} projectRoot={capturedRoot} shot={shot} picked={picked}
        draft={reference} setDraft={draft => { setReference(draft); clearPlan(); }} />}
      <label><input type="checkbox" checked={comicMode} onChange={event => {
        setComicMode(event.target.checked); setSelectParts(event.target.checked); setReference(undefined); clearPlan();
      }}/>提取已认可包袱（明确选中轨道）</label>
      {comicMode && <>
        <label>原镜实际触发<select value={sourceOccurrence} onChange={event => { setSourceOccurrence(event.target.value); clearPlan(); }}><option value="">选择一次实际出镜</option>
          {occurrenceChoices(shot).map(row => <option key={row.value} value={row.value}>{row.label}</option>)}</select></label>
        <label>故事触发<input value={trigger} onChange={event => { setTrigger(event.target.value); clearPlan(); }} /></label>
        <label>表演目的<input value={purpose} onChange={event => { setPurpose(event.target.value); clearPlan(); }} /></label>
        {shot.layers.filter(layer => picked.includes(layer.id)).map(layer => <div key={layer.id}>
          <label>{layer.name}的语义角色<input value={roleLabels[layer.id] ?? layer.name} onChange={event => { setRoleLabels({ ...roleLabels, [layer.id]: event.target.value }); clearPlan(); }} /></label>
          {layer.source.kind === 'character' && <label>角色知情<select value={knowledge[layer.id] ?? ''} onChange={event => {
            const next = { ...knowledge }; if (!event.target.value) delete next[layer.id];
            else next[layer.id] = event.target.value as typeof knowledge[string];
            setKnowledge(next); clearPlan();
          }}><option value="">未说明</option><option value="saw">看见</option><option value="heard">听见</option><option value="misread">误会</option><option value="pretends">假装</option><option value="unaware">不知情</option></select></label>}
        </div>)}
        {shot.layers.filter(layer => picked.includes(layer.id) && layer.comicGazeOwnership).map(layer => <label key={layer.id}>
          <input type="checkbox" checked={gaze.includes(layer.comicGazeOwnership!.id)} onChange={event => {
            const id = layer.comicGazeOwnership!.id; setGaze(event.target.checked ? [...gaze, id] : gaze.filter(value => value !== id)); clearPlan();
          }}/>{layer.name} · 已生成听者眼神</label>)}
        {shot.layers.filter(layer => picked.includes(layer.id)).flatMap(layer => layer.proceduralMotion?.filter(row => row.kind === 'spring').map(row => <label key={row.id}>
          <input type="checkbox" checked={procedural.includes(row.id)} onChange={event => { setProcedural(event.target.checked ? [...procedural, row.id] : procedural.filter(id => id !== row.id)); clearPlan(); }}/>
          {layer.name} · 弹性小动作 · {row.startMs}–{row.endMs} ms</label>) ?? [])}
        {shot.timelineEvents.filter(row => picked.includes(row.layerId) && row.startMs < end && row.endMs >= start).map(row => <label key={row.id}>
          <input type="checkbox" checked={events.includes(row.id)} onChange={event => { setEvents(event.target.checked ? [...events, row.id] : events.filter(id => id !== row.id)); clearPlan(); }}/>
          {shot.layers.find(layer => layer.id === row.layerId)?.name} · {row.type} · {row.startMs} ms</label>)}
        {shot.dialogues.filter(row => !!row.speakerLayerId && picked.includes(row.speakerLayerId)).map(row => <label key={row.id}>
          <input type="checkbox" checked={lines.includes(row.id)} onChange={event => { setLines(event.target.checked ? [...lines, row.id] : lines.filter(id => id !== row.id)); clearPlan(); }}/>
          {row.text}</label>)}
        {shot.effectCues?.map(row => <label key={row.id}><input type="checkbox" checked={cues.includes(row.id)} onChange={event => {
          setCues(event.target.checked ? [...cues, row.id] : cues.filter(id => id !== row.id)); clearPlan();
        }}/>{row.name}</label>)}
      </>}
      {!comicMode && <label><input type="checkbox" checked={selectParts} onChange={event => {
        setSelectParts(event.target.checked); clearPlan();
      }}/>只选可搬用的步骤类型</label>}
      {selectParts && EnsembleExtractionKinds.map(kind => <label key={kind}>
        <input type="checkbox" checked={kinds.includes(kind)} onChange={event => {
          setKinds(event.target.checked ? [...kinds, kind] : kinds.filter(item => item !== kind)); clearPlan();
        }}/>{{ action: '角色动作', expression: '表情', preset: '位移与内建动作', mouth: '口型',
          dialogue: '对白文字', sound: '选中的声音', effect: '特效', prop: '道具交接',
          pose: '身体姿势（起点帧）', pause: '停顿（选中时段）', camera: '独立机位键' }[kind]}</label>)}
      <Button type="submit" disabled={!canExtractEnsembleSelection(shot, picked, selectParts ? kinds : undefined, !!reference, comicMode) || !name.trim() || selectParts && !kinds.length || comicMode && (!sourceOccurrence || !trigger.trim() || !purpose.trim())}>预览提取</Button>
      {report && <>
        <Button variant="secondary" type="button" onClick={cancelPreview}>取消预览</Button>
        <Button type="button" disabled={pageSaved} onClick={() => action(true)}>保存为可发布配方</Button>
      </>}
    </form>
    {report && <>
      <ul>{report.ensemble.roles.map(role => <li key={role.id}>{role.label} · {role.kind}
        {role.offset ? ` · 相对站位 ${Math.round(role.offset.x)}, ${Math.round(role.offset.y)}` : ''}</li>)}</ul>
      <ul>{report.ensemble.steps.map(step => <li key={step.id}>{step.slot} · {step.kind} · {step.offsetMs} ms
        {step.syncId ? ` · 同步点 ${step.syncId}` : ''}</li>)}</ul>
      {report.ensemble.reference && <small>原帧 {report.ensemble.reference.source.firstFrame + 1}–{report.ensemble.reference.source.lastFrame + 1}
        {report.ensemble.reference.handoffFrames.length > 0 && ` · 交接 ${report.ensemble.reference.handoffFrames.map(frame => frame + 1).join('、')}`}</small>}
      {report.dependencies.length > 0 && <small>素材依赖：{report.dependencies.map(asset => asset.name ?? asset.assetId).join('、')}</small>}
      <p>本批从原片 {report.receipt.pageStartMs} ms 起{pageSaved ? '已保存' : '可保存'} {report.receipt.provenance.length} 步（每批最多 {report.receipt.stepLimit} 步）。</p>
      {report.receipt.remaining && <p>尚余 {report.receipt.remaining.steps} 步，原片 {report.receipt.remaining.fromMs}–{report.receipt.remaining.toMs} ms。
        <Button variant="secondary" type="button" onClick={() => action(false, report.receipt.remaining?.continuation)}>预览下一批</Button></p>}
      {report.receipt.omittedCount > 0 && <details><summary>不能原样搬用的对象（{report.receipt.omittedCount}）</summary>
        <ul>{report.receipt.omissions.map(row => <li key={JSON.stringify(row)}>{row.kind} · {row.objectId} · {row.fromMs}–{row.toMs} ms · {
          { 'missing-source': '缺来源', 'unportable-key': '未选独立机位或不是独立手动运镜', 'unportable-event': '此原生事件不支持转换',
            'slot-limit': '超出角色/道具槽', 'cue-limit': '超出同步提取范围', 'needs-target-source': '需在目标重新选动作区间', 'muted-source': '原音轨静音，未带走', 'unportable-dialogue-audio': '录音与句子范围或音量不兼容，只保留文字', 'outside-selection': '所选录音不在提取区间内' }[row.reason]
        }</li>)}</ul>
        {report.receipt.omissionsPage.offset > 0 &&
          <Button variant="secondary" type="button" onClick={() => action(false)}>回到首批缺项</Button>}
        {report.receipt.omissionsPage.continuation &&
          <Button variant="secondary" type="button" onClick={() => action(false, continuation,
            report.receipt.omissionsPage.continuation ?? undefined)}>查看下一批缺项</Button>}
      </details>}
      {report.warnings.map(warning => <p key={warning}>{warning}</p>)}
    </>}
    {status && liveSavedPage && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
  </details>;
}

export function EnsembleRecipeControls({ project, shot, onPreview, initialRecipeId }: {
  project: Project; shot: Shot; onPreview?: (draft: Project, startMs: number, fullProject?: boolean) => void; initialRecipeId?: string;
}) {
  const currentTimeMs = useTimelineCurrentTime();
  const recipes = (project.actionRecipes ?? []).filter(recipe => recipe.ensemble);
  const [choice, setChoice] = useState(initialRecipeId ?? '');
  const current = recipes.find(row => row.id === choice);
  const [name, setName] = useState('');
  const [draft, setDraft] = useState('');
  const [slots, setSlots] = useState<EnsembleRecipeRun['slotBindings']>({});
  const [actions, setActions] = useState<NonNullable<EnsembleRecipeRun['stepBindings']>>({});
  const [comicTrigger, setComicTrigger] = useState('');
  const [comicTokens, setComicTokens] = useState<NonNullable<EnsembleRecipeRun['comicTokens']>>({});
  const [comicGazeParts, setComicGazeParts] = useState<NonNullable<EnsembleRecipeRun['comicGazeParts']>>({});
  const [comicKnowledge, setComicKnowledge] = useState<NonNullable<EnsembleRecipeRun['comicKnowledge']>>({});
  const [tempo, setTempo] = useState(1);
  const [strength, setStrength] = useState(1);
  const [spacing, setSpacing] = useState(1);
  const [exchange, setExchange] = useState<EnsembleExchangeRun>();
  const [report, setReport] = useState<Omit<ReturnType<typeof applyEnsembleRecipe>, 'project'>>();
  const [error, setError] = useState('');
  const run = (apply: boolean) => {
    if (!current?.ensemble) return;
    try {
      const live = editorProjectStore.getEditingSnapshot();
      if (!live || live.project !== project) throw new Error('工程已变化，请刷新配方预演。');
      const { project: next, ...result } = applyEnsembleRecipe(project, { shotId: shot.id, recipeId: current.id,
        startMs: Math.round(currentTimeMs), slotBindings: slots, stepBindings: actions, strength, tempo: current.ensemble.comic ? 1 : tempo, spacing, ...(current.ensemble.comic && { comicTrigger: ComicOccurrenceSchema.parse(JSON.parse(comicTrigger)), comicKnowledge, comicTokens, comicGazeParts }), ...(exchange && { exchange }) });
      setReport(result); setError('');
      if (!result.applied) return;
      if (apply) editorProjectStore.editProject(() => next, '应用多人表演配方');
      else onPreview?.(next, currentTimeMs, result.exchangeReceipt?.kind === 'timing' && !!result.exchangeReceipt.cutShotId);
    } catch (cause) { setError(cause instanceof Error ? cause.message : '多人表演预演失败。'); }
  };
  return <details className="animation-key-selection">
    <summary>多人配方与角色槽</summary>
    <ComicInstanceControls key={shot.id} project={project} shot={shot} onPreview={onPreview} />
    <CrowdReactionControls project={project} shot={shot} onPreview={onPreview} />
    <EnsembleExtractPanel key={JSON.stringify([editorProjectStore.getProjectInstanceId(), shot.id])} project={project} shot={shot} onSaved={id => { setChoice(id); setSlots({}); setActions({}); setReport(undefined); }} />
    <EnsembleExchangeCaptureControl project={project} shot={shot}
      onSaved={id => { setChoice(id); setSlots({}); setActions({}); setExchange(undefined); setReport(undefined); }} />
    <div className="animation-curve-fields">
      <label>多人配方<select value={choice} onChange={event => {
        setChoice(event.target.value); setComicTrigger(''); setComicKnowledge({}); setComicTokens({}); setComicGazeParts({}); setSlots({}); setActions({}); setReport(undefined); setExchange(undefined); setDraft('');
      }}><option value="">选择配方</option>
        {recipes.map(recipe => <option value={recipe.id} key={recipe.id}>{recipe.name}</option>)}
      </select></label>
      <Button type="button" variant="secondary" onClick={() => {
        setChoice(''); setExchange(undefined); setName('递包裹'); setDraft(JSON.stringify(parcelTemplate(), null, 2)); setReport(undefined); setSlots({}); setActions({});
      }}>以递包裹样例新建</Button>
      {current?.ensemble && <Button type="button" variant="secondary" onClick={() => {
        setName(current.name); setDraft(JSON.stringify(current.ensemble, null, 2));
      }}>编辑角色槽和步骤</Button>}
    </div>
    {draft && <form onSubmit={event => {
      event.preventDefault();
      try {
        const ensemble = EnsembleRecipeSchema.parse(JSON.parse(draft));
        const edit = editorProjectStore.editProjectWithResult(p => {
          const next = saveActionRecipe(p, { name, steps: [], ensemble }, current?.id);
          return { project: next, value: current?.id ?? next.actionRecipes!.at(-1)!.id };
        }, '保存多人配方');
        setChoice(edit.value); setDraft(''); setError('');
      } catch (cause) { setError(cause instanceof Error ? cause.message : '多人配方格式无效。'); }
    }}>
      <label>配方名称<input required value={name} onChange={event => setName(event.target.value)} /></label>
      <label>角色槽、同步点与步骤（JSON）
        <textarea rows={10} value={draft} spellCheck={false} onChange={event => setDraft(event.target.value)} />
      </label>
      <Button type="submit">保存多人配方</Button>
      <Button type="button" variant="secondary" onClick={() => setDraft('')}>取消</Button>
    </form>}
    {current?.ensemble && <>
      {current.ensemble.comic && <p>{current.ensemble.comic.trigger} · {current.ensemble.comic.purpose}</p>}
      {current.ensemble.comic && <label>新镜实际触发<select value={comicTrigger} onChange={event => { setComicTrigger(event.target.value); setReport(undefined); }}><option value="">选择确切一次出镜</option>
        {occurrenceChoices(shot, current.ensemble.comic.occurrence.kind).map(row => <option key={row.value} value={row.value}>{row.label}</option>)}</select></label>}
      {current.ensemble.markers.length > 0 && <EnsembleRhythmControl key={JSON.stringify([shot.id, current.id])}
        project={project} shot={shot} recipe={current} />}
      {current.ensemble.reference && <EnsembleReferenceEvidence key={current.id} reference={current.ensemble.reference}
        project={project} projectRoot={editorProjectStore.getEditingSnapshot()?.projectRoot}
        names={new Map(current.ensemble.roles.map(role => [role.id, role.label]))} />}
      <div className="animation-curve-fields">
        {current.ensemble.roles.map(role => current.ensemble?.reference?.primarySlot &&
          role.kind === 'actor' && role.id !== current.ensemble.reference.primarySlot
          ? <span key={role.id}>{role.label} · 只保留参考目标</span> : <label key={role.id}>{role.label}{role.knowledge && ` · ${({ saw: '看见', heard: '听见', misread: '误会', pretends: '假装', unaware: '不知情' })[role.knowledge]}`}
          <select value={slots[role.id] ?? ''} onChange={event => {
            setSlots({ ...slots, [role.id]: event.target.value || null });
            const confirmed = { ...comicKnowledge }; delete confirmed[role.id]; setComicKnowledge(confirmed);
            setExchange(undefined);
            const changedSteps = new Set(current.ensemble?.steps.filter(step => step.slot === role.id).map(step => step.id));
            setComicGazeParts(Object.fromEntries(Object.entries(comicGazeParts).filter(([step]) => !changedSteps.has(step))));
            setActions(Object.fromEntries(Object.entries(actions).filter(([step]) => !changedSteps.has(step))));
            setReport(undefined);
          }}>
            <option value="">未绑定</option>
            {shot.layers.filter(layer => !layer.locked && layer.id !== shot.backgroundLayerId &&
              (role.kind === 'actor' ? layer.source.kind === 'character' : layer.source.kind !== 'character' && layer.source.kind !== 'control'))
              .map(layer => <option value={layer.id} key={layer.id}>{layer.name}</option>)}
          </select>
        </label>)}
        {current.ensemble.comic && current.ensemble.roles.filter(role => role.knowledge && slots[role.id]).map(role => <label key={role.id}>
          <input type="checkbox" checked={comicKnowledge[role.id] === role.knowledge} onChange={event => {
            const next = { ...comicKnowledge }; if (event.target.checked && role.knowledge) next[role.id] = role.knowledge;
            else delete next[role.id]; setComicKnowledge(next); setReport(undefined);
          }}/>确认新角色同样满足「{role.label}」的知情条件</label>)}
        <label>距离倍率<input type="number" min={0.1} max={4} step={0.1} value={spacing} onChange={event => setSpacing(Number(event.target.value))} /></label>
        {!current.ensemble.comic && <label>节奏倍率<input type="number" min={0.25} max={4} step={0.1} value={tempo} onChange={event => setTempo(Number(event.target.value))} /></label>}
        <label>力度<input type="number" min={0} max={2} step={0.1} value={strength} onChange={event => setStrength(Number(event.target.value))} /></label>
      </div>
      <details><summary>可单独补配的演员动作及表情</summary>
        {current.ensemble.steps.flatMap(step => {
          const layerId = slots[step.slot];
          const comic = current.ensemble?.comic;
          if (!layerId && !(comic && step.kind === 'sound' && step.slot === 'sound')) return [];
          const native = step.kind === 'comic-visual' && step.target.kind === 'expression'
            ? { id: step.id, kind: 'expression' as const, preferredName: step.target.preferredName, offsetMs: 0, durationMs: 42 }
            : step.kind === 'action' || step.kind === 'expression' ? { ...step, offsetMs: 0 } : undefined;
          const assetKind = comic && (step.kind === 'sound' || step.kind === 'dialogue' ? 'audio' : step.kind === 'effect' || step.kind === 'comic-visual' && step.target.kind === 'visibility' ? 'image' : undefined);
          if (comic && comic.triggerDialogueStepId === step.id) return [];
          if (comic && step.kind === 'comic-gaze') {
            const layer = shot.layers.find(row => row.id === layerId);
            const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
            const character = project.characters.find(row => row.id === characterId);
            const parts = character?.mode === 'adaptive-parts' ? character.parts : [];
            const binding = comicGazeParts[step.id];
            return <div key={step.id}><label>眼神头部（{step.preferredOriginPart}）<select value={binding?.originPartId ?? ''} onChange={event => {
              const value = event.target.value; const next = { ...comicGazeParts }; if (value) next[step.id] = { ...binding, originPartId: value }; else delete next[step.id];
              setComicGazeParts(next); setReport(undefined);
            }}><option value="">选择头部</option>{parts.map((part, index) => <option key={part.partId} value={part.partId}>{part.displayName ?? `部件 ${index + 1}`}</option>)}</select></label>
            {step.preferredEyePart && <label>独立眼睛（{step.preferredEyePart}）<select disabled={!binding} value={binding?.eyePartId ?? ''} onChange={event => {
              if (!binding) return; setComicGazeParts({ ...comicGazeParts, [step.id]: { ...binding, eyePartId: event.target.value || undefined } }); setReport(undefined);
            }}><option value="">选择眼睛</option>{parts.map((part, index) => <option key={part.partId} value={part.partId}>{part.displayName ?? `部件 ${index + 1}`}</option>)}</select></label>}</div>;
          }
          if (!native && !assetKind) return [];
          const choices = native && layerId ? actionRecipeBindingOptions(project, { shotId: shot.id, layerId }, native) :
            project.assets.filter(asset => asset.kind === assetKind);
          return <div key={step.id}><label>{current.ensemble?.roles.find(row => row.id === step.slot)?.label} · {native?.preferredName ?? (step.kind === 'dialogue' ? '对白音源（可留空）' : '授权素材')}
            <select value={actions[step.id] === null ? 'skip' : actions[step.id] ?? ''} onChange={event => {
              const value = event.target.value, next = { ...actions };
              if (!value) delete next[step.id]; else next[step.id] = value === 'skip' ? null : value;
              setActions(next); setReport(undefined);
            }}>
              <option value="">{current.ensemble?.comic ? "尚未明确绑定" : "按名称匹配"}</option><option value="skip">本次跳过</option>
              {choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>{step.kind === 'comic-visual' && <label>目标触发字<input value={comicTokens[step.id] ?? step.timing.token} onChange={event => {
            setComicTokens({ ...comicTokens, [step.id]: event.target.value }); setReport(undefined);
          }} /></label>}</div>;
        })}
      </details>
      {current.ensemble.exchange && <EnsembleExchangeDestination key={current.id + ':' + JSON.stringify(slots)}
        project={project} shot={shot} slots={slots} value={exchange} set={setExchange} />}
      <Button type="button" variant="secondary" onClick={() => run(false)}>预演多人表演</Button>
      <Button type="button" onClick={() => run(true)}>一次应用到镜头</Button>
    </>}
    {report?.exchangeReceipt?.kind === 'full' && <output>脱手 {report.exchangeReceipt.releaseFrame} 帧 ·
      碰桌 {report.exchangeReceipt.contactFrame} 帧 · 落盘 {report.exchangeReceipt.landingFrame} 帧 · 一个声画联动</output>}
    {report?.exchangeReceipt?.kind === 'timing' && <output>停顿 {report.exchangeReceipt.pauseFrames} 帧
      {report.exchangeReceipt.cutShotId && ' · 已建立原生切镜'}</output>}
    {report && <details open><summary>{report.applied} 步可用，其他步骤见下方</summary>
      {report.referenceTargets?.length ? <p>保留 {report.referenceTargets.length} 段可编辑参考目标。</p> : null}
      <ul>{report.steps.map(step => <li key={step.stepId}>{step.slot} · {step.timeMs} ms · {step.kind}：{step.reason ?? '可用'}</li>)}</ul>
      {report.warnings.map(warning => <p key={warning}>{warning}</p>)}
    </details>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
