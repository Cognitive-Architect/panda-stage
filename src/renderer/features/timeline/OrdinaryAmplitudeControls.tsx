import { useEffect, useState } from 'react';
import { sameAnimationTarget, animationTargetIdentity, type AnimationTrack, type Shot, type Project } from '../../../domain';
import { OrdinaryTransformAmplitudeSchema } from '../../../domain/models/ordinaryLayerPerformance';
import { planCharacterTransformAmplitude } from '../../../domain/services/CharacterAmplitudeService';
import { NativeCharacterAmplitudeSchema } from '../../../domain/models/characterAmplitude';
import { planOrdinaryTransformAmplitude } from '../../../domain/ordinary-layer-performance';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore, type TimelineTimeSelectionRef } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { NumericField } from '../../ui/NumericField';
import type { AnimationCurveDraft } from './AnimationCurveDraft';
import { formatTimecode } from './timeGeometry';

/** Existing curve-panel range and native draft; no new editing state owner. */
export function OrdinaryAmplitudeControls({ snapshot, shot, layerId, track, startMs, endMs, currentTimeMs, disabled, ownsDraft, onDraft, character = false, selected = [] }: {
  snapshot: EditorProjectSnapshot; shot: Shot; layerId: string; track: AnimationTrack; startMs: number; endMs: number;
  currentTimeMs: number; character?: boolean; selected?: readonly TimelineTimeSelectionRef[]; disabled: boolean; ownsDraft: boolean; onDraft: (draft: AnimationCurveDraft | null) => void;
}): React.JSX.Element {
  const [factor, setFactor] = useState(1);
  const [group, setGroup] = useState(false);
  const [location, setLocation] = useState('');
  const [localStart, setLocalStart] = useState<number>();
  const [localEnd, setLocalEnd] = useState<number>();
  const [preview, setPreview] = useState<{ project: Project; key: string; followers: number }>();
  const [error, setError] = useState('');
  const instance = editorProjectStore.getProjectInstanceId();
  const locations = (snapshot.project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences
    .flatMap((occ, index) => occ.shotId === shot.id ? [{ id: sequence.id + ':' + occ.id,
      sequenceId: sequence.id, occurrenceId: occ.id, label: sequence.name + ' · ' + (index + 1) }] : []));
  const target = locations.find(row => row.id === location);
  const localLayer = target ? editorialClock(editorialView(snapshot.project, target.sequenceId)).spans.find(row =>
    row.occurrence?.id === target.occurrenceId)?.shot.layers.find(row => row.id === layerId) : shot.layers.find(row => row.id === layerId);
  const localTrack = localLayer?.shotMotion?.tracks.find(row => sameAnimationTarget(row.target, track.target) && row.property === track.property);
  const picked = (localLayer?.shotMotion?.tracks ?? []).flatMap(row => {
    if (!row.property.startsWith('transform.')) return [];
    const times = selected.filter((ref): ref is Extract<TimelineTimeSelectionRef, { kind: 'property-key' }> =>
      ref.kind === 'property-key' && sameAnimationTarget(ref.target, row.target) && ref.property === row.property)
      .map(ref => ref.timeMs).sort((a,b) => a-b);
    const keys = row.keys.filter(key => key.timeMs >= times[0]! && key.timeMs <= times.at(-1)!);
    return times.length >= 3 && keys.length === times.length && keys.every((key, i) => key.timeMs === times[i])
      ? [{ target: row.target, property: row.property, expectedKeys: keys, factor }] : [];
  });
  // An explicit occurrence uses its actual private track. Do not switch the
  // shared source Take just to refine a previously accepted local amplitude.
  const rangeStart = target ? localStart : startMs, rangeEnd = target ? localEnd : endMs;
  const expectedKeys = localTrack?.keys.filter(key => rangeStart !== undefined && rangeEnd !== undefined &&
    key.timeMs >= rangeStart && key.timeMs <= rangeEnd) ?? [];
  const entries = character && group ? picked : [{ target: track.target, property: track.property, expectedKeys, factor }];
  const binding = JSON.stringify([instance, snapshot.revision, shot.id, layerId, animationTargetIdentity(track.target), track.property, location, rangeStart, rangeEnd, group, entries]);
  const eligible = !disabled && (!locations.length || !!target) && Number.isFinite(factor) && factor >= 0 && factor !== 1 &&
    (character && group ? picked.length > 1 : expectedKeys.length >= 3 &&
      expectedKeys[0]?.timeMs === rangeStart && expectedKeys.at(-1)?.timeMs === rangeEnd);
  useEffect(() => {
    if (preview && (preview.key !== binding || !ownsDraft)) {
      setPreview(undefined);
      if (ownsDraft) onDraft(null);
    }
  }, [binding, ownsDraft, preview, onDraft]);
  function checkCurrent() {
    if (!eligible || editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance ||
        shotStore.getCurrentShotId() !== shot.id || selectionStore.getSelectedLayerId() !== layerId)
      throw Error('所选属性或演法已变化，请重新选择。');
  }
  function prepare() {
    try {
      checkCurrent();
      const plan = character ? planCharacterTransformAmplitude(snapshot.project, shot.id, layerId, NativeCharacterAmplitudeSchema.parse({
        entries, sequenceId: target?.sequenceId, occurrenceId: target?.occurrenceId,
      })) : planOrdinaryTransformAmplitude(snapshot.project, shot.id, layerId, OrdinaryTransformAmplitudeSchema.parse({
        property: track.property, expectedKeys, factor, sequenceId: target?.sequenceId, occurrenceId: target?.occurrenceId,
      }));
      setPreview({ project: plan.project, key: binding, followers: 'followLayerIds' in plan ? plan.followLayerIds.length : 0 });
      onDraft({ project: plan.previewProject, projectInstanceId: instance, revision: snapshot.revision, shotId: shot.id, layerId,
        timeMs: entries.some(row => currentTimeMs > row.expectedKeys[0]!.timeMs && currentTimeMs < row.expectedKeys.at(-1)!.timeMs) ? currentTimeMs : entries[0]!.expectedKeys[1]!.timeMs });
      setError('');
    } catch (cause) {
      setPreview(undefined); onDraft(null); setError(cause instanceof Error ? cause.message : '无法精修幅度。');
    }
  }
  function adopt() {
    try {
      checkCurrent();
      if (!ownsDraft || !preview || preview.key !== binding) throw Error('请先核对当前精修预览。');
      if (preview.project !== snapshot.project) editorProjectStore.updateProject(preview.project, character ? '精修角色属性幅度' : '精修普通属性幅度');
      setPreview(undefined); onDraft(null); setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法采纳幅度。'); }
  }
  return <details className="animation-key-selection" data-testid={character ? "character-amplitude-controls" : "ordinary-amplitude-controls"}>
    <summary>选段幅度</summary>
    {locations.length > 0 && <label>出场<select value={location} onChange={event => { setLocation(event.target.value); setLocalStart(startMs); setLocalEnd(endMs); }}>
      <option value="">选择出场</option>{locations.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
    </select></label>}
    {target && localTrack && <div className="animation-curve-fields">
      <label>出场起始键<select value={localStart ?? ''} onChange={event => setLocalStart(event.target.value ? Number(event.target.value) : undefined)}>
        <option value="">选择起始键</option>{localTrack.keys.map(key => <option key={key.timeMs} value={key.timeMs}>{formatTimecode(key.timeMs)} · {key.value}</option>)}
      </select></label>
      <label>出场结束键<select value={localEnd ?? ''} onChange={event => setLocalEnd(event.target.value ? Number(event.target.value) : undefined)}>
        <option value="">选择结束键</option>{localTrack.keys.map(key => <option key={key.timeMs} value={key.timeMs}>{formatTimecode(key.timeMs)} · {key.value}</option>)}
      </select></label>
      {expectedKeys.length >= 3 && <span>中间关键帧值：{expectedKeys.slice(1, -1).map(key => key.value).join('、')}</span>}
    </div>}
    {character && <label><input type="checkbox" checked={group} disabled={disabled || picked.length < 2}
      onChange={event => setGroup(event.target.checked)} />同时预览已选完整属性轨（{picked.length}）</label>}
    <NumericField label="中拍力度倍数" scrubLabel="调整中拍力度" value={String(factor)} step={0.1} min={0}
      scope={String(instance) + shot.id + layerId + track.property} disabled={disabled} onCommit={setFactor} />
    <Button disabled={!eligible} onClick={prepare}>预览幅度</Button>
    {preview?.key === binding && ownsDraft && <><Button onClick={adopt}>{preview.followers ? `连同 ${preview.followers} 个挂件采纳` : '采纳幅度'}</Button>
      <Button variant="secondary" onClick={() => { setPreview(undefined); onDraft(null); }}>取消预览</Button></>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
