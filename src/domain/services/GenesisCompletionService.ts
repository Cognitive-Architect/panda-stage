import type { Project } from '../models/project';
import { scanAssetReferences } from '../validators/referenceScanner';
import { assertCharacterAppearanceConfirmed, characterAppearanceCandidateProblem, characterAppearanceSlots, planCharacterAppearance } from './CharacterAppearanceService';
import { creativeIntentSources, planCreativeIntentBinding, type CreativeIntentSource } from './CreativeIntentService';
import { planGenesisVisual } from './GenesisVisualService';

export type CompletionChoice =
  | { kind: 'visual'; shotId: string; layerId: string; assetId?: string }
  | { kind: 'character'; characterId: string; assetId?: string }
  | { kind: 'arrangement'; shotId: string; intentId: string; source: CreativeIntentSource };
export type CompletionRow = {
  key: string; name: string; context: string; state: 'placeholder' | 'pending' | 'missing' | 'completed';
  options: Array<{ label: string; choice: CompletionChoice }>;
};
export type CompletionHealth = Record<string, 'missing' | 'damaged' | 'unavailable'>;

/** Status is derived from real owners rather than duplicated in the library. */
export function listGenesisCompletion(project: Project, health: CompletionHealth = {}, includeFinished = false): CompletionRow[] {
  const rows: CompletionRow[] = [];
  const images = project.assets.filter(asset => asset.kind === 'image' && !health[asset.id]);
  for (const character of project.characters) {
    if (character.appearanceStatus !== 'placeholder') continue;
    const slots = characterAppearanceSlots(character).filter(slot => slot.assetId);
    rows.push({ key: 'role:' + character.id, name: character.name, context: '角色外观', state: 'placeholder',
      options: slots.length ? [
        { label: '保留外观并转正', choice: { kind: 'character', characterId: character.id } },
        ...(character.mode === 'single-image' && slots[0] ? images.flatMap(asset =>
          asset.id === slots[0]!.assetId || characterAppearanceCandidateProblem(project, character, slots[0]!.slot, asset.id)
            ? [] : [{ label: asset.name, choice: { kind: 'character' as const, characterId: character.id, assetId: asset.id } }]) : []),
      ] : [] });
  }
  for (const shot of project.shots) {
    for (const layer of shot.layers) {
      if (layer.source.kind !== 'asset') continue;
      const oldId = layer.source.assetId;
      const missing = health[oldId];
      if (!layer.visualPlaceholder && !missing) continue;
      const ref = { kind: 'visual' as const, shotId: shot.id, layerId: layer.id };
      rows.push({ key: 'visual:' + shot.id + ':' + layer.id, name: layer.name, context: shot.name,
        state: missing ? 'missing' : 'placeholder', options: layer.locked ? [] : [
          ...(!missing && layer.visualPlaceholder ? [{ label: '保留外观并转正', choice: ref }] : []),
          ...images.filter(asset => asset.id !== oldId).map(asset => ({ label: asset.name, choice: { ...ref, assetId: asset.id } })),
        ] });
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
      state: fileState ? 'missing' : 'completed', options: [] });
  }
  return rows;
}

export function completionSourceAssetIds(project: Project, choice: CompletionChoice): string[] {
  if (choice.kind === 'arrangement') return choice.source.kind === 'audio' ? [choice.source.assetId] : [];
  if (choice.assetId) return [choice.assetId];
  if (choice.kind === 'character') {
    const role = project.characters.find(item => item.id === choice.characterId);
    return role ? characterAppearanceSlots(role).map(slot => slot.assetId) : [];
  }
  const layer = project.shots.find(entry => entry.id === choice.shotId)?.layers.find(entry => entry.id === choice.layerId);
  return layer?.source.kind === 'asset' ? [layer.source.assetId] : [];
}

export function planGenesisCompletion(project: Project, choices: readonly CompletionChoice[]) {
  let candidate = project;
  const included: { index: number; choice: CompletionChoice }[] = [];
  const skipped: { index: number; message: string }[] = [];
  const consumed = new Set<string>();
  for (const [index, choice] of choices.entries()) {
    try {
      const key = choice.kind === 'character' ? 'role:' + choice.characterId
        : choice.kind === 'visual' ? 'visual:' + choice.shotId + ':' + choice.layerId
        : 'intent:' + choice.shotId + ':' + choice.intentId;
      if (consumed.has(key)) throw new Error('同一对象不能重复选择。');
      const before = candidate;
      let next: Project;
      if (choice.kind === 'visual') {
        const { shotId, layerId, assetId } = choice;
        next = planGenesisVisual(candidate, assetId
          ? { kind: 'replace', shotId, layerId, assetId } : { kind: 'finish', shotId, layerId }).project;
      } else if (choice.kind === 'character') {
        const { characterId } = choice;
        const role = candidate.characters.find(entry => entry.id === characterId);
        if (role?.appearanceStatus !== 'placeholder') throw new Error('角色已不是主动占位。');
        const values = characterAppearanceSlots(role).flatMap(slot => slot.assetId ? [{ slot: slot.slot, assetId: choice.assetId ?? slot.assetId }] : []);
        if (choice.assetId && role.mode !== 'single-image') throw new Error('分件角色请在角色属性的具体部件上换源。');
        const appearance = planCharacterAppearance(candidate, { characterId, choices: values, promote: true });
        assertCharacterAppearanceConfirmed(appearance);
        next = appearance.project;
      } else {
        next = planCreativeIntentBinding(candidate, choice.shotId, choice.intentId, choice.source).result;
      }
      if (next === before) throw new Error('没有需要保存的改动。');
      candidate = next;
      consumed.add(key);
      included.push({ index, choice });
    } catch (error) {
      skipped.push({ index, message: error instanceof Error ? error.message : '不能应用此项。' });
    }
  }
  return { base: project, project: candidate, included, skipped };
}

export function genesisExportSummary(project: Project, shotIds?: ReadonlySet<string>) {
  const shots = shotIds ? project.shots.filter(shot => shotIds.has(shot.id)) : project.shots;
  const visual = shots.flatMap(shot => shot.layers.filter(layer => layer.visible && layer.visualPlaceholder));
  const characters = new Set(shots.flatMap(shot => shot.layers.flatMap(layer =>
    layer.visible && layer.source.kind === 'character' ? [layer.source.characterId] : [])));
  const roles = project.characters.filter(role => characters.has(role.id) && role.appearanceStatus === 'placeholder');
  const arrangements = shots.flatMap(shot => shot.creativeIntents ?? []);
  return { visual: visual.length, roles: roles.length, audio: arrangements.filter(row => row.kind !== 'action').length,
    actions: arrangements.filter(row => row.kind === 'action').length };
}
