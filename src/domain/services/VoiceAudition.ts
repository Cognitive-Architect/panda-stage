import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import type { VoiceAuditionInput, VoiceSampleSearch } from '../models/voiceAudition';

const norm = (value: string) => value.normalize('NFKC').trim().toLowerCase();
const transcript = (value: string) => norm(value).replace(/[\p{P}\s]/gu, '');
const voicedMime = (mime: string) => mime === 'audio/wav' || mime === 'audio/mpeg';

/** Local catalog labels are human notes, not voice identification or a rights grant. */
export function findVoiceSamples(project: Project, search: VoiceSampleSearch) {
  const filters = Object.entries({
    '音色': search.voice, '语速': search.pace, '口音': search.accent, '演法': search.performance,
  }).flatMap(([field, value]) => value ? [norm(field + ':' + value)] : []);
  const query = norm(search.query ?? '');
  const available = project.assets.flatMap(asset => {
    if (asset.kind !== 'audio' || !asset.sha256 || !asset.durationMs || asset.metadata?.status === 'error' ||
        !voicedMime(asset.mimeType) || (asset.usage && asset.usage !== 'dialogue' && asset.usage !== 'uncategorized')) return [];
    const keywords = asset.keywords ?? [];
    if (query && ![asset.name, ...keywords].some(label => norm(label).includes(query))) return [];
    if (!filters.every(filter => keywords.some(label => norm(label) === filter))) return [];
    return [{ assetId: asset.id, name: asset.name, sha256: asset.sha256, durationMs: asset.durationMs, keywords,
      voiceCode: keywords.find(label => norm(label).startsWith('编号:'))?.split(/[:：]/u).slice(1).join(':'),
      kind: 'local-sample' as const, originalVoice: 'unverified' as const, rights: 'unverified' as const }];
  });
  return { total: available.length, rows: available.slice(search.offset, search.offset + 50) };
}

const requireShot = (project: Project, id: string): Shot => {
  const shot = project.shots.find(shot => shot.id === id);
  if (!shot) throw new Error('未找到已选镜头。');
  return shot;
};
const requireLine = (shot: Shot, id: string) => {
  const line = shot.dialogues.find(line => line.id === id);
  if (!line || line.endMs <= line.startMs || !transcript(line.text)) throw new Error('请选一条已排轴的对白。');
  if ('voiceSplice' in line && line.voiceSplice) throw new Error('此对白已分段替录。请先准备独立的完整试录，不能只借用其中一段。');
  return line;
};
type Range = { startMs: number; endMs: number };
const within = (range: Range, bounds: Range) => range.startMs >= bounds.startMs && range.endMs <= bounds.endMs && range.endMs > range.startMs;

export function buildVoiceAudition(project: Project, input: VoiceAuditionInput, nextId: () => string) {
  const shot = requireShot(project, input.shotId);
  const targets = input.targets.map(target => {
    const line = requireLine(shot, target.dialogueId), window = target.range ?? { startMs: line.startMs, endMs: line.endMs };
    if (!within(window, line)) throw new Error('圈选须落在当前对白内。');
    if (line.audioClipId && (shot.dialogues.some(other => other.id !== line.id && other.audioClipId === line.audioClipId) ||
        shot.effectCues?.some(cue => cue.audioClipIds.includes(line.audioClipId!) || cue.lockedAudioClipIds?.includes(line.audioClipId!) ||
          cue.driver.kind === 'audio' && cue.driver.id === line.audioClipId)))
      throw new Error('这条录音与其它对白或音效联动，不能作为单独试音。');
    return { line, window };
  });
  if (targets.some(({ window }, index) => targets.some(({ window: other }, i) => index !== i &&
    window.startMs < other.endMs && other.startMs < window.endMs))) throw new Error('先选择不重叠的搭档台词。');

  const identities = new Set<string>();
  return input.pairs.map(pair => {
    const items = pair.recordings.map((recording, index) => {
      const origin = requireShot(project, recording.shotId), source = requireLine(origin, recording.dialogueId), target = targets[index]!;
      if (origin.id === shot.id) throw new Error('请在独立试音镜头排录，再用原场对比。');
      if (transcript(source.text) !== transcript(target.line.text)) throw new Error('试录与目标须是同一句对白；样音不能冒充试演。');
      const clip = origin.audioClips.find(row => row.id === source.audioClipId && row.role === 'dialogue' && !row.muted && row.volume > 0);
      const asset = project.assets.find(row => row.id === clip?.assetId);
      if (!clip || !asset || asset.kind !== 'audio' || !asset.sha256 || !asset.durationMs ||
          !voicedMime(asset.mimeType) || asset.metadata?.status === 'error' ||
          origin.dialogues.some(row => row.id !== source.id && row.audioClipId === clip.id))
        throw new Error('试录须有可追溯、单独绑定的有声对白；合成一轨的搭档请分别导入。');
      const available = { startMs: Math.max(source.startMs, clip.startMs),
        endMs: Math.min(source.endMs, clip.endMs, clip.startMs + asset.durationMs - clip.offsetMs) };
      const range = recording.range ?? available;
      const duration = range.endMs - range.startMs;
      if (!within(range, available) || duration > target.window.endMs - target.window.startMs)
        throw new Error('试录片段须落在原对白内，且能原速放入圈选范围。');
      const clipId = target.line.audioClipId ?? nextId();
      const offsetMs = clip.offsetMs + range.startMs - clip.startMs, gain = recording.gain ?? Math.min(1, clip.volume);
      return { target: target.line, previewClip: { ...clip, id: clipId, name: '试音', offsetMs, volume: gain,
        startMs: target.window.startMs, endMs: target.window.startMs + duration }, evidence: {
        targetDialogueId: target.line.id, trialShotId: origin.id, trialDialogueId: source.id, originalClipId: clip.id,
        trialAssetId: asset.id, sha256: asset.sha256, name: asset.name,
        voiceCode: asset.keywords?.find(label => norm(label).startsWith('编号:'))?.split(/[:：]/u).slice(1).join(':'),
        sourceStartMs: offsetMs, sourceEndMs: offsetMs + duration, gain, kind: 'bound-trial' as const,
        originalVoice: 'unverified' as const, rights: 'unverified' as const,
      } };
    });
    if (new Set(items.map(row => row.evidence.sha256)).size !== items.length)
      throw new Error('同一个录音不能同时冒充两位独立搭档。');
    const signature = JSON.stringify(items.map(({ evidence }) => [evidence.sha256, evidence.sourceStartMs, evidence.sourceEndMs]));
    if (identities.has(signature)) throw new Error('这个搭档组合已经在试听中。');
    identities.add(signature);
    const changed = new Map(items.map(row => [row.target.id, row.previewClip]));
    const original = new Map(items.flatMap(item => item.target.audioClipId ? [[item.target.audioClipId, item.previewClip] as const] : []));
    const candidate: Project = { ...project, shots: project.shots.map(row => row.id !== shot.id ? row : {
      ...shot, dialogues: row.dialogues.map(line => changed.has(line.id) ? { ...line, audioClipId: changed.get(line.id)!.id } : line),
      audioClips: [...row.audioClips.map(clip => original.get(clip.id) ?? clip), ...items.flatMap(item => item.target.audioClipId ? [] : [item.previewClip])],
    }) };
    return { project: candidate, evidence: items.map(row => row.evidence) };
  });
}
