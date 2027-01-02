import { useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import { planGazeFollow, type GazeFollowInput } from '../../../domain/services/GazeFollowService';
import { activeRiglessAppearance, resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';
import { useTimelineCommittedTime } from '../timeline/timelineUiStore';

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean; autoCameraEnabled: boolean;
  onPreview?: (project: Project, startMs: number) => void;
  onGroupPrepare?: (input: GazeFollowInput) => void };

/** A bounded draft, then ordinary Project history; no special runtime playback state. */
export function GazeFollowControl({ snapshot, shot, layer, suspended, autoCameraEnabled, onPreview, onGroupPrepare }: Props) {
  const currentTimeMs = useTimelineCommittedTime();
  const [values, setValues] = useState({ target: '', head: '', eyes: [] as string[], headParts: [] as string[], duration: 24,
    lead: 2, eyeTravel: 4, headTravel: 8, unavailable: 'hold' as GazeFollowInput['unavailable'], coveredFrom: 0, coveredLength: 0 });
  const [prepared, setPrepared] = useState<{ snapshot: EditorProjectSnapshot; autoCameraEnabled: boolean; plan: ReturnType<typeof planGazeFollow> }>();
  const [error, setError] = useState('');
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = snapshot.project.characters.find(row => row.id === characterId);
  if (layer.locked || character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, layer)) return null;
  const rig = resolveEffectiveRig(character, layer);
  const parts = rig.parts.filter(part => part.visible && !rig.bitmapSkins?.some(s => s.partId === part.partId) && !rig.vectorSkins?.some(s => s.partId === part.partId));
  const targets = shot.layers.filter(row => row.id !== layer.id && row.id !== shot.backgroundLayerId && (row.source.kind === 'asset' || row.source.kind === 'animation'));
  if (!parts.length || !targets.length) return null;
  const live = () => !suspended && editorProjectStore.getEditingSnapshot() === snapshot && shotStore.getCurrentShotId() === shot.id;
  const change = (patch: Partial<typeof values>) => { setValues(previous => ({ ...previous, ...patch })); setPrepared(undefined); setError(''); };
  const scope = [editorProjectStore.getProjectInstanceId(), shot.id, layer.id, 'gaze'].join(':');
  const number = (key: 'duration' | 'lead' | 'eyeTravel' | 'headTravel' | 'coveredFrom' | 'coveredLength', label: string, min: number, max: number) =>
    <NumericField label={label} scrubLabel={'拖动调节' + label} scope={scope + ':' + key} value={String(values[key])} min={min} max={max} step={1}
      onCommit={n => change({ [key]: Math.round(n) })} />;
  const checked = (event: React.ChangeEvent<HTMLSelectElement>) => Array.from(event.currentTarget.selectedOptions, option => option.value);
  const plan = prepared?.snapshot === snapshot && prepared.autoCameraEnabled === autoCameraEnabled ? prepared.plan : undefined;
  const prepare = () => {
    if (!live()) return;
    setPrepared(undefined); setError('');
    try {
      const headStartFrame = frameIndexForTimeMs(currentTimeMs), start = headStartFrame - (values.eyes.length ? values.lead : 0);
      const endFrame = Math.min(frameIndexForTimeMs(lastValidFrameTime(shot.durationMs)), headStartFrame + values.duration);
      const configuredHead = [values.head, ...values.headParts.filter(id => id !== values.head && !values.eyes.includes(id))];
      const input: GazeFollowInput = {
        layerId: layer.id, targetLayerId: values.target, originPartId: values.head, headPartIds: configuredHead,
        eyePartIds: values.eyes, headStartFrame, endFrame, leadFrames: values.lead, eyeTravel: values.eyeTravel,
        headTravel: values.headTravel, unavailable: values.unavailable, cameraMode: autoCameraEnabled ? 'speaker-focus' : 'static',
        ...(values.coveredLength > 0 ? { covered: [{ fromFrame: start + values.coveredFrom, toFrame: start + values.coveredFrom + values.coveredLength }] } : {}),
      };
      const result = planGazeFollow(snapshot.project, shot.id, input);
      if (onGroupPrepare) {
        onGroupPrepare(input);
      } else setPrepared({ snapshot, autoCameraEnabled, plan: result });
    } catch (cause) { setError(cause instanceof Error ? cause.message : '未生成视线试演。'); }
  };
  return <details className="animation-curve-fields">
    <summary>目光跟随道具</summary>
    <fieldset disabled={suspended}>
      <label>目标<select value={values.target} onChange={event => change({ target: event.currentTarget.value })}>
        <option value="">请选择</option>{targets.map(target => <option key={target.id} value={target.id}>{target.name}</option>)}
      </select></label>
      <label>头部参考<select value={values.head} onChange={event => {
        const head = event.currentTarget.value;
        change({ head, eyes: values.eyes.filter(id => id !== head), headParts: (rig.headMotionBinding?.partIds ?? []).filter(id => id !== head && !values.eyes.includes(id) && parts.some(p => p.partId === id)) });
      }}><option value="">请选择</option>{parts.map(part => <option key={part.partId} value={part.partId}>{part.displayName ?? part.partId}</option>)}</select></label>
      <label>独立眼睛（不选则整脸）<select multiple size={Math.min(3, parts.length)} value={values.eyes} onChange={event => change({ eyes: checked(event) })}>
        {parts.filter(part => part.partId !== values.head && !rig.faceBinding?.replacePartIds.includes(part.partId) && part.partId !== rig.faceBinding?.targetPartId)
          .map(part => <option key={part.partId} value={part.partId}>{part.displayName ?? part.partId}</option>)}
      </select></label>
      {values.head && <details><summary>跟随范围与校准</summary>
        <label>其他随头部件<select multiple size={Math.min(3, parts.length)} value={values.headParts} onChange={event => change({ headParts: checked(event) })}>
          {parts.filter(part => part.partId !== values.head && !values.eyes.includes(part.partId)).map(part => <option key={part.partId} value={part.partId}>{part.displayName ?? part.partId}</option>)}
        </select></label>
        {number('duration', '头部开始后帧数', 1, 120)}
        {!!values.eyes.length && <>{number('lead', '眼睛提前帧数', 0, 24)}{number('eyeTravel', '眼睛移动像素', 0, 200)}</>}
        {number('headTravel', '头部移动像素', 0, 200)}
        <label>目标消失<select value={values.unavailable} onChange={event => change({ unavailable: event.currentTarget.value === 'hold' ? 'hold' : 'release' })}>
          <option value="hold">停留</option><option value="release">放开</option></select></label>
        <details><summary>手动标记遮挡</summary>
          {number('coveredFrom', '从试演开始后第几帧', 0, 119)}{number('coveredLength', '遮挡帧数（0 为无）', 0, 120)}
        </details>
      </details>}
      <Button variant="secondary" disabled={!values.target || !values.head} onClick={prepare}>{onGroupPrepare ? '加入共同改时' : '从播放头试演'}</Button>
      {plan && <><output>{plan.wholeFace ? '整脸' : '眼睛先动'} · {plan.startFrame}–{plan.endFrame} · 目标不可定位 {plan.unavailableFrames.length} 帧</output>
        {onPreview && <><Button variant="secondary" onClick={() => { if (live()) onPreview(snapshot.project, frameTimeMs(plan.startFrame - 1)); }}>原版</Button>
          <Button variant="secondary" onClick={() => { if (live()) onPreview(plan.project, frameTimeMs(plan.startFrame - 1)); }}>试演版</Button></>}
        <Button onClick={() => {
          if (!live()) return;
          try { editorProjectStore.updateProject(plan.project, '采纳目光跟随'); setPrepared(undefined); }
          catch (cause) { setError(cause instanceof Error ? cause.message : '未保存试演。'); }
        }}>采纳</Button>
        <Button variant="secondary" onClick={() => setPrepared(undefined)}>取消</Button>
      </>}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  </details>;
}
