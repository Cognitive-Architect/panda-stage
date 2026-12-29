import { SupplementControls } from './SupplementControls';
import { LocalPropControls } from './LocalPropControls';
import { LocalGapPatchControls } from './LocalGapPatchControls';
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Layer } from '../../../domain';
import { genesisVisualNames } from '../../../domain/services/GenesisVisualService';
import type { GenesisVisualArt, GenesisVisualCommitRequest, GenesisVisualEdit, PropExternalReview } from '../../../shared/genesis-visual-api';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';

export function GenesisVisualControls({ layer }: { layer?: Layer }) {
  const actions = useContext(GenesisScriptContext);
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot, editorProjectStore.getSnapshot);
  const shotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId, shotStore.getCurrentShotId);
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<GenesisVisualArt['style']>(layer ? 'rectangle' : 'solid');
  const [color, setColor] = useState('#609ca5');
  const [size, setSize] = useState('128');
  const [placeholder, setPlaceholder] = useState(false);
  const [assetId, setAssetId] = useState('');
  const [issue, setIssue] = useState('');
  const [externalReview, setExternalReview] = useState<PropExternalReview>();
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<{ request: GenesisVisualCommitRequest; note?: string }>();
  const generation = useRef(0);
  useEffect(() => () => { generation.current += 1; }, []);
  const currentConfirmation = confirmation && confirmation.request.project === snapshot?.project && confirmation?.request.baseRevision === snapshot?.revision
    && confirmation.request.openInstanceId === editorProjectStore.getProjectInstanceId() ? confirmation : undefined;
  if (!actions?.planVisual || !actions.commitVisual || !snapshot || !shotId || (layer && layer.source.kind !== 'asset')) return null;
  const activeActions = actions;
  const captured = snapshot;
  const currentShotId = shotId;
  const shot = snapshot.project.shots.find(row => row.id === shotId);
  const oldAssetId = layer?.source.kind === 'asset' ? layer.source.assetId : undefined;
  const art = { style, color, size: Number(size) };
  const available = snapshot.project.assets.filter(asset => asset.kind === 'image' && asset.id !== oldAssetId);
  const configurable = ['solid', 'rectangle', 'circle', 'glow'].includes(style);
  const resetPlan = () => { generation.current += 1; setConfirmation(undefined); setExternalReview(undefined); setIssue(''); setBusy(false); };
  async function preview(edit: GenesisVisualEdit) {
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    if (openInstanceId === null) return;
    const scope = { project: captured.project, projectRoot: captured.projectRoot, baseRevision: captured.revision, openInstanceId };
    const serial = ++generation.current;
    setBusy(true); setIssue(''); setConfirmation(undefined); setExternalReview(undefined);
    try {
      const plan = await activeActions.planVisual!({ ...scope, edit });
      if (serial !== generation.current) return;
      if (editorProjectStore.getSnapshot() !== captured || shotStore.getCurrentShotId() !== currentShotId ||
        editorProjectStore.getProjectInstanceId() !== openInstanceId) {
        setIssue('编辑目标已变化，请重新预演。');
        return;
      }
      if (!plan.ok) { setIssue(plan.message); return; }
      if (plan.externalReview) { setExternalReview(plan.externalReview); return; }
      if (edit.kind !== 'finish' && !activeActions.preview(plan.project, currentShotId)) {
        setIssue('请先关闭正在打开的预演。');
        return;
      }
      setConfirmation({ request: { ...scope, token: plan.token }, note: plan.note });
    } catch (error) {
      if (serial === generation.current) setIssue(error instanceof Error ? error.message : '无法预演。');
    } finally {
      if (serial === generation.current) setBusy(false);
    }
  }
  async function apply(request: GenesisVisualCommitRequest) {
    const serial = ++generation.current;
    setBusy(true); setIssue('');
    try {
      const reply = await activeActions.commitVisual!(request);
      if (serial !== generation.current) return;
      if (!reply.ok) { setIssue(reply.message); return; }
      if (shotStore.getCurrentShotId() === reply.shotId) selectionStore.selectExplicit(reply.visualLayerId);
      setConfirmation(undefined); setOpen(false);
    } catch (error) {
      if (serial === generation.current) setIssue(error instanceof Error ? error.message : '无法保存视觉图层。');
    } finally {
      if (serial === generation.current) setBusy(false);
    }
  }
  return <section aria-label={layer ? '视觉来源' : '生成视觉素材'}>
    {shot && layer?.locked && layer.id===shot.backgroundLayerId &&
      <SupplementControls project={snapshot.project} shot={shot} layer={layer} disabled={busy}/>}
    <Button variant="secondary" aria-expanded={open} disabled={layer?.locked} onClick={() => { resetPlan(); setOpen(!open); }}>
      {layer ? layer.visualPlaceholder ? '完善占位图层' : '更换视觉来源' : '生成视觉素材'}
    </Button>
    {open && <div>
      {layer && <>
        <label>项目图片 <select value={assetId} disabled={busy} onChange={event => { resetPlan(); setAssetId(event.target.value); }}>
          <option value="">选择已有图片</option>
          {available.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
        </select></label>
        <Button disabled={busy || !assetId} onClick={() => void preview({ kind: 'replace', shotId, layerId: layer.id, assetId })}>预演换源</Button>
        {layer.visualPlaceholder && <Button variant="secondary" disabled={busy} onClick={() =>
          void preview({ kind: 'finish', shotId, layerId: layer.id })}>保留外观并转正</Button>}
      </>}
      <label>{layer ? '生成新外观' : '种类'} <select value={style} disabled={busy} onChange={event => {
        resetPlan(); setStyle(event.target.value as GenesisVisualArt['style']);
      }}>
        {Object.entries(genesisVisualNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select></label>
      {configurable && <label>颜色 <input type="color" value={color} disabled={busy}
        onChange={event => { resetPlan(); setColor(event.target.value); }} /></label>}
      {configurable && style !== 'solid' && <label>尺寸 <input type="number" min={16} max={512} value={size} disabled={busy}
        onChange={event => { resetPlan(); setSize(event.target.value); }} /></label>}
      {!layer && <label><input type="checkbox" checked={placeholder} disabled={busy}
        onChange={event => { resetPlan(); setPlaceholder(event.target.checked); }} />用作占位</label>}
      <Button disabled={busy || (configurable && style !== 'solid' && (!Number.isInteger(art.size) || art.size < 16 || art.size > 512))}
        onClick={() => void preview(layer ? { kind: 'restyle', shotId, layerId: layer.id, art }
          : { kind: 'create', shotId, art: configurable ? art : { style }, placeholder })}>预演生成</Button>
    </div>}
    {shot && !layer?.locked && <SupplementControls project={snapshot.project} shot={shot} layer={layer} disabled={busy}/>}
    {layer && <LocalPropControls project={snapshot.project} projectRoot={snapshot.projectRoot} layer={layer} shotId={shotId}
      busy={busy} preview={edit => void preview(edit)} review={externalReview} invalidate={resetPlan} />}
    {layer && <LocalGapPatchControls key={layer.id + ':' + snapshot.project.assets.find(asset => asset.id === oldAssetId)?.sha256}
      project={snapshot.project} layer={layer} shotId={shotId}
      busy={busy} preview={edit => void preview(edit)} invalidate={resetPlan} />}
    {currentConfirmation && <>
      {currentConfirmation.note && <p>{currentConfirmation.note}</p>}
      <Button disabled={busy} onClick={() => void apply(currentConfirmation.request)}>确认</Button>
      <Button disabled={busy} variant="secondary" onClick={resetPlan}>取消</Button>
    </>}
    {issue && <p role="alert">{issue}</p>}
  </section>;
}
