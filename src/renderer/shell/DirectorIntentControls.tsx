import { useState } from 'react';
import type { z } from 'zod';
import type { CharacterActionEvent, Project, Shot } from '../../domain/models';
import { DirectorIntentLabels, type IntentInput } from '../../shared/director-intent-rehearsal-api';
import type { DesktopRehearsalSchema } from '../../shared/desktop-automation-api';
import { Button } from '../ui';

type Action = z.infer<typeof DesktopRehearsalSchema>['action'];
type Variant = Extract<IntentInput['plan'], { kind: 'intent' }>['variants'][number];
type Reading = keyof typeof DirectorIntentLabels;
const readings = Object.keys(DirectorIntentLabels) as Reading[];
type Candidate = { id: string; label: string; blindLabel?: string; observation?: { saw: string; unclear: string }; changed: number };
type InputRow = { actionId: string; purpose: string; concealment: string; delay: number; reveal: number; intensity: number;
  second?: Reading; secondExpressionId?: string; microKind: 'keep' | 'still' | 'slower' | 'prop'; microEvent: string; propLayerId: string; propAssetId: string };
const blank: InputRow = { actionId: '', purpose: '', concealment: '', delay: 0, reveal: 0, intensity: 1,
  microKind: 'keep', microEvent: '', propLayerId: '', propAssetId: '' };

export function DirectorIntentControls({ shot, characters, assets, directorStyles, revision, blocked, dispatch }: {
  shot: Shot; characters: Project['characters']; assets: Project['assets']; directorStyles?: Project['directorStyles']; revision: number; blocked: boolean;
  dispatch: (task: (run: (action: Action) => Promise<Record<string, unknown>>) => Promise<void>) => void;
}) {
  const [selectedEvent, setEvent] = useState('');
  const [dialogue, setDialogue] = useState('');
  const [mode, setMode] = useState<'intent' | 'wait' | 'style-camera'>('intent');
  const [cameraTime, setCameraTime] = useState('');
  const [inheritedZoom, setInheritedZoom] = useState('');
  const [inheritedStyleId, setInheritedStyleId] = useState('');
  const [exceptionZoom, setExceptionZoom] = useState('');
  const [rows, setRows] = useState<Partial<Record<Reading, InputRow>>>({});
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [opened, setOpened] = useState('');
  const [notes, setNotes] = useState<Record<string, { saw: string; unclear: string }>>({});
  const [saved, setSaved] = useState<string[]>([]);
  const [choices, setChoices] = useState<Candidate[]>();
  const [setId, setGroup] = useState('');
  const [missing, setMissing] = useState(0);
  const [unavailable, setUnavailable] = useState<number[]>([]);
  const [revealed, setRevealed] = useState(false);
  const [reason, setReason] = useState('');
  const [receipt, setReceipt] = useState('');
  const event = shot.timelineEvents.find(row => row.type === 'character-action' && row.id === selectedEvent);
  const layer = shot.layers.find(row => row.id === event?.layerId && row.source.kind === 'character' && !row.locked);
  const actorId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const actor = characters.find(row => row.id === actorId);
  const props = shot.layers.filter(row => row.id !== shot.backgroundLayerId && !row.locked && row.source.kind === 'asset');
  const rowFor = (reading: Reading) => rows[reading] ?? { ...blank, reveal: event?.startMs ?? 0 };
  function update(reading: Reading, value: Partial<InputRow>) {
    setRows(current => ({ ...current, [reading]: { ...rowFor(reading), ...value } }));
  }
  function beat(reading: Reading, row: InputRow) {
    return { layerId: layer!.id, purpose: row.purpose, concealment: row.concealment, revealMs: row.reveal,
      curve: [{ timeMs: row.reveal, mood: reading, intensity: row.intensity },
        ...(row.second && row.reveal + 100 < shot.durationMs ? [{ timeMs: row.reveal + 100, mood: row.second, intensity: row.intensity * 0.6, expressionId: row.secondExpressionId || undefined }] : [])] };
  }
  const isReady = !!event && !!actor && !!dialogue && (mode === 'wait' ? !!rowFor('suspicion').purpose.trim() :
    readings.every(reading => rowFor(reading).purpose.trim())) && (mode === 'intent' && !start && !end || !!start && !!end && Number(start) < Number(end));
  const styleCamera = mode === 'style-camera';
  const manualKeys = shot.camera?.mode === 'manual' && !shot.camera.overrides?.length && !shot.sharedSceneLink
    ? shot.camera.keys.filter(row => !row.dialogueAnchorId) : [];
  const pickedKey = manualKeys.find(row => String(row.timeMs) === cameraTime);
  const inheritedStyle = directorStyles?.find(row => row.id === inheritedStyleId);
  const zooms = [inheritedStyleId ? inheritedStyle?.cameraZoom ?? NaN : Number(inheritedZoom), Number(exceptionZoom)];
  const cameraReady = !!pickedKey && zooms.every(zoom => Number.isFinite(zoom) && zoom >= 0.01 && zoom <= 20 && zoom !== pickedKey.zoom)
    && zooms[0] !== zooms[1];
  return <details><summary>导演意图试演与盲看</summary>
    {!choices ? <>
      <label>排练<select value={mode} onChange={e => setMode(e.target.value === 'wait' ? 'wait' : e.target.value === 'style-camera' ? 'style-camera' : 'intent')}>
        <option value="intent">同句五种真实意图</option><option value="wait">只推迟一个动作，试五档对视</option>
        <option value="style-camera">同一镜头：自由、继承、破例</option></select></label>
      {styleCamera ? <>
        <label>手动机位关键帧<select value={cameraTime} onChange={e => setCameraTime(e.target.value)}>
          <option value="">选择不带对白锚点的关键帧</option>
          {manualKeys.map(key => <option key={key.timeMs} value={String(key.timeMs)}>{key.timeMs} ms · 原倍率 {key.zoom}</option>)}
        </select></label>
        <label>继承依据<select value={inheritedStyleId} onChange={e => setInheritedStyleId(e.target.value)}>
          <option value="">本次手填倍率</option>
          {directorStyles?.map(row => <option key={row.id} value={row.id}>{row.name} · 倍率 {row.cameraZoom}</option>)}
        </select></label>
        {inheritedStyleId ? <p>仅借已保存规则的倍率 {inheritedStyle?.cameraZoom ?? '已不可用'}，不推断其他风格或更改默认。</p> :
          <label>继承倍率<input type="number" min="0.01" step="0.05" max="20" value={inheritedZoom} onChange={e => setInheritedZoom(e.target.value)} /></label>}
        <label>破例倍率<input type="number" min="0.01" step="0.05" max="20" value={exceptionZoom} onChange={e => setExceptionZoom(e.target.value)} /></label>
        <p>只试这一关键帧的倍率及其相邻插值。台词、声音和表演保持原样。</p>
        <Button disabled={blocked || !cameraReady} onClick={() => dispatch(async run => {
          const data = await run({ kind: 'style-camera-start', expectedRevision: revision, shotId: shot.id,
            timeMs: Number(cameraTime), inheritedZoom: zooms[0]!, exceptionZoom: zooms[1]!,
            ...(inheritedStyle && { inheritedStyleId: inheritedStyle.id }) });
          setGroup(String(data.setId)); setChoices(data.candidates as Candidate[]); setMissing(0);
          setOpened(''); setRest();
        })}>生成机位盲比</Button>
      </> : <>
      <label>固定录音<select value={dialogue} onChange={e => setDialogue(e.target.value)}>
        <option value="">选择已录制对白</option>{shot.dialogues.filter(row => row.audioClipId).map(row => <option key={row.id} value={row.id}>{row.text}</option>)}
      </select></label>
      <label>可编辑动作<select value={selectedEvent} onChange={e => { setEvent(e.target.value); setRows({}); }}>
        <option value="">选择唯一允许挪动的动作</option>{shot.timelineEvents.filter(row => row.type === 'character-action').map(row =>
          <option key={row.id} value={row.id}>{shot.layers.find(item => item.id === row.layerId)?.name} · {row.name ?? '动作'} · {row.startMs} ms</option>)}
      </select></label>
      <label>可借段起点 (ms)<input type="number" min={0} value={start} onChange={e => setStart(e.target.value)} /></label>
      <label>可借段终点 (ms)<input type="number" min={0} max={shot.durationMs} value={end} onChange={e => setEnd(e.target.value)} /></label>
      {(mode === 'intent' ? readings : ['suspicion'] as const).map(reading => {
        const row = rowFor(reading);
        return <fieldset key={reading}><legend>{mode === 'wait' ? '等待中的意图' : DirectorIntentLabels[reading]}</legend>
          <label>真正目的<input maxLength={140} value={row.purpose} onChange={e => update(reading, { purpose: e.target.value })} /></label>
          <label>表面掩饰<input maxLength={140} value={row.concealment} onChange={e => update(reading, { concealment: e.target.value })} /></label>
          <label>露馅节拍 (ms)<input type="number" min={0} max={shot.durationMs - 1} value={row.reveal} onChange={e => update(reading, { reveal: Number(e.target.value) })} /></label>
          {mode === 'intent' && <>
            <label>使用角色动作<select value={row.actionId} onChange={e => update(reading, { actionId: e.target.value })}>
              <option value="">沿用原动作</option>{actor?.actions?.filter(item => !('instanceScope' in item && item.instanceScope)).map(item =>
                <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            <label>迟到反应 (ms)<input type="number" min={0} max={3000} value={row.delay} onChange={e => update(reading, { delay: Number(e.target.value) })} /></label>
            <label>露馅重音<input type="number" min={0} max={1} step={0.1} value={row.intensity} onChange={e => update(reading, { intensity: Number(e.target.value) })} /></label>
            <label>后续混合情绪<select value={row.second ?? ''} onChange={e => update(reading, { second: e.target.value as Reading || undefined, secondExpressionId: undefined })}>
              <option value="">无</option>{readings.filter(id => id !== reading).map(id => <option key={id} value={id}>{DirectorIntentLabels[id]}</option>)}</select></label>
            {row.second && <label>后续使用本演员表情<select value={row.secondExpressionId ?? ''}
              onChange={e => update(reading, { secondExpressionId: e.target.value })}>
              <option value="">只记录为导演提示</option>{actor?.expressions?.map(item =>
                <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
            <label>微动作<select value={row.microKind} onChange={e => update(reading, { microKind: e.target.value as InputRow['microKind'] })}>
              <option value="keep">不改</option><option value="still">静住</option><option value="slower">降频</option><option value="prop">换独立道具</option>
            </select></label>
            {(row.microKind === 'still' || row.microKind === 'slower') && <label>单独微动作<select value={row.microEvent} onChange={e => update(reading, { microEvent: e.target.value })}>
              <option value="">请选择</option>{shot.timelineEvents.filter((item): item is CharacterActionEvent => item.type === 'character-action' && item.layerId === layer?.id && item.id !== event?.id)
                .map(item => <option key={item.id} value={item.id}>{item.name ?? '动作'} · {item.startMs} ms</option>)}</select></label>}
            {row.microKind === 'prop' && <>
              <label>独立道具<select value={row.propLayerId} onChange={e => update(reading, { propLayerId: e.target.value })}><option value="">选择道具图层</option>
                {props.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
              <label>替代原件<select value={row.propAssetId} onChange={e => update(reading, { propAssetId: e.target.value })}><option value="">选择已有道具图片</option>
                {assets.filter(item => item.kind === 'image' && item.usage === 'prop').map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            </>}
          </>}
        </fieldset>;
      })}
      <Button disabled={blocked || !isReady} onClick={() => dispatch(async run => {
        const plan: IntentInput['plan'] = mode === 'wait' ? { kind: 'wait', beat: beat('suspicion', rowFor('suspicion')) } :
          { kind: 'intent', variants: readings.map(intent => {
            const row = rowFor(intent);
            const micro: Variant['micro'] = row.microKind === 'keep' ? undefined : row.microKind === 'prop' ?
              { kind: 'prop', layerId: row.propLayerId, assetId: row.propAssetId } : row.microKind === 'still' ?
                { kind: 'still', eventId: row.microEvent } : { kind: 'slower', eventId: row.microEvent, playbackRate: 0.5 };
            return { intent, beat: beat(intent, row), actionId: row.actionId || undefined, delayMs: row.delay, micro };
          }) };
        const data = await run({ kind: 'intent-start', expectedRevision: revision, shotId: shot.id, dialogueId: dialogue, eventId: selectedEvent,
          plan, borrow: start && end ? [{ startMs: Number(start), endMs: Number(end) }] : undefined });
        setGroup(String(data.setId)); setChoices(data.candidates as Candidate[]); setMissing(Number(data.countUnavailable));
        setOpened(''); setRest();
      })}>生成匿名候选</Button>
      </>}
    </> : <>
      <p>{revealed ? '导演原速复看后手动采纳；系统不打分。' : styleCamera ?
        '只隐藏版本名，保留原声和字幕。看完再写观察。' : '隐藏版本名、提示、字幕与声音。看完再写观察。'}</p>
      {missing > 0 && <p>{revealed ? `无法在允许段安排 ${unavailable.map(delay => delay / 1000 + ' 秒').join('、')}，已保留可排的短版。` :
        `有 ${missing} 个等待时长排不进允许区间；不挪动其他人的表演。`}</p>}
      {choices.map(row => {
        const answer = notes[row.id] ?? { saw: '', unclear: '' };
        return <fieldset key={row.id}><legend>{revealed && row.blindLabel ? row.blindLabel + ' · ' + row.label : row.label}</legend>
          <Button disabled={blocked} onClick={() => dispatch(async run => {
            await run({ kind: 'preview', setId, candidateId: row.id, shotId: shot.id }); setOpened(row.id);
          })}>{revealed ? '原速试听并复看' : styleCamera ? '原速盲看' : '原速静音盲看'}</Button>
          {!revealed && opened === row.id && <>
            <label>{styleCamera ? '观众先注意到了什么？' : '看出谁在装、何时露馅？'}<input maxLength={240} value={answer.saw}
              onChange={e => setNotes(old => ({ ...old, [row.id]: { ...answer, saw: e.target.value } }))} /></label>
            <label>哪里不清楚？<input maxLength={240} value={answer.unclear}
              onChange={e => setNotes(old => ({ ...old, [row.id]: { ...answer, unclear: e.target.value } }))} /></label>
            <Button disabled={blocked || !answer.saw.trim() || !answer.unclear.trim()} onClick={() => dispatch(async run => {
              await run({ kind: 'intent-note', setId, candidateId: row.id, expectedRevision: revision, ...answer });
              setSaved(old => old.includes(row.id) ? old : [...old, row.id]);
            })}>记下盲看感受</Button>
          </>}
          {!revealed && saved.includes(row.id) && <p>观察已记录。</p>}
          {revealed && <>
            <p>{row.observation?.saw}；不清楚：{row.observation?.unclear}</p>
            <Button disabled={blocked || !reason.trim() || !row.changed || !!receipt} onClick={() => dispatch(async run => {
              const result = await run({ kind: 'confirm', setId, candidateId: row.id, expectedRevision: revision, directorNote: reason });
              setReceipt(result.status === 'retention-incomplete' ? '保存候选证据不完整，未采纳。' : result.changed ? '已采纳到可编辑镜头。' : '本次没有写入正式镜头。');
            })}>采纳此版</Button>
          </>}
        </fieldset>;
      })}
      {revealed && <label>导演采纳理由<input maxLength={160} value={reason} onChange={e => setReason(e.target.value)} /></label>}
      {!revealed && <Button disabled={blocked || saved.length !== choices.length} onClick={() => dispatch(async run => {
        const data = await run({ kind: 'intent-reveal', setId, expectedRevision: revision });
        setChoices(data.candidates as Candidate[]); setUnavailable(data.unavailableWaitsMs as number[]); setRevealed(true);
      })}>{styleCamera ? '揭示机位方案' : '揭示导演意图'}</Button>}
      {receipt && <p role="status">{receipt}</p>}
      <Button disabled={blocked} onClick={() => dispatch(async run => {
        await run({ kind: 'release', setId }); setChoices(undefined); setRest();
      })}>结束这组试演</Button>
    </>}
  </details>;
  function setRest() {
    setSaved([]); setNotes({}); setRevealed(false); setUnavailable([]); setReason(''); setReceipt('');
  }
}
