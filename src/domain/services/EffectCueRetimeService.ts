import { effectDriverTime, EffectRetimeAudioPolicySchema, normalizeEffectCues, type EffectRetimeAudioPolicy } from '../models/effectCue';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { followEffectCues, setEffectCueAudioTiming, setEffectMarker } from './EffectCueService';
import { retimeGeneratedPropCatch } from './PropHandoffService';
import { TimelineEventBatchService } from './TimelineEventBatchService';

type RetimeItem = { kind: 'layer' | 'event' | 'audio' | 'parent-key' | 'camera-key' | 'contact'; id?: string;
  label: string; beforeMs?: number; afterMs?: number };
const events = new TimelineEventBatchService();
const findLayer = (shot: Shot, id: string) => shot.layers.find(row => row.id === id);
const findEvent = (shot: Shot, id: string) => shot.timelineEvents.find(row => row.id === id);
const findClip = (shot: Shot, id: string) => shot.audioClips.find(row => row.id === id);

/** Reposition one already-bound event or ordinary cue marker and its formal followers. No new assets/events are created. */
function planNativeCueRetime(project: Project, shotId: string, cueId: string, targetTimeMs: number, fixedCamera = false) {
  const before = project.shots.find(row => row.id === shotId);
  const cue = before?.effectCues?.find(row => row.id === cueId);
  const fromMs = before && cue && effectDriverTime(before, cue.driver);
  if (!before || !cue || fromMs === undefined) throw new Error('找不到仍有效的接戏关联。');
  const result = { cueId, driver: cue.driver, fromMs, toMs: targetTimeMs };
  const conflicts: string[] = [];
  const fixed: RetimeItem[] = [];
  const following: RetimeItem[] = [];
  const receipt = { ...result, fixed, following, conflicts };
  try {
    assertShotEditable(project, shotId);
    if (!Number.isSafeInteger(targetTimeMs) || targetTimeMs < 0 || targetTimeMs > before.durationMs)
      throw new Error('目标须位于本镜头内。');
    if (fromMs !== cue.lastDriverMs) throw new Error('原关联时钟已变化，请先核对接点和关联。');
    if (before.effectCues?.some(other => other.id !== cue.id &&
        other.driver.kind === cue.driver.kind && other.driver.id === cue.driver.id))
      throw new Error('同一接点还有另一条关联；请先分别整理关联再局部移动。');
    const driverEvent = cue.driver.kind === 'event' ? findEvent(before, cue.driver.id) : undefined;
    const marker = cue.driver.kind === 'marker' ? before.timelineMarkers?.find(row => row.id === cue.driver.id) : undefined;
    if (!(driverEvent?.type === 'character-action' || driverEvent?.type === 'move' || marker && !marker.footContact))
      throw new Error('只支持已有接戏动作、位移动作或普通时间标记。');
    if (cue.dialogueIds?.length) throw new Error('此关联包含对白，请用对白联动编辑，避免移动整句。');

    const linkedEvents = new Set([...(driverEvent ? [driverEvent.id] : []), ...cue.eventIds]);
    const linkedLayers = new Set([...cue.layerIds, ...(cue.parentKeys?.map(row => row.layerId) ?? [])]);
    if (before.dialogueAnchors?.some(anchor => anchor.target.kind === 'event' && linkedEvents.has(anchor.target.eventId) ||
        anchor.target.kind === 'motion' && linkedLayers.has(anchor.target.layerId))) {
      throw new Error('选定接点关联了对白锚点；未移动整句或手修。');
    }
    if (before.camera?.keys.some(key => cue.cameraKeyTimes?.includes(key.timeMs) && key.dialogueAnchorId))
      throw new Error('关联运镜已绑定对白锚点，请用对白联动编辑。');
    if ([...linkedEvents].some(id => {
      const event = findEvent(before, id);
      const owner = event && findLayer(before, event.layerId);
      return !owner || owner.locked;
    }) ||
        [...linkedLayers].some(id => !findLayer(before, id) || findLayer(before, id)!.locked)) {
      throw new Error('关联中有锁定或已移除的动作／图层。');
    }
    const contactOwners = [...linkedLayers].flatMap(id => {
      const layer = findLayer(before, id);
      return layer?.contactPasses?.length ? [layer] : [];
    });
    const catchOwner = contactOwners.length === 1 && contactOwners[0]!.contactPasses?.length === 1 &&
      contactOwners[0]!.contactPasses[0]!.kind === 'catch' ? contactOwners[0] : undefined;
    if (contactOwners.length && (!catchOwner || !marker || !cue.layerIds.includes(catchOwner.id) ||
      cue.parentKeys?.some(key => key.layerId === catchOwner.id) ||
      [...linkedEvents].some(id => findEvent(before, id)?.layerId === catchOwner.id) ||
      before.effectCues?.some(other => other.id !== cue.id && (other.parentKeys?.some(key => key.layerId === catchOwner.id) ||
        other.layerIds.includes(catchOwner.id)))))
      throw new Error('此图层已有独立接触过程或重叠关联；仅可重排明确绑定本地生成接住的标记。');
    const lockedAudio = new Set(cue.lockedAudioClipIds);
    for (const id of cue.audioClipIds) {
      const clip = findClip(before, id);
      if (!clip) throw new Error('一段关联声音已找不到。');
      if (lockedAudio.has(id)) fixed.push({ kind: 'audio', id, label: clip.name, beforeMs: clip.startMs, afterMs: clip.startMs });
      else if (clip.role === 'dialogue' || before.dialogues.some(line => line.audioClipId === id))
        throw new Error('关联中有正式对白声音，请先保留或解除其联动。');
    }
    if (targetTimeMs === fromMs) return { project, receipt: { ...receipt, changed: false } };
    const deltaMs = targetTimeMs - fromMs;
    const edit = { shotId, eventIds: [...linkedEvents], edit: { action: 'shift', deltaMs } as const, boundaryMode: 'reject' as const };
    // Validate simultaneous real intervals through the native Timeline. Its
    // settled placements are kept by followEffectCues, not applied twice.
    const native = linkedEvents.size > 0 ? events.plan(project, edit) : undefined;
    if (native && (native.skipped.length || native.effectiveDeltaMs !== deltaMs))
      throw new Error(native.skipped[0]?.reason ?? '关联动作无法精确移到指定时点。');
    const shifted = native ? events.apply(project, edit) : project;
    const moved = marker ? setEffectMarker(shifted, shotId, { id: marker.id, name: marker.name, timeMs: targetTimeMs }).project : shifted;
    // Some native planners reparse the whole Project. Keep the original
    // references for other Shots/definitions so settlement cannot touch them.
    const movedShot = moved.shots.find(row => row.id === shotId)!;
    const settled = followEffectCues(project, { ...project, updatedAt: moved.updatedAt,
      shots: project.shots.map(row => row.id === shotId ? movedShot : row) },
      catchOwner && { shotId, cueId, propId: catchOwner.id }, fixedCamera ? { shotId, cueId } : undefined);
    const contact = catchOwner ? retimeGeneratedPropCatch(settled, shotId, catchOwner.id, fromMs, targetTimeMs) : undefined;
    const candidate = ProjectSchema.parse(contact?.project ?? settled);
    const after = candidate.shots.find(row => row.id === shotId)!;
    const next = after.effectCues?.find(row => row.id === cueId);
    if (!next || next.lastDriverMs !== targetTimeMs || effectDriverTime(after, next.driver) !== targetTimeMs ||
        stableReceiptJson(before.effectCues?.filter(row => row.id !== cueId)) !==
        stableReceiptJson(after.effectCues?.filter(row => row.id !== cueId))) {
      throw new Error('接点未到指定位置，或另一条关联也会变化；本次未移动。');
    }

    if (native?.entries.some(entry => {
      const settledEvent = findEvent(after, entry.eventId);
      return !settledEvent || settledEvent.startMs !== entry.nextStartMs || settledEvent.endMs !== entry.nextEndMs;
    })) throw new Error('关联动作未保留已核验的时段；本次未移动。');

    const rows: RetimeItem[] = [];
    for (const id of cue.layerIds) {
      const prior = findLayer(before, id)!, updated = findLayer(after, id);
      if (contact && id === catchOwner?.id) {
        rows.push({ kind: 'contact', id, label: prior.name + '（重算飞行末段与接手）', beforeMs: fromMs, afterMs: targetTimeMs });
        rows.push({ kind: 'contact', id, label: prior.name + '（保持握持时长）',
          beforeMs: prior.contactPasses![0]!.endMs, afterMs: updated!.contactPasses![0]!.endMs });
        continue;
      }
      if (!updated || prior.shotMotion?.tracks.some((track, index) =>
        track.keys.length !== updated.shotMotion?.tracks[index]?.keys.length))
        throw new Error('关联的图层关键帧将重叠；请调整目标位置。');
      const entry = { kind: 'layer' as const, id, label: prior.name, beforeMs: prior.startTimeMs, afterMs: updated.startTimeMs };
      const hasMovedKeys = prior.shotMotion?.tracks.some((track, i) => track.keys.some((key, j) =>
        key.timeMs !== updated.shotMotion?.tracks[i]?.keys[j]?.timeMs));
      const hasMovedEvent = cue.eventIds.some(eventId => findEvent(before, eventId)?.layerId === id);
      if (prior.startTimeMs !== updated.startTimeMs || hasMovedKeys || hasMovedEvent || cue.parentKeys?.some(key => key.layerId === id)) {
        rows.push(entry);
      } else fixed.push(entry);
    }
    for (const id of cue.eventIds) {
      const prior = findEvent(before, id)!, updated = findEvent(after, id);
      if (!updated) throw new Error('关联动作将丢失；本次未移动。');
      rows.push({ kind: 'event', id, label: findLayer(before, prior.layerId)?.name ?? '关联动作',
        beforeMs: prior.startMs, afterMs: updated.startMs });
    }
    for (const id of cue.audioClipIds) {
      const prior = findClip(before, id)!, updated = findClip(after, id);
      if (!updated || updated.startMs !== prior.startMs + (lockedAudio.has(id) ? 0 : deltaMs) ||
          updated.endMs !== prior.endMs + (lockedAudio.has(id) ? 0 : deltaMs)) {
        throw new Error('一段关联声音未能保持原有时差；本次未移动。');
      }
      if (!lockedAudio.has(id)) rows.push({ kind: 'audio', id, label: prior.name,
        beforeMs: prior.startMs, afterMs: updated.startMs });
    }
    for (const [index, key] of cue.parentKeys?.entries() ?? []) {
      const updated = next.parentKeys?.[index];
      if (!updated || updated.layerId !== key.layerId || !findLayer(after, key.layerId)?.parentKeys?.some(row => row.timeMs === updated.timeMs))
        throw new Error('关联的交接键无法在目标位置保留。');
      rows.push({ kind: 'parent-key', id: key.layerId, label: findLayer(before, key.layerId)!.name,
        beforeMs: key.timeMs, afterMs: updated.timeMs });
    }
    for (const [index, timeMs] of cue.cameraKeyTimes?.entries() ?? []) {
      const updated = next.cameraKeyTimes?.[index];
      if (updated === undefined || (fixedCamera && updated !== timeMs) || !after.camera?.keys.some(row => row.timeMs === updated))
        throw new Error('关联的运镜键无法在目标位置保留。');
      rows.push({ kind: 'camera-key', label: '运镜关键帧', beforeMs: timeMs, afterMs: updated });
    }
    if (contact && catchOwner) {
      const launchMs = catchOwner.contactPasses![0]!.startMs;
      fixed.push({ kind: 'contact', id: catchOwner.id, label: catchOwner.name + '（脱手起点）', beforeMs: launchMs, afterMs: launchMs });
    }
    following.push(...rows);
    return { project: candidate, receipt: { ...receipt, changed: true },
      ...(contact && { nativeCatchEvidence: { contactGapPx: contact.contactGapPx, maxHoldGapPx: contact.maxHoldGapPx } }) };
  } catch (cause) {
    conflicts.push(cause instanceof Error ? cause.message : '无法移动接点与关联内容。');
    return { project, receipt: { ...receipt, changed: false } };
  }
}


type AudioDecision = EffectRetimeAudioPolicy[number] & {
  label: string; beforeMs: number; afterMs: number; beforeOffsetMs: number; afterOffsetMs: number | null;
};
type Plan = { project: Project; nativeCatchEvidence?: { contactGapPx: number; maxHoldGapPx: number }; receipt: ReturnType<typeof planNativeCueRetime>['receipt'] & {
  audioDecisions?: AudioDecision[]; cueRetained?: boolean;
} };

/** Apply explicit track intentions to a private draft before native settlement.
 * A detached final follower stays temporarily locked until the selected cue
 * actually moves, then only that relationship is removed, never its audio. */
export function planEffectCueRetime(project: Project, shotId: string, cueId: string, targetTimeMs: number,
  audioPolicy?: EffectRetimeAudioPolicy, fixedCamera = false): Plan {
  if (!audioPolicy?.length) return planNativeCueRetime(project, shotId, cueId, targetTimeMs, fixedCamera);
  const before = project.shots.find(row => row.id === shotId);
  const cue = before?.effectCues?.find(row => row.id === cueId);
  const fromMs = before && cue && effectDriverTime(before, cue.driver);
  if (!before || !cue || fromMs === undefined) throw new Error('找不到仍有效的接戏关联。');
  const refused = (message: string): Plan => ({ project, receipt: { cueId, driver: cue.driver, fromMs,
    toMs: targetTimeMs, fixed: [], following: [], changed: false, conflicts: [message] } });
  try {
    const choices = EffectRetimeAudioPolicySchema.parse(audioPolicy);
    assertShotEditable(project, shotId);
    // The existing policy setter normalizes stale endpoints. Here that
    // would silently shrink the scope before native retime validates it.
    if (normalizeEffectCues(before).effectCues?.find(row => row.id === cueId) !== cue) {
      throw new Error('这条关联已有失效目标；重新核对关联后再移动。');
    }
    if (choices.some(({ clipId }) => !cue.audioClipIds.includes(clipId) || !findClip(before, clipId))) {
      throw new Error('只能选择此接点直接绑定的确切声音；不按同名或相近帧选取。');
    }
    let staged = project;
    for (const { clipId, mode } of choices) {
      staged = setEffectCueAudioTiming(staged, shotId, cueId, clipId, mode === 'detach' ? 'lock' : mode);
    }
    const settled = planNativeCueRetime(staged, shotId, cueId, targetTimeMs, fixedCamera);
    if (settled.receipt.conflicts.length) return { project, receipt: { ...settled.receipt, fixed: [], following: [] } };
    let patched = settled.project;
    for (const { clipId, mode } of choices) {
      if (mode === 'detach') patched = setEffectCueAudioTiming(patched, shotId, cueId, clipId, 'detach');
    }
    const after = patched.shots.find(row => row.id === shotId)!;
    const afterCue = after.effectCues?.find(row => row.id === cueId);
    const unrelated = (shot: Shot) => shot.effectCues?.filter(row => row.id !== cueId) ?? [];
    if (stableReceiptJson(unrelated(before)) !== stableReceiptJson(unrelated(after)) ||
        stableReceiptJson(before.audioClips.filter(row => !cue.audioClipIds.includes(row.id))) !==
          stableReceiptJson(after.audioClips.filter(row => !cue.audioClipIds.includes(row.id)))) {
      throw new Error('另一条关联或未指定的录音意外变化；未采用。');
    }
    const audioDecisions = choices.map(({ clipId, mode }) => {
      const prior = findClip(before, clipId)!, updated = findClip(after, clipId);
      const shift = mode === 'follow' ? targetTimeMs - fromMs : 0;
      if (!updated || updated.startMs !== prior.startMs + shift || updated.endMs !== prior.endMs + shift ||
          (mode === 'detach' ? afterCue?.audioClipIds.includes(clipId) :
            !afterCue?.audioClipIds.includes(clipId) || !!afterCue.lockedAudioClipIds?.includes(clipId) !== (mode === 'lock'))) {
        throw new Error('这段声音无法保留所选关系和原时差；未采用。');
      }
      return { clipId, mode, label: prior.name, beforeMs: prior.startMs, afterMs: updated.startMs,
        beforeOffsetMs: prior.startMs - fromMs, afterOffsetMs: mode === 'detach' ? null : updated.startMs - targetTimeMs };
    });
    const detached = new Set(audioDecisions.filter(row => row.mode === 'detach').map(row => row.clipId));
    const changed = staged !== project || settled.receipt.changed || patched !== settled.project;
    return { project: changed ? { ...project, updatedAt: patched.updatedAt,
      shots: project.shots.map(row => row.id === shotId ? after : row) } : project,
    ...(settled.nativeCatchEvidence && { nativeCatchEvidence: settled.nativeCatchEvidence }),
    receipt: { ...settled.receipt, changed, audioDecisions, cueRetained: !!afterCue,
      fixed: settled.receipt.fixed.filter(row => row.kind !== 'audio' || row.id === undefined || !detached.has(row.id)) } };
  } catch (cause) {
    return refused(cause instanceof Error ? cause.message : '无法核对声音联动。');
  }
}
