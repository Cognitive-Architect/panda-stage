import { useEffect, useState } from 'react';
import { crowdAttachments } from '../../../domain/actions/crowd-cast';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { CanvasImageResourceSession } from '../canvas/canvasImageResources';
import { visibleImageRect } from '../characters/characterAssemblyPreview';
import { measureImageVisibleBounds } from '../characters/measureImageVisibleBounds';
import type { Project, Shot } from '../../../domain';
import { crowdMembers } from '../../../domain/actions/crowd-reaction';
import type { CrowdCastEdit, CrowdPilot, CrowdReactionEdit } from '../../../domain/models/crowdReaction';
import { characterAppearanceSlots } from '../../../domain/services/CharacterAppearanceService';
import { frameTimeMs } from '../../../domain/timeline/frame-grid';
import { Button } from '../../ui';

type Props = { project: Project; shot: Shot; frame: number; controllerId: string; run(edit: CrowdReactionEdit): void; reset(): void };
type Profile = CrowdCastEdit['profiles'][number];
type Seat = CrowdCastEdit['seats'][number];

function seatAt(project: Project, index: number): Seat {
  const near = index < 2;
  const left = .16 + .13 * (Math.floor(index / 2) % 3);
  return { x: Math.round(project.width * (index % 2 ? 1 - left : left)),
    y: Math.round(project.height * (.60 - .08 * Math.floor(index / 6))), scale: near ? .55 : .32, near };
}

export function CrowdCastingControls(props: Props) {
  const { project, shot, controllerId } = props;
  const pilot = shot.layers.find(row => row.id === controllerId)?.crowdPilot;
  if (!project.characters.length) return null;
  return <div onChange={props.reset}>
    <CastingForm {...props} pilot={pilot} />
    <Guest {...props} />
  </div>;
}

function CastingForm({ project, shot, frame, controllerId, run, pilot }: Props & { pilot?: CrowdPilot }) {
  const [brief, setBrief] = useState(pilot?.brief ?? '');
  const [profiles, setProfiles] = useState<Profile[]>(() => pilot?.profiles ?? project.characters.map(character =>
    ({ characterId: character.id, style: '', look: character.name })));
  const [index, setIndex] = useState(0);
  const profile = profiles[index]!;
  const [showPieces, setShowPieces] = useState(false);
  const attachments = showPieces ? crowdAttachments(project, shot, profile.characterId, frameTimeMs(frame, project.fps)) : [];
  const character = project.characters.find(row => row.id === profile.characterId);
  const patchProfile = (data: Partial<Profile>) => setProfiles(profiles.map((row, i) => i === index ? { ...row, ...data } : row));
  const [seats, setSeats] = useState<Seat[]>(() => pilot?.seats ?? Array.from({ length: 4 }, (_, i) => seatAt(project, i)));
  const [slot, setSlot] = useState(0);
  const seat = seats[slot]!;
  const patchSeat = (data: Partial<Seat>) => setSeats(seats.map((row, i) => i === slot ? { ...row, ...data } : row));
  const [pinned, setPinned] = useState(pilot?.pinned ?? []);
  const plan = (shuffle = false) => run({ kind: 'cast', frame, brief, profiles, seats, pinned, shuffle,
    ...(pilot ? { controllerId } : {}) });
  const players = project.characters.map(row => <option key={row.id} value={row.id}>{row.name}</option>);
  return <details><summary>群演选角与座次</summary>
    <label>时代、阵营、画风、场景<input value={brief} disabled={!!pilot} placeholder="古装 汉 水墨 酒楼" onChange={e => setBrief(e.target.value)} /></label>
    {!pilot && <details onToggle={e => setShowPieces(e.currentTarget.open)}><summary>候选造型</summary>
      <label>演员<select value={profile.characterId} onChange={e => setIndex(profiles.findIndex(row => row.characterId === e.target.value))}>{players}</select></label>
      <label>适合<input value={profile.style} placeholder="时代 阵营 画风 场景" onChange={e => patchProfile({ style: e.target.value })} /></label>
      <label>样貌与身份<input value={profile.look} placeholder="体型 年龄 五官 发型 衣色 身份" onChange={e => patchProfile({ look: e.target.value })} /></label>
      {attachments.map(row => <label key={row.id}><input type="checkbox" checked={profile.attachmentLayerIds?.includes(row.id) ?? false}
        onChange={e => patchProfile({ attachmentLayerIds: e.target.checked ? [...(profile.attachmentLayerIds ?? []), row.id] :
          profile.attachmentLayerIds?.filter(id => id !== row.id) })} />带上 {row.name}</label>)}
      <label>错峰动作<select value={profile.actionId ?? ''} onChange={e => patchProfile({ actionId: e.target.value || undefined })}>
        <option value="">保持造型</option>{character?.actions?.filter(action => !('instanceScope' in action && action.instanceScope))
          .map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <label>随身道具<select value={profile.propAssetId ?? ''} onChange={e => patchProfile({ propAssetId: e.target.value || undefined })}>
        <option value="">无</option>{project.assets.filter(row => row.kind === 'image').map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
    </details>}
    <label>席数<input type="number" min={1} max={64} value={seats.length} onChange={e => {
      const count = Math.max(pilot?.members.length ?? 1, Math.min(64, Math.trunc(+e.target.value)));
      setSeats(Array.from({ length: count }, (_, i) => seats[i] ?? seatAt(project, i))); setSlot(Math.min(slot, count - 1));
    }} /></label>
    <details><summary>逐席排位</summary>
      <label>座位<select value={slot} onChange={e => setSlot(+e.target.value)}>
        {seats.map((_, i) => <option value={i} key={i}>第 {i + 1} 席</option>)}</select></label>
      <fieldset disabled={pilot?.members.some(row => row.seat === slot)}>
        <label>身份<input value={seat.role ?? ''} onChange={e => patchSeat({ role: e.target.value })} /></label>
        <label>指定演员<select value={seat.characterId ?? ''} onChange={e => patchSeat({ characterId: e.target.value || undefined })}>
          <option value="">按造型搭配</option>{players}</select></label>
        {(['x','y','scale'] as const).map(key => <label key={key}>{key === 'scale' ? '比例' : key.toUpperCase()}
          <input type="number" step={key === 'scale' ? .05 : 1} value={seat[key]} onChange={e => patchSeat({ [key]: +e.target.value })} /></label>)}
        <label><input type="checkbox" checked={seat.near} onChange={e => patchSeat({ near: e.target.checked })} />近景</label>
      </fieldset>
    </details>
    {pilot?.members.map(row => <label key={row.id}><input type="checkbox" checked={pinned.includes(row.id)}
      onChange={e => setPinned(e.target.checked ? [...pinned, row.id] : pinned.filter(id => id !== row.id))} />
      锁住 {shot.layers.find(layer => layer.id === row.id)?.name}</label>)}
    {(!pilot || pilot.members.length < seats.length) && <Button variant="secondary" onClick={() => plan()}>
      {pilot ? '扩量试演' : '试排小样'}</Button>}
    {pilot && <Button variant="secondary" onClick={() => plan(true)}>其余换座</Button>}
  </details>;
}

function useFit(project: Project, original?: string, other?: string) {
  type Rect = ReturnType<typeof visibleImageRect>;
  const [sample, setSample] = useState<{ original: string; other: string; fit?: { before: Rect; after: Rect } }>();
  useEffect(() => {
    const snapshot = editorProjectStore.getEditingSnapshot();
    if (!original || !other || !snapshot || snapshot.project !== project) return;
    const assets = project.assets.filter(row => row.kind === 'image' && (row.id === original || row.id === other));
    const session = new CanvasImageResourceSession();
    session.reconcile({ contextKey: project.id, projectRoot: snapshot.projectRoot, assets }, state => {
      if (!assets.every(row => state.images.has(row.id) || state.missing.has(row.id))) return;
      const bounds = (id: string) => {
        const asset = assets.find(row => row.id === id);
        const measured = measureImageVisibleBounds(state.images.get(id));
        return asset?.kind === 'image' && measured ? visibleImageRect({ x: 0, y: 0, width: asset.width, height: asset.height }, measured) : undefined;
      };
      const before = bounds(original), after = bounds(other);
      setSample({ original, other, fit: before && after ? { before, after } : undefined });
    });
    return () => session.dispose();
  }, [project, original, other]);
  return sample && sample.original === original && sample.other === other ? sample : undefined;
}

function Guest({ shot, frame, controllerId, project, run }: Props) {
  const [layerId, setLayerId] = useState('');
  const [partId, setPartId] = useState(''), [image, setImage] = useState('');
  const [line, setLine] = useState(''), [audio, setAudio] = useState('');
  const [length, setLength] = useState(1000), [registerAs, setRegister] = useState('');
  const [expression, setExpression] = useState(''), [pose, setPose] = useState(''), [action, setAction] = useState('');
  const source = shot.layers.find(row => row.id === layerId)?.source;
  const actor = source?.kind === 'character' && project.characters.find(row => row.id === source.characterId);
  const startMs = frameTimeMs(frame, project.fps);
  const attached = crowdMembers(shot, controllerId, startMs).some(row => row.id === layerId);
  const track = project.assets.find(row => row.id === audio && row.kind === 'audio');
  const duration = track?.kind === 'audio' && track.durationMs ? Math.round(track.durationMs) : length;
  const slots = actor ? characterAppearanceSlots(actor) : [];
  const parts = slots.flatMap(row => row.slot.kind === 'part' ?
    [<option value={row.slot.partId} key={row.slot.partId}>{row.label}</option>] : []);
  const original = slots.find(row => row.slot.kind === 'part' && row.slot.partId === partId);
  const fit = useFit(project, original?.assetId, image);
  const actions = shot.timelineEvents.filter(row => row.layerId === layerId && row.type === 'character-action');
  const act = () => run({ kind: 'guest', layerId, frame, ...(attached ? { controllerId } : {}),
    ...(partId && image ? { parts: [{ partId, assetId: image, fit: fit?.fit }] } : {}),
    ...(line ? { line: { text: line, startMs, endMs: startMs + duration, audioAssetId: audio || undefined } } : {}),
    ...(pose ? { mouth: { poseId: pose, startMs, endMs: startMs + duration } } : {}),
    expressionId: expression || undefined, actionEventId: action || undefined, registerAs: registerAs || undefined });
  return <details><summary>一人升配角</summary>
    <label>出场人<select value={layerId} onChange={e => {
      setLayerId(e.target.value); setPartId(''); setImage(''); setExpression(''); setPose(''); setAction('');
    }}><option value="">选择成员</option>{shot.layers.filter(row => row.source.kind === 'character')
        .map(row => <option key={row.id} value={row.id} disabled={row.locked}>{row.name}</option>)}</select></label>
    {actor && <>
      {parts.length > 0 && <><label>手型或部件<select value={partId} onChange={e => setPartId(e.target.value)}>
        <option value="">保留</option>{parts}</select></label>
        {partId && <label>换用图片<select value={image} onChange={e => setImage(e.target.value)}>
          <option value="">选择图片</option>{project.assets.filter(row => row.kind === 'image')
            .map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}</>}
      {!!actor.expressions?.length && <label>表情<select value={expression} onChange={e => setExpression(e.target.value)}>
        <option value="">保留</option>{actor.expressions.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}
      {!!actor.mouthPoseSet?.poses.length && <label>口型<select value={pose} onChange={e => setPose(e.target.value)}>
        <option value="">沿用</option>{actor.mouthPoseSet.poses.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}
      {!!actions.length && <label>独立动作<select value={action} onChange={e => setAction(e.target.value)}>
        <option value="">沿用</option>{actions.map(row => <option key={row.id} value={row.id}>{row.startMs} ms</option>)}</select></label>}
      <label>台词<input value={line} onChange={e => setLine(e.target.value)} /></label>
      {line && <label>已有配音<select value={audio} onChange={e => setAudio(e.target.value)}><option value="">无</option>
        {project.assets.filter(row => row.kind === 'audio').map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}
      {(line || pose) && <label>时长（毫秒）<input type="number" min={1} value={duration} disabled={!!track}
        onChange={e => setLength(+e.target.value)} /></label>}
      <label>登记造型<input value={registerAs} placeholder="留空仅本次" onChange={e => setRegister(e.target.value)} /></label>
      <Button variant="secondary" disabled={!!partId && (!image || !fit)} onClick={act}>试演配角</Button>
    </>}
  </details>;
}
