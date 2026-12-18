import { useState } from 'react';
import {
  planDialogueVoiceSplice,
  type DialogueVoiceSpliceInput, type DialogueVoiceSpliceMode,
} from '../../../domain/services/DialogueVoiceSplice';
import type { AudioAsset, Dialogue, Project, Shot } from '../../../domain/models';
import { prepareVerifiedDialogueSplice } from '../../shell/desktopAutomationDialogueSplice';
import { ProductPreviewOverlay } from '../../shell/ProductPreviewOverlay';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

type Plan = ReturnType<typeof planDialogueVoiceSplice>;
type Audition = { project: Project; startMs: number; endMs: number; mode: 'original' | DialogueVoiceSpliceMode };
const modes = { original: '原录音', fixed: '固定总长', ripple: '仅本句顺延' };

export function DialogueVoiceSpliceControls({ snapshot, shot, dialogue }: {
  snapshot: EditorProjectSnapshot; shot: Shot; dialogue: Dialogue;
}) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [startMs, setStart] = useState('');
  const [endMs, setEnd] = useState('');
  const [assetId, setAsset] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [silenceStart, setSilenceStart] = useState('');
  const [silenceEnd, setSilenceEnd] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<Plan>();
  const [audition, setAudition] = useState<Audition>();
  const clip = shot.audioClips.find(row => row.id === dialogue.audioClipId);
  const receipt = dialogue.voiceSplice;
  const localAudio = snapshot.project.assets.filter((row): row is AudioAsset => row.kind === 'audio' && !!row.sha256 && !!row.durationMs && row.metadata?.status !== 'error');
  const live = () => editorProjectStore.getSnapshot() === snapshot;
  const report = (work: () => void) => {
    setError('');
    try {
      if (!live()) throw new Error('工程或镜头已切换，请重新选择。');
      work();
    } catch (problem) { setError(problem instanceof Error ? problem.message : '局部换录失败。'); }
  };
  const reset = (change: (value: string) => void, value: string) => {
    change(value); setPlan(undefined); setAudition(undefined); setError('');
  };
  const number = (current: string, fallback: number | undefined) => current ? Number(current) : fallback ?? -1;
  function compare() {
    report(() => {
      if (!clip || !startMs || !endMs) throw new Error('请输入原录音内目标区间。');
      if (!!silenceStart !== !!silenceEnd) throw new Error('请填写完整的保护静默起止。');
      const selection: DialogueVoiceSpliceInput = { shotId: shot.id, dialogueId: dialogue.id,
        label, selected: { startMs: Number(startMs), endMs: Number(endMs) },
        replacement: { assetId, startMs: number(from, 0), endMs: number(to, localAudio.find(row => row.id === assetId)?.durationMs) },
        ...(silenceStart ? { protectedSilences: [{ startMs: Number(silenceStart), endMs: Number(silenceEnd) }] } : {}),
      };
      setPlan(planDialogueVoiceSplice(snapshot.project, selection));
    });
  }
  const performVerified = (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError('');
    void work().catch(problem => setError(problem instanceof Error ? problem.message : '录音校验失败。'))
      .finally(() => setBusy(false));
  };
  function tryMode(mode: Audition['mode']) {
    performVerified(async () => {
      if (mode === 'original') {
        const project = await prepareVerifiedDialogueSplice(snapshot, { kind: 'original', shotId: shot.id, dialogueId: dialogue.id },
          window.pandaStage.assets, live);
        if (!live()) return;
        const source = receipt?.original ?? clip;
        if (source) setAudition({ project, mode, startMs: source.startMs, endMs: source.endMs });
        return;
      }
      if (!plan) return;
      const choice = plan.choices.find(row => row.mode === mode);
      const draft = await prepareVerifiedDialogueSplice(snapshot, { kind: 'apply', input: plan.input, mode }, window.pandaStage.assets, live);
      if (!live()) return;
      const last = choice?.parts.at(-1);
      if (last) setAudition({ project: draft, mode, startMs: plan.original.startMs, endMs: Math.max(plan.original.endMs, last.endMs) });
    });
  }
  const field = (labelText: string, value: string, update: (value: string) => void) =>
    <label>{labelText}<input type="number" min={0} step={1} value={value} onChange={e => reset(update, e.currentTarget.value)} /></label>;
  return <details onToggle={event => {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open) setAudition(undefined);
  }}>
    <summary>局部换录与原速比较</summary>
    {open && <>
      <p>只用已导入的本地录音。不会生成新声音，也不改原音频文件；请手工圈选字词、呼吸或反应的时间。</p>
      <button type="button" disabled={busy} onClick={() => tryMode('original')}>试听原录音</button>
      {receipt ? <>
        <p>已采用：{receipt.label} · {modes[receipt.mode]}。替换段可在「生成口型」按实录重算。手修不变。</p>
        <button type="button" disabled={busy} onClick={() => performVerified(async () => {
          const next = await prepareVerifiedDialogueSplice(snapshot, { kind: 'restore', shotId: shot.id, dialogueId: dialogue.id },
            window.pandaStage.assets, live);
          if (live()) editorProjectStore.updateProject(next, '撤回局部换录');
        })}>恢复原录音</button>
      </> : <>
        <label>这段的字词或动作<input maxLength={128} value={label} onChange={e => reset(setLabel, e.currentTarget.value)} /></label>
        <p>原录音范围：{clip?.startMs}–{clip?.endMs} ms（镜头时间）。</p>
        {field('原声替换起点（ms）', startMs, setStart)}
        {field('原声替换终点（ms）', endMs, setEnd)}
        <label>替录素材<select value={assetId} onChange={e => reset(setAsset, e.currentTarget.value)}>
          <option value="">选已导入录音</option>{localAudio.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        {field('替录来源起点（ms，默认 0）', from, setFrom)}
        {field('替录来源终点（ms，默认文件末尾）', to, setTo)}
        {field('保护静默起点（可选，ms）', silenceStart, setSilenceStart)}
        {field('保护静默终点（可选，ms）', silenceEnd, setSilenceEnd)}
        <button type="button" onClick={compare}>比较两版与影响</button>
        {plan?.choices.map(choice => <section key={choice.mode} aria-label={modes[choice.mode]}>
          <h4>{modes[choice.mode]}</h4>
          <p>录音长度变化 {choice.durationDeltaMs} ms。同速试听；{choice.sourceTrimmedMs > 0 ?
            `替录超出 ${choice.sourceTrimmedMs} ms，会截去结尾；` : ''}{choice.insertedSilenceMs > 0 ?
            `原时段保留 ${choice.insertedSilenceMs} ms 静默；` : ''}{choice.changes.captions}</p>
          <p>{choice.changes.listener}；{choice.changes.camera}；{choice.changes.music}；{choice.changes.effects}。</p>
          {choice.blockers.map(text => <p key={text}>{text}</p>)}
          <button type="button" disabled={busy || !choice.canApply} onClick={() => tryMode(choice.mode)}>试听{modes[choice.mode]}</button>
          <button type="button" disabled={busy || !choice.canApply} onClick={() => performVerified(async () => {
            const next = await prepareVerifiedDialogueSplice(snapshot, { kind: 'apply', input: plan.input, mode: choice.mode },
              window.pandaStage.assets, live);
            if (live()) editorProjectStore.updateProject(next, '采用局部换录');
          })}>采用{modes[choice.mode]}</button>
        </section>)}
      </>}
      {audition && <ProductPreviewOverlay key={audition.mode} project={snapshot.project} projectRoot={snapshot.projectRoot}
        draftProject={audition.project} shotId={shot.id} initialRange="shot" initialTimeMs={audition.startMs}
        previewClip={{ startMs: audition.startMs, endMs: audition.endMs }} embedded
        autoCameraEnabled={false} onAutoCameraChange={() => undefined} surfaceActive
        onHandoffReady={() => undefined} onClose={() => setAudition(undefined)} />}
    </>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
