import { useMemo, useState } from 'react';
import {
  audioClipSourceTimeMs,
  frameIndexForTimeMs,
  frameTimeMs,
  lastValidFrameTime,
  LayerMotionService,
  resolveTimelineFrameTime,
  type AudioMotionDraft,
  type Layer,
  type Project,
  type Shot,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { buildWaveformPeaks, sampleAudioMotionLevels } from '../timeline/audioWaveformGeometry';
import { useTimelineAudio } from '../timeline/useTimelineAudio';

const motion = new LayerMotionService();
const ROLE_LABEL = { dialogue: '对白', bgm: 'BGM', sfx: '音效' } as const;
const WAVEFORM_WIDTH = 120;

export function AudioMotionControls({ shot, layer, onPreview, onApplied, embedded = false, suspended = false }: {
  shot: Shot;
  layer: Layer;
  onPreview?: (draft: Project, startMs: number) => void;
  onApplied?: () => void;
  embedded?: boolean;
  suspended?: boolean;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [clipId, setClipId] = useState('');
  const [start, setStart] = useState<number>();
  const [end, setEnd] = useState<number>();
  const [property, setProperty] = useState<AudioMotionDraft['property']>('vertical');
  const [strength, setStrength] = useState(45);
  const [replace, setReplace] = useState(false);
  const [error, setError] = useState('');
  const instance = editorProjectStore.getProjectInstanceId();
  const revision = editorProjectStore.getSnapshot()?.revision;
  const clip = shot.audioClips.find(({ id }) => id === clipId);
  const audio = useTimelineAudio(shot.id, clip, (open || embedded) && !suspended);
  const frame = frameIndexForTimeMs(clip?.startMs ?? 0);
  const firstMs = frameTimeMs(clip && frameTimeMs(frame) < clip.startMs ? frame + 1 : frame);
  const finalMs = lastValidFrameTime(clip?.endMs ?? 0);
  const startMs = resolveTimelineFrameTime(start ?? firstMs, shot.durationMs);
  const endMs = resolveTimelineFrameTime(end ?? finalMs, shot.durationMs);
  const legal = Boolean(clip && startMs >= clip.startMs && endMs <= clip.endMs && endMs > startMs);
  const levels = useMemo(() => legal && clip && audio.samples
    ? sampleAudioMotionLevels(audio.samples, clip, startMs, endMs) : [],
  [legal, clip, audio.samples, startMs, endMs]);
  const peaks = useMemo(() => audio.samples ? buildWaveformPeaks(audio.samples.buffer) : undefined, [audio.samples]);
  const waveform = useMemo(() => {
    if (!clip || !audio.samples || !peaks) return undefined;
    const { sourceStartMs } = audio.samples;
    const from = audioClipSourceTimeMs(clip, clip.startMs) - sourceStartMs;
    const slice = (clip.endMs - clip.startMs) / WAVEFORM_WIDTH;
    return Array.from({ length: WAVEFORM_WIDTH }, (_, i) => {
      const [low, high] = peaks(from + i * slice, from + (i + 1) * slice);
      return `M${i + 0.5},${14 - high * 13}V${14 - low * 13}`;
    }).join('');
  }, [clip, audio.samples, peaks]);
  const ready = legal && !layer.locked && !suspended && levels.some(({ level }) => level > 0);

  const run = (preview: boolean): void => {
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot || snapshot.revision !== revision || instance !== editorProjectStore.getProjectInstanceId() ||
      shotStore.getCurrentShotId() !== shot.id || (!embedded && selectionStore.getSelectedLayerId() !== layer.id) ||
      !ready) return;
    try {
      const draft = motion.applyAudioMotion(snapshot.project, { shotId: shot.id, layerId: layer.id },
        { startMs, endMs, property, strength: strength / 100, replaceExisting: replace, levels });
      if (preview) onPreview?.(draft, startMs);
      else {
        editorProjectStore.updateProject(draft, '生成音量动作');
        onApplied?.();
      }
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法生成动作。');
    }
  };

  const controls = <>
    <label>音源<select value={clipId} onChange={(event) => {
      setClipId(event.target.value);
      setStart(undefined);
      setEnd(undefined);
      setError('');
    }}>
      <option value="">选择音频片段</option>
      {shot.audioClips.map((entry) => <option value={entry.id} key={entry.id}>
        {ROLE_LABEL[entry.role]} · {(entry.role === 'dialogue'
          ? shot.dialogues.find(({ audioClipId }) => audioClipId === entry.id)?.text : undefined) || entry.name}
      </option>)}
    </select></label>
    {clip ? <>
      {waveform ? <svg className="audio-motion-waveform" viewBox={`0 0 ${WAVEFORM_WIDTH} 28`}
        preserveAspectRatio="none" role="img" aria-label="音源波形与所选时间范围">
        {legal ? <rect x={(startMs - clip.startMs) / (clip.endMs - clip.startMs) * WAVEFORM_WIDTH}
          width={(endMs - startMs) / (clip.endMs - clip.startMs) * WAVEFORM_WIDTH} height="28" /> : null}
        <path d={waveform} />
      </svg> : null}
      <label>起点 (ms)<input type="number" min={firstMs} max={finalMs} value={start ?? firstMs}
        onChange={(event) => { setStart(event.target.valueAsNumber || 0); setError(''); }} /></label>
      <label>终点 (ms)<input type="number" min={firstMs} max={finalMs} value={end ?? finalMs}
        onChange={(event) => { setEnd(event.target.valueAsNumber || 0); setError(''); }} /></label>
      {legal && (start !== undefined || end !== undefined) ? <output>{startMs}–{endMs} ms</output> : null}
      <label>属性<select value={property} onChange={(event) => {
        setProperty(event.target.value === 'vertical' ? 'vertical' : 'uniform-scale');
        setError('');
      }}>
        <option value="vertical">纵向起伏</option>
        <option value="uniform-scale">均匀缩放</option>
      </select></label>
      <label>强度<input type="range" min="1" max="100" value={strength}
        onChange={(event) => setStrength(Number(event.target.value))} /><output>{strength}%</output></label>
      <label><input type="checkbox" checked={replace} onChange={(event) => {
        setReplace(event.target.checked); setError('');
      }} />替换选段内已有关键帧</label>
      {onPreview ? <Button variant="secondary" disabled={!ready} onClick={() => run(true)}>预览动作</Button> : null}
      <Button disabled={!ready} onClick={() => run(false)}>应用动作</Button>
    </> : null}
    {error ? <p role="alert">{error}</p>
      : audio.status === 'source-capacity' ? <p role="status">音频超过 64 MiB，请选择较小的音源。</p>
      : audio.status === 'capacity' ? <p role="status">音频容量不足，暂时无法读取此片段。</p>
      : audio.status === 'unavailable' ? <p role="alert">无法读取此音频片段。</p>
      : clip && !legal ? <p role="status">请选择音频范围内至少两个不同的帧。</p>
      : audio.status === 'ready' && !levels.some(({ level }) => level > 0)
        ? <p role="status">所选范围内没有可生成动作的声音。</p>
        : null}
  </>;
  return embedded ? <section className="user-motion-preset" data-testid="audio-motion-controls">{controls}</section>
    : <details className="user-motion-preset" data-testid="audio-motion-controls" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>音量生成动作</summary>{controls}
    </details>;
}
