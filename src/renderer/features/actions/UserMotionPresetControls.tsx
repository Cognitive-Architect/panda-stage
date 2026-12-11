import { useState, useSyncExternalStore } from 'react';
import {
  applyReusableActionBatch,
  deleteUserMotionPreset,
  layerCompositeKeyTimes,
  LayerMotionService,
  motionPresetRecipeReferences,
  MOTION_PROPERTY_LABELS,
  renameUserMotionPreset,
  resolveTimelineFrameTime,
  userMotionPresetRange,
  type Layer,
  type Project,
  type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { formatTimecode } from '../timeline/timeGeometry';
import { timelineUiStore } from '../timeline/timelineUiStore';

const motion = new LayerMotionService();

export function UserMotionPresetControls({ snapshot, shot, layer, onPreview, embedded = false, catalogSelectionId }: {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer | null;
  onPreview?: (project: Project, startMs: number) => void;
  embedded?: boolean;
  /** Owner keys the detail by resource identity. */
  catalogSelectionId?: string;
}): React.JSX.Element {
  const instance = editorProjectStore.getProjectInstanceId();
  const library = snapshot.project.userMotionPresets ?? [];
  const [selectedId, setSelectedId] = useState(catalogSelectionId ?? '');
  const preset = library.find((item) => item.id === selectedId);
  const [name, setName] = useState(preset?.name ?? '');
  const [from, setFrom] = useState<number>();
  const [to, setTo] = useState<number>();
  const [time, setTime] = useState(() =>
    resolveTimelineFrameTime(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs));
  const [deleteIntent, setDeleteIntent] = useState<{ id: string; revision: number }>();
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const selectedLayers = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerIds);
  const targets = layer ? (selectedLayers.includes(layer.id) ? selectedLayers : [layer.id]) : [];
  const hasTarget = targets.some((id) => shot.layers.some((candidate) => candidate.id === id &&
    id !== shot.backgroundLayerId && !candidate.locked));
  const selectedRoot = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedRootKeyTimes);
  const selectedItems = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedTimeItems);
  const times = layer ? layerCompositeKeyTimes(layer) : [];
  const selectedTimes = layer ? [...new Set([
    ...selectedRoot,
    ...selectedItems.flatMap((item) => item.kind === 'property-key' && item.layerId === layer.id &&
      item.target.kind === 'layer' ? [item.timeMs] : []),
  ])].filter((at) => times.includes(at)).sort((a, b) => a - b) : [];
  const selectedRange = selectedTimes.length >= 2 ? selectedTimes : times;
  const startMs = times.includes(from ?? -1) ? from! : (selectedRange[0] ?? 0);
  const endMs = times.includes(to ?? -1) ? to! : (selectedRange.at(-1) ?? 0);
  const playhead = resolveTimelineFrameTime(time, shot.durationMs);
  const references = deleteIntent && motionPresetRecipeReferences(snapshot.project, deleteIntent.id);

  const choose = (id: string): void => {
    setSelectedId(id);
    setName(library.find((item) => item.id === id)?.name ?? '');
    setTime(resolveTimelineFrameTime(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs));
    setDeleteIntent(undefined);
    setError('');
    setFeedback('');
  };

  const run = (operation: 'save' | 'update' | 'apply' | 'preview' | 'rename' | 'delete'): void => {
    const current = editorProjectStore.getSnapshot();
    if (!current || instance !== editorProjectStore.getProjectInstanceId() ||
      shotStore.getCurrentShotId() !== shot.id) return;
    try {
      if (operation === 'rename') {
        editorProjectStore.editProject((project) => renameUserMotionPreset(project, selectedId, name), '重命名运动预设');
      } else if (operation === 'delete') {
        if (!deleteIntent || deleteIntent.id !== selectedId || current.revision !== deleteIntent.revision) {
          setDeleteIntent(undefined);
          throw new Error('工程已变化，请重新确认删除。');
        }
        editorProjectStore.editProject((project) => deleteUserMotionPreset(project, selectedId, true), '删除运动预设');
        choose('');
      } else {
        if (!layer || selectionStore.getSelectedLayerId() !== layer.id) return;
        const target = { shotId: shot.id, layerId: layer.id };
        if (operation === 'apply' || operation === 'preview') {
          const result = applyReusableActionBatch(current.project, target, targets, (draft, layerId) =>
            motion.applyUserMotionPreset(draft, { ...target, layerId, timeMs: playhead }, selectedId, { allowOrdinaryRoot: true }));
          if (result.project === current.project) throw new Error(result.skipped.join('；') || '没有适用的动作对象。');
          setFeedback(result.skipped.length ? `已跳过：${result.skipped.join('；')}` : '');
          if (operation === 'preview') onPreview?.(result.project, playhead);
          else editorProjectStore.updateProject(result.project, '应用运动预设');
          setError('');
          return;
        }
        const next = motion.saveUserMotionPreset(current.project, { ...target, name, startMs, endMs,
          ...(operation === 'update' ? { replaceId: selectedId } : {}) });
        editorProjectStore.updateProject(next, '保存运动预设');
        if (operation === 'save') setSelectedId(next.userMotionPresets?.at(-1)?.id ?? '');
      }
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法处理运动预设。');
    }
  };

  let affected: string | undefined;
  let conflict: string | undefined;
  if (preset && layer) {
    try {
      const range = userMotionPresetRange(preset, playhead, shot.durationMs);
      affected = `${formatTimecode(playhead)}–${formatTimecode(range.endMs)} · ${preset.tracks.map(({ property }) => MOTION_PROPERTY_LABELS[property]).join('、')}`;
    } catch (cause) {
      conflict = cause instanceof Error ? cause.message : '无法预览这段运动。';
    }
  }

  const controls = <>
    {catalogSelectionId === undefined && library.length > 0 ? <label>运动预设<select value={selectedId}
      onChange={(event) => choose(event.target.value)}>
      <option value="">选择预设</option>
      {library.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label> : null}
    {preset || times.length >= 2 ? <label>预设名称<input value={name} maxLength={200}
      onChange={(event) => setName(event.target.value)} /></label> : null}
    {preset ? <>
      <Button variant="secondary" disabled={!name.trim() || name.trim() === preset.name} onClick={() => run('rename')}>重命名</Button>
      <Button variant="secondary" onClick={() => setDeleteIntent({ id: selectedId, revision: snapshot.revision })}>删除预设</Button>
    </> : null}
    {deleteIntent && references ? <section className="action-resource-delete" aria-label="确认删除运动预设">
      {references.length ? <>
        <p>以下配方会解除引用。没有剩余步骤的配方将一并删除。</p>
        <ul>{references.map(({ id, name: label, count, emptyAfter }) =>
          <li key={id}>{label} · {emptyAfter ? '删除空配方' : `移除 ${count} 步`}</li>)}</ul>
      </> : <p>删除这个预设不会删除已生成的动画。</p>}
      <Button variant="danger" onClick={() => run('delete')}>{references.length ? '解除引用并删除' : '确认删除'}</Button>
      <Button variant="secondary" onClick={() => setDeleteIntent(undefined)}>取消</Button>
    </section> : null}
    {preset && layer ? <>
      <label>应用起点 (ms)<input type="number" min={0} max={shot.durationMs} value={time}
        onChange={(event) => setTime(Number(event.target.value))} /></label>
      {affected ? <output>{affected}</output> : null}
      {onPreview ? <Button variant="secondary" disabled={!hasTarget || Boolean(conflict)}
        onClick={() => run('preview')}>预览运动</Button> : null}
      <Button disabled={!hasTarget || Boolean(conflict)} onClick={() => run('apply')}>应用运动{targets.length > 1 ? ` · ${targets.length} 个对象` : ''}</Button>
    </> : null}
    {times.length >= 2 ? <details className="action-resource-detail" open={preset ? undefined : true}>
      <summary>从时间轴捕获</summary>
      <label>起点<select value={startMs} onChange={(event) => setFrom(Number(event.target.value))}>
        {times.map((value) => <option value={value} key={value}>{formatTimecode(value)}</option>)}
      </select></label>
      <label>终点<select value={endMs} onChange={(event) => setTo(Number(event.target.value))}>
        {times.map((value) => <option value={value} key={value}>{formatTimecode(value)}</option>)}
      </select></label>
      {selectedTimes.length >= 2 && (from !== undefined || to !== undefined)
        ? <Button variant="secondary" onClick={() => { setFrom(undefined); setTo(undefined); }}>采用所选关键帧范围</Button> : null}
      <Button variant="secondary" disabled={!name.trim() || startMs >= endMs} onClick={() => run('save')}>保存新预设</Button>
      {preset ? <Button variant="secondary" disabled={!name.trim() || startMs >= endMs} onClick={() => run('update')}>更新预设运动</Button> : null}
    </details> : !preset ? <p>选择带有运动关键帧的对象后可捕获预设。</p> : !layer ? <p>选择要应用预设的图层。</p> : null}
    {error || conflict ? <p role="alert">{error || conflict}</p>
      : feedback ? <p role="status">{feedback}</p> : null}
  </>;
  return embedded ? <section className="user-motion-preset" data-testid="user-motion-preset">{controls}</section>
    : <details className="user-motion-preset" data-testid="user-motion-preset">
      <summary>自定义运动预设</summary>{controls}
    </details>;
}
