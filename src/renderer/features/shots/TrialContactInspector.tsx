import { useMemo, useState } from 'react';
import type { Project, Shot } from '../../../domain';
import { animatedContactPoints } from '../../../domain/services/AnimatedContactComparisonService';
import { formatFootSupportLabel } from '../../../domain/services/FootContactAlignment';
import { contactRun, trialFootTimeline, type ContactCheck } from '../../../domain/scene/performanceReview';
import { frameTimeMs } from '../../../domain/timeline/frame-grid';
import { Button } from '../../ui';

interface Props { project: Project; shot: Shot; frame: number; label: string; seek(frame: number): void }
type Selection = { id: string; x: number; y: number };
type Mark = { label: string; id: string; point: ContactCheck['hand'] };
type Finding = 'hidden' | 'confirmed' | 'penetration';
const reasons = {
  'grip-marks': '握点吻合', 'wrong-owner': '错握 · 检查挂接对象', separation: '脱手 · 调整手或握点',
  unavailable: '未查', attachment: '已挂接', observed: '已核实握持', penetration: '穿模 · 调整前后景',
  'co-motion': '连续共动 · 推测握持', coincidence: '相交待核', 'no-contact-evidence': '接触待核',
};
const coordinate = (pos?: { x: number; y: number }) => pos ? Math.round(pos.x) + ', ' + Math.round(pos.y) : '—';
const velocity = (value?: number) => value === undefined ? '' : ' · ' + Math.round(value) + ' px/s';

function availablePoints({ project, shot }: Pick<Props, 'project' | 'shot'>, at: number) {
  const marks: Mark[] = shot.layers.flatMap(layer => (layer.contactMarks ?? []).filter(m => m.kind === 'grip')
    .map(mark => ({ label: layer.name + ' · ' + mark.name, id: layer.id + '/' + mark.id, point: { layerId: layer.id, markId: mark.id } })));
  for (const layer of shot.layers) {
    if (layer.id === shot.backgroundLayerId) continue;
    for (const part of animatedContactPoints(project, shot, layer.id, frameTimeMs(at, project.fps))) {
      const id = layer.id + '/' + part.partId;
      marks.push({ id, label: layer.name + ' · ' + part.label, point: { layerId: layer.id, partId: part.partId, x: 0.5, y: 0.5 } });
    }
  }
  return marks;
}

function resolve(mark: Mark | undefined, choice: Selection) {
  const ref = mark?.point;
  return !ref || 'markId' in ref ? ref : { ...ref, x: choice.x / 100, y: choice.y / 100 };
}

function ContactFields({ project, shot, frame, label, seek, at }: Props & { at: number }) {
  const marks = useMemo(() => availablePoints({ project, shot }, at), [project, shot, at]);
  const [selected, setSelected] = useState(() => ({
    hand: { id: marks[0]?.id ?? '', x: 50, y: 50 },
    prop: { id: marks.find(m => m.point.layerId !== marks[0]?.point.layerId)?.id ?? '', x: 50, y: 50 },
  }));
  const [first, setFirst] = useState(at);
  const [last, setLast] = useState(at);
  const [visible, setVisible] = useState(false);
  const [seen, setSeen] = useState<Record<number, Finding | undefined>>({});
  const [checked, setChecked] = useState(false);
  const points = useMemo(() => ({
    hand: resolve(marks.find(row => row.id === selected.hand.id), selected.hand),
    prop: resolve(marks.find(row => row.id === selected.prop.id), selected.prop),
  }), [marks, selected]);
  const { hand, prop } = points;
  const run = useMemo(() => {
    if (!checked || !hand || !prop) return [];
    const frames = Array.from({ length: last - first + 1 }, (_, i) => first + i);
    const list = (kind: Finding) => frames.filter(f => seen[f] === kind);
    return contactRun(project, shot, { first, last, hand, prop, visible: visible ? frames : [],
      hidden: list('hidden'), confirmed: list('confirmed'), penetration: list('penetration') });
  }, [project, shot, hand, prop, first, last, checked, seen, visible]);
  const current = run.find(r => r.frame === frame);
  const problem = run.find(r => r.status === 'conflict');
  function change(key: 'hand' | 'prop', data: Partial<Selection>) {
    setSelected({ ...selected, [key]: { ...selected[key], ...data } });
    setChecked(false); setSeen({}); setVisible(false);
  }
  if (!marks.length) return <output>无可用握点或分件，请逐帧复看。</output>;
  return <>
    {(['hand', 'prop'] as const).map(key => {
      const title = label + (key === 'hand' ? '手部' : '道具');
      const choice = selected[key], point = points[key];
      return <div className="genesis-trial-controls" key={key}>
        <select value={choice.id} aria-label={title} onChange={e => change(key, { id: e.currentTarget.value, x: 50, y: 50 })}>
          <option value="">选择{key === 'hand' ? '手部' : '道具'}</option>
          {marks.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
        {point && 'partId' in point && (['x','y'] as const).map(axis => <label key={axis}>{axis}
          <input aria-label={title + axis} type="number" min="0" max="100" value={choice[axis]}
            onChange={e => change(key, { [axis]: Math.min(100, Math.max(0, Number(e.currentTarget.value))) })}/>%
        </label>)}
        {current && <output>{coordinate(current[key])}{velocity(key === 'hand' ? current.handSpeed : current.propSpeed)}</output>}
      </div>;
    })}
    <div className="genesis-trial-controls">
      <Button variant="secondary" onClick={() => { setFirst(frame); setLast(Math.max(frame, last)); setChecked(false); setVisible(false); }}>起 {first + 1}</Button>
      <Button variant="secondary" onClick={() => { setLast(frame); setFirst(Math.min(frame, first)); setChecked(false); setVisible(false); }}>止 {last + 1}</Button>
      <label><input type="checkbox" checked={visible} onChange={e => setVisible(e.target.checked)}/>已看清这段</label>
      <Button variant="secondary" disabled={!hand || !prop || hand.layerId === prop.layerId}
        onClick={() => { setChecked(true); seek(first); }}>检查握点</Button>
      {problem && <Button variant="secondary" onClick={() => seek(problem.frame)}>{reasons[problem.reason]} · {problem.frame + 1}</Button>}
      {current && <>
        <select aria-label={label + '接触记录'} value={seen[frame] ?? ''} onChange={e =>
          setSeen({ ...seen, [frame]: (e.target.value || undefined) as Finding | undefined })}>
          <option value="">本帧观察</option>
          <option value="confirmed">已核握持</option>
          <option value="hidden">没看清</option>
          <option value="penetration">看到穿模</option>
        </select>
        <output>{reasons[current.reason]}{current.gap !== undefined && ' · ' + current.gap.toFixed(1) + ' px'}</output>
      </>}
    </div>
  </>;
}

const phases = { support: '支撑', 'heel-lift': '提踵', 'lift-off': '离地', passing: '摆动', landing: '落地', pause: '停步' };
const tags = ['关键动作已核','待修','缺段','未查','导演认可'];
export function TrialContactInspector(props: Props) {
  const { project, shot, frame, seek } = props;
  const [at, setAt] = useState<number>();
  const [notes, setNotes] = useState<Record<number, string[]>>({});
  const flags = notes[frame] ?? [];
  const pending = Object.entries(notes).find(([, row]) => row.includes('待修') || row.includes('缺段'));
  const timelines = useMemo(() => trialFootTimeline(shot, project.fps), [shot, project.fps]);
  return <>
    {timelines.map(line => {
      const status = line.at(frame);
      return <div key={line.layerId}>{shot.layers.find(layer => layer.id === line.layerId)?.name} · {formatFootSupportLabel(status)}
        {status.feet.map((foot, i) => <div key={i}>
          {foot.side === 'left' ? '左脚' : '右脚'} · {phases[foot.phase]}
          {' · 跟 ' + coordinate(foot.heel) + velocity(foot.heelSpeed) + ' · 掌 ' + coordinate(foot.forefoot) + velocity(foot.forefootSpeed)}
        </div>)}
      </div>;
    })}
    <details onToggle={e => { if (e.currentTarget.open && at === undefined) setAt(frame); }}>
      <summary>核对握持</summary>
      {at !== undefined && <ContactFields {...props} at={at}/>}
    </details>
    <details>
      <summary>本次试演标记{flags.length > 0 && ' · ' + flags.join('、')}</summary>
      <div className="genesis-trial-controls">
        {tags.map(tag => <label key={tag}><input type="checkbox" checked={flags.includes(tag)}
          onChange={e => setNotes({ ...notes, [frame]: e.target.checked ? [...flags, tag] : flags.filter(t => t !== tag) })}/>{tag}</label>)}
        {pending && <Button variant="secondary" onClick={() => seek(Number(pending[0]))}>首个待处理 · {Number(pending[0]) + 1}</Button>}
      </div>
    </details>
  </>;
}
