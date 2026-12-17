import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';
import { SHOT_MIN_DURATION_MS } from '../constants';
import { occurrenceId } from '../composition-audio-occurrences';
import { MutedNativeClipIdsSchema } from '../models/editorialAudioMix';
import { EditorialOccurrenceSchema, type EditorialOccurrence, type EditorialSequence } from '../models/editorialSequence';
import { LayerSchema } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import { ShotSchema, type Shot } from '../models/shot';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { editorialMixClips, resolveEditorialAudioMix, type EditorialMixClip } from '../selectors/editorialMix';

type Json = Record<string, unknown>;
type Finding = { status: 'native' | 'baked' | 'simplified' | 'unexchanged' | 'missing'; at: string; details: string; occurrenceId?: string };
export type OtioBake = { assetId: string; sourceInMs: number; sourceOutMs: number };
type ExportOptions = { bakes?: Readonly<Record<string, OtioBake>>; simplifyTransitions?: boolean; includeAudio?: boolean };
type ImportOptions = { relink?: Readonly<Record<string, string>>; simplify?: boolean; operationId?: string };
const uuid = z.uuid();
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const label = (value: unknown, fallback: string) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 160) : fallback;
const schema = (node: Json) => typeof node.OTIO_SCHEMA === 'string' ? node.OTIO_SCHEMA.split('.')[0] : '';
const meta = (node: Json) => object(object(node.metadata).PandaStage);
const cleanCode = (value: unknown) => Array.from(String(value ?? '')).filter(character => character.charCodeAt(0) >= 32).join('').slice(0, 4096);
const rational = (timeMs: number, rate: number): Json => ({ OTIO_SCHEMA: 'RationalTime.1', rate, value: timeMs * rate / 1000 });
const timeRange = (start: number, duration: number, rate: number): Json =>
  ({ OTIO_SCHEMA: 'TimeRange.1', start_time: rational(start, rate), duration: rational(duration, rate) });
const item = (type: string, name: string, range: Json | null, metadata: Json = {}): Json =>
  ({ OTIO_SCHEMA: type, metadata, name, source_range: range, effects: [], markers: [], enabled: true, color: null });
const gap = (ms: number, rate: number, metadata = {}): Json => item('Gap.1', 'Gap', timeRange(0, ms, rate), metadata);
const media = (target: string | undefined, durationMs: number | undefined, rate: number): Json => target
  ? { OTIO_SCHEMA: 'ExternalReference.1', metadata: {}, name: '', available_image_bounds: null,
    target_url: target, available_range: durationMs === undefined ? null : timeRange(0, durationMs, rate) }
  : { OTIO_SCHEMA: 'MissingReference.1', metadata: {}, name: '', available_image_bounds: null,
    available_range: durationMs === undefined ? null : timeRange(0, durationMs, rate) };
const clip = (name: string, range: Json, reference: Json, metadata: Json): Json => ({
  ...item('Clip.2', name, range, metadata), media_references: { DEFAULT_MEDIA: reference }, active_media_reference_key: 'DEFAULT_MEDIA',
});
const track = (kind: 'Audio' | 'Video', name: string, children: Json[], metadata: Json = {}): Json =>
  ({ ...item('Track.1', name, null, metadata), kind, children });

function reasons(shot: Shot, span: ReturnType<typeof editorialClock>['spans'][number]) {
  const details = new Set<string>();
  if (shot.layers.some(layer => layer.source.kind === 'character')) details.add('原生角色／骨骼及口型');
  if (shot.layers.some(layer => layer.source.kind === 'composition')) details.add('嵌套合成');
  if (shot.layers.some(layer => layer.particleEmitter)) details.add('粒子');
  if (shot.layers.some(layer => layer.shotMotion || layer.effectStack?.length || layer.proceduralMotion) || shot.effectCues?.length) details.add('原生运动与效果');
  if (shot.camera?.keys.length || shot.direction || shot.timelineEvents.length) details.add('运镜与表演');
  if (span.rate !== 1 || span.reverse) details.add('变速或倒放');
  if (span.occurrence?.takeId) details.add('独立演法');
  return [...details];
}

export function exportEditorialOtio(project: Project, sequenceId: string, options: ExportOptions = {}) {
  const view = editorialView(project, sequenceId), sequence = editorialSequence(view)!;
  const clock = editorialClock(view);
  const rate = sequence.exchange?.rate ?? project.fps;
  const findings: Finding[] = [];
  const video: Json[] = [];
  const statuses = new Map<string, Finding['status']>();
  for (const [index, span] of clock.spans.entries()) {
    const row = span.occurrence!;
    const ownLead = Math.floor(span.transitionMs / 2);
    const nextOverlap = clock.spans[index + 1]?.transitionMs ?? 0;
    const tailHandle = nextOverlap - Math.floor(nextOverlap / 2);
    const cutDuration = span.endMs - span.startMs - ownLead - tailHandle;
    const original = { occurrenceId: row.id, shotId: row.shotId, sourceInMs: row.sourceInMs, sourceOutMs: row.sourceOutMs,
      rate: row.rate, reverse: row.reverse, takeId: row.takeId, dialogueOffsetMs: row.dialogueOffsetMs ?? 0, gap: row.exchange?.gap, spanMs: span.endMs - span.startMs, standardDurationMs: cutDuration,
      standardStartMs: row.sourceInMs + ownLead };
    if (span.transitionMs > 0) {
      const authored = row.transitionIn!;
      if (authored.kind === 'dissolve' || options.simplifyTransitions) {
        if (authored.kind !== 'dissolve') findings.push({ status: 'simplified', at: row.id, occurrenceId: row.id, details: `${authored.kind} 交换为 SMPTE 叠化。` });
        video.push({ OTIO_SCHEMA: 'Transition.1', metadata: { PandaStage: { kind: authored.kind } }, name: 'Dissolve',
          in_offset: rational(ownLead, rate), out_offset: rational(span.transitionMs - ownLead, rate),
          transition_type: 'SMPTE_Dissolve' });
      } else {
        findings.push({ status: 'unexchanged', at: row.id, occurrenceId: row.id, details: `${authored.kind} 未转成叠化；标准轨道保留剪辑时长与原过渡标注。` });
        video.push({ OTIO_SCHEMA: 'Transition.1', metadata: { PandaStage: { kind: authored.kind, direction: authored.direction } }, name: authored.kind,
          in_offset: rational(ownLead, rate), out_offset: rational(span.transitionMs - ownLead, rate), transition_type: 'Custom_Transition' });
      }
    }
    if (row.exchange?.gap) { video.push(gap(cutDuration, rate, { PandaStage: original })); continue; }
    const unknown = reasons(span.shot, span);
    const bake = options.bakes?.[row.id], baked = bake && project.assets.find(asset => asset.id === bake.assetId && asset.kind === 'video');
    const drawable = span.shot.layers.filter(layer => layer.visible && layer.source.kind !== 'control');
    if (drawable.length > 1) unknown.push('多层画面');
    if (drawable.some(layer => layer.source.kind === 'video' && (layer.source.trimStartMs || layer.source.trimEndMs || layer.source.playbackMode && layer.source.playbackMode !== 'play-once')))
      unknown.push('视频自定义裁剪或循环');
    const raw = drawable.length === 1 && (drawable[0]?.source.kind === 'asset' || drawable[0]?.source.kind === 'video') ? drawable[0].source : undefined;
    const source = !unknown.length && raw ? project.assets.find(asset => asset.id === raw.assetId) : undefined;
    const mediaAsset = baked ?? source;
    let status: Finding['status'] = baked ? 'baked' : source ? 'native' : unknown.length ? 'unexchanged' : 'missing';
    if (bake && (!baked || !Number.isSafeInteger(bake.sourceInMs) || !Number.isSafeInteger(bake.sourceOutMs) ||
      bake.sourceInMs < 0 || bake.sourceOutMs - bake.sourceInMs !== span.endMs - span.startMs ||
      baked.kind === 'video' && baked.durationMs !== undefined && bake.sourceOutMs > baked.durationMs)) {
      findings.push({ status: 'missing', at: span.shot.name, occurrenceId: row.id, details: '烘焙媒体不存在或不足完整出入点；未引用该烘焙。' });
      status = 'missing';
    }
    statuses.set(row.id, status);
    findings.push({ status, at: span.shot.name, occurrenceId: row.id, details: status === 'unexchanged'
      ? `${unknown.join('、') || '多层画面'}不能直接交换。原工程保留；导出该段为媒体后可显式绑定烘焙素材。`
      : status === 'baked' ? '已用操作者提供的正式视频替代这一处引用。' : status === 'native'
        ? '直接保留媒体与可用范围。' : '没有可直接交换的单一画面媒体。' });
    const target = status === 'native' || status === 'baked' ? mediaAsset?.relativePath : undefined;
    const bakedStart = status === 'baked' ? bake!.sourceInMs : row.sourceInMs;
    const available = mediaAsset?.kind === 'video' ? mediaAsset.durationMs : span.shot.durationMs;
    video.push(clip(span.shot.name, timeRange(bakedStart + ownLead, cutDuration, rate), media(target, available, rate),
      { PandaStage: { ...original, assetId: target ? mediaAsset?.id : undefined, baked: status === 'baked',
        bakedInMs: bake?.sourceInMs, bakedOutMs: bake?.sourceOutMs } }));
  }

  const audio: Json[] = [];
  const resolvedMix = resolveEditorialAudioMix(view);
  const mutedNativeClipIds = options.includeAudio ? resolvedMix?.mutedNativeClipIds ?? [] : [];
  const recordedMutes = mutedNativeClipIds.slice(0, 4096);
  if (recordedMutes.length < mutedNativeClipIds.length)
    findings.push({ status: 'unexchanged', at: '混音', details: '静音出现超过交换上限，部分原生静音未记录。' });
  const audioTrackPositions = new Map<string, { children: Json[]; cursor: number }>();
  if (options.includeAudio) for (const row of resolvedMix?.clips ?? []) {
    const asset = project.assets.find(item => item.id === row.assetId && item.kind === 'audio');
    const fidelity = !asset ? 'missing' : row.reverse || row.playbackRate && row.playbackRate !== 1 || row.gainEnvelope ? 'unexchanged' : 'native';
    if (fidelity !== 'native') findings.push({ status: fidelity, at: row.name, details: '复杂调速、倒放或混音增益不作为普通可编辑音频片段交换。可先显式烘焙混音。' });
    const importedTrackId = sequence.audioMix?.clips?.find(item => item.id === row.id)?.otioTrackId;
    const lane = importedTrackId ? audioTrackPositions.get(importedTrackId) : undefined;
    const joined = lane && lane.cursor <= row.startMs;
    const nodes = joined ? lane.children : [];
    const cursor = joined ? lane.cursor : 0;
    if (row.startMs > cursor) nodes.push(gap(row.startMs - cursor, rate));
    nodes.push(clip(row.name, timeRange(row.offsetMs, row.endMs - row.startMs, rate),
      media(fidelity === 'native' ? asset?.relativePath : undefined, asset?.kind === 'audio' ? asset.durationMs : undefined, rate),
      { PandaStage: { id: row.id, assetId: fidelity === 'native' ? asset?.id : undefined, role: row.role, volume: row.volume } }));
    if (joined) lane.cursor = row.endMs;
    else {
      if (importedTrackId && !lane) audioTrackPositions.set(importedTrackId, { children: nodes, cursor: row.endMs });
      audio.push(track('Audio', sequence.exchange?.tracks.find(row => row.id === importedTrackId)?.name ?? row.name, nodes,
        { PandaStage: { importedTrackId } }));
    }
  }
  if (!options.includeAudio && ((resolvedMix?.clips.length ?? 0) > 0 || (resolvedMix?.mutedNativeClipIds.length ?? 0) > 0))
    findings.push({ status: 'unexchanged', at: '混音', details: '未勾选音频交换；不会自动烘焙总线、压低或淡入淡出。' });
  const catalog = sequence.exchange?.tracks ?? [];
  const primary = track('Video', catalog.find(row => row.primary)?.name ?? 'V1', video);
  const tracks: Json[] = catalog.length ? catalog.flatMap(row => row.primary ? [primary] : row.kind === 'Audio'
    ? audio.filter(variant => meta(variant).importedTrackId === row.id) : [track('Video', row.name, [], { PandaStage: { unexchanged: true } })])
    : [primary];
  if (!tracks.includes(primary)) tracks.unshift(primary);
  tracks.push(...audio.filter(row => !tracks.includes(row)));
  const json = { OTIO_SCHEMA: 'Timeline.1', metadata: { PandaStage: { projectId: project.id, sequenceId, durationMs: clock.durationMs,
    rate, exchangeFindings: findings, nativeMarkers: sequence.markers ?? [],
    ...(recordedMutes.length ? { mutedNativeClipIds: recordedMutes } : {}) } }, name: sequence.name,
    global_start_time: rational(0, rate), tracks: { ...item('Stack.1', 'Tracks', null), children: tracks } };
  return { text: JSON.stringify(json, null, 2) + '\n', durationMs: clock.durationMs, rate, findings,
    bakeRequests: clock.spans.filter(span => statuses.get(span.occurrence?.id ?? '') === 'unexchanged')
      .map(span => ({ occurrenceId: span.occurrence!.id, sequenceId, startMs: span.startMs, endMs: span.endMs, shotId: span.shot.id })) };
}

function ms(value: unknown): number {
  const time = object(value), rate = Number(time.rate), frames = Number(time.value);
  if (schema(time) !== 'RationalTime' || !Number.isFinite(rate) || rate <= 0 || rate > 100_000 || !Number.isFinite(frames))
    throw new Error('OTIO 时间基准无效。');
  const n = Math.round(frames * 1000 / rate);
  if (!Number.isSafeInteger(n) || n < 0 || n > 86400000 * 7) throw new Error('OTIO 时间超出支持范围。');
  return n;
}
function readMedia(row: Json) {
  const refs = object(row.media_references);
  const active = cleanCode(row.active_media_reference_key);
  return object(active && Object.hasOwn(refs, active) ? refs[active] : row.media_reference);
}
function readRange(row: Json, ref: Json) {
  const range = object(row.source_range ?? ref.available_range);
  if (schema(range) !== 'TimeRange') throw new Error('出现缺少可用媒体长度或源入出点的片段。');
  const startMs = ms(range.start_time), durationMs = ms(range.duration);
  return { startMs, durationMs, endMs: startMs + durationMs };
}

export function importEditorialOtio(project: Project, text: string, options: ImportOptions = {}) {
  if (text.length > 5_000_000) throw new Error('OTIO 超出 5 MB 的交换预算。');
  const root = object(JSON.parse(text));
  if (schema(root) !== 'Timeline') throw new Error('需要一个 OTIO Timeline。');
  const tracks = list(object(root.tracks).children).map(object);
  if (tracks.length > 128 || tracks.some(row => list(row.children).length > 4096)) throw new Error('OTIO 轨道或片段数超过预算。');
  const rateRaw = Number(object(root.global_start_time).rate ?? meta(root).rate ?? project.fps);
  const rate = Number.isFinite(rateRaw) && rateRaw > 0 && rateRaw <= 1000 ? rateRaw : project.fps;
  const first = tracks.findIndex(row => schema(row) === 'Track' && (row.kind === 'Video' || !row.kind));
  if (first < 0) throw new Error('未发现可导入的视频轨道。');
  const findings: Finding[] = [], shots: Shot[] = [], occurrences: EditorialOccurrence[] = [];
  const importId = options.operationId ?? occurrenceId(project.id, [], bytesToHex(sha256(text)));
  const sequenceId = occurrenceId(importId, [], 'sequence');
  if (editorialSequence(project, sequenceId)) throw new Error('这份交换已导入；再次导入副本请使用新操作 ID。');
  let token = 0;
  const generated = () => occurrenceId(importId, [], 'element-' + ++token);
  const references = new Map<string, Shot>();
  const seen = new Set<string>();
  const names = new Set(project.shots.map(shot => shot.name.toLocaleLowerCase()));
  const order = tracks.map((row, index) => ({ id: String(index + 1), kind: row.kind === 'Audio' ? 'Audio' as const : 'Video' as const,
    name: label(row.name, 'Track ' + (index + 1)), primary: index === first }));
  const allVideoNodes = list(tracks[first]!.children).map(object);
  const nodes = allVideoNodes.filter(row => row.enabled !== false);
  if (nodes.length !== allVideoNodes.length)
    findings.push({ status: 'unexchanged', at: label(tracks[first]!.name, 'V1'), details: '未导入已禁用的视频片段或转场，时间轴可能缩短。' });
  if (object(root.tracks).source_range || tracks[first]!.source_range || list(tracks[first]!.effects).length)
    findings.push({ status: 'unexchanged', at: label(tracks[first]!.name, 'V1'), details: '外部轨道级裁剪或效果须在源工具处理；不会静默烘焙。' });
  const sameProject = meta(root).projectId === project.id;
  const sourceSequenceId = meta(root).sequenceId;
  const originOccurrences = new Map<string, EditorialOccurrence[]>();
  if (sameProject) for (const source of project.editorialSequences ?? []) {
    if (sourceSequenceId !== undefined && source.id !== sourceSequenceId) continue;
    for (const occurrence of source.occurrences) {
      const key = occurrence.id + ':' + occurrence.shotId;
      const rows = originOccurrences.get(key) ?? [];
      rows.push(occurrence);
      originOccurrences.set(key, rows);
    }
  }
  const resolveAsset = (node: Json, reference: Json, key: string, kind: 'Audio' | 'Video') => {
    const url = cleanCode(reference.target_url), m = meta(node);
    const relinked = options.relink && Object.hasOwn(options.relink, key) ? options.relink[key] : undefined;
    const compatible = (asset: Project['assets'][number]) => kind === 'Audio' ? asset.kind === 'audio'
      : asset.kind === 'video' || asset.kind === 'image';
    if (relinked) return project.assets.find(row => row.id === relinked && compatible(row));
    const localId = sameProject && uuid.safeParse(m.assetId).success ? m.assetId : undefined;
    // Valid local identity breaks ties only when it still describes the public reference.
    if (url) {
      const candidates = project.assets.filter(asset => compatible(asset) && asset.relativePath === url);
      return candidates.find(asset => asset.id === localId) ?? (candidates.length === 1 ? candidates[0] : undefined);
    }
    return schema(reference) === 'MissingReference' ? undefined : project.assets.find(asset => asset.id === localId && compatible(asset));
  };

  const makeShot = (key: string, name: string, durationMs: number, asset?: Project['assets'][number]) => {
    const cached = references.get(key);
    if (cached) {
      if (cached.durationMs >= durationMs) return cached;
      const extended = { ...cached, durationMs };
      shots[shots.indexOf(cached)] = extended;
      references.set(key, extended);
      return extended;
    }
    let title = name, suffix = 2;
    while (names.has(title.toLocaleLowerCase())) title = `${name.slice(0, 150)} ${suffix++}`;
    names.add(title.toLocaleLowerCase());
    const layer = asset?.kind === 'image' || asset?.kind === 'video' ? LayerSchema.parse({ id: generated(),
      name: asset.name, source: { kind: asset.kind === 'image' ? 'asset' : 'video', assetId: asset.id },
      anchor: 'center', x: project.width / 2, y: project.height / 2, zIndex: 0, locked: false, flipX: false }) : undefined;
    const shot = ShotSchema.parse({ id: generated(), name: title, durationMs: Math.max(SHOT_MIN_DURATION_MS, durationMs),
      defaultSubtitleStyleId: project.subtitleStyles[0]?.id, dialogues: [], audioClips: [], layers: layer ? [layer] : [],
      timelineEvents: [], backgroundLayerId: asset?.kind === 'image' ? layer?.id : null });
    shots.push(shot); references.set(key, shot); return shot;
  };

  for (const [index, node] of nodes.entries()) {
    const kind = schema(node);
    if (kind === 'Transition') continue;
    if (kind !== 'Clip' && kind !== 'Gap') {
      findings.push({ status: 'unexchanged', at: label(node.name, `V1/${index + 1}`), details: '嵌套轨道、叠层或未知对象未导入。' }); continue;
    }
    const metadata = meta(node), provided = uuid.safeParse(metadata.occurrenceId);
    const id = provided.success && !seen.has(provided.data) ? provided.data : occurrenceId(importId, [], 'video-' + index);
    seen.add(id);
    const name = label(node.name, kind === 'Gap' ? '间隙' : `片段 ${index + 1}`);
    const incoming = nodes[index - 1], outgoing = nodes[index + 1];
    const previous = incoming && schema(incoming) === 'Transition' ? incoming : undefined;
    const following = outgoing && schema(outgoing) === 'Transition' ? outgoing : undefined;
    const lead = previous ? ms(previous.in_offset) : 0;
    const overlap = previous ? lead + ms(previous.out_offset) : 0;
    const endHandle = following ? ms(following.out_offset) : 0;
    const reference = readMedia(node);
    const trimmed = readRange(node, reference);
    if (trimmed.durationMs === 0 && !lead && !endHandle) continue;
    const asset = resolveAsset(node, reference, id, 'Video');
    const nativeId = sameProject ? metadata.shotId : undefined;
    const baked = metadata.baked === true;
    const explicit = !!options.relink && Object.hasOwn(options.relink, id);
    const originalShot = typeof nativeId === 'string' ? project.shots.find(shot => shot.id === nativeId) : undefined;
    const authoredDrawable = originalShot?.layers.filter(layer => layer.visible && layer.source.kind !== 'control');
    const authoredSource = authoredDrawable?.length === 1 ? authoredDrawable[0]?.source : undefined;
    const originalAssetId = authoredSource && (authoredSource.kind === 'video' || authoredSource.kind === 'asset') ? authoredSource.assetId : undefined;
    const standardReplaced = !!originalShot && (cleanCode(reference.target_url) ? !asset || asset.id !== originalAssetId
      : schema(reference) === 'MissingReference' && uuid.safeParse(metadata.assetId).success);
    const authored = !explicit && !baked && !standardReplaced ? originalShot : undefined;
    if (standardReplaced && asset && originalShot?.audioClips.length)
      findings.push({ status: 'unexchanged', at: name, occurrenceId: id,
        details: '此处标准媒体已替换；原镜头声音仍保留在原工程，请核对此处的独立交换音轨。' });
    const availableRange = object(reference.available_range);
    const mediaStart = availableRange.start_time ? ms(availableRange.start_time) : 0;
    const retimed = !!authored && (metadata.reverse === true || typeof metadata.rate === 'number' && metadata.rate !== 1);
    // Private identity can restore the source object, but the standard track
    // controls ordinary editing ranges. Retime metadata has no such direct mapping.
    if (retimed && (trimmed.startMs !== (metadata.standardStartMs ?? Number(metadata.sourceInMs) + lead) ||
        trimmed.durationMs !== (metadata.standardDurationMs ?? Number(metadata.spanMs) - lead - endHandle)))
      findings.push({ status: 'unexchanged', at: name, occurrenceId: id,
        details: '外部工具改了变速或倒放段的标准范围，无法无损映射；保留原生源入出点。' });
    const sourceInMs = retimed && typeof metadata.sourceInMs === 'number' ? metadata.sourceInMs :
      kind === 'Gap' ? 0 : Math.max(0, trimmed.startMs - lead - mediaStart);
    let sourceOutMs = retimed && typeof metadata.sourceOutMs === 'number' ? metadata.sourceOutMs : trimmed.endMs + endHandle - mediaStart;
    if (kind === 'Gap') sourceOutMs = trimmed.durationMs + lead + endHandle;
    const mediaDuration = asset?.kind === 'video' ? asset.durationMs : undefined;
    if (mediaDuration !== undefined && sourceOutMs > mediaDuration) {
      findings.push({ status: 'missing', at: name, occurrenceId: id, details: '媒体可用范围不足；保留空占位，不扩展原素材。' });
    }
    const available = mediaDuration === undefined || sourceOutMs <= mediaDuration;
    const shot = authored ?? makeShot(kind === 'Gap' ? 'gap' : asset && available ? asset.id :
      `missing:${cleanCode(reference.target_url) || name}:${sourceOutMs}`, name,
      Math.max(sourceOutMs, mediaDuration ?? 0), available ? asset : undefined);
    if (authored && sourceOutMs > shot.durationMs)
      findings.push({ status: 'unexchanged', at: name, occurrenceId: id, details: '交换出点超出当前原镜头，已限制在原镜头的可用范围。' });
    sourceOutMs = Math.min(sourceOutMs, shot.durationMs);
    if (!authored && (!asset || !available) && kind !== 'Gap') findings.push({ status: 'missing', at: name, occurrenceId: id,
      details: `待重连：${cleanCode(reference.target_url) || '原生／未烘焙画面'}。不自动读取外部路径。` });
    if (list(node.effects).length) findings.push({ status: 'unexchanged', at: name, occurrenceId: id, details: 'OTIO 自定义效果未展开。' });
    const transitionMeta = previous ? meta(previous) : {};
    const known = previous?.transition_type === 'SMPTE_Dissolve';
    const nativeTransition = ['fade', 'dissolve', 'flash', 'wipe'].find(value => value === transitionMeta.kind) as
      NonNullable<EditorialOccurrence['transitionIn']>['kind'] | undefined;
    const canKeepNative = authored && !!nativeTransition;
    const keepTransition = overlap > 0;
    if (keepTransition && !known && !canKeepNative) findings.push({
      status: options.simplify ? 'simplified' : 'unexchanged', at: name, occurrenceId: id,
      details: options.simplify ? '未知转场显式替换为叠化。' : '未知转场画面未交换，保留重叠时钟并显示硬切。',
    });
    if (sourceOutMs <= sourceInMs) throw new Error(`片段“${name}”没有可用时长。`);
    const offset = EditorialOccurrenceSchema.shape.dialogueOffsetMs.safeParse(metadata.dialogueOffsetMs);
    const origin = authored && provided.success && id === provided.data ? originOccurrences.get(id + ':' + authored.id) : undefined;
    const recovered = metadata.dialogueOffsetMs === undefined && origin?.length === 1 ? origin[0] : undefined;
    const dialogueOffsetMs = authored && offset.success ? offset.data ?? recovered?.dialogueOffsetMs : undefined;
    if (metadata.dialogueOffsetMs !== undefined && (!offset.success || !authored && offset.data !== 0) ||
        authored && metadata.dialogueOffsetMs === undefined && !recovered)
      findings.push({ status: 'unexchanged', at: name, occurrenceId: id,
        details: '这一处的原生对白偏移不能唯一确认；请核对原序列或标准交换音轨中的对白位置。' });
    occurrences.push({ id, shotId: shot.id, sourceInMs, sourceOutMs,
      ...(dialogueOffsetMs !== undefined ? { dialogueOffsetMs } : {}),
      ...(authored && typeof metadata.rate === 'number' ? { rate: metadata.rate } : {}),
      ...(authored && metadata.reverse === true ? { reverse: true } : {}),
      ...(authored && typeof metadata.takeId === 'string' && project.shotTakes?.some(set => set.shotId === authored.id && set.takes.some(take => take.id === metadata.takeId)) ? { takeId: metadata.takeId } : {}),
      ...(keepTransition ? { transitionIn: { kind: canKeepNative ? nativeTransition! : known || options.simplify ? 'dissolve' : 'cut',
        durationMs: overlap, ...(!known && !canKeepNative && !options.simplify ? { preserveTiming: true } : {}),
        ...(transitionMeta.direction === 'right' ? { direction: 'right' } : {}) } } : {}),
      exchange: { gap: kind === 'Gap', ...(typeof reference.target_url === 'string' ? { targetUrl: cleanCode(reference.target_url) } : {}) },
    });
  }
  const audio: NonNullable<NonNullable<EditorialSequence['audioMix']>['clips']> = [];
  const audioReferenceView = { ...project, shots: [...project.shots, ...shots], activeEditorialSequenceId: sequenceId,
    editorialSequences: [...project.editorialSequences ?? [], { id: sequenceId, name: 'OTIO', occurrences }] };
  const nativeAudio = new Map(sameProject ?
    (editorialMixClips(audioReferenceView) ?? []).map(row => [row.id, row]) : []);
  const matchedAudio = new Set<string>();
  const inferredEnabledNative = new Set<string>();
  const disabledNative = new Set<string>();
  const mediaOffsetKey = (assetId: string, offset: number) => `${assetId}:${offset}`;
  const nativeByMedia = new Map<string, EditorialMixClip[]>();
  for (const voice of nativeAudio.values()) {
    const key = mediaOffsetKey(voice.assetId, voice.offsetMs);
    const matches = nativeByMedia.get(key) ?? [];
    matches.push(voice);
    nativeByMedia.set(key, matches);
  }
  const mutes = sameProject ? MutedNativeClipIdsSchema.safeParse(meta(root).mutedNativeClipIds) : undefined;
  const mutedNativeClipIds = mutes?.success ? mutes.data.filter(id => nativeAudio.has(id)) : [];
  if (mutes?.success && mutedNativeClipIds.length < mutes.data.length)
    findings.push({ status: 'unexchanged', at: '混音', details: '部分原生静音已找不到对应声音；请核对替换或重剪处。' });
  tracks.forEach((record, index) => {
    if (index === first) return;
    if (record.kind !== 'Audio') {
      findings.push({ status: 'unexchanged', at: label(record.name, `V${index + 1}`), details: '额外视频轨道只保留轨序记录，未将叠层擅自压平。' }); return;
    }
    const trackDisabled = record.enabled === false;
    if (trackDisabled) findings.push({ status: 'unexchanged', at: label(record.name, `A${index + 1}`),
      details: '音轨已禁用，未叠加该轨声音。原生声音以最终混音为准。' });
    let cursor = 0;
    for (const [at, raw] of list(record.children).entries()) {
      const node = object(raw);
      const disabled = trackDisabled || node.enabled === false;
      if (schema(node) === 'Transition') {
        findings.push({ status: 'unexchanged', at: `A${index + 1}/${at + 1}`, details: '音频转场效果未交换。' }); continue;
      }
      if (schema(node) !== 'Gap' && schema(node) !== 'Clip') continue;
      const ref = readMedia(node);
      const key = `audio:${index + 1}:${at + 1}`;
      let range: ReturnType<typeof readRange>;
      try { range = readRange(node, ref); }
      catch (error) {
        if (!disabled) throw error;
        findings.push({ status: 'unexchanged', at: label(node.name, key), occurrenceId: key,
          details: '已禁用的音频缺少有效时段，未导入；请核对同一音轨的后续位置。' });
        continue;
      }
      if (schema(node) === 'Clip' && range.durationMs > 0) {
        const asset = resolveAsset(node, ref, key, 'Audio');
        const explicitAudio = !!options.relink && Object.hasOwn(options.relink, key);
        const localId = meta(node).id;
        const authored = typeof localId === 'string' ? nativeAudio.get(localId) : undefined;
        const matchingRanges = !explicitAudio && typeof localId !== 'string' && asset
          ? (nativeByMedia.get(mediaOffsetKey(asset.id, range.startMs)) ?? []).filter(voice => {
            const overlap = Math.min(voice.endMs, cursor + range.durationMs) - Math.max(voice.startMs, cursor);
            return Math.abs(voice.startMs - cursor) <= Math.ceil(1000 / rate) &&
              overlap >= 0.9 * Math.max(range.durationMs, voice.endMs - voice.startMs);
          }) : [];
        if (disabled) {
          const confirmed = authored ?? (matchingRanges.length === 1 ? matchingRanges[0] : undefined);
          if (confirmed) disabledNative.add(confirmed.id);
          if (!trackDisabled || !confirmed && sameProject && nativeAudio.size) findings.push({
            status: 'unexchanged', at: label(node.name, key), occurrenceId: key,
            details: confirmed ? '此元素已禁用，未叠加该段声音。原生声音以最终混音为准。'
              : '此元素已禁用且无法唯一关联原生声音；没有叠加，请核对原生轨道。',
          });
          cursor += range.durationMs;
          continue;
        }
        if (!explicitAudio && authored && !matchedAudio.has(authored.id)) {
          matchedAudio.add(authored.id);
          const source = project.assets.find(row => row.id === authored.assetId);
          const requestedUrl = cleanCode(ref.target_url);
          if (asset?.id !== authored.assetId || requestedUrl !== source?.relativePath ||
              authored.startMs !== cursor || authored.endMs !== cursor + range.durationMs ||
              authored.offsetMs !== range.startMs || authored.volume !== (meta(node).volume ?? 1)) {
            findings.push({ status: 'unexchanged', at: label(node.name, key), occurrenceId: key,
              details: '交换音频与仍保留的原生声音不同；保留原生声音，没有叠加额外音轨。' });
          }
          cursor += range.durationMs;
          continue;
        }
        if (matchingRanges.length) {
          // Enabled evidence can prevent an inferred mute without consuming the explicit identity.
          if (matchingRanges.length === 1) inferredEnabledNative.add(matchingRanges[0]!.id);
          findings.push({ status: 'unexchanged', at: label(node.name, key), occurrenceId: key,
            details: '音轨缺少来源标记，且与保留的原生声音使用同一素材和入点、时段高度重叠；未叠加，若确为副本，请显式重连这一处。' });
          cursor += range.durationMs;
          continue;
        }
        if (asset?.kind === 'audio' && (asset.durationMs === undefined || range.endMs <= asset.durationMs)) {
          audio.push({ id: generated(), name: label(node.name, key), assetId: asset.id, bus: meta(node).role === 'bgm' ? 'music' : 'effects',
            startMs: cursor, endMs: cursor + range.durationMs, offsetMs: range.startMs,
            gain: typeof meta(node).volume === 'number' ? Math.max(0, Math.min(2, meta(node).volume as number)) : 1, otioTrackId: String(index + 1) });
        } else findings.push({ status: 'missing', at: label(node.name, key), occurrenceId: key, details: `待重连音频：${cleanCode(ref.target_url)}` });
      }
      cursor += range.durationMs;
    }
  });

  if (!occurrences.length && !audio.length) throw new Error('未发现可以交换的画面或声音时间段。');
  const baseName = label(root.name, 'OTIO 剪辑');
  const existingNames = new Set((project.editorialSequences ?? []).map(row => row.name.toLocaleLowerCase()));
  let name = baseName, suffix = 2;
  while (existingNames.has(name.toLocaleLowerCase())) name = `${baseName.slice(0, 150)} ${suffix++}`;
  const draftSequence: EditorialSequence = { id: sequenceId, name, occurrences, exchange: { rate, tracks: order } };
  const draftProject = { ...project, shots: [...project.shots, ...shots],
    editorialSequences: [...(project.editorialSequences ?? []), draftSequence], activeEditorialSequenceId: sequenceId };
  let durationMs = editorialClock(draftProject).durationMs;
  const lastAudio = Math.max(durationMs, ...audio.map(row => row.endMs), 0);
  if (lastAudio > durationMs) {
    const gapShot = makeShot('audio-tail-gap-' + lastAudio, '声音尾部空镜', lastAudio - durationMs);
    occurrences.push({ id: generated(), shotId: gapShot.id, sourceInMs: 0, sourceOutMs: lastAudio - durationMs, exchange: { gap: true } });
    durationMs = lastAudio;
  }
  const muteIds = [...new Set([...mutedNativeClipIds, ...[...disabledNative].filter(id => !matchedAudio.has(id) && !inferredEnabledNative.has(id))])];
  if (muteIds.length > 4096) findings.push({ status: 'unexchanged', at: '混音', details: '静音出现超过交换上限，部分原生静音未记录。' });
  draftSequence.audioMix = audio.length || muteIds.length ? {
    ...(audio.length ? { clips: audio } : {}), ...(muteIds.length ? { mutedNativeClipIds: muteIds.slice(0, 4096) } : {}),
  } : undefined;
  const validMarkers = z.array(z.strictObject({ id: z.uuid(), timeMs: z.int().nonnegative(), label: z.string().min(1).max(160),
    occurrenceId: z.uuid().optional() })).max(512).safeParse(meta(root).nativeMarkers);
  if (validMarkers.success) draftSequence.markers = validMarkers.data.filter(row => row.timeMs <= durationMs && (!row.occurrenceId || seen.has(row.occurrenceId)));
  const final = ProjectSchema.parse({ ...draftProject, shots: [...project.shots, ...shots], updatedAt: new Date().toISOString() });
  return { project: final, sequenceId, durationMs, rate, findings, tracks: order };
}
