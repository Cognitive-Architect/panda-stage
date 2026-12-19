import { useContext, useState } from 'react';
import type { EditorialSequence } from '../../../domain/models/editorialSequence';
import { VerticalCueKindSchema, type VerticalCutRequest } from '../../../domain/models/verticalCut';
import { forkVerticalCut, planVerticalInsert, removeVerticalInsert, verticalCutPreview } from '../../../domain/services/VerticalCutService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button, useConfirmDialog } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';

type Candidate = ReturnType<typeof forkVerticalCut> | ReturnType<typeof planVerticalInsert>;
const kinds = { hand: '手', expression: '表情', prop: '道具', subtitle: '字幕' } as const;
const evidence = {
  'authored-region-inside': '标记区域在画幅内', 'authored-region-clipped': '标记区域被裁',
  'caption-present-layout-unverified': '有正式字幕；排版需看预览', 'no-timed-caption': '此处无字幕排程',
  'stale-authored-region': '源帧或素材已变更，旧标记待复查', 'unverified-visual-source': '无法核对画面依赖版本', unverified: '未查',
};
const blank: VerticalCutRequest['before'] = { direction: 'unverified', eyeline: 'unverified', inOut: 'unverified' };

export function VerticalCutPanel({ snapshot, sequence, disabled }: {
  snapshot: EditorProjectSnapshot; sequence: EditorialSequence; disabled: boolean;
}) {
  const view = useContext(GenesisScriptContext);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const [cut, setCut] = useState('');
  const [fit, setFit] = useState<VerticalCutRequest['framing']['fit']>('cover');
  const [position, setPosition] = useState(.5);
  const [intent, setIntent] = useState<VerticalCutRequest['intent']>('ordinary');
  const [before, setBefore] = useState(blank), [after, setAfter] = useState(blank);
  const [cues, setCues] = useState<VerticalCutRequest['cues']>([]);
  const [mark, setMark] = useState<VerticalCutRequest['cues'][number]>({ side: 'before', kind: 'hand', box: { x: .45, y: .4, width: .1, height: .1 } });
  const [insertShot, setInsertShot] = useState('');
  const [insertLength, setInsertLength] = useState(600);
  const [reason, setReason] = useState('');
  const [saved, setSaved] = useState<{ now: EditorProjectSnapshot; plan: Candidate }>();
  const [error, setError] = useState('');
  const project = snapshot.project;
  const selected = sequence.occurrences.findIndex(row => row.id === cut);
  const receipt = sequence.verticalCut;
  const draft = saved?.now === snapshot ? saved.plan : undefined;
  const reset = () => { setSaved(undefined); setError(''); };
  function guard(step: () => void) {
    try {
      if (disabled || editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程或播放状态已变更，请重新检查。');
      setError(''); step();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  function preview(candidate: SnapshotOrProject, sequenceId: string, portrait: boolean) {
    const projection = verticalCutPreview(candidate, sequenceId, portrait);
    if (!view?.preview(projection.project, projection.shotId, 'project', projection.geometry)) throw new Error('不能打开正式预览；请先关闭其他预览。');
  }
  type SnapshotOrProject = EditorProjectSnapshot['project'];
  function stage(plan: Candidate) {
    preview(plan.project, plan.sequenceId, true);
    setSaved({ now: snapshot, plan });
  }
  const labelFor = (id: string) => project.shots.find(row => row.id === id)?.name ?? '镜头';
  const audit = draft?.audit ?? (receipt && (() => {
    try { return verticalCutPreview(project, sequence.id, true).audit; }
    catch { return undefined; }
  })());
  return <details><summary>{receipt ? '竖屏切口复核与补镜' : '另排竖屏 · 核对一个切口'}</summary>
    <fieldset disabled={disabled}>
      {!receipt ? <>
        <label>切口<select value={cut} onChange={event => { setCut(event.target.value); reset(); }}>
          <option value="">选择一处</option>{sequence.occurrences.slice(0, -1).map((row, i) =>
            <option key={row.id} value={row.id}>{labelFor(row.shotId)} → {labelFor(sequence.occurrences[i + 1]!.shotId)}</option>)}
        </select></label>
        <label>处理<select value={intent} onChange={event => { setIntent(event.target.value as typeof intent); reset(); }}>
          <option value="ordinary">核对衔接</option><option value="preserve-axis-break">保留故意越轴</option><option value="preserve-jump-cut">保留故意跳切</option>
        </select></label>
        <label>画幅<select value={fit} onChange={event => { setFit(event.target.value as typeof fit); reset(); }}>
          <option value="cover">铺满竖屏（裁切）</option><option value="contain">保全画面（留边）</option>
        </select></label>
        {fit === 'cover' && <label>横向裁切位置<input aria-label="横向裁切位置" type="range" min={0} max={1} step={.01} value={position}
          onChange={event => { setPosition(Number(event.target.value)); reset(); }} /></label>}
        <details><summary>标记需保留的画面范围</summary>
          <p>以原横屏画面为准，使用 0–1 的图框坐标；没标记就显示未查，不当作可见。</p>
          <label>切口侧<select value={mark.side} onChange={event => setMark({ ...mark, side: event.target.value as typeof mark.side })}>
            <option value="before">切前</option><option value="after">切后</option>
          </select></label>
          <label>关注<select value={mark.kind} onChange={event => setMark({ ...mark, kind: event.target.value as typeof mark.kind })}>
            {VerticalCueKindSchema.options.filter(item => item !== 'subtitle').map(item => <option value={item} key={item}>{kinds[item]}</option>)}
          </select></label>
          {(['x', 'y', 'width', 'height'] as const).map(key => <label key={key}>{key}<input type="number" min={0} max={1} step={.01}
            value={mark.box[key]} onChange={event => setMark({ ...mark, box: { ...mark.box, [key]: Number(event.target.value) } })} /></label>)}
          <Button variant="secondary" disabled={cues.length >= 32} onClick={() => { setCues([...cues, mark]); reset(); }}>加入范围</Button>
          {cues.map((row, index) => <Button variant="secondary" key={index} onClick={() => { setCues(cues.filter((_, i) => i !== index)); reset(); }}>
            移除{row.side === 'before' ? '切前' : '切后'}{kinds[row.kind]} #{index + 1}
          </Button>)}
        </details>
        <details><summary>记录两侧的动作与道具</summary>
          {([[before, setBefore, '切前'], [after, setAfter, '切后']] as const).map(([row, set, label]) => <fieldset key={label}>
            <legend>{label}</legend>
            {(['direction', 'eyeline'] as const).map(key => <label key={key}>{key === 'direction' ? '移动方向' : '视线'}<select value={row[key]} onChange={event => {
              set({ ...row, [key]: event.target.value as typeof row.direction }); reset();
            }}><option value="unverified">未查</option><option value="left">左</option><option value="right">右</option><option value="center">正中</option></select></label>)}
            <label>出入画<select value={row.inOut} onChange={event => { set({ ...row, inOut: event.target.value as typeof row.inOut }); reset(); }}>
              <option value="unverified">未查</option><option value="enters">入画</option><option value="leaves">出画</option><option value="holds">仍在</option>
            </select></label>
            <label>动作阶段<input maxLength={80} value={row.stage ?? ''} onChange={event => { set({ ...row, stage: event.target.value }); reset(); }} /></label>
            <label>道具状态<input maxLength={80} value={row.prop ?? ''} onChange={event => { set({ ...row, prop: event.target.value }); reset(); }} /></label>
          </fieldset>)}
        </details>
        <Button variant="secondary" disabled={selected < 0 || !view} onClick={() => guard(() => stage(forkVerticalCut(project, {
          sourceSequenceId: sequence.id, leftId: sequence.occurrences[selected]!.id, rightId: sequence.occurrences[selected + 1]!.id,
          name: sequence.name.slice(0, 100) + ' · 竖屏', framing: { fit, cropPosition: position, subtitleAnchorY: .85 },
          intent, before, after, cues,
        })))}>试播竖屏切口</Button>
      </> : <>
        <Button variant="secondary" disabled={!view} onClick={() => guard(() => preview(project, sequence.id, false))}>回看原横屏</Button>
        <Button variant="secondary" disabled={!view} onClick={() => guard(() => preview(project, sequence.id, true))}>回看竖屏上下文</Button>
        {receipt.insert ? <>
          <p>已补一镜：{receipt.insert.clarifies}</p>
          <Button variant="secondary" onClick={async () => {
            const ok = await requestConfirm({ title: '仅撤回这条补镜', description: '保留原横屏、竖屏取景及其他编辑。', confirmLabel: '撤回补镜' });
            if (ok) guard(() => editorProjectStore.updateProject(removeVerticalInsert(project, sequence.id, receipt.insert!.occurrenceId), '仅撤回竖屏补镜'));
          }}>仅撤回该补镜</Button>
        </> : receipt.intent === 'ordinary' ? <details><summary>只补一镜</summary>
          <label>现有补镜<select value={insertShot} onChange={event => { setInsertShot(event.target.value); reset(); }}>
            <option value="">不补</option>{project.shots.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select></label>
          <label>取镜头开头（ms）<input type="number" value={insertLength} min={1} max={8000} onChange={event => { setInsertLength(Number(event.target.value)); reset(); }} /></label>
          <label>只澄清什么<input maxLength={160} value={reason} onChange={event => { setReason(event.target.value); reset(); }} /></label>
          <Button variant="secondary" disabled={!insertShot || reason.trim().length < 3 || !view} onClick={() => guard(() => stage(planVerticalInsert(project, {
            sequenceId: sequence.id, shotId: insertShot, sourceInMs: 0, sourceOutMs: insertLength, clarifies: reason, approved: true,
          })))}>试播一镜及前后文</Button>
        </details> : <p>已明确保留此跳切或越轴，不自动补镜。</p>}
      </>}
      {draft?.audit.cutsProtectedRegion && <p role="status">裁切挡住了需保留的范围；调整位置或切换完整画面。</p>}
      {draft && <Button disabled={draft.audit.cutsProtectedRegion} onClick={() => guard(() => {
        if (draft.audit.cutsProtectedRegion) return;
        editorProjectStore.updateProject(draft.project, receipt ? '加入获准的竖屏补镜' : '另存竖屏序列');
        reset();
      })}>{receipt ? '采纳这条补镜' : '保留为独立竖屏序列'}</Button>}
      {audit && <ul aria-label="画幅证据">{audit.regions.map(row => <li key={row.side + row.kind}>
        {row.side === 'before' ? '切前' : '切后'} · {kinds[row.kind]}：{evidence[row.evidence]}
      </li>)}</ul>}
    </fieldset>
    {error && <span role="alert">{error}</span>}
    {confirmDialog}
  </details>;
}
