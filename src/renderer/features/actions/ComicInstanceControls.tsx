import { useState } from 'react';
import type { Project, Shot } from '../../../domain';
import { planComicInstanceEdit } from '../../../domain/actions/comic-instance';
import type { ComicInstanceEdit } from '../../../domain/models/comicInstance';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';

export function ComicInstanceControls({ project, shot, onPreview }: {
  project: Project; shot: Shot; onPreview?: (draft: Project, startMs: number) => void;
}) {
  const instances = (shot.timelineMarkers ?? []).filter(row => row.comicInstance?.shotId === shot.id);
  const [selected, setSelected] = useState('');
  const current = instances.find(row => row.id === selected);
  const [step, setStep] = useState('');
  const members = current?.comicInstance?.members.filter(row => row.proof && (row.kind === 'action' || row.kind === 'comic-controller')) ?? [];
  const member = members.find(row => row.stepId === step);
  const [kind, setKind] = useState<ComicInstanceEdit['operation']['kind']>('pause');
  const [value, setValue] = useState(2);
  const [error, setError] = useState('');
  const [report, setReport] = useState('');
  if (!instances.length) return null;
  const run = (apply: boolean) => {
    if (!current || !member) return;
    try {
      if (editorProjectStore.getEditingSnapshot()?.project !== project) throw new Error('工程已变化，请重新选择包袱。');
      const { project: next, ...receipt } = planComicInstanceEdit(project, {
        shotId: shot.id, instanceId: current.id, stepId: step,
        operation: kind === 'pause' ? { kind, deltaFrames: value } : kind === 'duration' ? { kind, frames: value } : { kind, value },
      });
      if (receipt.changed) {
        if (apply) editorProjectStore.editProject(() => next, '独立调整包袱拍');
        else onPreview?.(next, member.timeMs);
      }
      const labels = current.comicInstance!.members.filter(row => receipt.memberIds.includes(row.stepId)).map(row => row.label);
      setReport(receipt.changed ? `${apply ? '已调整' : '预览'}：${labels.join('、')}` : '未改变。');
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法调整此拍。'); setReport(''); }
  };
  return <details>
    <summary>已采纳包袱 · 独立调整</summary>
    <label>包袱<select value={selected} onChange={event => {
      setSelected(event.target.value); setStep(''); setReport(''); setError('');
    }}><option value="">选择本镜已采纳包袱</option>{instances.map(row =>
      <option key={row.id} value={row.id}>{row.name} · {row.timeMs} ms</option>)}</select></label>
    {current?.comicInstance?.members.some(row => !row.proof) && <p>部分成员来源不能核验，保留原内容。</p>}
    {current && <label>调整哪一拍<select value={step} onChange={event => {
      setStep(event.target.value); setKind('strength'); setValue(1); setReport(''); setError('');
    }}><option value="">选择实际动作</option>{members.map(row =>
      <option key={row.stepId} value={row.stepId}>{row.label} · {row.timeMs} ms</option>)}</select></label>}
    {member && <>
      <label>调整<select value={kind} onChange={event => {
        const next = event.target.value as typeof kind; setKind(next); setValue(next === 'strength' ? 1 : 2); setReport('');
      }}>
        {member.kind === 'action' && <option value="pause">停顿（同组拟音跟随）</option>}
        <option value="strength">力度</option><option value="duration">时长（帧）</option>
      </select></label>
      <label>{kind === 'pause' ? '增减帧' : kind === 'strength' ? '力度' : '目标帧数'}<input type="number" value={value}
        step={kind === 'strength' ? 0.1 : 1} onChange={event => { setValue(Number(event.target.value)); setReport(''); }} /></label>
      <Button type="button" variant="secondary" onClick={() => run(false)}>预演此拍</Button>
      <Button type="button" onClick={() => run(true)}>一次采纳</Button>
    </>}
    {report && <p role="status">{report}</p>}{error && <p role="alert">{error}</p>}
  </details>;
}
