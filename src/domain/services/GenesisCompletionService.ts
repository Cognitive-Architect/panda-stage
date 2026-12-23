import { countGenesisOutputFaces } from './GenesisOutputFaces';
import type { CreativeActionBinding } from '../models/creativeActionBinding';
import { promoteGenesisActor } from './GenesisActorService';
import { DialogueService } from './DialogueService';
import { collectExportPreparationMedia } from '../export-preparation';
import type { Project } from '../models/project';
import { scanAssetReferences } from '../validators/referenceScanner';
import { assertCharacterAppearanceConfirmed, characterAppearanceCandidateProblem, characterAppearanceSlots, listGenesisFaceResources, listLayerGenesisFaceResources, planCharacterAppearance, planGenesisFaceResource, type CharacterAppearanceInput } from './CharacterAppearanceService';
import { creativeIntentSources, planCreativeIntentBinding, summarizeCreativeActionBinding, type CreativeIntentSource } from './CreativeIntentService';
import { planGenesisVisual } from './GenesisVisualService';

export type CompletionChoice =
  | { kind: 'visual'; shotId: string; layerId: string; assetId?: string }
  | { kind: 'character'; characterId: string; assetId?: string; legacyFaceChoices?: Record<string, string>; appearance?: CharacterAppearanceInput }
  | { kind: 'face'; characterId: string; sourceAssetId: string; assetId: string }
  | { kind: 'voice'; shotId: string; dialogueId: string; assetId: string }
  | { kind: 'arrangement'; shotId: string; intentId: string; source: CreativeIntentSource };
export type CompletionRow = {
  key: string; name: string; context: string; state: 'placeholder' | 'pending' | 'missing' | 'pending-recheck' | 'completed' | 'parked';
  options: Array<{ label: string; choice: CompletionChoice }>;
  actionBinding?: CreativeActionBinding;
  dialogue?: { shotId: string; dialogueId: string };
};
export type CompletionHealth = Record<string, 'missing' | 'damaged' | 'unavailable' | 'pending-recheck'>;

/** Status is derived from real owners rather than duplicated in the library. */
export function listGenesisCompletion(project: Project, health: CompletionHealth = {}, includeFinished = false): CompletionRow[] {
  const rows: CompletionRow[] = [];
  const images = project.assets.filter(asset => asset.kind === 'image' && !health[asset.id]);
  type FaceResource = ReturnType<typeof listLayerGenesisFaceResources>[number];
  const currentFaces = new Map<string, Map<string, FaceResource>>();
  for (const shot of project.shots) for (const layer of shot.layers) {
    if (layer.source.kind !== 'character') continue;
    const groups = currentFaces.get(layer.source.characterId) ?? new Map<string, FaceResource>();
    for (const group of listLayerGenesisFaceResources(project, layer)) groups.set(group.sourceAssetId, group);
    if (groups.size) currentFaces.set(layer.source.characterId, groups);
  }
  for (const character of project.characters) {
    const active = currentFaces.get(character.id) ?? new Map<string, FaceResource>();
    const dormant = listGenesisFaceResources(project, character).filter(face => !active.has(face.sourceAssetId));
    for (const face of [...active.values(), ...dormant]) {
      const live = active.has(face.sourceAssetId);
      rows.push({ key: 'face:' + character.id + ':' + face.sourceAssetId, name: face.labels.join(' / '), context: character.name,
        state: !live ? 'parked' : health[face.sourceAssetId] === 'pending-recheck' ? 'pending-recheck' : health[face.sourceAssetId] ? 'missing' : 'pending',
        options: live ? images.filter(asset => asset.id !== face.sourceAssetId && !!asset.sha256)
          .map(asset => ({ label: asset.name, choice: { kind: 'face', characterId: character.id, sourceAssetId: face.sourceAssetId, assetId: asset.id } })) : [],
      });
    }
    if (character.appearanceStatus !== 'placeholder') continue;
    const slots = characterAppearanceSlots(character).filter(slot => slot.assetId);
    rows.push({ key: 'role:' + character.id, name: character.name, context: '角色外观', state: 'placeholder',
      options: [
        { label: '保留外观并转正', choice: { kind: 'character', characterId: character.id } },
        ...(character.mode === 'single-image' && slots[0] ? images.flatMap(asset =>
          asset.id === slots[0]!.assetId || characterAppearanceCandidateProblem(project, character, slots[0]!.slot, asset.id)
            ? [] : [{ label: asset.name, choice: { kind: 'character' as const, characterId: character.id, assetId: asset.id } }]) : []),
      ] });
  }
  for (const shot of project.shots) {
    for (const layer of shot.layers) {
      if (includeFinished) for (const binding of layer.creativeActionBindings ?? []) {
        rows.push({ key: `binding:${shot.id}:${layer.id}:${binding.id}`, name: binding.name, context: `${shot.name} · ${layer.name}`,
          state: 'completed', options: [], actionBinding: binding });
      }
      if (layer.source.kind !== 'asset') continue;
      const oldId = layer.source.assetId;
      const missing = health[oldId];
      if (!layer.visualPlaceholder && !missing) continue;
      const ref = { kind: 'visual' as const, shotId: shot.id, layerId: layer.id };
      rows.push({ key: 'visual:' + shot.id + ':' + layer.id, name: layer.name, context: shot.name,
        state: missing === 'pending-recheck' ? 'pending-recheck' : missing ? 'missing' : 'placeholder', options: layer.locked ? [] : [
          ...(!missing && layer.visualPlaceholder ? [{ label: '保留外观并转正', choice: ref }] : []),
          ...images.filter(asset => asset.id !== oldId).map(asset => ({ label: asset.name, choice: { ...ref, assetId: asset.id } })),
        ] });
    }
    for (const dialogue of shot.dialogues) {
      const clip = shot.audioClips.find(item => item.id === dialogue.audioClipId);
      const source = clip?.assetId ?? dialogue.preparedAudio?.assetId;
      if (!source || (!health[source] && !dialogue.preparedAudio)) continue;
      rows.push({ key: 'voice:' + shot.id + ':' + dialogue.id, name: dialogue.text, context: shot.name + ' · 配音',
        state: health[source] === 'pending-recheck' ? 'pending-recheck' : health[source] ? 'missing' : 'pending', dialogue: { shotId: shot.id, dialogueId: dialogue.id },
        options: clip ? project.assets.flatMap(asset => asset.kind === 'audio' && !health[asset.id] && asset.id !== source &&
          asset.durationMs !== undefined && asset.durationMs >= clip.offsetMs + clip.endMs - clip.startMs && asset.metadata?.status !== 'error'
            ? [{ label: asset.name, choice: { kind: 'voice', shotId: shot.id, dialogueId: dialogue.id, assetId: asset.id } }] : []) : [],
      });
    }
    for (const intent of shot.creativeIntents ?? []) {
      const choices = creativeIntentSources(project, shot.id, intent.id);
      rows.push({ key: 'intent:' + shot.id + ':' + intent.id, name: intent.name, context: shot.name + ' · ' +
        (intent.kind === 'bgm' ? '背景音乐' : intent.kind === 'sfx' ? '音效' : '动作'), state: 'pending',
      options: choices.filter(row => row.source.kind !== 'audio' || !health[row.source.assetId])
        .map(({ source, name }) => ({ label: name, choice: { kind: 'arrangement', shotId: shot.id, intentId: intent.id, source } })) });
    }
  }
  for (const asset of project.assets) {
    const fileState = health[asset.id];
    if (!fileState && !includeFinished) continue;
    const references = scanAssetReferences(project, asset.id);
    rows.push({ key: 'file:' + asset.id, name: asset.name, context: fileState === 'damaged' ? `已损坏 · ${references.length} 处引用`
      : fileState === 'unavailable' ? `无法读取 · ${references.length} 处引用` : `${references.length} 处引用`,
      state: fileState === 'pending-recheck' ? 'pending-recheck' : fileState ? 'missing' : 'completed', options: [] });
  }
  return rows;
}

export function completionSourceAssetIds(project: Project, choice: CompletionChoice): string[] {
  if (choice.kind === 'arrangement') {
    if (choice.source.kind === 'audio') return [choice.source.assetId];
    try { return [...planCreativeIntentBinding(project, choice.shotId, choice.intentId, choice.source).mediaAssetIds]; }
    catch { return []; } // Planner reports the actual incompatibility for this row.
  }
  if (choice.kind === 'face' || choice.kind === 'voice') return [choice.assetId];
  if (choice.kind === 'character') {
    const face = choice.appearance?.legacyFaceChoices ?? choice.legacyFaceChoices ?? {};
    return [...new Set([...(choice.assetId ? [choice.assetId] : []), ...(choice.appearance?.choices.map(item => item.assetId) ?? []),
      ...Object.values(face).filter(id => id !== 'default')])];
  }
  if (choice.assetId) return [choice.assetId];
  const layer = project.shots.find(entry => entry.id === choice.shotId)?.layers.find(entry => entry.id === choice.layerId);
  return layer?.source.kind === 'asset' ? [layer.source.assetId] : [];
}

export function planGenesisCompletion(project: Project, choices: readonly CompletionChoice[]) {
  let candidate = project;
  const included: { index: number; choice: CompletionChoice; actionBinding?: CreativeActionBinding }[] = [];
  const skipped: { index: number; message: string }[] = [];
  const retained: { index: number; message: string }[] = [];
  const consumed = new Set<string>();
  for (const [index, choice] of choices.entries()) {
    try {
      const key = choice.kind === 'character' ? 'role:' + choice.characterId
        : choice.kind === 'face' ? 'face:' + choice.characterId + ':' + choice.sourceAssetId
        : choice.kind === 'voice' ? 'voice:' + choice.shotId + ':' + choice.dialogueId
        : choice.kind === 'visual' ? 'visual:' + choice.shotId + ':' + choice.layerId
        : 'intent:' + choice.shotId + ':' + choice.intentId;
      if (consumed.has(key)) throw new Error('同一对象不能重复选择。');
      const before = candidate;
      let next: Project;
      let actionBinding: CreativeActionBinding | undefined;
      if (choice.kind === 'visual') {
        const { shotId, layerId, assetId } = choice;
        next = planGenesisVisual(candidate, assetId
          ? { kind: 'replace', shotId, layerId, assetId } : { kind: 'finish', shotId, layerId }).project;
      } else if (choice.kind === 'character') {
        const { characterId } = choice;
        const role = candidate.characters.find(entry => entry.id === characterId);
        if (role?.appearanceStatus !== 'placeholder') throw new Error('角色已不是主动占位。');
        if (!choice.assetId && !choice.appearance) {
          next = promoteGenesisActor(candidate, characterId);
        } else {
          if (choice.appearance?.characterId && choice.appearance.characterId !== characterId) throw new Error('角色来源和目标不一致。');
          if (!choice.appearance && role.mode !== 'single-image') throw new Error('分件换源需要明确指定有效部件。');
          const input = choice.appearance ?? { characterId, choices: [{ slot: { kind: 'whole' as const }, assetId: choice.assetId! }],
            legacyFaceChoices: choice.legacyFaceChoices, promote: true };
          const appearance = planCharacterAppearance(candidate, input);
          assertCharacterAppearanceConfirmed(appearance);
          next = appearance.project;
        }
      } else if (choice.kind === 'face') {
        const face = planGenesisFaceResource(candidate, choice.characterId, choice.sourceAssetId, choice.assetId);
        next = face.project;
        retained.push(...face.retained.map(entry => ({ index, message: `${entry.name}：${entry.reason}` })));
      } else if (choice.kind === 'voice') {
        const shot = candidate.shots.find(shot => shot.id === choice.shotId);
        const line = shot?.dialogues.find(line => line.id === choice.dialogueId);
        const clip = shot?.audioClips.find(clip => clip.id === line?.audioClipId);
        if (!shot || !line || !clip) throw new Error('请先在对白时间轴安排配音区间。');
        const bound = new DialogueService().bindAudio(candidate, { ...choice, sourceStartMs: clip.offsetMs, sourceEndMs: clip.offsetMs + clip.endMs - clip.startMs, preserveClipSettings: true });
        const nextLine = bound.shots.find(shot => shot.id === choice.shotId)?.dialogues.find(line => line.id === choice.dialogueId);
        if (!nextLine?.audioClipId || nextLine.startMs !== line.startMs || nextLine.endMs !== line.endMs) {
          throw new Error('新配音会改变现有对白时间，请在对白面板明确调整。');
        }
        next = bound;
      } else {
        const arrangement = planCreativeIntentBinding(candidate, choice.shotId, choice.intentId, choice.source);
        next = arrangement.result;
        actionBinding = arrangement.actionBinding;
      }
      if (next === before) throw new Error('没有需要保存的改动。');
      candidate = next;
      consumed.add(key);
      included.push({ index, choice, ...(actionBinding ? { actionBinding } : {}) });
    } catch (error) {
      skipped.push({ index, message: error instanceof Error ? error.message : '不能应用此项。' });
    }
  }
  return { base: project, project: candidate, included, skipped, retained };
}

export function applyGenesisCompletion(project: Project, plan: ReturnType<typeof planGenesisCompletion>, acceptActionChanges = false): Project {
  if (project !== plan.base) throw new Error('工程已变化，请重新检查。');
  if (!acceptActionChanges && plan.included.some(item =>
    item.actionBinding && summarizeCreativeActionBinding(item.actionBinding).requiresAcceptance)) {
    throw new Error('请明确接受转为关键帧或未覆盖的安排区间；原安排保留。');
  }
  return plan.project;
}

export function completionLegacyFaces(project: Project, choice: CompletionChoice) {
  if (choice.kind !== 'character' || !choice.assetId) return [];
  try {
    return planCharacterAppearance(project, { characterId: choice.characterId,
      choices: [{ slot: { kind: 'whole' }, assetId: choice.assetId }], promote: true }).legacyFaces;
  } catch { return []; }
}

export function genesisExportMedia(project: Project, shotIds?: ReadonlySet<string>, layerId?: string, imagesOnly = false) {
  const scope = shotIds ? { ...project, shots: project.shots.filter(shot => shotIds.has(shot.id)) } : project;
  return collectExportPreparationMedia(scope, layerId).filter(row => !imagesOnly || row.asset.kind === 'image' || row.asset.kind === 'video');
}

export function genesisExportSummary(project: Project, shotIds?: ReadonlySet<string>,
  options?: { layerId?: string; imagesOnly?: boolean; fps?: number; range?: { startMs: number; endMs: number } }) {
  const shots = shotIds ? project.shots.filter(shot => shotIds.has(shot.id)) : project.shots;
  const inScope = (layer: { id: string; visible: boolean }) => layer.visible && (!options?.layerId || options.layerId === layer.id);
  const visual = shots.flatMap(shot => shot.layers.filter(layer => inScope(layer) && layer.visualPlaceholder));
  const characters = new Set(shots.flatMap(shot => shot.layers.flatMap(layer =>
    inScope(layer) && layer.source.kind === 'character' ? [layer.source.characterId] : [])));
  const roles = project.characters.filter(role => characters.has(role.id) && role.appearanceStatus === 'placeholder');
  const range = options?.range;
  const faces = countGenesisOutputFaces(project, shots, { ...options, shotLocalClock: shotIds !== undefined });
  const preparedVoices = options?.imagesOnly ? 0 : shots.reduce((count, shot) =>
    count + shot.dialogues.filter(row => !!row.preparedAudio).length, 0);
  const arrangements = shots.flatMap(shot => (shot.creativeIntents ?? []).filter(row =>
    (!range || row.startMs < range.endMs && row.endMs > range.startMs) &&
    (row.kind === 'action' ? !options?.layerId || row.layerId === options.layerId : !options?.imagesOnly)));
  return { visual: visual.length, roles: roles.length, faces, preparedVoices, audio: arrangements.filter(row => row.kind !== 'action').length,
    actions: arrangements.filter(row => row.kind === 'action').length };
}
