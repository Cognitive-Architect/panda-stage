import { exportFrameIndexAtOrAfter, exportFrameTimeMs, frameIndexForTimeMs } from '../../domain/timeline/frame-grid';
import { actorOutput, actorSegment, ActorDeliveryBatchSchema, projectActorDelivery, type ActorDeliveryBatch } from '../../shared/actor-delivery';
import { withPresentationViewport } from '../../shared/export-output-profile';
import { projectEditorialPresentation } from '../../domain/services/EditorialPresentationService';
import { editorialView } from '../../domain/selectors/editorialClock';
import { projectCompositionExport, type CompositionExportSelection } from '../../shared/composition-export';
import { CopyNames, deliveryProject, proofDeliveryOutput, type DeliveryCopy, type DeliveryFormat, type EditorDelivery, type DeliveryPurpose } from '../../shared/export-delivery';
import type { ExportResourceContext } from '../../shared/export-resources';
import { ExportResourceControls } from './ExportResourceControls';
import { exportOutputPreference } from './exportWorkbenchPreferences';
import { inspectGenesisFiles } from '../features/assets/inspectGenesisFiles';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { genesisExportMedia, genesisExportSummary } from '../../domain/services/GenesisCompletionService';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ZodError } from 'zod';
import { projectDurationMs, type Project, type Shot } from '../../domain';
import type { ExportPreferences } from '../../domain/models/exportPreferences';
import { type ExportScope, type PngSequenceOptions } from '../../shared/export-preparation-types';
import { formalFrameCount, planPngSequenceFrames, planFixedAtlasCells, resolveExportScope } from '../../shared/export-types';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION, type ExportOutputConfiguration } from '../../shared/export-output-profile';
import type { DialogueSilence } from '../../shared/dialogue-silence';
import { ProductPreviewOverlay } from './ProductPreviewOverlay';
import { Button } from '../ui/Button';
import './export-options-dialog.css';

export function ExportOptionsDialog({ project, shot, selectedLayerId, editingCompositionId, initial, playheadMs, projectRoot, resourceContext, dialogueSilence, initialPreviewRange, autoCameraEnabled, onCancel, onExport, onOpenCompletion }: {
  project: Project;
  shot: Shot | undefined;
  selectedLayerId?: string | null;
  editingCompositionId?: string;
  initial: Readonly<ExportPreferences>;
  playheadMs: number;
  projectRoot: string;
  resourceContext?: ExportResourceContext;
  dialogueSilence?: DialogueSilence;
  initialPreviewRange: 'project' | 'shot';
  autoCameraEnabled: boolean;
  onCancel: () => void;
  onOpenCompletion?: () => void;
  onExport: (preferences: ExportPreferences, png: PngSequenceOptions | undefined, scope: ExportScope, output: ExportOutputConfiguration, enqueue?: EditorDelivery, checkProduction?: boolean, composition?: CompositionExportSelection) => void;
}): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  const actor = shot?.layers.find(row => row.id === selectedLayerId && row.source.kind === 'character' && row.visible);
  const [actorBatch, setActorBatch] = useState<ActorDeliveryBatch>();
  const [actorPreviewIndex, setActorPreviewIndex] = useState<0 | 1>(0);
  const [actorProblem, setActorProblem] = useState('');
  const actorReview = useMemo(() => {
    if (!actorBatch) return undefined;
    const valid = ActorDeliveryBatchSchema.safeParse(actorBatch);
    if (!valid.success) {
      const problems = valid.error.issues.map(issue => {
        const [field, index] = issue.path;
        if (field === 'ranges' && typeof index === 'number')
          return `片段 ${index + 1}：请输入有效入点和出点，出点须在入点之后。`;
        if (field === 'crop') return '片段 1 与片段 2：请检查裁切的左、上、宽、高，使用舞台内的整数像素，宽高至少为 2。';
        if (issue.path.length === 0) return '片段 1 与片段 2：区间不能重叠或相接，请调整其中一段的入点或出点。';
        return '请重新选择有效的角色实例和所属镜头。';
      });
      return { segments: [], problems: [...new Set(problems)] };
    }
    const segments = ([0, 1] as const).map(index => {
      try { return { preview: projectActorDelivery(project, actorSegment(valid.data, index)), problem: undefined }; }
      catch (error) {
        const reason = error instanceof Error && !(error instanceof ZodError) ? error.message
          : '无法生成角色预览，请检查角色实例和所属镜头。';
        return { preview: undefined, problem: `片段 ${index + 1}：${reason}` };
      }
    });
    return { segments, problems: segments.flatMap(row => row.problem ? [row.problem] : []) };
  }, [project, actorBatch]);
  const actorPreview = actorReview?.segments[actorPreviewIndex]?.preview;

  const [sourceMode, setSourceMode] = useState<'normal' | 'definition' | 'instance'>(editingCompositionId ? 'definition' : 'normal');
  const selectedCompositionLayer = shot?.layers.find(layer => layer.id === selectedLayerId && layer.source.kind === 'composition' && layer.visible);
  const [definitionId, setDefinitionId] = useState(editingCompositionId ??
    (selectedCompositionLayer?.source.kind === 'composition' ? selectedCompositionLayer.source.compositionId : project.compositions?.[0]?.id) ?? '');
  const chosen = useMemo<CompositionExportSelection | undefined>(() => sourceMode === 'definition'
    ? { kind: 'definition', compositionId: definitionId }
    : sourceMode === 'instance' && shot && selectedCompositionLayer
      ? { kind: 'instance', shotId: shot.id, layerId: selectedCompositionLayer.id } : undefined,
    [sourceMode, definitionId, shot, selectedCompositionLayer]);
  const projected = useMemo(() => {
    try { return chosen ? projectCompositionExport(project, chosen) : undefined; }
    catch { return undefined; }
  }, [project, chosen]);
  const [preferences, setPreferences] = useState<ExportPreferences>(initial);
  const [purpose, setPurpose] = useState<DeliveryPurpose | 'unlabelled'>('unlabelled');
  const [copies, setCopies] = useState<DeliveryCopy[]>([]);
  const [formats, setFormats] = useState<DeliveryFormat[]>([]);
  const [subtitleAnchorY, setSubtitleAnchorY] = useState<number>();
  const edition = useMemo(() => preferences.format === 'mp4' && subtitleAnchorY !== undefined
    ? { subtitleAnchorY } : undefined, [preferences.format, subtitleAnchorY]);
  const [scopeMode, setScopeMode] = useState<ExportScope['kind']>(initialPreviewRange);
  const [sequenceId, setSequenceId] = useState(project.activeEditorialSequenceId ?? project.editorialSequences?.[0]?.id ?? '');
  const [selectedSequenceRange, setSelectedSequenceRange] = useState(false);
  const [profileId, setProfileId] = useState('');
  const [portraitProfileId, setPortraitProfileId] = useState('');
  const selectedPresentation = project.editorialSequences?.find(item => item.id === sequenceId)?.presentations?.find(item => item.id === profileId);

  const previewProject = useMemo(() => {
    const view = deliveryProject(project, edition);
    return scopeMode === 'sequence' && sequenceId ? profileId ? projectEditorialPresentation(view, sequenceId, profileId).project : editorialView(view, sequenceId)
      : scopeMode === 'shot' ? editorialView(view) : view;
  }, [project, edition, scopeMode, sequenceId, profileId]);
  const projectDuration = projectDurationMs(project);
  const projectShotStart = (() => {
    let start = 0;
    for (const candidate of project.shots) {
      if (candidate.id === shot?.id) return start;
      start += candidate.durationMs;
    }
    return 0;
  })();
  const [startMs, setStartMs] = useState(initialPreviewRange === 'shot' && shot
    ? projectShotStart + Math.min(playheadMs, Math.max(0, shot.durationMs - 1)) : 0);
  const [endMs, setEndMs] = useState(initialPreviewRange === 'shot' && shot ? projectShotStart + shot.durationMs : projectDuration);
  const [positionMs, setPositionMs] = useState(0);
  const [freeOutput, setOutput] = useState<ExportOutputConfiguration>(() => {
    const defaults = { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: project.width, height: project.height,
      fps: initial.videoOutput?.fps ?? DEFAULT_EXPORT_OUTPUT_CONFIGURATION.fps };
    const editing = project.compositions?.find(row => row.id === editingCompositionId);
    const size = editing?.crop ?? editing;
    return size ? { ...(exportOutputPreference.read() ?? defaults), width: Math.max(2, Math.ceil(size.width / 2) * 2),
      height: Math.max(2, Math.ceil(size.height / 2) * 2) } : exportOutputPreference.read() ?? defaults;
  });
  const output = withPresentationViewport(freeOutput, scopeMode === 'sequence' && sourceMode === 'normal' ? selectedPresentation : undefined);
  const [webmAlpha, setWebmAlpha] = useState(freeOutput.transparent);
  const [filePrefix, setFilePrefix] = useState('frame');
  const [columns, setColumns] = useState<number | undefined>();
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
  const ranged = !chosen && scopeMode === 'range';
  const layerId = !chosen && png && scopeMode === 'shot' && exportableLayers.some(layer => layer.id === targetLayerId) ? targetLayerId : undefined;
  const shotId = shot?.id;
  const scope = useMemo<ExportScope>(() => scopeMode === 'shot' && shotId
    ? { kind: 'shot', shotId }
    : scopeMode === 'range' ? { kind: 'range', startMs, endMs } : scopeMode === 'sequence' && sequenceId
      ? { kind: 'sequence', sequenceId, selectedRange: selectedSequenceRange, profileId: profileId || undefined } : { kind: 'project' },
    [endMs, scopeMode, shotId, startMs, sequenceId, selectedSequenceRange, profileId]);
  const resolved = useMemo(() => {
    try { return resolveExportScope(projected?.project ?? project, projected?.scope ?? scope); }
    catch { return null; }
  }, [project, projected, scope]);
  const previewClip = useMemo(() => (scope.kind === 'range' || scope.kind === 'sequence' && scope.selectedRange) && resolved
    ? { startMs: resolved.startMs, endMs: resolved.endMs } : undefined, [resolved, scope]);
  const alpha = Boolean(layerId) || (Boolean(chosen) && png) || spriteSheet || ((png || gif) && preferences.transparent) || (preferences.format === 'webm' && webmAlpha);
  const scopeKey = JSON.stringify([preferences.format, scope, layerId, output.audio, project.updatedAt]);
  const shotIds = useMemo(() => new Set(resolved?.shots.map(shot => shot.id) ?? []), [resolved]);
  const genesis = useMemo(() => genesisExportSummary(project, shotIds, {
    imagesOnly: png || gif || !output.audio, layerId, fps: output.fps,
  }), [gif, layerId, output.audio, output.fps, png, project, shotIds]);
  useEffect(() => {
    if (chosen || !resolved || typeof window.pandaStage?.assets?.genesisHealth !== 'function') {
      setChecking(false);
      setHealth(undefined);
      return;
    }
    const snapshot = editorProjectStore.getSnapshot();
    const instance = editorProjectStore.getProjectInstanceId();
    if (!snapshot || snapshot.project !== project || instance === null) return;
    let current = true;

    setChecking(true);
    const timer = window.setTimeout(() => {
      const media = genesisExportMedia(project, shotIds, layerId, png || gif || !output.audio);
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
  }, [chosen, gif, layerId, output.audio, png, project, resolved, scopeKey, shotIds]);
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

  function buildOutput() {
    if (!chosen && scopeMode === 'shot' && !shot) throw new Error('所看镜头已不存在，请重新选择导出范围。');
      const config = { ...output, transparent: alpha, audio: output.audio && !png && !gif,
        ...((png || gif) ? { videoBitrateKbps: undefined } : {}) };
      configureFormalOutput(config, png ? 'images' : preferences.format as 'mp4' | 'webm' | 'gif', preferences.gifLoop);
      if (sourceMode !== 'normal' && !projected) throw new Error('合成或实例不可输出，请检查当前选择和时间范围。');
      if (!resolved) throw new Error('请选择有效的导出范围。');
      formalFrameCount(resolved.durationMs, config.fps);
      let sequence: PngSequenceOptions | undefined;
      if (png) {
        const selectedLayer = layerId ? exportableLayers.find(layer => layer.id === layerId) : undefined;
        sequence = {
          shotId: (selectedLayer ? shot : resolved.shots[0])!.id,
          ...(selectedLayer ? { layerId: selectedLayer.id } : {}),
          transparent: alpha,
          ...(spriteSheet ? { spriteSheet: true, spriteSheetOptions: {
              trim: trimAlpha, scale: outputScale, padding: 2, extrusion: 1, format: atlasFormat,
              ...(columns === undefined ? {} : { columns }),
              ...(selectedLayer ? { animationName: selectedLayer.name } : {}),
            } } : { filePrefix }),
        };
        planPngSequenceFrames(projected?.project ?? project, sequence, projected?.scope ?? scope, config.fps);
        if (spriteSheet && columns !== undefined) planFixedAtlasCells(columns,
          Math.max(1, Math.round(config.width * outputScale)), Math.max(1, Math.round(config.height * outputScale)), 2, 1);
        if (!spriteSheet && !/^[a-zA-Z0-9_-]{1,60}$/u.test(filePrefix)) throw new Error('文件名前缀只接受英文字母、数字、下划线和短横线。');
      }
      return { config, sequence };
  }

  const validation = (() => {
    try { return { values: buildOutput(), problem: null }; }
    catch (error) { return { values: null, problem: error instanceof Error ? error.message : '无法开始导出。' }; }
  })();

  const codecKey = validation.values && !png
    ? JSON.stringify([preferences.format, validation.values.config.audio, validation.values.config.transparent]) : null;
  const [codecStatus, setCodecStatus] = useState<{ key: string; problem: string | null }>();
  const validatedOutput = validation.values?.config;
  const latestOutput = useRef(validatedOutput);
  latestOutput.current = validatedOutput;
  const outputFormat = preferences.format;
  useEffect(() => {
    const probe = window.pandaStage?.exportPreparation?.probe;
    const config = latestOutput.current;
    if (!codecKey || !config || !probe || outputFormat === 'png-sequence' || outputFormat === 'sprite-sheet') return;
    let current = true;
    void probe({ format: outputFormat, output: config }).then(result => {
      if (current) setCodecStatus({ key: codecKey, problem: result.ok ? null : result.problem });
    }).catch(() => {
      if (current) setCodecStatus({ key: codecKey, problem: '无法核对编码能力，请重新打开导出设置后重试。' });
    });
    return () => { current = false; };
  }, [codecKey, outputFormat]);
  const codecProblem = codecKey && codecStatus?.key === codecKey ? codecStatus.problem : null;
  const codecPending = Boolean(codecKey && typeof window.pandaStage?.exportPreparation?.probe === 'function' && codecStatus?.key !== codecKey);

  const availableCuts = (Object.keys(CopyNames) as DeliveryCopy[]).filter(cut =>
    cut !== 'unvoiced' || output.audio);
  const requested = !chosen && preferences.format === 'mp4' ? copies.filter(cut => availableCuts.includes(cut)) : [];
  const portraitProfiles = !chosen && scope.kind === 'sequence' && !profileId && preferences.format === 'mp4' &&
      output.width > output.height && !edition && !requested.length
    ? (project.editorialSequences?.find(row => row.id === sequenceId)?.presentations ?? []).filter(row => row.width < row.height &&
        !row.introShotId && !row.outroShotId && !row.watermark && !row.grade && row.centerX === undefined && row.centerY === undefined) : [];
  const portrait = portraitProfiles.find(row => row.id === portraitProfileId);
  const extraFormats = !chosen && preferences.format === 'mp4' && !profileId ? formats : [];
  const batch = !chosen && (purpose !== 'unlabelled' || requested.length > 0 || Boolean(edition) || Boolean(portrait) || extraFormats.length > 0);
  const proofOutput = proofDeliveryOutput(output);
  function begin(enqueue = false, checkProduction = false): void {
    if (!validation.values || codecProblem || codecPending) return;
    const { config, sequence } = validation.values;
    exportOutputPreference.write({ ...freeOutput, transparent: webmAlpha });
    if (chosen) onExport(preferences, sequence, scope, config, enqueue ? {} : undefined, checkProduction, chosen);
    else if (enqueue || batch) onExport(preferences, sequence, scope, config, { purpose: purpose === 'unlabelled' ? undefined : purpose, edition, copies: requested, ...(extraFormats.length ? { formats: extraFormats } : {}), ...(portrait ? { portraitProfileId: portrait.id } : {}) });
    else if (checkProduction) onExport(preferences, sequence, scope, config, undefined, true);
    else onExport(preferences, sequence, scope, config);
  }

  if (actorBatch) {
    const actorDurationMs = project.shots.find(row => row.id === actorBatch.shotId)?.durationMs ?? 0;
    const actorEndFrame = exportFrameIndexAtOrAfter(actorDurationMs, project.fps);
    const webm = actorBatch.formats?.includes('webm') ?? true;
    const gif = actorBatch.formats?.includes('gif') ?? false;
    const config = actorPreview ? actorOutput(freeOutput, project, actorPreview.selection) : undefined;
    const patch = (value: Partial<ActorDeliveryBatch>) => { setActorBatch({ ...actorBatch, ...value }); setActorProblem(''); };
    const submit = () => {
      if (!actorReview || actorReview.problems.length || !config) return;
      try {
        onExport({ ...preferences, format: webm ? 'webm' : 'gif' }, undefined, { kind: 'shot', shotId: actorBatch.shotId },
          { ...config, audio: webm && actorBatch.audio }, { actorBatch });
      } catch (error) { setActorProblem(error instanceof Error ? error.message : String(error)); }
    };
    return <dialog ref={dialog} className="export-options-dialog" aria-labelledby="export-options-title" onCancel={event => { event.preventDefault(); onCancel(); }}>
      <form onSubmit={event => { event.preventDefault(); submit(); }}>
        <h2 id="export-options-title">角色透明交付 · {actor?.name}</h2>
        <div className="export-options-workbench">
          <div className="export-options-preview">
            {actorPreview && config ? <ProductPreviewOverlay key={actorPreviewIndex + ':' + JSON.stringify(actorBatch)}
              project={actorPreview.project} projectRoot={projectRoot} shotId={actorPreview.shotId}
              embedded surfaceActive initialRange="project" initialTimeMs={actorPreview.scope.startMs}
              previewClip={actorPreview.scope} previewGeometry={{ ...config, fit: actorBatch.crop ? 'crop' : 'fit', actorCrop: actorBatch.crop }}
              autoCameraEnabled={false} suppressAudio={!webm || !actorBatch.audio} dialogueSilence={dialogueSilence} onAutoCameraChange={() => {}} onClose={onCancel} onHandoffReady={() => {}} />
              : <p>当前片段无法预览，请查看具体原因。</p>}
          </div>
          <div className="export-options-fields">
            {actorBatch.ranges.map((range, index) => <fieldset key={index}>
              <legend>片段 {index + 1}</legend>
              {(['startMs', 'endMs'] as const).map(key => <label key={key}>{key === 'startMs' ? '入点帧' : '出点帧（不含）'}
                <input type="number" min={0} max={key === 'endMs' ? actorEndFrame : Math.max(0, actorEndFrame - 1)}
                  value={key === 'endMs' && range.endMs === actorDurationMs ? actorEndFrame : frameIndexForTimeMs(range[key], project.fps)} onChange={event => {
                  const frame = Number(event.target.value);
                  // The exclusive tail is the real shot duration, including a possible partial frame.
                  const timeMs = key === 'endMs' && frame === actorEndFrame ? actorDurationMs : exportFrameTimeMs(frame, project.fps);
                  const ranges: ActorDeliveryBatch['ranges'] = actorBatch.ranges.map((row, i) => i === index ? { ...row, [key]: timeMs } : row) as ActorDeliveryBatch['ranges'];
                  patch({ ranges });
                }} /></label>)}
              <p>{range.startMs}–{range.endMs}ms</p>
              <button type="button" disabled={actorPreviewIndex === index} onClick={() => setActorPreviewIndex(index as 0 | 1)}>回看片段</button>
            </fieldset>)}
            <label><input type="checkbox" checked={webm} disabled={!gif}
              onChange={event => patch({ formats: event.target.checked ? ['webm', 'gif'] : ['gif'] })} />透明 WebM</label>
            <label><input type="checkbox" checked={gif} disabled={!webm || project.fps > 30}
              onChange={event => patch({ formats: event.target.checked ? ['webm', 'gif'] : ['webm'] })} />GIF（无声，最高 30 fps）</label>
            {gif && <>
              <label><input type="checkbox" checked={actorBatch.gifLoop ?? true}
                onChange={event => patch({ gifLoop: event.target.checked })} />循环播放 GIF</label>
              <label>GIF 画质<select value={actorBatch.gifQuality ?? 'standard'}
                onChange={event => patch({ gifQuality: event.target.value as ActorDeliveryBatch['gifQuality'] })}>
                <option value="compact">小文件</option><option value="standard">标准</option><option value="high">高画质</option>
              </select></label>
            </>}
            <label><input type="checkbox" disabled={!webm} checked={webm && actorBatch.audio} onChange={event => patch({ audio: event.target.checked })} />带此实例已绑定对白（不带其他音效）</label>
            <label><input type="checkbox" checked={actorBatch.subtitle} onChange={event => patch({ subtitle: event.target.checked })} />带此实例字幕</label>
            <label><input type="checkbox" checked={Boolean(actorBatch.attachedImages)} onChange={event => patch({ attachedImages: event.target.checked })} />带直接挂在角色上的随身图片</label>
            {actorPreview && <p>片段内关联对白 {actorPreview.dialogueCount} 条，沿原镜头时间，不重新配音。</p>}
            <label><input type="checkbox" checked={Boolean(actorBatch.crop)} onChange={event => patch({ crop: event.target.checked ?
              { x: 0, y: 0, width: project.width, height: project.height } : undefined })} />裁掉透明空白（固定舞台像素范围）</label>
            {actorBatch.crop && <div className="export-options-range">{(['x', 'y', 'width', 'height'] as const).map(key => <label key={key}>{({ x: '左', y: '上', width: '宽', height: '高' })[key]}
              <input type="number" min={0} value={actorBatch.crop![key]} onChange={event => patch({ crop: { ...actorBatch.crop!, [key]: Number(event.target.value) } })} /></label>)}</div>}
            {actorPreview && <p>回拼：镜头原入点，舞台左 {actorPreview.placement.x}、上 {actorPreview.placement.y}，{actorPreview.placement.width}×{actorPreview.placement.height}，{project.fps}fps。</p>}
            <p>选择新文件名前缀，各片段按所选格式独立排队，不覆盖现有文件。</p>
            {actorReview?.problems.map(problem => <p key={problem} role="alert">{problem}</p>)}
            {Boolean(actorReview?.problems.length) && <p>如需保留不支持独立角色交付的画面关系，请返回常规导出。</p>}
            {actorProblem && <p role="alert">{actorProblem}</p>}
          </div>
        </div>
        <div className="export-options-actions">
          <button type="button" onClick={() => setActorBatch(undefined)}>返回常规导出</button>
          <button type="submit" disabled={!config || !actorReview || actorReview.problems.length > 0}>另存两段并排队</button>
        </div>
      </form>
    </dialog>;
  }

  return <dialog ref={dialog} className="export-options-dialog" aria-labelledby="export-options-title"
    data-testid="export-options-dialog" onCancel={event => { event.preventDefault(); onCancel(); }}>
    <form onSubmit={event => { event.preventDefault(); begin(); }}>
      <h2 id="export-options-title">导出设置</h2>
      {actor && shot && shot.durationMs >= 125 && <button type="button" onClick={() => setActorBatch({
        shotId: shot.id, layerId: actor.id, audio: true, subtitle: true, ranges: [
          { startMs: 0, endMs: exportFrameTimeMs(Math.max(1, Math.floor(shot.durationMs * project.fps / 4000)), project.fps) },
          { startMs: exportFrameTimeMs(Math.floor(shot.durationMs * .75 * project.fps / 1000), project.fps), endMs: shot.durationMs },
        ],
      })}>另存选中角色的两段透明素材</button>}

      <div className="export-options-workbench">
      <div className="export-options-preview">
        {chosen ? <p>{resolved ? `输出 ${(resolved.durationMs / 1000).toFixed(2)} 秒` : '无可输出区间'}。
          {projected?.stageSize ? ` 原合成画幅 ${projected.stageSize.width} × ${projected.stageSize.height}，按源时间输出。`
            : '按实例的实际变速、方向和镜头画幅输出。'}</p> : <ProductPreviewOverlay
          key={scope.kind === 'shot' ? `shot:${shotId}:${layerId ?? ''}` : scope.kind === 'sequence' ? `sequence:${sequenceId}:${selectedSequenceRange}:${profileId}` : 'project'}
          outputLayerId={layerId}
          project={previewProject} projectRoot={projectRoot} shotId={shotId ?? null}
          embedded surfaceActive initialRange={scope.kind === 'shot' ? 'shot' : 'project'}
          initialTimeMs={previewClip?.startMs ?? 0} previewClip={previewClip}
          previewGeometry={{ ...output, transparent: alpha }}
          onPosition={setPositionMs}
          autoCameraEnabled={autoCameraEnabled}
          dialogueSilence={dialogueSilence}
          onAutoCameraChange={() => {}} onClose={onCancel} onHandoffReady={() => {}}
        />}
      </div>
      <div className="export-options-fields">
      <label>格式<select value={preferences.format} onChange={event => {
        const format = event.target.value as ExportPreferences['format'];
        setPreferences(value => ({ ...value, format }));
        // Keep an incompatible choice visible until the user picks a supported value.
        setError(format === 'gif' && output.fps > 30 ? '请选择 30 fps 或更低的 GIF 帧率。' : '');
      }}>
        <option value="mp4">MP4 视频</option>
        <option value="webm">WebM 视频</option>
        <option value="gif">GIF 视频</option>
        <option value="png-sequence">PNG 序列</option>
        <option value="sprite-sheet">精灵图（PNG + JSON）</option>
      </select></label>
      {!!project.compositions?.length && <label>输出来源<select value={sourceMode} onChange={event => {
        const mode = event.target.value as typeof sourceMode;
        setSourceMode(mode);
        if (mode === 'definition') {
          const definition = project.compositions?.find(item => item.id === definitionId);
          const size = definition?.crop ?? definition;
          if (size) setOutput(value => ({ ...value, width: Math.max(2, Math.ceil(size.width / 2) * 2), height: Math.max(2, Math.ceil(size.height / 2) * 2) }));
        } else if (mode === 'instance') setOutput(value => ({ ...value, width: project.width, height: project.height }));
      }}>
        <option value="normal">镜头／项目</option>
        <option value="definition">合成原时间</option>
        <option value="instance" disabled={!selectedCompositionLayer}>当前实例实际表现</option>
      </select></label>}
      {sourceMode === 'definition' && <label>合成定义<select value={definitionId} onChange={event => {
        setDefinitionId(event.target.value);
        const definition = project.compositions?.find(item => item.id === event.target.value);
        const size = definition?.crop ?? definition;
        if (size) setOutput(value => ({ ...value, width: Math.max(2, Math.ceil(size.width / 2) * 2), height: Math.max(2, Math.ceil(size.height / 2) * 2) }));
      }}>{project.compositions?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
      {!chosen && <label>范围<select value={scopeMode} onChange={event => { setScopeMode(event.target.value as ExportScope['kind']); setError(''); }}>
        <option value="project">整个项目</option>
        <option value="shot" disabled={!shot}>当前镜头</option>
        <option value="range">自定义区间</option>
        {project.editorialSequences?.length ? <option value="sequence">指定作品序列</option> : null}
      </select></label>}
      {!chosen && scope.kind === 'sequence' && <>
        <label>作品序列<select value={sequenceId} onChange={event => { setSequenceId(event.target.value); setSelectedSequenceRange(false); setProfileId(''); setPortraitProfileId(''); }}>
          {project.editorialSequences?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <label>包装规格<select value={profileId} onChange={event => setProfileId(event.target.value)}>
          <option value="">无额外包装</option>
          {project.editorialSequences?.find(item => item.id === sequenceId)?.presentations?.map(item =>
            <option key={item.id} value={item.id}>{item.name} · {item.width}×{item.height}</option>)}
        </select></label>
        {project.editorialSequences?.find(item => item.id === sequenceId)?.range && <label><input type="checkbox"
          checked={selectedSequenceRange} onChange={event => setSelectedSequenceRange(event.target.checked)} />只导出已保存选区</label>}
      </>}
      {ranged && <div className="export-options-range">
        <label>入点（毫秒）<input type="number" min={0} max={projectDuration} value={startMs}
          onChange={event => { setStartMs(Number(event.target.value)); setError(''); }} /></label>
        <button type="button" onClick={() => setStartMs(positionMs)}>设入点</button>
        <label>出点（毫秒）<input type="number" min={1} max={projectDuration} value={endMs}
          onChange={event => { setEndMs(Number(event.target.value)); setError(''); }} /></label>
        <button type="button" onClick={() => setEndMs(positionMs)}>设出点</button>
      </div>}
      <div className="export-options-range">
        <label>宽度<input type="number" min={2} max={8192} value={output.width} disabled={scope.kind === 'sequence' && !!selectedPresentation}
          onChange={event => setOutput(value => ({ ...value, width: Number(event.target.value) }))} /></label>
        <label>高度<input type="number" min={2} max={8192} value={output.height} disabled={scope.kind === 'sequence' && !!selectedPresentation}
          onChange={event => setOutput(value => ({ ...value, height: Number(event.target.value) }))} /></label>
        <label>帧率<select value={output.fps} onChange={event =>
          setOutput(value => ({ ...value, fps: Number(event.target.value) as ExportOutputConfiguration['fps'] }))}>
          {gif && output.fps > 30 && <option value={output.fps} disabled>{output.fps} fps（GIF 不支持）</option>}
          {(gif ? [8, 12, 15, 24, 25, 30] : [8, 12, 15, 24, 25, 30, 48, 50, 60]).map(fps => <option key={fps} value={fps}>{fps} fps</option>)}
        </select></label>
      </div>
      <label>画面适配<select value={output.fit} disabled={scope.kind === 'sequence' && !!selectedPresentation} onChange={event => setOutput(value => ({ ...value, fit: event.target.value === 'crop' ? 'crop' : 'fit' }))}>
        <option value="fit">完整适配</option><option value="crop">填充裁切</option>
      </select></label>
      {output.fit === 'crop' && output.width * project.height !== output.height * project.width && <label>
        {output.width * project.height < output.height * project.width ? '左右取景' : '上下取景'}
        <input type="range" min={0} max={100} value={Math.round(100 * (output.cropPosition ?? 0.5))}
          disabled={scope.kind === 'sequence' && !!selectedPresentation}
          onChange={event => setOutput(value => ({ ...value, cropPosition: Number(event.target.value) / 100 }))} />
      </label>}
      {png ? <>
          {!chosen && scopeMode === 'shot' && exportableLayers.length > 0 ? <label>导出对象<select value={targetLayerId} onChange={event => {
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
          {layerId ? <p>仅导出选中对象的透明帧，不含背景及其他图层。</p> : null}
          <p>PNG 素材和图集不包含音轨；带声成片请选 MP4 或 WebM。</p>
        {spriteSheet ? <>
          <label>排布<select value={columns === undefined ? 'auto' : 'grid'} onChange={event => setColumns(event.target.value === 'grid' ? 2 : undefined)}>
            <option value="auto">自动紧凑</option><option value="grid">固定列数</option>
          </select></label>
          {columns !== undefined && <label>列数<input type="number" min={1} max={8192} value={columns}
            onChange={event => setColumns(Number(event.target.value))} /></label>}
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
        </> : <>
          <label>文件名前缀<input value={filePrefix} maxLength={60} onChange={event => setFilePrefix(event.target.value)} /></label>
          <label className="export-options-alpha"><input type="checkbox" checked={Boolean(layerId) || Boolean(chosen) || preferences.transparent} disabled={Boolean(layerId) || Boolean(chosen)}
            onChange={event => setPreferences(value => ({ ...value, transparent: event.target.checked }))} />透明底</label>
        </>}
      </> : <>
        {preferences.format === 'mp4' && <p>MP4 不保留透明度；如需透明素材，请选 PNG 序列、图集或透明 WebM。</p>}
        <label>画质<select value={output.quality} onChange={event => setOutput(value => ({ ...value, quality: event.target.value as ExportOutputConfiguration['quality'] }))}>
          <option value="standard">标准</option><option value="high">高质量</option><option value="compact">较小体积</option>
        </select></label>
        {gif ? <>
          <label className="export-options-alpha"><input type="checkbox" checked={preferences.gifLoop ?? true}
            onChange={event => setPreferences(value => ({ ...value, gifLoop: event.target.checked }))} />循环播放</label>
          <label className="export-options-alpha"><input type="checkbox" checked={preferences.transparent}
            onChange={event => setPreferences(value => ({ ...value, transparent: event.target.checked }))} />透明底（二值透明）</label>
        </> : <label className="export-options-alpha"><input type="checkbox" checked={output.audio}
            onChange={event => setOutput(value => ({ ...value, audio: event.target.checked }))} />输出声音</label>}
        {preferences.format === 'webm' && <label className="export-options-alpha"><input type="checkbox" checked={webmAlpha}
          onChange={event => setWebmAlpha(event.target.checked)} />透明底（由媒体工具实测；不支持时请用 PNG 序列）</label>}
      </>}
      {purpose !== 'unlabelled' && portraitProfiles.length > 0 && <label>同批另存竖版<select value={portrait?.id ?? ''} onChange={event => setPortraitProfileId(event.target.value)}>
        <option value="">仅当前横版</option>{portraitProfiles.map(row => <option key={row.id} value={row.id}>{row.name} · {row.width}×{row.height}</option>)}
      </select></label>}
      {portrait && <p role="status">同一冻结剪辑另存「-竖版.mp4」，已有文件不会自动覆盖。</p>}
      {!chosen && <label>输出用途<select value={purpose} onChange={event => {
        const next = event.target.value as DeliveryPurpose | 'unlabelled';
        setPurpose(next);
        if (next === 'unlabelled') { setCopies([]); setFormats([]); setSubtitleAnchorY(undefined); setPortraitProfileId(''); }
      }}>
        <option value="delivery">正式交付</option><option value="review">审片（按当前规格）</option><option value="unlabelled">普通导出（不记录用途）</option>
      </select></label>}
      {!chosen && purpose !== 'unlabelled' && preferences.format === 'mp4' && <details className="export-cuts">
        <summary>交付版本{requested.length > 0 ? ` · ${requested.length + 1} 份` : ''}</summary>
        <div>
          {availableCuts.map(cut => <label key={cut}>
            <input type="checkbox" checked={copies.includes(cut)} onChange={event => {
              setCopies(event.target.checked ? [...copies, cut] : copies.filter(item => item !== cut));
            }} />另存{CopyNames[cut]}版{cut === 'proof' ? `（${proofOutput.width}×${proofOutput.height} · ${proofOutput.fps} fps · 较小体积）` : ''}
          </label>)}
        </div>
        {!profileId && <div>
          {(['gif', 'png-sequence'] as const).map(format => <label key={format}>
            <input type="checkbox" checked={formats.includes(format)} onChange={event =>
              setFormats(event.target.checked ? [...formats, format] : formats.filter(item => item !== format))} />
            {format === 'gif' ? '另存 GIF（最高 30 fps，无声）' : '另存 PNG 帧序列（原帧率）'}
          </label>)}
        </div>}
        <label><input type="checkbox" checked={subtitleAnchorY !== undefined}
          onChange={event => setSubtitleAnchorY(event.target.checked ? 0.82 : undefined)} />统一字幕高度</label>
        {subtitleAnchorY !== undefined && <input aria-label="字幕位置" type="range" min={0} max={100}
          value={Math.round(100 * subtitleAnchorY)} onChange={event => setSubtitleAnchorY(Number(event.target.value) / 100)} />}
      </details>}
      {!chosen && preferences.format === 'mp4' && resourceContext && <ExportResourceControls
        key={resourceContext.revision} context={resourceContext}
        plan={validatedOutput && !codecPending && !codecProblem ? {
          kind: 'schedule', scope, output: validatedOutput, cameraMode: autoCameraEnabled ? 'speaker-focus' : 'static',
          edition, dialogueSilence, hints: { followEditor: true,
            focus: shot ? { shotId: shot.id, timeMs: Math.max(0, Math.round(playheadMs)) } : undefined },
        } : undefined}
      />}
      {(!alpha || (!png && !gif)) && <details>
        <summary>高级设置</summary>
        {!alpha && <label>底色<input type="color" value={output.background ?? '#000000'}
          onChange={event => setOutput(value => ({ ...value, background: event.target.value }))} /></label>}
        {!png && !gif && <label>视频码率（kbps）<input type="number" min={100} max={100000} placeholder="按画质预设"
          value={output.videoBitrateKbps ?? ''}
          onChange={event => setOutput(value => ({ ...value, videoBitrateKbps: event.target.value ? Number(event.target.value) : undefined }))} /></label>}
      </details>}
      {!chosen && remainder.length > 0 && <p>本次输出的处理方式：{remainder.join('；')}。可在素材库「完善素材」中检查。</p>}
      {!chosen && onOpenCompletion && <div>
        {checking && <small role="status">正在检查本次素材…</small>}
        {health?.key === scopeKey && health.project === project && <p role="status">{health.missing.length ? '文件不可用：' + health.missing.join('、') : '本次使用的文件均可读取。'}</p>}
        {(remainder.length > 0 || (health?.key === scopeKey && health.project === project && health.missing.length > 0)) &&
          <Button type="button" variant="secondary" onClick={onOpenCompletion}>前往素材库</Button>}
      </div>}
      {validation.problem || codecProblem || error ? <p role="alert">{validation.problem ?? codecProblem ?? error}</p> : null}
      {codecPending && <small role="status">正在检查编码能力…</small>}
      </div>
      </div>
      <div className="export-options-actions">
        <Button type="button" onClick={onCancel} variant="secondary">取消</Button>
        {!batch && <Button type="button" variant="secondary" disabled={!validation.values || !!codecProblem || codecPending}
          onClick={() => begin(false, true)}>先检查…</Button>}
        {!batch && <Button type="button" variant="secondary" disabled={!validation.values || !!codecProblem || codecPending}
          onClick={() => begin(true)}>加入队列…</Button>}
        <Button type="submit" disabled={!validation.values || !!codecProblem || codecPending}>
          {batch ? `选择位置并排队（${requested.length + 1} 份）` : '选择输出位置'}
        </Button>
      </div>
    </form>
  </dialog>;
}
