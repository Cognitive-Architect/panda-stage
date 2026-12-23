import { recordingTailTrimNotice, resolveRecordingSourceRange } from '../audio-contract';
import { readShotTake, shotTakeOverrides } from './RehearsalChanges';
import { occurrenceId } from '../composition-audio-occurrences';
import { EditorialPresentationSchema, EditorialSubtitleSchema, type EditorialPresentation, type EditorialSubtitle } from '../models/editorialPresentation';
import type { EditorialSequence } from '../models/editorialSequence';
import { LayerSchema } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { saveEditorialSequence } from './EditorialSequenceService';
import { resolveCompositionDialogues } from '../composition-playback';
import { buildDialogueSubtitleCues, resolveDialogueSubtitleStyle, resolveActiveSubtitleCaptions } from '../../shared/preview/dialogue-subtitle';
import { compareSubtitleCuePriority, subtitleTextAtTime, type SubtitleCue } from '../../shared/preview/subtitle-engine';
import { editorialCrosscutVoice } from '../selectors/editorialSpeech';
import { editorialAudioInterval } from '../selectors/editorialAudio';
import { mapProjectTime } from '../selectors/projectTime';
import { visibleExportSourceRectangle } from '../../shared/export-output-profile';
import { layoutSubtitleStack, layoutSubtitleText, presentationCaptionArea, subtitleStyleOrDefault } from '../../shared/preview/subtitle-layout';

const parseStamp = (text: string) => {
  const match = /^(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})$/u.exec(text.trim());
  if (!match) return undefined;
  const [, h, m, s, f] = match;
  const ms = Number(h) * 3_600_000 + Number(m) * 60_000 + Number(s) * 1000 + Number(f);
  return Number.isSafeInteger(ms) ? ms : undefined;
};
const formatStamp = (time: number) => [Math.floor(time / 3_600_000), Math.floor(time / 60_000) % 60, Math.floor(time / 1000) % 60]
  .map(value => String(value).padStart(2, '0')).join(':') + ',' + String(time % 1000).padStart(3, '0');

export function inspectSrt(input: string, durationMs: number, styleId?: string,
  { allowOneMsRecordingTailTrim = false } = {}) {
  if (input.length > 2_000_000) throw new Error('字幕文件过大，单次最多处理 2 MB 文本。');
  const issues: { block: number; message: string }[] = [];
  const cues: EditorialSubtitle[] = [];
  const sections = input.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n').trim().split(/\n[ \t]*\n/u);
  if (sections.length > 4096) throw new Error('字幕超过 4096 条，请拆分文件。');
  sections.forEach((section, index) => {
    const lines = section.split('\n');
    if (/^\d+$/u.test(lines[0]?.trim() ?? '')) lines.shift();
    const [head, ...rest] = lines;
    const [left, right] = head?.split(/\s*-->\s*/u) ?? [];
    const startMs = left && parseStamp(left);
    const requestedEndMs = right && parseStamp(right.split(/\s+/u)[0] ?? '');
    const range = typeof startMs === 'number' && typeof requestedEndMs === 'number'
      ? resolveRecordingSourceRange(startMs, requestedEndMs, durationMs, allowOneMsRecordingTailTrim) : undefined;
    const text = rest.join('\n').trim();
    if (!range || !text || text.length > 6000) {
      if (section) issues.push({ block: index + 1, message: '字幕文字或时间无效，或超出所选作品。' });
      return;
    }
    if (right?.trim().includes(' ') || /<\/?[bui]|<font/iu.test(text))
      issues.push({ block: index + 1, message: 'SRT 的内联样式或位置不能与作品样式无损交换，按纯文本导入。' });
    const plain = text.replace(/<\/?(?:b|u|i|s|font)(?:\s+[^>]+)?>/giu, '').trim();
    if (plain) {
      if (range.sourceTailTrimmedMs) issues.push({ block: index + 1, message: recordingTailTrimNotice });
      cues.push(EditorialSubtitleSchema.parse({ id: crypto.randomUUID(), text: plain,
        startMs: range.startMs, endMs: range.endMs, styleId }));
    }
  });
  return { cues: cues.sort((a, b) => a.startMs - b.startMs), issues };
}

type ProjectedCaption = { row: EditorialSubtitle; occurrenceId: string;
  priorityClock: Pick<SubtitleCue, 'id' | 'startMs' | 'endMs'>;
  textClock: SubtitleCue; sourceCue: SubtitleCue; followsVoice: boolean;
  style: ReturnType<typeof resolveDialogueSubtitleStyle> };
const captionProjections = new WeakMap<Project, ProjectedCaption[] | undefined>();

/** The same native caption timings are used by SRT, Preview and hidden
 * Export. Explicit subtitle tracks and manually authored timing stay separate. */
function crosscutCaptions(view: Project): ProjectedCaption[] | undefined {
  if (captionProjections.has(view)) return captionProjections.get(view);
  const sequence = editorialSequence(view);
  const voices = editorialCrosscutVoice(view);
  if (!sequence || sequence.subtitleCues !== undefined || !voices.size) {
    captionProjections.set(view, undefined);
    return undefined;
  }
  const { spans } = editorialClock(view);
  let followed = false;
  const captions = spans.flatMap(span => {
    const lines = resolveCompositionDialogues(view, span.shot);
    const byId = new Map(lines.map(line => [line.id, line]));
    return buildDialogueSubtitleCues(lines).flatMap(cue => {
      const line = byId.get(cue.id)!;
      const id = occurrenceId(span.occurrence!.id, [], line.id);
      const following = line.audioClipId && !line.subtitleWindow && !line.voiceSplice && line.audioDurationMode === 'auto'
        ? voices.get(occurrenceId(span.occurrence!.id, [], line.audioClipId)) : undefined;
      if (following) followed = true;
      const nativeStart = Math.max(span.sourceInMs, cue.startMs), nativeEnd = Math.min(span.sourceOutMs, cue.endMs);
      if (!following && nativeStart >= nativeEnd) return [];
      const { localStart, localEnd } = editorialAudioInterval(span, nativeStart, nativeEnd);
      const startMs = following?.startMs ?? span.startMs + localStart;
      const endMs = following?.endMs ?? span.startMs + localEnd;
      const row = { id, text: line.text, startMs, endMs, styleId: line.subtitleStyleId, anchorY: line.subtitleAnchorY };
      // Sequence time is used only to order a caption against a different
      // occurrence. Within one shot, the native source precedence wins.
      const { startMs: spanStart, sourceInMs, sourceOutMs, rate, reverse } = span;
      const priorityClock = following ? { id: cue.id, startMs, endMs } : { id: cue.id,
        startMs: spanStart + Math.round((reverse ? sourceOutMs - cue.endMs : cue.startMs - sourceInMs) / rate),
        endMs: spanStart + Math.round((reverse ? sourceOutMs - cue.startMs : cue.endMs - sourceInMs) / rate),
      };
      return [{ row, priorityClock, occurrenceId: span.occurrence!.id,
        followsVoice: Boolean(following), sourceCue: cue, textClock: following ? { ...cue, id, startMs, endMs } : cue,
        style: resolveDialogueSubtitleStyle(view.subtitleStyles, span.shot, line, view.characters) }];
    });
  }).sort((a, b) => a.row.startMs - b.row.startMs);
  const result = followed ? captions : undefined;
  captionProjections.set(view, result);
  return result;
}

/** Frozen picture dependencies for native caption projection. */
export function crosscutCaptionVisualInputs(project: Project) {
  return crosscutCaptions(project);
}

export function editorialSubtitles(project: Project, sequenceId: string): EditorialSubtitle[] {
  const view = editorialView(project, sequenceId), sequence = editorialSequence(view)!;
  if (sequence.subtitleCues) return [...sequence.subtitleCues];
  const projected = crosscutCaptions(view);
  if (projected) return projected.flatMap(({ row }) => row.startMs < row.endMs ? [row] : []);
  return editorialClock(view).spans.flatMap(span => resolveCompositionDialogues(view, span.shot).flatMap(line => {
    if (line.subtitleHidden) return [];
    const a = Math.max(span.sourceInMs, line.subtitleWindow?.startMs ?? line.startMs);
    const b = Math.min(span.sourceOutMs, line.subtitleWindow?.endMs ?? line.endMs);
    if (b <= a) return [];
    const startMs = span.startMs + Math.round((span.reverse ? span.sourceOutMs - b : a - span.sourceInMs) / span.rate);
    const endMs = Math.min(span.endMs, span.startMs + Math.round((span.reverse ? span.sourceOutMs - a : b - span.sourceInMs) / span.rate));
    return endMs > startMs ? [{ id: occurrenceId(span.occurrence?.id ?? span.shot.id, [], line.id), text: line.text,
      startMs, endMs, styleId: line.subtitleStyleId, anchorY: line.subtitleAnchorY }] : [];
  })).sort((a, b) => a.startMs - b.startMs);
}

export function writeSrt(cues: readonly EditorialSubtitle[]) {
  return { text: [...cues].sort((a, b) => a.startMs - b.startMs).map((cue, index) =>
    `${index + 1}\n${formatStamp(cue.startMs)} --> ${formatStamp(cue.endMs)}\n${cue.text}`).join('\n\n') + (cues.length ? '\n' : ''),
    omittedStyleCount: cues.filter(cue => cue.styleId || cue.anchorY !== undefined).length };
}

export function sequenceSubtitleCaptions(project: Project, timeMs: number, side: 'incoming' | 'outgoing' | 'overlay' = 'incoming') {
  const explicit = editorialSequence(project)?.subtitleCues;
  const projected = explicit ? undefined : crosscutCaptions(project);
  if (!explicit && !projected) return undefined;
  const position = mapProjectTime(project, timeMs);
  const transition = position.transition;
  // Wipes clip the picture and fades can hide both sides. Explicit
  // sequence cues also stay above a dissolve from its first frame.
  const overlay = transition && transition.kind !== 'cut' && (explicit !== undefined || transition.kind !== 'dissolve');
  if (side === 'overlay' && !overlay) return undefined;
  if (explicit) return side !== (overlay ? 'overlay' : 'incoming') ? [] : explicit.filter(cue => cue.startMs <= timeMs && timeMs < cue.endMs).map(cue => ({
    id: cue.id, text: cue.text, anchorY: cue.anchorY, style: project.subtitleStyles.find(style => style.id === cue.styleId) ?? project.subtitleStyles[0],
  }));
  if (!projected || side === 'outgoing' && !transition) return undefined;
  const occurrence = side === 'outgoing' ? transition!.outgoingOccurrenceId : position.occurrenceId;
  const localTime = (id: string) => transition && id === transition.outgoingOccurrenceId
    ? transition.outgoingTimeMs : position.shotLocalTimeMs;
  const native = (cue: ProjectedCaption, owner: string | undefined) => {
    if (cue.occurrenceId !== owner) return false;
    const time = localTime(cue.occurrenceId);
    return cue.sourceCue.startMs <= time && time < cue.sourceCue.endMs;
  };
  // A timing-preserving cut immediately shows the incoming shot.
  const visibleSide = overlay ? 'overlay'
    : transition?.kind === 'dissolve' && transition.progress < 0.5 ? 'outgoing' : 'incoming';
  const active = projected.filter(cue => cue.followsVoice && cue.row.startMs <= timeMs && timeMs < cue.row.endMs);
  // While a voice is above the transition, lay out both pictures' replies
  // in that same stack. Otherwise their individual bottom rows collide.
  if (overlay && active.length && side !== 'overlay') return [];
  const moved = visibleSide === side ? active : [];
  // Override only where a moved cue must be shown or its old native display
  // suppressed. Other frames retain the renderer's exact per-shot behavior.
  if (!moved.length && (side === 'overlay' || !projected.some(cue => cue.followsVoice && native(cue, occurrence)))) return undefined;
  // The native stack belongs to the current picture and keeps its source
  // priority, even in reverse. Moved cues compete by their new absolute
  // times, including against unmoved captions from their original shot.
  const stacks = moved.map(cue => [cue]);
  for (const owner of side === 'overlay' ? [occurrence, transition?.outgoingOccurrenceId] : [occurrence]) {
    const nativeStack = projected.filter(cue => !cue.followsVoice && native(cue, owner)).sort((a, b) =>
      compareSubtitleCuePriority(a.sourceCue, b.sourceCue)).reverse();
    if (nativeStack.length) stacks.push(nativeStack);
  }
  const ordered: ProjectedCaption[] = [];
  while (stacks.length) {
    stacks.sort((a, b) => compareSubtitleCuePriority(a.at(-1)!.priorityClock, b.at(-1)!.priorityClock));
    ordered.push(stacks[0]!.pop()!);
    if (!stacks[0]!.length) stacks.shift();
  }
  return ordered.map(({ row, textClock, followsVoice, style, occurrenceId }) => ({ id: row.id, anchorY: row.anchorY,
    text: subtitleTextAtTime(textClock, followsVoice ? timeMs : localTime(occurrenceId)), style }));
}

/**
 * Sample caption boundaries on the actual delivered sequence clock. These
 * estimates flag layout work; only the output preview proves the pixels.
 */
export function inspectPresentationCaptionLayout(project: Project, startMs = 0, endMs = editorialClock(project).durationMs) {
  const sequence = editorialSequence(project);
  const viewport = sequence?.subtitleViewport;
  if (!sequence || !viewport) return undefined;
  const area = presentationCaptionArea(project.width, project.height, viewport);
  const cues = editorialSubtitles(project, sequence.id).filter(row => row.startMs < endMs && row.endMs > startMs);
  const times = new Set(cues.flatMap(row => [Math.max(startMs, row.startMs), Math.min(endMs, row.endMs) - 1]));
  for (const span of editorialClock(project).spans) if (span.startMs >= startMs && span.startMs < endMs) times.add(span.startMs);
  const findings: { id: string; shotId: string; shotName: string; timeMs: number; text: string; style: ReturnType<typeof subtitleStyleOrDefault>; truncated: boolean; overlap: boolean }[] = [];
  const seen = new Set<string>();
  for (const timeMs of [...times].sort((a, b) => a - b)) {
    const frame = mapProjectTime(project, timeMs);
    if (!frame.shot) continue;
    for (const side of (frame.transition ? ['incoming', 'outgoing', 'overlay'] : ['incoming']) as ('incoming' | 'outgoing' | 'overlay')[]) {
      const shot = side === 'outgoing' ? frame.transition!.outgoingShot : frame.shot;
      const at = side === 'outgoing' ? frame.transition!.outgoingTimeMs : frame.shotLocalTimeMs;
      const native = () => {
        const owner = { ...shot, dialogues: resolveCompositionDialogues(project, shot) };
        return resolveActiveSubtitleCaptions(project.subtitleStyles, buildDialogueSubtitleCues(owner.dialogues), at, owner, project.characters);
      };
      const captions = sequenceSubtitleCaptions(project, timeMs, side) ?? (side === 'overlay' ? [] : native());
      const positioned = layoutSubtitleStack(captions, project.height, area, viewport.subtitleAnchorY);
      for (const row of positioned) {
        const style = subtitleStyleOrDefault(row.style);
        const layout = layoutSubtitleText(row.text, style, area);
        const truncated = layout.truncated || layout.lineCount * layout.fontSize * 1.25 > row.height - area.verticalPadding * 2 + .001;
        const key = [row.id, shot.id, truncated, row.overcrowded, style.fontFamily].join('/');
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({ id: row.id, shotId: shot.id, shotName: shot.name, timeMs, text: row.text, style, truncated, overlap: row.overcrowded });
      }
    }
  }
  return { count: cues.length, findings };
}

export function saveSequenceSubtitles(project: Project, sequenceId: string, value: EditorialSubtitle[]) {
  const sequence = editorialSequence(project, sequenceId);
  if (!sequence) throw new Error('找不到字幕所属的作品序列。');
  return saveEditorialSequence(project, { ...sequence, subtitleCues: value });
}

export function saveSequencePresentation(project: Project, sequenceId: string, profile: EditorialPresentation) {
  const sequence = editorialSequence(project, sequenceId);
  if (!sequence) throw new Error('找不到包装所属的作品序列。');
  return saveEditorialSequence(project, { ...sequence, presentations: [
    ...(sequence.presentations ?? []).filter(row => row.id !== profile.id), EditorialPresentationSchema.parse(profile),
  ] });
}

export function projectEditorialPresentation(project: Project, sequenceId: string, profileId: string) {
  const view = editorialView(project, sequenceId), sequence = editorialSequence(view)!;
  const profile = sequence.presentations?.find(row => row.id === profileId);
  if (!profile) throw new Error('找不到该包装规格。');
  const intro = project.shots.find(shot => shot.id === profile.introShotId);
  const outro = project.shots.find(shot => shot.id === profile.outroShotId);
  const shift = intro?.durationMs ?? 0;
  const occurrence = (shot: Shot, key: string) =>
    ({ id: occurrenceId(profile.id, [], key), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs });
  const occurrences = [...(intro ? [occurrence(intro, 'intro')] : []), ...sequence.occurrences,
    ...(outro ? [occurrence(outro, 'outro')] : [])];
  const shifted = (n: number) => n + shift;
  const contentCues = sequence.subtitleCues ?? (profile.subtitleFit !== 'viewport' && profile.subtitleAnchorY !== undefined ? editorialSubtitles(view, sequenceId) : undefined);
  const subtitleCues = contentCues?.map(row => ({ ...row, startMs: shifted(row.startMs), endMs: shifted(row.endMs),
    anchorY: profile.subtitleFit === 'viewport' ? row.anchorY : profile.subtitleAnchorY ?? row.anchorY }));
  if (subtitleCues) {
    const creditCues = (shot: Shot, offset: number, label: string) => resolveCompositionDialogues(view, shot).filter(line => !line.subtitleHidden)
      .map(line => ({ id: occurrenceId(profile.id, [], label + line.id), text: line.text, styleId: line.subtitleStyleId,
        startMs: offset + (line.subtitleWindow?.startMs ?? line.startMs), endMs: offset + (line.subtitleWindow?.endMs ?? line.endMs),
        anchorY: profile.subtitleFit === 'viewport' ? line.subtitleAnchorY : profile.subtitleAnchorY ?? line.subtitleAnchorY }));
    if (intro) subtitleCues.unshift(...creditCues(intro, 0, 'intro-'));
    if (outro) subtitleCues.push(...creditCues(outro, shift + editorialClock(view).durationMs, 'outro-'));
  }
  const nextSequence: EditorialSequence = { ...sequence, occurrences, ...(subtitleCues ? { subtitleCues } : {}),
    ...(profile.hideSubtitles ? { subtitleCues: [] } : {}),
    ...(profile.subtitleFit === 'viewport' ? { subtitleViewport: { width: profile.width, height: profile.height, fit: profile.fit, cropPosition: profile.cropPosition, subtitleAnchorY: profile.subtitleAnchorY } } : {}),
    range: sequence.range ? { startMs: shifted(sequence.range.startMs), endMs: shifted(sequence.range.endMs) } : undefined,
    markers: sequence.markers?.map(marker => ({ ...marker, timeMs: shifted(marker.timeMs) })),
    audioMix: sequence.audioMix ? { ...sequence.audioMix, clips: sequence.audioMix.clips?.map(row => ({ ...row,
      startMs: shifted(row.startMs), endMs: shifted(row.endMs) })),
      buses: sequence.audioMix.buses ? Object.fromEntries(Object.entries(sequence.audioMix.buses).map(([id, bus]) => [id, { ...bus,
        keys: bus.keys?.map(key => ({ ...key, timeMs: shifted(key.timeMs) })) }])) : undefined } : undefined,
  };
  const ids = new Set(occurrences.map(row => row.shotId));
  const watermark = profile.watermark && project.assets.find(item => item.id === profile.watermark?.assetId && item.kind === 'image');
  const viewport = visibleExportSourceRectangle(project.width, project.height, profile.width, profile.height,
    profile.fit === 'cover' ? 'crop' : 'fit', profile.cropPosition);
  const coverageWidth = viewport.right - viewport.left, coverageHeight = viewport.bottom - viewport.top;
  const paint = (shot: Shot): Shot => {
    if (!ids.has(shot.id)) return shot;
    const z = Math.max(0, ...shot.layers.map(layer => layer.zIndex));
    const additions: Shot['layers'] = [];
    if (profile.grade) additions.push(LayerSchema.parse({
      id: occurrenceId(profile.id, [], shot.id + ':grade'), name: '交付统一调色', source: { kind: 'control' }, anchor: 'center',
      x: project.width / 2, y: project.height / 2, zIndex: z + 1, visible: false, locked: true, flipX: false,
      adjustment: { enabled: true, scope: { kind: 'below' } },
      effectStack: [{ id: occurrenceId(profile.id, [], shot.id + ':effect'), enabled: true,
        settings: { kind: 'grade', hue: 0, ...profile.grade } }],
    }));
    if (profile.watermark && watermark?.kind === 'image') {
      const goalWidth = coverageWidth * profile.watermark.scale;
      const scale = Math.min(goalWidth / watermark.width, coverageHeight * 0.18 / watermark.height);
      additions.push(LayerSchema.parse({ id: occurrenceId(profile.id, [], shot.id + ':mark'), name: '交付水印',
        source: { kind: 'asset', assetId: watermark.id }, anchor: 'center', x: viewport.right - coverageWidth * 0.06 - watermark.width * scale / 2,
        y: viewport.bottom - coverageHeight * 0.06 - watermark.height * scale / 2, scaleX: scale, scaleY: scale,
        opacity: profile.watermark.opacity, zIndex: z + 2, locked: true, flipX: false, cameraSpace: 'screen',
      }));
    }
    const camera = profile.centerX !== undefined || profile.centerY !== undefined
      ? { mode: 'manual' as const, keys: (shot.camera?.keys.length ? shot.camera.keys : [{ timeMs: 0, centerX: project.width / 2,
        centerY: project.height / 2, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const }]).map(key => ({
        ...key, centerX: profile.centerX === undefined ? key.centerX : project.width * profile.centerX,
        centerY: profile.centerY === undefined ? key.centerY : project.height * profile.centerY,
      })) } : shot.camera;
    return { ...shot, layers: [...shot.layers, ...additions], camera };
  };
  const packaged = view.shots.map(paint);
  const shotTakes = view.shotTakes?.map(set => {
    if (!ids.has(set.shotId)) return set;
    const formal = view.shots.find(row => row.id === set.shotId)!;
    const dressed = packaged.find(row => row.id === formal.id)!;
    return { ...set, takes: set.takes.map(take => take.id === set.activeId ? take : { ...take,
      overrides: shotTakeOverrides(dressed, paint(readShotTake(formal, take.overrides))) }) };
  });
  return { project: { ...view, shots: packaged, shotTakes,
    editorialSequences: view.editorialSequences!.map(row => row.id === sequenceId ? nextSequence : row) }, profile, prependedMs: shift };
}
