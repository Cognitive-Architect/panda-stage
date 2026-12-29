import { isFlaGraphicDefinition } from '../models/animation';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import type { ShotMixInput } from '../models/shotMix';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { frameTimeMs } from '../timeline/frame-grid';
import { evaluateManualCamera, prepareShotCamera, setShotCameraKey, addShotCameraOverride } from '../shot-camera';
import { recordingPermission } from '../models/eventSound';
import { AudioClipService } from '../services/AudioClipService';
import { LayerService } from '../services/LayerService';
import { readImageSourceEvidence } from '../services/PartSourceEvidenceService';

type Gap = NonNullable<ShotMixInput['missing']>;
export const gapMethodLabels = { cover: '借遮挡', close: '近景', cut: '切反应', sound: '借声音' };
export const gapSources = { original: '工程原件', hidden: '隐藏图层', nested: '嵌套元件', frame: '其他画格', similar: '相似件' };
type Hit = { kind: keyof typeof gapSources; name: string; shotId?: string; layerId?: string; partId?: string;
  assetId?: string; animationId?: string; frame?: number; status?: 'restricted'|'unknown'|'allowed' };

export function findShotAlternatives(project: Project, gap: Gap) {
  const normalize = (s: string) => s.toLocaleLowerCase().normalize('NFKC').trim();
  const term = normalize(gap.name);
  const hits: Hit[] = [];
  const exact = (name: string) => normalize(name).includes(term);
  for (const asset of project.assets) {
    if (asset.kind !== 'image') continue;
    const name = [asset.name,...asset.keywords ?? []].join(' ');
    const match = exact(name);
    if (!match && (term.length < 2 || ![...term].some(c => normalize(name).includes(c)))) continue;
    hits.push({ kind: match ? 'original' : 'similar', name: asset.name, assetId: asset.id,
      status: readImageSourceEvidence(project, asset.id, 'project-use').status });
  }
  for (const shot of project.shots) for (const layer of shot.layers) {
    const source = layer.source;
    const locator = { shotId: shot.id, layerId: layer.id };
    const asset = source.kind === 'asset' ? project.assets.find(a => a.id === source.assetId) : undefined;
    if (exact(layer.name) || asset && exact(asset.name)) hits.push({ ...locator, kind: layer.visible ? 'original' : 'hidden',
      name: shot.name + ' · ' + layer.name, assetId: asset?.id,
      status: asset && readImageSourceEvidence(project, asset.id, 'project-use').status });
    if (source.kind !== 'character') continue;
    const actor = project.characters.find(c => c.id === source.characterId);
    if (actor?.mode !== 'adaptive-parts') continue;
    for (const p of actor.parts) if (p.displayName && exact(p.displayName))
      hits.push({ ...locator, partId: p.partId, kind: layer.visible && layer.characterPartOverrides?.[p.partId]?.visible !== false
        ? 'nested' : 'hidden', name: actor.name + ' · ' + p.displayName });
  }
  for (const anim of project.animations ?? []) {
    const animationId = anim.id;
    if (exact(anim.name) || exact(anim.source.sourceLibraryItemName ?? anim.source.targetName))
      hits.push({ animationId, kind: 'original', name: anim.name });
    if (!isFlaGraphicDefinition(anim) || !anim.structure) continue;
    for (const symbol of Object.values(anim.structure.symbolDefinitions ?? {}))
      if (exact(symbol.symbolRef)) hits.push({ animationId, kind: 'nested', name: symbol.symbolRef });
    for (const frame of anim.structure.frames) {
      for (const l of frame.layers) if (exact(l.name)) {
        hits.push({ animationId, kind: 'frame', frame: anim.frames.find(f => f.ordinal === frame.ordinal)?.sourceFrameIndex ?? frame.ordinal,
          name: anim.name + ' · ' + l.name });
        break;
      }
    }
  }
  const order = Object.keys(gapSources);
  hits.sort((a,b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const options = ['拆取原件', '相近替代', '局部拼改', '换姿或运镜', '本地补绘', '另行授权外制'];
  if (gap.prefer === 'work') options.splice(1, 3, '换姿或运镜', '相近替代', '局部拼改');
  return { hits: hits.slice(0,40), count: hits.length, options, remaining: gap.name };
}

export function tryShotAlternative(project: Project, shot: Shot, gap: Gap): Shot {
  const { method } = gap;
  if (!method) return shot;
  const draft = { ...project, shots: project.shots.map(s => s.id === shot.id ? shot : s) };
  const frame = gap.fromFrame ?? 0;
  const time = (f: number) => frameTimeMs(f, project.fps);
  const startMs = time(frame);
  const endMs = gap.untilFrame === undefined ? shot.durationMs : Math.min(shot.durationMs, time(gap.untilFrame));
  if (endMs <= startMs) throw Error('请选择镜头内的试演区间。');
  const result = (p: Project) => p.shots.find(s => s.id === shot.id)!;
  if (method === 'sound') {
    const asset = project.assets.find(a => a.id === gap.audioAssetId);
    if (!asset || asset.kind !== 'audio') throw Error('请先选择工程中的原声。');
    if (recordingPermission(project,asset) === 'restricted') throw Error('这份录音限制工程使用，请换一份。');
    return result(new AudioClipService().create(draft, { shotId: shot.id, assetId: asset.id,
      role: 'sfx', startMs, endMs, offsetMs: gap.offsetMs }));
  }
  const subject = evaluateShotAtTime(shot,startMs,draft).layers.find(l => l.id === gap.layerId);
  if (!subject) throw Error('请点选要保留的画面对象。');
  if (method === 'cover' || method === 'borrow') {
    const helper = method === 'cover' ? shot.layers.find(l => l.id === gap.helperId && l.id !== subject.id && l.id !== shot.backgroundLayerId) : undefined;
    const assetId = method === 'borrow' ? gap.imageAssetId : helper?.source.kind === 'asset' ? helper.source.assetId : undefined;
    const asset = project.assets.find(row => row.id === assetId);
    if (asset?.kind !== 'image' || !assetId) throw Error('请另选一张工程中的图片。');
    if (readImageSourceEvidence(project, assetId, 'project-use').status === 'restricted') throw Error('这件道具限制工程使用。');
    const overlay = new LayerService().createFromAsset(draft, shot.id, { type: 'asset-image', version: 2,
      assetId, position: { x: subject.x, y: subject.y } });
    const layerId = overlay.layer.id;
    const s = result(overlay.project);
    return { ...s, layers: s.layers.map(l => l.id === layerId ? { ...l,
      name: (helper ? '前景 · ' + helper.name : '借件 · ' + asset.name).slice(0, 200), visible: startMs === 0,
      ...helper && { scaleX: helper.scaleX, scaleY: helper.scaleY, rotationDeg: helper.rotationDeg, flipX: helper.flipX } } : l),
      timelineEvents: [...s.timelineEvents, ...[startMs,endMs].flatMap((ms,i) => ms <= 0 || ms >= shot.durationMs ? [] :
        [{ type: 'visibility' as const, layerId, id: crypto.randomUUID(), startMs: ms, endMs: ms,
          visible: i === 0, switchClock: 'frame' as const }])] };
  }
  // A cutaway has no blend. A closer framing eases in over the first few
  // frames. Preserve the existing camera on both sides of the interval.
  const base = prepareShotCamera(draft, shot, 'static')(startMs);
  const pose = { centerX: subject.x, centerY: subject.y, rotationDeg: base?.rotationDeg ?? 0,
    zoom: (base?.zoom ?? 1) * (method === 'cut' ? 1.25 : 1.65) };
  const manual = shot.camera?.mode === 'manual';
  let next: Project = draft;
  if (!manual) next = addShotCameraOverride(draft, shot.id, { startMs,endMs,blendInMs: 0,blendOutMs: 0 });
  if (frame > 0 && manual) next = setShotCameraKey(next,shot.id,time(frame-1), {
    ...evaluateManualCamera(shot,time(frame-1)),interpolationToNext: 'step',curveToNext: undefined });
  if (endMs < shot.durationMs && manual) next = setShotCameraKey(next, shot.id, endMs, evaluateManualCamera(shot,endMs));
  const current = result(next);
  const camera = current.camera!;
  if (camera.keys.some(k => k.timeMs >= startMs && k.timeMs < endMs && k.dialogueAnchorId))
    throw Error('这段运镜跟随对白，请缩短区间避开口型锚点。');
  const ease = method === 'close' && time(frame+4) < endMs;
  const keys = [...camera.keys.filter(k => k.timeMs < startMs || k.timeMs >= endMs),
    ...(ease ? [{ timeMs: startMs, centerX: base?.centerX ?? project.width/2, centerY: base?.centerY ?? project.height/2,
      zoom: base?.zoom ?? 1, rotationDeg: base?.rotationDeg ?? 0, interpolationToNext: 'linear' as const }] : []),
    { timeMs: ease ? time(frame+4) : startMs, ...pose, interpolationToNext: 'step' as const }].sort((a,b) => a.timeMs-b.timeMs);
  return { ...current, camera: { ...camera, keys } };
}
