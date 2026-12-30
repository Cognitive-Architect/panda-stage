import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Pause, Play, Square } from 'lucide-react';
import { formatAssetDuration } from './AssetCard';
import { DecorativeIcon, IconButton } from '../../ui';
import { useExportForegroundPlayback } from '../../shell/exportForegroundPlayback';

type PreviewState = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

export function AssetAudioPreview({ projectRoot, assetId, sha256, name, startMs = 0, endMs, onClose, onPlayed, onSourceCheck, readSavedRecording }: {
  projectRoot: string;
  assetId: string;
  sha256: string;
  name: string;
  startMs?: number;
  endMs?: number;
  onClose(): void;
  onPlayed?(): void;
  /** Report a failed source read/decode or successful playback, not full listening. */
  onSourceCheck?(available: boolean): void;
  readSavedRecording?(): Promise<{ bytes: Uint8Array; mimeType: string }>;
}): React.JSX.Element {
  const [state, setState] = useState<PreviewState>('idle');
  useExportForegroundPlayback(state === 'loading' || state === 'playing');
  const [error, setError] = useState('');
  const generation = useRef(0);
  const loading = useRef(false);
  const [position, setPosition] = useState<{ current: number; duration: number }>();
  const player = useRef<{ element: HTMLAudioElement; dispose(): void } | null>(null);
  const playedRef = useRef(onPlayed);
  playedRef.current = onPlayed;
  const sourceCheckRef = useRef(onSourceCheck);
  sourceCheckRef.current = onSourceCheck;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const readSavedRef = useRef(readSavedRecording);
  readSavedRef.current = readSavedRecording;
  const savedRecording = Boolean(readSavedRecording);

  const stop = useCallback(() => {
    generation.current++;
    loading.current = false;
    player.current?.dispose();
    player.current = null;
  }, []);

  useLayoutEffect(() => {
    setState('idle');
    setPosition(undefined);
    return stop;
  }, [projectRoot, assetId, sha256, startMs, endMs, savedRecording, stop]);

  const start = useCallback(async () => {
    if (loading.current) return;
    const fail = (message: string, sourceUnavailable = false) => {
      if (sourceUnavailable) sourceCheckRef.current?.(false);
      stop();
      setError(message);
      setState('error');
    };
    setError('');
    const activePlayer = player.current?.element;
    if (activePlayer) {
      if (!activePlayer.paused && !activePlayer.ended) return;
      const requested = generation.current;
      const isCurrent = () => generation.current === requested && player.current?.element === activePlayer;
      loading.current = true;
      setState('loading');
      try {
        await activePlayer.play();
        if (isCurrent()) {
          loading.current = false;
          setState(activePlayer.paused || activePlayer.ended ? 'paused' : 'playing');
        }
      } catch {
        if (isCurrent()) fail('无法继续播放此音频。');
      }
      return;
    }

    const requested = ++generation.current;
    const isCurrent = () => generation.current === requested;
    loading.current = true;
    setState('loading');
    let sourceRead = false;
    try {
      let response: { bytes: Uint8Array; mimeType: string };
      if (readSavedRef.current) {
        response = await readSavedRef.current();
      } else {
        const request = { projectRoot, assetId, sha256 };
        const info = await window.pandaStage.assets.getAudioInfo(request);
        if (!isCurrent()) return;
        if (!info.ok) {
          if (info.error.code === 'ASSET_PREVIEW_AUDIO_CAPACITY_EXCEEDED') {
            fail('音频超过 64 MiB，无法试听。未核对完整录音，仍可换用已有可用素材。');
          } else {
            fail('无法读取音频。请检查源文件是否存在、格式是否为 WAV 或 MP3。', true);
          }
          return;
        }
        const native = await window.pandaStage.assets.readAudio({ ...request, expectedByteLength: info.byteLength });
        if (!isCurrent()) return;
        if (!native.ok) { fail('音频读取失败，请检查源文件后重试。', true); return; }
        response = native;
      }
      if (!isCurrent()) return;
      sourceRead = true;
      const element = new Audio();
      const url = URL.createObjectURL(new Blob([new Uint8Array(response.bytes)], { type: response.mimeType }));
      const onPlay = () => {
        if (isCurrent()) {
          sourceCheckRef.current?.(true);
          loading.current = false;
          setState('playing');
        }
      };
      const onPause = () => { if (isCurrent() && !element.ended) { loading.current = false; setState('paused'); } };
      const onEnd = () => {
        if (!isCurrent()) return;
        // A stopped or skipped audition never graduates to a full listen.
        if (playedRef.current && element.played?.length === 1 && element.played.start(0)*1000 <= startMs+1 &&
          element.played.end(0)*1000 >= (endMs ?? element.duration*1000)-1) playedRef.current();
        stop(); setState('idle'); closeRef.current();
      };
      const onError = () => { if (isCurrent()) fail('此音频无法播放，请检查文件后重试。', true); };
      const onMetadata = () => {
        if (!isCurrent()) return;
        element.currentTime = Math.min(startMs / 1000, element.duration);
        updatePosition();
      };
      const updatePosition = () => {
        if (isCurrent() && endMs !== undefined && element.currentTime * 1000 >= endMs) {
          onEnd();
          return;
        }
        if (isCurrent() && Number.isFinite(element.duration)) {
          setPosition({ current: element.currentTime * 1000, duration: element.duration * 1000 });
        }
      };
      element.addEventListener('loadedmetadata', onMetadata);
      element.addEventListener('timeupdate', updatePosition);
      element.addEventListener('playing', onPlay);
      element.addEventListener('pause', onPause);
      element.addEventListener('ended', onEnd);
      element.addEventListener('error', onError);
      player.current = { element, dispose: () => {
        element.removeEventListener('loadedmetadata', onMetadata);
        element.removeEventListener('timeupdate', updatePosition);
        element.removeEventListener('playing', onPlay);
        element.removeEventListener('pause', onPause);
        element.removeEventListener('ended', onEnd);
        element.removeEventListener('error', onError);
        element.pause();
        element.removeAttribute('src');
        element.load();
        URL.revokeObjectURL(url);
      } };
      element.src = url;
      await element.play();
      if (isCurrent()) {
        loading.current = false;
        setState(element.paused || element.ended ? 'paused' : 'playing');
      }
    } catch {
      if (isCurrent()) fail('无法播放此音频，请检查文件后重试。', !sourceRead);
    }
  }, [assetId, endMs, savedRecording, projectRoot, sha256, startMs, stop]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => { if (!cancelled) void start(); });
    return () => { cancelled = true; };
  }, [start]);

  const playing = state === 'playing';
  const label = state === 'loading' ? '正在读取音频' : playing ? '暂停试听' : state === 'paused' ? '继续试听' : state === 'error' ? '重试试听' : '试听';
  return <div className="asset-audio-preview" data-preview-state={state} role="group" aria-label="音频试听">
    <span className="asset-audio-preview-name" title={name}>{name}</span>
    <IconButton variant="secondary" aria-label={label} title={label}
      disabled={state === 'loading'}
      icon={<DecorativeIcon icon={playing ? Pause : Play} size={16} />}
      onClick={() => { if (playing) player.current?.element.pause(); else void start(); }} />
    <IconButton variant="secondary" aria-label="停止试听" title="停止试听"
      icon={<DecorativeIcon icon={Square} size={14} />} onClick={() => { stop(); setState('idle'); onClose(); }} />
    {position && <span className="asset-audio-preview-time">
      {formatAssetDuration(position.current)} / {formatAssetDuration(position.duration)}
    </span>}
    {state === 'loading' && <span role="status">读取中…</span>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
