import { useEffect, useRef, useState } from 'react';
import { RecordingFinder } from './RecordingFinder';
import { EventSoundEditor } from './EventSoundEditor';
import { AudioLines, Camera, Film, Images, Layers, Play, Scissors } from 'lucide-react';
import { ReferenceMediaRangeSchema, type ReferenceMediaRange } from '../../../shared/asset-import-api';
import type { FlaLibraryOperation, FlaLibraryResult } from '../../../shared/fla-library-api';
import { audioClipStore } from '../../stores/audioClipStore';
import { layerStore } from '../../stores/layerStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button, IconButton } from '../../ui';
import { buildWaveformPeaks } from '../timeline/audioWaveformGeometry';
import { importLibraryClip } from './importLibraryClip';
import { ArsenalSequence, sequenceTitle } from './ArsenalSequence';
import { ArsenalPsd } from './ArsenalPsd';
import { AnimatedPicturePlayer } from './AnimatedPicturePlayer';
import { AssetAudioPreview } from './AssetAudioPreview';
import { applyAssetImportResponse } from './applyAssetImportResponse';
import { leaf } from './FlaPictureGrid';
import { ArsenalDossier } from './ArsenalDossier';
import { ArsenalRelatedMaterials } from './ArsenalRelatedMaterials';
import { ArsenalAuthorNotes } from './ArsenalAuthorNotes';
import { ArsenalMaterialLinks } from './ArsenalMaterialLinks';
import { ArsenalVideoGuide } from './ArsenalVideoGuide';
import type { VideoSelection } from './videoGuide';
import './arsenal-media.css';

type Page = Extract<FlaLibraryResult, { kind: 'media' }>;
export type MediaItem = Page['items'][number] & { audioMatch?: { sourceVersion: string; range: ReferenceMediaRange } };
type Item = MediaItem;
type Sample = Extract<FlaLibraryResult, { kind: 'media-preview' }>;
type Selection = Pick<Item, 'relativePath' | 'sourceVersion'> & { referenceRange?: ReferenceMediaRange };
type ImportScope = { libraryToken: string; locked: boolean; onBusy(value: boolean): void };
export type MediaControls = ImportScope & { invoke(operation: FlaLibraryOperation): Promise<FlaLibraryResult | null> };

export function AdoptMedia({ libraryToken, selection, audioRange, timedVideo, animatedImage, hasAudio, wholeSvg, locked, onBusy,
  videoGuide, usage }: ImportScope & {
  selection: Selection; audioRange?: ReferenceMediaRange; timedVideo?: boolean; animatedImage?: boolean; hasAudio?: boolean; wholeSvg?: boolean;
  videoGuide?: VideoSelection; usage?: string;
}) {
  const [adopted, setAdopted] = useState<{ id: string; instance: number; kind: 'image' | 'audio'; sha256?: string }>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const pending = useRef(false);
  function place(role: 'sfx' | 'bgm' = 'sfx') {
    if (!adopted || locked) return;
    setError('');
    setMessage('');
    const current = editorProjectStore.getSnapshot();
    if (!current || adopted.instance !== editorProjectStore.getProjectInstanceId() ||
        !current.project.assets.some(item => item.id === adopted.id && item.kind === adopted.kind &&
          (!adopted.sha256 || item.sha256 === adopted.sha256))) {
      setAdopted(undefined);
      setError('素材已变化，请重新导入。');
      return;
    }
    const shot = current.project.shots.find(row => row.id === shotStore.getCurrentShotId());
    if (!shot) { setError('请先选择镜头。'); return; }
    const startMs = timelineUiStore.getSnapshot().currentTimeMs;
    try {
      if (adopted.kind === 'audio') {
        if (startMs >= shot.durationMs) { setError('播放头已在镜头末尾，请往前移。'); return; }
        const id = audioClipStore.create(adopted.id, role, startMs, audioRange ? {
          offsetMs: audioRange.startMs, endMs: startMs + audioRange.endMs - audioRange.startMs,
        } : undefined);
        const clip = editorProjectStore.getSnapshot()?.project.shots.find(row => row.id === shot.id)
          ?.audioClips.find(item => item.id === id);
        setMessage(clip ? '已放入 ' + (clip.endMs - clip.startMs) / 1000 + ' 秒' : '已放入镜头');
      } else {
        layerStore.createFromAsset({ version: 2, type: 'asset-image', assetId: adopted.id,
          position: { x: current.project.width / 2, y: current.project.height / 2 } });
        setMessage('已放入镜头');
      }
    } catch (e) { setError(e instanceof Error ? e.message : '无法放入镜头。'); }
  }
  async function adopt(mode: 'reference' | 'animation' | 'still' | 'audio' | 'with-audio' | 'pose' | 'save' = 'reference') {
    if (pending.current || locked) return;
    const current = editorProjectStore.getSnapshot();
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    if (!current || openInstanceId == null) { setError('请先打开工程。'); return; }
    pending.current = true;
    onBusy(true);
    setError('');
    setMessage('正在导入');
    try {
      if (mode !== 'reference') {
        const target = mode === 'pose' && videoGuide?.pose ? { ...selection, referenceRange: videoGuide.pose } : selection;
        setMessage(await importLibraryClip(libraryToken, target, mode !== 'save',
          mode === 'save' ? 'animation' : mode === 'pose' ? 'still' : mode, videoGuide?.picture));
        return;
      }
      const response = await window.pandaStage.projectResourceImport.library!({ kind: 'media-import', libraryToken, ...selection,
        scope: { projectRoot: current.projectRoot, projectId: current.project.id, baseRevision: current.revision, openInstanceId } });
      if (editorProjectStore.getProjectInstanceId() !== openInstanceId) return;
      if (response.status === 'error') throw Error(response.message);
      if (response.status !== 'media-import') { setMessage(''); return; }
      const outcome = applyAssetImportResponse(response.result, editorProjectStore);
      const result = outcome.results?.[0];
      if (result?.status === 'imported' || result?.status === 'duplicate') {
        const id = result.asset?.id ?? result.duplicateOfAssetId;
        const asset = editorProjectStore.getSnapshot()?.project.assets.find(row => row.id === id);
        if (asset?.kind === 'audio' || asset?.kind === 'image') {
          setAdopted({ id: asset.id, instance: openInstanceId, kind: asset.kind, sha256: asset.sha256 });
        }
        setMessage(result.status === 'imported' ? '已导入' : '工程中已有');
      } else if (response.result.ok && response.result.status === 'cancelled') setMessage('');
      else throw Error(result?.message || outcome.status);
    } catch (e) {
      setMessage('');
      setError(e instanceof Error ? e.message : '请在工程中核对导入结果。');
    } finally { pending.current = false; onBusy(false); }
  }
  return <>
    {usage ? null : adopted ? <><Button disabled={locked} onClick={() => place()} title={adopted.kind === 'audio' ? '从播放头放入当前镜头' : '从镜头开头居中显示'}>
      {adopted.kind === 'audio' ? '放入音效' : '放入镜头'}</Button>
      {adopted.kind === 'audio' && <Button variant="secondary" disabled={locked} onClick={() => place('bgm')}>放入配乐</Button>}</>
      : animatedImage ? <Button disabled={locked} variant="secondary" onClick={() => void adopt('save')}>存为动画</Button>
      : <Button disabled={locked} variant={timedVideo || wholeSvg ? 'secondary' : undefined} title={timedVideo ? '作为视频参考导入' : undefined}
          onClick={() => void adopt()}>{selection.referenceRange ? '导入选段' : audioRange ? '导入原声' : wholeSvg ? '导入整图' : '导入素材'}</Button>}
    {adopted?.kind==='audio' && adopted.sha256 && audioRange &&
      <EventSoundEditor assetId={adopted.id} version={adopted.sha256} range={audioRange} disabled={locked} />}
    {timedVideo && usage !== 'reference' && <>
      {usage !== 'audio' && <>
      <IconButton aria-label="取图入镜" title="取选段起点的原图，放入当前镜头" variant="secondary"
        icon={<Camera size={16} />} disabled={locked} onClick={() => void adopt('still')} />
      {videoGuide?.pose && <Button variant="secondary" disabled={locked} onClick={() => void adopt('pose')}>姿势入镜</Button>}
      <Button disabled={locked} title="从播放头放入逐帧画面，不含声音" onClick={() => void adopt('animation')}>逐帧入镜</Button>
      </>}
      {hasAudio && usage !== 'picture' && <IconButton aria-label="取声入轨" title="提取原声，从播放头放入音效轨" variant="secondary"
        icon={<AudioLines size={16} />} disabled={locked} onClick={() => void adopt('audio')} />}
      {hasAudio && !usage && <Button disabled={locked} onClick={() => void adopt('with-audio')}>声画一起入镜</Button>}
    </>}
    {message && <span role="status">{message}</span>}
    {error && <span role="alert">{error}</span>}
  </>;
}

function mediaBytes(value: string) { return Uint8Array.from(atob(value), char => char.charCodeAt(0)); }

function Sound({ item, data, mimeType }: { item: Item; data: string; mimeType: string }) {
  const [playing, play] = useState(false);
  const [wave, setWave] = useState('');
  const name = leaf(item.relativePath);
  useEffect(() => {
    let gone = false;
    if (typeof OfflineAudioContext === 'undefined') return;
    void new OfflineAudioContext(1, 1, 24000).decodeAudioData(mediaBytes(data).buffer).then(buffer => {
      if (gone) return;
      const peaks = buildWaveformPeaks(buffer);
      const step = buffer.duration * 1000 / 240;
      const values = Array.from({ length: 240 }, (_, i) => peaks(i * step, (i + 1) * step));
      const scale = 46 / Math.max(0.01, ...values.map(([low, high]) => Math.max(-low, high)));
      setWave(values.map(([low, high], i) => {
        return 'M' + i + ' ' + (49 - high * scale).toFixed(1) + 'V' + (51 - low * scale).toFixed(1);
      }).join(' '));
    }).catch(() => undefined);
    return () => { gone = true; };
  }, [data]);
  return <div className="arsenal-listen">
    {wave ? <svg aria-label="声音波形" role="img" viewBox="0 0 240 100" preserveAspectRatio="none"><path d={wave} /></svg>
      : <AudioLines size={42} />}
    {playing ? <AssetAudioPreview name={name} startMs={0} onClose={() => play(false)}
      projectRoot="" assetId={item.relativePath} sha256={item.sourceVersion}
      readSavedRecording={async () => ({ bytes: mediaBytes(data), mimeType })} />
      : <Button variant="secondary" onClick={() => play(true)}><Play size={15} />试听</Button>}
  </div>;
}

export function MotionPreview({ item, preview, range, invoke, locked, positionMs }: Pick<MediaControls, 'invoke' | 'locked'> & {
  item: Item; preview: Sample; range?: ReferenceMediaRange; positionMs?: { current: number };
}) {
  const [playing, play] = useState(false);
  const [url, setUrl] = useState('');
  const completed = useRef(0);
  const [pictures, setPictures] = useState<Sample['motionFrames']>();
  const [failed, setFailed] = useState(false);
  const { relativePath } = item;
  const sourceVersion = preview.videoSourceVersion ?? item.sourceVersion;
  function fallback() {
    setUrl('');
    if (positionMs) positionMs.current = 0;
    setFailed(true);
    play(false);
  }
  useEffect(() => {
    if (!playing) return;
    completed.current = 0;
    let gone = false;
    let src: string | undefined;
    void invoke({ kind: 'media-preview', relativePath, sourceVersion, motion: preview.hasAudio ? 'with-audio' : /\.gif$/iu.test(relativePath) ? 'frames' : true,
      ...(range ? { referenceRange: range } : {}), ...(preview.videoSourceVersion ? { verifyVideo: true } : {}) }).then(value => {
      if (gone) return;
      if (value?.kind === 'media-preview' && value.motionFrames?.length) {
        setPictures(value.motionFrames);
        return;
      }
      if (value?.kind !== 'media-preview' || !value.motionBase64 || !value.motionMimeType) { fallback(); return; }
      src = URL.createObjectURL(new Blob([mediaBytes(value.motionBase64)], { type: value.motionMimeType }));
      setUrl(src);
    }).catch(() => { if (!gone) fallback(); });
    return () => { gone = true; if (src) URL.revokeObjectURL(src); };
  }, [invoke, playing, relativePath, sourceVersion, range, preview.hasAudio, preview.videoSourceVersion]);
  const name = leaf(relativePath);
  const short = (preview.durationMs ?? 0) > 10000;
  const recordTime = (event: React.SyntheticEvent<HTMLVideoElement>) => {
    if (positionMs) positionMs.current = Math.round(event.currentTarget.currentTime * 1000);
  };
  if (pictures) return <AnimatedPicturePlayer positionMs={positionMs} name={name} frames={pictures} playCount={preview.playCount ?? 0} />;
  if (url) return <video aria-label={name} src={url} controls autoPlay muted loop={!preview.playCount}
    playsInline onTimeUpdate={recordTime} onPause={recordTime} onSeeked={recordTime} onError={fallback} onEnded={event => {
      if (!preview.playCount || ++completed.current >= preview.playCount) {
        completed.current = 0;
        return;
      }
      const player = event.currentTarget;
      player.currentTime = 0;
      void player.play().catch(() => { completed.current = 0; });
    }} />;
  return <>
    <img alt={name} src={'data:image/png;base64,' + preview.pngBase64} />
    {((preview.frameCount ?? 0) > 1 || preview.hasAudio) && <Button className="arsenal-motion" disabled={locked || playing}
      title={failed ? '无法试播，请重试或缩短选段' : preview.hasAudio ? '默认静音，可在播放器中打开声音' : '静音预览'} onClick={() => play(true)}>
      <Play size={15} />{playing ? '准备中' : failed ? '重试' : short ? '试播前 10 秒' : '试播'}
    </Button>}
  </>;
}

function Clip({ item, invoke, onSource, audioCandidates, onAudioMatch, audioSearch, ...scope }: MediaControls & { audioSearch:string; item: Item; onSource(file: string): void; audioCandidates: Item[]; onAudioMatch(item: Item): void }) {
  const { relativePath, sourceVersion, kind } = item;
  const [preview, setPreview] = useState<Sample>();
  const [error, setError] = useState('');
  const [trim, setTrim] = useState(!!item.audioMatch);
  const [start, setStart] = useState(String((item.audioMatch?.range.startMs ?? 0) / 1000));
  const [end, setEnd] = useState(String((item.audioMatch?.range.endMs ?? 1000) / 1000));
  const [range, setRange] = useState<ReferenceMediaRange | undefined>(item.audioMatch?.range);
  const [previewKey, setPreviewKey] = useState('');
  const [cueResult, setCueResult] = useState<Sample>();
  const [cueBusy, setCueBusy] = useState(false);
  const cueGeneration = useRef(0);
  const [cueError, setCueError] = useState('');
  const [cuePin, setCuePin] = useState<string | undefined>(item.audioMatch?.sourceVersion);
  const [review, setReview] = useState(false);
  const [videoGuide, setVideoGuide] = useState<VideoSelection>();
  const [usage, setUsage] = useState('');
  const [similar, setSimilar] = useState<{ key: string; result: Extract<FlaLibraryResult, { kind: 'audio-similar' }> }>();
  const [similarBusy, setSimilarBusy] = useState(false);
  const [similarError, setSimilarError] = useState('');
  const similarCandidates = audioCandidates.filter(row => row.kind === 'audio' && !row.availability && row.relativePath !== relativePath).slice(0, 12);
  async function findSimilar() {
    if (!preview?.audioSourceVersion || !preview.previewRange || similarBusy || !similarCandidates.length) return;
    setSimilarBusy(true); setSimilarError(''); setSimilar(undefined);
    try {
      const result = await invoke({ kind: 'audio-similar', reference: {
        relativePath, sourceVersion: preview.audioSourceVersion, range: preview.previewRange,
      }, candidates: similarCandidates.map(({ relativePath, sourceVersion }) => ({ relativePath, sourceVersion })) });
      if (result?.kind !== 'audio-similar') throw Error('声音比较未完成。');
      setSimilar({ key: requestedKey, result });
    } catch (e) { setSimilarError(e instanceof Error ? e.message : '声音比较未完成。'); }
    finally { setSimilarBusy(false); }
  }
  async function findCue(videoCue: 'movement' | 'shot-change') {
    const generation = ++cueGeneration.current;
    setCueBusy(true); setCueError(''); setCueResult(undefined);
    try {
      const result = await invoke({ kind: 'media-preview', relativePath, sourceVersion: preview?.videoSourceVersion ?? sourceVersion,
        verifyVideo: true, videoCue });
      if (cueGeneration.current !== generation) return;
      if (result?.kind !== 'media-preview' || !result.videoCueResult || !result.videoSourceVersion) {
        setCueError('无法确认原片中的变化。'); return;
      }
      setCueResult(result);
    } catch (e) {
      if (cueGeneration.current === generation) setCueError(e instanceof Error ? e.message : '无法确认原片中的变化。');
    } finally { if (cueGeneration.current === generation) setCueBusy(false); }
  }
  function clearCues() {
    cueGeneration.current++; setCueBusy(false); setCueResult(undefined); setCueError('');
  }
  const requestedKey = JSON.stringify([relativePath, cuePin ?? sourceVersion, range]);
  const parsed = ReferenceMediaRangeSchema.safeParse({ startMs: Math.round(Number(start) * 1000), endMs: Math.round(Number(end) * 1000) });
  const draft = start && end && parsed.success ? parsed.data : undefined;
  const changed = trim && (!draft || draft.startMs !== range?.startMs || draft.endMs !== range.endMs);
  const currentVideo = kind === 'video' && !changed && previewKey === requestedKey && videoGuide &&
    videoGuide.sourceVersion === preview?.videoSourceVersion && videoGuide.range.startMs === range?.startMs &&
    videoGuide.range.endMs === range.endMs ? videoGuide : undefined;
  function chooseVideo(found: ReferenceMediaRange, pin?: string, guide?: VideoSelection) {
    setCuePin(pin);
    setVideoGuide(guide); clearCues();
    setTrim(true); setStart(String(found.startMs / 1000)); setEnd(String(found.endMs / 1000)); setRange(found);
    setReview(false);
  }
  useEffect(() => {
    let gone = false;
    setError('');
    setPreview(undefined);
    void invoke({ kind: 'media-preview', relativePath, sourceVersion: cuePin ?? sourceVersion,
      ...(range ? kind === 'audio' ? { auditionRange: range } : { referenceRange: range } : {}), ...(kind === 'video' ? { verifyVideo: true } : kind === 'audio' ? { verifyAudio: true } : {}) })
      .then(value => {
        if (gone) return;
        if (value?.kind !== 'media-preview') { setError('请重新选择素材。'); return; }
        setPreview(value); setPreviewKey(requestedKey);
      }).catch(e => { if (!gone) setError(e instanceof Error ? e.message : '读取失败'); });
    return () => { gone = true; };
  }, [invoke, relativePath, sourceVersion, cuePin, kind, range, requestedKey]);
  if (kind === 'psd') {
    if (preview?.psd && preview.width && preview.height) {
      return <><ArsenalPsd {...scope} item={item} psd={preview.psd} width={preview.width} height={preview.height} />
        <ArsenalAuthorNotes anchor={{ relativePath, sourceVersion }} invoke={invoke} locked={scope.locked} />
        <ArsenalRelatedMaterials anchor={{ relativePath, sourceVersion }} invoke={invoke} locked={scope.locked} />
        <ArsenalDossier anchor={{ relativePath, sourceVersion }} invoke={invoke} locked={scope.locked} /></>;
    }
    return <div className="fla-symbol-image"><span role={error ? 'alert' : 'status'}>
      {error || (preview ? '未能读取可见栅格图层' : '正在读取图层')}</span></div>;
  }
  return <section className="arsenal-clip" aria-label="影音预览">
    {previewKey === requestedKey && !changed && preview?.audioBase64 && preview.mimeType
      ? <Sound key={requestedKey} item={{ ...item, sourceVersion: preview.audioSourceVersion ?? sourceVersion }} data={preview.audioBase64} mimeType={preview.mimeType} />
      : <div className="fla-symbol-image arsenal-film" title={leaf(relativePath)}>
        {kind === 'video' && (changed || requestedKey !== previewKey) ? <span role={error ? 'alert' : 'status'}>
          {error || (changed ? '待预览新选段' : '正在读取')}</span>
          : preview?.pngBase64 ? <MotionPreview key={requestedKey} item={item} preview={preview} range={range}
          invoke={invoke} locked={scope.locked || changed || previewKey !== requestedKey} />
          : error ? <span role="alert">{error}</span> : <span role="status">{!preview ? '正在读取'
            : kind === 'video' ? '暂无画面，可缩短选段' : '仅显示音频信息'}</span>}
      </div>}
    <div className="arsenal-clip-info">
      <strong title={relativePath}>{leaf(relativePath)}</strong>
      <span>{[preview?.previewRange && (preview.previewRange.startMs / 1000) + '–' + (preview.previewRange.endMs / 1000) + ' 秒',
        preview?.durationMs && (preview.previewRange ? '共 ' : '') + (preview.durationMs / 1000) + ' 秒',
        preview?.frameCount && preview.frameCount + ' 帧',
        preview?.playCount != null && (preview.playCount === 0 ? '循环' : '播放 ' + preview.playCount + ' 次'),
        preview?.sourceMimeType === 'image/webp' && 'WebP',
        preview?.width && preview.width + ' × ' + preview.height].filter(Boolean).join(' · ')}</span>
    </div>
    {kind === 'audio' && previewKey === requestedKey && preview?.audioSourceVersion && preview.previewRange &&
      <small>使用试听区间 {preview.previewRange.startMs / 1000}–{preview.previewRange.endMs / 1000} 秒 · 使用许可由创作者核对</small>}
    {kind === 'audio' && previewKey === requestedKey && !changed && preview?.audioSourceVersion && preview.previewRange && <div>
      <Button variant="secondary" disabled={scope.locked || similarBusy || !similarCandidates.length} onClick={() => void findSimilar()}>
        查本页相似声音</Button>
      {preview.audioBase64 && <RecordingFinder library={{ invoke, locked:scope.locked, search:audioSearch, open:onAudioMatch,
        reference:{version:preview.audioSourceVersion,range:preview.previewRange,relativePath} }} />}
      {similarBusy && <small role="status">正在比较本地声音</small>}
      {similarError && <small role="alert">{similarError}</small>}
      {similar?.key === requestedKey && <>
        <small>按响度、强弱变化、过零率及片段长度排序（本页最多 12 项，每项前段）。不是声音用途识别或许可核验。</small>
        <small>已比较 {similar.result.results.length}/{similar.result.requested} 项；{similar.result.skipped} 项未能比较。</small>
        {similar.result.results.map(row => <Button variant="secondary" key={row.item.relativePath} disabled={scope.locked || similarBusy}
          title={row.item.relativePath} onClick={() => onAudioMatch({ ...row.item, audioMatch: { sourceVersion: row.audioSourceVersion, range: row.range } })}>
          {leaf(row.item.relativePath)} · {row.range.startMs / 1000}–{row.range.endMs / 1000} 秒 · 特征差值 {row.distance.toFixed(2)}</Button>)}
      </>}
    </div>}
    {kind === 'video' && !changed && previewKey === requestedKey && preview?.videoEvidence && <small>
      原片 {preview.videoEvidence.range.startMs.toFixed(1)}–{preview.videoEvidence.range.endMs.toFixed(1)} ms
      {preview.videoEvidence.sample && (' · 首个可见画格：透明/半透明 ' +
        (preview.videoEvidence.sample.transparent + preview.videoEvidence.sample.translucent) + '/' +
        preview.videoEvidence.sample.pixels + ' 像素，绿色偏强 ' + preview.videoEvidence.sample.greenDominantOpaque + ' 像素')}
      {!preview.videoEvidence.sample && ' · 未能确认透明或偏绿像素'}
      {currentVideo && (currentVideo.partial ? ' · 段内第 ' : ' · 第 ') + (currentVideo.first + 1) + '–' + (currentVideo.last + 1) + ' 帧'}
      {currentVideo?.picture?.crop && ' · 取局部'}
      {currentVideo?.picture?.removeGreen && ' · 去绿'}
    </small>}
    <div className="fla-symbol-adopt">
      {kind === 'video' && <div>
        <Button variant="secondary" disabled={scope.locked || cueBusy || !!changed}
          onClick={() => setReview(true)}>动作与运镜</Button>
        {review && <ArsenalVideoGuide relativePath={relativePath} sourceVersion={preview?.videoSourceVersion ?? cuePin ?? sourceVersion}
          locked={scope.locked} invoke={invoke} range={range} initial={currentVideo}
          close={() => setReview(false)} confirm={value => chooseVideo(value.range, value.sourceVersion, value)} />}
        <Button variant="secondary" disabled={scope.locked || cueBusy || !!changed} onClick={() => void findCue('movement')}>找画面运动</Button>
        <Button variant="secondary" disabled={scope.locked || cueBusy || !!changed} onClick={() => void findCue('shot-change')}>找镜头变化</Button>
        {cueBusy && <small role="status">正在核对原片</small>}
        {cueError && <small role="alert">{cueError}</small>}
        {cueResult?.videoCueResult?.status === 'unknown' && <small>素材无法完整核对（单段最多 60 秒、1200 帧）；可手动选段。</small>}
        {cueResult?.videoCueResult?.status === 'no-observed-cue' && <small>未发现明显变化，不代表没有动作。</small>}
        {!changed && cueResult?.videoCueResult?.candidates.map(({ range: found, changedFraction }) => <Button variant="secondary"
          key={found.startMs} disabled={scope.locked || cueBusy} onClick={() => chooseVideo(found, cueResult.videoSourceVersion)}>
          {found.startMs / 1000}–{found.endMs / 1000} 秒 · 相邻画格变化 {Math.round(changedFraction * 100)}%</Button>)}
        <select aria-label="采用范围" title="按原片许可选择采用范围" disabled={scope.locked} value={usage} onChange={e => setUsage(e.target.value)}>
          <option value="">采用范围</option><option value="reference">仅试看</option>
          <option value="picture">仅画面</option><option value="audio">仅原声</option>
        </select>
        {usage && <small>已按所选许可范围隐藏其他取用方式</small>}
        {usage === 'audio' && !preview?.hasAudio && <small>当前选段未读到原声</small>}
      </div>}
      {kind === 'video' && <ArsenalMaterialLinks anchor={{ relativePath, sourceVersion }} invoke={invoke}
        locked={scope.locked} onSource={onSource} />}
      {kind !== 'video' && <><ArsenalAuthorNotes anchor={{ relativePath, sourceVersion }} invoke={invoke} locked={scope.locked} />
        <ArsenalRelatedMaterials anchor={{ relativePath, sourceVersion }} invoke={invoke} locked={scope.locked} />
        <ArsenalDossier anchor={{ relativePath, sourceVersion }} invoke={invoke} locked={scope.locked} /></>}
      <Button variant="secondary" aria-pressed={trim} disabled={scope.locked} onClick={() => {
        if (trim) { setRange(undefined); if (kind !== 'audio') { setCuePin(undefined); setVideoGuide(undefined); clearCues(); } }
        else {
          setStart('0');
          setEnd(String(Math.min(preview?.durationMs ?? 1000, kind === 'audio' ? 20000 : 60000) / 1000));
        }
        setTrim(!trim);
      }}><Scissors size={15} />选段</Button>
      {trim && <span className="arsenal-cut">
        <input type="number" aria-label="开始秒数" step="0.001" min="0" value={start} disabled={scope.locked} onChange={e => setStart(e.target.value)} />
        至
        <input type="number" aria-label="结束秒数" step="0.001" min="0" value={end} disabled={scope.locked} onChange={e => setEnd(e.target.value)} />
        秒
      </span>}
      {changed ? <Button variant="secondary" disabled={!draft || scope.locked}
        title={draft ? undefined : '结束时间需晚于开始时间，单段最长 60 秒'}
        onClick={() => kind === 'video' && draft ? chooseVideo(draft, preview?.videoSourceVersion ?? cuePin) : setRange(draft)}>预览选段</Button>
        : preview && previewKey === requestedKey && (kind !== 'video' || !!preview.videoSourceVersion) &&
          (kind !== 'audio' || (!!preview.audioSourceVersion && !!preview.previewRange && !!preview.audioBase64)) &&
          <AdoptMedia key={JSON.stringify([requestedKey, currentVideo, usage, preview.audioSourceVersion, preview.previewRange])}
          {...scope} videoGuide={currentVideo} usage={usage} audioRange={kind === 'audio' ? preview.previewRange : undefined}
          timedVideo={kind === 'video' && Boolean(preview.frameCount)} hasAudio={preview.hasAudio}
          animatedImage={!!preview.animatedImage}
          selection={{ relativePath, sourceVersion: preview.videoSourceVersion ?? preview.audioSourceVersion ?? sourceVersion, ...(kind === 'video' && range ? { referenceRange: range } : {}) }} />}
    </div>
  </section>;
}

export type MediaSearch = { search: string; filter?: Item['kind'] };
export function ArsenalMedia({ query, invoke, docked, chosen, setChosen, onSource, ...scope }: MediaControls & {
  onSource(file: string): void; query: MediaSearch; docked?: boolean; chosen?: Item; setChosen(item?: Item): void;
}) {
  const [items, setItems] = useState<Item[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [issue, setIssue] = useState('');
  const sequence = useRef(0);
  const [purpose, setPurpose] = useState('');
  const [purposeResults, setPurposeResults] = useState<Extract<FlaLibraryResult, { kind: 'audio-purpose' }>>();
  const [purposeBusy, setPurposeBusy] = useState(false);
  const purposeGeneration = useRef(0);
  const localAudio = items.filter(row => row.kind === 'audio' && !row.availability).slice(0, 12);
  async function findPurpose() {
    if (!purpose.trim() || !localAudio.length || purposeBusy) return;
    const id = ++purposeGeneration.current;
    setPurposeBusy(true); setPurposeResults(undefined);
    try {
      const result = await invoke({ kind: 'audio-purpose', purpose: purpose.trim(),
        candidates: localAudio.map(({ relativePath, sourceVersion }) => ({ relativePath, sourceVersion })) });
      if (id !== purposeGeneration.current) return;
      if (result?.kind !== 'audio-purpose') throw Error('用途查找未完成。');
      setPurposeResults(result);
    } catch (e) { if (id === purposeGeneration.current) setIssue(e instanceof Error ? e.message : '用途查找未完成。'); }
    finally { if (id === purposeGeneration.current) setPurposeBusy(false); }
  }
  async function load(offset?: number) {
    const id = ++sequence.current;
    setLoading(true);
    setIssue('');
    if (offset == null) { purposeGeneration.current++; setPurposeResults(undefined); setPurposeBusy(false); setItems([]); setChosen(undefined); setNext(null); }
    try {
      const page = await invoke({ kind: 'media', ...query, ...(offset == null ? {} : { offset }) });
      if (id !== sequence.current || page?.kind !== 'media') return;
      setItems(old => offset == null ? page.items : [...old, ...page.items]);
      setNext(page.next);
      if (page.skipped) setIssue('有 ' + page.skipped + ' 项未能读取');
    } catch (e) {
      if (id === sequence.current) setIssue(e instanceof Error ? e.message : '读取目录失败');
    } finally { if (id === sequence.current) setLoading(false); }
  }
  useEffect(() => {
    void load();
    return () => { sequence.current++; purposeGeneration.current++; };
  }, [query, invoke]);
  async function retrieve(item: Item) {
    setIssue('');
    scope.onBusy(true);
    try {
      const result = await invoke({ kind: 'retrieve-source', relativePath: item.relativePath, sourceVersion: item.sourceVersion });
      if (result?.kind !== 'source-retrieved') return;
      const updated = { ...item, sourceVersion: result.sourceVersion, availability: undefined };
      setItems(previous => previous.map(row => row === item ? updated : row));
      setChosen(updated);
    } catch (e) { setIssue(e instanceof Error ? e.message : '无法确认素材已到本机。'); }
    finally { scope.onBusy(false); }
  }
  const layered = query.filter === 'psd';
  const numbered = query.filter === 'sequence';
  const visibleName = (item: MediaItem) => (item.sequence ? sequenceTitle(item) : leaf(item.relativePath)).toLocaleLowerCase();
  const parent = (item: MediaItem) => item.relativePath.includes('/') ? item.relativePath.slice(0, item.relativePath.lastIndexOf('/')) : '根目录';
  const nameCounts = new Map<string, number>(), parentCounts = new Map<string, number>();
  const parentKey = (item: MediaItem) => JSON.stringify([visibleName(item), parent(item)]);
  for (const item of items) {
    const name = visibleName(item), key = parentKey(item);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    parentCounts.set(key, (parentCounts.get(key) ?? 0) + 1);
  }
  return <div className="arsenal-media">
    <div className="fla-symbol-list" hidden={!!(docked && chosen)} aria-label={layered ? '分层列表' : numbered ? '序列列表' : '影音列表'} onKeyDown={event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
      buttons[buttons.indexOf(event.target as HTMLButtonElement) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
    }}>
      {query.filter === 'audio' && <RecordingFinder library={{ invoke, locked:scope.locked, search:query.search, open:setChosen }}/>}
      {query.filter === 'audio' && <form onSubmit={event => { event.preventDefault(); void findPurpose(); }}>
        <input aria-label="声音用途" placeholder="本页用途或名称" value={purpose} maxLength={260} disabled={scope.locked || purposeBusy}
          onChange={event => { setPurpose(event.target.value); setPurposeResults(undefined); }} />
        <Button type="submit" variant="secondary" disabled={scope.locked || purposeBusy || !purpose.trim() || !localAudio.length}>找声音用途</Button>
        {purposeBusy && <small role="status">正在核对本页用途</small>}
        {purposeResults && <>
          <small>本页 {purposeResults.requested} 项中找到 {purposeResults.results.length} 项；{purposeResults.skipped} 项未核对。名称与档案是线索，许可另核。</small>
          {purposeResults.results.map(row => <Button key={row.item.relativePath} type="button" variant="secondary" disabled={scope.locked}
            title={row.item.relativePath} onClick={() => setChosen(row.item)}>{leaf(row.item.relativePath)} · {row.basis === 'recorded-usage' ? '用途档案：' + row.usage : '名称线索'}</Button>)}
        </>}
      </form>}
      {items.map(item => <button key={item.relativePath + item.sourceVersion} type="button" disabled={scope.locked}
        title={item.relativePath} aria-label={(nameCounts.get(visibleName(item)) ?? 0) > 1 ? item.relativePath : leaf(item.relativePath)} aria-pressed={chosen === item}
        onClick={() => setChosen(item)}>
        {item.sequence ? <span><Images size={15} />{sequenceTitle(item)} · {item.sequence.count} 帧</span>
          : <span>{item.kind === 'psd' ? <Layers size={15} /> : item.kind === 'video' ? <Film size={15} /> : <AudioLines size={15} />}{leaf(item.relativePath)}</span>}
        {(nameCounts.get(visibleName(item)) ?? 0) > 1 && <small>{parent(item)}{(parentCounts.get(parentKey(item)) ?? 0) > 1 && ' · ' + leaf(item.relativePath)}</small>}
      </button>)}
      {issue && <small>{issue}</small>}
      {loading ? <span role="status">查找中</span> : next != null
        ? <Button disabled={scope.locked} variant="secondary" onClick={() => void load(next)}>更多</Button>
        : !items.length && !issue && <span>{layered ? '未找到 PSD 画稿' : numbered ? '未找到图片序列' : '未找到影音素材'}</span>}
    </div>
    {chosen?.availability ? <section className="fla-symbol-detail" aria-label="云端素材">
      <span>{leaf(chosen.relativePath)} · {chosen.availability === 'cloud-only' ? '仅云端' : '到件待核对'}</span>
      {chosen.availability === 'cloud-only' && <Button variant="secondary" disabled={scope.locked}
        onClick={() => void retrieve(chosen)}>{chosen.kind === 'sequence' ? '取回首帧' : '取回云端素材'}</Button>}
      {chosen.kind === 'sequence' && <small>仅取回首帧；其他未到件帧需在图片库单独选择。</small>}
      {issue && <span role="alert">{issue}</span>}
    </section> : chosen?.kind === 'sequence' ? <ArsenalSequence key={chosen.relativePath + chosen.sourceVersion} item={chosen} invoke={invoke} {...scope} />
      : chosen ? <Clip key={JSON.stringify([chosen.relativePath, chosen.sourceVersion, chosen.audioMatch])} item={chosen} onSource={onSource} invoke={invoke} audioSearch={query.search} audioCandidates={items} onAudioMatch={setChosen} {...scope} />
      : !docked && <div className="fla-symbol-image">{layered ? <Layers size={36} /> : numbered ? <Images size={36} /> : <Film size={36} />}</div>}
  </div>;
}
