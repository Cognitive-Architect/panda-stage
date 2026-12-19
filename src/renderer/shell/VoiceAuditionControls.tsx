import { useState } from 'react';
import type { Shot } from '../../domain/models/shot';
import type { VoiceAuditionInput, VoiceSampleSearch } from '../../domain/models/voiceAudition';
import type { buildVoiceAudition, findVoiceSamples } from '../../domain/services/VoiceAudition';
import { AssetAudioPreview } from '../features/assets/AssetAudioPreview';
import { Button } from '../ui';

type Sample = ReturnType<typeof findVoiceSamples>['rows'][number];
type Evidence = ReturnType<typeof buildVoiceAudition>[number]['evidence'];
type Trial = { id: string; label: string };
type Take = { source: string; gain: string; start: string; end: string };
type Pair = { key: number; first: Take; partner: Take };
const emptyTake = (): Take => ({ source: '', gain: '100', start: '', end: '' });
const empty = (key: number): Pair => ({ key, first: emptyTake(), partner: emptyTake() });
const fields = [['voice', '音色'], ['pace', '语速'], ['accent', '口音'], ['performance', '演法']] as const;
const norm = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '');

export function VoiceAuditionControls({ shot, shots, projectRoot, disabled, search, start, preview, reveal }: {
  shot: Shot; shots: Shot[]; projectRoot?: string; disabled: boolean;
  search(input: VoiceSampleSearch, receive: (result: { rows: Sample[]; total: number }) => void): void;
  start(input: VoiceAuditionInput, receive: (result: { id: string; candidates: Trial[] }) => void, previous?: string): void;
  preview(setId: string, candidateId: string, done: () => void): void;
  reveal(setId: string, candidateId: string, done: (evidence: Evidence) => void): void;
}) {
  const lines = shot.dialogues.filter(line => line.startMs < line.endMs);
  const [primary, setPrimary] = useState(lines[0]?.id ?? '');
  const [partner, setPartner] = useState('');
  const [rangeStart, setRangeStart] = useState(''), [rangeEnd, setRangeEnd] = useState('');
  const [pairs, setPairs] = useState<Pair[]>([empty(0), empty(1)]);
  const [filters, setFilters] = useState<VoiceSampleSearch>({ offset: 0 });
  const [samples, setSamples] = useState<{ rows: Sample[]; total: number }>();
  const [sample, setSample] = useState<Sample>();
  const [set, setSet] = useState<{ id: string; candidates: Trial[] }>();
  const [listened, setListened] = useState<string[]>([]);
  const [matchLevel, setMatchLevel] = useState(true);
  const [choice, setChoice] = useState<{ id: string; evidence: Evidence }>();

  const primaryLine = lines.find(line => line.id === primary);
  const partnerLine = lines.find(line => line.id === partner);
  const options = (target: typeof primaryLine) => target ? shots.flatMap(source => source.id === shot.id ? [] :
    source.dialogues.flatMap(line => {
      const clip = source.audioClips.find(row => row.id === line.audioClipId && row.role === 'dialogue');
      if (!clip || clip.muted || clip.volume <= 0 || norm(line.text) !== norm(target.text)) return [];
      const startMs = Math.max(line.startMs, clip.startMs), endMs = Math.min(line.endMs, clip.endMs);
      return startMs < endMs ? [{ key: source.id + ':' + line.id, text: source.name + ' · ' + clip.name, startMs, endMs }] : [];
    })) : [];
  type RecordingOption = ReturnType<typeof options>[number];
  const firstOptions = options(primaryLine), partnerOptions = options(partnerLine);
  const range = rangeStart || rangeEnd ? { startMs: rangeStart ? Number(rangeStart) : primaryLine?.startMs ?? 0,
    endMs: rangeEnd ? Number(rangeEnd) : primaryLine?.endMs ?? 0 } : undefined;
  const gain = (value: string) => Number(value) / 100;
  const windowFor = (take: Take, source: RecordingOption) => ({
    startMs: take.start ? Number(take.start) : source.startMs,
    endMs: take.end ? Number(take.end) : source.endMs,
  });
  const validateTake = (take: Take, options: RecordingOption[], targetDuration: number) => {
    const match = options.find(item => item.key === take.source);
    if (!match || gain(take.gain) < 0.01 || gain(take.gain) > 1 || !Number.isFinite(gain(take.gain))) return false;
    const { startMs, endMs } = windowFor(take, match);
    return Number.isInteger(startMs) && Number.isInteger(endMs) && startMs >= match.startMs && endMs <= match.endMs &&
      startMs < endMs && endMs - startMs <= targetDuration;
  };
  const primaryWindow = range ?? primaryLine;
  const primaryDuration = primaryWindow ? primaryWindow.endMs - primaryWindow.startMs : 0;
  const partnerDuration = partnerLine ? partnerLine.endMs - partnerLine.startMs : 0;
  const valid = primaryLine && (!range || Number.isInteger(range.startMs) && Number.isInteger(range.endMs) &&
    range.startMs >= primaryLine.startMs && range.endMs <= primaryLine.endMs && range.startMs < range.endMs) &&
    pairs.every(row => validateTake(row.first, firstOptions, primaryDuration) &&
      (!partnerLine || validateTake(row.partner, partnerOptions, partnerDuration)));
  const resetPair = () => setPairs(rows => rows.map(row => empty(row.key)));
  const selectRecording = (label: string, take: Take, records: RecordingOption[], targetDuration: number, update: (take: Take) => void) => {
    const selected = records.find(row => row.key === take.source);
    return <>
      <label>{label} <select value={take.source} onChange={event => update({ ...take, source: event.target.value, start: '', end: '' })}>
        <option value="">选同词试录</option>
        {records.map(row => <option value={row.key} key={row.key}>{row.text}</option>)}
      </select></label>
      {selected && <details>
        <summary>裁选{label}试录</summary>
        <p>按试录镜头时间，留空用原区间。原速可放 {targetDuration} 毫秒。</p>
        <label>试录起点（毫秒） <input type="number" min={selected.startMs} max={selected.endMs} step={1}
          value={take.start} placeholder={String(selected.startMs)} onChange={event => update({ ...take, start: event.target.value })} /></label>
        <label>试录终点（毫秒） <input type="number" min={selected.startMs} max={selected.endMs} step={1}
          value={take.end} placeholder={String(selected.endMs)} onChange={event => update({ ...take, end: event.target.value })} /></label>
      </details>}
      <label>试听音量 % <input type="number" min={1} max={100} step={1} value={take.gain}
        onChange={event => update({ ...take, gain: event.target.value })} /></label>
    </>;
  };
  const submit = () => {
    if (!valid) return;
    const recording = (take: Take, records: RecordingOption[]) => {
      const [shotId, dialogueId] = take.source.split(':') as [string, string];
      const source = records.find(row => row.key === take.source)!;
      return { shotId, dialogueId, gain: gain(take.gain),
        ...(take.start || take.end ? { range: windowFor(take, source) } : {}) };
    };
    setSample(undefined);
    start({ shotId: shot.id, level: matchLevel ? 'match' : 'manual', targets: [{ dialogueId: primary, range }, ...(partnerLine ? [{ dialogueId: partner }] : [])],
      pairs: pairs.map(row => ({ recordings: [recording(row.first, firstOptions),
        ...(partnerLine ? [recording(row.partner, partnerOptions)] : [])] })) }, next => {
      setSet(next); setListened([]); setChoice(undefined);
    }, set?.id);
  };
  return <details>
    <summary>本地试音</summary>
    <label>样音名称或编号 <input value={filters.query ?? ''} maxLength={120}
      onChange={event => setFilters({ ...filters, query: event.target.value })} /></label>
    <details><summary>按已标注特点筛选</summary>
      {fields.map(([key, label]) => <label key={key}>{label} <input maxLength={32} value={filters[key] ?? ''}
        onChange={event => setFilters({ ...filters, [key]: event.target.value || undefined })} /></label>)}
    </details>
    <Button variant="secondary" disabled={disabled} onClick={() => search({ ...filters, offset: 0 }, setSamples)}>查找本地样音</Button>
    {samples && <>
      <p>{samples.total} 个样音 · 不代表原声或使用授权</p>
      {samples.rows.filter(row => !sample || row.assetId === sample.assetId).map(row => <div key={row.assetId}>
        {row.name}{row.voiceCode ? ' · ' + row.voiceCode : ''}
        <Button variant="secondary" disabled={!projectRoot || disabled} onClick={() => setSample(row)}>听样音</Button>
      </div>)}
      {!!projectRoot && sample && <AssetAudioPreview key={sample.assetId} projectRoot={projectRoot}
        assetId={sample.assetId} sha256={sample.sha256} name={sample.name} onClose={() => setSample(undefined)} />}
    </>}
    {!!lines.length && <fieldset disabled={disabled}>
      <legend>同词试录</legend>
      <label>要试的对白 <select value={primary} onChange={event => {
        setPrimary(event.target.value); if (partner === event.target.value) setPartner('');
        setRangeStart(''); setRangeEnd(''); resetPair();
      }}>{lines.map(line => <option key={line.id} value={line.id}>{line.text}</option>)}</select></label>
      <details><summary>圈选主对白片段</summary>
        <label>镜头起点（毫秒） <input type="number" min={primaryLine?.startMs} max={primaryLine?.endMs} value={rangeStart}
          placeholder={String(primaryLine?.startMs ?? 0)} onChange={event => setRangeStart(event.target.value)} /></label>
        <label>镜头终点（毫秒） <input type="number" min={primaryLine?.startMs} max={primaryLine?.endMs} value={rangeEnd}
          placeholder={String(primaryLine?.endMs ?? 0)} onChange={event => setRangeEnd(event.target.value)} /></label>
      </details>
      <label>搭档对白 <select value={partner} onChange={event => { setPartner(event.target.value); resetPair(); }}>
        <option value="">单人试录</option>
        {lines.filter(line => line.id !== primary).map(line => <option key={line.id} value={line.id}>{line.text}</option>)}
      </select></label>
      <p>从其它镜头选择已绑定同词录音。音量只用于这次预览。</p>
      <label><input type="checkbox" checked={matchLevel} onChange={event => setMatchLevel(event.target.checked)} />按所选片段匹配音量</label>
      {pairs.map((row, index) => {
        const update = (patch: Partial<Pair>) => setPairs(rows => rows.map(current => current.key === row.key ? { ...current, ...patch } : current));
        return <div key={row.key}>
          {selectRecording('第 ' + (index + 1) + ' 组', row.first, firstOptions, primaryDuration, first => update({ first }))}
          {partnerLine && selectRecording('搭档', row.partner, partnerOptions, partnerDuration, partner => update({ partner }))}
          {pairs.length > 2 && <Button variant="secondary" onClick={() => setPairs(rows => rows.filter(item => item.key !== row.key))}>移除这组</Button>}
        </div>;
      })}
      <Button variant="secondary" disabled={pairs.length >= 8} onClick={() => setPairs(rows => [...rows, empty(Math.max(...rows.map(row => row.key)) + 1)])}>再加一组</Button>
      <Button disabled={!valid} onClick={submit}>打乱顺序开始盲听</Button>
    </fieldset>}
    {set && <section aria-label="本地盲听">
      {set.candidates.map(trial => <div key={trial.id}>
        <Button variant="secondary" disabled={disabled} onClick={() => preview(set.id, trial.id,
          () => setListened(rows => rows.includes(trial.id) ? rows : [...rows, trial.id]))}>{trial.label}</Button>
        <Button variant="secondary" disabled={disabled || !listened.includes(trial.id)} onClick={() =>
          reveal(set.id, trial.id, evidence => setChoice({ id: trial.id, evidence }))}>揭晓这一组</Button>
        {choice?.id === trial.id && <ul>{choice.evidence.map(row => <li key={row.targetDialogueId}>
          {row.name}{row.voiceCode ? ' · ' + row.voiceCode : ''} · {row.sourceStartMs}–{row.sourceEndMs} 毫秒 · 音量 {Math.round(row.gain * 1000) / 10}%
        </li>)}</ul>}
      </div>)}
    </section>}
  </details>;
}
