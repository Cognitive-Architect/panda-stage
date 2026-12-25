import { AudioClipService, CharacterService, DialogueService, resolveExpressionVisualSource, upsertCharacterSkin, type CharacterSkin, type Project } from '../../domain';
import { planGenesisVisual } from '../../domain/services/GenesisVisualService';
import { resolveCharacterPartVisualSource } from '../../domain';
import { applyDesktopCharacterEdit } from './desktopAutomationCharacter';
import { analyzeRehearsalSharedImpact } from '../../domain/services/RehearsalChanges';
import { artworkReturnShotBlock } from '../../domain/services/ShotArtworkReturnService';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { scanAssetReferences, scanCharacterReferences } from '../../domain/validators/referenceScanner';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.replacement.plan' | 'asset.replacement.apply' }>;
type Target = Extract<Command['scope'], { kind: 'selected' }>['targets'][number];
type Row = { target: Target; state: 'ready' | 'blocked'; sharedDefinition: boolean; note?: string };

function targetKey(target: Target): string {
  switch (target.kind) {
    case 'skin-whole':
    case 'skin-mouth': return `${target.kind}:${target.characterId}:${target.skinId}`;
    case 'skin-part': return `skin-part:${target.characterId}:${target.skinId}:${target.partId}`;
    case 'skin-expression': return `skin-expression:${target.characterId}:${target.skinId}:${target.expressionId}`;
    case 'skin-pose': return `skin-pose:${target.characterId}:${target.skinId}:${target.poseId}`;
    case 'mouth-pose': return `pose:${target.characterId}:${target.poseId}`;
    case 'character-part': return `part:${target.characterId}:${target.partId}`;
    case 'instance-part': return `override:${target.shotId}:${target.layerId}:${target.partId}`;
    case 'dialogue-voice': return `voice:${target.shotId}:${target.dialogueId}`;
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
      for (const [partId, { visual }] of Object.entries(layer.characterPartOverrides ?? {})) {
        if (visual?.source.kind === 'image' && visual.source.assetId === assetId) {
          targets.push({ kind: 'instance-part', shotId: shot.id, layerId: layer.id, partId });
        }
      }
      if (layer.source.kind === 'asset' && layer.source.assetId === assetId) {
        targets.push({ kind: 'layer', shotId: shot.id, layerId: layer.id });
      }
    }
    for (const clip of shot.audioClips) {
      if (clip.assetId === assetId && clip.role === 'dialogue') {
        for (const line of shot.dialogues.filter(item => item.audioClipId === clip.id)) {
          targets.push({ kind: 'dialogue-voice', shotId: shot.id, dialogueId: line.id });
        }
      }
      if (clip.assetId === assetId && (clip.role === 'bgm' || clip.role === 'sfx') &&
          !shot.dialogues.some(line => line.audioClipId === clip.id)) {
        targets.push({ kind: 'audio-clip', shotId: shot.id, clipId: clip.id });
      }
    }
  }
  for (const character of project.characters) {
    if (character.mode === 'adaptive-parts') {
      for (const part of character.parts) {
        const source = resolveCharacterPartVisualSource(part);
        if (source.kind === 'image' && source.assetId === assetId) {
          targets.push({ kind: 'character-part', characterId: character.id, partId: part.partId });
        }
      }
    }
    if (character.mode === 'composite' && character.head?.assetId === assetId) {
      targets.push({ kind: 'character-head', characterId: character.id });
    }
    if (character.mode === 'composite' && character.bodyAssetId === assetId) {
      targets.push({ kind: 'character-body', characterId: character.id });
    }
    if (character.mode !== 'composite') {
      for (const skin of character.skins ?? []) {
        const identity = { characterId: character.id, skinId: skin.id };
        if (skin.whole?.assetId === assetId) targets.push({ kind: 'skin-whole', ...identity });
        if (skin.mouthOpenAssetId === assetId) targets.push({ kind: 'skin-mouth', ...identity });
        for (const [partId, image] of Object.entries(skin.partImages ?? {})) {
          if (image.assetId === assetId) targets.push({ kind: 'skin-part', ...identity, partId });
        }
        for (const [expressionId, imageId] of Object.entries(skin.expressionImages ?? {})) {
          if (imageId === assetId) targets.push({ kind: 'skin-expression', ...identity, expressionId });
        }
        for (const [poseId, imageId] of Object.entries(skin.poseImages ?? {})) {
          if (imageId === assetId) targets.push({ kind: 'skin-pose', ...identity, poseId });
        }
      }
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
    for (const pose of character.mouthPoseSet?.poses ?? []) {
      if (pose.source.kind === 'image' && pose.source.assetId === assetId) {
        targets.push({ kind: 'mouth-pose', characterId: character.id, poseId: pose.id });
      }
    }
  }
  return targets;
}

// Keep authored crop for same-sized artwork; otherwise use the existing
// full-image replacement mapping, never a crop from the old pixel grid.
type ImageMapping = NonNullable<CharacterSkin['partImages']>[string]['imageMapping'];
function replacementMapping(mapping: ImageMapping, { width, height }: { width: number; height: number }): ImageMapping {
  return mapping.sourceWidth === width && mapping.sourceHeight === height ? mapping :
    { sourceWidth: width, sourceHeight: height, crop: { x: 0, y: 0, width, height }, exportScale: 1 };
}

export function prepareDesktopAssetReplacement(
  project: Project, command: Pick<Command, 'sourceAssetId' | 'replacementAssetId' | 'scope'>, assertAssetAvailable: (id: string) => void,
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
  const selected = scope.kind === 'project' ? [...targetsById.values()] : scope.targets;
  const selection = new Map(selected.map(target => [targetKey(target), target]));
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
        note: !compatibleMedia ? 'Choose matching image or audio assets.' : 'This target does not directly reference the source asset.' });
      continue;
    }
    try {
      let note: string | undefined;
      switch (target.kind) {
        case 'skin-whole':
        case 'skin-mouth':
        case 'skin-part':
        case 'skin-expression':
        case 'skin-pose': {
          const owner = next.characters.find(item => item.id === target.characterId);
          const skin = owner?.mode !== 'composite' ? owner?.skins?.find(item => item.id === target.skinId) : undefined;
          if (!skin || source.kind !== 'image' || replacement.kind !== 'image') {
            throw new Error('Named skin requires an existing skin and matching image assets.');
          }
          // Direct-target membership already establishes the slot exists.
          let updated: CharacterSkin;
          switch (target.kind) {
            case 'skin-whole':
              updated = { ...skin, whole: { ...skin.whole!, assetId: replacement.id } };
              break;
            case 'skin-mouth':
              updated = { ...skin, mouthOpenAssetId: replacement.id };
              break;
            case 'skin-part': {
              const image = skin.partImages![target.partId]!;
              const sameSize = source.width === replacement.width && source.height === replacement.height;
              const imageMapping = sameSize ? image.imageMapping : replacementMapping(image.imageMapping, replacement);
              if (imageMapping !== image.imageMapping) {
                note = 'Shared skin part; replacement uses a full-image crop. Check affected appearances and alignment.';
              }
              updated = { ...skin, partImages: { ...skin.partImages, [target.partId]: { ...image, assetId: replacement.id, imageMapping } } };
              break;
            }
            case 'skin-expression':
              updated = { ...skin, expressionImages: { ...skin.expressionImages, [target.expressionId]: replacement.id } };
              break;
            case 'skin-pose':
              updated = { ...skin, poseImages: { ...skin.poseImages, [target.poseId]: replacement.id } };
              break;
          }
          next = upsertCharacterSkin(next, target.characterId, updated);
          break;
        }
        case 'mouth-pose': {
          const set = next.characters.find(item => item.id === target.characterId)?.mouthPoseSet;
          if (!set || replacement.kind !== 'image') throw new Error('Mouth pose requires an image.');
          next = character.setMouthPoseSet(next, target.characterId, { ...set,
            poses: set.poses.map(pose => pose.id === target.poseId
              ? { ...pose, source: { kind: 'image', assetId: replacement.id } } : pose) });
          break;
        }
        case 'character-part':
          next = applyDesktopCharacterEdit(next, { name: 'character.definition.edit', characterId: target.characterId,
            edit: { kind: 'part.source', partId: target.partId, source: { kind: 'image', assetId: replacement.id } } }, assertAssetAvailable).project;
          break;
        case 'instance-part': {
          const layer = next.shots.find(item => item.id === target.shotId)?.layers.find(item => item.id === target.layerId);
          const visual = layer?.characterPartOverrides?.[target.partId]?.visual;
          if (visual?.source.kind !== 'image' || layer?.locked || replacement.kind !== 'image') {
            throw new Error('Instance part is unavailable or locked.');
          }
          const imageMapping = replacementMapping(visual.source.imageMapping, replacement);
          next = applyDesktopCharacterEdit(next, { name: 'character.part.instance.edit', shotId: target.shotId,
            layerId: target.layerId, partId: target.partId, edit: { kind: 'replace',
              source: { kind: 'image', assetId: replacement.id, imageMapping }, sizeMode: 'fit' } }, assertAssetAvailable).project;
          note = 'Instance replacement fitted to the definition. Check crop and alignment.';
          break;
        }
        case 'dialogue-voice': {
          const shot = next.shots.find(item => item.id === target.shotId)!;
          const line = shot.dialogues.find(item => item.id === target.dialogueId)!;
          const clip = shot.audioClips.find(item => item.id === line.audioClipId)!;
          if (shot.dialogues.some(item => item.id !== line.id && item.audioClipId === clip.id)) {
            throw new Error('Shared dialogue recording requires explicit rebinding.');
          }
          const candidate = new DialogueService().bindAudio(next, {
            shotId: shot.id, dialogueId: line.id, assetId: replacement.id, preserveClipSettings: true,
            sourceStartMs: clip.offsetMs, sourceEndMs: clip.offsetMs + clip.endMs - clip.startMs,
          });
          const updated = candidate.shots.find(item => item.id === shot.id)!;
          const voice = updated.audioClips.find(item => item.id === clip.id);
          const dialogue = updated.dialogues.find(item => item.id === line.id)!;
          if (!voice || voice.startMs !== clip.startMs || voice.endMs !== clip.endMs ||
              dialogue.startMs !== line.startMs || dialogue.endMs !== line.endMs || dialogue.audioDurationMode !== line.audioDurationMode) {
            throw new Error('Rebinding would change authored dialogue timing.');
          }
          next = candidate;
          break;
        }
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
        case 'character-head': {
          const owner = next.characters.find(item => item.id === target.characterId);
          if (owner?.mode !== 'composite' || !owner.head) throw new Error('The composite head is missing.');
          next = character.applyCompositeUpdate(next, target.characterId, { head: { ...owner.head, assetId: replacement.id } });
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
      if (!note && sharedDefinition && source.kind === 'image' && replacement.kind === 'image' &&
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
    (scope.kind === 'selected' || remaining.length === 0);
  return { project: next, receipt: {
    sourceAssetId, replacementAssetId, scope: scope.kind, canApply, supportedMedia: compatibleMedia,
    requestedTargets: selection.size, omittedByLimit: 0, originalReferenceCount: before.length,
    remainingReferenceCount: remaining.length, remainingReferences: remaining.slice(0, 40), targets: rows, sharedDefinitionImpacts: sharedImpacts,
  } };
}

/** Native observation scope for the exact candidate produced by the replacement planner.
 * An unchanged comparison Shot is only observation context, not an edit target.
 * Repeated/private occurrences require the existing independent-copy workflow;
 * never pretend that changing the shared source Shot changes only one occurrence. */
export function prepareObservedAssetReplacement(project: Project, command: Pick<Command, 'sourceAssetId' | 'replacementAssetId' | 'scope'>,
  assertAssetAvailable: (id: string) => void, controlShotIds: readonly string[] = []) {
  const prepared = prepareDesktopAssetReplacement(project, command, assertAssetAvailable);
  const source = project.assets.find(row => row.id === command.sourceAssetId);
  const replacement = project.assets.find(row => row.id === command.replacementAssetId);
  const impact = analyzeRehearsalSharedImpact(project, prepared.project);
  const changedShots = project.shots.filter((shot, index) => stableReceiptJson(shot) !== stableReceiptJson(prepared.project.shots[index]));
  const affectedShotIds = [...new Set([...changedShots.map(shot => shot.id), ...impact.affectedShotIds])];
  const controls = [...new Set(controlShotIds)];
  const shotIds = [...affectedShotIds, ...controls];
  const repeatedLocal = command.scope.kind === 'selected' && changedShots.some(shot =>
    (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id)).length > 1);
  const protectedShot = project.shots.find(shot => affectedShotIds.includes(shot.id) && artworkReturnShotBlock(project, shot));
  const missingControl = controls.some(id => !project.shots.some(shot => shot.id === id) || affectedShotIds.includes(id));
  const observationUnavailable = !prepared.receipt.canApply ? '选定范围尚未全部通过换源规划。'
    : source?.kind !== 'image' || replacement?.kind !== 'image' || !source.sha256 || !replacement.sha256 ? '真实画面对照需要两张已有确切文件版本的图片。'
    : protectedShot ? `受保护镜头「${protectedShot.name}」需在原编辑入口处理。`
    : repeatedLocal ? '所选源镜头有多次出场，请先为本次出场建立独立镜头，不能把源镜修改当成单次出场。'
    : !affectedShotIds.length ? '此定义目前没有可观察的受影响镜头。'
    : missingControl ? '独立对照须是存在且未受影响的镜头。'
    : shotIds.length > 32 ? '观察范围超过已有排练上限，请分组选定合法引用。' : undefined;
  const artwork = source?.kind === 'image' && replacement?.kind === 'image' && source.sha256 && replacement.sha256
    ? { before: { id: source.id, sha256: source.sha256 }, after: { id: replacement.id, sha256: replacement.sha256 } } : undefined;
  return { ...prepared, affectedShotIds, shotIds, impact, observationUnavailable, artwork };
}
