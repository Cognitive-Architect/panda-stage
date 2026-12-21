import { savedSeriesCutView, savedSeriesSceneModel } from '../../shared/series-saved-scene';
import { lstat } from 'node:fs/promises';
import type { GenesisScriptSource, RoughCutPropFill } from '../../domain/models/genesisScriptSource';
import type { AudioClip, Dialogue, Shot } from '../../domain/models';
import type { Project } from '../../domain/models/project';
import { normalizeSceneResourceName } from '../../domain/scene/sceneResolver';
import type { ScriptPerformancePlan } from '../../domain/scene/scriptPerformancePlanner';
import { occurrenceId } from '../../domain/composition-audio-occurrences';
import { editorialAudioForSpan } from '../../domain/selectors/editorialAudio';
import { editorialClock } from '../../domain/selectors/editorialClock';
import type { SeriesCutGap, SeriesSceneCoverage } from '../../shared/series-production-api';
import { resolveProjectAssetPath } from './project-asset-path';

export const MAX_ROUGH_CUT_GAPS = 120;

export function captureRoughCutGaps(plan: ScriptPerformancePlan) {
  const result: SeriesCutGap[] = [];
  let omitted = 0, historicalOmitted = 0;
  const add = (gap: SeriesCutGap) => {
    if (result.length < MAX_ROUGH_CUT_GAPS) result.push({ ...gap, label: gap.label.slice(0, 500) });
    else {
      omitted++;
      // Exact owned voice rows can be rediscovered from the current saved script.
      if (gap.kind !== 'voice' || !gap.shotId || !gap.dialogueId) historicalOmitted++;
    }
  };
  for (const scene of plan.scenePlan.blocks) {
    if (!scene.included) continue;
    const shotId = scene.createdShotId ?? undefined;
    if (!scene.applicable) {
      add({ kind: 'scene', status: 'unchecked', label: scene.shotName, block: scene.blockIndex });
      continue;
    }
    const common = { shotId, block: scene.blockIndex };
    if (scene.background.queryName && scene.background.status !== 'matched')
      add({ ...common, kind: 'background', status: scene.background.status === 'ambiguous' ? 'decision' : 'missing',
        label: scene.background.queryName, layerId: scene.backgroundLayerId ?? undefined });
    for (const row of scene.cast) {
      const actor = row.match.selectedRef && plan.candidateProject?.characters.find(item => item.id === row.match.selectedRef!.characterId);
      if (row.match.queryName && (row.match.status !== 'matched' || actor?.appearanceStatus === 'placeholder'))
        add({ ...common, kind: 'cast', status: actor?.appearanceStatus === 'placeholder' ? 'substitute' :
          row.match.status === 'ambiguous' ? 'decision' : 'missing', label: row.match.queryName, item: row.index,
          layerId: row.layerId ?? undefined });
    }
    for (const row of scene.props) {
      const ref = row.match.selectedRef;
      const selected = ref?.kind === 'image' ? plan.candidateProject?.assets.find(item => item.id === ref.assetId)?.name
        : ref?.kind === 'animation' ? plan.candidateProject?.animations.find(item => item.id === ref.animationId)?.name : undefined;
      const label = row.match.queryName;
      const different = label && selected && normalizeSceneResourceName(label) !== normalizeSceneResourceName(selected);
      if (label && (row.match.status !== 'matched' || different))
        add({ ...common, kind: 'prop', status: row.match.status === 'ambiguous' ? 'decision' :
          different ? 'substitute' : 'missing', label, item: row.index, layerId: row.layerId ?? undefined, position: row.explicitPosition,
          substituteAssetId: different && ref?.kind === 'image' ? ref.assetId : undefined });
    }
  }
  for (const row of plan.dialogues) {
    if (!row.audioClipId || row.issueCode)
      add({ kind: 'voice', status: row.shotId && row.dialogueId && !row.audioClipId ? 'silent-draft' : 'decision',
        label: row.text || row.speakerName, shotId: row.shotId ?? undefined, dialogueId: row.dialogueId ?? undefined, block: row.blockIndex });
  }
  for (const row of plan.performances) if (row.status === 'issue') {
    add({ kind: 'performance', status: 'decision', label: row.issueMessage || row.actionLabel,
      shotId: row.shotId ?? undefined, layerId: row.layerId ?? undefined, block: row.blockIndex });
  }
  return { gaps: result, omitted, historicalOmitted };
}

export function roughCutPropBinding(project: Project, gap: SeriesCutGap, fills: readonly RoughCutPropFill[]) {
  if (gap.kind !== 'prop') return undefined;
  const takeId = project.shotTakes?.find(set => set.shotId === gap.shotId)?.activeId;
  const matches = fills.filter(fill =>
    fill.shotId === gap.shotId && fill.block === gap.block && fill.item === gap.item && (!gap.layerId || gap.layerId === fill.layerId));
  const specific = matches.find(fill => fill.takeId === takeId);
  if (specific) return specific;
  // A fork can already contain a previously filled layer. Only carry such an
  // association over when the exact layer and source also exist in this take.
  const shot = project.shots.find(shot => shot.id === gap.shotId);
  const inherited = matches.filter(fill => shot?.layers.some(layer => layer.id === fill.layerId));
  // A known physical layer with a changed source still owns the slot. It is
  // a conflict, not authorization to overwrite it or to create a second prop.
  return inherited.find(fill => shot?.layers.some(layer => layer.id === fill.layerId &&
    layer.source.kind === 'asset' && layer.source.assetId === fill.assetId)) ?? inherited[0];
}

export async function roughCutMediaReadable(root: string, relativePath: string): Promise<boolean> {
  const resolved = await resolveProjectAssetPath(root, relativePath);
  const file = resolved && await lstat(resolved).catch(() => null);
  return !!file && file.isFile() && file.size > 0;
}

export async function roughCutVoiceFileMissing(root: string, relativePath: string): Promise<boolean> {
  try { await resolveProjectAssetPath(root, relativePath, { preserveMissingErrors: true }); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
  return false;
}

export type RoughCutMediaEvidence = ((id: string) => boolean) & {
  missing?: (id: string) => boolean;
  damaged?: (id: string) => boolean;
};

type VoiceEvidence = { state: 'playable' | 'silent' | 'repairable' | 'conflict'; detail?: string; clip?: AudioClip };

export function roughCutVoiceEvidence(project: Project, shot: Shot, line: Dialogue, hasMedia: RoughCutMediaEvidence): VoiceEvidence {
  const expected = line.voiceSplice?.clips ?? (line.audioClipId ? [{ id: line.audioClipId }] : []);
  if (!expected.length) return line.preparedAudio
    ? { state: 'conflict', detail: '已有待用录音，请在对白工具核对。' } : { state: 'silent' };
  for (const segment of expected) {
    const clip = shot.audioClips.find(item => item.id === segment.id);
    if (!clip) return { state: 'conflict', detail: '录音片段已改变，请在对白工具核对。' };
    if (clip.muted || clip.volume === 0) return { state: 'conflict', detail: '对白音轨已静音或音量为零。' };
    const media = project.assets.find(asset => asset.id === clip.assetId);
    if (media?.kind !== 'audio' || typeof media.durationMs !== 'number' || media.metadata?.status === 'error' ||
      clip.role !== 'dialogue' || clip.endMs <= clip.startMs || clip.endMs > shot.durationMs || clip.offsetMs < 0 ||
      (!line.voiceSplice && (clip.startMs >= line.endMs || clip.endMs <= line.startMs)) ||
      clip.offsetMs + clip.endMs - clip.startMs > media.durationMs + 1)
      return { state: 'conflict', detail: '录音未按有效对白音轨落位。' };
    if (!hasMedia(media.id)) {
      if (hasMedia.damaged?.(media.id)) return { state: 'conflict', detail: line.voiceSplice
        ? '部分录音文件已损坏或不符原件，请在对白工具核对，保留其他录音。'
        : '录音文件已损坏或不符原件，请在对白工具核对。' };
      const shared = shot.dialogues.some(other => other.id !== line.id &&
        (other.audioClipId === clip.id || other.voiceSplice?.clips.some(item => item.id === clip.id)));
      const locked = shot.effectCues?.some(cue => cue.lockedAudioClipIds?.includes(clip.id));
      if (line.voiceSplice || line.preparedAudio || shared || locked || !hasMedia.missing?.(media.id))
        return { state: 'conflict', detail: line.voiceSplice || shared
          ? '部分录音不可用，请在对白工具核对，保留其他录音。' : '录音当前不可用，请在对白工具核对。' };
      return { state: 'repairable', detail: '原录音文件不可用，可补录本句。', clip };
    }
  }
  return { state: 'playable' };
}

/** Preserve the recorded checklist and also inspect the live take of every
 * surviving line owned by the saved script. A healthy line was not a gap
 * when the journal was created; that cannot suppress new media loss. */
export function savedRoughCutGapTargets(project: Project, recorded: readonly SeriesCutGap[], source: GenesisScriptSource) {
  const targets = [...recorded];
  const key = (shotId: string, dialogueId: string) => shotId + ':' + dialogueId;
  const voiceKeys = new Set(recorded.flatMap(gap => gap.kind === 'voice' && gap.shotId && gap.dialogueId
    ? [key(gap.shotId, gap.dialogueId)] : []));
  for (const owned of source.shots) {
    const shot = project.shots.find(item => item.id === owned.shotId);
    if (!shot) continue;
    const ownedIds = new Set(owned.dialogues.map(row => row.dialogueId));
    for (const line of shot.dialogues) {
      const identity = key(shot.id, line.id);
      if (ownedIds.has(line.id) && !voiceKeys.has(identity)) {
        voiceKeys.add(identity);
        targets.push({ kind: 'voice', status: 'unchecked', shotId: shot.id, dialogueId: line.id, label: line.text.slice(0, 500) });
      }
    }
  }
  return targets;
}

export function checkSavedRoughCutGaps(project: Project, gaps: readonly SeriesCutGap[], hasMedia: RoughCutMediaEvidence = () => true,
  fills: readonly RoughCutPropFill[] = []) {
  return gaps.flatMap((gap): SeriesCutGap[] => {
    const shot = gap.shotId && project.shots.find(item => item.id === gap.shotId);
    if (!shot) return [{ ...gap, status: 'unchecked', shotId: undefined, layerId: undefined, dialogueId: undefined }];
    if (gap.kind === 'voice' && gap.dialogueId) {
      const line = shot.dialogues.find(item => item.id === gap.dialogueId);
      if (!line) return [{ ...gap, status: 'unchecked', dialogueId: undefined }];
      const evidence = roughCutVoiceEvidence(project, shot, line, hasMedia);
      if (evidence.state === 'playable') return [];
      return [{ ...gap, label: line.text.slice(0, 500),
        status: evidence.state === 'silent' ? 'silent-draft' : evidence.state === 'repairable' ? 'missing' : 'decision',
        detail: evidence.detail }];
    }
    if (gap.kind === 'prop' || gap.kind === 'background' || gap.kind === 'cast') {
      const target = normalizeSceneResourceName(gap.label);
      const binding = roughCutPropBinding(project, gap, fills);
      const layerId = gap.layerId ?? binding?.layerId;
      // A nameless missing prop slot needs its own saved association. A
      // manually placed same-name prop may belong to another slot in this shot.
      const layers = layerId ? shot.layers.filter(layer => layer.id === layerId)
        : gap.kind === 'prop' ? [] : shot.layers;
      const found = layers.some(layer => {
        const source = layer.source;
        if (gap.kind === 'prop' && layer.id === shot.backgroundLayerId || gap.kind === 'background' && layer.id !== shot.backgroundLayerId) return false;
        if (gap.kind === 'cast' && source.kind === 'character')
          return project.characters.some(actor => actor.id === source.characterId && actor.appearanceStatus !== 'placeholder' &&
            normalizeSceneResourceName(actor.name) === target);
        if (binding) return source.kind === 'asset' && source.assetId === binding.assetId &&
          project.assets.some(asset => asset.id === binding.assetId && asset.kind === 'image' && hasMedia(asset.id));
        if (gap.kind !== 'cast' && source.kind === 'asset')
          return project.assets.some(asset => asset.id === source.assetId && normalizeSceneResourceName(asset.name) === target && hasMedia(asset.id));
        if (gap.kind === 'prop' && source.kind === 'animation')
          return project.animations.some(asset => asset.id === source.animationId && normalizeSceneResourceName(asset.name) === target);
        return false;
      });
      if (found) return [];
      if (gap.layerId && !layers.length) return [{ ...gap, status: 'unchecked', layerId: undefined }];
    }
    return [gap];
  });
}

export function roughCutSceneSelection(project: Project, source: GenesisScriptSource) {
  const sources = source.shots.slice(0, 120);
  const included = new Set(sources.map(row => row.shotId));
  const view = savedSeriesCutView(project);
  const all = editorialClock(view).spans.filter(span => included.has(span.shot.id));
  const onCut = new Set(all.filter(span => !span.occurrence?.exchange?.gap).map(span => span.shot.id));
  const gapOnly = new Set(all.filter(span => span.occurrence?.exchange?.gap && !onCut.has(span.shot.id)).map(span => span.shot.id));
  return { view, sources, spans: all.slice(0, 240), onCut, gapOnly, omittedScenes: source.shots.length - sources.length,
    omittedOccurrences: Math.max(0, all.length - 240) };
}

export function readRoughCutSceneCoverage(project: Project, selection: ReturnType<typeof roughCutSceneSelection>,
  hasMedia: RoughCutMediaEvidence): SeriesSceneCoverage {
  const { view, sources, spans, onCut, gapOnly, omittedScenes, omittedOccurrences } = selection;
  const presentShots = new Set(project.shots.map(shot => shot.id));
  const sequenceId = view.activeEditorialSequenceId;
  return { clock: sequenceId && !project.activeEditorialSequenceId ? 'saved-default-cut' : 'saved-active-cut',
    audioReview: 'not-listened', sequenceId, ...(sequenceId && { savedModel: savedSeriesSceneModel(project) }),
    omittedScenes, omittedOccurrences, scenes: sources.map(source => {
      const appearances = spans.filter(span => span.shot.id === source.shotId);
      return { shotId: source.shotId, label: source.scriptName.slice(0, 160),
        status: !presentShots.has(source.shotId) ? 'missing-shot' : onCut.has(source.shotId) ? 'on-cut' :
          gapOnly.has(source.shotId) ? 'gap-only' : 'off-cut',
        occurrences: appearances.map(span => {
          const { occurrence, shot, startMs, endMs, sourceInMs, sourceOutMs } = span;
          const take = project.shotTakes?.find(set => set.shotId === shot.id);
          const takeId = occurrence?.takeId ?? take?.activeId;
          const target = { occurrenceId: occurrence?.id, takeId, startMs, endMs, sourceInMs, sourceOutMs };
          if (occurrence?.exchange?.gap || takeId && !take?.takes.some(row => row.id === takeId)) {
            return { ...target, voice: occurrence?.exchange?.gap ? 'gap' : 'take-unavailable', positionedLines: 0,
              pendingLineIds: [], omittedPendingLines: 0 };
          }
          const lines = new Map(shot.dialogues.map(line => [line.id, line]));
          const clips = new Map(shot.audioClips.map(clip => [clip.id, clip]));
          const scheduledIds = new Set(editorialAudioForSpan(view, span).map(item => item.id));
          const pending: string[] = [];
          let positionedLines = 0;
          for (const baseline of source.dialogues) {
            const line = lines.get(baseline.dialogueId);
            const range = line ?? baseline;
            if (!range.text.trim() || range.startMs >= sourceOutMs || range.endMs <= sourceInMs) continue;
            const voice = line && roughCutVoiceEvidence(project, shot, line, hasMedia);
            const selectedClips = line?.voiceSplice?.clips.map(clip => clip.id) ?? (line?.audioClipId ? [line.audioClipId] : []);
            const visibleVoice = selectedClips.some(id => {
              const clip = clips.get(id);
              const scheduledId = occurrence ? occurrenceId(occurrence.id, [], id) : id;
              return scheduledIds.has(scheduledId) && clip && clip.startMs < Math.min(sourceOutMs, range.endMs) && clip.endMs > Math.max(sourceInMs, range.startMs);
            });
            if (voice?.state === 'playable' && visibleVoice) positionedLines++;
            else pending.push(baseline.dialogueId);
          }
          return { ...target, voice: pending.length ? 'pending' : positionedLines ? 'positioned' : 'no-scripted-lines',
            positionedLines, pendingLineIds: pending.slice(0, 24), omittedPendingLines: Math.max(0, pending.length - 24) };
        }) };
    }) };
}
