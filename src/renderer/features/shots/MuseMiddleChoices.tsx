import { useContext, useState } from 'react';
import type { GenesisScriptSource } from '../../../domain/models/genesisScriptSource';
import type { MuseCausalReview, MuseCausalShorten } from '../../../domain/models/museAdaptation';
import type { Project } from '../../../domain/models/project';
import { museSequenceAdaptation } from '../../../domain/scene/museAdaptation';
import { planMuseCausalShorten } from '../../../domain/scene/museCausalCut';
import { museLandingOptions, museMiddleOmissions } from '../../../domain/scene/museMiddleCut';
import { editorialClock, editorialView, type EditorialSpan } from '../../../domain/selectors/editorialClock';
import { revealPlayPosition } from '../../../domain/services/EditorialRevealService';
import { Button } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';
import { STORY_STATES } from './museStoryLabels';

type Cut = ReturnType<typeof planMuseCausalShorten>;
type Decision = NonNullable<MuseCausalShorten['middle']>['decisions'][number];
type Branch = { name: string; cut?: Cut; blocked?: string; omissions?: string };
type Pick = { landing: string; at: string };

export function MuseMiddleChoices({ project, source, request, span, unknown, current, adopt }: {
  project: Project; source: GenesisScriptSource; request: MuseCausalReview; span: EditorialSpan; unknown: boolean;
  current: () => boolean; adopt: (receipt: Cut['receipt']) => void;
}) {
  const viewer = useContext(GenesisScriptContext);
  const [reason, setReason] = useState('');
  const [emotion, setEmotion] = useState('');
  const [out, setOut] = useState(String(Math.round((span.sourceInMs + span.sourceOutMs) / 2)));
  const [picks, setPicks] = useState<Record<string, Pick>>({});
  const [branches, setBranches] = useState<Branch[]>([]);
  const [error, setError] = useState('');
  const rows = source.causalBindings?.filter(row => row.request.sequenceId === request.sequenceId &&
    row.request.binding.occurrenceId === span.occurrence?.id).map(row => {
    const id = row.request.operationId, binding = row.request.binding;
    return { id, binding, atMs: row.atMs, pick: picks[id], options: museLandingOptions(project, source, row) };
  }) ?? [];
  const pick = (id: string, value: Pick) => setPicks({ ...picks, [id]: value });
  const compare = (remove: boolean): Branch => {
    const name = remove ? '迁移并合场' : '缩短中场';
    try {
      const end = remove ? span.sourceInMs : Number(out);
      if (!remove && !/^\d+$/u.test(out)) throw Error('请先选缩短位置。');
      const decisions = rows.flatMap<Decision>(row => {
        const target = row.pick;
        if (!target || target.landing === 'keep') return [];
        if (target.landing === 'omit') return [{ kind: 'omit', bindingOperationId: row.id, reason }];
        const option = row.options[Number(target.landing)]!;
        const atMs = target.at ? Number(target.at) : option.originalMs - (option.later ? span.sourceOutMs - end : 0);
        return [{ kind: 'move', bindingOperationId: row.id, target: option.target, atMs }];
      });
      const { lines, clips, motion, camera } = museMiddleOmissions(span, end);
      const omissions = [...lines.map(line => '“' + line.text + '”'), clips.length && clips.length + ' 段声音',
        motion && '动作', camera && '运镜'].filter(Boolean).join('、');
      const cut = planMuseCausalShorten(project, { sourceId: source.id, review: request, operationId: crypto.randomUUID(),
        middle: { reason, emotion, decisions, ...(omissions && { trimPerformance: true as const }) },
        ...(remove ? { removeOccurrence: true as const } : { sourceOutMs: end }) });
      return { name, cut, omissions };
    } catch (failure) { return { name, blocked: failure instanceof Error ? failure.message : '落点待确认' }; }
  };
  const original = editorialClock(editorialView(project, request.sequenceId));
  const start = Math.min(...branches.map(branch => branch.cut?.receipt.middle?.firstDifferenceMs ?? original.durationMs));
  const first = start < original.durationMs ? start : span.startMs;
  const play = (candidate: Project) => {
    const view = editorialView(candidate, request.sequenceId);
    const at = revealPlayPosition(view, first);
    if (!current() || !at || !viewer?.preview(view, at.shotId, 'project', {
      width: project.width, height: project.height, fit: 'contain', startTimeMs: first, readOnlySource: project,
    })) setError('请关闭试播，重新比较当前版本。');
  };
  return <details><summary>中场三案</summary>
    <div onChange={() => { setBranches([]); setError(''); }}>
      {rows.map(({ id, binding, atMs, pick: selected, options }) => <div key={id}>
        <label>{binding.reason} · {atMs}ms<select value={selected?.landing ?? 'keep'} onChange={event =>
          pick(id, { landing: event.target.value, at: '' })}>
          <option value="keep">保留原处</option>
          {options.map((option, i) => <option key={i} value={i}>迁至 {option.name}</option>)}
          {!binding.mustKeep && binding.role === 'prop' && <option value="omit">明确删除此提示</option>}
        </select></label>
        {selected && options[Number(selected.landing)] && <label>剪后位置（毫秒）<input type="number" min={0}
          placeholder="靠近剪点" value={selected.at} onChange={event => pick(id, { ...selected, at: event.target.value })} /></label>}
        {!options.length && <p>无同源落点。草案可先试短动作、短镜或道具对白，再考虑合场和过渡。</p>}
      </div>)}
      <label>缩短至源时刻（毫秒）<input type="number" value={out} onChange={event => setOut(event.target.value)} /></label>
      <label>动机与处理理由<input maxLength={500} value={reason} onChange={event => setReason(event.target.value)} /></label>
      <label>保留的情绪节奏<input maxLength={500} value={emotion} onChange={event => setEmotion(event.target.value)} /></label>
    </div>
    <Button disabled={!reason.trim() || !emotion.trim()} onClick={() => setBranches([compare(true), compare(false), { name: '保留原场' }])}>对照三案</Button>
    {!!branches.length && <p>首次分歧 · {first}ms</p>}
    {branches.map(({ name, cut, blocked, omissions }) => {
      const candidate = cut?.project ?? project;
      const owner = candidate.genesisScriptSources!.find(row => row.id === source.id)!;
      const adaptation = museSequenceAdaptation(owner, request.sequenceId)!;
      const changes = cut?.receipt.request.middle?.decisions ?? [];
      const shots = new Set([span.shot.name, ...changes.flatMap(item => item.kind === 'move' ?
        candidate.shots.filter(shot => shot.id === item.target.shotId).map(shot => shot.name) : [])]);
      return <div key={name}><strong>{name}</strong>{blocked ? <p>草案 · {blocked}</p> : <>
        {' · '}{cut?.receipt.middle?.durationMs ?? original.durationMs}ms
        <Button variant="secondary" disabled={!viewer} onClick={() => play(candidate)}>从分歧连看</Button>
        {cut && <p>复看 {Array.from(shots).join('、')} · {emotion}</p>}
        {omissions && <p>本剪法省去 {omissions}，原镜保留。</p>}
        {rows.map(row => {
          const item = owner.causalBindings?.find(item => item.request.operationId === row.id);
          const clue = adaptation.clues.find(clue => clue.key === row.binding.clueKey);
          return <p key={row.id}>{clue?.text} · {item ?
            candidate.shots.find(shot => shot.id === item.request.binding.shotId)?.name + ' ' + item.atMs + 'ms' : '删除提示'}
            {clue?.knowledge.map((change,i) => <span key={i}> · {change.actor} {STORY_STATES[change.state ?? 'opportunity']}
              {change.inference && '（推测）'} {change.atMs}ms</span>)}</p>;
        })}
        {cut && <Button disabled={unknown} onClick={() => adopt(cut.receipt)}>采用{name}</Button>}
      </>}</div>;
    })}
    {error && <p role="alert">{error}</p>}
  </details>;
}
