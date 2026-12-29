import { useContext, useState } from 'react';
import type { GenesisScriptSource } from '../../../domain/models/genesisScriptSource';
import type { MuseCausalReview, MuseRoleChoice } from '../../../domain/models/museAdaptation';
import type { Project } from '../../../domain/models/project';
import { planMuseCausalShorten } from '../../../domain/scene/museCausalCut';
import { museRoleDuties } from '../../../domain/scene/museRoleMerge';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { revealPlayPosition } from '../../../domain/services/EditorialRevealService';
import { Button } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';
import { STORY_STATES } from './museStoryLabels';

type Scene = MuseRoleChoice['scenes'][number];
type Trial = ReturnType<typeof planMuseCausalShorten>;

export function RoleKnowledge({ scene, receipt }: { scene: Scene; receipt: Trial['receipt'] }) {
  return scene.knowledge.map((item, i) => {
    const basis = receipt.merge?.priorBindings.find(row => row.request.operationId === item.confirmationId);
    return <span key={i}> · {item.atMs}ms · {STORY_STATES[item.state]}
      {basis && <> · {basis.request.binding.reason}</>} · {item.opportunity}</span>;
  });
}

export function MuseRoleChoices({ project, source, request, current, unknown, adopt }: {
  project: Project; source: GenesisScriptSource; request: MuseCausalReview; unknown: boolean;
  current: () => boolean; adopt: (receipt: Trial['receipt']) => void;
}) {
  const viewer = useContext(GenesisScriptContext);
  const [characterId, setCharacter] = useState('');
  const [scenes, setScenes] = useState<Record<string, Scene>>({});
  const [explanation, setExplanation] = useState('');
  const [plans, setPlans] = useState<Trial[]>([]);
  const [error, setError] = useState('');
  const spans = editorialClock(editorialView(project, request.sequenceId)).spans
    .filter(row => row.occurrence && request.affectedOccurrenceIds.includes(row.occurrence.id));
  const update = (scene: Scene, patch: Partial<Scene>) =>
    setScenes({ ...scenes, [scene.occurrenceId]: { ...scene, ...patch } });
  const play = (candidate: Project) => {
    const view = editorialView(candidate, request.sequenceId);
    const at = revealPlayPosition(view, spans[0]!.startMs);
    if (!current() || !at || !viewer?.preview(view, at.shotId, 'project', {
      width: project.width, height: project.height, fit: 'contain', startTimeMs: at.atMs, readOnlySource: project,
    })) setError('请关闭其他试播后再试。');
  };
  const compare = () => {
    try {
      if (!current()) throw Error('请重新比较当前工程。');
      const merge = { characterId, explanation, scenes: Object.values(scenes) };
      const trial = planMuseCausalShorten(project, { sourceId: source.id, operationId: crypto.randomUUID(), review: request, merge });
      setPlans([...plans, trial]);
      setError('');
    } catch (failure) { setError(failure instanceof Error ? failure.message : '保留原版。'); }
  };
  return <details><summary>逐场并角</summary>
    <label>并入人物<select value={characterId} onChange={event => { setCharacter(event.target.value); setScenes({}); }}>
      <option value="">选择人物</option>{project.characters.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></label>
    {characterId && spans.map(({ shot, occurrence, startMs, endMs, sourceInMs, sourceOutMs }) => {
      const id = occurrence!.id, scene = scenes[id];
      const speakers = shot.layers.filter(row => row.source.kind === 'character' && row.source.characterId === characterId);
      const actors = shot.layers.filter(row => row.source.kind === 'character' && row.source.characterId !== characterId);
      const cues = source.causalBindings?.filter(row => row.request.sequenceId === request.sequenceId &&
        row.request.binding.occurrenceId === id) ?? [];
      const change = scene?.knowledge[0];
      return <details key={id} open={spans.length === 1}><summary>{shot.name} · {startMs}ms</summary>
        <label>原演员<select value={scene?.layerId ?? ''} onChange={event => {
          const actor = actors.find(row => row.id === event.target.value);
          if (!actor || actor.source.kind !== 'character') return;
          const original = project.shotTakes?.find(row => row.shotId === shot.id)?.activeId ??
            Object.values(scenes).find(row => spans.find(item => item.occurrence?.id === row.occurrenceId)?.shot.id === shot.id)?.originalTakeId;
          const duties = museRoleDuties(shot, actor.id, sourceInMs, sourceOutMs);
          setScenes({ ...scenes, [id]: { actorId: actor.source.characterId, layerId: actor.id, occurrenceId: id,
            originalTakeId: original ?? crypto.randomUUID(), takeId: crypto.randomUUID(), motivation: '', relationship: '',
            knowledge: [], ...duties, ...(speakers.length && { speakerLayerId: speakers[0]!.id, dialogueIds: [] }) } });
        }}><option value="" disabled>选择出场</option>
          {actors.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
        {scene && <>
          <label>动机<input maxLength={500} value={scene.motivation} onChange={event => update(scene, { motivation: event.target.value })} /></label>
          <label>关系<input maxLength={500} value={scene.relationship} onChange={event => update(scene, { relationship: event.target.value })} /></label>
          {speakers.length ? <label>只接台词，保留原动作<select value={scene.speakerLayerId}
            onChange={event => update(scene, { speakerLayerId: event.target.value })}>
            {speakers.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label> : <p>接演动作与台词</p>}
          {shot.dialogues.filter(line => line.speakerLayerId === scene.layerId).map(line => <label key={line.id}>
            <input type="checkbox" disabled={!speakers.length} checked={scene.dialogueIds.includes(line.id)}
              onChange={event => update(scene, { dialogueIds: event.target.checked ? [...scene.dialogueIds, line.id] :
                scene.dialogueIds.filter(item => item !== line.id) })} />
            {line.text} · {line.audioClipId || line.voiceSplice ? '复听原配音' : '配音待核'}</label>)}
          {!!scene.heldLayerIds.length && <p>{speakers.length ? '原演员持有' : '随动作接手'} · {scene.heldLayerIds.map(layerId =>
            shot.layers.find(row => row.id === layerId)?.name).join('、')}</p>}
          {!!cues.length && <label>知情依据<select value={change?.confirmationId ?? ''} onChange={event => {
            const row = cues.find(cue => cue.request.operationId === event.target.value);
            update(scene, { knowledge: row ? [{ clueKey: row.request.binding.clueKey, confirmationId: row.request.operationId, atMs: row.atMs,
              opportunity: '', state: 'opportunity' }] : [] });
          }}><option value="">保留原有知情</option>
            {cues.map(row => <option key={row.request.operationId} value={row.request.operationId}>{row.request.binding.reason}</option>)}
          </select></label>}
          {change && <>
            <label>状态<select value={change.state} onChange={event => update(scene, {
              knowledge: [{ ...change, state: event.target.value as typeof change.state }] })}>
              {Object.entries(STORY_STATES).map(([key,label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <label>时刻（毫秒）<input type="number" min={startMs} max={endMs-1} value={change.atMs} onChange={event =>
              update(scene, { knowledge: [{ ...change, atMs: Number(event.target.value) }] })} /></label>
            <label>接触经过<input value={change.opportunity} maxLength={500} onChange={event =>
              update(scene, { knowledge: [{ ...change, opportunity: event.target.value }] })} /></label>
          </>}
        </>}
      </details>;
    })}
    <label>新增解释<input value={explanation} maxLength={500} onChange={event => setExplanation(event.target.value)} /></label>
    <Button disabled={!characterId || !explanation.trim() || !spans.every(span => {
      const scene = scenes[span.occurrence!.id];
      return scene?.motivation.trim() && scene.relationship.trim() && scene.knowledge.every(row => row.opportunity.trim());
    })} onClick={compare}>加入并角对照</Button>
    <Button variant="secondary" disabled={!viewer} onClick={() => play(project)}>保留两人 · 原速看</Button>
    {plans.map(({ project: draft, receipt }) => {
      const plan = receipt.request.merge!;
      return <details key={receipt.request.operationId}><summary>{project.characters.find(row => row.id === plan.characterId)?.name} · {plan.explanation}</summary>
        {plan.scenes.map(row => <p key={row.occurrenceId}>{spans.find(span => span.occurrence?.id === row.occurrenceId)?.shot.name} ·
          {row.motivation} · {row.relationship} · {row.dialogueIds.length} 句 · {row.speakerLayerId ? '仅接话' : '接演动作'}
          <RoleKnowledge scene={row} receipt={receipt} /></p>)}
        <Button variant="secondary" disabled={!viewer} onClick={() => play(draft)}>原速试演</Button>
        <Button disabled={unknown} onClick={() => adopt(receipt)}>采用并角</Button>
        <Button variant="secondary" onClick={() => setPlans(plans.filter(item => item.receipt !== receipt))}>移出对照</Button>
      </details>;
    })}
    {error && <p role="alert">{error}</p>}
  </details>;
}
