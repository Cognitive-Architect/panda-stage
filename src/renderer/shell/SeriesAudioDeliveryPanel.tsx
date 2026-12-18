import { useState } from 'react';
import type { SeriesDeliverySourceInfo } from '../../shared/series-delivery-response';
import type { SeriesDeliveryResultRow } from '../../shared/series-delivery-response';
import { SERIES_AUDIO_BUS_LABELS, type SeriesAudioBus } from '../../shared/series-audio-delivery';
import { queueStateLabels } from './exportTaskState';

const buses: SeriesAudioBus[] = ['dialogue', 'effects', 'ambience', 'music', 'mix'];

export function SeriesAudioDeliveryPanel({ source, sequenceId, directory, selectedRange }: {
  source: SeriesDeliverySourceInfo; sequenceId: string; directory: string; selectedRange?: boolean;
}) {
  const [selection, setSelection] = useState(buses);
  const [batchId, setBatchId] = useState(() => crypto.randomUUID());
  const [rows, setRows] = useState<SeriesDeliveryResultRow[]>([]);
  const [previewed, setPreviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const reset = () => { setBatchId(crypto.randomUUID()); setRows([]); setPreviewed(false); setSubmitted(false); };
  const perform = async (work: () => Promise<void>) => {
    setBusy(true);
    setMessage('');
    try { await work(); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const submit = (mode: 'preview' | 'submit') => void perform(async () => {
    if (!source.sourceSignature) throw new Error('请重新读取已保存版。');
    const result = await window.pandaStage.exportPreparation.seriesDelivery({
      kind: 'audio-stems', mode, batchId, directory, projectRoot: source.root, projectId: source.projectId,
      sequenceId, selectedRange, expectedSourceSignature: source.sourceSignature, expectedUpdatedAt: source.updatedAt, buses: selection,
    });
    if (!result.ok) throw new Error(result.message);
    if (!('batchId' in result.value) || !('results' in result.value)) throw new Error('未收到分轨计划。');
    setRows(result.value.results);
    setPreviewed(mode === 'preview');
    setSubmitted(mode === 'submit');
  });
  return <details>
    <summary>单独交付本机 WAV 分轨或完整混音</summary>
    <p>跟随所选序列与范围。保存的静音、独听和压低音乐参与计算；未发声的分轨也保留同样长的空白。</p>
    <fieldset disabled={busy || submitted}>
      <legend>选择要输出的声部</legend>
      {buses.map(bus => <label key={bus}><input type="checkbox" checked={selection.includes(bus)} onChange={event => {
        setSelection(event.target.checked ? buses.filter(item => item === bus || selection.includes(item)) : selection.filter(item => item !== bus));
        reset();
      }} />{SERIES_AUDIO_BUS_LABELS[bus]}</label>)}
      <button type="button" disabled={!selection.length || !directory || !source.sourceSignature}
        onClick={() => submit('preview')}>核对分轨目标</button>
      <button type="button" disabled={!previewed} onClick={() => submit('submit')}>冻结并提交选定音轨</button>
    </fieldset>
    {submitted && <button type="button" disabled={busy} onClick={() => void perform(async () => {
      const result = await window.pandaStage.exportPreparation.seriesDelivery({ kind: 'status', batchId });
      if (!result.ok) throw new Error(result.message);
      if (!('items' in result.value)) throw new Error('未收到本机队列。');
      const items = result.value.items;
      setRows(current => current.map(row => items.find(item => item.jobId === row.jobId) ?? row));
    })}>核对分轨进度</button>}
    {submitted && <button type="button" disabled={busy} onClick={reset}>另开分轨交付批次</button>}
    {rows.length > 0 && <ul>{rows.map(row => {
      const receipt = 'state' in row ? row : 'queue' in row && row.queue && 'state' in row.queue ? row.queue : undefined;
      const spec = ('series' in row ? row.series : undefined)?.audioStem;
      const media = receipt?.stemMedia;
      return <li key={row.jobId}>
        {spec && <span>{SERIES_AUDIO_BUS_LABELS[spec.bus]}：起点 {spec.originMs / 1000} 秒、时长 {spec.durationMs / 1000} 秒 · </span>}
        {'outputPath' in row && row.outputPath} {receipt && queueStateLabels[receipt.state]}
        {media && <span> · 已探测 48 kHz 立体声 PCM{media.silence ? '（该声部无已启用片段，保留静音）' : ''}</span>}
        {'conflict' in row && row.conflict && <span> · 文件已存在，不覆盖。</span>}
        {'error' in row && row.error && <p>{row.error}</p>}
        {receipt && ['preparing', 'queued', 'running', 'paused', 'failed', 'attention'].includes(receipt.state) &&
          <button type="button" disabled={busy} onClick={() => void perform(async () => {
            const result = await window.pandaStage.exportPreparation.queue({ kind: 'cancel', jobId: receipt.jobId });
            if (!result.ok) throw new Error(result.problem);
            const value = result.data;
            if ('state' in value) setRows(current => current.map(item => item.jobId === value.jobId ? value : item));
          })}>取消这一条音轨</button>}
        {receipt?.snapshotId && ['failed', 'attention'].includes(receipt.state) &&
          <button type="button" disabled={busy} onClick={() => void perform(async () => {
            const result = await window.pandaStage.exportPreparation.queue({ kind: 'retry', jobId: receipt.jobId });
            if (!result.ok) throw new Error(result.problem);
            const value = result.data;
            if ('state' in value) setRows(current => current.map(item => item.jobId === value.jobId ? value : item));
          })}>重试这一条冻结音轨</button>}
      </li>;
    })}</ul>}
    {message && <p role="alert">{message}</p>}
  </details>;
}
