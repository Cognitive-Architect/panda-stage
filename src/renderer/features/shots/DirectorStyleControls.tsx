import { useState } from 'react';
import type { Project } from '../../../domain';
import { DirectorStyleSchema, type ScriptDirection } from '../../../domain/models/directorStyle';
import { BUILTIN_DIRECTOR_STYLES, saveDirectorStyle } from '../../../domain/scene/director-style-pass';
import type { ScriptPerformancePlan } from '../../../domain/scene/scriptPerformancePlanner';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';

type Beat = NonNullable<ScriptDirection['beats']>[number];
export function DirectorStyleControls({ project, direction, change, plan, disabled }: {
  project: Project; direction: ScriptDirection | undefined; change: (direction: ScriptDirection | undefined) => void;
  plan: ScriptPerformancePlan | null; disabled: boolean;
}) {
  const styles = [...BUILTIN_DIRECTOR_STYLES, ...project.directorStyles ?? []];
  const [left, setLeft] = useState('restrained');
  const [right, setRight] = useState('exaggerated');
  const [ordinal, setOrdinal] = useState(1);
  const [kind, setKind] = useState<Beat['kind']>('punchline');
  const [note, setNote] = useState('');
  const [pauseMs, setPauseMs] = useState(300);
  const [custom, setCustom] = useState('');
  const [error, setError] = useState('');
  const options = styles.map(style => <option key={style.id} value={style.id}>{style.name}</option>);
  const selected = styles.find(row => row.id === direction?.styleId);
  const set = (id: string) => change(id ? { ...direction, styleId: id, alternateStyleId: id === right ? left : right } : undefined);
  return <details className="animation-key-selection">
    <summary>导演规则与候选排练</summary>
    <small>切换 A / B 预演实际画面和已匹配的声音；未确认不会写入镜头。</small>
    <div className="animation-curve-fields">
      <label>候选 A<select value={left} disabled={disabled} onChange={event => setLeft(event.target.value)}>{options}</select></label>
      <Button type="button" variant="secondary" disabled={disabled} onClick={() => set(left)}>看 A</Button>
      <label>候选 B<select value={right} disabled={disabled} onChange={event => setRight(event.target.value)}>{options}</select></label>
      <Button type="button" variant="secondary" disabled={disabled} onClick={() => set(right)}>看 B</Button>
      <Button type="button" variant="secondary" disabled={disabled || !direction} onClick={() => set('')}>还原原稿排练</Button>
    </div>
    {selected && <>
      <label><input type="checkbox" checked={direction?.keepTake ?? false} disabled={disabled}
        onChange={event => change({ ...direction, styleId: selected.id, keepTake: event.target.checked })} />确认时把另一版保留为镜头演法</label>
      <p role="status">当前：{selected.name} · 反应延迟 {selected.reactionMs} ms · 景别倍率 {selected.cameraZoom}</p>
      <div className="animation-curve-fields">
        <label>台词编号<input type="number" min={1} value={ordinal} disabled={disabled} onChange={event => setOrdinal(Number(event.target.value))} /></label>
        <label>意图<select value={kind} disabled={disabled} onChange={event => setKind(event.target.value as Beat['kind'])}>
          <option value="emotion">情绪</option><option value="conflict">冲突</option><option value="turn">转折</option>
          <option value="pause">停顿</option><option value="punchline">笑点</option>
        </select></label>
        <label>提示<input value={note} maxLength={240} disabled={disabled} onChange={event => setNote(event.target.value)} /></label>
        {kind === 'pause' && <label>停顿 (ms)<input type="number" min={0} max={3000} value={pauseMs} disabled={disabled}
          onChange={event => setPauseMs(Number(event.target.value))} /></label>}
        <Button type="button" variant="secondary" disabled={disabled || !Number.isSafeInteger(ordinal) || ordinal < 1}
          onClick={() => change({ ...direction, styleId: selected.id, beats: [...(direction?.beats ?? []).filter(row => row.ordinal !== ordinal),
            { ordinal, kind, ...(note.trim() ? { note: note.trim() } : {}), ...(kind === 'pause' ? { pauseMs } : {}) }],
          })}>标记这一句</Button>
      </div>
      {!!direction?.beats?.length && <ul>{direction.beats.map(row => <li key={row.ordinal}>
        第 {row.ordinal} 句 · {row.kind}{row.note ? ` · ${row.note}` : ''}
        <button type="button" disabled={disabled} onClick={() => change({ styleId: selected.id,
          beats: direction.beats?.filter(other => other.ordinal !== row.ordinal) })}>去掉</button>
      </li>)}</ul>}
      <Button type="button" variant="secondary" disabled={disabled} onClick={() => setCustom(JSON.stringify({ ...selected,
        id: crypto.randomUUID(), name: `${selected.name} 自定` }, null, 2))}>另存自定义规则</Button>
    </>}
    {custom && <form onSubmit={event => {
      event.preventDefault();
      try {
        const style = DirectorStyleSchema.parse(JSON.parse(custom));
        editorProjectStore.editProject(current => saveDirectorStyle(current, style), '保存自定义导演规则');
        set(style.id); setCustom(''); setError('');
      } catch (cause) { setError(cause instanceof Error ? cause.message : '保存规则失败。'); }
    }}>
      <label>规则参数<textarea rows={7} value={custom} disabled={disabled} onChange={event => setCustom(event.target.value)} /></label>
      <Button type="submit" disabled={disabled}>保存规则</Button>
      <Button type="button" variant="secondary" onClick={() => setCustom('')}>取消</Button>
    </form>}
    {plan?.direction && <ul>{plan.createdShotIds.flatMap(id => {
      const shot = plan.candidateProject?.shots.find(row => row.id === id);
      return shot ? [<li key={id}>{shot.name} · {shot.camera?.keys.length ?? 0} 个运镜键 · {shot.durationMs} ms
        {shot.direction?.continuityWarnings?.map(warning => <p key={warning}>{warning}</p>)}</li>] : [];
    })}</ul>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
