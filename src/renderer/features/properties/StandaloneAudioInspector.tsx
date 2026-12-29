import { ImpactTrimConflict } from '../../../domain/services/AudioClipService';
import { useImpactTrim } from '../timeline/useImpactTrim';
import { useRef, useState } from 'react';
import { AudioLines } from 'lucide-react';
import { frameTimeMs, TIMELINE_FPS, type AudioClip } from '../../../domain';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { audioClipStore } from '../../stores/audioClipStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { DecorativeIcon } from '../../ui';
import { NumericField } from '../../ui/NumericField';

export function StandaloneAudioInspector({ clip, title, snapshot, shotId, suspended = false }: {
  clip: AudioClip; title: string; snapshot: EditorProjectSnapshot; shotId: string; suspended?: boolean;
}): React.JSX.Element {
  const [error, setError] = useState('');
  const { resolveTrim, confirmDialog } = useImpactTrim(shotId, clip, setError);
  const panelRef = useRef<HTMLElement>(null);
  const asset = snapshot.project.assets.find(row => row.id === clip.assetId);
  const instance = editorProjectStore.getProjectInstanceId();
  const scope = JSON.stringify([instance, shotId, clip.id, snapshot.revision, suspended]);
  const run = (command: () => void) => {
    if (suspended || !panelRef.current?.isConnected || panelRef.current.closest('[inert], [hidden]') ||
      editorProjectStore.getProjectInstanceId() !== instance || editorProjectStore.getSnapshot()?.revision !== snapshot.revision ||
      shotStore.getCurrentShotId() !== shotId || audioClipSelectionStore.getSelectedAudioClipId() !== clip.id) return;
    try { command(); setError(''); }
    catch (cause) { if (cause instanceof ImpactTrimConflict) { void resolveTrim(cause); return; } setError(cause instanceof Error ? cause.message : '无法调整音频片段。'); }
  };
  const field = (label: string, unit: string, value: number, commit: (value: number) => void, options?: { label?: string; max?: number; precise?: number }) => (
    <div className="standalone-audio-property">
      <span>{label}</span>
      <NumericField label={options?.label ?? label + '（' + unit + '）'} scrubLabel={unit} value={String(value)}
        step={1} min={0} max={options?.max} disabled={suspended} scope={scope} scrubStartValue={options?.precise}
        onCommit={next => run(() => commit(next))} />
    </div>
  );
  return <section ref={panelRef} className="standalone-audio-properties" aria-label="音频片段属性" data-testid="standalone-audio-inspector">
    <header className="character-part-identity">
      <DecorativeIcon icon={AudioLines} size={20} />
      <div className="character-part-identity-copy">
        <strong title={title}>{title}</strong>
        <span>{clip.role === 'bgm' ? '背景音乐' : '音效'}</span>
      </div>
    </header>
    <details className="right-inspector-section" open>
      <summary>音量与位置</summary>
      {field('音量', '%', Number((clip.volume * 100).toFixed(2)), gain => audioClipStore.setVolume(clip.id, gain / 100), { label: '音频音量百分比', max: 200, precise: clip.volume * 100 })}
      {field('起始位置', '帧', Math.round(clip.startMs * TIMELINE_FPS / 1000), frame => audioClipStore.move(clip.id, frameTimeMs(Math.round(frame))), { label: '音频起始帧' })}
    </details>
    <details className="right-inspector-section">
      <summary>裁剪</summary>
      {field('裁剪入点', 'ms', clip.startMs, start => audioClipStore.trimStart(clip.id, Math.round(start)))}
      {field('裁剪出点', 'ms', clip.endMs, end => audioClipStore.trimEnd(clip.id, Math.round(end)))}
    </details>
    {clip.syncPointSourceMs !== undefined && <details className="right-inspector-section">
      <summary>响点与原录音</summary>
      <p>{asset?.name} · {clip.offsetMs}–{clip.offsetMs+clip.endMs-clip.startMs} ms</p>
      <p>原声 {clip.syncPointSourceMs} · 镜头 {clip.startMs+clip.syncPointSourceMs-clip.offsetMs} ms</p>
      <small title={asset?.sha256}>版本 {asset?.sha256?.slice(0,12) ?? '待核'}</small>
    </details>}
    {confirmDialog}
    {error && <p role="alert">{error}</p>}
  </section>;
}
