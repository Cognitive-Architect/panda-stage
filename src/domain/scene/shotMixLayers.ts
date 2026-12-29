import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import type { ShotMixInput, ShotMixLock, ShotMixScope } from '../models/shotMix';
import { frameTimeMs } from '../timeline/frame-grid';
import { stableReceiptJson } from './stable-receipt-json';

export const mixLabels = { identity: '身份', look: '造型', place: '位置', acting: '表演', part: '部件', actor: '整人', shot: '整镜' };
const phrases = { identity: /身份|演员|角色本人/, look: /衣[着服装]|造型|外观|服装/, place: /位置|站位|朝向|坐标/,
  acting: /表演|动作|演法|神态/, part: /部件|零件|手腕|左手|右手/, actor: /整人|整个[人角]|全身|全部角色/,
  shot: /整镜|整[个段场]?镜头|全镜/ };
type BoundLock = Omit<ShotMixLock, 'scope'> & { scope: ShotMixScope };

export function partsForMix(project: Project, layer?: Layer) {
  if (layer?.source.kind !== 'character') return [];
  const { characterId } = layer.source;
  const c = project.characters.find(actor => actor.id === characterId);
  return c?.mode === 'adaptive-parts' ? c.parts : [];
}

/** A spoken director instruction is bound to an actual selection. Never
 * silently guess among cast members or parts with the same display name. */
export function resolveMixLocks(project: Project, shot: Shot, locks: ShotMixLock[]) {
  return locks.flatMap<BoundLock>(lock => {
    const words = lock.text ?? '';
    const scopes = lock.scope ? [lock.scope] : (Object.keys(phrases) as ShotMixScope[]).filter(key => phrases[key].test(words));
    if (!scopes.length || /解锁|取消|不要锁|别锁|不锁/.test(words)) throw Error('请明确要锁定的项目。');
    if (lock.fromFrame !== undefined || lock.untilFrame !== undefined) {
      if (lock.fromFrame === undefined || lock.untilFrame === undefined || !Number.isInteger(lock.fromFrame) || !Number.isInteger(lock.untilFrame) ||
        lock.fromFrame < 0 || lock.fromFrame >= lock.untilFrame ||
        lock.untilFrame > Math.ceil(shot.durationMs * project.fps / 1000)) throw Error('请选择镜头内的锁定时段。');
    }
    return scopes.map(scope => {
      if (scope === 'shot') return { ...lock, scope };
      const targets = shot.layers.filter(l => lock.layerId ? lock.layerId === l.id : words.includes(l.name));
      const layer = targets[0];
      if (!layer || targets.length !== 1) throw Error('请点选要锁定的演员或图层。');
      if (scope !== 'part') return { ...lock, scope, layerId: layer.id };
      const parts = partsForMix(project, layer).filter(p => lock.partId ? p.partId === lock.partId : !!p.displayName && words.includes(p.displayName));
      if (parts.length !== 1) throw Error('请点选要锁定的部件。');
      return { ...lock, scope, layerId: layer.id, partId: parts[0]!.partId };
    });
  });
}

const placement = new Set(['x','y','scaleX','scaleY','rotationDeg','flipX','zIndex','depth','depthKeys','cameraSpace',
  'parentLayerId','parentKeys','parentSpaceOffset','parentAttachment']);
const costume = new Set(['characterAppearance','characterPartOverrides','flaGraphicPaletteSteps','flaGraphicHiddenLayers',
  'flaGraphicInstanceShapeOverrides','flaGraphicInstanceTextOverrides','opacity','visible','effectStack','visualEffects']);

const same = (a: unknown, b: unknown) => stableReceiptJson([a]) === stableReceiptJson([b]);
const facet = (key: string) => key === 'source' ? 'identity' : placement.has(key) ? 'place' : costume.has(key) ? 'look' : 'acting';

/** Move a reference between the specifically paired layer instances. A
 * dependency on an unpaired instance is left for project validation. */
function bind<T>(item: T, pairs: Map<string, string>): T {
  return !pairs.size ? item : JSON.parse(JSON.stringify(item, (_key, value) =>
    typeof value === 'string' ? pairs.get(value) ?? value : value));
}

function copyPart(base: Layer, source: Layer, partId: string, look = true, acting = true) {
  function copy<T>(before: Record<string,T> | undefined, donor: Record<string,T> | undefined) {
    const out = { ...before };
    if (donor?.[partId] !== undefined) out[partId] = donor[partId];
    else delete out[partId];
    return Object.keys(out).length ? out : undefined;
  }
  const result = { ...base };
  if (look) {
    const overrides = copy(base.characterPartOverrides, source.characterPartOverrides);
    if (overrides) result.characterPartOverrides = overrides; else delete result.characterPartOverrides;
  }
  if (look && (base.characterAppearance?.partImages || source.characterAppearance?.partImages)) {
    const images = copy(base.characterAppearance?.partImages, source.characterAppearance?.partImages);
    const look = { ...base.characterAppearance };
    if (images) look.partImages = images; else delete look.partImages;
    if (Object.keys(look).length) result.characterAppearance = look; else delete result.characterAppearance;
  }
  if (!acting) return result;
  const selected = (track: NonNullable<Layer['shotMotion']>['tracks'][number]) =>
    track.target.kind === 'character-part' && track.target.partId === partId;
  const tracks = [...base.shotMotion?.tracks.filter(t => !selected(t)) ?? [], ...source.shotMotion?.tracks.filter(selected) ?? []];
  if (tracks.length) result.shotMotion = { ...base.shotMotion ?? source.shotMotion, tracks };
  else if (base.shotMotion?.tracks.some(selected)) delete result.shotMotion;
  return result;
}

export function mixLayerChoices(a: Shot, b: Shot) {
  return a.layers.map(left => {
    const exact = b.layers.find(right => right.id === left.id);
    const candidates = b.layers.filter(right => same(right.source, left.source));
    const named = b.layers.filter(right => right.name === left.name && right.source.kind === left.source.kind);
    const match = exact ?? (a.id === b.id ? undefined : named.length === 1 ? named[0] : candidates.length === 1 ? candidates[0] : undefined);
    return { left, match };
  });
}

export function combineMixLayers(project: Project, a: Shot, b: Shot, input: ShotMixInput) {
  const locks = resolveMixLocks(project, a, input.locks ?? []);
  const reasons = new Set<string>();
  if (locks.some(r => r.scope === 'shot')) reasons.add('整镜锁定');
  const sameShot = a.id === b.id;
  const whole = !!input.all && sameShot;
  const pairs = new Map<string, string>();
  const choices = mixLayerChoices(a, b);
  const picks = input.picks ?? [];
  for (const pick of picks) {
    const target = choices.find(row => row.left.id === pick.layerId);
    const donor = pick.sourceLayerId ? b.layers.find(l => l.id === pick.sourceLayerId) : target?.match;
    if (!target || !donor) throw Error('请明确要借用的来源和落点。');
    target.match = donor;
  }
  for (const { left, match } of choices) {
    if (!match || !input.all && !picks.some(p => p.layerId === left.id)) continue;
    if (!sameShot && pairs.has(match.id))
      throw Error('同一来源有多个落点，请单独配对。');
    if (!sameShot) pairs.set(match.id, left.id);
  }
  if (input.all && !sameShot && (choices.some(row => !row.match) || pairs.size !== b.layers.length))
    throw Error('两镜出场不同，请先配对或改用局部重选。');
  const eventsFor = (s: Shot, id: string) => s.timelineEvents.filter(e => 'layerId' in e && e.layerId === id);
  let events = whole ? b.timelineEvents : a.timelineEvents;
  const result = new Map<string,Layer>();
  for (const { left, match } of choices) {
    const select = picks.filter(p => p.layerId === left.id);
    const guards = locks.filter(r => r.layerId === left.id);
    const keep = (scope: ShotMixScope) => guards.some(r => r.fromFrame === undefined && (r.scope === scope || r.scope === 'actor'));
    if (!match && whole && !guards.length && !left.locked) continue;
    const right = match ? bind(match, pairs) : left;
    const use = (scope: Exclude<ShotMixScope,'shot'>) => !keep(scope) &&
      (input.all || select.some(p => p.fields.includes(scope) || p.fields.includes('actor')));
    let mixed = { ...left };
    if (input.all || select.length) {
      for (const key of new Set([...Object.keys(left), ...Object.keys(right)] as (keyof Layer)[])) {
        if (['id','locked'].includes(key) || !use(key === 'name' ? 'identity' : facet(key))) continue;
        if (right[key] === undefined) delete mixed[key];
        else Object.assign(mixed, { [key]: right[key] });
      }
      if (!use('identity') && use('acting') && left.source.kind === 'character' && right.source.kind === 'character' &&
          left.source.characterId === right.source.characterId) mixed.source = right.source;
      for (const pick of select) {
        if (!pick.fields.includes('part') || keep('actor')) continue;
        if (!pick.partId || !partsForMix(project, left).some(p => p.partId === pick.partId) ||
          !partsForMix(project, right).some(p => p.partId === pick.partId)) throw Error('请选择两案中同一角色的部件。');
        mixed = copyPart(mixed, right, pick.partId, !keep('look'), !keep('acting'));
      }
      for (const lock of guards) {
        if (lock.scope !== 'part' || !lock.partId || lock.fromFrame !== undefined) continue;
        mixed = copyPart(mixed, left, lock.partId);
        if (mixed.characterAppearance?.skinId !== left.characterAppearance?.skinId ||
          !same(mixed.characterAppearance?.rig, left.characterAppearance?.rig)) reasons.add('套装可能影响锁定部件');
      }
    }
    result.set(left.id, mixed);
    const oldEvents = eventsFor(a, left.id);
    const offered = match ? bind(eventsFor(b, match.id), pairs) : oldEvents;
    const borrow = (event: Shot['timelineEvents'][number]) => use(event.type === 'flip' ? 'place' : 'acting');
    const next = [...oldEvents.filter(e => !borrow(e)), ...offered.filter(borrow)];
    if (!same(eventsFor({ ...a, timelineEvents: events }, left.id), next)) {
      events = [...events.filter(e => !('layerId' in e) || e.layerId !== left.id), ...next];
    }
    if (same(left, mixed) && same(oldEvents, next)) continue;
    if (left.locked) reasons.add('图层已锁定 · ' + left.name);
    if (guards.some(r => r.scope === 'part') && !same(oldEvents, next) &&
      [...oldEvents,...next].some(e => e.type === 'character-action')) reasons.add('动作可能影响锁定部件');
    for (const lock of guards) {
      if (lock.fromFrame === undefined || lock.untilFrame === undefined) continue;
      const start = frameTimeMs(lock.fromFrame, project.fps), end = frameTimeMs(lock.untilFrame, project.fps);
      const inRange = (e: Shot['timelineEvents'][number]) => e.startMs < end && Math.max(e.startMs + 1, e.endMs) > start;
      if (!same(left,mixed) || !same(oldEvents.filter(inRange), next.filter(inRange))) {
        reasons.add(left.name + ' · 已保护 ' + start + '–' + end + ' ms');
      }
    }
  }
  const layers = (whole ? b : a).layers.map(l => result.get(l.id) ?? l);
  for (const layer of result.values()) if (!layers.some(l => l.id === layer.id)) layers.push(layer);
  const shot = { ...whole ? b : a, layers, timelineEvents: events };
  return { shot, reasons, locks };
}
