import { useContext, useState } from 'react';
import type { EditorialSequence } from '../../../domain/models/editorialSequence';
import { EditorialCueRetimeBatchSchema, type EditorialCueRetimeBatch } from '../../../domain/models/editorialCueRetimeBatch';
import { planEditorialCueRetimeBatch } from '../../../domain/services/EditorialCueRetimeService';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { GenesisScriptContext } from './GenesisScriptContext';

type Policy = 'inherit' | 'follow' | 'lock' | 'detach';
type Step = { occurrenceId: string; cueId: string; delta: string; audio: Record<string, Policy> };
type Protection = { start: string; end: string; reason: NonNullable<EditorialCueRetimeBatch['protectedFrames']>[number]['reason'] };
const protectionLabels = { 'approved-cut': '认可切点', 'original-voice': '原声', support: '支撑／落脚', 'manual-edit': '手修' };
const timingLabels = { follow: '跟随', lock: '固定', detach: '解绑', inherit: '沿用原关联' };

export function EditorialCueRetimeBatchPanel({ snapshot, sequence, disabled }: {
  snapshot: EditorProjectSnapshot; sequence: EditorialSequence; disabled: boolean;
}) {
  const bridge = useContext(GenesisScriptContext);
  const spans = editorialClock(editorialView(snapshot.project, sequence.id)).spans;
  const [steps, setSteps] = useState<Step[]>([
    { occurrenceId: '', cueId: '', delta: '2', audio: {} },
    { occurrenceId: '', cueId: '', delta: '3', audio: {} },
  ]);
  const [protections, setProtections] = useState<Protection[]>([]);
  const [draft, setDraft] = useState<{ snapshot: EditorProjectSnapshot; input: EditorialCueRetimeBatch;
    plan: ReturnType<typeof planEditorialCueRetimeBatch> }>();
  const [cap, setCap] = useState('1');
  const [notice, setNotice] = useState('');
  const actual = draft?.snapshot === snapshot ? draft : undefined;
  const result = actual?.plan.receipt;
  const alternative = actual?.plan.alternative;
  const option = result?.status === 'blocked' ? result.conflict.secondaryOption : undefined;
  const clear = () => { setDraft(undefined); setNotice(''); };
  const patchStep = (index: number, patch: Partial<Step>) => {
    setSteps(rows => rows.map((row, i) => i === index ? { ...row, ...patch } : row));
    clear();
  };
  function run(task: () => void) {
    if (disabled) return;
    try {
      if (editorProjectStore.getSnapshot() !== snapshot) throw Error('工程已变化，请重新核对。');
      task(); setNotice('');
    } catch (error) { setNotice(error instanceof Error ? error.message : '未改变工程。'); }
  }
  function inspect(input: EditorialCueRetimeBatch) {
    const plan = planEditorialCueRetimeBatch(snapshot.project, input);
    setDraft({ snapshot, input, plan });
    if (plan.receipt.status === 'blocked' && plan.receipt.conflict.secondaryOption)
      setCap(String(plan.receipt.conflict.secondaryOption.trimFrames));
  }
  const number = (text: string) => text.trim() ? Number(text) : NaN;
  const parsed = EditorialCueRetimeBatchSchema.safeParse({ sequenceId: sequence.id,
    steps: steps.map(step => ({
      occurrenceId: step.occurrenceId, cueId: step.cueId, deltaFrames: number(step.delta),
      ...(Object.values(step.audio).some(mode => mode !== 'inherit') && { audioPolicy: Object.entries(step.audio).flatMap(([clipId, mode]) =>
        mode === 'inherit' ? [] : [{ clipId, mode }]) }),
    })),
    protectedFrames: protections.map(row => ({ reason: row.reason, startFrame: number(row.start), endFrame: number(row.end) })),
  });
  return <details><summary>双接点节奏 · 原停顿优先</summary>
    <fieldset disabled={disabled}>
      <p>先在原停顿内尝试完整偏移，绝不自动挤压其他演出。只对可核对的独立次要位移另行授权让时；原声、支撑和认可切点可列入保护区。</p>
      {steps.map((step, index) => {
        const span = spans.find(row => row.occurrence?.id === step.occurrenceId);
        const cue = span?.shot.effectCues?.find(row => row.id === step.cueId);
        return <fieldset key={index}><legend>接点 {index + 1}</legend>
          <label>指定出镜<select value={step.occurrenceId} onChange={event => patchStep(index, { occurrenceId: event.target.value, cueId: '', audio: {} })}>
            <option value="">选择出镜</option>{spans.map(row => <option key={row.occurrence?.id} value={row.occurrence?.id}>第 {row.index + 1} 段 · {row.shot.name}</option>)}
          </select></label>
          <label>指定接点<select value={step.cueId} onChange={event => patchStep(index, { cueId: event.target.value, audio: {} })}>
            <option value="">选择接点</option>{span?.shot.effectCues?.map(row => <option key={row.id} value={row.id}>{row.name} · {row.lastDriverMs} ms</option>)}
          </select></label>
          <label>成片帧偏移<input type="number" min={-240} max={240} value={step.delta} onChange={event => patchStep(index, { delta: event.target.value })} /></label>
          {cue?.audioClipIds.map(id => {
            const clip = span?.shot.audioClips.find(row => row.id === id);
            if (!clip) return null;
            const voice = clip.role === 'dialogue' || span?.shot.dialogues.some(row => row.audioClipId === id);
            return <label key={id}>{clip.name} · {cue.lockedAudioClipIds?.includes(id) ? '原固定' : '原跟随'}
              <select value={step.audio[id] ?? 'inherit'} onChange={event => patchStep(index, { audio: { ...step.audio, [id]: event.target.value as Policy } })}>
                {(Object.keys(timingLabels) as Policy[]).filter(mode => !voice || mode !== 'follow').map(mode => <option key={mode} value={mode}>{timingLabels[mode]}</option>)}
              </select>
            </label>;
          })}
        </fieldset>;
      })}
      <fieldset><legend>先核导演保护范围（成片半开帧区间）</legend>
        {protections.map((row, index) => <div key={index}>
          <label>保护原因<select value={row.reason} onChange={event => { setProtections(items => items.map((item, i) => i === index ? { ...item, reason: event.target.value as Protection['reason'] } : item)); clear(); }}>
            {Object.entries(protectionLabels).map(([reason, label]) => <option key={reason} value={reason}>{label}</option>)}
          </select></label>
          <label>起始帧<input type="number" min={0} value={row.start} onChange={event => { setProtections(items => items.map((item, i) => i === index ? { ...item, start: event.target.value } : item)); clear(); }} /></label>
          <label>结束帧（不含）<input type="number" min={1} value={row.end} onChange={event => { setProtections(items => items.map((item, i) => i === index ? { ...item, end: event.target.value } : item)); clear(); }} /></label>
          <Button variant="secondary" onClick={() => { setProtections(items => items.filter((_, i) => i !== index)); clear(); }}>移除此保护区</Button>
        </div>)}
        <Button variant="secondary" disabled={protections.length >= 24} onClick={() => { setProtections(items => [...items, { start: '', end: '', reason: 'approved-cut' }]); clear(); }}>添加保护区</Button>
      </fieldset>
      <Button disabled={!parsed.success} onClick={() => run(() => { setDraft(undefined); if (parsed.success) inspect(parsed.data); })}>先核对原停顿</Button>
      {result && <>
        {result.status === 'blocked' ? <p role="status">第 {result.conflict.step} 项冲突：{result.conflict.message}
          {result.conflict.protectedFrame && ' · ' + protectionLabels[result.conflict.protectedFrame.reason] + ' F' + result.conflict.protectedFrame.startFrame + '–' + result.conflict.protectedFrame.endFrame}
        </p> : <><p>完整候选就绪，正式工程未改动。</p>
          {result.steps.map((row, index) => <div key={index}>
            <p>F{row.fromFrame} → F{row.toFrame} · {row.secondaryCompression ? '已获准次要动作让时 ' + row.secondaryCompression.trimFrames + ' 帧' : '原停顿／无缩短'}</p>
            {row.secondaryCompression && <p>次要位移 {row.secondaryCompression.fromStartMs} → {row.secondaryCompression.toStartMs} ms，结尾保持 {row.secondaryCompression.endMs} ms。</p>}
            <p>{[...row.following.map(item => item.label + ' 跟随'), ...row.fixed.map(item => item.label + ' 固定'),
              ...(row.audioDecisions?.filter(item => item.mode === 'detach').map(item => item.label + ' 解绑') ?? [])].join('；')}</p>
          </div>)}</>}
        {actual && option && result.status === 'blocked' && <>
          <p>仅可另行核对次要位移（{spans.find(span => span.occurrence?.id === result.conflict.occurrenceId)?.shot.layers.find(layer => layer.id === option.layerId)?.name}）:
            {option.fromStartMs} → {option.toStartMs} ms，原结束 {option.endMs} ms，需让时 {option.trimFrames} 帧。</p>
          <label>同意最多让出帧数<input type="number" min={1} max={24} value={cap} onChange={event => setCap(event.target.value)} /></label>
          <Button disabled={!Number.isInteger(number(cap)) || number(cap) < option.trimFrames || number(cap) > 24} onClick={() => run(() => inspect({
            ...actual.input, steps: actual.input.steps.map((step, i) => i !== result.conflict.step - 1 ? step : {
              ...step, secondary: { eventId: option.eventId, expectedEventDigest: option.expectedEventDigest, maxTrimFrames: number(cap) },
            }),
          }))}>只授权此项次要位移让时并重新核对</Button>
        </>}
        {result.status === 'blocked' && <p>{alternative ? (
          alternative.receipt.kind === 'reduced-shift'
            ? `带声备选：第 ${alternative.receipt.requestedStep} 项由 ${alternative.receipt.originalDeltaFrames} 帧改为 ${alternative.receipt.acceptedDeltaFrames} 帧，其他请求与保护区不变。`
            : alternative.receipt.kind === 'retain-occurrence'
              ? `带声备选：第 ${alternative.receipt.requestedStep} 项出镜原样保留，其他已核对请求不变。`
              : `带声备选：第 ${alternative.receipt.requestedStep} 项保持原接点与关联声，其余请求重新核对。`
        ) : '未找到可核对的安全带声备选，原版保留。'}</p>}
        {actual && bridge && (['original', 'candidate', ...(alternative ? ['alternative' as const] : [])] as const).map(mode => <Button variant="secondary" key={mode} disabled={mode === 'candidate' && result.status !== 'ready'}
          onClick={() => run(() => {
            const source = mode === 'candidate' ? actual.plan.project : mode === 'alternative' ? alternative?.project : snapshot.project;
            if (!source) throw Error('带声备选不可用。');
            const view = editorialView(source, sequence.id);
            const previewSteps = mode === 'alternative' ? alternative?.receipt.steps : result.status === 'ready' ? result.steps : undefined;
            const first = editorialClock(view).spans[0];
            if (!first || !bridge.preview(view, first.shot.id, 'project', { width: view.width, height: view.height, fit: 'contain',
              startTimeMs: previewSteps?.length ? Math.max(0, Math.min(...previewSteps.map(step => Math.min(step.fromFrame, step.toFrame))) * 1000 / result.fps - 600)
                : result.status === 'blocked' ? Math.max(0, (spans.find(row => row.occurrence?.id === result.conflict.occurrenceId)?.startMs ?? 0) - 600) : 0 })) throw Error('请先关闭其他预览。');
          })}>{mode === 'original' ? '跨镜试播原版' : mode === 'alternative' ? '跨镜试播带声备选' : '跨镜试播完整候选'}</Button>)}
        {actual && <Button disabled={result.status !== 'ready'} onClick={() => run(() => {
          if (result.status !== 'ready') return;
          editorProjectStore.editProject(() => actual.plan.project, '一次采纳整段接点改时'); clear();
        })}>一次采纳完整候选</Button>}
        {alternative && <Button onClick={() => run(() => {
          editorProjectStore.editProject(() => alternative.project, '一次采纳带声折中演法'); clear();
        })}>一次采纳带声备选</Button>}
        <Button variant="secondary" onClick={clear}>取消双接点改时</Button>
      </>}
    </fieldset>
    {notice && <p role="alert">{notice}</p>}
  </details>;
}
