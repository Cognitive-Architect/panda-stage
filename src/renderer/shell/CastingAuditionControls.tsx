import { useState } from 'react';
import { rankAuditions, type CastingPreference } from '../../domain/scene/castingPreference';
import type { CastingAuditionInput } from '../../domain/models/castingAudition';
import type { Project, Shot } from '../../domain/models';
import type { assessCastingAudition, auditionReferenceContext } from '../../domain/services/CastingAuditionEvidence';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../domain/timeline/frame-grid';
import { Button } from '../ui';

type BeatKind = CastingAuditionInput['requiredBeats'][number]['kind'];
type DraftChoice = { characterId: string; try: Partial<Record<BeatKind, { actionId?: string; partId?: string; pointConfirmed?: true }>> };
export type CastingAuditionReceipt = {
  requestId: string;
  revision: number;
  input: CastingAuditionInput;
  audition: { name?: string; characterId: string; candidateId?: string; styleNote?: string; unavailable?: string; evidence?: ReturnType<typeof assessCastingAudition> }[];
  context: ReturnType<typeof auditionReferenceContext>;
};
const roles = { 'table-slam': '拍桌', kneel: '下跪', grip: '握住' } as const;
const statusLabels = { supported: '此场接触已验证', 'needs-alternative': '需替代', missing: '缺件', 'not-tried': '未试' };

export function CastingAuditionControls({ shot, characters, revision, disabled, submit, receipt, preview }: {
  shot: Shot; characters: Project['characters']; revision: number; disabled: boolean;
  submit(input: CastingAuditionInput, requestId: string): void;
  receipt?: CastingAuditionReceipt;
  preview?(candidateId: string): void;
}) {
  const actorLayers = shot.layers.filter(layer => !layer.locked && layer.source.kind === 'character');
  const [actorLayerId, setActorLayerId] = useState(actorLayers[0]?.id ?? '');
  const [preference, setPreference] = useState('');
  const [order, setOrder] = useState<CastingPreference>('effect');
  const [voice, setVoice] = useState('');
  const [bakedTable, setBakedTable] = useState(false);
  const [requestId, setRequestId] = useState<string>();
  const [chosen, setChosen] = useState<DraftChoice[]>([]);
  const longest = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs - 1));
  const [beats, setBeats] = useState<{ kind: BeatKind; frame: number; target: string; checked: boolean }[]>([
    { kind: 'table-slam', frame: Math.max(1, Math.round(longest / 4)), target: '', checked: true },
    { kind: 'kneel', frame: Math.max(2, Math.round(3 * longest / 4)), target: '', checked: true },
    { kind: 'grip', frame: Math.max(1, Math.round(longest / 2)), target: '', checked: false },
  ]);
  const selected = beats.filter(beat => beat.checked).sort((a, b) => a.frame - b.frame);
  const marks = shot.layers.flatMap(layer => layer.id === actorLayerId ? [] : (layer.contactMarks ?? []).map(mark => ({
    key: layer.id + ':' + mark.id, layerId: layer.id, markId: mark.id, label: layer.name + ' / ' + mark.name, kind: mark.kind,
  })));
  const readyActors = characters.filter(actor => actor.appearanceStatus !== 'placeholder');
  const selectedVoice = shot.dialogues.find(row => row.id === voice && row.speakerLayerId === actorLayerId);
  const canSubmit = actorLayers.some(layer => layer.id === actorLayerId) && chosen.length && selected.length &&
    selected.every((beat, i) => beat.frame > 0 && beat.frame < longest && (selected[i + 1]?.frame ?? Infinity) - beat.frame >= 3);
  const patchBeat = (kind: BeatKind, patch: Partial<(typeof beats)[number]>) => {
    setBeats(rows => rows.map(row => row.kind === kind ? { ...row, ...patch } : row));
    if (patch.target !== undefined || patch.frame !== undefined) setChosen(rows => rows.map(row => row.try[kind] ? ({
      ...row, try: { ...row.try, [kind]: { ...row.try[kind], pointConfirmed: undefined } },
    }) : row));
  };
  const currentInput = (): CastingAuditionInput | undefined => {
    if (!canSubmit) return;
    const requiredBeats = selected.map((beat, index) => {
      const previous = selected[index - 1], next = selected[index + 1];
      const mark = marks.find(row => row.key === beat.target);
      return { kind: beat.kind, startMs: frameTimeMs(Math.max(0, beat.frame - 8, previous ? Math.ceil((previous.frame + beat.frame) / 2) : 0)),
        contactMs: frameTimeMs(beat.frame),
        endMs: frameTimeMs(Math.min(longest + 1, beat.frame + 8, next ? Math.ceil((next.frame + beat.frame) / 2) : longest + 1)),
        ...(mark ? { target: { layerId: mark.layerId, markId: mark.markId } } : {}) };
    });
    return { shotId: shot.id, actorLayerId, requiredBeats,
      ...(preference.trim() ? { stylePreference: preference.trim() } : {}),
      ...(selectedVoice ? { dialogueId: selectedVoice.id } : {}),
      ...(bakedTable && shot.backgroundLayerId ? { table: { backgroundLayerId: shot.backgroundLayerId, propName: '桌' } } : {}),
      candidates: chosen.map(entry => ({ characterId: entry.characterId, try: selected.flatMap(beat => {
        const choice = entry.try[beat.kind];
        return choice?.actionId ? [{ kind: beat.kind, actionId: choice.actionId, partId: choice.partId, pointConfirmed: choice.pointConfirmed }] : [];
      }) })) };
  };
  const draft = currentInput();
  const matchedReceipt = receipt && draft && receipt.requestId === requestId && receipt.revision === revision &&
    JSON.stringify(receipt.input) === JSON.stringify(draft) ? receipt : undefined;
  const start = () => {
    if (!draft || disabled) return;
    const next = crypto.randomUUID();
    setRequestId(next);
    submit(draft, next);
  };
  if (!actorLayers.length) return null;
  return <details>
    <summary>同场试镜</summary>
    <p>用当前剧本镜头试镜，保留布景、道具和原录音。试镜不会修改正式工程。</p>
    <label>替试角色 <select value={actorLayerId} onChange={event => setActorLayerId(event.target.value)}>
      {actorLayers.map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
    </select></label>
    <label>风格偏好（不作门槛） <input value={preference} maxLength={120} placeholder="例如：西装"
      onChange={event => setPreference(event.target.value)} /></label>
    <fieldset><legend>必须能演的关键戏</legend>
      {beats.map(beat => <div key={beat.kind}>
        <label><input type="checkbox" checked={beat.checked} onChange={event => patchBeat(beat.kind, { checked: event.target.checked })} />{roles[beat.kind]}</label>
        {beat.checked && <>
          <label>接触帧 <input type="number" min={1} max={Math.max(1, longest - 1)} value={beat.frame}
            onChange={event => patchBeat(beat.kind, { frame: Number(event.target.value) })} /></label>
          <label>场景位置 <select value={beat.target} onChange={event => patchBeat(beat.kind, { target: event.target.value })}>
            <option value="">未标记（列作缺口）</option>
            {marks.filter(mark => beat.kind === 'kneel' ? mark.kind === 'ground' : beat.kind === 'grip' ? mark.kind === 'grip' : mark.kind === 'seat' || mark.kind === 'grip')
              .map(mark => <option key={mark.key} value={mark.key}>{mark.label}</option>)}
          </select></label>
        </>}
      </div>)}
    </fieldset>
    {shot.backgroundLayerId && <label><input type="checkbox" checked={bakedTable}
      onChange={event => setBakedTable(event.target.checked)} />桌子与背景粘在一起</label>}
    {shot.dialogues.some(row => row.speakerLayerId === actorLayerId) && <label>沿用原对白 <select value={selectedVoice?.id ?? ''}
      onChange={event => setVoice(event.target.value)}>
      <option value="">不单独核对白</option>
      {shot.dialogues.filter(row => row.speakerLayerId === actorLayerId)
        .map(row => <option key={row.id} value={row.id}>{row.text.slice(0, 50)}</option>)}
    </select></label>}
    <label>从本工程选择候选（最多 3 位）
      <select multiple size={Math.min(4, Math.max(2, readyActors.length))} value={chosen.map(row => row.characterId)}
        onChange={event => setChosen(Array.from(event.target.selectedOptions, option => option.value).slice(0, 3)
          .map(characterId => chosen.find(row => row.characterId === characterId) ?? { characterId, try: {} }))}>
        {readyActors.map(actor => <option key={actor.id} value={actor.id}>{actor.name}</option>)}
      </select>
    </label>
    {chosen.map(entry => {
      const actor = readyActors.find(row => row.id === entry.characterId);
      if (!actor) return null;
      const write = (kind: BeatKind, patch: { actionId?: string; partId?: string; pointConfirmed?: true }) =>
        setChosen(rows => rows.map(row => row.characterId === entry.characterId ? {
          ...row, try: { ...row.try, [kind]: { ...row.try[kind], ...patch } },
        } : row));
      const actions = actor.actions?.filter(action => !('instanceScope' in action && action.instanceScope)) ?? [];
      return <details key={actor.id} open={chosen.length === 1}>
        <summary>{actor.name} · 排关键戏</summary>
        {selected.map(beat => <div key={beat.kind}>
          <label>{roles[beat.kind]}动作 <select value={entry.try[beat.kind]?.actionId ?? ''}
            onChange={event => write(beat.kind, { actionId: event.target.value, pointConfirmed: undefined })}>
            <option value="">未试</option>
            {actions.map(action => <option key={action.id} value={action.id}>{action.name}</option>)}
          </select></label>
          {actor.mode === 'adaptive-parts' && !!entry.try[beat.kind]?.actionId && <label>对应接触部件 <select value={entry.try[beat.kind]?.partId ?? ''}
            onChange={event => write(beat.kind, { partId: event.target.value || undefined, pointConfirmed: undefined })}>
            <option value="">未校准</option>
            {actor.parts.map((part, index) => <option key={part.partId} value={part.partId}>{part.displayName || '部件 ' + (index + 1)}</option>)}
          </select></label>}
          {!!entry.try[beat.kind]?.partId && <label><input type="checkbox" checked={entry.try[beat.kind]?.pointConfirmed === true}
            onChange={event => write(beat.kind, { pointConfirmed: event.target.checked ? true : undefined })} />用此部件原点作为人工接触点</label>}
        </div>)}
      </details>;
    })}
    <Button disabled={disabled || !canSubmit} onClick={start}>排入原场试镜</Button>
    {chosen.length > 0 && !matchedReceipt && <p role="status">当前试镜配置：未试。{receipt ? '上次结果仅作历史。' : ''}</p>}
    {matchedReceipt && <>
      {matchedReceipt.context.dialogue && <p>对白：{matchedReceipt.context.dialogue.reason}</p>}
      {matchedReceipt.context.table && <div>
        {matchedReceipt.context.table.candidates.length > 0 && <p>待试桌子变体：{matchedReceipt.context.table.candidates.map(row => row.name).join('、')}</p>}
        <ul>{matchedReceipt.context.table.options.map(option => <li key={option}>{option}</li>)}</ul>
      </div>}
      {matchedReceipt.audition.length > 1 && <label>试镜排序 <select aria-label="试镜排序" value={order}
        onChange={event => setOrder(event.currentTarget.value as CastingPreference)}>
        <option value="effect">综合效果</option><option value="appearance">外形优先</option>
        <option value="performance">表演优先</option><option value="effort">少返工</option>
      </select></label>}
      {rankAuditions(matchedReceipt.audition, order, matchedReceipt.input.stylePreference, selected.length)
        .map(({ row, supported, fixes, unknown, fit }) => <div key={row.characterId}>
        {row.candidateId && preview && <Button variant="secondary" disabled={disabled}
          onClick={() => preview(row.candidateId!)}>试播 {row.name}</Button>}
        <details open={matchedReceipt.audition.length === 1}>
        <summary>{row.name ?? '未找到候选'} · 已核接触 {supported}/{selected.length}
          {fixes > 0 && ' · 待修 ' + fixes}{unknown > 0 && ' · 未核 ' + unknown}
          {matchedReceipt.input.stylePreference && (fit.appearanceGaps ? ' · 造型词未全匹配' : ' · 造型词匹配')}</summary>
        {row.unavailable && <p>{row.unavailable}</p>}
        {row.evidence?.map(beat => <div key={beat.kind}>
          <p>{roles[beat.kind]} · 第 {frameIndexForTimeMs(beat.timeMs)} 帧 · {statusLabels[beat.status]}：{beat.reason}</p>
          {beat.layout && <p>场景占位约 {Math.round(beat.layout.bounds.right - beat.layout.bounds.left)} × {
            Math.round(beat.layout.bounds.bottom - beat.layout.bounds.top)}；{beat.layout.possibleOccluderLayerIds.length > 0
            ? '有前景对象可能遮挡，请看片。' : '同深度未发现前景边界相交。'}</p>}
        </div>)}
      </details></div>)}
    </>}
  </details>;
}
