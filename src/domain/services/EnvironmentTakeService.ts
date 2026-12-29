import { bytesToHex } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha256';
import { ProjectSchema, type Project } from '../models/project';
import type { Layer, Shot } from '../models';
import { EnvironmentTakeSchema, type EnvironmentCue } from '../models/environmentTake';
import { DEFAULT_PARTICLE_EMITTER } from '../models/particleEmitter';
import { frameTimeMs } from '../timeline/frame-grid';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { prepareShotCamera } from '../shot-camera';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { shotTakeOverrides } from './RehearsalChanges';
import { editShotTake } from './ShotTakeService';
import { captureShotInputs } from './ShotFinalService';
import { readImageSourceEvidence } from './PartSourceEvidenceService';
import { collectProjectResourceClosure } from './ProjectResourceImportPlanner';
import { LayerService } from './LayerService';
import { setAdjustmentLayer } from './AdjustmentLayerService';
import { setParticleEmitter } from './ParticleEmitterService';

const titles = { weather: '天气', time: '时间', light: '光照', furnishing: '陈设', damage: '破损', people: '人员', decor: '装饰' };
const settings = {
  night: [202, .57, .68], morning: [-12, 1.14, .78], evening: [-17, .86, 1.14],
  dim: [0, .75, .94], bright: [0, 1.23, 1], warm: [-9, 1.06, 1.24],
} as const;
const service = new LayerService();
type Note = { index: number; reason: string };
function reviewLayout(project: Project, shot: Shot, next: Project, frames: number[], selected: Set<string>) {
  const candidate = next.shots.find(row => row.id === shot.id)!;
  const ids = new Set([...selected, ...shot.layers.filter(row => row.id === shot.backgroundLayerId || row.locked).map(row => row.id)]);
  const before = prepareShotCamera(project, shot, 'static'), after = prepareShotCamera(next, candidate, 'static');
  const drift = new Set<string>();
  const at = (draft: Project, item: Shot, time: number) => new Map(evaluateShotAtTime(item, time, draft).layers
    .filter(row => ids.has(row.id)).map(row => [row.id, stableReceiptJson([evaluatedLayerWorldMatrix(row),
      row.zIndex, row.effectiveDepth, row.effectiveCameraSpace, row.visible])]));
  for (const frame of frames) {
    const time = frameTimeMs(frame, project.fps);
    if (stableReceiptJson([before(time)]) !== stableReceiptJson([after(time)])) drift.add('机位');
    const a = at(project, shot, time), b = at(next, candidate, time);
    for (const id of ids) if (!a.has(id) || a.get(id) !== b.get(id)) drift.add(shot.layers.find(row => row.id === id)?.name ?? '未找到参照物');
  }
  return { protectedIds: [...ids], drift: [...drift] };
}
function atmosphere(project: Project, shot: Shot, cue: EnvironmentCue, startMs: number, endMs: number) {
  if (cue.kind === 'weather') {
    const rain = cue.value === 'rain';
    const speed = rain ? 1050 : 180;
    return setParticleEmitter(project, shot.id, { name: rain ? '雨' : '雪', position: { x: cue.x, y: cue.y }, emitter: {
      ...DEFAULT_PARTICLE_EMITTER, shape: { kind: 'line', from: { x: 0, y: 0 }, to: { x: cue.width, y: 0 } },
      appearance: rain ? { kind: 'streak', color: '#a6c4e1' } : { kind: 'disc', color: '#eef3ff' },
      mode: 'continuous', count: rain ? 3 : 1, size: rain ? .38 : .11, frequency: rain ? 16 : 9, directionDeg: 90, faceVelocity: rain,
      spreadDeg: rain ? 4 : 17, speed, speedVariation: 0, lifetimeVariation: 0,
      startMs, durationMs: endMs - startMs, lifetimeMs: Math.max(1, Math.round(cue.height * 1000 / speed)), end: 'cut',
    } }).project;
  }
  if (cue.kind !== 'time' && cue.kind !== 'light') throw Error('请选择天气、光照或时间。');
  const [hue, brightness, saturation] = settings[cue.value];
  const enabled = (timeMs: number, value: boolean) => ({ property: 'enabled', timeMs, value, interpolation: 'step' as const });
  return setAdjustmentLayer(project, shot.id, { title: titles[cue.kind], adjustment: { enabled: true,
    scope: { kind: 'objects', layerIds: [cue.layerId] } }, effectStack: [{ id: crypto.randomUUID(), enabled: true,
    settings: { kind: 'grade', hue, saturation, brightness, contrast: 1 },
    keys: [...(startMs ? [enabled(0, false)] : []), enabled(startMs, true), ...(endMs < shot.durationMs ? [enabled(endMs, false)] : [])],
  }] }).project;
}

function family(shot: Shot, rootId: string, timeMs: number) {
  const ids = new Set([rootId]);
  for (const id of ids) for (const row of shot.layers)
    if (resolveLayerParentBindingAtTime(row, timeMs).parentLayerId === id) ids.add(row.id);
  return shot.layers.filter(row => ids.has(row.id));
}

function showInterval(project: Project, shot: Shot, layer: Layer, visible: boolean, start: number, end: number) {
  if (layer.id === shot.backgroundLayerId || layer.source.kind === 'control') throw Error('背景底图与控制层不切显隐。');
  const events = shot.timelineEvents.filter(event => event.layerId === layer.id && event.type === 'visibility');
  if (events.some(event => event.startMs >= start && event.startMs < end))
    throw Error('区间已有显隐表演，保留原动作。');
  const previous = evaluateShotAtTime(shot, start, project).layers.find(row => row.id === layer.id)?.visible;
  if (previous === visible) return project;
  const changed = service.setVisibilityAtTime(project, shot.id, layer.id, start, visible);
  const nextCue = changed.shots.find(item => item.id === shot.id)?.timelineEvents.some(event =>
    event.layerId === layer.id && event.type === 'visibility' && event.startMs === end);
  return end < shot.durationMs && !nextCue
    ? service.setVisibilityAtTime(changed, shot.id, layer.id, end, previous ?? layer.visible) : changed;
}

function inspectImages(project: Project, shot: Shot, layers: Layer[], graded: boolean) {
  const selected = new Set(layers.map(row => row.id));
  const scoped = { ...shot, layers, timelineEvents: shot.timelineEvents.filter(event => selected.has(event.layerId)),
    sharedSceneLink: undefined, dialogues: [], audioClips: [], backgroundLayerId: selected.has(shot.backgroundLayerId ?? '') ? shot.backgroundLayerId : null };
  const images = new Map<string, string | undefined>();
  collectProjectResourceClosure({ ...project, shots: [scoped], shotTakes: undefined }, [{ kind: 'whole-shot', id: shot.id }], asset => {
    if (asset.kind !== 'image') return;
    const proof = readImageSourceEvidence(project, asset.id, 'project-use');
    if (proof.status === 'restricted' || graded && readImageSourceEvidence(project, asset.id, 'adaptation').status === 'restricted')
      throw Error('受限素材 · ' + asset.name);
    images.set(asset.id, asset.sha256);
  });
  return images;
}

/** Apply cues to an isolated Shot. A missing alternative never hides the original object. */
export function planEnvironment(project: Project, shotId: string, raw: unknown) {
  const input = EnvironmentTakeSchema.parse(raw);
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot) throw Error('请重新选择镜头。');
  const protectedIds = new Set([...input.protectedIds, ...shot.layers.flatMap(row => row.crowdPilot?.pinned ?? [])]);
  const critical = new Set(input.criticalIds);
  const reasons = new Set<string>();
  if (shot.sharedSceneLink) reasons.add('共享场景');
  if (project.shotFinals?.some(row => row.shotId === shotId)) reasons.add('已定稿');
  const held: Note[] = [], gaps: Note[] = [], applied: number[] = [];
  const evidence = new Map<string, string | undefined>();
  const graded = new Set<string>();
  const frames = new Set<number>([0]);
  const intervals = new Map<string, { start: number; end: number }[]>();
  let next = project;
  input.cues.forEach((cue, index) => {
    const start = frameTimeMs(cue.from, project.fps);
    const end = cue.until === undefined ? shot.durationMs : frameTimeMs(cue.until, project.fps);
    if (start >= end || end > shot.durationMs) { gaps.push({ index, reason: '时段不在本镜内' }); return; }
    const rootIds = cue.kind === 'weather' ? [] : [cue.layerId, ...('swapWith' in cue && cue.swapWith ? [cue.swapWith] : [])];
    const rows = rootIds.map(id => shot.layers.find(row => row.id === id));
    if (rows.some(row => !row)) { gaps.push({ index, reason: '原件或备选件缺失' }); return; }
    const switching = 'visible' in cue;
    const touched = switching ? rootIds.flatMap(id => family(shot, id, start)) : rows as Layer[];
    const lock = touched.find(layer => protectedIds.has(layer.id) || layer.locked && (switching || layer.id !== shot.backgroundLayerId));
    if (lock) { held.push({ index, reason: '保留锁定 · ' + lock.name }); return; }
    try {
      if (switching) {
        const ids = new Set(touched.map(row => row.id));
        if (ids.size !== touched.length) throw Error('不能用同一套挂件互相替换。');
        if (shot.layers.some(row => row.parentKeys?.some(key => key.timeMs > start && key.timeMs < end &&
          (ids.has(row.id) || key.parentLayerId && ids.has(key.parentLayerId))))) throw Error('区间有交接，请分段试景。');
        if (touched.some(row => intervals.get(row.id)?.some(range => range.start < end && range.end > start)))
          throw Error('两次显隐有重叠，保留先选的变化。');
      }
      const images = touched.length ? inspectImages(project, shot, touched, !switching) : [];
      let proposed = next;
      if (!switching) proposed = atmosphere(next, shot, cue, start, end);
      else {
        if (cue.swapWith === cue.layerId) throw Error('请另选一个备选件。');
        for (const id of rootIds) {
          const visible = id === cue.layerId ? cue.visible : !cue.visible;
          for (const row of family(shot, id, start)) proposed = showInterval(proposed, shot, row, visible, start, end);
        }
      }
      if (next === proposed) { gaps.push({ index, reason: '已是指定状态' }); return; }
      for (const [id, version] of images) {
        evidence.set(id, version);
        if (!switching) graded.add(id);
      }
      for (const row of touched) {
        if (switching) intervals.set(row.id, [...(intervals.get(row.id) ?? []), { start, end }]);
        if (critical.has(row.id) || row.contactPasses?.length || shot.creativeIntents?.some(item => 'layerId' in item && item.layerId === row.id) ||
          project.arsenalNotes?.some(note => note.version.shotId === shotId && note.layerId === row.id &&
            (note.category === 'protect' || note.category === 'choice'))) reasons.add('剧情待核 · ' + row.name);
      }
      frames.add(cue.from);
      if (cue.from) frames.add(cue.from - 1);
      if (cue.until && end < shot.durationMs) frames.add(cue.until);
      next = proposed;
      applied.push(index);
    } catch (error) { gaps.push({ index, reason: error instanceof Error ? error.message : '备选件不可用' }); }
  });
  const images = [...evidence].map(([id, version]) => ({ id, version, graded: graded.has(id) }));
  const layout = reviewLayout(project, shot, next, [...frames], protectedIds);
  for (const name of layout.drift) reasons.add('位置待核 · ' + name);
  const signature = bytesToHex(sha256(stableReceiptJson([project.id, input, project.fps, captureShotInputs(project, shot),
    project.shotTakes?.find(row => row.shotId === shotId)?.activeId, images, held, gaps, [...reasons]])));
  return { project: next, applied, images, signature, held, gaps, layout, reasons: [...reasons], reviewOnly: !!reasons.size,
    frames: [...frames].sort((a, b) => a - b) };
}

export function saveEnvironment(project: Project, shotId: string, raw: unknown, signature: string, name: string, activate: boolean) {
  const trial = planEnvironment(project, shotId, raw);
  if (signature !== trial.signature) throw Error('镜头或素材有变化，请重新预演。');
  if (!trial.applied.length && (activate || !trial.held.length)) throw Error('请先选择可用的布景变化。');
  if (activate && trial.reviewOnly) throw Error('涉及受保护的剧情，请另存候选。');
  const source = project.shots.find(row => row.id === shotId)!;
  const shot = trial.project.shots.find(row => row.id === shotId)!;
  const sets = project.shotTakes ?? [], set = sets.find(row => row.shotId === shotId);
  const activeId = set?.activeId ?? crypto.randomUUID();
  const prior = set?.takes ?? [{ id: activeId, name: '原版', overrides: [] }];
  if (!name.trim() || prior.some(row => row.name === name.trim())) throw Error('请为布景方案另取名称。');
  const environment = { ...EnvironmentTakeSchema.parse(raw), applied: trial.applied, images: trial.images,
    reasons: trial.reasons, held: trial.held };
  const take = { id: crypto.randomUUID(), name: name.trim(), overrides: shotTakeOverrides(source, shot), environment };
  const saved = ProjectSchema.parse({ ...project, shotTakes: [...sets.filter(row => row.shotId !== shotId),
    { shotId, activeId, takes: [...prior, take] }] });
  return activate ? editShotTake(saved, shotId, { kind: 'switch', takeId: take.id }) : saved;
}
