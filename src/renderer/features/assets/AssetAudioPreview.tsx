import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { DecorativeIcon, IconButton } from '../../ui';

type PreviewState = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

export function AssetAudioPreview({ projectRoot, assetId, sha256, enabled, startRequested }: {
  projectRoot: string;
  assetId: string;
  sha256?: string;
  enabled: boolean;
  startRequested: boolean;
}): React.JSX.Element {
  const [state, setState] = useState<PreviewState>('idle');
  const [error, setError] = useState('');
  const generation = useRef(0);
  const loading = useRef(false);
  const autoStartConsumed = useRef(false);
  const player = useRef<{ element: HTMLAudioElement; dispose(): void } | null>(null);

  const stop = useCallback(() => {
    generation.current++;
    loading.current = false;
    player.current?.dispose();
    player.current = null;
  }, []);

  useLayoutEffect(() => {
    setState('idle');
    setError('');
    return stop;
  }, [assetId, enabled, projectRoot, sha256, stop]);

  const start = useCallback(async () => {
    if (!enabled || !sha256 || loading.current) return;
    const fail = (message: string) => {
      stop();
      setError(message);
      setState('error');
    };
    setError('');
    const activePlayer = player.current?.element;
    if (activePlayer) {
      try { await activePlayer.play(); } catch {
        if (player.current?.element === activePlayer) fail('无法继续播放此音频。');
      }
      return;
    }

    const requested = ++generation.current;
    const isCurrent = () => generation.current === requested;
    loading.current = true;
    setState('loading');
    try {
      const request = { projectRoot, assetId, sha256 };
      const info = await window.pandaStage.assets.getAudioInfo(request);
      if (!isCurrent()) return;
      if (!info.ok) {
        fail('无法读取音频。请检查源文件是否存在、格式是否为 WAV 或 MP3，以及大小是否超过 64 MiB。');
        return;
      }
      const response = await window.pandaStage.assets.readAudio({ ...request, expectedByteLength: info.byteLength });
      if (!isCurrent()) return;
      if (!response.ok) { fail('音频读取失败，请检查源文件后重试。'); return; }
      const element = new Audio();
      const url = URL.createObjectURL(new Blob([new Uint8Array(response.bytes)], { type: response.mimeType }));
      const onPlay = () => { if (isCurrent()) { loading.current = false; setState('playing'); } };
      const onPause = () => { if (isCurrent() && !element.ended) setState('paused'); };
      const onEnd = () => { if (isCurrent()) { stop(); setState('idle'); } };
      const onError = () => { if (isCurrent()) fail('此音频无法播放，请检查文件后重试。'); };
      element.addEventListener('playing', onPlay);
      element.addEventListener('pause', onPause);
      element.addEventListener('ended', onEnd);
      element.addEventListener('error', onError);
      player.current = { element, dispose: () => {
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
    } catch {
      if (isCurrent()) fail('无法播放此音频，请检查文件后重试。');
    }
  }, [assetId, enabled, projectRoot, sha256, stop]);

  useEffect(() => {
    if (!startRequested) {
      autoStartConsumed.current = false;
      return;
    }
    if (!enabled || autoStartConsumed.current) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || autoStartConsumed.current) return;
      autoStartConsumed.current = true;
      void start();
    });
    return () => { cancelled = true; };
  }, [enabled, start, startRequested]);

  const playing = state === 'playing';
  const label = state === 'loading' ? '正在读取音频' : playing ? '暂停试听' : state === 'paused' ? '继续试听' : state === 'error' ? '重试试听' : '试听';
  return <div className="asset-audio-preview" data-preview-state={state}>
    <IconButton variant="secondary" aria-label={label} title={enabled ? label : '请先停止舞台播放'}
      disabled={!enabled || !sha256} aria-disabled={state === 'loading' || undefined}
      icon={<DecorativeIcon icon={playing ? Pause : Play} size={16} />}
      onClick={() => { if (playing) player.current?.element.pause(); else void start(); }} />
    {state === 'loading' && <span role="status">读取中…</span>}
    {error && <small role="alert">{error}</small>}
    {!sha256 && <small role="alert">此音频缺少文件校验信息，重新导入后可试听。</small>}
  </div>;
}
