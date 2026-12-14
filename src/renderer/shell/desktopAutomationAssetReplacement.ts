import { AudioClipService, CharacterService, resolveExpressionVisualSource, type Project } from '../../domain';
import { planGenesisVisual } from '../../domain/services/GenesisVisualService';
import { scanAssetReferences, scanCharacterReferences } from '../../domain/validators/referenceScanner';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.replacement.plan' | 'asset.replacement.apply' }>;
type Target = Extract<Command['scope'], { kind: 'selected' }>['targets'][number];
type Row = { target: Target; state: 'ready' | 'blocked'; sharedDefinition: boolean; note?: string };

function targetKey(target: Target): string {
  switch (target.kind) {
    case 'audio-clip': return `audio:${target.shotId}:${target.clipId}`;
    case 'layer': return `layer:${target.shotId}:${target.layerId}`;
    case 'character-expression': return `expression:${target.characterId}:${target.expressionId}`;
    default: return `${target.kind}:${target.characterId}`;
  }
}

function directTargets(project: Project, assetId: string): Target[] {
  const targets: Target[] = [];
  for (const shot of project.shots) {
    for (const layer of shot.layers) {
      if (layer.source.kind === 'asset' && layer.source.assetId === assetId) {
        targets.push({ kind: 'layer', shotId: shot.id, layerId: layer.id });
      }
    }
    for (const clip of shot.audioClips) {
      if (clip.assetId === assetId && (clip.role === 'bgm' || clip.role === 'sfx') &&
          !shot.dialogues.some(line => line.audioClipId === clip.id)) {
        targets.push({ kind: 'audio-clip', shotId: shot.id, clipId: clip.id });
      }
    }
  }
  for (const character of project.characters) {
    if (character.mode === 'composite' && character.bodyAssetId === assetId) {
      targets.push({ kind: 'character-body', characterId: character.id });
    }
    for (const expression of character.expressions ?? []) {
      const source = resolveExpressionVisualSource(expression);
      if (source.kind === 'image' && source.assetId === assetId) {
        targets.push({ kind: 'character-expression', characterId: character.id, expressionId: expression.id });
      }
    }
    if (!character.mouthOpenVisualSource && character.mouthOpenAssetId === assetId) {
      targets.push({ kind: 'character-mouth', characterId: character.id });
    }
  }
  return targets;
}

export function prepareDesktopAssetReplacement(
  project: Project, command: Command, assertAssetAvailable: (id: string) => void,
) {
  const { sourceAssetId, replacementAssetId, scope } = command;
  const source = project.assets.find(asset => asset.id === sourceAssetId);
  const replacement = project.assets.find(asset => asset.id === replacementAssetId);
  if (!source || !replacement || source.id === replacement.id) throw new Error('Choose two different existing Project assets.');
  assertAssetAvailable(source.id);
  assertAssetAvailable(replacement.id);
  const compatibleMedia = source.kind === replacement.kind && (source.kind === 'image' || source.kind === 'audio');
  const before = scanAssetReferences(project, source.id);
  const targetsById = new Map(directTargets(project, source.id).map(target => [targetKey(target), target]));
  const selected = scope.kind === 'project' ? [...targetsById.values()].slice(0, 100) : scope.targets;
  const selection = new Map(selected.map(target => [targetKey(target), target]));
  const outOfBatchLimit = scope.kind === 'project' ? Math.max(0, targetsById.size - selection.size) : 0;
  // Apply ordinary layer targets first. This uses the same eligibility as the
  // existing ordinary-image replacement before assigning shared expression use.
  const ordered = [...selection.values()].sort((a, b) => Number(b.kind === 'layer') - Number(a.kind === 'layer'));
  const rows: Row[] = [];
  const sharedImpacts = [...new Set(ordered.flatMap(target => 'characterId' in target ? [target.characterId] : []))].map(characterId => {
    const edges = scanCharacterReferences(project, characterId);
    return { characterId, shotAppearances: edges.filter(edge => edge.kind === 'shot-layer-character').length,
      templateAppearances: edges.filter(edge => edge.kind === 'shot-template-character').length };
  });
  let next = project;
  const character = new CharacterService();
  const clips = new AudioClipService();
  for (const target of ordered) {
    const sharedDefinition = 'characterId' in target;
    if (!compatibleMedia || !targetsById.has(targetKey(target))) {
      rows.push({ target, sharedDefinition, state: 'blocked',
        note: !compatibleMedia ? 'Only same-kind images or standalone audio clips can be replaced.' : 'This target does not directly reference the source asset.' });
      continue;
    }
    try {
      let note: string | undefined;
      switch (target.kind) {
        case 'audio-clip':
          next = clips.replaceSource(next, { shotId: target.shotId, clipId: target.clipId, assetId: replacement.id });
          break;
        case 'layer': {
          const planned = planGenesisVisual(next, { kind: 'replace', shotId: target.shotId,
            layerId: target.layerId, assetId: replacement.id, keepPlaceholder: true });
          next = planned.project;
          note = planned.note;
          break;
        }
        case 'character-body':
          next = character.replaceBodyAsset(next, target.characterId, replacement.id);
          break;
        case 'character-expression':
          next = character.setExpressionAsset(next, target.characterId, target.expressionId, replacement.id);
          break;
        case 'character-mouth':
          next = character.setMouthOpenAsset(next, target.characterId, replacement.id);
          break;
      }
      if (sharedDefinition && source.kind === 'image' && replacement.kind === 'image' &&
          (source.width !== replacement.width || source.height !== replacement.height)) {
        note = 'Shared definition; replacement dimensions differ. Check all affected appearances.';
      }
      rows.push({ target, sharedDefinition, state: 'ready', ...(note ? { note } : {}) });
    } catch (error) {
      rows.push({ target, sharedDefinition, state: 'blocked',
        note: error instanceof Error ? error.message : 'Replacement is unavailable for this target.' });
    }
  }
  // The scanner is diagnostic only; its string paths are never used to write.
  const remaining = scanAssetReferences(next, source.id);
  const canApply = rows.length > 0 && rows.every(row => row.state === 'ready') &&
    (scope.kind === 'selected' || remaining.length === 0 && outOfBatchLimit === 0);
  return { project: next, receipt: {
    sourceAssetId, replacementAssetId, scope: scope.kind, canApply, supportedMedia: compatibleMedia,
    requestedTargets: selection.size, omittedByLimit: outOfBatchLimit, originalReferenceCount: before.length,
    remainingReferenceCount: remaining.length, remainingReferences: remaining.slice(0, 40), targets: rows, sharedDefinitionImpacts: sharedImpacts,
  } };
}
