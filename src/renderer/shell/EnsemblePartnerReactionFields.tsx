import type { Project, Shot } from '../../domain';
import { animatedContactPoints } from '../../domain/services/AnimatedContactComparisonService';
import type { EnsemblePartnerReaction } from '../../domain/services/EnsemblePartnerReactionService';
import { resolveLayerCharacter } from '../../domain/selectors/layerCharacterAppearance';
import { frameIndexForTimeMs, frameTimeMs } from '../../domain/timeline/frame-grid';

/** Explicit event selection; optional center anchors are evaluated on the current actors, never copied from source. */
export function EnsemblePartnerReactionFields({ project, shot, actorEventId, value, onChange }: {
  project: Project; shot: Shot; actorEventId: string | undefined;
  value: EnsemblePartnerReaction | undefined; onChange: (value: EnsemblePartnerReaction | undefined) => void;
}) {
  const actor = shot.timelineEvents.find(row => row.id === actorEventId && row.type === 'character-action');
  if (!actor) return null;
  const events = shot.timelineEvents.filter(row => row.type === 'character-action' && row.layerId !== actor.layerId);
  if (!events.length) return null;
  const partner = events.find(row => row.id === value?.eventId);
  const offset = value?.contact?.offsetFrames ?? 0;
  const time = partner && frameTimeMs(frameIndexForTimeMs(partner.startMs, project.fps) + offset, project.fps);
  const a = time !== undefined ? animatedContactPoints(project, shot, actor.layerId, time) : [];
  const b = partner && time !== undefined ? animatedContactPoints(project, shot, partner.layerId, time) : [];
  const partName = (layerId: string, id: string, ordinal: number) => {
    const layer = shot.layers.find(row => row.id === layerId);
    const character = layer && resolveLayerCharacter(project, layer);
    const part = character?.mode === 'adaptive-parts' ? character.parts.find(row => row.partId === id) : undefined;
    return part?.displayName ?? project.assets.find(row => row.id === part?.assetId)?.name ?? '部件 ' + (ordinal + 1);
  };
  const contact = value?.contact;
  const edit = (part: Partial<NonNullable<EnsemblePartnerReaction['contact']>>) => {
    if (!value) return;
    onChange({ ...value, contact: { offsetFrames: 0, actorPartId: '', partnerPartId: '',
      actorX: 0.5, actorY: 0.5, partnerX: 0.5, partnerY: 0.5, ...contact, ...part } });
  };
  return <>
    <label>同伴反应<select value={value?.eventId ?? ''} onChange={e => onChange(e.target.value ? { eventId: e.target.value } : undefined)}>
      <option value="">不移动同伴</option>{events.map(row => <option key={row.id} value={row.id}>
        {shot.layers.find(layer => layer.id === row.layerId)?.name} · {row.startMs} ms</option>)}
    </select></label>
    {value && <label><input type="checkbox" checked={!!contact} onChange={e => e.target.checked ? edit({}) : onChange({ eventId: value.eventId })}/>比较两人部件接点</label>}
    {contact && <>
      <label>同伴动作内接点帧<input type="number" min={0} max={120} value={contact.offsetFrames}
        onChange={e => edit({ offsetFrames: e.target.valueAsNumber, actorPartId: '', partnerPartId: '' })}/></label>
      <label>新演员接点部件中心<select value={contact.actorPartId} onChange={e => edit({ actorPartId: e.target.value })}>
        <option value="">选择部件</option>{a.map((row, i) => <option key={row.partId} value={row.partId}>{partName(actor.layerId,row.partId,i)}</option>)}</select></label>
      <label>同伴接点部件中心<select value={contact.partnerPartId} onChange={e => edit({ partnerPartId: e.target.value })}>
        <option value="">选择部件</option>{b.map((row, i) => <option key={row.partId} value={row.partId}>{partName(partner!.layerId,row.partId,i)}</option>)}</select></label>
    </>}
  </>;
}
