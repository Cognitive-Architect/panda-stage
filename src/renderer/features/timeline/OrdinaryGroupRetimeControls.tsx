import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AnimationKey, Project, Shot } from '../../../domain';
import { stagePickEditingScope } from '../../../domain';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import {
  cueLayerAffectedTimeRange,
  inspectOrdinarySoundGroup,
  OrdinarySoundGroupConflictError,
  ordinarySoundAnchorMapping,
  planOrdinaryPositionGroupRetime,
  type OrdinarySoundGroupConflict,
} from '../../../domain/ordinary-layer-performance';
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
  const [error, setError] = useState<{ formKey: string; message: string; conflict?: OrdinarySoundGroupConflict } | null>(null);
  const [markerIds, setMarkerIds] = useState<string[]>([]);
  const [fixedIds, setFixedIds] = useState<string[]>([]);
  const [authorizedLayerIds, setAuthorizedLayerIds] = useState<string[]>([]);
  const [soundAnchor, setSoundAnchor] = useState('');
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
  const soundShot = span?.shot ?? shot;
  const selectedSounds = selected.flatMap(ref => ref.kind === 'clip' && ref.clipKind === 'sfx'
    ? soundShot.audioClips.filter(clip => clip.id === ref.clipId && clip.role === 'sfx') : []);
  const cueMarkers = (soundShot.timelineMarkers ?? []).filter(marker => !marker.footContact &&
    soundShot.effectCues?.some(cue => cue.driver.kind === 'marker' && cue.driver.id === marker.id && cue.audioClipIds.length));
  const groupMarkers = cueMarkers.filter(marker => markerIds.includes(marker.id));
  const withSound = selectedSounds.length > 0 || markerIds.length > 0;
  const anchorOptions = rows.flatMap(row => row.expectedKeys.map(key => ({
    id: row.layerId + ':' + row.property + ':' + key.timeMs, layerId: row.layerId,
    property: row.property, timeMs: key.timeMs,
  })));
  const markerClips = groupMarkers.flatMap(marker => soundShot.effectCues?.filter(cue =>
    cue.driver.kind === 'marker' && cue.driver.id === marker.id).flatMap(cue =>
      cue.audioClipIds.map(id => ({ id, locked: !!cue.lockedAudioClipIds?.includes(id) }))) ?? []);
  const soundMembers = [...new Map([...selectedSounds, ...soundShot.audioClips.filter(clip =>
    clip.role === 'sfx' && markerClips.some(row => row.id === clip.id))].map(clip => [clip.id, clip])).values()];
  const fixed = (id: string) => fixedIds.includes(id) || markerClips.some(row => row.id === id && row.locked);
  const soundInspection = withSound ? inspectOrdinarySoundGroup(
    soundShot,
    groupMarkers,
    soundMembers.map(clip => ({ id: clip.id, mode: fixed(clip.id) ? 'fixed' : 'follow' })),
    authorizedLayerIds,
    objects,
  ) : undefined;
  const cueLayerOptions = soundInspection?.layers ?? [];
  const liveConflicts = soundInspection?.conflicts ?? [];
  const activeAuthorizedLayerIds = cueLayerOptions.filter(row => row.authorized).map(row => row.id);

  const eligible = (!target || validBinding) && rows.length > 0 && rows.every(row => row.expectedKeys.length >= 2) &&
    selected.every(ref => ref.kind === 'property-key' || ref.kind === 'clip' && ref.clipKind === 'sfx' &&
      selectedSounds.some(clip => clip.id === ref.clipId)) &&
    (target ? localRows.filter(row => row.enabled).every(row => keysFor(row).some(key => key.timeMs === Number(row.startMs)) &&
      keysFor(row).some(key => key.timeMs === Number(row.endMs))) :
      rows.reduce((n, row) => n + row.expectedKeys.length, 0) === selected.filter(ref => ref.kind === 'property-key').length);
  const selectionKey = JSON.stringify(selected);
  const localKey = JSON.stringify(localRows);
  const soundKey = JSON.stringify([markerIds, fixedIds, authorizedLayerIds, soundAnchor]);
  const formKey = JSON.stringify([snapshot.revision, renderOwner, layerId, shot.id, location, selectionKey, localKey, frames, offset, protection, protectStart, protectEnd, soundKey]);
  const visibleError = error && error.formKey === formKey && (!error.conflict || !liveConflicts.some(item =>
    item.code === error.conflict!.code && item.subjectId === error.conflict!.subjectId))
    ? error.message : '';
  useEffect(() => {
    if (preview) { setPreview(undefined); onDraft?.(null); }
    setError(null);
  }, [formKey]);
  useEffect(() => {
    if (!ownsDraft && preview) setPreview(undefined);
  }, [ownsDraft, preview]);
  function selectOccurrence(id: string) {
    setLocation(id);
    setMarkerIds([]); setFixedIds([]); setAuthorizedLayerIds([]); setSoundAnchor('');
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
      offsetFrames: objects.length > 1 && !withSound ? objects.indexOf(row.layerId) * stagger : stagger,
      ...(duration > 0 ? { frames: duration } : {}),
    }));
    const bounds = entries.flatMap(entry => {
      const start = frameIndexForTimeMs(entry.expectedKeys[0]!.timeMs);
      const end = frameIndexForTimeMs(entry.expectedKeys.at(-1)!.timeMs);
      return [start, end, start + entry.offsetFrames, start + entry.offsetFrames + (entry.frames ?? end - start)];
    });
    const anchor = anchorOptions.find(row => row.id === soundAnchor);
    if (withSound && (!anchor || groupMarkers.length !== markerIds.length))
      throw Error('带声组须明确指定节拍键和有效标记。');
    const soundGroup: OrdinaryPositionGroupRetime['soundGroup'] = withSound && anchor ? {
      ...(duration > 0 && { eventMapping: 'selected-key' as const }),
      anchor: { layerId: anchor.layerId, property: anchor.property, timeMs: anchor.timeMs },
      clips: soundMembers.map(expected => ({ expected, mode: fixed(expected.id) ? 'fixed' : 'follow' })),
      markers: groupMarkers,
      ...(activeAuthorizedLayerIds.length && { authorizedLayerIds: activeAuthorizedLayerIds }),
    } : undefined;
    const delta = soundGroup ? ordinarySoundAnchorMapping(entries, soundGroup).deltaMs : 0;
    const authorizedLayerRanges = withSound ? activeAuthorizedLayerIds.flatMap(id => {
      const range = cueLayerAffectedTimeRange(soundShot, groupMarkers, id, delta);
      return range ? [range] : [];
    }) : [];
    const affectedStarts = withSound ? [
      ...soundMembers.filter(clip => !fixed(clip.id)).flatMap(clip => [clip.startMs, clip.startMs + delta]),
      ...groupMarkers.flatMap(marker => [marker.timeMs, marker.timeMs + delta]),
      ...authorizedLayerRanges.map(range => range.startMs),
    ] : [];
    const affectedEnds = withSound ? [
      ...soundMembers.filter(clip => !fixed(clip.id)).flatMap(clip => [clip.endMs, clip.endMs + delta]),
      ...groupMarkers.flatMap(marker => [marker.timeMs + 1, marker.timeMs + delta + 1]),
      ...authorizedLayerRanges.map(range => range.endMs),
    ] : [];
    const minBound = span?.occurrence?.sourceInMs ?? 0;
    const maxBound = span?.occurrence?.sourceOutMs ?? shot.durationMs;
    return { ...(target && { sequenceId: target.sequenceId, occurrenceId: target.occurrenceId }),
      startMs: Math.max(minBound, Math.min(frameTimeMs(Math.min(...bounds)), ...affectedStarts)),
      endMs: Math.min(maxBound, Math.max(frameTimeMs(Math.max(...bounds) + 1), ...affectedEnds)), entries,
      ...(soundGroup && { soundGroup }),
      protectedRanges: protection === 'range' ? [{ startMs: start, endMs: end }] : [] };
  }
  function plan() {
    try {
      const state = editorProjectStore.getSnapshot(), owner = editorProjectStore.getProjectInstanceId();
      if (!state || state.revision !== snapshot.revision || state.project.id !== snapshot.project.id ||
        owner !== renderOwner || JSON.stringify(selectionStore.getSelectedTimeItems()) !== selectionKey || (target && seal(state.project, location, localRows, selectionStore.getSelectedTimeItems(),
          selectionStore.getSelectedLayerIds()) !== binding) || shotStore.getCurrentShotId() !== shot.id || selectionStore.getSelectedLayerId() !== layerId)
        throw Error('选择已变化，请重新预览。');
      const input = makeInput();
      const result = planOrdinaryPositionGroupRetime(state.project, shot.id, input);
      setPreview({ input, owner, revision: state.revision, result });
      onDraft?.({ project: result.previewProject, projectInstanceId: owner, revision: state.revision,
        shotId: shot.id, layerId, timeMs: result.entries[0]!.keys[1]!.timeMs });
      setError(null);
    } catch (cause) {
      setPreview(undefined);
      onDraft?.(null);
      if (cause instanceof OrdinarySoundGroupConflictError) {
        const alreadyLive = liveConflicts.some(item =>
          item.code === cause.conflict.code && item.subjectId === cause.conflict.subjectId);
        if (!alreadyLive) setError({ formKey, message: cause.message, conflict: cause.conflict });
      } else {
        setError({ formKey, message: cause instanceof Error ? cause.message : '无法预览。' });
      }
    }
  }
  function adopt() {
    try {
      const state = editorProjectStore.getSnapshot();
      if (!preview || !ownsDraft || !state || preview.owner !== editorProjectStore.getProjectInstanceId() ||
        preview.revision !== state.revision || JSON.stringify(selectionStore.getSelectedTimeItems()) !== selectionKey || shotStore.getCurrentShotId() !== shot.id ||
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
          [...originalSelection.filter(row => row.kind === 'clip'), ...preview.result.entries.flatMap(row => row.keys.map(key => ({ kind: 'property-key' as const, layerId: row.layerId,
            target: { kind: 'layer' as const, layerId: row.layerId }, property: row.property, timeMs: key.timeMs })))];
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
        editorProjectStore.updateProject(preview.result.project, preview.input.soundGroup ? '动作与指定拟音共同平移' : '错帧与组选段变速', {}, {
          afterUndo: () => restoreBound(nextBinding, previousBinding, originalLocal, originalSelection, originalTimeAnchor),
          afterRedo: () => restoreBound(previousBinding, nextBinding, nextLocal, nextSelection, nextTimeAnchor),
        });
        restore(nextSelection, nextTimeAnchor);
        if (target) { liveBinding.current = nextBinding; setBinding(nextBinding); setLocalRows(nextLocal); }
      }
      setPreview(undefined); onDraft?.(null); setError(null);
      setProtection('');
    } catch (cause) { setError({ formKey, message: cause instanceof Error ? cause.message : '无法采用。' }); }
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
    {cueMarkers.length > 0 && <details open={withSound || undefined}><summary>响点关联</summary>
      {cueMarkers.map(marker => <label key={marker.id}><input type="checkbox" checked={markerIds.includes(marker.id)}
        onChange={event => {
          const nextIds = event.target.checked ? [...markerIds, marker.id] : markerIds.filter(id => id !== marker.id);
          setMarkerIds(nextIds);
          if (!event.target.checked) {
            const retained = new Set(soundShot.effectCues?.filter(cue =>
              cue.driver.kind === 'marker' && nextIds.includes(cue.driver.id)).flatMap(cue => cue.layerIds) ?? []);
            setAuthorizedLayerIds(ids => ids.filter(id => retained.has(id)));
          }
        }} />
        {marker.name} · {marker.timeMs}ms · 标记{(soundShot.timelineMarkers ?? []).findIndex(item => item.id === marker.id) + 1}</label>)}
    </details>}
    {withSound && <><label>{Number(frames) > 0 ? '变速后随节拍键' : '节拍键'}<select data-testid="group-retime-sound-anchor" value={soundAnchor}
      onChange={event => setSoundAnchor(event.target.value)}><option value="">选择节拍键</option>
      {anchorOptions.map(row => <option key={row.id} value={row.id}>{soundShot.layers.find(layer => layer.id === row.layerId)?.name} · {row.property.endsWith('X') ? 'X' : 'Y'} · F{frameIndexForTimeMs(row.timeMs)}</option>)}
    </select></label>
    {soundMembers.map(clip => <label key={clip.id}>{clip.name} · {clip.startMs}ms · 音频{soundShot.audioClips.findIndex(item => item.id === clip.id) + 1}<select aria-label={clip.name + ' ' + clip.startMs + 'ms 的声音随动'}
      value={fixed(clip.id) ? 'fixed' : 'follow'} disabled={markerClips.some(row => row.id === clip.id && row.locked)}
      onChange={event => setFixedIds(ids => event.target.value === 'fixed' ? [...ids, clip.id] : ids.filter(id => id !== clip.id))}>
      <option value="follow">随动</option><option value="fixed">固定</option></select></label>)}
    {cueLayerOptions.map(layer => <label key={layer.id}><input type="checkbox"
      checked={layer.authorized} onChange={event => setAuthorizedLayerIds(ids => event.target.checked
        ? [...ids.filter(id => id !== layer.id), layer.id] : ids.filter(id => id !== layer.id))} />
      {layer.authorized ? `已授权跟随 · 随标记“${layer.markerName}”同移：${layer.name}`
        : `需额外授权 · 随标记“${layer.markerName}”同移：${layer.name}`}</label>)}
    {liveConflicts.map(conflict => <div key={`${conflict.code}:${conflict.subjectId}`} role="alert" data-conflict-code={conflict.code}>{conflict.message}</div>)}</>}
    <label>{objects.length > 1 && !withSound ? '对象错开（帧）' : '移动（帧）'}<input type="number" min={-1000} max={1000} step={1}
      value={offset} onChange={event => setOffset(event.target.value)} /></label>
    <Button data-testid="group-retime-preview" disabled={!eligible || !protection} onClick={plan}>预览 {objects.length} 个对象</Button>
    <Button data-testid="group-retime-adopt" onClick={adopt} disabled={!preview || !ownsDraft}>采用</Button>
    {preview && ownsDraft && <span>授权 {preview.input.startMs}–{preview.input.endMs}ms（不含终点）；{preview.input.protectedRanges?.length ?
      preview.input.protectedRanges.map(range => '保护 ' + range.startMs + '–' + range.endMs).join('、') : '无额外保护区间'}</span>}
    {preview?.result.soundGroup && ownsDraft && <div>{preview.result.soundGroup.eventMapping && <div>节拍键 {preview.result.soundGroup.eventMapping.beforeMs}→{preview.result.soundGroup.eventMapping.afterMs}ms，拟音保持原速</div>}{preview.result.soundGroup.clips.map(clip =>
      <div key={clip.id}>{clip.name}：{clip.beforeMs}→{clip.afterMs}ms · {clip.mode === 'fixed' ? '固定' : clip.markerFollow ? '标记随动' : '选中随动'}</div>)}{preview.result.soundGroup.layers?.map(layer =>
      <div key={layer.id}>{layer.name}：{layer.beforeMs}→{layer.afterMs}ms · 已授权跟随</div>)}</div>}
    {preview && ownsDraft && <Button onClick={() => { setPreview(undefined); onDraft?.(null); }}>取消</Button>}
    {visibleError && <span role="alert">{visibleError}</span>}
  </div>;
}
