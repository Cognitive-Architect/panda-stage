import { useState } from 'react';
import type { Project } from '../../../domain/models/project';
import type { Shot } from '../../../domain/models/shot';
import type { OccurrenceSelectionReworkInput } from '../../../domain/models/occurrenceKeyRework';

type Props = {
  project: Project; shot: Shot; sequenceId: string; occurrenceId: string;
  sourceInMs: number; sourceOutMs: number; pending: boolean;
  onSubmit: (input: OccurrenceSelectionReworkInput) => void;
};

/** Explicit short native range and/or one independent existing expression. The
 * original rehearsal owner handles preview, current-version review and adoption. */
export function OccurrenceSelectionReworkControls({ project, shot, sequenceId, occurrenceId,
  sourceInMs, sourceOutMs, pending, onSubmit }: Props) {
  const [layerId, setLayerId] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [values, setValues] = useState<Record<number, string>>({});
  const [eventId, setEventId] = useState('');
  const [expressionId, setExpressionId] = useState('');
  const [protection, setProtection] = useState('');
  const [protectedStart, setProtectedStart] = useState('');
  const [protectedEnd, setProtectedEnd] = useState('');
  const tracks = shot.layers.flatMap(layer => {
    if (layer.locked || layer.source.kind !== 'asset') return [];
    const track = layer.shotMotion?.tracks.find(row => row.target.kind === 'layer' && row.target.layerId === layer.id &&
      row.property === 'transform.offsetX');
    if (!track) return [];
    const interior = track.keys.filter((_key, index) => index > 0 && index < track.keys.length - 1 &&
      track.keys[index - 1]!.timeMs >= sourceInMs && track.keys[index + 1]!.timeMs < sourceOutMs);
    return interior.length ? [{ layer, track, interior }] : [];
  });
  const selectedTrack = tracks.find(row => row.layer.id === layerId);
  const trackKeys = selectedTrack?.track.keys ?? [];
  const from = start ? trackKeys.findIndex(key => key.timeMs === Number(start)) : -1;
  const to = end ? trackKeys.findIndex(key => key.timeMs === Number(end)) : -1;
  const keys = from > 0 && to >= from && to < trackKeys.length - 1 && to - from < 24 ? trackKeys.slice(from, to + 1) : [];
  const motionReady = keys.length > 0 && keys.every(key => !key.dialogueAnchorId &&
    (values[key.timeMs] ?? String(key.value)).trim() && Number.isFinite(Number(values[key.timeMs] ?? key.value)));
  const expressions = shot.timelineEvents.flatMap(event => {
    if (event.type !== 'expression' || event.startMs < sourceInMs || event.startMs !== event.endMs ||
      event.comicCue || event.localControllerBakeId || event.switchClock === 'frame') return [];
    const layer = shot.layers.find(row => row.id === event.layerId);
    const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
    const character = project.characters.find(row => row.id === characterId);
    if (!layer || layer.locked || character?.mode !== 'single-image') return [];
    const next = shot.timelineEvents.filter(row => row.type === 'expression' && row.layerId === layer.id && row.startMs > event.startMs)
      .sort((a,b) => a.startMs - b.startMs)[0];
    const stop = next?.startMs ?? shot.durationMs;
    return stop <= sourceOutMs ? [{ event, layer, character, stop }] : [];
  });
  const expression = expressions.find(row => row.event.id === eventId);
  const expressionReady = expression?.character.expressions.some(row => row.id === expressionId);
  const rangeValid = protection === 'none' || protection === 'range' && protectedStart.trim() && protectedEnd.trim() &&
    Number.isSafeInteger(Number(protectedStart)) && Number.isSafeInteger(Number(protectedEnd)) &&
    Number(protectedStart) >= 0 && Number(protectedEnd) > Number(protectedStart);
  const submit = () => {
    const items: OccurrenceSelectionReworkInput['items'] = [];
    const begins: number[] = [], ends: number[] = [], focus: number[] = [];
    if (layerId && motionReady) {
      items.push({ kind: 'motion', layerId, keys: keys.map(key => ({ timeMs: key.timeMs, value: Number(values[key.timeMs] ?? key.value) })) });
      begins.push(trackKeys[from - 1]!.timeMs); ends.push(trackKeys[to + 1]!.timeMs + 1); focus.push(keys[0]!.timeMs);
    }
    if (eventId && expression && expressionReady) {
      items.push({ kind: 'expression', layerId: expression.layer.id, eventId, expressionId });
      begins.push(expression.event.startMs); ends.push(expression.stop); focus.push(expression.event.startMs);
    }
    if (!items.length || !rangeValid) return;
    onSubmit({ property: 'selection', layerId: items[0]!.layerId, projectId: project.id, shotId: shot.id,
      sequenceId, occurrenceId, keyTimeMs: Math.min(...focus), startMs: Math.min(...begins), endMs: Math.max(...ends),
      items, protectedRanges: protection === 'range' ? [{ startMs: Number(protectedStart), endMs: Number(protectedEnd) }] : [] });
  };
  return <fieldset disabled={pending}>
    <legend>短段与独立表情</legend>
    <label>横移对象<select value={layerId} onChange={event => { setLayerId(event.target.value); setStart(''); setEnd(''); setValues({}); }}>
      <option value="">不选择横移</option>{tracks.map(row => <option value={row.layer.id} key={row.layer.id}>{row.layer.name}</option>)}
    </select></label>
    {selectedTrack && <>
      <label>首个中间键<select value={start} onChange={event => { setStart(event.target.value); setEnd(''); setValues({}); }}>
        <option value="">选择首键</option>{selectedTrack.interior.map(key => <option key={key.timeMs} value={key.timeMs}>{key.timeMs}ms · {key.value}</option>)}
      </select></label>
      <label>最后中间键<select value={end} onChange={event => { setEnd(event.target.value); setValues({}); }}>
        <option value="">选择末键</option>{selectedTrack.interior.filter(key => start && key.timeMs >= Number(start)).map(key =>
          <option key={key.timeMs} value={key.timeMs}>{key.timeMs}ms · {key.value}</option>)}
      </select></label>
      {keys.map(key => <label key={key.timeMs}>{key.timeMs}ms 横移<input type="number" value={values[key.timeMs] ?? String(key.value)}
        onChange={event => setValues(previous => ({ ...previous, [key.timeMs]: event.target.value }))} /></label>)}
      {keys.length > 0 && <p>前后插值 {trackKeys[from - 1]!.timeMs}–{trackKeys[to + 1]!.timeMs}ms；整段一起保留或采纳</p>}
    </>}
    <label>独立表情事件<select value={eventId} onChange={event => { setEventId(event.target.value); setExpressionId(''); }}>
      <option value="">不选择表情</option>{expressions.map(row => <option key={row.event.id} value={row.event.id}>{row.layer.name} · {row.event.startMs}ms</option>)}
    </select></label>
    {expression && <><label>改用表情<select value={expressionId} onChange={event => setExpressionId(event.target.value)}>
      <option value="">选择表情</option>{expression.character.expressions.map(row => <option value={row.id} key={row.id}>{row.name}</option>)}
    </select></label><p>实际表情延续 {expression.event.startMs}–{expression.stop}ms（不含终点）</p></>}
    <label>额外保护<select value={protection} onChange={event => setProtection(event.target.value)}>
      <option value="">确认保护范围</option><option value="none">无额外保护区间</option><option value="range">指定保护区间</option>
    </select></label>
    {protection === 'range' && <><label>保护起点（源毫秒）<input type="number" value={protectedStart} onChange={event => setProtectedStart(event.target.value)} /></label>
      <label>保护终点（源毫秒，不含）<input type="number" value={protectedEnd} onChange={event => setProtectedEnd(event.target.value)} /></label></>}
    <button type="button" disabled={!rangeValid || (!layerId && !eventId) || Boolean(layerId && !motionReady) || Boolean(eventId && !expressionReady)}
      onClick={submit}>建立只读选段候选</button>
  </fieldset>;
}
