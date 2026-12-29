import type { ContactPass, Layer } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';

const positionAxes = ['transform.offsetX', 'transform.offsetY'] as const;
type Axis = typeof positionAxes[number];
type Timed = { timeMs: number };
type KeyDelta<K> = { timeMs: number; before?: K; after?: K };

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const conflict = () => new Error('上次生成的接触键或末端锁已手修、移动或锁定；保留现有编排，请另建候选或明确移除冲突。');
const sourceShot = (project: Project, id: string) => project.shots.find(row => row.id === id)!;
const writeShot = (project: Project, shot: Shot, update: (layer: Layer) => Layer) =>
  ({ ...project, shots: project.shots.map(row => row.id === shot.id ? { ...row, layers: row.layers.map(update) } : row) });

function delta<K extends Timed>(oldKeys: readonly K[] = [], keys: readonly K[] = []): KeyDelta<K>[] {
  const before = new Map(oldKeys.map(row => [row.timeMs, row])), after = new Map(keys.map(row => [row.timeMs, row]));
  return [...new Set([...before.keys(), ...after.keys()])].flatMap(timeMs => {
    const old = before.get(timeMs), next = after.get(timeMs);
    return same(old, next) ? [] : [{ timeMs, before: old, after: next }];
  });
}

function restoreKeys<K extends Timed>(keys: readonly K[] = [], removed: readonly KeyDelta<K>[]) {
  const current = new Map(keys.map(row => [row.timeMs, row]));
  for (const { timeMs, before, after } of removed) {
    if (!same(current.get(timeMs), after)) throw conflict();
    if (before) current.set(timeMs, before);
    else current.delete(timeMs);
  }
  return [...current.values()].sort((a, b) => a.timeMs - b.timeMs);
}

const positionTrack = (layer: Layer, axis: Axis) =>
  layer.shotMotion?.tracks.find(track => track.target.kind === 'layer' && track.target.layerId === layer.id && track.property === axis);

type Address = Pick<ContactPass, 'kind' | 'shotId' | 'layerId' | 'startMs' | 'endMs'>;
function verifyGeneratedContactPass(project: Project, address: Address) {
  const shot = sourceShot(project, address.shotId);
  const owner = shot.layers.find(layer => layer.id === address.layerId)!;
  const passes = owner.contactPasses?.filter(pass => pass.kind === address.kind &&
    pass.startMs < address.endMs && address.startMs < pass.endMs) ?? [];
  if (!passes.length) return;
  if (passes.length !== 1) throw conflict();
  const pass = passes[0]!;
  if (pass.shotId !== shot.id || pass.layerId !== owner.id || owner.locked) throw conflict();
  const locks = new Map<string, NonNullable<Layer['endEffectorLocks']>>();
  for (const item of pass.locks) {
    const layer = shot.layers.find(row => row.id === item.layerId);
    const current = layer?.endEffectorLocks?.find(row => row.id === item.value.id);
    if (!layer || layer.locked || !same(current, item.value)) throw conflict();
    locks.set(item.layerId, [...(locks.get(item.layerId) ?? []), item.value]);
  }
  const parentKeys = restoreKeys(owner.parentKeys, pass.parents);
  if (pass.lean) {
    const actor = shot.layers.find(row => row.id === pass.lean!.layerId);
    if (!actor || actor.locked || actor.id !== pass.handoffTiming?.second.actorId ||
      !pass.lean.tracks.every(track => track.target.layerId === actor.id &&
        ((track.target.kind === 'character-bone' && positionAxes.some(axis => axis === track.property)) ||
         (track.target.kind === 'character-part' && track.property === 'transform.rotationDeg')) &&
        actor.shotMotion?.tracks.some(current => same(current, track)))) throw conflict();
  }
  const restoredPosition = new Map(pass.positions.map(({ property, keys }) =>
    [property, restoreKeys(positionTrack(owner, property)?.keys, keys)]));
  const tracks = owner.shotMotion?.tracks.flatMap(track => {
    if (track.target.kind !== 'layer' || track.target.layerId !== owner.id ||
      (track.property !== 'transform.offsetX' && track.property !== 'transform.offsetY')) return [track];
    const restored = restoredPosition.get(track.property);
    return restored ? restored.length ? [{ ...track, keys: restored }] : [] : [track];
  });
  // If a whole authored track disappeared, its exact generated keys are no
  // longer present; restoreKeys has already refused that stale receipt.
  return { shot, owner, pass, locks, parentKeys, tracks };
}

/** A cheap explicit object receipt check reuses the exact restoration guards
 * without re-parsing or constructing a revised Project during a read. */
export function hasCurrentGeneratedContactPass(project: Project, address: Address) {
  try { return verifyGeneratedContactPass(project, address) !== undefined; } catch { return false; }
}

export function clearGeneratedContactPass(project: Project, address: Address): Project {
  const proof = verifyGeneratedContactPass(project, address);
  if (!proof) return project;
  const { shot, owner, pass, locks, parentKeys, tracks } = proof;
  const remaining = owner.contactPasses!.filter(item => item !== pass);
  return ProjectSchema.parse(writeShot(project, shot, layer => {
    const removedLocks = locks.get(layer.id);
    const endEffectorLocks = removedLocks ? layer.endEffectorLocks!.filter(row => !removedLocks.some(item => item.id === row.id)) : undefined;
    const prepared = endEffectorLocks ? { ...layer, endEffectorLocks: endEffectorLocks.length ? endEffectorLocks : undefined } : layer;
    if (pass.lean?.layerId === layer.id && layer.shotMotion) {
      const kept = layer.shotMotion.tracks.filter(track => !pass.lean!.tracks.some(row => same(row, track)));
      return { ...prepared, shotMotion: pass.lean.createdMotion && !kept.length ? undefined : { ...layer.shotMotion, tracks: kept } };
    }
    return layer.id === owner.id ? {
      ...prepared, parentKeys: parentKeys.length ? parentKeys : undefined,
      ...(owner.shotMotion && { shotMotion: pass.createdMotion && !tracks?.length ? undefined : { ...owner.shotMotion, tracks: tracks! } }),
      contactPasses: remaining.length ? remaining : undefined,
    } : prepared;
  }));
}

export function recordGeneratedContactPass(before: Project, after: Project, address: Address &
  Pick<Partial<ContactPass>, 'handoffLink' | 'handoffSource' | 'handoffTiming' | 'catchTiming' | 'seatTiming' | 'lean'>): Project {
  const first = sourceShot(before, address.shotId), last = sourceShot(after, address.shotId);
  const old = first.layers.find(layer => layer.id === address.layerId)!;
  const owner = last.layers.find(layer => layer.id === address.layerId)!;
  const parents = delta(old.parentKeys, owner.parentKeys);
  const positions = positionAxes.flatMap(property => {
    const keys = delta(positionTrack(old, property)?.keys, positionTrack(owner, property)?.keys);
    return keys.length ? [{ property, keys }] : [];
  });
  const locks = last.layers.flatMap(layer => {
    const originals = new Set(first.layers.find(row => row.id === layer.id)?.endEffectorLocks?.map(lock => lock.id));
    return (layer.endEffectorLocks ?? []).filter(lock => !originals.has(lock.id)).map(value => ({ layerId: layer.id, value }));
  });
  const passes = owner.contactPasses ?? [];
  if (passes.length >= 24) throw new Error('此图层的接触编排记录已满；请将接触分镜。');
  return ProjectSchema.parse(writeShot(after, last, layer => layer.id === owner.id ? {
    ...layer, contactPasses: [...passes, { ...address, parents, positions, locks, createdMotion: !old.shotMotion && Boolean(owner.shotMotion) }],
  } : layer));
}
