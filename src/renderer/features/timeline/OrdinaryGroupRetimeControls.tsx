import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AnimationKey, Project, Shot } from '../../../domain';
import { stagePickEditingScope } from '../../../domain';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { planOrdinaryPositionGroupRetime } from '../../../domain/ordinary-layer-performance';
import { frameIndexForTimeMs, frameTimeMs } from '../../../domain/timeline/frame-grid';
import type { OrdinaryPositionGroupRetime } from '../../../domain/models/ordinaryLayerPerformance';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore, timelineTimeSelectionKey, type TimelineTimeSelectionRef } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { timelineUiStore } from './timelineUiStore';
import type { AnimationCurveDraft } from './AnimationCurveDraft';

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layerId: string;
  selected: readonly TimelineTimeSelectionRef[]; ownsDraft?: boolean; onDraft?: (draft: AnimationCurveDraft | null) => void };

type LocalRange = { layerId: string; property: 'transform.offsetX' | 'transform.offsetY'; enabled: boolean; startMs: string; endMs: string };
export function OrdinaryGroupRetimeControls({ snapshot, shot, layerId, selected, ownsDraft = true, onDraft }: Props) {
  const renderOwner = editorProjectStore.getProjectInstanceId();
  const [frames, setFrames] = useState('0');
  const [offset, setOffset] = useState('2');
  const [location, setLocation] = useState('');
  const [binding, setBinding] = useState('');
  const liveBinding = useRef('');
  useEffect(() => () => { liveBinding.current = ''; }, []);
  const selectedLayers = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerIds);
  const [localRows, setLocalRows] = useState<LocalRange[]>([]);
  const [protection, setProtection] = useState('');
  const [protectStart, setProtectStart] = useState('');
  const [protectEnd, setProtectEnd] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ input: OrdinaryPositionGroupRetime; revision: number; owner: number | null;
    result: ReturnType<typeof planOrdinaryPositionGroupRetime> }>();
  const groups = new Map<string, { layerId: string; property: 'transform.offsetX' | 'transform.offsetY'; expectedKeys: AnimationKey[] }>();
  for (const ref of selected) {
    if (ref.kind !== 'property-key' || ref.target.kind !== 'layer' || ref.target.layerId !== ref.layerId ||
        (ref.property !== 'transform.offsetX' && ref.property !== 'transform.offsetY')) continue;
    const track = shot.layers.find(row => row.id === ref.layerId)?.shotMotion?.tracks.find(row =>
      row.target.kind === 'layer' && row.target.layerId === ref.layerId && row.property === ref.property);
    const key = track?.keys.find(row => row.timeMs === ref.timeMs);
    if (!key) continue;
    const id = ref.layerId + ':' + ref.property;
    const group = groups.get(id) ?? { layerId: ref.layerId, property: ref.property, expectedKeys: [] };
    group.expectedKeys.push(key); groups.set(id, group);
  }
  const locations = (snapshot.project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences
    .filter(occ => occ.shotId === shot.id).map((occ, index) => ({ id: sequence.id + ':' + occ.id,
      sequenceId: sequence.id, occurrenceId: occ.id, label: sequence.name + ' · ' + (index + 1) })));
  const sourceRows = [...groups.values()].map(row => ({ ...row, expectedKeys: [...row.expectedKeys].sort((a, b) => a.timeMs - b.timeMs) }));
  const target = locations.find(row => row.id === location);
  const span = target && editorialClock(editorialView(snapshot.project, target.sequenceId)).spans.find(row => row.occurrence?.id === target.occurrenceId);
  // Seal the source authorization and the actual occurrence-private tracks, not
  // just their time coordinates. A replacement Take may have the same times.
  function seal(project: Project, id: string, ranges: readonly LocalRange[], timeRefs: readonly TimelineTimeSelectionRef[],
    layerIds: readonly string[]) {
    const chosen = locations.find(row => row.id === id);
    const sequence = project.editorialSequences?.find(row => row.id === chosen?.sequenceId);
    const materialized = sequence && editorialClock(editorialView(project, sequence.id)).spans
      .find(row => row.occurrence?.id === chosen?.occurrenceId);
    if (!materialized?.occurrence || materialized.shot.id !== shot.id) return '';
    const takeId = materialized.occurrence.takeId ?? project.shotTakes?.find(set => set.shotId === shot.id)?.activeId ?? null;
    const tracks = ranges.map(range => materialized.shot.layers.find(row => row.id === range.layerId)?.shotMotion?.tracks
      .find(row => row.target.kind === 'layer' && row.target.layerId === range.layerId && row.property === range.property)?.keys);
    const source = project.shots.find(row => row.id === shot.id);
    const sourceKeys = timeRefs.map(ref => ref.kind === 'property-key' ?
      source?.layers.find(row => row.id === ref.layerId)?.shotMotion?.tracks.find(row => row.target.kind === 'layer' &&
        row.target.layerId === ref.layerId && row.property === ref.property)?.keys.find(key => key.timeMs === ref.timeMs) : null);
    return JSON.stringify([renderOwner, shot.id, stagePickEditingScope(project, shot.id).key, id,
      takeId, materialized.occurrence.sourceInMs, materialized.occurrence.sourceOutMs,
      materialized.occurrence.rate, materialized.occurrence.reverse, timeRefs, sourceKeys, layerIds, tracks]);
  }
  const currentBinding = target ? seal(snapshot.project, location, localRows, selected, selectedLayers) : '';
  const validBinding = !!binding && binding === currentBinding;
  useEffect(() => {
    if (location && !validBinding) {
      liveBinding.current = '';
      setBinding(''); setLocation(''); setLocalRows([]); setProtection('');
    }
  }, [location, validBinding]);
  const keysFor = (range: LocalRange) => span?.shot.layers.find(row => row.id === range.layerId)?.shotMotion?.tracks
    .find(row => row.target.kind === 'layer' && row.target.layerId === range.layerId && row.property === range.property)?.keys ?? [];
  const rows = target ? localRows.filter(row => row.enabled).map(row => ({
    layerId: row.layerId, property: row.property,
    expectedKeys: row.startMs !== '' && row.endMs !== '' ? keysFor(row).filter(key => key.timeMs >= Number(row.startMs) && key.timeMs <= Number(row.endMs)) : [],
  })) : sourceRows;
  const objects = [...new Set(rows.map(row => row.layerId))];
  const eligible = (!target || validBinding) && rows.length > 0 && rows.every(row => row.expectedKeys.length >= 2) &&
    (target ? localRows.filter(row => row.enabled).every(row => keysFor(row).some(key => key.timeMs === Number(row.startMs)) &&
      keysFor(row).some(key => key.timeMs === Number(row.endMs))) :
      rows.reduce((n, row) => n + row.expectedKeys.length, 0) === selected.length);
  const selectionKey = JSON.stringify(selected);
  const localKey = JSON.stringify(localRows);
  useEffect(() => {
    if (preview) { setPreview(undefined); onDraft?.(null); }
  }, [snapshot.revision, renderOwner, layerId, shot.id, location, selectionKey, localKey, frames, offset, protection, protectStart, protectEnd]);
  useEffect(() => {
    if (!ownsDraft && preview) setPreview(undefined);
  }, [ownsDraft, preview]);
  function selectOccurrence(id: string) {
    setLocation(id);
    const chosen = locations.find(row => row.id === id);
    const materialized = chosen && editorialClock(editorialView(snapshot.project, chosen.sequenceId)).spans
      .find(row => row.occurrence?.id === chosen.occurrenceId)?.shot;
    const nextRows = sourceRows.map(row => {
      const keys = materialized?.layers.find(item => item.id === row.layerId)?.shotMotion?.tracks
        .find(track => track.target.kind === 'layer' && track.property === row.property && track.target.layerId === row.layerId)?.keys;
      const first = row.expectedKeys[0]!.timeMs, last = row.expectedKeys.at(-1)!.timeMs;
      const same = JSON.stringify(keys?.filter(key => key.timeMs >= first && key.timeMs <= last)) === JSON.stringify(row.expectedKeys);
      return { layerId: row.layerId, property: row.property, enabled: true,
        startMs: same ? String(first) : '', endMs: same ? String(last) : '' };
    });
    setLocalRows(nextRows);
    const nextBinding = seal(snapshot.project, id, nextRows, selected, selectedLayers);
    liveBinding.current = nextBinding;
    setBinding(nextBinding);
    setProtection('');
  }
  function setRange(index: number, changes: Partial<LocalRange>) {
    setLocalRows(existing => existing.map((row, i) => i === index ? { ...row, ...changes } : row));
  }
  function makeInput(): OrdinaryPositionGroupRetime {
    if (!eligible || (locations.length && !target)) throw Error('请明确选择完整键段及目标出场。');
    const duration = Number(frames), stagger = Number(offset);
    if (!frames.trim() || !offset.trim() || !Number.isSafeInteger(duration) || duration < 0 || duration > 1000 ||
        !Number.isSafeInteger(stagger) || Math.abs(stagger) > 1000) throw Error('请输入有效帧数（0–1000）。');
    const start = Number(protectStart), end = Number(protectEnd);
    if (protection !== 'none' && (protection !== 'range' || !protectStart.trim() || !protectEnd.trim() ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > shot.durationMs))
      throw Error('请明确本次保护区间或选择无额外保护。');
    const entries = rows.map(row => ({ ...row,
      offsetFrames: objects.length > 1 ? objects.indexOf(row.layerId) * stagger : stagger,
      ...(duration > 0 ? { frames: duration } : {}),
    }));
    const bounds = entries.flatMap(entry => {
      const start = frameIndexForTimeMs(entry.expectedKeys[0]!.timeMs);
      const end = frameIndexForTimeMs(entry.expectedKeys.at(-1)!.timeMs);
      return [start, end, start + entry.offsetFrames, start + entry.offsetFrames + (entry.frames ?? end - start)];
    });
    return { ...(target && { sequenceId: target.sequenceId, occurrenceId: target.occurrenceId }),
      startMs: frameTimeMs(Math.min(...bounds)), endMs: Math.min(shot.durationMs, frameTimeMs(Math.max(...bounds) + 1)), entries,
      protectedRanges: protection === 'range' ? [{ startMs: start, endMs: end }] : [] };
  }
  function plan() {
    try {
      const state = editorProjectStore.getSnapshot(), owner = editorProjectStore.getProjectInstanceId();
      if (!state || state.revision !== snapshot.revision || state.project.id !== snapshot.project.id ||
        owner !== renderOwner || (target && seal(state.project, location, localRows, selectionStore.getSelectedTimeItems(),
          selectionStore.getSelectedLayerIds()) !== binding) || shotStore.getCurrentShotId() !== shot.id || selectionStore.getSelectedLayerId() !== layerId)
        throw Error('选择已变化，请重新预览。');
      const input = makeInput();
      const result = planOrdinaryPositionGroupRetime(state.project, shot.id, input);
      setPreview({ input, owner, revision: state.revision, result });
      onDraft?.({ project: result.previewProject, projectInstanceId: owner, revision: state.revision,
        shotId: shot.id, layerId, timeMs: result.entries[0]!.keys[1]!.timeMs });
      setError('');
    } catch (cause) { setPreview(undefined); onDraft?.(null); setError(cause instanceof Error ? cause.message : '无法预览。'); }
  }
  function adopt() {
    try {
      const state = editorProjectStore.getSnapshot();
      if (!preview || !ownsDraft || !state || preview.owner !== editorProjectStore.getProjectInstanceId() ||
        preview.revision !== state.revision || shotStore.getCurrentShotId() !== shot.id ||
        selectionStore.getSelectedLayerId() !== layerId ||
        (target && seal(state.project, location, localRows, selectionStore.getSelectedTimeItems(),
          selectionStore.getSelectedLayerIds()) !== binding) ||
        JSON.stringify(preview.input) !== JSON.stringify(makeInput())) throw Error('预览已失效，请重新预览。');
      if (preview.result.project !== state.project) {
        const originalSelection = selectionStore.getSelectedTimeItems();
        const originalLayerIds = selectionStore.getSelectedLayerIds();
        const originalPrimary = selectionStore.getSelectedLayerId();
        const originalLayerAnchor = selectionStore.getSelectionAnchorLayerId();
        const originalScopeBound = selectionStore.isLayerSelectionScopeBound();
        const originalTimeAnchor = selectionStore.getTimeSelectionAnchorId();
        const originalTime = timelineUiStore.getSnapshot().currentTimeMs;
        const owner = preview.owner;
        const originalLocal = localRows;
        const nextLocal = localRows.map(row => {
          const changed = preview.result.entries.find(entry => entry.layerId === row.layerId && entry.property === row.property);
          return changed ? { ...row, startMs: String(changed.keys[0]!.timeMs), endMs: String(changed.keys.at(-1)!.timeMs) } : row;
        });
        // Occurrence-private keys do not rename keys in the source selection.
        const nextSelection: readonly TimelineTimeSelectionRef[] = preview.input.occurrenceId ? originalSelection :
          preview.result.entries.flatMap(row => row.keys.map(key => ({ kind: 'property-key' as const, layerId: row.layerId,
            target: { kind: 'layer' as const, layerId: row.layerId }, property: row.property, timeMs: key.timeMs })));
        let nextTimeAnchor = originalTimeAnchor;
        if (!preview.input.occurrenceId && originalTimeAnchor) {
          const anchor = originalSelection.find(item => timelineTimeSelectionKey(item) === originalTimeAnchor);
          if (anchor?.kind === 'property-key') {
            const inputEntry = preview.input.entries.find(entry => entry.layerId === anchor.layerId && entry.property === anchor.property);
            const resultEntry = preview.result.entries.find(entry => entry.layerId === anchor.layerId && entry.property === anchor.property);
            const index = inputEntry?.expectedKeys.findIndex(key => key.timeMs === anchor.timeMs) ?? -1;
            const moved = resultEntry?.keys[index];
            if (moved) nextTimeAnchor = timelineTimeSelectionKey({ ...anchor, timeMs: moved.timeMs });
          }
        }
        const previousBinding = binding;
        const nextBinding = target ? seal(preview.result.project, location, nextLocal, nextSelection, originalLayerIds) : '';
        const restore = (keys: readonly TimelineTimeSelectionRef[], timeAnchor: string | null) => {
          if (editorProjectStore.getProjectInstanceId() !== owner || shotStore.getCurrentShotId() !== shot.id) return;
          if (originalPrimary) selectionStore.restoreLayerSelection(originalLayerIds, originalPrimary, originalLayerAnchor, originalScopeBound);
          selectionStore.selectTimeItems(keys, { anchorId: timeAnchor });
          timelineUiStore.seek(originalTime, shot.durationMs);
        };
        const restoreBound = (expected: string, next: string, ranges: LocalRange[], keys: readonly TimelineTimeSelectionRef[], anchor: string | null) => {
          if (!target) { restore(keys, anchor); return; }
          const project = editorProjectStore.getSnapshot()?.project;
          if (!project || liveBinding.current !== expected || editorProjectStore.getProjectInstanceId() !== owner ||
            shotStore.getCurrentShotId() !== shot.id ||
            seal(project, location, ranges, keys, originalLayerIds) !== next) return;
          restore(keys, anchor);
          liveBinding.current = next; setBinding(next); setLocalRows(ranges);
        };
        editorProjectStore.updateProject(preview.result.project, '错帧与组选段变速', {}, {
          afterUndo: () => restoreBound(nextBinding, previousBinding, originalLocal, originalSelection, originalTimeAnchor),
          afterRedo: () => restoreBound(previousBinding, nextBinding, nextLocal, nextSelection, nextTimeAnchor),
        });
        restore(nextSelection, nextTimeAnchor);
        if (target) { liveBinding.current = nextBinding; setBinding(nextBinding); setLocalRows(nextLocal); }
      }
      setPreview(undefined); onDraft?.(null); setError('');
      setProtection('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法采用。'); }
  }
  if (!eligible && !location && !sourceRows.some(row => row.expectedKeys.length >= 2)) return null;
  return <div className="animation-curve-fields">
    {locations.length > 0 && <label>指定出场<select value={location} onChange={event => selectOccurrence(event.target.value)}>
      <option value="">选择出场</option>{locations.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
    </select></label>}
    {target && localRows.map((row, index) => {
      const keys = keysFor(row);
      return <div key={row.layerId + ':' + row.property}>
        <label><input type="checkbox" checked={row.enabled} onChange={event => setRange(index, { enabled: event.target.checked })} />
          {span?.shot.layers.find(layer => layer.id === row.layerId)?.name} · {row.property === 'transform.offsetX' ? 'X' : 'Y'}</label>
        {row.enabled && <><label>出场起键<select aria-label="出场起键" value={keys.some(key => String(key.timeMs) === row.startMs) ? row.startMs : ''}
          onChange={event => setRange(index, { startMs: event.target.value })}><option value="">重新选择</option>
          {keys.map(key => <option key={key.timeMs} value={key.timeMs}>F{frameIndexForTimeMs(key.timeMs)}</option>)}</select></label>
          <label>出场尾键<select aria-label="出场尾键" value={keys.some(key => String(key.timeMs) === row.endMs) ? row.endMs : ''}
          onChange={event => setRange(index, { endMs: event.target.value })}><option value="">重新选择</option>
          {keys.map(key => <option key={key.timeMs} value={key.timeMs}>F{frameIndexForTimeMs(key.timeMs)}</option>)}</select></label></>}
      </div>;
    })}
    <label>额外保护<select data-testid="group-retime-protection" value={protection} onChange={event => setProtection(event.target.value)}>
      <option value="">确认保护范围</option><option value="none">无额外保护区间</option><option value="range">指定保护区间</option>
    </select></label>
    {protection === 'range' && <><label>保护起点（源毫秒）<input type="number" value={protectStart} onChange={event => setProtectStart(event.target.value)} /></label>
      <label>保护终点（源毫秒，不含）<input type="number" value={protectEnd} onChange={event => setProtectEnd(event.target.value)} /></label></>}
    <label>新时长（0 保持）<input type="number" min={0} max={1000} step={1} value={frames} onChange={event => setFrames(event.target.value)} /></label>
    <label>{objects.length > 1 ? '对象错开（帧）' : '移动（帧）'}<input type="number" min={-1000} max={1000} step={1}
      value={offset} onChange={event => setOffset(event.target.value)} /></label>
    <Button data-testid="group-retime-preview" disabled={!eligible || !protection} onClick={plan}>预览 {objects.length} 个对象</Button>
    <Button data-testid="group-retime-adopt" onClick={adopt} disabled={!preview || !ownsDraft}>采用</Button>
    {preview && ownsDraft && <span>授权 {preview.input.startMs}–{preview.input.endMs}ms（不含终点）；{preview.input.protectedRanges?.length ?
      preview.input.protectedRanges.map(range => '保护 ' + range.startMs + '–' + range.endMs).join('、') : '无额外保护区间'}</span>}
    {preview && ownsDraft && <Button onClick={() => { setPreview(undefined); onDraft?.(null); }}>取消</Button>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
