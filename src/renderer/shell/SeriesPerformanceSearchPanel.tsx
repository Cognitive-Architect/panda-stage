import { frameTimeMs } from '../../domain/timeline/frame-grid';
import type { ProjectResourceImportSelection } from '../../shared/project-resource-import-api';
import { commitCrossProjectResourceImport } from '../features/assets/projectResourceImportFlow';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { useLayoutEffect, useRef, useState } from 'react';
import type { DesktopSeriesCommand, SeriesPerformanceSearchRow, WorkbenchPerformanceScope } from '../../shared/desktop-automation-series-api';
import { Button } from '../ui';
import { clipObservationPcmPrefix } from '../../shared/wave-audio-metadata';
import { MAX_RETAINED_PREVIEW_CANDIDATE_BYTES } from './productPreviewImages';
import type { DirectorStyleComparison } from '../../shared/director-intent-rehearsal-api';

const statuses = { verified: '可核对', stale: '来源内容已变化', unavailable: '本机读不到原件', mismatched: '原工程身份不符' } as const;
const scopeLabels = { series: '本系列', work: '仅本集' } as const;
type Result = { rows: SeriesPerformanceSearchRow[]; nextOffset: number | null; sourceOffset: number; nextSourceOffset: number | null };
type ObservePerformance = Extract<DesktopSeriesCommand, { action: 'observe-performance' }>;
type WindowRange = { occurrence: ObservePerformance['occurrence']; startFrame: number; endFrame: number; fps: number; pageSize: 1 | 6 };
type SavedWindow = { label: string; range: WindowRange; startFrame: number; frames: { png: string; shotTimeMs: number }[];
  audio?: { status: 'retained-not-listened'; wav: string | Blob; startMs: number; endMs: number };
  continuous?: ObservePerformance };
type WindowReceipt = Pick<SavedWindow, 'frames' | 'audio'>;

function readWindowReceipt(data: Record<string, unknown>, range: WindowRange, startFrame: number, count: number, soundScope?: 'approved-range' | 'none'): WindowReceipt {
  const frames = data.frames;
  if (data.sourceToken !== range.occurrence.token || data.fps !== range.fps || !Array.isArray(frames) ||
      frames.length !== count || frames.some((frame, index) => typeof frame?.png !== 'string' ||
        frame.shotTimeMs !== frameTimeMs(startFrame + index, range.fps))) {
    throw new Error('画格回执与获准区间不符，请重新读取本窗口。');
  }
  const audio = data.audio;
  let retained: SavedWindow['audio'];
  if (typeof audio === 'object' && audio !== null && 'status' in audio &&
      audio.status === 'retained-not-listened' && 'wav' in audio && typeof audio.wav === 'string' &&
      'startMs' in audio && audio.startMs === frameTimeMs(startFrame, range.fps) &&
      'endMs' in audio && audio.endMs === (soundScope === 'approved-range' ? range.occurrence.endMs :
        Math.min(frameTimeMs(startFrame + count, range.fps), range.occurrence.endMs))) {
    retained = { status: 'retained-not-listened', wav: audio.wav, startMs: audio.startMs as number, endMs: audio.endMs as number };
  }
  return { frames, ...(retained && { audio: retained }) };
}

/** Reuse the native observation PCM validator for the one whole-range mix. */
function validatedPcm(sound: NonNullable<SavedWindow['audio']>) {
  if (typeof sound.wav !== 'string' || !sound.wav.startsWith('data:audio/wav;base64,'))
    throw new Error('同期声没有可核对的 WAV。');
  const raw = atob(sound.wav.slice('data:audio/wav;base64,'.length));
  const bytes = Uint8Array.from(raw, byte => byte.charCodeAt(0));
  const duration = sound.endMs - sound.startMs;
  return clipObservationPcmPrefix(bytes, duration, 1000, duration);
}

function SavedWindowPlayback({ value, validate }: { value: SavedWindow; validate?: () => Promise<boolean> }) {
  const [index, setIndex] = useState(0);
  const [blobUrl, setBlobUrl] = useState<string>();
  const [playing, setPlaying] = useState(false);
  const [checking, setChecking] = useState(false);
  const [playError, setPlayError] = useState('');
  const audio = useRef<HTMLAudioElement>(null);
  const validation = useRef(0);
  const sound = value.audio;
  useLayoutEffect(() => {
    if (typeof sound?.wav === 'string' || !sound) return;
    const url = URL.createObjectURL(sound.wav);
    setBlobUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [sound]);
  useLayoutEffect(() => {
    let animation = 0;
    const tick = () => {
      const player = audio.current;
      if (player && sound) {
        const ms = sound.startMs + player.currentTime * 1000;
        // The authorized frames are contiguous. Walk backward/forward only
        // through this same retained sequence, binary search even on seek.
        let low = 0, high = value.frames.length;
        while (low + 1 < high) {
          const mid = Math.floor((low + high) / 2);
          if (value.frames[mid]!.shotTimeMs <= ms) low = mid;
          else high = mid;
        }
        setIndex(low);
      }
      animation = requestAnimationFrame(tick);
    };
    if (sound) tick();
    const player = audio.current;
    return () => { validation.current++; cancelAnimationFrame(animation); player?.pause(); };
  }, [sound, value.frames]);
  async function play() {
    const player = audio.current;
    if (!player) return;
    if (!player.paused) { player.pause(); return; }
    const attempt = ++validation.current;
    setChecking(true); setPlayError('');
    try {
      if (!await validate?.() || validation.current !== attempt || audio.current !== player) return;
      if (player.ended) player.currentTime = 0;
      player.playbackRate = 1;
      await player.play();
    } catch {
      if (validation.current === attempt) setPlayError('同期声未能播放，请重试。');
    } finally {
      if (validation.current === attempt) setChecking(false);
    }
  }
  const url = typeof sound?.wav === 'string' ? sound.wav : blobUrl;
  return <section aria-label="连续获准画格"><p>{value.label}（{sound ? '获准范围同期声，尚未试听核验' : '本窗口未提供同期声，不是有声回放'}）</p>
    {sound && <><img src={value.frames[index]?.png} alt={(value.frames[index]?.shotTimeMs ?? sound.startMs) + 'ms'} width={320}/>
      <audio ref={audio} src={url} controls={!value.continuous} preload="metadata" aria-label="获准范围同期声"
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
        onRateChange={event => { if (value.continuous && event.currentTarget.playbackRate !== 1) event.currentTarget.playbackRate = 1; }}/>
      {value.continuous && <Button variant="secondary" disabled={checking || !url} onClick={() => void play()}>{playing ? '暂停' : '原速播放'}</Button>}
      {playError && <p role="alert">{playError}</p>}
    </>}
    {!value.continuous && value.frames.map(frame => <figure key={frame.shotTimeMs}><img src={frame.png} alt={frame.shotTimeMs + 'ms'} width={240}/><figcaption>{frame.shotTimeMs}ms</figcaption></figure>)}
  </section>;
}

type Flashback = {sourceToken:string;shotId:string;selection:ProjectResourceImportSelection;sourceEpisode:string;sourceSkinName:string;sourceRange:{startMs:number;endMs:number};note:string;items:{supported:boolean;reason?:string}[]};

export function SeriesPerformanceSearchPanel({ editor, seriesId, episodeId, permissionEpoch, onSourceInvalidated, onChooseReference }: {
  editor: WorkbenchPerformanceScope; seriesId: string; episodeId: string; permissionEpoch: number;
  onSourceInvalidated(): void;
  onChooseReference?: (choice: { selection: DirectorStyleComparison['selection']; token: string; label: string }) => void;
}) {
  const [receiver,setReceiver]=useState('');
  // A receiver change takes effect for pending callbacks before React renders the new selection.
  const receiverChoice=useRef({id:'',version:0});
  function chooseReceiver(id:string) {
    if (receiverChoice.current.id===id) return;
    receiverChoice.current={id,version:receiverChoice.current.version+1};
    setReceiver(id);
    setFlashback(current=>current?.selection.kind==='character-action'?undefined:current);
  }
  const [counterexamples,setCounterexamples]=useState(false);
  const [newIntent,setNewIntent]=useState('');
  const [storyTime,setStoryTime]=useState('');
  const [flashback,setFlashback]=useState<Flashback & {receiverVersion?:number}>();
  const [input, setInput] = useState('');
  const [result, setResult] = useState<Result>();
  const [still, setStill] = useState<{ png: string; label: string }>();
  const [windowFrames, setWindowFrames] = useState<SavedWindow>();
  const [busy, setBusy] = useState(false);
  const [preparingContinuous, setPreparingContinuous] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  useLayoutEffect(() => {
    setResult(undefined); setStill(undefined); setWindowFrames(undefined); setFlashback(undefined); setBusy(false); setPreparingContinuous(false); setError('');
    return () => { request.current += 1; };
  }, [permissionEpoch, editor.projectRoot, editor.projectId, editor.openInstanceId, editor.revision, editor.episodeId, seriesId, episodeId]);
  const terms = input.split(/[,，\s]+/u).map(word => word.trim()).filter(Boolean);
  const base = { name: 'series.continuity', seriesId, episodeId } as const;
  const story=storyTime.trim() ? Number(storyTime) : undefined;
  const storyValid=story===undefined || Number.isSafeInteger(story) && story>=0;
  const storyFilter={...(story===undefined?{}:{storyTime:story}),...(counterexamples && { performanceUsage: 'counterexample' as const })};

  async function run(command: Extract<DesktopSeriesCommand, { action: 'search-performances' | 'observe-performance' | 'prepare-flashback' }>,
    label?: string, range?: WindowRange) {
    const target=command.action==='prepare-flashback' && command.currentCharacterId ? receiverChoice.current : undefined;
    if (target && command.action==='prepare-flashback' && target.id!==command.currentCharacterId) return;
    const serial = ++request.current;
    setBusy(true); setError(''); setStill(undefined); setWindowFrames(undefined); setFlashback(undefined);
    if (command.action === 'search-performances') setResult(undefined);
    try {
      const response = await window.pandaStage.project.seriesPerformance({ editor, command });
      if (serial !== request.current) return;
      if (!response.ok) {
        if (command.action === 'observe-performance' &&
            (response.code === 'REVISION_CONFLICT' || response.code === 'STALE_SESSION' || response.code === 'NOT_FOUND')) {
          setResult(undefined);
          onSourceInvalidated();
        }
        setError(response.message);
        return;
      }
      if (command.action === 'search-performances') setResult(response.data as Result);
      else if (command.action==='prepare-flashback') {
        const prepared=response.data as Flashback;
        if (target) {
          if (target!==receiverChoice.current) return;
          if (prepared.selection.kind!=='character-action' || prepared.selection.actionTarget?.characterId!==target.id) {
            setError('接收角色已变化，请重新准备仅借动作。'); return;
          }
          setFlashback({...prepared,receiverVersion:target.version});
        } else setFlashback(prepared);
      }
      else if (command.frameWindow && label && range) {
        const { startFrame, count } = command.frameWindow;
        setWindowFrames({ label, range, startFrame, ...readWindowReceipt(response.data, range, startFrame, count) });
      }
      else if (typeof response.data.png === 'string' && label) setStill({ png: response.data.png, label });
    } catch (cause) { if (serial === request.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (serial === request.current) setBusy(false); }
  }

  function readWindow(range: WindowRange, startFrame: number, label: string) {
    if (busy || startFrame < range.startFrame || startFrame > range.endFrame) return;
    void run({ ...base, action: 'observe-performance', occurrence: range.occurrence,
      timeMs: frameTimeMs(startFrame, range.fps), frameWindow: { startFrame, count: Math.min(range.pageSize, range.endFrame - startFrame + 1) },
      jobId: crypto.randomUUID() }, label, range);
  }

  // Retain only one explicit candidate, using the ordinary retained-preview
  // byte budget; every IPC read keeps its existing six-frame / PNG limit.
  async function readContinuous(range: WindowRange, label: string) {
    if (busy) return;
    const serial = ++request.current;
    setBusy(true); setError(''); setStill(undefined); setWindowFrames(undefined); setFlashback(undefined);
    setPreparingContinuous(true);
    const frames: SavedWindow['frames'] = [];
    let audio: SavedWindow['audio'];
    let retainedBytes = 0, lastCommand: ObservePerformance | undefined;
    try {
      for (let first = range.startFrame; first <= range.endFrame; first += range.pageSize) {
        const count = Math.min(range.pageSize, range.endFrame - first + 1);
        const sound = first === range.startFrame ? 'approved-range' : 'none';
        const command = { ...base, action: 'observe-performance', occurrence: range.occurrence,
          timeMs: frameTimeMs(first, range.fps), frameWindow: { startFrame: first, count, sound }, jobId: crypto.randomUUID() } as const;
        const response = await window.pandaStage.project.seriesPerformance({ editor, command });
        if (serial !== request.current) return;
        if (!response.ok) {
          if (['REVISION_CONFLICT','STALE_SESSION','NOT_FOUND'].includes(response.code)) {
            setResult(undefined); onSourceInvalidated();
          }
          throw new Error(response.message);
        }
        const page = readWindowReceipt(response.data, range, first, count, sound);
        if (sound === 'approved-range') {
          if (!page.audio) throw new Error('整段同期声缺失或超出保存回看容量，仍可单独读取窗口。');
          const pcm = validatedPcm(page.audio);
          retainedBytes += pcm.byteLength;
          audio = { ...page.audio, wav: new Blob([new Uint8Array(pcm).buffer], { type: 'audio/wav' }) };
        }
        // Base64 strings reside in renderer memory as strings. Count them
        // conservatively, plus the one native PCM retained by the Blob.
        retainedBytes += page.frames.reduce((sum, frame) => sum + frame.png.length * 2, 0);
        if (retainedBytes > MAX_RETAINED_PREVIEW_CANDIDATE_BYTES)
          throw new Error('连续回看超出已保留预览容量；请继续使用逐窗核对。');
        frames.push(...page.frames);
        lastCommand = command;
      }
      if (!audio || !lastCommand) throw new Error('没有获准的连续音画。');
      setWindowFrames({ label, range, startFrame: range.startFrame, frames, continuous: lastCommand, audio });
    } catch (cause) {
      if (serial === request.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally { if (serial === request.current) { setBusy(false); setPreparingContinuous(false); } }
  }

  async function validateContinuous(value: SavedWindow) {
    if (!value.continuous?.frameWindow) return false;
    const serial = request.current;
    try {
      // Re-read the final already-created job by its exact ID before any new
      // playback, not a new capture or permission inferred from cached bytes.
      const response = await window.pandaStage.project.seriesPerformance({ editor, command: value.continuous });
      if (serial !== request.current) return false;
      if (!response.ok) {
        if (['REVISION_CONFLICT','STALE_SESSION','NOT_FOUND'].includes(response.code)) {
          setResult(undefined); onSourceInvalidated();
        }
        throw new Error(response.message);
      }
      const { startFrame, count, sound } = value.continuous.frameWindow;
      const page = readWindowReceipt(response.data, value.range, startFrame, count, sound);
      if (sound === 'approved-range') {
        if (!page.audio) throw new Error('获准同期声已不可用，请重新读取。');
        validatedPcm(page.audio);
      }
      if (page.frames.some((frame, index) => frame.png !== value.frames[startFrame - value.startFrame + index]?.png))
        throw new Error('留档画面已变化，请重新读取。');
      return true;
    } catch (cause) {
      if (serial === request.current) { setWindowFrames(undefined); setError(cause instanceof Error ? cause.message : String(cause)); }
      return false;
    }
  }

  async function applyFlashback(){
    const active=flashback,live=editorProjectStore.getSnapshot();
    if(!active || !live || live.project.id!==editor.projectId || live.revision!==editor.revision ||
      editorProjectStore.getProjectInstanceId()!==editor.openInstanceId)return;
    if (active.selection.kind==='character-action' &&
        (active.receiverVersion!==receiverChoice.current.version ||
          active.selection.actionTarget?.characterId!==receiverChoice.current.id ||
          !live.project.characters.some(row=>row.id===receiverChoice.current.id && row.mode==='adaptive-parts'))) {
      setFlashback(undefined);setError('接收角色已变化，请重新准备仅借动作。');return;
    }
    const serial=++request.current;
    setBusy(true);setError('');
    try{
      const result=await commitCrossProjectResourceImport({sourceToken:active.sourceToken,resources:[active.selection],
        reuseIdenticalAssets:false,historyLabel:'独立回忆镜头'});
      if(serial!==request.current)return;
      if(!result.ok){setError(result.message);return;}
      setFlashback(undefined);onSourceInvalidated();
    }catch(error){if(serial===request.current)setError(error instanceof Error?error.message:'回忆导入失败。');}
    finally{if(serial===request.current)setBusy(false);}
  }

  const availableReceivers=editorProjectStore.getSnapshot()?.project.characters.filter(row=>row.mode==='adaptive-parts')??[];
  return <details onToggle={event => {
    if (!event.currentTarget.open && (windowFrames || preparingContinuous)) {
      request.current++; setWindowFrames(undefined); setPreparingContinuous(false); setBusy(false);
    }
  }}>
    <summary>按用途、台词或理由找回已登记表演</summary>
    <form onSubmit={event => { event.preventDefault(); if (!busy && storyValid && terms.length > 0 && terms.length <= 6)
      void run({ ...base, action: 'search-performances', terms, ...storyFilter }); }}>
      <label>剧情用途、台词或理由<input maxLength={256} placeholder="如：五湖，见蛇" disabled={busy} value={input}
        onChange={event => { setInput(event.target.value); setResult(undefined); setStill(undefined);setWindowFrames(undefined);setFlashback(undefined); }}/></label>
      {!onChooseReference && <label><input type="checkbox" checked={counterexamples} disabled={busy} onChange={event=>{setCounterexamples(event.target.checked);setResult(undefined);setStill(undefined);setWindowFrames(undefined);setFlashback(undefined);setNewIntent('');}}/>显式查反例（非推荐）</label>}
      <label>剧情时点（可选）<input type="number" min={0} value={storyTime} disabled={busy}
        onChange={event=>{setStoryTime(event.target.value);setResult(undefined);setStill(undefined);setWindowFrames(undefined);setFlashback(undefined);}} /></label>
      <Button type="submit" disabled={busy || !storyValid || terms.length === 0 || terms.length > 6}>查找获准旧作</Button>
    </form>
    {result && !result.rows.length && <p>没有找到可显示的记录。可改用剧情用途、角色名或其他说法查找。</p>}
    {result?.nextSourceOffset != null && <p>本次只核对一批作品，还有其他来源。</p>}
    {error && <p role="alert">{error}</p>}
    {result && <ul>{result.rows.map(row => {
      const source = row.source;
      const context = source?.context;
      const heading = row.purpose.trim() || row.reason.trim();
      const reason = row.reason.trim() === heading ? '' : row.reason.trim();
      const conditions = [heading, reason].includes(row.conditions.trim()) ? '' : row.conditions.trim();
      const label = source && source.actorName + ' · ' + source.layerName + ' · ' + source.shotName;
      return <li key={JSON.stringify([row.sourceEpisodeId, row.resourceRecordId, row.scope, context?.occurrence.token])}>
        <p>{row.episodeLabel} {row.story && `（剧情 ${row.story.start}–${row.story.end}）`} · {heading || '已认可表演'} · {scopeLabels[row.scope]} · {row.performanceUsage === 'counterexample' ? '反例（原否决保留） · ' : ''}{statuses[row.status]}{onChooseReference && ' · 保存记录 ' + row.sourceRecordedAt.slice(0,10)}</p>
        {row.status !== 'verified' ? <p>仅保留获准理由，片段不能借。</p> :
          (reason || conditions) && <p>{[reason, conditions && ('适用条件：' + conditions)].filter(Boolean).join(' · ')}</p>}
        {source && <><p>{label} · {source.actionName} · {source.startMs}–{source.endMs} ms
          {source.identities.length === 1 ? ` · 系列角色：${source.identities[0]!.label}` : ''}</p>
          {!onChooseReference && source.borrowOccurrence && row.performanceUsage !== 'counterexample' && row.sourceEpisodeId!==episodeId && <Button variant="secondary" disabled={busy}
            onClick={()=>void run({...base,action:'prepare-flashback',occurrence:source.borrowOccurrence!})}>借这段旧造型和动作拍回忆</Button>}
          {!onChooseReference && source.borrowOccurrence && row.sourceEpisodeId!==episodeId && <div>
            <label>保留现时造型，仅借动作至<select value={receiver} disabled={busy} onChange={event=>chooseReceiver(event.target.value)}>
              <option value="">选择本集角色</option>{availableReceivers.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
            {row.performanceUsage === 'counterexample' && <label>本次借用的新用途<input maxLength={256} value={newIntent} disabled={busy} onChange={event=>{setNewIntent(event.target.value);setFlashback(undefined);}} /></label>}
            <Button variant="secondary" disabled={busy || !receiver || row.performanceUsage === 'counterexample' && !newIntent.trim()} onClick={()=>void run({...base,action:'prepare-flashback',
              occurrence:source.borrowOccurrence!,currentCharacterId:receiver,
              ...(row.performanceUsage === 'counterexample' && { counterexampleIntent: newIntent.trim() })})}>仅借动作（保留现时衣服）</Button>
          </div>}
          {source.dialogueEvidence?.map((line,index)=><p key={index}>台词 {line.startMs}–{line.endMs}ms：{line.text}</p>)}
          {!!source.dialogueEvidenceOmitted && <p>另有 {source.dialogueEvidenceOmitted} 条完整获准台词已参与检索，本次仅列有界证据。</p>}
          <p>区间内本角色有 {source.expressionEventCount} 个表情事件。</p>
          {context && label !== undefined ? <>
            <p>保存的起点手动机位 {context.manualCameraAtStart.zoom.toFixed(2)}×；
              {context.authoredAudio.length ? '音轨 ' + context.authoredAudio.map(clip => clip.name + (clip.muted ? '（静音）' : '')).join('、') : '本区间无镜头音轨'}
              （未试听）。</p>
            {!onChooseReference && row.performanceUsage !== 'counterexample' && <details><summary>借用获准机位与真实切点的引用</summary>
              <p>在“只借取景与切点”选择“系列已认可场景”，粘贴此引用；将重新核对当前权限和保存的实际三段，不会借入对白或原声。</p>
              <textarea aria-label="已认可摄影场景引用" readOnly value={JSON.stringify({ seriesId, ...context.occurrence })} onFocus={event => event.currentTarget.select()} />
            </details>}
            {onChooseReference && row.performanceUsage !== 'counterexample' && <Button variant="secondary" disabled={busy}
              onClick={() => {
                const { resourceRecordId, shotId, layerId, eventId, startMs, endMs, token } = context.occurrence;
                onChooseReference({ selection: { seriesId, resourceRecordId, shotId, layerId, eventId, startMs, endMs }, token,
                  label: row.episodeLabel + ' · ' + source.shotName + ' · ' + row.sourceRecordedAt.slice(0,10) });
              }}>选为本段风格对照</Button>}
            <Button variant="secondary" disabled={busy} onClick={() => void run({ ...base, action: 'observe-performance',
              occurrence: context.occurrence, timeMs: context.occurrence.startMs, jobId: crypto.randomUUID() }, label)}>回看这次出镜首帧</Button>
            {row.performanceUsage === 'counterexample' && <Button variant="secondary" disabled={busy} onClick={() => void run({ ...base, action: 'observe-performance',
              occurrence: context.occurrence, timeMs: context.occurrence.endMs - 1, jobId: crypto.randomUUID() }, label)}>回看该段末帧</Button>}
            {context.frameWindow && <> <Button variant="secondary" disabled={busy} onClick={() => void readContinuous({
              ...context.frameWindow!, occurrence: context.occurrence,
              pageSize: windowFrames?.range.occurrence.token === context.occurrence.token && windowFrames.range.pageSize === 1 ? 1 : 6,
            }, label)}>准备获准范围连续原速回看</Button>
              <Button variant="secondary" disabled={busy} onClick={() => {
              const range = { ...context.frameWindow!, occurrence: context.occurrence, pageSize: 6 as const };
              readWindow(range, range.startFrame, label);
            }}>核对获准起始连续画格（按窗口读取同期声）</Button>
              <Button variant="secondary" disabled={busy} onClick={() => {
                const range = { ...context.frameWindow!, occurrence: context.occurrence, pageSize: 1 as const };
                readWindow(range, range.startFrame, label);
              }}>按单画格窗口核对（图像过大时）</Button>
            </>}
          </> : <p>只有角色表演获准或整镜已变化，不能查看机位、音轨和整镜原帧。</p>}
        </>}
      </li>;
    })}</ul>}
    {result?.nextOffset != null && <Button variant="secondary" disabled={busy}
      onClick={() => void run({ ...base, action: 'search-performances', terms, ...storyFilter, offset: result.nextOffset!, sourceOffset: result.sourceOffset })}>下一页</Button>}
    {result?.nextSourceOffset != null && <Button variant="secondary" disabled={busy}
      onClick={() => void run({ ...base, action: 'search-performances', terms, ...storyFilter, sourceOffset: result.nextSourceOffset! })}>继续查下一批作品</Button>}
    {flashback && <section aria-label="回忆新镜确认">
      <p>来源：{flashback.sourceEpisode} · {flashback.sourceSkinName} · {flashback.sourceRange.startMs}–{flashback.sourceRange.endMs}ms</p>
      <p>{flashback.note}</p>
      {flashback.items.filter(row=>!row.supported).map((row,index)=><p key={index}>{row.reason}</p>)}
      <Button disabled={busy || !flashback.items.some(row=>row.supported)} onClick={()=>void applyFlashback()}>{flashback.selection.kind==='whole-shot'?'确认独立新镜':'确认只借动作'}</Button>
      <Button disabled={busy} variant="secondary" onClick={()=>setFlashback(undefined)}>取消</Button>
    </section>}
    {preparingContinuous && <Button variant="secondary" onClick={() => {
      request.current++; setPreparingContinuous(false); setBusy(false);
    }}>取消准备回看</Button>}
    {windowFrames && <section aria-label="获准区间逐窗核对">
      {windowFrames.continuous ? <p>连续原速回看：从首个获准原生画格开始，共 {windowFrames.frames.length} 格，实际同期声 {windowFrames.audio?.startMs}–{windowFrames.audio?.endMs}ms。</p> :
        <p>本窗口：区间第 {windowFrames.startFrame - windowFrames.range.startFrame + 1}–{windowFrames.startFrame - windowFrames.range.startFrame + windowFrames.frames.length} 画格，共 {windowFrames.range.endFrame - windowFrames.range.startFrame + 1} 格。逐窗手动读取，不代表整段已连续播放。</p>}
      <SavedWindowPlayback key={windowFrames.continuous?.jobId ?? String(windowFrames.startFrame)} value={windowFrames}
        validate={windowFrames.continuous ? () => validateContinuous(windowFrames) : undefined}/>
      {windowFrames.continuous ? <Button variant="secondary" onClick={() => { request.current++; setWindowFrames(undefined); }}>关闭回看</Button> : <>
        <Button variant="secondary" disabled={busy || windowFrames.startFrame === windowFrames.range.startFrame}
          onClick={() => readWindow(windowFrames.range, Math.max(windowFrames.range.startFrame, windowFrames.startFrame - windowFrames.range.pageSize), windowFrames.label)}>上一窗口</Button>
        <Button variant="secondary" disabled={busy || windowFrames.startFrame + windowFrames.frames.length > windowFrames.range.endFrame}
          onClick={() => readWindow(windowFrames.range, windowFrames.startFrame + windowFrames.frames.length, windowFrames.label)}>下一窗口</Button>
      </>}
    </section>}
    {still && <figure><img src={still.png} alt={still.label} width={384}/><figcaption>{still.label}</figcaption></figure>}
  </details>;
}
