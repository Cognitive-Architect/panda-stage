import { useEffect, useState } from 'react';
import type { z } from 'zod';
import type { SeriesVoiceRecord, SeriesVoiceSample, SeriesVoiceCommand, WorkbenchVoiceAuditionSchema,
  WorkbenchPerformanceScope } from '../../shared/desktop-automation-series-api';
import { AssetAudioPreview } from '../features/assets/AssetAudioPreview';
import { Button } from '../ui';

type Target = { shotId: string; dialogueId: string; label: string; shotName: string; identityId: string };
type Snapshot = { records: SeriesVoiceRecord[]; identities: { id: string; label: string }[]; targets: Target[];
  moreTargets: boolean; episodes: { episodeId: string; label: string; story: { start: number; end: number } }[]; story: { start: number; end: number }; nextOffset: number | null };
const kinds = { original: '原声', temporary: '临时变声', substitute: '替声', standby: '候补' } as const;
type Command = SeriesVoiceCommand | z.infer<typeof WorkbenchVoiceAuditionSchema>;
type Trial = NonNullable<z.infer<typeof WorkbenchVoiceAuditionSchema>['trial']>;

async function send(editor: WorkbenchPerformanceScope, command: Command) {
  const result = await window.pandaStage.project.seriesPerformance({ editor, command });
  if (!result.ok) throw new Error(result.message);
  return result.data;
}
const targetKey = (row: Target) => JSON.stringify([row.shotId, row.dialogueId]);

export function SeriesVoicePanel({ editor, seriesId, episodeId, dirty }: {
  editor: WorkbenchPerformanceScope; seriesId: string; episodeId: string; dirty: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  const [note, setNote] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [identityId, setIdentity] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [author, setAuthor] = useState('');
  const [reason, setReason] = useState('');
  const [version, setVersion] = useState('');
  const [pronunciation, setPronunciation] = useState('');
  const [habits, setHabits] = useState('');
  const [kind, setKind] = useState<SeriesVoiceRecord['kind']>('original');
  const [allowedEpisode, setAllowedEpisode] = useState(episodeId);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [trialTarget, setTrialTarget] = useState('');
  const [storyTime, setStoryTime] = useState('');
  const [review, setReview] = useState<string>();
  const [comparison, setComparison] = useState<{ source: SeriesVoiceSample; recordId: string; index: number; trial: Trial }>();
  const [audition, setAudition] = useState<{ recordId: string; index: number; source: SeriesVoiceSample; trial?: Trial }>();
  const { projectRoot, projectId, openInstanceId, revision } = editor;
  const base = { name: 'series.continuity' as const, seriesId, episodeId };

  useEffect(() => {
    if (!open) return;
    let current = true;
    void send({ projectRoot, projectId, openInstanceId, revision, episodeId },
      { name: 'series.continuity', seriesId, episodeId, action: 'voice-list' }).then(result => {
      if (current) setSnapshot(result as Snapshot);
    }, error => { if (current) setIssue(String(error.message)); });
    return () => { current = false; };
  }, [open, projectRoot, projectId, openInstanceId, revision, seriesId, episodeId]);

  const samples = snapshot?.targets.filter(row => row.identityId === identityId && selected.includes(targetKey(row)))
    .map(({ shotId, dialogueId, label }) => ({ shotId, dialogueId, label })) ?? [];
  const allowedStory = (kind === 'original' ? snapshot?.story : snapshot?.episodes.find(row => row.episodeId === allowedEpisode)?.story);
  const target = snapshot?.targets.find(row => targetKey(row) === trialTarget);
  const perform = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setIssue(''); setNote('');
    try { await work(); } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const refresh = async () => {
    setSnapshot(await send(editor, { ...base, action: 'voice-list' }) as Snapshot);
  };
  const readAudition = async () => {
    if (!audition) throw new Error('未选试听录音。');
    const { bytes, mimeType } = await send(editor, { ...base, action: 'voice-audition', recordId: audition.recordId, sampleIndex: audition.index, trial: audition.trial });
    if (!(bytes instanceof Uint8Array) || typeof mimeType !== 'string') throw new Error('录音试听数据无效。');
    return { bytes, mimeType };
  };

  return <details onToggle={e => { setOpen(e.currentTarget.open); if (!e.currentTarget.open) setAudition(undefined); }}>
    <summary>系列角色声音</summary>
    {issue && <p role="alert">{issue}</p>}
    {note && <p role="status">{note}</p>}
    {snapshot && <>
      <p>认可绑定已落盘的本地录音与适用区间。试替只试听，不改对白、时间轴或旧原片。</p>
      <label>系列角色<select value={identityId} onChange={e => {
        setIdentity(e.target.value); setSelected([]); setReview(undefined);
      }}><option value="">选择角色</option>{snapshot.identities.map(row => <option value={row.id} key={row.id}>{row.label}</option>)}</select></label>
      <label>代表录音（最多八段）<select multiple value={selected} disabled={dirty || !identityId || busy} onChange={e => {
        setSelected(Array.from(e.target.selectedOptions).slice(0, 8).map(row => row.value)); setReview(undefined);
      }}>{snapshot.targets.filter(row => row.identityId === identityId).map(row =>
        <option key={targetKey(row)} value={targetKey(row)}>{row.shotName} · {row.label}</option>)}</select></label>
      {snapshot.moreTargets && <p>只显示前 500 条对白，可通过 Agent 指定准确镜头与对白 ID。</p>}
      <Button type="button" disabled={dirty || busy || !samples.length} onClick={() => void perform(async () => {
        const data = await send(editor, { ...base, action: 'voice-review', identityId, samples });
        setReview(data.versionHash as string);
        setNote('已检查原生片段和录音版本，可填认可依据。');
      })}>检查已保存录音</Button>
      <label>声音类别<select value={kind} onChange={e => setKind(e.target.value as typeof kind)}>
        {Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label>版本<input value={version} maxLength={256} onChange={e => setVersion(e.target.value)} /></label>
      <label>读音依据<input value={pronunciation} maxLength={256} onChange={e => setPronunciation(e.target.value)} /></label>
      <label>口头习惯<input value={habits} maxLength={256} onChange={e => setHabits(e.target.value)} /></label>
      <label>认可人 / 撤回人<input value={author} maxLength={256} onChange={e => setAuthor(e.target.value)} /></label>
      <label>认可或撤回理由<input value={reason} maxLength={256} onChange={e => setReason(e.target.value)} /></label>
      {kind !== 'original' && <label>试替适用分集<select value={allowedEpisode} onChange={e => {
        setAllowedEpisode(e.target.value); setStart(''); setEnd('');
      }}>{snapshot.episodes.map(row => <option key={row.episodeId} value={row.episodeId}>{row.label}</option>)}</select></label>}
      <label>适用故事起点（含）<input type="number" min={0} value={start} placeholder={String(allowedStory?.start ?? '')} onChange={e => setStart(e.target.value)} /></label>
      <label>适用故事终点（不含）<input type="number" min={1} value={end} placeholder={String(allowedStory?.end ?? '')} onChange={e => setEnd(e.target.value)} /></label>
      <Button type="button" disabled={dirty || busy || !review || ![version, pronunciation, habits, author, reason].every(s => s.trim())}
        onClick={() => void perform(async () => {
          if (!review || !allowedStory) return;
          const story = { start: start ? Number(start) : allowedStory.start, end: end ? Number(end) : allowedStory.end };
          await send(editor, { ...base, action: 'voice-approve', identityId, recordId: crypto.randomUUID(),
            kind, version, pronunciation, speechHabits: habits, director: author, reason, samples,
            conditions: kind === 'original' ? { kind: 'series', story } : { kind: 'episode', episodeId: allowedEpisode, story },
            expectedVersion: review });
          setReview(undefined); await refresh(); setNote('已保存认可；未写入工程音轨。');
        })}>认可这一版本</Button>
      <label>本集试替对白<select value={trialTarget} onChange={e => { setTrialTarget(e.target.value); setAudition(undefined); setComparison(undefined); }}>
        <option value="">选择已保存对白</option>{snapshot.targets.map(row =>
          <option key={targetKey(row)} value={targetKey(row)}>{row.shotName} · {row.label}</option>)}</select></label>
      <label>本集试替故事时点<input type="number" min={snapshot.story.start} value={storyTime}
        placeholder={String(snapshot.story.start)} onChange={e => { setStoryTime(e.target.value); setAudition(undefined); setComparison(undefined); }} /></label>
      <ul>{snapshot.records.map(record => <li key={record.recordId}>
        <strong>{snapshot.identities.find(row => row.id === record.identityId)?.label ?? record.identityId} · {kinds[record.kind]} · {record.version}</strong>
        <p>{record.withdrawal ? '已撤认，仅保留历史' : '已记录认可，使用前核验'} · {record.director} · {record.reason} ·
          {record.conditions.kind === 'episode' ? record.conditions.episodeId : '系列'} [{record.conditions.story.start}, {record.conditions.story.end})</p>
        <p>读音：{record.pronunciation}。口头习惯：{record.speechHabits}。</p>
        {record.pins.map((source, index) => <div key={source.dialogueId}>
          <span>{record.samples[index]?.label} · {source.segments ? `${source.segments.length} 段 · ${source.lineEndMs - source.lineStartMs} ms` : `${source.sourceStartMs}–${source.sourceEndMs} ms`}</span>
          <Button type="button" disabled={busy} onClick={() => void perform(async () => {
            await send(editor, { ...base, action: 'voice-locate', recordId: record.recordId, sampleIndex: index });
            setAudition({ source, recordId: record.recordId, index });
          })}>回听原录音</Button>
          <Button type="button" disabled={busy || dirty || Boolean(record.withdrawal) || target?.identityId !== record.identityId}
            onClick={() => void perform(async () => {
              if (!target) return;
              const trial = { shotId: target.shotId, dialogueId: target.dialogueId, storyTime: storyTime ? Number(storyTime) : snapshot.story.start };
              const result = await send(editor, { ...base, action: 'voice-resolve', recordId: record.recordId, sampleIndex: index, ...trial });
              const proof = result.recommendation as { sameText: boolean; targetStartMs: number; targetEndMs: number;
                durationDeltaMs: number; auditionSourceEndMs: number; targetRecording?: SeriesVoiceSample };
              setNote(proof.sameText ? `同词试替按目标 ${proof.targetStartMs}–${proof.targetEndMs} ms 试听，不变速。` +
                (proof.durationDeltaMs > 0 ? `超出 ${proof.durationDeltaMs} ms 不试听；` :
                  proof.durationDeltaMs < 0 ? `录音比目标短 ${-proof.durationDeltaMs} ms；` : '') +
                (proof.targetRecording ? '可切回本集原录音对听。' : '本集没有可对听的原录音。') :
                '片段用词与目标不同，只试听声音，不作为该句替录或写入时间轴。');
              const auditionTrial = { ...trial, expectedTrialSignature: result.trialSignature as string };
              setComparison(proof.targetRecording ? { source: proof.targetRecording, recordId: record.recordId, index,
                trial: { ...auditionTrial, mode: 'target-original' } } : undefined);
              setAudition({ source, recordId: record.recordId, index, trial: { ...auditionTrial, mode: 'substitute' } });
            })}>在本集试替</Button>
        </div>)}
        {!record.withdrawal && record.sourceEpisodeId === episodeId && <Button type="button"
          disabled={busy || !author.trim() || !reason.trim()} onClick={() => void perform(async () => {
            await send(editor, { ...base, action: 'voice-withdraw', recordId: record.recordId, director: author, reason });
            setAudition(undefined); setComparison(undefined); await refresh(); setNote('已停止新调用，原录音和工程不受影响。');
          })}>撤回认可（保留原录音）</Button>}
      </li>)}</ul>
      {snapshot.nextOffset !== null && <Button type="button" disabled={busy} onClick={() => void perform(async () => {
        const result = await send(editor, { ...base, action: 'voice-list', offset: snapshot.nextOffset ?? undefined }) as Snapshot;
        setSnapshot({ ...result, records: [...snapshot.records, ...result.records] });
      })}>更多声音历史</Button>}
      {comparison && <Button type="button" onClick={() => setAudition(comparison)}>对听本集原录音</Button>}
      {audition && <AssetAudioPreview key={JSON.stringify(audition)} projectRoot={projectRoot} assetId={audition.source.assetId}
        sha256={audition.source.assetHash} name={audition.trial?.mode === 'target-original' ? '本集原录音' :
          audition.trial ? '本集声音试替' : audition.source.dialogueText}
        readSavedRecording={readAudition} onClose={() => setAudition(undefined)} />}
    </>}
  </details>;
}
