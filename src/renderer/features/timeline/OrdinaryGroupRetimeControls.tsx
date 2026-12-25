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
import type { NativeCameraGroup, NativeGroupMember, OrdinaryPositionGroupRetime } from '../../../domain/models/ordinaryLayerPerformance';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore, timelineTimeSelectionKey, type TimelineTimeSelectionRef } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { timelineUiStore } from './timelineUiStore';
import { readGeneratedCatchMember, readGeneratedListenerExpressionMembers, readManualCameraGroup, manualCameraRetimeRange } from '../../../domain/services/NativeGroupRetimeService';
import { GazeFollowControl } from '../properties/GazeFollowControl';
import type { AnimationCurveDraft } from './AnimationCurveDraft';

type Props = { snapshot: EditorProjectSnapshot; shot: Shot; layerId: string;
  selected: readonly TimelineTimeSelectionRef[]; ownsDraft?: boolean; onDraft?: (draft: AnimationCurveDraft | null) => void };

type MemberMode = 'follow' | 'fixed' | 'independent' | 'excluded';
type MemberChoice = { mode: MemberMode; delta: string; duration?: string };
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
  const [motionChoices, setMotionChoices] = useState<Record<string, MemberChoice>>({});
  const [soundChoices, setSoundChoices] = useState<Record<string, MemberChoice>>({});
  const [markerChoices, setMarkerChoices] = useState<Record<string, MemberChoice>>({});
  const [authorizedLayerIds, setAuthorizedLayerIds] = useState<string[]>([]);
  const [soundAnchor, setSoundAnchor] = useState('');
  const [nativeChoices, setNativeChoices] = useState<Record<string, { member: NativeGroupMember; enabled: boolean }>>({});
  const [cameraTimes, setCameraTimes] = useState<number[]>([]);
  const [cameraMode, setCameraMode] = useState<NativeCameraGroup['mode']>('follow');
  const [cameraOffset, setCameraOffset] = useState('2');
  const [cameraProof, setCameraProof] = useState<ReturnType<typeof readManualCameraGroup>>();
  const [gazeActorId, setGazeActorId] = useState('');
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
  const activeRows = rows.filter(row => motionChoices[row.layerId]?.mode !== 'excluded');
  const soundShot = span?.shot ?? shot;
  const nativeScope = !soundShot.sharedSceneLink && !snapshot.project.shotTakes?.some(set => set.shotId === shot.id) &&
    locations.length <= 1 && (!span?.occurrence || span.occurrence.sourceInMs === 0 && span.occurrence.sourceOutMs === shot.durationMs &&
      !span.occurrence.reverse && (span.occurrence.rate ?? 1) === 1 && !span.occurrence.takeId);
  const catches = nativeScope ? soundShot.layers.flatMap(layer => {
    const info = readGeneratedCatchMember(snapshot.project, shot.id, layer.id);
    return info ? [{ layer, receipt: info.expectedReceipt }] : [];
  }) : [];
  const expressionMembers = soundShot.layers.flatMap(layer => {
    const pairs = readGeneratedListenerExpressionMembers(snapshot.project, shot.id, layer.id,
      target ? { sequenceId: target.sequenceId, occurrenceId: target.occurrenceId } : undefined);
    return pairs.length ? [{ layer, pairs }] : [];
  });
  const nativeMembers = Object.values(nativeChoices).filter(row => row.enabled).map(row => row.member);
  const cameraScope = target ? { sequenceId: target.sequenceId, occurrenceId: target.occurrenceId } : {};
  const camera = cameraProof && { expectedKeys: cameraProof.expectedKeys, expectedReceipt: cameraProof.expectedReceipt,
    mode: cameraMode, ...(cameraMode === 'independent' && { offsetFrames: Number(cameraOffset) }) };
  const gazeActor = nativeScope && soundShot.camera && !soundShot.camera.inheritLegacyMode
    ? soundShot.layers.find(row => row.id === gazeActorId && row.source.kind === 'character') : undefined;
  const selectedSounds = selected.flatMap(ref => ref.kind === 'clip' && ref.clipKind === 'sfx'
    ? soundShot.audioClips.filter(clip => clip.id === ref.clipId && clip.role === 'sfx') : []);
  const cueMarkers = (soundShot.timelineMarkers ?? []).filter(marker => !marker.footContact &&
    soundShot.effectCues?.some(cue => cue.driver.kind === 'marker' && cue.driver.id === marker.id && (cue.audioClipIds.length || cue.cameraKeyTimes?.length)));
  const groupMarkers = cueMarkers.filter(marker => markerIds.includes(marker.id));
  const anchorOptions = rows.filter(row => !['fixed', 'excluded'].includes(motionChoices[row.layerId]?.mode ?? 'follow')).flatMap(row => row.expectedKeys.map(key => ({
    id: row.layerId + ':' + row.property + ':' + key.timeMs, layerId: row.layerId,
    property: row.property, timeMs: key.timeMs,
  })));
  const markerClips = groupMarkers.flatMap(marker => soundShot.effectCues?.filter(cue =>
    cue.driver.kind === 'marker' && cue.driver.id === marker.id).flatMap(cue =>
      cue.audioClipIds.map(id => ({ id, markerId: marker.id, locked: !!cue.lockedAudioClipIds?.includes(id) }))) ?? []);
  const soundMembers = [...new Map([...selectedSounds, ...soundShot.audioClips.filter(clip =>
    clip.role === 'sfx' && markerClips.some(row => row.id === clip.id))].map(clip => [clip.id, clip])).values()];
  const forcedFixed = (id: string) => markerClips.some(row => row.id === id &&
    (row.locked || markerChoices[row.markerId]?.mode === 'fixed'));
  const soundMode = (id: string): MemberMode => forcedFixed(id) ? 'fixed' : soundChoices[id]?.mode ?? 'follow';
  const includedSounds = soundMembers.filter(clip => soundMode(clip.id) !== 'excluded');
  const movingMarkers = groupMarkers.filter(marker => markerChoices[marker.id]?.mode !== 'fixed');
  // Excluding a sound from this candidate does not redefine the pre-existing
  // group movement as a different stagger. Only a new selection does that.
  const hasSoundSelection = selectedSounds.length > 0 || groupMarkers.length > 0 || Object.keys(nativeChoices).length > 0 || cameraTimes.length > 0;
  const withSound = includedSounds.length > 0 || groupMarkers.length > 0;
  const needsAnchor = withSound || camera?.mode === 'follow' || nativeMembers.some(row => row.mode === 'follow');
  const soundInspection = withSound ? inspectOrdinarySoundGroup(
    soundShot,
    movingMarkers,
    includedSounds.map(clip => ({ id: clip.id, mode: soundMode(clip.id) as 'follow' | 'fixed' | 'independent' })),
    authorizedLayerIds.filter(id => motionChoices[id]?.mode !== 'excluded'),
    objects.filter(id => motionChoices[id]?.mode !== 'excluded'),
    nativeMembers, camera,
  ) : undefined;
  const cueLayerOptions = soundInspection?.layers ?? [];
  const liveConflicts = soundInspection?.conflicts ?? [];
  const activeAuthorizedLayerIds = cueLayerOptions.filter(row => row.authorized && motionChoices[row.id]?.mode !== 'excluded').map(row => row.id);

  const eligible = (!target || validBinding) && activeRows.length > 0 && activeRows.every(row => row.expectedKeys.length >= 2) &&
    selected.every(ref => ref.kind === 'camera-key' && !target && cameraTimes.includes(ref.timeMs) || ref.kind === 'property-key' || ref.kind === 'clip' && ref.clipKind === 'sfx' &&
      selectedSounds.some(clip => clip.id === ref.clipId)) &&
    (target ? localRows.filter(row => row.enabled && motionChoices[row.layerId]?.mode !== 'excluded').every(row => keysFor(row).some(key => key.timeMs === Number(row.startMs)) &&
      keysFor(row).some(key => key.timeMs === Number(row.endMs))) :
      activeRows.reduce((n, row) => n + row.expectedKeys.length, 0) === selected.filter(ref => ref.kind === 'property-key' && motionChoices[ref.layerId]?.mode !== 'excluded').length);
  const selectionKey = JSON.stringify(selected);
  const localKey = JSON.stringify(localRows);
  const soundKey = JSON.stringify([markerIds, motionChoices, soundChoices, markerChoices, authorizedLayerIds, soundAnchor, nativeChoices, cameraTimes, cameraMode, cameraOffset, cameraProof]);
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
    setMarkerIds([]); setSoundChoices({}); setMarkerChoices({}); setMotionChoices({}); setAuthorizedLayerIds([]); setSoundAnchor(''); setNativeChoices({}); setGazeActorId(''); setCameraTimes([]); setCameraProof(undefined);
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
    const integer = (value: string | undefined, label: string, limit: number, min = -limit) => {
      if (!value?.trim() || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > limit)
        throw Error(label + '：请输入有效数值。');
      return Number(value);
    };
    const entries: OrdinaryPositionGroupRetime['entries'] = activeRows.map(row => {
      const choice = motionChoices[row.layerId];
      const mode = choice?.mode;
      if (mode === 'fixed') return { ...row, mode, offsetFrames: 0 };
      const offsetFrames = mode === 'independent' ? integer(choice?.delta, '独立动作偏移', 1000)
        : mode === 'follow' ? stagger : objects.length > 1 && !hasSoundSelection ? objects.indexOf(row.layerId) * stagger : stagger;
      const length = mode === 'independent' ? integer(choice?.duration, '独立动作时长', 1000, 0) : duration;
      return { ...row, ...(mode && mode !== 'excluded' && { mode }), offsetFrames, ...(length > 0 && { frames: length }) };
    });
    if (!entries.length) throw Error('至少保留一个明确的动作成员。');
    const bounds = entries.filter(entry => entry.mode !== 'fixed').flatMap(entry => {
      const start = frameIndexForTimeMs(entry.expectedKeys[0]!.timeMs);
      const end = frameIndexForTimeMs(entry.expectedKeys.at(-1)!.timeMs);
      return [start, end, start + entry.offsetFrames, start + entry.offsetFrames + (entry.frames ?? end - start)];
    });
    const anchor = anchorOptions.find(row => row.id === soundAnchor);
    if (needsAnchor && (!anchor || groupMarkers.length !== markerIds.length))
      throw Error('带声组须明确指定节拍键和有效标记。');
    const soundGroup: OrdinaryPositionGroupRetime['soundGroup'] = withSound && anchor ? {
      ...(entries.some(entry => entry.frames !== undefined) && { eventMapping: 'selected-key' as const }),
      anchor: { layerId: anchor.layerId, property: anchor.property, timeMs: anchor.timeMs },
      clips: includedSounds.map(expected => {
        const mode = soundMode(expected.id) as 'follow' | 'fixed' | 'independent';
        return { expected, mode, ...(mode === 'independent' && {
          deltaMs: integer(soundChoices[expected.id]?.delta, '独立声音偏移', shot.durationMs),
        }) };
      }),
      markers: groupMarkers,
      markerPolicies: groupMarkers.flatMap(marker => {
        const choice = markerChoices[marker.id];
        if (!choice || choice.mode === 'excluded') return [];
        return [{ id: marker.id, mode: choice.mode, ...(choice.mode === 'independent' && {
          deltaMs: integer(choice.delta, '独立标记偏移', shot.durationMs),
        }) }];
      }),
      ...(activeAuthorizedLayerIds.length && { authorizedLayerIds: activeAuthorizedLayerIds }),
    } : undefined;
    const nativeAnchor = needsAnchor && anchor ? { layerId: anchor.layerId, property: anchor.property, timeMs: anchor.timeMs,
      ...(entries.some(entry => entry.frames !== undefined) && { eventMapping: 'selected-key' as const }) } : undefined;
    const mapping = soundGroup ? ordinarySoundAnchorMapping(entries, soundGroup) : nativeAnchor ?
      ordinarySoundAnchorMapping(entries, { anchor: nativeAnchor, eventMapping: nativeAnchor.eventMapping, clips: [], markers: [] }) : undefined;
    const delta = mapping?.deltaMs ?? 0;
    const nativeFollowFrames = mapping ? frameIndexForTimeMs(mapping.afterMs) - frameIndexForTimeMs(mapping.beforeMs) : 0;
    const nativeRanges = nativeMembers.flatMap(member => {
      if (member.mode === 'fixed') return [];
      if (member.kind === 'generated-catch') {
        const pass = soundShot.layers.find(row => row.id === member.layerId)?.contactPasses?.[0];
        return pass ? [{ startMs: pass.startMs, endMs: soundShot.durationMs }] : [];
      }
      const shift = member.mode === 'independent' ? member.offsetFrames! : nativeFollowFrames;
      if (member.kind === 'listener-expression') {
        const pair = expressionMembers.find(row => row.layer.id === member.layerId)?.pairs.find(row =>
          row.beginEventId === member.beginEventId && row.expectedReceipt === member.expectedReceipt);
        if (!pair) throw Error('所选表情事件对已变化，请重新选择。');
        return [{ startMs: frameTimeMs(Math.min(pair.startFrame, pair.startFrame + shift)),
          endMs: frameTimeMs(Math.max(pair.restoreFrame, pair.restoreFrame + shift)) + 1 }];
      }
      const start = member.gaze.headStartFrame - (member.gaze.eyePartIds.length ? member.gaze.leadFrames : 0) - 1;
      return [{ startMs: frameTimeMs(Math.min(start, start + shift)), endMs: frameTimeMs(Math.max(member.gaze.endFrame,
        member.gaze.endFrame + shift)) + 1 }];
    });
    if (cameraTimes.length && !camera) throw Error('请选择准确连续的正式手动机位键组，包含完整响点绑定；不猜测自动运镜。');
    if (camera && camera.mode !== 'fixed') {
      const shift = camera.mode === 'independent' ? integer(cameraOffset, '机位独立偏移', 1000) : nativeFollowFrames;
      if (shift) nativeRanges.push(manualCameraRetimeRange(soundShot, camera.expectedKeys, shift));
    }
    if (soundMembers.some(clip => soundMode(clip.id) === 'excluded' &&
      markerClips.some(row => row.id === clip.id && movingMarkers.some(marker => marker.id === row.markerId))))
      throw Error('排除已绑定声音时须同时排除对应标记或明确选择固定。');
    const markerDelta = (id: string) => {
      const policy = soundGroup?.markerPolicies?.find(row => row.id === id);
      return policy?.mode === 'fixed' ? 0 : policy?.mode === 'independent' ? policy.deltaMs! : delta;
    };
    const clipDelta = (clipId: string) => {
      const policy = soundGroup?.clips.find(row => row.expected.id === clipId);
      if (policy?.mode === 'fixed') return 0;
      if (policy?.mode === 'independent') return policy.deltaMs!;
      const driver = markerClips.find(row => row.id === clipId);
      return driver ? markerDelta(driver.markerId) : delta;
    };
    const authorizedLayerRanges = withSound ? activeAuthorizedLayerIds.flatMap(id => {
      const driver = cueLayerOptions.find(row => row.id === id);
      const range = cueLayerAffectedTimeRange(soundShot, movingMarkers, id, driver ? markerDelta(driver.markerId) : delta);
      return range ? [range] : [];
    }) : [];
    const affectedStarts = withSound ? [
      ...includedSounds.filter(clip => clipDelta(clip.id)).flatMap(clip => [clip.startMs, clip.startMs + clipDelta(clip.id)]),
      ...movingMarkers.flatMap(marker => [marker.timeMs, marker.timeMs + markerDelta(marker.id)]),
      ...authorizedLayerRanges.map(range => range.startMs),
    ] : [];
    const affectedEnds = withSound ? [
      ...includedSounds.filter(clip => clipDelta(clip.id)).flatMap(clip => [clip.endMs, clip.endMs + clipDelta(clip.id)]),
      ...movingMarkers.flatMap(marker => [marker.timeMs + 1, marker.timeMs + markerDelta(marker.id) + 1]),
      ...authorizedLayerRanges.map(range => range.endMs),
    ] : [];
    const minBound = span?.occurrence?.sourceInMs ?? 0;
    const maxBound = span?.occurrence?.sourceOutMs ?? shot.durationMs;
    return { ...(target && { sequenceId: target.sequenceId, occurrenceId: target.occurrenceId }),
      startMs: Math.max(minBound, Math.min(...(bounds.length ? [frameTimeMs(Math.min(...bounds))] : []), ...affectedStarts, ...nativeRanges.map(row => row.startMs), maxBound)),
      endMs: Math.min(maxBound, Math.max(...(bounds.length ? [frameTimeMs(Math.max(...bounds) + 1)] : []), ...affectedEnds, ...nativeRanges.map(row => row.endMs), minBound)), entries,
      ...(soundGroup && { soundGroup }),
      ...((nativeMembers.length || camera) && { nativeGroup: { anchor: nativeAnchor, members: nativeMembers, camera } }),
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
        shotId: shot.id, layerId, timeMs: result.members.find(row => (row.kind === 'listener-expression' || row.kind === 'manual-camera') && row.beforeMs !== row.afterMs)?.afterMs ?? result.entries[0]!.keys[1]!.timeMs });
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
          [...originalSelection.filter(row => row.kind === 'clip' || row.kind === 'camera-key' || row.kind === 'property-key' && !preview.result.entries.some(entry => entry.layerId === row.layerId && entry.property === row.property)).map(row => {
              if (row.kind !== 'camera-key') return row;
              const mapping = preview.result.members.find(item => item.kind === 'manual-camera')?.evidence?.keyTimes as [number, number][] | undefined;
              return { ...row, timeMs: mapping?.find(pair => pair[0] === row.timeMs)?.[1] ?? row.timeMs };
            }), ...preview.result.entries.flatMap(row => row.keys.map(key => ({ kind: 'property-key' as const, layerId: row.layerId,
            target: { kind: 'layer' as const, layerId: row.layerId }, property: row.property, timeMs: key.timeMs })))];
        let nextTimeAnchor = originalTimeAnchor;
        if (!preview.input.occurrenceId && originalTimeAnchor) {
          const anchor = originalSelection.find(item => timelineTimeSelectionKey(item) === originalTimeAnchor);
          if (anchor?.kind === 'camera-key') {
            const mapping = preview.result.members.find(item => item.kind === 'manual-camera')?.evidence?.keyTimes as [number, number][] | undefined;
            nextTimeAnchor = timelineTimeSelectionKey({ ...anchor, timeMs: mapping?.find(pair => pair[0] === anchor.timeMs)?.[1] ?? anchor.timeMs });
          }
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
    <details><summary>正式手动机位键组</summary>
      {soundShot.camera?.mode === 'manual' && !soundShot.camera.inheritLegacyMode && !soundShot.camera.overrides?.length ?
        soundShot.camera.keys.filter(key => key.timeMs > 0 && !key.dialogueAnchorId).map(key => <label key={key.timeMs}>
          <input type="checkbox" aria-label={`手动机位键 ${key.timeMs}ms`} checked={cameraTimes.includes(key.timeMs)}
            onChange={event => {
              const times = event.target.checked ? [...cameraTimes, key.timeMs] : cameraTimes.filter(time => time !== key.timeMs);
              setCameraTimes(times); setCameraProof(readManualCameraGroup(snapshot.project, shot.id, times, cameraScope));
            }} />{key.timeMs}ms</label>) : <span>自动、混合或未知机位不能共同改时，保留原运镜。</span>}
      {cameraTimes.length > 0 && <>
        {!cameraProof && <span>请选择连续完整的合法手动键及其全部绑定成员。</span>}
        <label>机位改时策略<select aria-label="机位改时策略" value={cameraMode} onChange={event => setCameraMode(event.target.value as NativeCameraGroup['mode'])}>
          <option value="follow">跟随</option><option value="fixed">固定</option><option value="independent">独立调整</option></select></label>
        {cameraMode === 'independent' && <label>机位独立偏移（帧）<input type="number" value={cameraOffset} onChange={event => setCameraOffset(event.target.value)} /></label>}
      </>}
    </details>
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
    {(needsAnchor || soundMembers.length > 0 || groupMarkers.length > 0) && <><label>{Number(frames) > 0 ? '变速后随节拍键' : '节拍键'}<select data-testid="group-retime-sound-anchor" value={soundAnchor}
      onChange={event => setSoundAnchor(event.target.value)}><option value="">选择节拍键</option>
      {anchorOptions.map(row => <option key={row.id} value={row.id}>{soundShot.layers.find(layer => layer.id === row.layerId)?.name} · {row.property.endsWith('X') ? 'X' : 'Y'} · F{frameIndexForTimeMs(row.timeMs)}</option>)}
    </select></label>
    {soundMembers.map(clip => <label key={clip.id}>{clip.name} · {clip.startMs}ms · 音频{soundShot.audioClips.findIndex(item => item.id === clip.id) + 1}<select aria-label={clip.name + ' ' + clip.startMs + 'ms 的声音随动'}
      value={soundMode(clip.id)} disabled={forcedFixed(clip.id)}
      onChange={event => setSoundChoices(choices => ({ ...choices, [clip.id]: {
        mode: event.target.value as MemberMode, delta: choices[clip.id]?.delta ?? '0',
      } }))}>
      <option value="follow">随动</option><option value="fixed">固定</option><option value="independent">独立调整</option><option value="excluded">排除</option></select>
      {soundMode(clip.id) === 'independent' && <input type="number" aria-label={clip.name + ' 独立偏移（毫秒）'}
        value={soundChoices[clip.id]?.delta ?? '0'} onChange={event => setSoundChoices(choices => ({
          ...choices, [clip.id]: { mode: 'independent', delta: event.target.value },
        }))} />}</label>)}
    {cueLayerOptions.map(layer => <label key={layer.id}><input type="checkbox"
      checked={layer.authorized} onChange={event => setAuthorizedLayerIds(ids => event.target.checked
        ? [...ids.filter(id => id !== layer.id), layer.id] : ids.filter(id => id !== layer.id))} />
      {layer.authorized ? `已授权跟随 · 随标记“${layer.markerName}”同移：${layer.name}`
        : `需额外授权 · 随标记“${layer.markerName}”同移：${layer.name}`}</label>)}
    {liveConflicts.map(conflict => <div key={`${conflict.code}:${conflict.subjectId}`} role="alert" data-conflict-code={conflict.code}>{conflict.message}</div>)}</>}
    <label>{objects.length > 1 && !hasSoundSelection ? '对象错开（帧）' : '移动（帧）'}<input type="number" min={-1000} max={1000} step={1}
      value={offset} onChange={event => setOffset(event.target.value)} /></label>
    <details><summary>成员改时策略</summary>
      {objects.map(id => <div key={id}>
        <label>{soundShot.layers.find(row => row.id === id)?.name}<select aria-label={(soundShot.layers.find(row => row.id === id)?.name ?? '图层') + ' 改时策略'}
          value={motionChoices[id]?.mode ?? ''} onChange={event => setMotionChoices(choices => {
            const next = { ...choices };
            if (!event.target.value) delete next[id];
            else next[id] = { mode: event.target.value as MemberMode, delta: choices[id]?.delta ?? offset, duration: choices[id]?.duration ?? frames };
            return next;
          })}>
          <option value="">沿用组设置</option><option value="follow">跟随</option><option value="fixed">固定</option>
          <option value="independent">独立调整</option><option value="excluded">排除</option>
        </select></label>
        {motionChoices[id]?.mode === 'independent' && <>
          <label>独立偏移（帧）<input type="number" value={motionChoices[id]?.delta}
            onChange={event => setMotionChoices(choices => ({ ...choices, [id]: { ...choices[id]!, delta: event.target.value } }))} /></label>
          <label>独立时长（帧，0 保持）<input type="number" value={motionChoices[id]?.duration}
            onChange={event => setMotionChoices(choices => ({ ...choices, [id]: { ...choices[id]!, duration: event.target.value } }))} /></label>
        </>}
      </div>)}
      {groupMarkers.map(marker => <label key={marker.id}>{marker.name}<select aria-label={marker.name + ' 标记改时策略'}
        value={markerChoices[marker.id]?.mode ?? 'follow'} onChange={event => {
          setMarkerChoices(choices => ({ ...choices, [marker.id]: { mode: event.target.value as MemberMode, delta: choices[marker.id]?.delta ?? '0' } }));
          if (event.target.value === 'fixed') {
            const layerIds = soundShot.effectCues?.filter(cue => cue.driver.kind === 'marker' && cue.driver.id === marker.id).flatMap(cue => cue.layerIds) ?? [];
            setAuthorizedLayerIds(ids => ids.filter(id => !layerIds.includes(id)));
          }
        }}>
        <option value="follow">跟随</option><option value="fixed">固定</option><option value="independent">独立调整</option>
      </select>{markerChoices[marker.id]?.mode === 'independent' && <input type="number" aria-label={marker.name + ' 独立偏移（毫秒）'}
        value={markerChoices[marker.id]?.delta} onChange={event => setMarkerChoices(choices => ({
          ...choices, [marker.id]: { mode: 'independent', delta: event.target.value },
        }))} />}</label>)}
    </details>
    {(Object.keys(nativeChoices).length > 0 || catches.length > 0 || expressionMembers.length > 0 || nativeScope && soundShot.camera && !soundShot.camera.inheritLegacyMode) && <details>
      <summary>原生接住、新视线与独立表情</summary>
      {catches.map(({ layer, receipt }) => <label key={layer.id}><input type="checkbox" aria-label={layer.name + ' 生成接住'}
        checked={nativeChoices[layer.id]?.enabled ?? false} onChange={event => setNativeChoices(choices => ({
          ...choices, [layer.id]: { enabled: event.target.checked, member: { kind: 'generated-catch', layerId: layer.id,
            expectedReceipt: receipt, mode: 'follow' } },
        }))} />{layer.name} · 生成接住</label>)}
      {expressionMembers.map(({ layer, pairs }) => {
        const selected = nativeChoices[layer.id];
        const member = selected?.enabled && selected.member.kind === 'listener-expression' ? selected.member : undefined;
        return <label key={'expression-' + layer.id}>{layer.name} · 独立表情<select aria-label={layer.name + ' 独立表情事件对'}
          value={member?.beginEventId ?? ''} onChange={event => {
            const pair = pairs.find(row => row.beginEventId === event.target.value);
            setNativeChoices(choices => {
              const updated = { ...choices };
              if (pair) updated[layer.id] = { enabled: true, member: { kind: 'listener-expression', layerId: layer.id,
                beginEventId: pair.beginEventId, expectedReceipt: pair.expectedReceipt, mode: 'follow' } };
              else if (updated[layer.id]?.member.kind === 'listener-expression') delete updated[layer.id];
              return updated;
            });
          }}><option value="">不加入</option>{pairs.map(pair => <option key={pair.beginEventId} value={pair.beginEventId}>
            F{pair.startFrame}–F{pair.restoreFrame} 恢复</option>)}</select></label>;
      })}
      {nativeScope && soundShot.camera && !soundShot.camera.inheritLegacyMode && <>
        <label>明确新视线角色<select aria-label="新视线角色" value={gazeActorId} onChange={event => setGazeActorId(event.target.value)}>
          <option value="">不新增</option>{soundShot.layers.filter(row => row.source.kind === 'character' && !row.locked)
            .map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select></label>
        {gazeActor && <GazeFollowControl key={gazeActor.id} snapshot={snapshot} shot={soundShot} layer={gazeActor}
          autoCameraEnabled={false} suspended={false} onGroupPrepare={gaze => setNativeChoices(choices => ({
            ...choices, [gaze.layerId]: { enabled: true, member: { kind: 'new-gaze', gaze: {
              ...gaze, eyePartIds: [...gaze.eyePartIds], headPartIds: [...gaze.headPartIds], covered: gaze.covered && [...gaze.covered],
            }, mode: 'follow' } },
          }))} />}
      </>}
      {Object.entries(nativeChoices).filter(([, row]) => row.enabled).map(([id, row]) => <div key={id}>
        <label>{soundShot.layers.find(layer => layer.id === id)?.name} · 原生策略<select aria-label={(soundShot.layers.find(layer => layer.id === id)?.name ?? '对象') + ' 原生改时策略'}
          value={row.member.mode} onChange={event => setNativeChoices(choices => ({
            ...choices, [id]: { enabled: true, member: { ...row.member, mode: event.target.value as NativeGroupMember['mode'],
              offsetFrames: event.target.value === 'independent' ? Number(offset) : undefined } },
          }))}><option value="follow">跟随</option>{row.member.kind !== 'new-gaze' && <option value="fixed">固定</option>}
          <option value="independent">独立调整</option></select></label>
        {row.member.mode === 'independent' && <label>独立偏移（帧）<input type="number"
          value={row.member.offsetFrames ?? ''} onChange={event => setNativeChoices(choices => ({
            ...choices, [id]: { enabled: true, member: { ...row.member, offsetFrames: Number.parseFloat(event.target.value) } },
          }))} /></label>}
        <Button variant="secondary" onClick={() => setNativeChoices(choices => ({ ...choices, [id]: { ...row, enabled: false } }))}>排除原生成员</Button>
      </div>)}
    </details>}
    <Button data-testid="group-retime-preview" disabled={!eligible || !protection} onClick={plan}>预览 {new Set([...activeRows.map(row => row.layerId), ...nativeMembers.map(row => row.kind === 'new-gaze' ? row.gaze.layerId : row.layerId)]).size} 个对象</Button>
    <Button data-testid="group-retime-adopt" onClick={adopt} disabled={!preview || !ownsDraft}>采用</Button>
    {preview && ownsDraft && <span>授权 {preview.input.startMs}–{preview.input.endMs}ms（不含终点）；{preview.input.protectedRanges?.length ?
      preview.input.protectedRanges.map(range => '保护 ' + range.startMs + '–' + range.endMs).join('、') : '无额外保护区间'}</span>}
    {preview && ownsDraft && <div>{preview.result.members.filter(row => row.kind === 'position' || row.kind === 'marker').map(row =>
      <div key={row.kind + ':' + row.id + ':' + row.property}>{soundShot.layers.find(layer => layer.id === row.id)?.name ?? soundShot.timelineMarkers?.find(marker => marker.id === row.id)?.name}
        {row.property && (row.property.endsWith('X') ? ' · X' : ' · Y')}：{row.beforeMs}→{row.afterMs}ms{row.beforeEndMs !== undefined && `，尾键 ${row.beforeEndMs}→${row.afterEndMs}ms`}
        {' · '}{row.mode === 'fixed' ? '固定' : row.mode === 'independent' ? '独立调整' : '跟随'}</div>)}</div>}
    {preview && ownsDraft && preview.result.members.filter(row => row.kind === 'generated-catch' || row.kind === 'new-gaze' || row.kind === 'listener-expression').map(row =>
      <div key={row.kind + row.id}>{soundShot.layers.find(layer => layer.id === row.id)?.name} · {row.kind === 'generated-catch' ? '接住' : row.kind === 'listener-expression' ? '独立表情' : '新视线'}：
        {row.beforeMs}→{row.afterMs}ms，{row.beforeEndMs}→{row.afterEndMs}ms；{row.kind === 'listener-expression' ? '原生离散切换，真实画面待验' : '原生几何，真实画面待验'}{row.kind === 'new-gaze' && Array.isArray(row.evidence?.candidateUnavailableFrames) &&
          row.evidence.candidateUnavailableFrames.length > 0 && `；目标不可定位 ${row.evidence.candidateUnavailableFrames.length} 帧，按所选消失策略处理`}</div>)}
    {preview && ownsDraft && preview.result.members.filter(row => row.kind === 'manual-camera').map(row =>
      <div key={row.id}>手动机位：{row.beforeMs}→{row.afterMs}ms，{row.beforeEndMs}→{row.afterEndMs}ms；原生连续插值，真实画面待验</div>)}
    {preview?.result.soundGroup && ownsDraft && <div>{preview.result.soundGroup.eventMapping && <div>节拍键 {preview.result.soundGroup.eventMapping.beforeMs}→{preview.result.soundGroup.eventMapping.afterMs}ms，拟音保持原速</div>}{preview.result.soundGroup.clips.map(clip =>
      <div key={clip.id}>{clip.name}：{clip.beforeMs}→{clip.afterMs}ms · {clip.mode === 'fixed' ? '固定' : clip.mode === 'independent' ? '独立调整' : clip.markerFollow ? '标记随动' : '选中随动'}</div>)}{preview.result.soundGroup.layers?.map(layer =>
      <div key={layer.id}>{layer.name}：{layer.beforeMs}→{layer.afterMs}ms · 已授权跟随</div>)}</div>}
    {preview && ownsDraft && <Button onClick={() => { setPreview(undefined); onDraft?.(null); }}>取消</Button>}
    {visibleError && <span role="alert">{visibleError}</span>}
  </div>;
}
