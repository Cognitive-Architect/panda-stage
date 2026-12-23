import { EnsemblePartnerReactionFields } from './EnsemblePartnerReactionFields';
import type { EnsemblePartnerReaction } from '../../domain/services/EnsemblePartnerReactionService';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { Project, Shot } from '../../domain';
import { contactHandBones } from '../../domain/character-semantic-slots';
import { resolveLayerCharacter } from '../../domain/selectors/layerCharacterAppearance';
import { effectDriverTime } from '../../domain/models/effectCue';
import type { DesktopRehearsalSchema } from '../../shared/desktop-automation-api';
import { Button } from '../ui';

type Action = z.infer<typeof DesktopRehearsalSchema>['action'];
type Run = (action: Action) => Promise<Record<string, unknown>>;
type Candidate = { id: string; version: number; label: string; changed: number; sharedImpact?: unknown; cameraFraming?: { keyTimeMs: number; coverage: string }; partnerEvidence?: { reactionStartMs: number; offsetMs: number; contact?: {frame:number; gapPx:number} } };

/** Two selected source beats, two explicit local cues; no old actor or sound copied. */
export function EnsembleRhythmRehearsalControls({ project, shot, revision, blocked, dispatch, release }: {
  project: Project; shot: Shot; revision: number; blocked: boolean;
  dispatch: (task: (run: Run) => Promise<void>) => void; release: (setId: string) => Promise<void>;
}) {
  const [recipeId, setRecipe] = useState('');
  const [dialogueId, setDialogue] = useState('');
  const [duration, setDuration] = useState(2000);
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const [anchor, setAnchor] = useState('');
  const [moving, setMoving] = useState('');
  const [cameraTime, setCameraTime] = useState('');
  const [cameraActor, setCameraActor] = useState('');
  const [seatStart, setSeatStart] = useState('');
  const [partner, setPartner] = useState<EnsemblePartnerReaction>();
  const [hand, setHand] = useState('');
  const [grip, setGrip] = useState('');
  const [approach, setApproach] = useState(0);
  const [contact, setContact] = useState(2);
  const [recovery, setRecovery] = useState(4);
  const [acceptDefinition, setAcceptDefinition] = useState(false);
  const [group, setGroup] = useState<{ id: string; candidates: Candidate[]; limitations: string[] }>();
  const [seen, setSeen] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const [notice, setNotice] = useState('');
  const [partial, setPartial] = useState<string>();
  const owner = useRef<{ id: string; release: typeof release } | undefined>(undefined);
  const alive = useRef(true);
  const registering = useRef(false);
  async function releaseOwned() {
    const current = owner.current; owner.current = undefined;
    if (!current) return;
    try { await current.release(current.id); }
    catch (error) { if (alive.current && !owner.current) owner.current = current; throw error; }
  }
  useEffect(() => { alive.current = true; return () => {
    alive.current = false; void releaseOwned().catch(() => undefined);
  }; }, []);
  const recipes = project.actionRecipes?.filter(row => (row.ensemble?.markers.length ?? 0) >= 2) ?? [];
  const marks = recipes.find(row => row.id === recipeId)?.ensemble?.markers ?? [];
  const from = marks.find(row => row.id === first), to = marks.find(row => row.id === second);
  const cues = shot.effectCues ?? [];
  const movingCues = cues.flatMap(cue => cue.driver.kind === 'event' ? shot.timelineEvents.flatMap(event =>
    event.id === cue.driver.id && event.type === 'character-action' ? [{ cue, event }] : []) : []);
  const selected = movingCues.find(row => row.cue.id === moving);
  const selectedLayer = shot.layers.find(row => row.id === selected?.event.layerId);
  const actor = selectedLayer && resolveLayerCharacter(project, selectedLayer);
  const seatPasses = selectedLayer?.contactPasses?.filter(row => row.kind === 'seat' && row.seatTiming &&
    row.startMs >= selected!.event.startMs && row.endMs <= selected!.event.endMs) ?? [];
  const seat = seatPasses.find(row => String(row.startMs) === seatStart);
  const hands = actor?.mode === 'adaptive-parts' ? contactHandBones(actor) : [];
  const gripMarks = shot.layers.filter(row => row.id !== selectedLayer?.id).flatMap(layer =>
    (layer.contactMarks ?? []).filter(mark => mark.kind === 'grip').map(mark => ({ layer, mark, key: layer.id + ':' + mark.id })));
  const selectedGrip = gripMarks.find(row => row.key === grip);
  const validGrip = !hand && !grip || hands.some(bone => bone.id === hand) && !!selectedGrip &&
    [approach, contact, recovery].every(value => Number.isInteger(value) && value >= 0 && value <= 120) &&
    approach < contact && contact < recovery;
  const cameraKeys = shot.camera?.mode === 'manual' && !shot.camera.overrides?.length ? shot.camera.keys.filter(key =>
    !key.dialogueAnchorId && key.timeMs < shot.durationMs && !cues.some(cue => cue.cameraKeyTimes?.includes(key.timeMs))) : [];
  const cameraActors = shot.layers.filter(row => row.source.kind === 'character');
  const validFraming = !cameraTime && !cameraActor || cameraKeys.some(row => String(row.timeMs) === cameraTime) &&
    cameraActors.some(row => row.id === cameraActor);
  const ready = !!from && !!to && from.offsetMs < to.offsetMs && Number.isInteger(duration) && duration > to.offsetMs &&
    duration <= 3_600_000 && !!dialogueId && !!anchor && anchor !== moving && !!selected && validGrip && validFraming && (!seatStart || !!seat) &&
    (!partner || !partner.contact || !!partner.contact.actorPartId && !!partner.contact.partnerPartId &&
      Number.isSafeInteger(partner.contact.offsetFrames) && partner.contact.offsetFrames >= 0 && partner.contact.offsetFrames <= 120);
  if (!recipes.length || !movingCues.length) return null;
  return <details><summary>新演员只借相邻节奏 · 带声试演</summary>
    {!group ? <fieldset disabled={blocked}>
      <p>固定第一个本镜接点，仅移动第二个本镜已有动作及其已绑定声音；不复制旧造型、关节、配音、机位。可明确选新演员手骨与道具握点重算，未知接触仍不改。</p>
      <label>已保存节奏配方<select value={recipeId} onChange={e => { setRecipe(e.target.value); setFirst(''); setSecond(''); }}>
        <option value="">选择配方</option>{recipes.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      <label>旧片段长度（ms）<input type="number" min={1} max={3_600_000} value={duration} onChange={e => setDuration(e.target.valueAsNumber)}/></label>
      <label>新对白<select value={dialogueId} onChange={e => setDialogue(e.target.value)}><option value="">选择新对白</option>
        {shot.dialogues.map(row => <option key={row.id} value={row.id}>{row.text}</option>)}</select></label>
      <label>原第一节拍<select value={first} onChange={e => setFirst(e.target.value)}><option value="">选择</option>
        {marks.map(row => <option key={row.id} value={row.id}>{row.label} · {row.offsetMs} ms</option>)}</select></label>
      <label>原第二节拍<select value={second} onChange={e => setSecond(e.target.value)}><option value="">选择</option>
        {marks.map(row => <option key={row.id} value={row.id}>{row.label} · {row.offsetMs} ms</option>)}</select></label>
      <label>本镜固定第一接点<select value={anchor} onChange={e => setAnchor(e.target.value)}><option value="">选择已绑定接点</option>
        {cues.map(row => <option key={row.id} value={row.id}>{row.name} · {effectDriverTime(shot, row.driver)} ms</option>)}</select></label>
      <label>新演员第二接点<select value={moving} onChange={e => { setMoving(e.target.value); setHand(''); setGrip(''); setSeatStart(''); setPartner(undefined); }}><option value="">选择已有动作关联</option>
        {movingCues.map(({ cue, event }) => <option key={cue.id} value={cue.id}>{cue.name} · {shot.layers.find(row => row.id === event.layerId)?.name}</option>)}</select></label>
      {seatPasses.length > 0 && <label>随节奏重算入座<select value={seatStart} onChange={e => setSeatStart(e.target.value)}>
        <option value="">不选入座段</option>{seatPasses.map(row => <option key={row.startMs} value={row.startMs}>
          {shot.layers.find(layer => layer.id === row.seatTiming!.seatLayerId)?.name} · {row.startMs}–{row.endMs} ms
        </option>)}</select></label>}
      {!!selectedLayer?.contactPasses?.some(row => row.kind === 'seat' && !row.seatTiming) &&
        <p>旧入座段没有明确的支撑依据；请先在落座与抽椅反应工作台重新检查并写入。</p>}
      {hands.length > 0 && gripMarks.length > 0 && <>
        <label>重算新演员手骨<select value={hand} onChange={e => { setHand(e.target.value); if (!e.target.value) setGrip(''); }}>
          <option value="">不重算握点</option>{hands.map(row => <option key={row.id} value={row.id}>{row.name ?? row.semanticSlot}</option>)}</select></label>
        {hand && <>
          <label>新戏道具握点<select value={grip} onChange={e => setGrip(e.target.value)}><option value="">选择明确握点</option>
            {gripMarks.map(row => <option key={row.key} value={row.key}>{row.layer.name} · {row.mark.name}</option>)}</select></label>
          <label>自新动作起点接近帧<input type="number" min={0} max={120} value={approach} onChange={e => setApproach(e.target.valueAsNumber)}/></label>
          <label>自新动作起点握点帧<input type="number" min={1} max={120} value={contact} onChange={e => setContact(e.target.valueAsNumber)}/></label>
          <label>自新动作起点恢复帧<input type="number" min={2} max={120} value={recovery} onChange={e => setRecovery(e.target.valueAsNumber)}/></label>
        </>}
      </>}
      {cameraKeys.length > 0 && <label>重算本镜机位帧<select value={cameraTime} onChange={e => {
        setCameraTime(e.target.value); if (!e.target.value) setCameraActor('');
      }}><option value="">保留原机位</option>{cameraKeys.map(row => <option key={row.timeMs} value={row.timeMs}>{row.timeMs} ms</option>)}</select></label>}
      {cameraTime && <label>构图居中演员<select value={cameraActor} onChange={e => setCameraActor(e.target.value)}>
        <option value="">明确选演员</option>{cameraActors.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}
      {cameraTime && <small>仅按本版动作覆盖的所选机位帧重算演员几何中心；倍率、旋转和其他机位键保留。</small>}
      <EnsemblePartnerReactionFields project={project} shot={shot} actorEventId={selected?.event.id} value={partner} onChange={setPartner}/>
      <Button disabled={!ready} onClick={() => dispatch(async run => {
        if (!alive.current || registering.current || owner.current) return;
        registering.current = true;
        try {
          const result = await run({ kind: 'ensemble-rhythm-start', expectedRevision: revision, shotId: shot.id,
            selection: { recipeId, targetDialogueId: dialogueId, sourceDurationMs: duration, markerIds: [first, second],
              lockedIntervals: [{ fromMarkerId: first, toMarkerId: second }] }, anchorCueId: anchor, movingCueId: moving, actorEventId: selected!.event.id,
            ...(cameraTime && cameraActor && { cameraFraming: { layerId: cameraActor, keyTimeMs: Number(cameraTime) } }),
            ...(seat && { seatStartMs: seat.startMs }),
            ...(partner && { partner }),
            ...(hand && selectedGrip && { grip: { handBoneId: hand, targetLayerId: selectedGrip.layer.id, gripMarkId: selectedGrip.mark.id,
              approachOffsetFrames: approach, contactOffsetFrames: contact, recoveryOffsetFrames: recovery } }) });
          const id = String(result.setId);
          if (!alive.current) { await release(id); return; }
          owner.current = { id, release }; setGroup({ id, candidates: result.candidates as Candidate[], limitations: result.limitations as string[] }); setSeen([]); setAcceptDefinition(false);
        } finally { registering.current = false; }
      })}>建立原版／适配版／保帧距版</Button>
    </fieldset> : <>
      {group.limitations.map(row => <p key={row}>{row}</p>)}
      {group.candidates.some(row => row.sharedImpact) && <label><input type="checkbox" checked={acceptDefinition}
        onChange={e => setAcceptDefinition(e.target.checked)}/>同意新增当前实例专用握点动作定义，不改变已有角色动作</label>}
      <label>采纳理由<input value={note} maxLength={160} onChange={e => setNote(e.target.value)}/></label>
      {group.candidates.map(row => <div key={row.id}><span>{row.label}</span>
        {row.cameraFraming && <small>{row.cameraFraming.keyTimeMs} ms · 已核对演员几何中心，仍需看片</small>}
        {row.partnerEvidence && <p>同伴反应 {row.partnerEvidence.reactionStartMs} ms · {row.partnerEvidence.offsetMs} ms 相对新演员
          {row.partnerEvidence.contact && <> · F{row.partnerEvidence.contact.frame} 标点距离 {row.partnerEvidence.contact.gapPx.toFixed(1)} px</>}</p>}
        <Button disabled={blocked} variant="secondary" onClick={() => dispatch(async run => {
          const result = await run({ kind: 'preview', setId: group.id, candidateId: row.id, shotId: shot.id,
            currentCandidate: { revision, version: row.version } });
          if (result.status === 'previewed') { setSeen(old => [...old, row.id]); setPartial(undefined); }
        })}>原速带声回看</Button>
        {row.changed > 0 && <Button disabled={blocked || !seen.includes(row.id) || !note.trim() || !!row.sharedImpact && !acceptDefinition} onClick={() => dispatch(async run => {
          const result = await run({ kind: 'confirm', setId: group.id, candidateId: row.id, expectedRevision: revision, directorNote: note,
            ...(row.sharedImpact && acceptDefinition ? { authorizeSharedImpact: true } : {}),
            ...(partial === row.id && { acceptPartialMedia: true }) });
          if (result.status === 'retention-incomplete') { setPartial(row.id); setNotice('历史媒体不完整，需明确接受缺件后才采纳。'); return; }
          if (result.status !== 'confirmed') { setNotice(String(result.message ?? '本次未采纳')); return; }
          await releaseOwned(); if (alive.current) setGroup(undefined);
        })}>{partial === row.id ? '接受缺件并采纳' : '采纳此版'}</Button>}
      </div>)}
      <Button disabled={blocked} variant="secondary" onClick={() => dispatch(async () => {
        await releaseOwned(); if (!alive.current) return; setGroup(undefined); setPartial(undefined); setNotice('');
      })}>全部不要，保留原戏</Button>
    </>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
