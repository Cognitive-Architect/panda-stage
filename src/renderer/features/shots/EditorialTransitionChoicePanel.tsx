import { useContext, useState } from 'react';
import type { EditorialSequence } from '../../../domain/models/editorialSequence';
import type { EditorialTransitionChoice, EditorialTransitionPlan, EditorialTransitionReceipt } from '../../../domain/models/editorialTransitionChoice';
import { commitEditorialTransitionChoice, discardEditorialTransitionReceipt, planEditorialTransitionChoice } from '../../../domain/services/EditorialTransitionChoiceService';
import { crosscutVoiceTrimImpact } from '../../../domain/services/EditorialVoiceGuard';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { useConfirmDialog } from '../../ui';
import { voiceTrimConfirmation } from './EditorialVoiceTrimControl';
import { GenesisScriptContext } from './GenesisScriptContext';

export function EditorialTransitionChoicePanel({ snapshot, sequence, disabled }: {
  snapshot: EditorProjectSnapshot; sequence: EditorialSequence; disabled: boolean;
}) {
  const actions = useContext(GenesisScriptContext);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const [incomingId, setIncoming] = useState('');
  const [kind, setKind] = useState<EditorialTransitionPlan['transition']['kind']>('dissolve');
  const [duration, setDuration] = useState(160);
  const [direction, setDirection] = useState<'left' | 'right'>('left');
  const [trigger, setTrigger] = useState<EditorialTransitionPlan['trigger']['kind']>('sound');
  const [note, setNote] = useState('');
  const [clipId, setClip] = useState('');
  const [assetId, setAsset] = useState('');
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [gain, setGain] = useState(1);
  const [fadeIn, setFadeIn] = useState(0);
  const [fadeOut, setFadeOut] = useState(0);
  const [candidate, setCandidate] = useState<{ source: EditorProjectSnapshot; plan: ReturnType<typeof planEditorialTransitionChoice> }>();
  const [notice, setNotice] = useState('');
  const project = snapshot.project;
  const index = sequence.occurrences.findIndex(row => row.id === incomingId);
  const clip = sequence.audioMix?.clips?.find(row => row.id === clipId);
  const asset = project.assets.find(row => row.id === assetId && row.kind === 'audio');
  const current = candidate?.source === snapshot ? candidate.plan : undefined;
  const invalidate = () => setCandidate(undefined);
  const guard = () => {
    if (disabled || editorProjectStore.getSnapshot() !== snapshot) throw new Error('工程已变化，请重新试剪。');
  };
  const report = (cause: unknown) => setNotice(cause instanceof Error ? cause.message : String(cause));
  const selectClip = (id: string) => {
    invalidate(); setClip(id);
    const row = sequence.audioMix?.clips?.find(item => item.id === id);
    if (row) { setStart(row.startMs); setEnd(row.endMs); setGain(row.gain); setFadeIn(row.fadeInMs ?? 0); setFadeOut(row.fadeOutMs ?? 0); }
  };
  const prepare = () => {
    try {
      guard(); invalidate(); setNotice('');
      const plan = planEditorialTransitionChoice(project, {
        sequenceId: sequence.id, outgoingId: sequence.occurrences[index - 1]!.id, incomingId,
        transition: { kind, durationMs: kind === 'cut' ? 0 : duration, ...(kind === 'wipe' && { direction }) },
        trigger: { kind: trigger, note },
        ...(clip || clipId === 'new' && asset ? { clip: { ...(clip ?? { id: crypto.randomUUID(), assetId: asset!.id,
          name: asset!.name, bus: 'effects' as const, offsetMs: 0 }), startMs: start, endMs: end, gain, fadeInMs: fadeIn, fadeOutMs: fadeOut } } : {}),
      });
      const view = editorialView(plan.project, sequence.id), first = editorialClock(view).spans[0];
      if (!first || !actions?.preview(view, first.shot.id, 'project', { width: view.width, height: view.height, fit: 'contain',
        startTimeMs: Math.max(0, plan.timing.startMs - 600), readOnlySource: project }))
        throw new Error('未能打开正式声画试剪，请关闭其他预览后重试。');
      setCandidate({ source: snapshot, plan });
    } catch (cause) { report(cause); }
  };
  const adopt = async (choice: EditorialTransitionChoice, reverse: boolean) => {
    try {
      guard(); setNotice('');
      if (choice.sequenceId !== sequence.id || choice.projectId !== project.id) throw new Error('此留档不属于当前作品序列。');
      const result = commitEditorialTransitionChoice(project, choice, reverse);
      const impact = crosscutVoiceTrimImpact(project, result.project, sequence.id);
      if (impact && !impact.canAccept) throw new Error(impact.message);
      if (impact && !await requestConfirm(voiceTrimConfirmation('裁切跨镜原声？', impact.message))) return;
      guard();
      editorProjectStore.editProject(() => result.project, reverse ? '撤回跨镜转场与声音' : '采用跨镜转场与声音');
      invalidate();
    } catch (cause) { report(cause); }
  };
  const discard = async (receipt: EditorialTransitionReceipt) => {
    try {
      guard();
      if (receipt.choice.sequenceId !== sequence.id) throw new Error('此留档不属于当前作品序列。');
      if (!await requestConfirm({ title: '移除这条声画留档？',
        description: '保留当前剪辑和混音，但此选择不再提供专用撤回、恢复及跨镜绑定保护。可立即用工程撤销恢复留档。',
        confirmLabel: '移除留档', danger: true })) return;
      guard();
      const next = discardEditorialTransitionReceipt(project, receipt);
      editorProjectStore.editProject(() => next, '移除跨镜声画留档（保留剪辑与混音）');
      invalidate(); setNotice('');
    } catch (cause) { report(cause); }
  };
  return <details><summary>跨镜转场与声音选择</summary>
    <fieldset disabled={disabled}>
      <label>相邻剪辑点<select value={incomingId} onChange={e => { setIncoming(e.target.value); invalidate(); }}>
        <option value="">选择相邻镜头</option>{sequence.occurrences.slice(1).map((row, i) => <option key={row.id} value={row.id}>
          第 {i + 1} → {i + 2} 镜 · {project.shots.find(shot => shot.id === row.shotId)?.name}</option>)}</select></label>
      <label>正式转场<select value={kind} onChange={e => { setKind(e.target.value as typeof kind); invalidate(); }}>
        <option value="cut">硬切</option><option value="fade">淡出淡入</option><option value="dissolve">叠化</option>
        <option value="flash">闪白</option><option value="wipe">擦除</option></select></label>
      {kind !== 'cut' && <label>转场时长（ms）<input type="number" min={0} max={30000} value={duration}
        onChange={e => { setDuration(e.target.valueAsNumber); invalidate(); }}/></label>}
      {kind === 'wipe' && <label>转场擦除方向<select value={direction} onChange={e => { setDirection(e.target.value as typeof direction); invalidate(); }}>
        <option value="left">从左到右</option><option value="right">从右到左</option></select></label>}
      <label>转场依据<select value={trigger} onChange={e => { setTrigger(e.target.value as typeof trigger); invalidate(); }}>
        <option value="sound">声音</option><option value="shape">形状</option><option value="meaning">意义</option><option value="object">物体</option></select></label>
      <label>选择理由<input value={note} maxLength={160} onChange={e => { setNote(e.target.value); invalidate(); }}/></label>
      <label>绑定混音轨<select value={clipId} onChange={e => selectClip(e.target.value)}>
        <option value="">只改画面；不修改声音</option><option value="new">新增单条跨镜音效</option>
        {sequence.audioMix?.clips?.map(row => <option key={row.id} value={row.id}>{row.name} · {row.startMs}–{row.endMs}ms</option>)}</select></label>
      {clipId === 'new' && <label>新增音效源<select value={assetId} onChange={e => { setAsset(e.target.value); invalidate(); }}>
        <option value="">选择工程音频</option>{project.assets.filter(row => row.kind === 'audio').map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}
      {(clip || clipId === 'new') && <>{([
        ['跨镜音轨入点', start, setStart], ['跨镜音轨出点', end, setEnd], ['跨镜音轨音量', gain, setGain],
        ['跨镜音轨淡入', fadeIn, setFadeIn], ['跨镜音轨淡出', fadeOut, setFadeOut],
      ] as const).map(([label, value, set]) => <label key={label}>{label}<input type="number" min={0} step={label.endsWith('音量') ? .05 : 1}
        value={value} onChange={e => { set(e.target.valueAsNumber); invalidate(); }}/></label>)}</>}
      <button type="button" disabled={!actions || index < 1 || !note.trim() || !!clipId && !clip && !(clipId === 'new' && asset)}
        onClick={prepare}>试剪声画选择</button>
      {current && <><p>试剪剪辑点 {current.timing.startMs}–{current.timing.endMs}ms · 重叠 {current.timing.transitionMs}ms；{current.timing.audio ? `所选音轨 ${current.timing.audio.name} · ${current.timing.audio.startMs}–${current.timing.audio.endMs}ms` : '声音不改'}</p>
        <button type="button" onClick={() => void adopt(current.choice, false)}>采用声画选择</button>
        <button type="button" onClick={invalidate}>取消声画选择</button></>}
      {!sequence.transitionChoices?.length && <p>当前序列无声画选择留档；已有或复制来的剪辑、混音仍可正常编辑。</p>}
      {sequence.transitionChoices?.map((row, i) => <p key={i}>留档 {i + 1} · {row.choice.trigger.note} · {row.applied ? '已采用' : '已撤回'}
        <button type="button" onClick={() => void adopt(row.choice, row.applied)}>{row.applied ? '撤回此声画选择' : '恢复此声画选择'}</button>
        <button type="button" onClick={() => void discard(row)}>移除声画留档</button></p>)}
      {notice && <p role="alert">{notice}</p>}
    </fieldset>{confirmDialog}</details>;
}
