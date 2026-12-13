import { useCallback, useEffect, useRef, useState } from 'react';
import type { FlaVideoMetadata } from '../../shared/fla-import-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { shotStore } from '../stores/shotStore';
import { importFlaEmbeddedVideoToEditor } from '../features/fla-import/importFlaEmbeddedVideo';
import { Button } from '../ui/Button';
import { FlaMediaBrowser } from './FlaMediaBrowser';
import { describeFlaSeriesStatus, runFlaWorkbenchSeries, type FlaSeriesResult } from './fla-workbench-series';

export function FlaVideoReview({
  sessionId,
  enabled = true,
  videos,
  snapshot,
  importing,
  onImporting,
  writeLocked = false,
  onRecoveryRequired,
}: {
  sessionId: string;
  enabled?: boolean;
  videos: readonly FlaVideoMetadata[];
  snapshot: EditorProjectSnapshot | null;
  importing: boolean;
  onImporting: (importing: boolean) => boolean | void;
  writeLocked?: boolean;
  onRecoveryRequired?: (message: string) => void;
}): React.JSX.Element {
  const [selectedName, setSelectedName] = useState(videos[0]?.name ?? '');
  const [settings, setSettings] = useState<Record<string, { playbackMode: 'play-once' | 'loop' | 'single-frame'; includeAudio: boolean }>>({});
  const { playbackMode, includeAudio } = settings[selectedName] ?? { playbackMode: 'play-once', includeAudio: true };
  const [preview, setPreview] = useState<{ url: string; mode: 'video' | 'frame' } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const active = useRef<{ id: string; url?: string } | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const releasePreview = useCallback(() => {
    const current = active.current;
    active.current = null;
    videoRef.current?.pause();
    if (current?.url) URL.revokeObjectURL(current.url);
    else if (current) void window.pandaStage.fla.cancelVideoPreview({ sessionId, requestId: current.id }).catch(() => undefined);
  }, [sessionId]);
  useEffect(() => releasePreview, [releasePreview]);
  useEffect(() => {
    if (enabled) return;
    releasePreview();
    setPreview(null);
    setPreviewLoading(false);
  }, [enabled, releasePreview]);
  const [receipt, setReceipt] = useState<FlaSeriesResult[]>([]);
  const [diagnostics, setDiagnostics] = useState<readonly string[]>([]);
  const [importedNames, setImportedNames] = useState<Set<string>>(() => new Set());
  const selected = videos.find((video) => video.name === selectedName) ?? videos[0];
  const alreadyInserted = Boolean(selected && importedNames.has(selected.name));
  const targetShotId = shotStore.getCurrentShotId() ?? snapshot?.project.shots[0]?.id ?? null;

  async function startPreview(mode: 'video' | 'frame', videoName = selected?.name): Promise<void> {
    if (!videoName || !enabled) return;
    releasePreview();
    const operation: { id: string; url?: string } = { id: crypto.randomUUID() };
    active.current = operation;
    setPreview(null);
    setPreviewError('');
    setPreviewLoading(true);
    try {
      const result = await window.pandaStage.fla.previewVideo({
        sessionId, requestId: operation.id, videoName, mode,
      });
      if (active.current !== operation) return;
      if (!result.ok) {
        setPreviewError(result.message);
        return;
      }
      const url = URL.createObjectURL(new Blob([new Uint8Array(result.bytes)], { type: result.mimeType }));
      operation.url = url;
      setPreview({ url, mode });
    } catch {
      if (active.current === operation) setPreviewError('无法读取此视频的预览。');
    } finally {
      if (active.current === operation) setPreviewLoading(false);
    }
  }

  async function importVideos(names: readonly string[], allowRepeat = false): Promise<void> {
    if (!names.length || !snapshot || !targetShotId || importing || writeLocked || !enabled) return;
    if (onImporting(true) === false) return;
    setDiagnostics([]);
    setReceipt([]);
    const openInstance = editorProjectStore.getProjectInstanceId();
    try {
      const results = await runFlaWorkbenchSeries(names, name => name, async videoName => {
        if (!allowRepeat && importedNames.has(videoName)) return { status: 'not-attempted', message: '此前已导入；可单独选择再次插入。' };
        const current = editorProjectStore.getSnapshot();
        if (!current || editorProjectStore.getProjectInstanceId() !== openInstance ||
            current.project.id !== snapshot.project.id || current.projectRoot !== snapshot.projectRoot) {
          return { status: 'failed', recovery: true, message: '目标工程会话已变化。' };
        }
        const option = settings[videoName] ?? { playbackMode: 'play-once', includeAudio: true };
        const response = await importFlaEmbeddedVideoToEditor({
          sessionId, videoName, shotId: targetShotId, ...option,
        });
        if (!response.ok) {
          const { message, residualPaths } = response.error;
          return { status: 'failed', message: [message, ...(residualPaths ?? [])].join('；'), recovery: Boolean(residualPaths?.length) };
        }
        setDiagnostics(value => [...value, ...(response.diagnostics ?? [])]);
        setImportedNames(value => new Set(value).add(videoName));
        return { status: 'imported' };
      });
      const recovery = results.find(item => item.recovery);
      if (recovery) onRecoveryRequired?.(recovery.message ?? '嵌入视频导入结果无法确认。');
      setReceipt(results);
    } finally {
      onImporting(false);
    }
  }

  return (
    <FlaMediaBrowser
      kind="video"
      items={videos.map((video) => ({ id: video.name, name: video.name,
        detail: video.width > 0 && video.height > 0 ? `${video.width} × ${video.height}` : undefined }))}
      focusedId={selectedName}
      disabled={importing}
      writeLocked={writeLocked || !snapshot || !targetShotId}
      onPreview={name => void startPreview('video', name)}
      onDismissPreview={() => { releasePreview(); setPreview(null); setPreviewLoading(false); }}
      onImportSelected={importVideos}
      singleImport={alreadyInserted ? null : (
        <Button type="button" disabled={!snapshot || !selected || !targetShotId || importing || writeLocked}
          onClick={() => void importVideos(selected ? [selected.name] : [])}>
          {importing ? '正在导入…' : '导入视频到当前镜头'}
        </Button>
      )}
      onFocus={(name) => {
        if (name === selectedName) return;
        releasePreview();
        setPreview(null);
        setPreviewLoading(false);
        setPreviewError('');
        setDiagnostics([]);
        setSelectedName(name);
      }}
    >
      <h2>{selected?.name ?? '视频'}</h2>
      {preview?.mode === 'video' ? (
        <video ref={videoRef} key={preview.url} src={preview.url} controls autoPlay
          onError={() => { if (active.current?.url === preview.url) void startPreview('frame'); }} />
      ) : preview?.mode === 'frame' ? <img src={preview.url} alt="视频首帧" /> : null}
      <div>
        <Button type="button" variant="secondary" disabled={!selected || importing}
          onClick={() => {
            if (previewLoading) {
              releasePreview();
              setPreviewLoading(false);
            } else void startPreview('video');
          }}>{previewLoading ? '取消预览' : '预览视频'}</Button>
        {!preview && !previewLoading && previewError ? (
          <Button type="button" variant="secondary" onClick={() => void startPreview('frame')}>查看首帧</Button>
        ) : null}
      </div>
      {previewError ? <p role="status">{previewError}</p> : null}
      <label>
        播放模式
        <select
          value={playbackMode}
          disabled={importing}
          onChange={(event) => {
            const value = event.currentTarget.value as typeof playbackMode;
            setSettings((current) => ({ ...current, [selectedName]: { includeAudio, playbackMode: value } }));
          }}
        >
          <option value="play-once">单次播放</option>
          <option value="loop">循环播放</option>
          <option value="single-frame">定格单帧</option>
        </select>
      </label>
      <label>
        <input
          type="checkbox"
          checked={includeAudio}
          disabled={importing}
          onChange={(event) => {
            const checked = event.currentTarget.checked;
            setSettings((current) => ({ ...current, [selectedName]: { playbackMode, includeAudio: checked } }));
          }}
        />
        同步导入音轨
      </label>
      {selected && alreadyInserted ? (
        <Button type="button" variant="secondary" disabled={!snapshot || !targetShotId || importing || writeLocked}
          onClick={() => void importVideos([selected.name], true)}>
          再次导入到当前镜头
        </Button>
      ) : null}
      {diagnostics.length > 0 ? (
        <ul>
          {diagnostics.map((item, idx) => (
            <li key={`${idx}-${item}`}>{item}</li>
          ))}
        </ul>
      ) : null}
      {receipt.length ? <ul aria-label="视频导入回执">{receipt.map((item, index) =>
        <li key={index}>{item.label}：{describeFlaSeriesStatus(item.status)}{item.message ? ` · ${item.message}` : ''}</li>)}</ul> : null}
    </FlaMediaBrowser>
  );
}
