import type { RoughCutPropFill } from '../../domain/models/genesisScriptSource';
import type { Project } from '../../domain/models/project';
import { normalizeSceneResourceName } from '../../domain/scene/sceneResolver';
import type { ScriptPerformancePlan } from '../../domain/scene/scriptPerformancePlanner';
import type { SeriesCutGap } from '../../shared/series-production-api';

export function captureRoughCutGaps(plan: ScriptPerformancePlan) {
  const result: SeriesCutGap[] = [];
  let omitted = 0;
  const add = (gap: SeriesCutGap) => {
    if (result.length < 120) result.push({ ...gap, label: gap.label.slice(0, 500) });
    else omitted++;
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
  return { gaps: result, omitted };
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

export function checkSavedRoughCutGaps(project: Project, gaps: readonly SeriesCutGap[], hasMedia: (id: string) => boolean = () => true,
  fills: readonly RoughCutPropFill[] = []) {
  return gaps.flatMap((gap): SeriesCutGap[] => {
    const shot = gap.shotId && project.shots.find(item => item.id === gap.shotId);
    if (!shot) return [{ ...gap, status: 'unchecked', shotId: undefined, layerId: undefined, dialogueId: undefined }];
    if (gap.kind === 'voice' && gap.dialogueId) {
      const line = shot.dialogues.find(item => item.id === gap.dialogueId);
      const clip = line?.audioClipId && shot.audioClips.find(item => item.id === line.audioClipId);
      if (!line) return [{ ...gap, status: 'unchecked', dialogueId: undefined }];
      const media = clip ? project.assets.find(asset => asset.id === clip.assetId && asset.kind === 'audio' && hasMedia(asset.id)) : undefined;
      const valid = clip && media?.kind === 'audio' && typeof media.durationMs === 'number' &&
        clip.role === 'dialogue' && clip.endMs > clip.startMs && clip.startMs < line.endMs &&
        clip.endMs > line.startMs && clip.endMs <= shot.durationMs && clip.offsetMs >= 0 &&
        clip.offsetMs + clip.endMs - clip.startMs <= media.durationMs + 1;
      if (clip && valid && !clip.muted && clip.volume > 0) return [];
      // Attached media, but muted or not valid in the native dialogue clock, is not a playable line.
      const detail = clip && (clip.muted || clip.volume === 0) ? '对白音轨已静音或音量为零。' :
        clip && !valid ? '录音未按有效对白音轨落位。' : undefined;
      return [{ ...gap, label: line.text.slice(0, 500), status: detail || line.preparedAudio ? 'decision' : 'silent-draft', detail }];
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
