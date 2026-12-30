import { isAutomaticSpeechDisabled } from '../../../domain/models/speechPerformance';
import type { MouthPoseAnalysisRequest } from '../../../shared/mouth-pose-analysis-api';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  applyMouthPoseDraft, selectMouthPoseGeneration, type Dialogue, type ImageAsset, type MouthPoseDraftSegment, type Shot,
} from '../../../domain';
import { resolveDialogueSpeakerLayer } from '../../../domain/selectors/dialogue-speaker';
import { resolveDialogueVoice } from '../../../domain/selectors/dialogue-voice';
import { shotStore } from '../../stores/shotStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { useProjectImageThumbnails } from '../characters/CharacterIdentity';
import { GraphicFacePreview } from '../characters/GraphicFacePicker';
import { MOUTH_POSE_LABELS } from '../characters/MouthPoseSetEditor';

type DraftAuthority = {
  snapshot: EditorProjectSnapshot;
  projectInstanceId: number | null;
  key: string;
  selection: Parameters<typeof selectMouthPoseGeneration>[1];
};
type Draft = DraftAuthority & { segments: MouthPoseDraftSegment[] };

export function MouthPoseDraftControl({ snapshot, shot, dialogue }: {
  snapshot: EditorProjectSnapshot; shot: Shot; dialogue: Dialogue;
}) {
  const voice = resolveDialogueVoice(shot, dialogue.voiceSplice ? { audioClipId: dialogue.voiceSplice.replacementClipId } : dialogue, (id) => snapshot.project.assets.find((asset) => asset.id === id));
  const editableStart = dialogue.voiceSplice && voice ? Math.max(voice.startMs, dialogue.startMs) : (voice ?? dialogue).startMs;
  const editableEnd = dialogue.voiceSplice && voice ? Math.min(voice.endMs, dialogue.endMs) : (voice ?? dialogue).endMs;
  const [mode, setMode] = useState<NonNullable<MouthPoseAnalysisRequest['mode']>>('acoustic');
  const [from, setFrom] = useState(String(editableStart / 1_000));
  const [to, setTo] = useState(String(editableEnd / 1_000));
  const [pending, setPending] = useState<DraftAuthority>();
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState('');
  const [inspected, setInspected] = useState(0);
  const request = useRef<string | undefined>(undefined);
  const character = snapshot.project.characters.find((item) => item.id === dialogue.characterId);
  const speaker = resolveDialogueSpeakerLayer(shot, dialogue);
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const layerId = speaker && !speaker.locked ? speaker.id : '';
  const isLive = (authority: DraftAuthority): boolean =>
    editorProjectStore.getSnapshot() === authority.snapshot &&
    editorProjectStore.getProjectInstanceId() === authority.projectInstanceId &&
    shotStore.getCurrentShotId() === authority.selection.shotId;
  const key = JSON.stringify([projectInstanceId, shot.id, dialogue.id, layerId, from, to, mode]);
  const isCurrent = (authority?: DraftAuthority) =>
    authority?.snapshot === snapshot && authority.key === key && isLive(authority);
  const currentDraft = isCurrent(draft) ? draft : undefined;
  const busy = isCurrent(pending);

  useEffect(() => () => {
    const requestId = request.current;
    request.current = undefined;
    if (requestId) void window.pandaStage?.assets?.cancelMouthPoseAnalysis(requestId).catch(() => undefined);
  }, [snapshot, key]);

  function cancel() {
    const requestId = request.current;
    request.current = undefined;
    if (requestId) void window.pandaStage.assets.cancelMouthPoseAnalysis(requestId).catch(() => undefined);
    setPending(undefined);
    setDraft(undefined);
  }

  async function generate() {
    setError('');
    if (!from.trim() || !to.trim()) { setError('请输入分析范围。'); return; }
    const selection = { shotId: shot.id, dialogueId: dialogue.id, layerId,
      startMs: Math.round(Number(from) * 1_000), endMs: Math.round(Number(to) * 1_000) };
    let id: string | undefined;
    try {
      const source = selectMouthPoseGeneration(snapshot.project, selection);
      const authority = { snapshot, projectInstanceId, key, selection: { ...selection, ...source.audio } };
      if (!isLive(authority)) return;
      id = crypto.randomUUID();
      request.current = id;
      setPending(authority);
      setDraft(undefined);
      const analyzed = await window.pandaStage.assets.analyzeMouthPoses({
        projectRoot: snapshot.projectRoot, assetId: source.asset.id, sha256: source.sha256,
        requestId: id, mode, sourceStartMs: source.sourceStartMs, durationMs: source.audio.endMs - source.audio.startMs,
      });
      if (request.current !== id || !isLive(authority)) return;
      if (!analyzed?.length) throw new Error('无法分析这段配音，请确认音频文件可以正常播放。');
      const segments: MouthPoseDraftSegment[] = [];
      const push = (segment: MouthPoseDraftSegment) => {
        if (segment.endMs <= segment.startMs) return;
        const prev = segments.at(-1);
        if (prev?.category === segment.category && prev.endMs === segment.startMs) prev.endMs = segment.endMs;
        else segments.push(segment);
      };
      for (const item of analyzed) push({ category: item.category,
        startMs: source.audio.startMs + item.startMs, endMs: source.audio.startMs + item.endMs });
      setInspected(0);
      setDraft({ ...authority, segments });
      request.current = undefined;
      setPending(undefined);
    } catch (problem) {
      if (editorProjectStore.getSnapshot() !== snapshot ||
        editorProjectStore.getProjectInstanceId() !== projectInstanceId ||
        shotStore.getCurrentShotId() !== shot.id || (id && request.current !== id)) return;
      setError(problem instanceof Error ? problem.message : '无法生成口型。');
      request.current = undefined;
      setPending(undefined);
    }
  }

  function apply() {
    if (!currentDraft || !isLive(currentDraft)) return;
    try {
      const next = applyMouthPoseDraft(snapshot.project, currentDraft.selection, currentDraft.segments, () => crypto.randomUUID());
      editorProjectStore.updateProject(next, '应用口型草稿');
      setDraft(undefined);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : '无法应用口型草稿。');
    }
  }

  const oldCue = currentDraft && shot.timelineEvents.some((event) =>
    event.type === 'mouth-cue' && event.layerId === layerId && event.startMs < currentDraft.selection.endMs);
  const preview = currentDraft?.segments[inspected];
  const mapped = preview && character?.mouthPoseSet?.poses.find((pose) =>
    pose.id === character.mouthPoseSet?.analyzerMapping[preview.category]);
  const imageId = mapped?.source.kind === 'image' ? mapped.source.assetId : undefined;
  const previewAssets = useMemo(() => snapshot.project.assets.filter((asset): asset is ImageAsset =>
    asset.kind === 'image' && asset.id === imageId), [snapshot.project.assets, imageId]);
  const { thumbnails, onThumbnailError } = useProjectImageThumbnails(snapshot.projectRoot, previewAssets, snapshot.project);
  const thumbnail = imageId ? thumbnails[imageId] : undefined;
  if (!character) return null;
  return <details className="dialogue-mouth-pose" data-testid="dialogue-mouth-pose">
    <summary>生成口型</summary>
    {dialogue.voiceSplice && <p>已定位到替配与台词重叠的范围；仅分析这段录音，手修口型保持不变。</p>}
    {isAutomaticSpeechDisabled(dialogue) ? <p>已关闭自动说话表现。</p> : !character.mouthPoseSet ? <p>请先在角色的「可编辑口型」中配置姿态。</p> : <>
      {!layerId && <p>{speaker?.locked ? '说话实例已锁定。' : '请先在对白属性中绑定具体说话实例。'}</p>}
      <label>开始（秒） <input aria-label="口型分析开始秒数" type="number" min="0" step="0.001" value={from}
        onChange={(event) => { cancel(); setFrom(event.currentTarget.value); }} /></label>
      <label>结束（秒） <input aria-label="口型分析结束秒数" type="number" min="0" step="0.001" value={to}
        onChange={(event) => { cancel(); setTo(event.currentTarget.value); }} /></label>
      <label>匹配方式<select aria-label="口型匹配方式" value={mode} onChange={event => { cancel(); setMode(event.currentTarget.value as typeof mode); }}>
        <option value="open-close">开闭</option><option value="energy">声强</option><option value="acoustic">声学匹配（非音素）</option>
      </select></label>
      {busy ? <button type="button" onClick={cancel}>取消分析</button>
        : <button type="button" disabled={!layerId || !voice} onClick={() => void generate()}>分析配音</button>}
      {!voice ? <p>绑定配音后可生成草稿。时间轴仍可手动添加口型。</p> : null}
      {character.mouthPoseSet.driveMode === 'asset-loop' ? <p>当前为素材循环。切换到口型帧后，自动生成的口型段会生效。</p> : null}
      {currentDraft ? <>
        {oldCue ? <p role="status">旧张闭嘴标记会盖过自动段。可在时间轴选择并删除对应标记。</p> : null}
        <label>草稿段 <select value={inspected} onChange={(event) => setInspected(Number(event.currentTarget.value))}>
          {currentDraft.segments.map((segment, i) => <option key={segment.startMs} value={i}>
            {segment.startMs / 1_000}–{segment.endMs / 1_000} 秒 · {MOUTH_POSE_LABELS[segment.category]}
          </option>)}
        </select></label>
        {mapped ? <output>{mapped.name}</output> : null}
        {mapped?.source.kind === 'fla-graphic' ? <GraphicFacePreview source={mapped.source} label={`口型预览：${mapped.name}`} /> : null}
        {thumbnail?.status === 'ready' && imageId ? <img src={thumbnail.dataUrl} alt={`口型预览：${mapped?.name}`} width={48} height={48}
          style={{ objectFit: 'contain' }} onError={() => onThumbnailError(imageId)} /> : null}
        <button type="button" onClick={apply}>应用草稿</button>
        <button type="button" onClick={cancel}>丢弃草稿</button>
      </> : null}
    </>}
    {error ? <p role="alert">{error}</p> : null}
  </details>;
}
