import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FlaInspectionIR, FlaSoundMetadata } from '../../shared/fla-import-api';
import type { AssetImportResponse } from '../../shared/asset-import-api';
import type { FlaSoundTimelineDiagnostic, FlaSoundTimelineImportResponse } from '../../shared/fla-sound-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { shotStore } from '../stores/shotStore';
import { Button } from '../ui/Button';
import { useExportForegroundPlayback } from '../shell/exportForegroundPlayback';
import { FlaMediaBrowser } from './FlaMediaBrowser';
import { describeFlaSeriesStatus, runFlaWorkbenchSeries, type FlaSeriesResult } from './fla-workbench-series';

export function FlaSoundReview({
  sessionId,
  enabled = true,
  sounds,
  timelines = [],
  symbolTimelines = [],
  snapshot,
  importing,
  createPreviewUrl,
  onImporting,
  writeLocked = false,
  onRecoveryRequired,
  onImported,
  onSceneTimelineImported,
}: {
  sessionId: string;
  enabled?: boolean;
  sounds: readonly FlaSoundMetadata[];
  timelines?: FlaInspectionIR['timelines'];
  symbolTimelines?: FlaInspectionIR['symbolTimelines'];
  snapshot: EditorProjectSnapshot | null;
  importing: boolean;
  createPreviewUrl: (bytes: Uint8Array<ArrayBuffer>, mimeType: string) => string;
  onImporting: (importing: boolean) => boolean | void;
  writeLocked?: boolean;
  onRecoveryRequired?: (message: string) => void;
  onImported: (response: AssetImportResponse) => Promise<void>;
  onSceneTimelineImported?: (response: FlaSoundTimelineImportResponse) => void;
}): React.JSX.Element {
  const [selectedId, setSelectedId] = useState(sounds[0]?.id ?? '');
  const [durations, setDurations] = useState<Record<string, number>>({});
  const [url, setUrl] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [audioActive, setAudioActive] = useState(false);
  useExportForegroundPlayback(enabled && (loading || audioActive));
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<FlaSeriesResult[]>([]);
  const [imported, setImported] = useState<Set<string>>(() => new Set());
  const [selectedTimelineIndex, setSelectedTimelineIndex] = useState(0);
  const [timelineStatus, setTimelineStatus] = useState('');
  const [timelineDiagnostics, setTimelineDiagnostics] = useState<readonly FlaSoundTimelineDiagnostic[]>([]);
  const active = useRef<{ requestId: string; url?: string; audio?: HTMLAudioElement } | null>(null);
  const selected = sounds.find((sound) => sound.id === selectedId);
  const hasNestedSymbolAudio = symbolTimelines.length > 0;
  const scenesWithSound = useMemo(
    () =>
      timelines
        .map((timeline, index) => ({
          index,
          name: timeline.name || `Scene ${index + 1}`,
          eventCount: timeline.layers.reduce(
            (sum, layer) =>
              sum +
              layer.frames.filter(
                (frame) =>
                  Boolean(frame.sound) ||
                  (hasNestedSymbolAudio && (frame.symbolInstances?.length ?? 0) > 0),
              ).length,
            0,
          ),
        }))
        .filter((scene) => scene.eventCount > 0),
    [hasNestedSymbolAudio, timelines],
  );
  const activeTimelineIndex = scenesWithSound.some((scene) => scene.index === selectedTimelineIndex)
    ? selectedTimelineIndex
    : (scenesWithSound[0]?.index ?? 0);
  const targetShotId = shotStore.getCurrentShotId() ?? snapshot?.project.shots[0]?.id ?? null;

  const releasePreview = useCallback(() => {
    const request = active.current;
    setAudioActive(false);
    if (!request) return;
    active.current = null;
    request.audio?.pause();
    if (request.url) URL.revokeObjectURL(request.url);
    else void window.pandaStage.fla.cancelSoundPreview({ sessionId, requestId: request.requestId }).catch(() => undefined);
  }, [sessionId]);

  useEffect(() => releasePreview, [releasePreview]);
  useEffect(() => {
    if (enabled) return;
    releasePreview();
    setUrl(undefined);
    setLoading(false);
  }, [enabled, releasePreview]);

  // Explicitly observe the autoplay attempt. If native controls reject it,
  // release the hold instead of waiting forever for an absent play event.
  useEffect(() => {
    const request = active.current;
    const audio = request?.audio;
    if (!enabled || !url || !request || request.url !== url || !audio) return;
    const isCurrent = () => active.current === request && request.audio === audio;
    void audio.play().then(() => {
      if (isCurrent()) setAudioActive(!audio.paused && !audio.ended);
    }, () => {
      if (isCurrent()) setAudioActive(false);
    });
  }, [enabled, url]);

  async function preview(soundId = selectedId): Promise<void> {
    if (!soundId || !enabled) return;
    releasePreview();
    setError('');
    setUrl(undefined);
    setLoading(true);
    const requestId = crypto.randomUUID();
    active.current = { requestId };
    try {
      const response = await window.pandaStage.fla.previewSound({ sessionId, requestId, soundId });
      if (active.current?.requestId !== requestId) return;
      if (!response.ok) throw new Error(response.error.message);
      setDurations((current) => ({ ...current, [soundId]: response.durationMs }));
      const objectUrl = createPreviewUrl(response.bytes, response.mimeType);
      active.current.url = objectUrl;
      setAudioActive(true);
      setUrl(objectUrl);
    } catch (cause) {
      if (active.current?.requestId === requestId) {
        setError(cause instanceof Error ? cause.message : '无法试听所选声音。');
      }
    } finally {
      if (active.current?.requestId === requestId) setLoading(false);
    }
  }

  async function importSounds(ids: readonly string[]): Promise<void> {
    if (!ids.length || !snapshot || importing || writeLocked || !enabled) return;
    if (onImporting(true) === false) return;
    setError('');
    setReceipt([]);
    const openInstance = editorProjectStore.getProjectInstanceId();
    try {
      const results = await runFlaWorkbenchSeries(ids, id => sounds.find(value => value.id === id)?.name ?? id, async soundId => {
        if (imported.has(soundId)) return { status: 'duplicate' };
        const current = editorProjectStore.getSnapshot();
        if (!current || editorProjectStore.getProjectInstanceId() !== openInstance ||
            current.project.id !== snapshot.project.id || current.projectRoot !== snapshot.projectRoot) {
          return { status: 'failed', recovery: true, message: '目标工程会话已变化。' };
        }
        const response = await window.pandaStage.fla.importSound({
          sessionId, soundId, projectRoot: current.projectRoot, project: current.project, baseRevision: current.revision,
        });
        if (!response.ok) {
          const { code, message, residualPaths } = response.error;
          return { status: 'failed', message: [message, ...(residualPaths ?? [])].join('；'),
            recovery: code === 'ASSET_IMPORT_ROLLBACK_FAILED' || Boolean(residualPaths?.length) };
        }
        if (response.status !== 'completed') return { status: 'not-attempted', message: '未完成导入。' };
        if (editorProjectStore.getProjectInstanceId() !== openInstance) {
          return { status: 'failed', recovery: true, message: '目标工程已切换，未应用迟到的声音回执。' };
        }
        await onImported(response);
        const result = response.results[0];
        if (!result) return { status: 'failed', recovery: true, message: '声音导入未返回正式回执。' };
        if (result.status !== 'imported' && result.status !== 'duplicate') return { status: 'failed', message: result.message };
        setImported(value => new Set(value).add(soundId));
        return { status: result.status };
      });
      const recovery = results.find(item => item.recovery);
      if (recovery) onRecoveryRequired?.(recovery.message ?? '声音导入结果无法确认。');
      setReceipt(results);
    } finally {
      onImporting(false);
    }
  }

  async function importSceneTimeline(): Promise<void> {
    if (!snapshot || !targetShotId || importing || writeLocked || !enabled || scenesWithSound.length === 0) return;
    if (onImporting(true) === false) return;
    setError('');
    setTimelineStatus('');
    setTimelineDiagnostics([]);
    const openInstance = editorProjectStore.getProjectInstanceId();
    try {
      const response = await window.pandaStage.fla.importSceneSoundTimeline({
        sessionId,
        shotId: targetShotId,
        timelineIndex: activeTimelineIndex,
        projectRoot: snapshot.projectRoot,
        project: snapshot.project,
        baseRevision: snapshot.revision,
      });
      if (!response.ok) {
        const { code, message, residualPaths } = response.error;
        if (code === 'ASSET_IMPORT_ROLLBACK_FAILED' || residualPaths?.length) {
          onRecoveryRequired?.([message, ...(residualPaths ?? [])].join('；'));
        }
        setError(message);
        return;
      }
      if (editorProjectStore.getProjectInstanceId() !== openInstance) {
        onRecoveryRequired?.('目标工程已切换，未应用迟到的场景原声回执。');
        return;
      }
      onSceneTimelineImported?.(response);
      setTimelineDiagnostics(response.diagnostics);
      setTimelineStatus(
        response.createdClipIds.length > 0
          ? `已恢复 ${response.createdClipIds.length} 段原声到当前镜头。`
          : '未生成可放置的原声片段。',
      );
    } catch (cause) {
      onRecoveryRequired?.(cause instanceof Error ? cause.message : '场景原声导入结果无法确认。');
    } finally {
      onImporting(false);
    }
  }

  return (
    <FlaMediaBrowser
      kind="sound"
      items={sounds.map((sound) => ({ id: sound.id, name: sound.name,
        detail: durations[sound.id] === undefined ? undefined : `${(durations[sound.id]! / 1000).toFixed(1)} 秒` }))}
      focusedId={selectedId}
      disabled={importing}
      writeLocked={writeLocked || !snapshot}
      onPreview={id => void preview(id)}
      onDismissPreview={() => { releasePreview(); setUrl(undefined); setLoading(false); }}
      onImportSelected={importSounds}
      singleImport={
        <Button type="button" disabled={!snapshot || !selected || importing || writeLocked || imported.has(selectedId)}
          onClick={() => void importSounds(selected ? [selected.id] : [])}>
          {imported.has(selectedId) ? '已入库' : importing ? '正在导入…' : '导入声音'}
        </Button>
      }
      onFocus={(id) => {
        if (id === selectedId) return;
        releasePreview();
        setLoading(false);
        setUrl(undefined);
        setError('');
        setSelectedId(id);
      }}
    >
      <h2>{selected?.name ?? '声音'}</h2>
      <div>
        {url ? <audio key={url} ref={(node) => { if (node && active.current?.url === url) active.current.audio = node; }}
          controls src={url}
          onPlay={event => { if (active.current?.audio === event.currentTarget) setAudioActive(true); }}
          onPause={event => { if (active.current?.audio === event.currentTarget) setAudioActive(false); }}
          onEnded={event => { if (active.current?.audio === event.currentTarget) setAudioActive(false); }}
          onError={event => { if (active.current?.audio === event.currentTarget) {
            setAudioActive(false);
            setError('无法播放所选声音。');
          } }} /> : (
          <Button type="button" variant="secondary" disabled={!selected || importing} onClick={() => {
            if (loading) {
              releasePreview();
              setLoading(false);
            } else void preview();
          }}>{loading ? '取消试听' : '试听'}</Button>
        )}
      </div>
      {scenesWithSound.length > 0 ? (
        <div className="fla-sound-scene-recovery">
          {scenesWithSound.length > 1 ? (
            <label>主场景<select
              value={activeTimelineIndex}
              disabled={importing}
              onChange={(event) => setSelectedTimelineIndex(Number(event.target.value))}
            >
              {scenesWithSound.map((scene) => (
                <option key={scene.index} value={scene.index}>
                  {scene.name} ({scene.eventCount})
                </option>
              ))}
            </select></label>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            disabled={!snapshot || !targetShotId || importing || writeLocked}
            onClick={() => void importSceneTimeline()}
          >
            恢复场景原声到当前镜头
          </Button>
          {timelineStatus ? <p>{timelineStatus}</p> : null}
          {timelineDiagnostics.length > 0 ? (
            <ul>
              {timelineDiagnostics.map((item, idx) => (
                <li key={`${item.code}-${item.frameIndex}-${idx}`}>{item.message}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {receipt.length ? <ul aria-label="声音导入回执">{receipt.map((item, index) =>
        <li key={index}>{item.label}：{describeFlaSeriesStatus(item.status)}{item.message ? ` · ${item.message}` : ''}</li>)}</ul> : null}
      {error ? <p role="alert">{error}</p> : null}
    </FlaMediaBrowser>
  );
}
