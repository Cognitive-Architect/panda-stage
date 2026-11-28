import { useState } from 'react';
import { frameTimeMs, TIMELINE_FPS, type AudioClip } from '../../../domain';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { audioClipStore } from '../../stores/audioClipStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { NumericField } from '../../ui/NumericField';

export function StandaloneAudioInspector({ clip, title, snapshot, shotId }: {
  clip: AudioClip; title: string; snapshot: EditorProjectSnapshot; shotId: string;
}): React.JSX.Element {
  const [error, setError] = useState('');
  const instance = editorProjectStore.getProjectInstanceId();
  const scope = JSON.stringify([instance, shotId, clip.id, snapshot.revision]);
  const run = (command: () => void) => {
    if (editorProjectStore.getProjectInstanceId() !== instance || editorProjectStore.getSnapshot()?.revision !== snapshot.revision ||
      shotStore.getCurrentShotId() !== shotId || audioClipSelectionStore.getSelectedAudioClipId() !== clip.id) return;
    try { command(); setError(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '无法调整音频片段。'); }
  };
  return <section className="right-inspector-section" data-testid="standalone-audio-inspector">
    <h3>{title}</h3>
    <NumericField label="音频起始帧" scrubLabel="起始帧" value={String(Math.round(clip.startMs * TIMELINE_FPS / 1000))}
      step={1} min={0} scope={scope} onCommit={value => run(() => audioClipStore.move(clip.id, frameTimeMs(Math.round(value))))} />
    <NumericField label="音频音量百分比" scrubLabel="音量 %" value={String(Number((clip.volume * 100).toFixed(2)))}
      step={1} min={0} max={200} scope={scope} onCommit={value => run(() => audioClipStore.setVolume(clip.id, value / 100))} />
    {error && <p role="alert">{error}</p>}
  </section>;
}
