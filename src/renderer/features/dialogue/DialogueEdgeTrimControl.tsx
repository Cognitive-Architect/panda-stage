import { useRef, useState } from 'react';
import type { AudioAsset, AudioClip } from '../../../domain/models';
import { AssetAudioPreview } from '../assets/AssetAudioPreview';
import { readClipEdgeTrim } from './clipOnset';

type Crop = NonNullable<Awaited<ReturnType<typeof readClipEdgeTrim>>>;

export function DialogueEdgeTrimControl({ projectRoot, asset, clip, isCurrent, apply }: {
  projectRoot: string; asset: AudioAsset; clip: AudioClip;
  isCurrent: () => boolean;
  apply: (crop: Crop) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [crop, setCrop] = useState<Crop>();
  const [message, setMessage] = useState('');
  const [listen, setListen] = useState<'original' | 'trim'>();
  const current = () => Boolean(root.current?.isConnected && !root.current.closest('[inert], [hidden], details:not([open])') && isCurrent());
  const inspect = async (adopt: boolean) => {
    if (busyRef.current || !current()) return;
    busyRef.current = true;
    setBusy(true);
    setListen(undefined);
    setMessage('');
    try {
      const result = await readClipEdgeTrim(projectRoot, asset, clip, window.pandaStage.assets);
      if (!current()) return;
      if (!result) { setCrop(undefined); setMessage('无可确认的首尾静音裁切建议。'); return; }
      if (adopt) {
        if (!crop || result.sourceStartMs !== crop.sourceStartMs || result.sourceEndMs !== crop.sourceEndMs) {
          setCrop(result); setMessage('源范围已变化，请重新核对试听。'); return;
        }
        apply(result);
      } else setCrop(result);
    } catch {
      if (current()) setMessage('无法核实当前录音，请重新检查。');
    } finally {
      busyRef.current = false;
      if (root.current?.isConnected) setBusy(false);
    }
  };

  const endMs = clip.offsetMs + clip.endMs - clip.startMs;
  return <div ref={root}>
    <button type="button" disabled={busy} className="dialogue-secondary-action" onClick={() => void inspect(false)}>检查首尾静音</button>
    {message && <p role="status">{message}</p>}
    {crop && <>
      <p>建议保留源录音 {crop.sourceStartMs}–{crop.sourceEndMs} ms（原 {clip.offsetMs}–{endMs} ms）。
        仅裁首尾，保留句中停顿；播放起点不变。请先核对头尾发音。</p>
      <button type="button" disabled={busy} onClick={() => setListen('original')}>试听裁切前</button>
      <button type="button" disabled={busy} onClick={() => setListen('trim')}>试听建议</button>
      <button type="button" disabled={busy} onClick={() => void inspect(true)}>应用首尾裁切</button>
      {listen && asset.sha256 && <AssetAudioPreview key={listen} projectRoot={projectRoot} assetId={asset.id}
        sha256={asset.sha256} name={listen === 'original' ? '裁切前源录音' : '建议源录音'}
        startMs={listen === 'original' ? clip.offsetMs : crop.sourceStartMs}
        endMs={listen === 'original' ? endMs : crop.sourceEndMs} onClose={() => setListen(undefined)} />}
    </>}
  </div>;
}
