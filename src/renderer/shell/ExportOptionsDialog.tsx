import { inspectGenesisFiles } from '../features/assets/inspectGenesisFiles';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { genesisExportMedia, genesisExportSummary } from '../../domain/services/GenesisCompletionService';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Project, Shot } from '../../domain';
import type { ExportPreferences } from '../../domain/models/exportPreferences';
import { EXPORT_PREPARATION_RENDER_SETTINGS, type PngSequenceOptions } from '../../shared/export-preparation-types';
import { EXPORT_FPS, planPngSequenceFrames, planSpriteSheetPages } from '../../shared/export-types';
import { DEFAULT_EXPORT_VIDEO_OPTIONS, ExportOutputFpsSchema, ExportVideoOptionsSchema, freezeVideoOutputProfile } from '../../shared/export-output-profile';
import type { DialogueSilence } from '../../shared/dialogue-silence';
import { ProductPreviewOverlay } from './ProductPreviewOverlay';
import { Button } from '../ui/Button';
import './export-options-dialog.css';

export function ExportOptionsDialog({ project, shot, selectedLayerId, initial, playheadMs, projectRoot, dialogueSilence, initialPreviewRange, autoCameraEnabled, onCancel, onExport, onOpenCompletion }: {
  project: Project;
  shot: Shot | undefined;
  selectedLayerId?: string | null;
  initial: Readonly<ExportPreferences>;
  playheadMs: number;
  projectRoot: string;
  dialogueSilence?: DialogueSilence;
  initialPreviewRange: 'project' | 'shot';
  autoCameraEnabled: boolean;
  onCancel: () => void;
  onOpenCompletion?: () => void;
  onExport: (preferences: ExportPreferences, png?: PngSequenceOptions) => void;
}): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preferences, setPreferences] = useState<ExportPreferences>(initial);
  const [startMs, setStartMs] = useState(playheadMs < (shot?.durationMs ?? 0) ? playheadMs : 0);
  const [endMs, setEndMs] = useState(shot?.durationMs ?? 0);
  const [trimAlpha, setTrimAlpha] = useState(true);
  const [outputScale, setOutputScale] = useState(1);
  const [atlasFormat, setAtlasFormat] = useState<'pixi' | 'panda'>('pixi');
  const exportableLayers = (shot?.layers ?? []).filter(
    (layer) => layer.visible && layer.source.kind !== 'control' && layer.id !== shot?.backgroundLayerId,
  );
  const defaultLayerId =
    selectedLayerId && exportableLayers.some((layer) => layer.id === selectedLayerId)
      ? selectedLayerId
      : '';
  const [targetLayerId, setTargetLayerId] = useState<string>('');
  const [error, setError] = useState('');
  const [health, setHealth] = useState<{ key: string; project: Project; missing: string[] }>();
  const [checking, setChecking] = useState(false);
  const spriteSheet = preferences.format === 'sprite-sheet';
  const gif = preferences.format === 'gif';
  const png = preferences.format === 'png-sequence' || spriteSheet;
  const videoOutput = preferences.videoOutput ?? DEFAULT_EXPORT_VIDEO_OPTIONS;
  const ranged = preferences.rangeMode === 'range';
  const shotIds = png && shot ? new Set([shot.id]) : undefined;
  const layerId = spriteSheet && targetLayerId ? targetLayerId : undefined;
  const range = ranged && png ? { startMs, endMs } : undefined;
  const fps = png ? EXPORT_FPS : gif ? freezeVideoOutputProfile('gif', videoOutput).fps : videoOutput.fps;
  const scopeKey = JSON.stringify([preferences.format, shot?.id, layerId, range, project.updatedAt]);
  const shotId = shot?.id;
  const genesis = useMemo(() => genesisExportSummary(project, png && shotId ? new Set([shotId]) : undefined, {
    imagesOnly: png || gif, layerId, range: ranged && png ? { startMs, endMs } : undefined, fps,
  }), [project, shotId, png, gif, layerId, ranged, startMs, endMs, fps]);
  useEffect(() => {
    if (typeof window.pandaStage?.assets?.genesisHealth !== 'function') return;
    const snapshot = editorProjectStore.getSnapshot();
    const instance = editorProjectStore.getProjectInstanceId();
    if (!snapshot || snapshot.project !== project || instance === null) return;
    let current = true;

    setChecking(true);
    const timer = window.setTimeout(() => {
      const media = genesisExportMedia(project, png && shotId ? new Set([shotId]) : undefined, layerId, png || gif);
      void inspectGenesisFiles(snapshot, instance, media.map(entry => entry.asset.id)).then(({ ready }) => {
        if (!current) return;
        setHealth({ key: scopeKey, project, missing: media.filter(entry => !ready.has(entry.asset.id))
          .map(entry => `${entry.asset.name}（${entry.optionalExpression ? '可用替代显示' : '正式导出会继续检查'}）`) });
      }).catch(() => {
        if (current) setHealth(undefined);
      }).finally(() => {
        if (current) setChecking(false);
      });
    }, 250);
    return () => { current = false; window.clearTimeout(timer); };
  }, [gif, layerId, png, project, scopeKey, shotId]);
  async function checkMedia() {
    const snapshot = editorProjectStore.getSnapshot();
    const instance = editorProjectStore.getProjectInstanceId();
    if (!snapshot || snapshot.project !== project || instance === null) return;
    setChecking(true);
    try {
      const media = genesisExportMedia(project, shotIds, layerId, png || gif);
      const { ready } = await inspectGenesisFiles(snapshot, instance, media.map(entry => entry.asset.id));
      setHealth({ key: scopeKey, project, missing: media.filter(entry => !ready.has(entry.asset.id))
        .map(entry => `${entry.asset.name}（${entry.optionalExpression ? '可用替代显示' : '正式导出会继续检查'}）`) });
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法检查导出素材。');
    } finally { setChecking(false); }
  }
  const remainder = [
    ...(genesis.visual + genesis.roles ? [`${genesis.visual + genesis.roles} 个占位将按当前外观输出`] : []),
    ...(genesis.faces ? [`${genesis.faces} 组内置表情／口型按当前外观输出`] : []),
    ...(genesis.preparedVoices ? [`${genesis.preparedVoices} 条未排轴的配音不进入成片`] : []),
    ...(genesis.audio ? [`${genesis.audio} 条待绑定声音保持静音`] : []),
    ...(genesis.actions ? [`${genesis.actions} 条待绑定动作暂不执行`] : []),
  ];

  useLayoutEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
    return () => { if (node?.open) node.close(); };
  }, []);

  function begin(): void {
    try {
      if (!png) { onExport(preferences); return; }
      if (!shot) throw new Error('请选择一个可导出的镜头。');
      const selectedLayer = spriteSheet && targetLayerId
        ? exportableLayers.find((layer) => layer.id === targetLayerId)
        : undefined;
      const output: PngSequenceOptions = {
        shotId: shot.id,
        ...(selectedLayer ? { layerId: selectedLayer.id } : {}),
        transparent: spriteSheet || preferences.transparent,
        ...(spriteSheet
          ? {
              spriteSheet: true,
              spriteSheetOptions: {
                trim: trimAlpha,
                scale: outputScale,
                padding: 2,
                extrusion: 1,
                format: atlasFormat,
                ...(selectedLayer ? { animationName: selectedLayer.name } : {}),
              },
            }
          : {}),
        ...(ranged ? { range: { startMs, endMs } } : {}),
      };
      const { totalFrames } = planPngSequenceFrames(project, output);
      if (spriteSheet) {
        const { width, height } = EXPORT_PREPARATION_RENDER_SETTINGS;
        planSpriteSheetPages(totalFrames, width, height);
      }
      onExport(preferences, output);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法开始导出。');
    }
  }

  return <dialog ref={dialog} className="export-options-dialog" aria-labelledby="export-options-title"
    data-testid="export-options-dialog" onCancel={event => { event.preventDefault(); onCancel(); }}>
    <form onSubmit={event => { event.preventDefault(); begin(); }}>
      <h2 id="export-options-title">导出设置</h2>
      <div className="export-options-workbench">
      <div className="export-options-preview">
        <ProductPreviewOverlay
          key={png ? `shot:${shotId}` : initialPreviewRange}
          project={project} projectRoot={projectRoot} shotId={shotId ?? null}
          embedded surfaceActive initialRange={png ? 'shot' : initialPreviewRange}
          autoCameraEnabled={autoCameraEnabled}
          dialogueSilence={dialogueSilence}
          onAutoCameraChange={() => {}} onClose={onCancel} onHandoffReady={() => {}}
        />
      </div>
      <div className="export-options-fields">
      <label>格式<select value={preferences.format} onChange={event => {
        setPreferences(value => ({ ...value, format: event.target.value as ExportPreferences['format'] })); setError('');
      }}>
        <option value="mp4">MP4 视频</option>
        <option value="webm">WebM 视频</option>
        <option value="gif">GIF 视频</option>
        <option value="png-sequence">PNG 序列</option>
        <option value="sprite-sheet">精灵图（PNG + JSON）</option>
      </select></label>
      {png ? <>
        <label>范围<select value={preferences.rangeMode} onChange={event => {
          setPreferences(value => ({ ...value, rangeMode: event.target.value as ExportPreferences['rangeMode'] })); setError('');
        }}>
          <option value="shot">当前镜头</option>
          <option value="range">当前镜头时间段</option>
        </select></label>
        {ranged ? <div className="export-options-range">
          <label>起点（毫秒）<input type="number" min={0} max={shot?.durationMs} value={startMs}
            onChange={event => { setStartMs(Number(event.target.value)); setError(''); }} /></label>
          <label>终点（毫秒）<input type="number" min={1} max={shot?.durationMs} value={endMs}
            onChange={event => { setEndMs(Number(event.target.value)); setError(''); }} /></label>
        </div> : null}
        {spriteSheet ? <>
          {exportableLayers.length > 0 ? <label>导出对象<select value={targetLayerId} onChange={event => {
            setTargetLayerId(event.target.value); setError('');
          }}>
            <option value="">当前镜头全部内容</option>
            {defaultLayerId ? <option value={defaultLayerId}>
              仅当前选中对象：{exportableLayers.find((layer) => layer.id === defaultLayerId)?.name}
            </option> : null}
            {exportableLayers
              .filter((layer) => layer.id !== defaultLayerId)
              .map((layer) => <option key={layer.id} value={layer.id}>仅对象：{layer.name}</option>)}
          </select></label> : null}
          {targetLayerId ? <p>仅导出选中对象的透明帧，不含背景及其他图层。</p> : null}
          <label>图集格式<select value={atlasFormat} onChange={event => {
            setAtlasFormat(event.target.value as 'pixi' | 'panda'); setError('');
          }}>
            <option value="pixi">PixiJS 多页图集（PNG + JSON）</option>
            <option value="panda">通用清单（PNG + JSON）</option>
          </select></label>
          <label>输出缩放<select value={String(outputScale)} onChange={event => {
            setOutputScale(Number(event.target.value)); setError('');
          }}>
            <option value="1">100%（原尺寸）</option>
            <option value="0.75">75%</option>
            <option value="0.5">50%</option>
            <option value="0.25">25%</option>
          </select></label>
          <label className="export-options-alpha"><input type="checkbox" checked={trimAlpha}
            onChange={event => setTrimAlpha(event.target.checked)} />透明裁边（2px 留白 / 1px 边缘扩展）</label>
        </> : <label className="export-options-alpha"><input type="checkbox" checked={preferences.transparent}
          onChange={event => setPreferences(value => ({ ...value, transparent: event.target.checked }))} />透明底</label>}
      </> : <>
        <label>分辨率<select value={videoOutput.width} onChange={event => {
          const next = ExportVideoOptionsSchema.parse({ ...videoOutput, width: Number(event.target.value) });
          setPreferences(value => ({ ...value, videoOutput: next })); setError('');
        }}>
          <option value="1920">1920 × 1080</option>
          <option value="1280">1280 × 720</option>
        </select></label>
        <label>帧率<select value={fps} onChange={event => {
          const fps = ExportOutputFpsSchema.parse(Number(event.target.value));
          setPreferences(value => ({ ...value, videoOutput: { ...videoOutput, fps } })); setError('');
        }}>
          <option value="24">24 fps</option>
          <option value="30">30 fps</option>
          {gif ? null : <option value="60">60 fps</option>}
        </select></label>
        {gif ? <label className="export-options-alpha"><input type="checkbox" checked={preferences.gifLoop ?? true}
          onChange={event => setPreferences(value => ({ ...value, gifLoop: event.target.checked }))} />循环播放</label> : null}
      </>}
      {remainder.length > 0 && <p>本次输出的处理方式：{remainder.join('；')}。可在素材库「完善素材」中检查。</p>}
      {onOpenCompletion && <div>
        <Button type="button" variant="secondary" disabled={checking} onClick={() => void checkMedia()}>{checking ? '检查中…' : '检查本次输出的素材'}</Button>
        {health?.key === scopeKey && health.project === project && <p role="status">{health.missing.length ? '文件不可用：' + health.missing.join('、') : '本次使用的文件均可读取。'}</p>}
        {(remainder.length > 0 || (health?.key === scopeKey && health.project === project && health.missing.length > 0)) &&
          <Button type="button" variant="secondary" onClick={onOpenCompletion}>前往素材库</Button>}
      </div>}
      {error ? <p role="alert">{error}</p> : null}
      </div>
      </div>
      <div className="export-options-actions">
        <Button type="button" onClick={onCancel} variant="secondary">取消</Button>
        <Button type="submit">选择输出位置</Button>
      </div>
    </form>
  </dialog>;
}
