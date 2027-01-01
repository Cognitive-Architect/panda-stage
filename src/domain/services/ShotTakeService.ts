import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import { ShotSchema, type Shot } from '../models/shot';
import { ShotTakeActionSchema, ShotTakeSetSchema, type ShotTakeAction, type ShotTakeSet } from '../models/shotTake';
import { readShotTake, shotTakeOverrides } from './RehearsalChanges';
import { recordingPermission } from '../models/eventSound';
import { readImageSourceEvidence } from './PartSourceEvidenceService';

export function listShotTakes(project: Project, shotId: string) {
  const set = project.shotTakes?.find(item => item.shotId === shotId);
  return set?.takes.map(({ id, name }) => ({ id, name, active: set.activeId === id }));
}

/** Keep one live Shot. Rebase the saved differences in the same transaction
 * that changed it so undo and a file round-trip always agree. */
function rebase(set: ShotTakeSet, before: Shot, next: Shot, activeId: string) {
  return ShotTakeSetSchema.parse({ ...set, activeId, takes: set.takes.map(take => ({
    ...take, overrides: take.id === activeId ? [] :
      shotTakeOverrides(next, readShotTake(before, take.overrides)),
  })) });
}

export function preserveShotTakes(previous: Project, next: Project): Project {
  if (!previous.shotTakes?.length || !next.shotTakes?.length) return next;
  let changed = false;
  const sets = next.shotTakes.flatMap(set => {
    const shot = next.shots.find(s => s.id === set.shotId);
    if (!shot) { changed = true; return []; }
    const before = previous.shots.find(s => s.id === set.shotId);
    const prior = previous.shotTakes?.find(s => s.shotId === set.shotId);
    if (!before || before === shot || prior?.activeId !== set.activeId) return [set];
    changed = true;
    return [rebase(set, before, shot, set.activeId)];
  });
  return changed ? { ...next, shotTakes: sets } : next;
}

/** Batch trials can fork several sets before one validated editor commit. */
export function forkShotTakeSet(shot: Shot, stored: ShotTakeSet | undefined, name: string,
  createId: () => string = () => crypto.randomUUID()): ShotTakeSet {
  if (shot.sharedSceneLink) throw new Error('请先将共享场景转为独立镜头。');
  const activeId = createId();
  const takes = stored?.takes ?? [{ id: createId(), name: name === '原版' ? '原版 1' : '原版', overrides: [] }];
  if (takes.some(item => item.name === name)) throw new Error('已有同名方案，请换一个名称。');
  return { shotId: shot.id, activeId, takes: [...takes, { id: activeId, name, overrides: [] }] };
}

export function editShotTake(project: Project, shotId: string, input: ShotTakeAction,
  createId: () => string = () => crypto.randomUUID()): Project {
  assertShotEditable(project, shotId);
  const action = ShotTakeActionSchema.parse(input);
  const shot = project.shots.find(s => s.id === shotId);
  if (!shot) throw new Error('找不到目标镜头。');
  const sets = project.shotTakes ?? [];
  const stored = sets.find(item => item.shotId === shotId);
  let next = shot;
  let set: ShotTakeSet;
  if (action.kind === 'fork') {
    set = forkShotTakeSet(shot, stored, action.name, createId);
  } else {
    const target = stored?.takes.find(item => item.id === action.takeId);
    if (!stored || !target) throw new Error('方案已不存在，请刷新镜头。');
    if (action.kind === 'rename') {
      if (target.name === action.name) return project;
      if (stored.takes.some(item => item.name === action.name)) throw new Error('已有同名方案，请换一个名称。');
      set = { ...stored, takes: stored.takes.map(t => t === target ? { ...t, name: action.name } : t) };
    } else if (action.kind === 'delete') {
      if (target.id === stored.activeId) throw new Error('请先切换到要保留的方案。');
      set = { ...stored, takes: stored.takes.filter(t => t !== target) };
    } else {
      if (stored.activeId === target.id) return project;
      for (const sound of target.mix?.sounds ?? []) {
        const asset = project.assets.find(a => a.id === sound.id);
        if (asset?.kind !== 'audio' || asset.sha256 !== sound.version) throw Error('混搭原声已变化，请重新试演。');
        if (recordingPermission(project,asset) === 'restricted') throw Error('录音已限制工程使用，请换一份。');
      }
      for (const image of [...(target.mix?.images ?? []), ...(target.environment?.images ?? [])]) {
        const asset = project.assets.find(a => a.id === image.id && a.kind === 'image');
        if (!asset || asset.sha256 !== image.version) throw Error(target.environment ? '布景来源已变化，请重新试演。' : '混搭来源已变化，请重新试演。');
        if (readImageSourceEvidence(project, image.id, 'project-use').status === 'restricted')
          throw Error('“' + asset.name + '”已限制工程使用，请换源。');
        if ('graded' in image && image.graded && readImageSourceEvidence(project, image.id, 'adaptation').status === 'restricted')
          throw Error('“' + asset.name + '”已限制改编，请换源。');
      }
      if (shot.sharedSceneLink) throw new Error('请先将共享场景转为独立镜头。');
      try {
        next = ShotSchema.parse(readShotTake(shot, target.overrides));
        set = rebase(stored, shot, next, target.id);
      } catch { throw new Error('此方案的镜头内容已失效，请核对引用。'); }
      for (const layer of shot.layers) {
        if (!layer.locked) continue;
        const actions = (s: typeof shot) => s.timelineEvents.filter(e => 'layerId' in e && e.layerId === layer.id);
        if (JSON.stringify(next.layers.find(l => l.id === layer.id)) !== JSON.stringify(layer) ||
          JSON.stringify(actions(shot)) !== JSON.stringify(actions(next))) {
          throw new Error('方案会改变已锁定的图层“' + layer.name + '”，请先解除图层锁定。');
        }
      }
    }
  }
  const result = ProjectSchema.safeParse({ ...project, shots: project.shots.map(s => s === shot ? next : s),
    shotTakes: stored ? sets.map(s => s === stored ? set : s) : [...sets, set] });
  if (!result.success) throw new Error('方案中的素材、角色或动作已变化，请核对引用。');
  return result.data;
}
