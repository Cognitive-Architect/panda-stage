import { useActionWorkbench } from '../actions/actionWorkbench';
import { applyVerifiedKneePatch } from '../characters/applyVerifiedKneePatch';
import { useLayoutEffect, useRef, useState } from 'react';
import { selectionStore } from '../../stores/selectionStore';
import type { Layer, Project, Shot } from '../../../domain';
import { planKneeAudition, planKneePlaceholder } from '../../../domain/services/KneeAuditionService';
import { activeRiglessAppearance } from '../../../domain/selectors/layerCharacterAppearance';
import type { KneeAudition } from '../../../domain/models/kneeAudition';
import { frameIndexForTimeMs, frameTimeMs } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore, useTimelineCommittedTime } from '../timeline/timelineUiStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';

export type KneePoseHandoff = { snapshot: EditorProjectSnapshot; instance: number | null; shotId: string; layerId: string; frame: number };
type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean;
  onPreview?: (project: Project, startMs: number) => void; onOpenAlternatePose?: (target: KneePoseHandoff) => void };
export function KneeAuditionControl({ snapshot, shot, layer, suspended, onPreview, onOpenAlternatePose }: Props) {
  const currentTimeMs = useTimelineCommittedTime();
  const workbench = useActionWorkbench();
  const [side, setSide] = useState<'L' | 'R'>('L');
  const [angle, setAngle] = useState(32);
  const [donor, setDonor] = useState('');
  const [placeholder, setPlaceholder] = useState({ assetId: '', x: '', y: '' });
  const [draft, setDraft] = useState<{ snapshot: EditorProjectSnapshot; input: KneeAudition; result: ReturnType<typeof planKneeAudition> }>();
  const [message, setMessage] = useState('');
  const [applying, setApplying] = useState(false);
  const pending = useRef(false);
  const details = useRef<HTMLDetailsElement>(null);
  const generation = useRef(0);
  const instance = editorProjectStore.getProjectInstanceId();
  useLayoutEffect(() => {
    generation.current++;
    let selected = selectionStore.getSelectedLayerId();
    const releaseSelection = selectionStore.subscribe(() => {
      const current = selectionStore.getSelectedLayerId();
      if (current !== selected) { generation.current++; selected = current; }
    });
    const releaseShot = shotStore.subscribe(() => { generation.current++; });
    return () => { generation.current++; releaseSelection(); releaseShot(); };
  }, [snapshot, shot.id, layer.id, instance, suspended]);
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = snapshot.project.characters.find(row => row.id === characterId);
  if (character?.mode !== 'adaptive-parts') return null;
  const alternatePoseAvailable = Boolean(onOpenAlternatePose && character.bodyPoses?.length && !activeRiglessAppearance(character, layer));
  const live = () => !suspended && details.current?.isConnected === true && details.current.open &&
    !details.current.closest('[inert], [hidden]') && editorProjectStore.getProjectInstanceId() === instance &&
    shotStore.getCurrentShotId() === shot.id && selectionStore.getSelectedLayerId() === layer.id &&
    editorProjectStore.getEditingSnapshot() === snapshot;
  const wipe = () => { setDraft(undefined); setMessage(''); };
  const prepare = () => {
    if (!live()) return;
    wipe();
    try {
      const input: KneeAudition = {
        layerId: layer.id, side, frame: frameIndexForTimeMs(currentTimeMs), bendDegrees: angle, ...(donor && { donorCharacterId: donor }),
      };
      setDraft({ snapshot, input, result: planKneeAudition(snapshot.project, shot.id, input) });
    } catch (cause) { setMessage(cause instanceof Error ? cause.message : '无法准备屈膝试演。'); }
  };
  const controlScope = [snapshot.project.id, editorProjectStore.getProjectInstanceId(), shot.id, layer.id].join(':');
  const result = draft?.snapshot === snapshot ? draft.result : undefined;
  return <details ref={details} onToggle={event => { if (!event.currentTarget.open) generation.current++; }} className="animation-curve-fields"><summary>屈膝试演与单处补图</summary>
    <fieldset disabled={suspended || applying}>
      <label>试演部位<select value={side} onChange={event => { setSide(event.currentTarget.value === 'R' ? 'R' : 'L'); wipe(); }}>
        <option value="L">左膝</option><option value="R">右膝</option>
      </select></label>
      <NumericField label="屈膝角度" scrubLabel="拖动调节屈膝角度" scope={controlScope + ":KneeAuditionControl:angle"} min={-100} max={100} step={1} value={String(angle)} onCommit={value => { setAngle(value); wipe(); }} />
      <label>对比装配<select value={donor} onChange={event => { setDonor(event.currentTarget.value); wipe(); }}>
        <option value="">只看原装配</option>
        {snapshot.project.characters.filter(row => row.mode === 'adaptive-parts' && row.id !== characterId)
          .map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <Button variant="secondary" onClick={prepare}>在播放头核对动作与补图</Button>
      {result?.status === 'approximate' && <>
        <p role="status">{result.reason} {result.fallback.join('；')}。</p>
        {alternatePoseAvailable && <Button variant="secondary" onClick={() => {
          if (!live() || !draft || frameIndexForTimeMs(timelineUiStore.getSnapshot().currentTimeMs) !== draft.input.frame) {
            setMessage('播放头或选区已变化，请重新核对这一帧。');
            return;
          }
          onOpenAlternatePose?.({ snapshot, instance, shotId: shot.id, layerId: layer.id, frame: draft.input.frame });
        }}>在该帧试用已存身体姿势</Button>}
        {workbench?.openCharacterAppearance && instance !== null && <Button variant="secondary" onClick={event => {
          if (!live() || !draft) return;
          const isCurrent = () => editorProjectStore.getEditingSnapshot() === snapshot &&
            editorProjectStore.getProjectInstanceId() === instance && shotStore.getCurrentShotId() === shot.id &&
            selectionStore.getSelectedLayerId() === layer.id &&
            frameIndexForTimeMs(timelineUiStore.getSnapshot().currentTimeMs) === draft.input.frame;
          if (!isCurrent()) { setMessage('播放头或选区已变化，请重新核对这一帧。'); return; }
          workbench.openCharacterAppearance?.({ shotId: shot.id, layerId: layer.id, characterId: character.id,
            wholeFallback: { isCurrent, returnFocusTo: event.currentTarget } });
        }}>用整图替代这次出场（非单帧）</Button>}
        <label>单帧占位图片<select value={placeholder.assetId}
          onChange={event => setPlaceholder({ ...placeholder, assetId: event.currentTarget.value })}>
          <option value="">选择已有图片</option>
          {snapshot.project.assets.filter(asset => asset.kind === 'image').map(asset =>
            <option key={asset.id} value={asset.id}>{asset.name}</option>)}
        </select></label>
        <label>占位舞台 X<input type="number" min={0} max={snapshot.project.width} value={placeholder.x}
          onChange={event => setPlaceholder({ ...placeholder, x: event.currentTarget.value })} /></label>
        <label>占位舞台 Y<input type="number" min={0} max={snapshot.project.height} value={placeholder.y}
          onChange={event => setPlaceholder({ ...placeholder, y: event.currentTarget.value })} /></label>
        <p>仅在第 {result.frame} 帧放置独立图层；坐标由你指定，不核验关节或落点。</p>
        <Button variant="secondary" disabled={!placeholder.assetId || !placeholder.x || !placeholder.y} onClick={() => {
          if (!live() || !draft || frameIndexForTimeMs(timelineUiStore.getSnapshot().currentTimeMs) !== draft.input.frame) return;
          try {
            const plan = planKneePlaceholder(snapshot.project, shot.id, draft.input, {
              assetId: placeholder.assetId, x: Number(placeholder.x), y: Number(placeholder.y),
            });
            editorProjectStore.updateProject(plan.project, '放置单帧屈膝占位');
            wipe();
          } catch (cause) { setMessage(cause instanceof Error ? cause.message : '未放置占位。'); }
        }}>放置单帧占位图层</Button>
      </>}
      {result && result.status !== 'approximate' && <>
        <output>实际屈膝 {result.actualBendDeg.toFixed(1)}° · {result.skinned ? '已有蒙皮' : '独立位图部件'} · 绘制层序 {result.drawOrder}</output>
        {onPreview && <Button variant="secondary" onClick={() => {
          if (live()) onPreview(result.baselinePreview, frameTimeMs(result.frame - 1));
        }}>试演原关节</Button>}
        {result.status === 'compatible' && <>
          {onPreview && <Button variant="secondary" onClick={() => {
            if (live()) onPreview(result.patchedPreview, frameTimeMs(result.frame - 1));
          }}>同拍对比补图</Button>}
          <Button onClick={() => {
            const projectInstanceId = editorProjectStore.getProjectInstanceId();
            if (!live() || pending.current || projectInstanceId === null) return;
            const token = generation.current;
            const isCurrent = () => generation.current === token && live();
            pending.current = true;
            setApplying(true);
            void applyVerifiedKneePatch(snapshot, projectInstanceId, shot.id, layer.id, result, () => {
              if (!isCurrent()) throw new Error('已离开此关节候选，未采用补图。');
            }).then(() => { if (details.current?.isConnected) wipe(); }, cause => {
              if (isCurrent()) setMessage(cause instanceof Error ? cause.message : '未采用补图。');
            }).finally(() => { pending.current = false; if (details.current?.isConnected) setApplying(false); });
          }}>只采用这处补图</Button>
        </>}
      </>}
      {message && <p role="alert">{message}</p>}
    </fieldset>
  </details>;
}
