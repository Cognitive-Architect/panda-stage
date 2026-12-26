import { ShotSchema } from '../models/shot';
import { readShotTake } from '../services/RehearsalChanges';
import { parkedRigRecords, parkedRigVisualSources } from '../selectors/parkedRigResources';
import { layerAppearanceAssetIds } from '../selectors/layerCharacterAppearance';
import { resolveCharacterPartVisualSource } from '../models/character';
import type { Project } from '../models/project';
import type { ProjectAnimationDefinition } from '../models/animation';
import { reconstructFlaGraphicStructure } from '../models/flaGraphicStructure';
import { findTalkingAnimation, listTalkingAnimationImageIds, resolveCharacterFaceSource, resolveCharacterFaceSourceOrNull } from '../selectors/characterFaceSource';

export type AssetReferenceKind =
  | 'character-base'
  | 'character-body'
  | 'character-head'
  | 'character-part'
  | 'character-part-instance'
  | 'character-part-attachment'
  | 'expression-tone-source'
  | 'character-expression'
  | 'character-mouth'
  | 'shot-background'
  | 'shot-layer'
  | 'shot-storyboard'
  | 'editorial-audio'
  | 'editorial-watermark'
  | 'shot-clip-visual'
  | 'shot-template-background'
  | 'shot-template-layer'
  | 'shot-template-clip-visual'
  | 'shot-template-audio'
  | 'audio-clip'
  | 'dialogue-audio'
  | 'animation-frame'
  | 'animation-structure'
  | 'shared-scene-member';

export interface AssetReference {
  kind: AssetReferenceKind;
  path: string;
  label: string;
}

export type CharacterReferenceKind =
  | 'shot-layer-character'
  | 'shot-template-character'
  | 'dialogue-character'
  | 'shared-scene-character';

export interface CharacterReference {
  kind: CharacterReferenceKind;
  path: string;
  label: string;
}

export type ExpressionReferenceKind =
  | 'shot-layer-expression'
  | 'shot-template-layer-expression'
  | 'timeline-expression-event'
  | 'shot-template-expression-event';

export interface ExpressionReference {
  kind: ExpressionReferenceKind;
  path: string;
  label: string;
}

export interface CharacterActionReference {
  kind: 'timeline-character-action-event' | 'shot-template-character-action-event' | 'character-action-origin';
  path: string;
  label: string;
}

/** Inactive performances still own their sources. They do not enter the
 * ordinary Shot list, its playback clocks, or its positional edge cache. */
function visitReferenceShots(project: Project, visit: (shot: Project['shots'][number], path: string, index?: number) => void) {
  project.shots.forEach((shot, index) => visit(shot, 'shots[' + index + ']', index));
  project.compositions?.forEach((composition, index) => visit(composition.content, 'compositions[' + index + '].content'));
  project.shotTakes?.forEach(({ shotId, activeId, takes }, setIndex) => {
    const shot = project.shots.find(s => s.id === shotId);
    if (!shot) return;
    takes.forEach((take, index) => {
      if (take.id === activeId || !take.overrides.length) return;
      let alternate;
      try { alternate = ShotSchema.safeParse(readShotTake(shot, take.overrides)); }
      catch { return; }
      if (alternate.success) visit({ ...alternate.data, name: shot.name + ' · 方案 ' + take.name },
        'shotTakes[' + setIndex + '].takes[' + index + ']');
    });
  });
}

function dialoguePreview(text: string): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  return normalized.length <= 160
    ? normalized
    : `${normalized.slice(0, 159)}…`;
}

type FlaStructure = NonNullable<Extract<ProjectAnimationDefinition, { kind: 'fla-graphic' }>['structure']>;
const preparedStructureReferences = new WeakMap<FlaStructure, { ids: Set<string>; nextFrame: number }>();

function structureAssetIds(structure: FlaStructure, until?: string): ReadonlySet<string> {
  let prepared = preparedStructureReferences.get(structure);
  if (!prepared) {
    prepared = { ids: new Set(), nextFrame: 0 };
    preparedStructureReferences.set(structure, prepared);
  }
  if (until !== undefined && prepared.ids.has(until)) return prepared.ids;
  // Keep the canonical reconstructed-frame meaning. Only walk far enough to
  // answer this lookup and never reconstruct the same prefix for the next
  // asset deletion check. A replaced definition naturally gets a new index.
  while (prepared.nextFrame < structure.frames.length) {
    const frame = structure.frames[prepared.nextFrame]!;
    for (const { node } of reconstructFlaGraphicStructure(structure, frame.ordinal)) {
      if (node.type === 'bitmap' && node.assetId !== undefined) prepared.ids.add(node.assetId);
      if (node.type === 'opaque' && node.fallbackAssetId !== undefined) prepared.ids.add(node.fallbackAssetId);
    }
    prepared.nextFrame++;
    if (until !== undefined && prepared.ids.has(until)) return prepared.ids;
  }
  return prepared.ids;
}

type ReferenceIds = string | Iterable<string | undefined> | undefined;
type RegisterReference = (ids: ReferenceIds, reference: AssetReference) => void;
type IndexedAssetEdge = readonly [ids: string | readonly string[], reference: AssetReference];
const immutableShotAssetEdges = new WeakMap<Project['shots'][number], {
  readonly index: number;
  readonly edges: readonly IndexedAssetEdge[];
}>();

/** One canonical walker for exact deletion guards and snapshot-wide queries. */
function visitAssetReferences(project: Project, register: RegisterReference, only?: string): void {
  let sink = register;
  const add: RegisterReference = (ids, reference) => {
    if (only === undefined) sink(ids, reference);
    else if (typeof ids === 'string') {
      if (ids === only) register(only, reference);
    } else if (ids instanceof Set) {
      if (ids.has(only)) register(only, reference);
    } else if (ids) {
      for (const id of ids) {
        if (id !== only) continue;
        register(only, reference);
        break;
      }
    }
  };

  project.assets.forEach((asset, index) => {
    if (asset.kind !== 'image' || asset.derivedSource?.origin !== 'expression-tone') return;
    add(asset.derivedSource.sourceAssetId, {
      kind: 'expression-tone-source',
      path: `assets[${index}].derivedSource.sourceAssetId`,
      label: `表情“${asset.name}”恢复原色用的底图`,
    });
  });

  project.animations.forEach((animation, animationIndex) => {
    if ('kind' in animation && animation.kind === 'fla-graphic' && animation.structure) {
      add(structureAssetIds(animation.structure, only), {
        kind: 'animation-structure',
        path: `animations[${animationIndex}].structure`,
        label: `动画“${animation.name}”的元件内容`,
      });
    }
    animation.frames.forEach((frame, frameIndex) => {
      if (frame.assetId === undefined || (only !== undefined && frame.assetId !== only)) return;
      add(frame.assetId, {
        kind: 'animation-frame',
        path: `animations[${animationIndex}].frames[${frameIndex}].assetId`,
        label: `Animation “${animation.name}” frame ${frame.ordinal + 1}`,
      });
    });
  });

  project.characters.forEach((character, characterIndex) => {
    for (const [poseIndex, pose] of (character.mouthPoseSet?.poses ?? []).entries()) {
      const resolved = resolveCharacterFaceSourceOrNull(project, pose.source);
      if (resolved) {
        add([resolved.assetId, ...(resolved.flaGraphic?.resourceAssetIds ?? [])], { kind: 'character-mouth', path: `characters[${characterIndex}].mouthPoseSet.poses[${poseIndex}].source`,
          label: `角色“${character.name}”的口型“${pose.name}”` });
      }
    }
    const talking = findTalkingAnimation(project, character.talkingAnimationId);
    if (talking) {
      add(listTalkingAnimationImageIds(talking), {
        kind: 'character-mouth',
        path: `characters[${characterIndex}].talkingAnimationId`,
        label: `角色“${character.name}”的说话动画`,
      });
    }
    for (const [expressionId, source] of Object.entries(character.expressionTalkingSources ?? {})) {
      const animation = findTalkingAnimation(project, source.animationId);
      if (!animation) continue;
      const expression = (character.expressions ?? []).find((entry) => entry.id === expressionId);
      add(listTalkingAnimationImageIds(animation), {
        kind: 'character-mouth',
        path: `characters[${characterIndex}].expressionTalkingSources.${expressionId}`,
        label: `角色“${character.name}”的表情“${expression?.name ?? ''}”专属说话动画`,
      });
    }
    if (character.mode === 'adaptive-parts') {
      if (character.borrowedRig) add(character.borrowedRig.parts.map(part => {
        const visual = resolveCharacterPartVisualSource(part);
        return visual.kind === 'image' ? visual.assetId : undefined;
      }), { kind: 'character-base', path: `characters[${characterIndex}].borrowedRig`,
        label: `角色“${character.name}”的借用骨骼外观` });
      add(character.riglessAppearance?.assetId, {
        kind: 'character-base', path: `characters[${characterIndex}].riglessAppearance.assetId`, label: `角色“${character.name}”的替换整图`,
      });
    }
    if (character.mode !== 'composite') {
      (character.skins ?? []).forEach((skin, skinIndex) => {
        add(skin.whole?.assetId, {
          kind: 'character-base',
          path: `characters[${characterIndex}].skins[${skinIndex}].whole.assetId`,
          label: `角色“${character.name}”的皮肤“${skin.name}”`,
        });
        add(skin.mouthOpenAssetId, {
          kind: 'character-mouth',
          path: `characters[${characterIndex}].skins[${skinIndex}].mouthOpenAssetId`,
          label: `角色“${character.name}”皮肤“${skin.name}”的张嘴图`,
        });
        for (const [partId, img] of Object.entries(skin.partImages ?? {})) {
          add(img.assetId, {
            kind: 'character-part',
            path: `characters[${characterIndex}].skins[${skinIndex}].partImages.${partId}.assetId`,
            label: `角色“${character.name}”皮肤“${skin.name}”的部件图`,
          });
        }
        for (const [exprId, exprAssetId] of Object.entries(skin.expressionImages ?? {})) {
          add(exprAssetId, {
            kind: 'character-expression',
            path: `characters[${characterIndex}].skins[${skinIndex}].expressionImages.${exprId}`,
            label: `角色“${character.name}”皮肤“${skin.name}”的表情图`,
          });
        }
        for (const [poseId, poseAssetId] of Object.entries(skin.poseImages ?? {})) {
          add(poseAssetId, {
            kind: 'character-mouth',
            path: `characters[${characterIndex}].skins[${skinIndex}].poseImages.${poseId}`,
            label: `角色“${character.name}”皮肤“${skin.name}”的口型图`,
          });
        }
      });
    }
    if (character.mode === 'adaptive-parts') {
      character.parts.forEach((part, partIndex) => {
        const visualSource = resolveCharacterPartVisualSource(part);
        const originalId = part.autoRigBaseline?.originalAssetId;
        if (originalId && (visualSource.kind !== 'image' || originalId !== visualSource.assetId)) {
          add(originalId, {
            kind: 'character-part',
            path: `characters[${characterIndex}].parts[${partIndex}].autoRigBaseline.originalAssetId`,
            label: `Character "${character.name}" Part ${part.displayName ?? part.partId} (original split asset)`,
          });
        }
        if (visualSource.kind !== 'image') {
          return;
        }
        add(visualSource.assetId, {
          kind: 'character-part',
          path: `characters[${characterIndex}].parts[${partIndex}].${part.visualSource ? 'visualSource.assetId' : 'assetId'}`,
          label:
            `Character "${character.name}" Part ` +
            `${part.displayName ?? part.partId}`,
        });
      });
      (character.expressions ?? []).forEach((expression, expressionIndex) => {
        if (expression.visualSource) {
          add(resolveCharacterFaceSource(project, expression.visualSource).flaGraphic?.resourceAssetIds, { kind: 'character-expression', path: `characters[${characterIndex}].expressions[${expressionIndex}].visualSource`, label: `角色“${character.name}”的表情“${expression.name}”` });
        }
        add(expression.assetId, {
          kind: 'character-expression',
          path:
            `characters[${characterIndex}].expressions` +
            `[${expressionIndex}].assetId`,
          label: `角色“${character.name}”的表情“${expression.name}”`,
        });
      });
      add(character.mouthOpenAssetId, {
        kind: 'character-mouth',
        path: `characters[${characterIndex}].mouthOpenAssetId`,
        label: `角色“${character.name}”的张嘴图片`,
      });
      if (character.mouthOpenVisualSource) {
        add(resolveCharacterFaceSource(project, character.mouthOpenVisualSource).flaGraphic?.resourceAssetIds, { kind: 'character-mouth', path: `characters[${characterIndex}].mouthOpenVisualSource`, label: `角色“${character.name}”的张嘴状态` });
      }
      return;
    }
    add(character.baseAssetId, {
      kind: 'character-base',
      path: `characters[${characterIndex}].baseAssetId`,
      label: `角色“${character.name}”的基础图片`,
    });
    if (character.mode === 'composite') {
      add(character.bodyAssetId, {
        kind: 'character-body',
        path: `characters[${characterIndex}].bodyAssetId`,
        label: `角色“${character.name}”的身体图片`,
      });
    }
    if (character.mode === 'composite') {
      add(character.head?.assetId, {
        kind: 'character-head',
        path: `characters[${characterIndex}].head.assetId`,
        label: `Character “${character.name}” Head image`,
      });
    }
    character.expressions.forEach((expression, expressionIndex) => {
      if (expression.visualSource) {
        add(resolveCharacterFaceSource(project, expression.visualSource).flaGraphic?.resourceAssetIds, { kind: 'character-expression', path: `characters[${characterIndex}].expressions[${expressionIndex}].visualSource`, label: `角色“${character.name}”的表情“${expression.name}”` });
      }
      add(expression.assetId, {
        kind: 'character-expression',
        path:
          `characters[${characterIndex}].expressions` +
          `[${expressionIndex}].assetId`,
        label: `角色“${character.name}”的表情“${expression.name}”`,
      });
    });
    add(character.mouthOpenAssetId, {
      kind: 'character-mouth',
      path: `characters[${characterIndex}].mouthOpenAssetId`,
      label: `角色“${character.name}”的张嘴图片`,
    });
    if (character.mouthOpenVisualSource) {
      add(resolveCharacterFaceSource(project, character.mouthOpenVisualSource).flaGraphic?.resourceAssetIds, { kind: 'character-mouth', path: `characters[${characterIndex}].mouthOpenVisualSource`, label: `角色“${character.name}”的张嘴状态` });
    }
  });

  const scanPartInstance = (
    layer: Project['shots'][number]['layers'][number], layerPath: string, label: string,
  ): void => {
    if (layer.localProp) add(layer.localProp.sourceAssetId, {
      kind: 'shot-layer', path: `${layerPath}.localProp.sourceAssetId`, label: `${label}的独立道具原图“${layer.name}”`,
    });
    if (layer.particleEmitter?.appearance?.kind === 'sequence') add(layer.particleEmitter.appearance.assetIds, {
      kind: 'shot-layer', path: `${layerPath}.particleEmitter.appearance.assetIds`, label: `${label}的粒子发射器“${layer.name}”`,
    });
    if (layer.parkedRigPerformance || layer.parkedRigBacklog?.length) {
      add([
        ...[...parkedRigVisualSources(layer)].flatMap(source => source.kind === 'image' ? [source.assetId] : []),
        ...parkedRigRecords(layer).flatMap(record => Object.values(record.registeredPartImages ?? {})),
      ], { kind: 'character-part-instance', path: `${layerPath}.parkedRigPerformance`, label: `${label}的待恢复部件素材` });
    }
    if (layer.characterAppearance) {
      add(layerAppearanceAssetIds(layer.characterAppearance), { kind: 'character-part-instance', path: `${layerPath}.characterAppearance`,
        label: `${label}的角色实例“${layer.name}”外观` });
    }
    for (const [partId, { visual }] of Object.entries(layer.characterPartOverrides ?? {})) {
      if (visual?.source.kind === 'image') {
        add(visual.source.assetId, {
          kind: 'character-part-instance',
          path: `${layerPath}.characterPartOverrides.${partId}.visual.source.assetId`,
          label: `${label}的角色实例“${layer.name}”部件素材`,
        });
      }
    }
  };

  const scanPartAttachments = (
    events: Project['shots'][number]['timelineEvents'], path: string, label: string,
  ): void => {
    events.forEach((event, eventIndex) => {
      if (event.type !== 'character-part-attachment' || event.attachment.kind !== 'source') return;
      const { source } = event.attachment.visual;
      if (source.kind !== 'image') return;
      add(source.assetId, {
        kind: 'character-part-attachment',
        path: `${path}.timelineEvents[${eventIndex}].attachment.visual.source.assetId`,
        label: `${label}的角色部件切换关键帧`,
      });
    });
  };

  const scanShot = (shot: Project['shots'][number], shotPath: string) => {
    if (shot.storyboard?.sketchAssetId) add(shot.storyboard.sketchAssetId, {
      kind: 'shot-storyboard', path: `${shotPath}.storyboard.sketchAssetId`, label: `镜头“${shot.name}”的分镜草图`,
    });
    shot.storyboard?.referenceAssetIds?.forEach((id, index) => add(id, {
      kind: 'shot-storyboard', path: `${shotPath}.storyboard.referenceAssetIds[${index}]`, label: `镜头“${shot.name}”的分镜参考`,
    }));
    scanPartAttachments(shot.timelineEvents, `${shotPath}`, `镜头“${shot.name}”`);
    if (shot.retainedBeyondDuration?.timelineEvents.length) {
      scanPartAttachments(
        shot.retainedBeyondDuration.timelineEvents,
        `${shotPath}.retainedBeyondDuration`,
        `镜头“${shot.name}”保留区`,
      );
    }
    shot.retainedBeyondDuration?.audioClips.forEach((clip, clipIndex) => {
      add(clip.assetId, {
        kind: 'audio-clip',
        path: `${shotPath}.retainedBeyondDuration.audioClips[${clipIndex}].assetId`,
        label: `镜头“${shot.name}”保留区音频“${clip.name}”`,
      });
    });
    shot.layers.forEach((layer, layerIndex) => {
      scanPartInstance(layer, `${shotPath}.layers[${layerIndex}]`, `镜头“${shot.name}”`);
      if (layer.source.kind === 'video') {
        add(layer.source.assetId, {
          kind: 'shot-layer',
          path: `${shotPath}.layers[${layerIndex}].source.assetId`,
          label: `镜头“${shot.name}”的视频图层“${layer.name}”`,
        });
        add(layer.source.audioAssetId, {
          kind: 'shot-layer',
          path: `${shotPath}.layers[${layerIndex}].source.audioAssetId`,
          label: `镜头“${shot.name}”的视频音轨“${layer.name}”`,
        });
        return;
      }
      if (layer.source.kind !== 'asset') return;
      const background = shot.backgroundLayerId === layer.id;
      add(layer.source.assetId, {
        kind: background ? 'shot-background' : 'shot-layer',
        path:
          `${shotPath}.layers[${layerIndex}]` +
          '.source.assetId',
        label: `镜头“${shot.name}”的${background ? '背景' : '图层'}“${layer.name}”`,
      });
    });

    const dialoguesByClip = new Map<string, number[]>();
    shot.dialogues.forEach((dialogue, dialogueIndex) => {
      if (dialogue.audioClipId != null) {
        const bound = dialoguesByClip.get(dialogue.audioClipId);
        if (bound) bound.push(dialogueIndex);
        else dialoguesByClip.set(dialogue.audioClipId, [dialogueIndex]);
      }
      const preparedAssetId = dialogue.preparedAudio?.assetId;
      if (preparedAssetId === undefined || (only !== undefined && preparedAssetId !== only)) return;
      add(preparedAssetId, {
        kind: 'dialogue-audio',
        path: `${shotPath}.dialogues[${dialogueIndex}].preparedAudio.assetId`,
        label: `镜头“${shot.name}”的待安排对白“${dialoguePreview(dialogue.text)}”`,
      });
    });
    shot.audioClips.forEach((clip, clipIndex) => {
      add(clip.assetId, {
        kind: 'audio-clip',
        path: `${shotPath}.audioClips[${clipIndex}].assetId`,
        label: `镜头“${shot.name}”的音频片段“${clip.name}”`,
      });
      if (only !== undefined && clip.assetId !== only) return;
      for (const dialogueIndex of dialoguesByClip.get(clip.id) ?? []) {
        const dialogue = shot.dialogues[dialogueIndex]!;
        add(clip.assetId, {
          kind: 'dialogue-audio',
          path:
            `${shotPath}.dialogues[${dialogueIndex}]` +
            '.audioClipId',
          label:
            `镜头“${shot.name}”的对白` +
            `“${dialoguePreview(dialogue.text)}”`,
        });
      }
    });
    shot.layers.forEach((layer, layerIndex) => {
      layer.shotMotion?.adaptiveBasis?.parts.forEach((basis, basisIndex) => {
        if (basis.visualSource.kind === 'image') {
          add(basis.visualSource.assetId, {
            kind: 'shot-clip-visual',
            path:
              `${shotPath}.layers[${layerIndex}].shotMotion` +
              `.adaptiveBasis.parts[${basisIndex}].visualSource.assetId`,
            label: `镜头“${shot.name}”的冻结动画视觉“${layer.name}”`,
          });
        }
      });
    });
  };

  visitReferenceShots(project, (shot, shotPath, shotIndex) => {
    if (only !== undefined || shotIndex === undefined) {
      scanShot(shot, shotPath);
      return;
    }
    let cached = immutableShotAssetEdges.get(shot);
    // Exact paths are positional; moving an unchanged Shot re-emits its
    // paths, but changes to other Shots do not revisit this one's content.
    if (cached?.index !== shotIndex) {
      const edges: IndexedAssetEdge[] = [];
      sink = (ids, reference) => {
        if (typeof ids === 'string') edges.push([ids, reference]);
        else if (ids) {
          const idsForEdge = [...new Set(ids)].filter((id): id is string => id !== undefined);
          if (idsForEdge.length) edges.push([idsForEdge, reference]);
        }
      };
      try {
        scanShot(shot, shotPath);
      } finally {
        sink = register;
      }
      cached = { index: shotIndex, edges };
      immutableShotAssetEdges.set(shot, cached);
    }
    for (const [ids, reference] of cached.edges) register(ids, reference);
  });

  project.editorialSequences?.forEach((sequence, i) => sequence.presentations?.forEach((profile, j) => {
    if (profile.watermark) add(profile.watermark.assetId, { kind: 'editorial-watermark',
      path: `editorialSequences[${i}].presentations[${j}].watermark.assetId`, label: `序列“${sequence.name}”的“${profile.name}”水印` });
  }));
  project.editorialSequences?.forEach((sequence, i) => sequence.audioMix?.clips?.forEach((clip, j) => {
    add(clip.assetId, { kind: 'editorial-audio', path: `editorialSequences[${i}].audioMix.clips[${j}].assetId`,
      label: `序列“${sequence.name}”的跨镜头音轨“${clip.name}”` });
  }));
  project.shotTemplates?.forEach((template, templateIndex) => {
    const snapshot = template.snapshot;
    scanPartAttachments(snapshot.timelineEvents, `shotTemplates[${templateIndex}].snapshot`, `镜头模板“${template.name}”`);
    const retained = snapshot.retainedBeyondDuration;
    if (retained) {
      const path = `shotTemplates[${templateIndex}].snapshot.retainedBeyondDuration`;
      scanPartAttachments(retained.timelineEvents, path, `镜头模板“${template.name}”保留区`);
      retained.audioClips.forEach((clip, index) => {
        add(clip.assetId, { kind: 'shot-template-audio',
          path: `${path}.audioClips[${index}].assetId`, label: `镜头模板“${template.name}”保留区音频“${clip.name}”` });
      });
    }

    snapshot.layers.forEach((layer, layerIndex) => {
      scanPartInstance(layer, `shotTemplates[${templateIndex}].snapshot.layers[${layerIndex}]`, `镜头模板“${template.name}”`);
      if (layer.source.kind === 'video') {
        add(layer.source.assetId, {
          kind: 'shot-template-layer',
          path: `shotTemplates[${templateIndex}].snapshot.layers[${layerIndex}].source.assetId`,
          label: `镜头模板“${template.name}”的视频图层“${layer.name}”`,
        });
        add(layer.source.audioAssetId, {
          kind: 'shot-template-layer',
          path: `shotTemplates[${templateIndex}].snapshot.layers[${layerIndex}].source.audioAssetId`,
          label: `镜头模板“${template.name}”的视频音轨“${layer.name}”`,
        });
        return;
      }
      if (layer.source.kind !== 'asset') return;
      const background = snapshot.backgroundLayerId === layer.id;
      add(layer.source.assetId, {
        kind: background ? 'shot-template-background' : 'shot-template-layer',
        path: `shotTemplates[${templateIndex}].snapshot.layers[${layerIndex}].source.assetId`,
        label: `镜头模板“${template.name}”的${background ? '背景' : '图层'}“${layer.name}”`,
      });
    });
    snapshot.audioClips.forEach((clip, clipIndex) => {
      add(clip.assetId, {
        kind: 'shot-template-audio',
        path: `shotTemplates[${templateIndex}].snapshot.audioClips[${clipIndex}].assetId`,
        label: `镜头模板“${template.name}”的音频片段“${clip.name}”`,
      });
    });
    snapshot.layers.forEach((layer, layerIndex) => {
      layer.shotMotion?.adaptiveBasis?.parts.forEach((basis, basisIndex) => {
        if (basis.visualSource.kind === 'image') {
          add(basis.visualSource.assetId, {
            kind: 'shot-template-clip-visual',
            path:
              `shotTemplates[${templateIndex}].snapshot.layers[${layerIndex}]` +
              `.shotMotion.adaptiveBasis.parts[${basisIndex}].visualSource.assetId`,
            label: `镜头模板“${template.name}”的冻结动画视觉“${layer.name}”`,
          });
        }
      });
    });
  });

  (project.sharedScenes ?? []).forEach((scene, sceneIndex) => {
    scene.members.forEach((member, memberIndex) => {
      if (member.source.kind === 'asset') {
        add(member.source.assetId, {
          kind: 'shared-scene-member',
          path: `sharedScenes[${sceneIndex}].members[${memberIndex}].source.assetId`,
          label: `共享布景“${scene.name}”的成员“${member.name}”`,
        });
      } else if (member.source.kind === 'video') {
        add([member.source.assetId, member.source.audioAssetId], {
          kind: 'shared-scene-member',
          path: `sharedScenes[${sceneIndex}].members[${memberIndex}].source.assetId`,
          label: `共享布景“${scene.name}”的视频成员“${member.name}”`,
        });
      }
    });
  });

}

export function scanAssetReferences(project: Project, assetId: string): AssetReference[] {
  const references: AssetReference[] = [];
  visitAssetReferences(project, (_, reference) => references.push(reference), assetId);
  return references;
}

const projectAssetReferences = new WeakMap<Project, ReadonlyMap<string, readonly AssetReference[]>>();

/**
 * Exact reverse asset edges of an immutable published snapshot. Build once
 * for bulk/detail consumers, without a whole-project traversal per AssetId.
 */
export function indexProjectAssetReferences(project: Project): ReadonlyMap<string, readonly AssetReference[]> {
  const previous = projectAssetReferences.get(project);
  if (previous) return previous;
  const byId = new Map<string, AssetReference[]>();
  visitAssetReferences(project, (ids, reference) => {
    if (ids === undefined) return;
    const append = (id: string) => {
      const edges = byId.get(id);
      if (edges) edges.push(reference);
      else byId.set(id, [reference]);
    };
    if (typeof ids === 'string') append(ids);
    else for (const id of new Set(ids)) {
      if (id !== undefined) append(id);
    }
  });
  projectAssetReferences.set(project, byId);
  return byId;
}

export type AnimationDefinitionReferenceKind =
  | 'shot-clip-visual'
  | 'shot-layer'
  | 'shot-background'
  | 'timeline-graphic-event'
  | 'character-expression'
  | 'character-mouth'
  | 'character-talking'
  | 'character-action'
  | 'character-part'
  | 'character-part-instance'
  | 'character-part-attachment'
  | 'animation-segment'
  | 'shared-scene-member';

export interface AnimationDefinitionReference {
  kind: AnimationDefinitionReferenceKind;
  path: string;
  label: string;
}

/**
 * Lists every persisted owner that still references one Animation Definition.
 * Reused by Definition deletion protection so a shared/native Graphic can never
 * be removed while a Layer instance, Character part, event, or saved segment
 * still points at it.
 */
export function scanAnimationDefinitionReferences(
  project: Project,
  animationId: string,
): AnimationDefinitionReference[] {
  const references: AnimationDefinitionReference[] = [];

  const scanShot = (
    content: Pick<Project['shots'][number], 'layers' | 'backgroundLayerId' | 'timelineEvents' | 'retainedBeyondDuration'>,
    path: string,
    label: string,
  ): void => {
    content.layers.forEach((layer, layerIndex) => {
      if (layer.particleEmitter?.appearance?.kind === 'graphic' && layer.particleEmitter.appearance.animationId === animationId) {
        references.push({ kind: 'shot-layer', path: `${path}.layers[${layerIndex}].particleEmitter.appearance.animationId`,
          label: `${label}的粒子发射器“${layer.name}”` });
      }
      if (layer.source.kind === 'animation' && layer.source.animationId === animationId) {
        const isBackground = content.backgroundLayerId === layer.id;
        references.push({
          kind: isBackground ? 'shot-background' : 'shot-layer',
          path: `${path}.layers[${layerIndex}].source.animationId`,
          label: `${label}的${isBackground ? '背景' : '动画'}图层“${layer.name}”`,
        });
      }
      if ([...parkedRigVisualSources(layer)].some(source => source.kind === 'fla-graphic' && source.animationId === animationId)) {
        references.push({ kind: 'character-part-instance', path: `${path}.layers[${layerIndex}].parkedRigPerformance`, label: `${label}的待恢复元件` });
      }
      for (const [partId, { visual }] of Object.entries(layer.characterPartOverrides ?? {})) {
        if (visual?.source.kind === 'fla-graphic' && visual.source.animationId === animationId) {
          references.push({
            kind: 'character-part-instance',
            path: `${path}.layers[${layerIndex}].characterPartOverrides.${partId}.visual.source.animationId`,
            label: `${label}的角色实例“${layer.name}”部件素材`,
          });
        }
      }
      const clip = layer.shotMotion;
      if (clip?.adaptiveBasis) {
        clip.adaptiveBasis.parts.forEach(({ visualSource }, basisIndex) => {
          if (visualSource.kind === 'fla-graphic' && visualSource.animationId === animationId) {
            references.push({
              kind: 'shot-clip-visual',
              path: `${path}.layers[${layerIndex}].shotMotion.adaptiveBasis.parts[${basisIndex}].visualSource.animationId`,
              label: `${label}的冻结动画视觉“${layer.name}”`,
            });
          }
        });
      }
      if (clip?.graphicBasis?.animationId === animationId) {
        references.push({
          kind: 'shot-clip-visual',
          path: `${path}.layers[${layerIndex}].shotMotion.graphicBasis.animationId`,
          label: `${label}的元件动画“${layer.name}”`,
        });
      }
    });
    const scanEvents = (events: Project['shots'][number]['timelineEvents'], ownerPath: string) => events.forEach((event, eventIndex) => {
      if (event.type === 'character-part-attachment' && event.attachment.kind === 'source') {
        const { source } = event.attachment.visual;
        if (source.kind === 'fla-graphic' && source.animationId === animationId) {
          references.push({
            kind: 'character-part-attachment',
            path: `${ownerPath}.timelineEvents[${eventIndex}].attachment.visual.source.animationId`,
            label: `${label}的角色部件切换关键帧`,
          });
        }
      }
      if (
        (event.type === 'graphic-frame' || event.type === 'graphic-playback') &&
        event.animationId === animationId
      ) {
        references.push({
          kind: 'timeline-graphic-event',
          path: `${ownerPath}.timelineEvents[${eventIndex}].animationId`,
          label: `${label}的元件帧事件`,
        });
      }
    });
    scanEvents(content.timelineEvents, path);
    if (content.retainedBeyondDuration) scanEvents(content.retainedBeyondDuration.timelineEvents, `${path}.retainedBeyondDuration`);

  };
  visitReferenceShots(project, (shot, path) => scanShot(shot, path, `镜头“${shot.name}”`));
  project.shotTemplates?.forEach((template, index) => {
    scanShot(template.snapshot, `shotTemplates[${index}].snapshot`, `镜头模板“${template.name}”`);
  });

  for (const [animationSegmentIndex, segment] of (project.animationSegments ?? []).entries()) {
    if (segment.animationId !== animationId) continue;
    references.push({
      kind: 'animation-segment',
      path: `animationSegments[${animationSegmentIndex}].animationId`,
      label: `可复用片段“${segment.name}”`,
    });
  }

  project.characters.forEach((character, characterIndex) => {
    if (character.talkingAnimationId === animationId) {
      references.push({
        kind: 'character-talking',
        path: `characters[${characterIndex}].talkingAnimationId`,
        label: `角色“${character.name}”的说话动画`,
      });
    }
    for (const [expressionId, source] of Object.entries(character.expressionTalkingSources ?? {})) {
      if (source.animationId !== animationId) continue;
      const expression = (character.expressions ?? []).find((entry) => entry.id === expressionId);
      references.push({
        kind: 'character-talking',
        path: `characters[${characterIndex}].expressionTalkingSources.${expressionId}.animationId`,
        label: `角色“${character.name}”的表情“${expression?.name ?? ''}”专属说话动画`,
      });
    }
    for (const [poseIndex, pose] of (character.mouthPoseSet?.poses ?? []).entries()) {
      if (pose.source.kind !== 'fla-graphic' || pose.source.animationId !== animationId) continue;
      references.push({
        kind: 'character-mouth',
        path: `characters[${characterIndex}].mouthPoseSet.poses[${poseIndex}].source.animationId`,
        label: `角色“${character.name}”的口型“${pose.name}”`,
      });
    }
    if (
      character.mouthOpenVisualSource &&
      character.mouthOpenVisualSource.animationId === animationId
    ) {
      references.push({
        kind: 'character-mouth',
        path: `characters[${characterIndex}].mouthOpenVisualSource.animationId`,
        label: `角色“${character.name}”的张嘴状态`,
      });
    }
    (character.actions ?? []).forEach((action, actionIndex) => {
      if (!('animationId' in action) || action.animationId !== animationId) return;
      references.push({
        kind: 'character-action',
        path: `characters[${characterIndex}].actions[${actionIndex}].animationId`,
        label: `角色“${character.name}”的动作`,
      });
    });
    (character.expressions ?? []).forEach((expression, expressionIndex) => {
      if (expression.visualSource?.animationId !== animationId) return;
      references.push({
        kind: 'character-expression',
        path: `characters[${characterIndex}].expressions[${expressionIndex}].visualSource.animationId`,
        label: `角色“${character.name}”的表情“${expression.name}”`,
      });
    });
    if (character.mode === 'adaptive-parts') {
      character.parts.forEach((part, partIndex) => {
        const visualSource = resolveCharacterPartVisualSource(part);
        if (visualSource.kind !== 'fla-graphic' || visualSource.animationId !== animationId) return;
        references.push({
          kind: 'character-part',
          path: `characters[${characterIndex}].parts[${partIndex}].visualSource.animationId`,
          label: `角色“${character.name}”的零件“${part.displayName ?? part.partId}”`,
        });
      });
    }
  });

  (project.sharedScenes ?? []).forEach((scene, sceneIndex) => {
    scene.members.forEach((member, memberIndex) => {
      if (member.source.kind !== 'animation' || member.source.animationId !== animationId) return;
      references.push({
        kind: 'shared-scene-member',
        path: `sharedScenes[${sceneIndex}].members[${memberIndex}].source.animationId`,
        label: `共享布景“${scene.name}”的动画成员“${member.name}”`,
      });
    });
  });

  return references;
}

export function scanCharacterReferences(
  project: Project,
  characterId: string,
): CharacterReference[] {
  const references: CharacterReference[] = [];
  visitReferenceShots(project, (shot, shotPath) => {
    shot.layers.forEach((layer, layerIndex) => {
      if (parkedRigRecords(layer).some(record => record.sourceCharacterId === characterId)) {
        references.push({ kind: 'shot-layer-character', path: `${shotPath}.layers[${layerIndex}].parkedRigPerformance`,
          label: `镜头“${shot.name}”中的待恢复角色表演` });
      }

      if (
        layer.source.kind !== 'character' ||
        layer.source.characterId !== characterId
      ) {
        return;
      }
      references.push({
        kind: 'shot-layer-character',
        path:
          `${shotPath}.layers[${layerIndex}]` +
          '.source.characterId',
        label: `镜头“${shot.name}”的角色图层“${layer.name}”`,
      });
    });
    shot.dialogues.forEach((dialogue, dialogueIndex) => {
      if (dialogue.characterId !== characterId) return;
      references.push({
        kind: 'dialogue-character',
        path: `${shotPath}.dialogues[${dialogueIndex}].characterId`,
        label:
          `镜头“${shot.name}”的对白` +
          `“${dialoguePreview(dialogue.text)}”`,
      });
    });
  });
  project.shotTemplates?.forEach((template, templateIndex) => {
    template.snapshot.layers.forEach((layer, layerIndex) => {
      if (parkedRigRecords(layer).some(record => record.sourceCharacterId === characterId)) {
        references.push({ kind: 'shot-template-character', path: `shotTemplates[${templateIndex}].snapshot.layers[${layerIndex}].parkedRigPerformance`,
          label: `镜头模板“${template.name}”中的待恢复角色表演` });
      }

      if (layer.source.kind !== 'character' || layer.source.characterId !== characterId) {
        return;
      }
      references.push({
        kind: 'shot-template-character',
        path: `shotTemplates[${templateIndex}].snapshot.layers[${layerIndex}].source.characterId`,
        label: `镜头模板“${template.name}”的角色图层“${layer.name}”`,
      });
    });
  });
  (project.sharedScenes ?? []).forEach((scene, sceneIndex) => {
    scene.members.forEach((member, memberIndex) => {
      if (member.source.kind !== 'character' || member.source.characterId !== characterId) {
        return;
      }
      references.push({
        kind: 'shared-scene-character',
        path: `sharedScenes[${sceneIndex}].members[${memberIndex}].source.characterId`,
        label: `共享布景“${scene.name}”的角色成员“${member.name}”`,
      });
    });
  });
  return references;
}

export function hasCharacterFaceTimelineEvents(project: Project, characterId: string): boolean {
  return project.shots.some((shot) => {
    const layerIds = new Set(shot.layers.flatMap((layer) =>
      layer.source.kind === 'character' && layer.source.characterId === characterId
        ? [layer.id]
        : [],
    ));
    return shot.timelineEvents.some((event) =>
      (event.type === 'expression' || event.type === 'mouth-cue') && layerIds.has(event.layerId),
    );
  });
}

export function scanExpressionReferences(
  project: Project,
  characterId: string,
  expressionId: string,
): ExpressionReference[] {
  const references: ExpressionReference[] = [];
  visitReferenceShots(project, (shot, shotPath) => {
    const characterLayerIds = new Set<string>();
    shot.layers.forEach((layer, layerIndex) => {
      if (parkedRigRecords(layer).some(record =>
        (record.sourceCharacterId ?? (layer.source.kind === 'character' ? layer.source.characterId : undefined)) === characterId &&
        record.expressionEvents?.some(event => event.expressionId === expressionId))) {
        references.push({ kind: 'timeline-expression-event', path: `${shotPath}.layers[${layerIndex}].parkedRigPerformance`,
          label: `镜头“${shot.name}”中的待恢复表情` });
      }

      if (
        layer.source.kind !== 'character' ||
        layer.source.characterId !== characterId
      ) {
        return;
      }
      characterLayerIds.add(layer.id);
      if (layer.source.expressionId !== expressionId) return;
      references.push({
        kind: 'shot-layer-expression',
        path:
          `${shotPath}.layers[${layerIndex}]` +
          '.source.expressionId',
        label: `镜头“${shot.name}”的角色图层“${layer.name}”`,
      });
    });
    shot.timelineEvents.forEach((event, eventIndex) => {
      if (
        event.type !== 'expression' ||
        event.expressionId !== expressionId ||
        !characterLayerIds.has(event.layerId)
      ) {
        return;
      }
      references.push({
        kind: 'timeline-expression-event',
        path:
          `${shotPath}.timelineEvents[${eventIndex}]` +
          '.expressionId',
        label: `镜头“${shot.name}”的表情切换事件`,
      });
    });
    shot.retainedBeyondDuration?.timelineEvents.forEach((event, eventIndex) => {
      if (
        event.type !== 'expression' ||
        event.expressionId !== expressionId ||
        !characterLayerIds.has(event.layerId)
      ) {
        return;
      }
      references.push({
        kind: 'timeline-expression-event',
        path: `${shotPath}.retainedBeyondDuration.timelineEvents[${eventIndex}].expressionId`,
        label: `镜头“${shot.name}”保留区的表情切换事件`,
      });
    });
  });
  project.shotTemplates?.forEach((template, templateIndex) => {
    const characterLayerIds = new Set<string>();
    template.snapshot.layers.forEach((layer, layerIndex) => {
      if (parkedRigRecords(layer).some(record =>
        (record.sourceCharacterId ?? (layer.source.kind === 'character' ? layer.source.characterId : undefined)) === characterId &&
        record.expressionEvents?.some(event => event.expressionId === expressionId))) {
        references.push({ kind: 'shot-template-expression-event', path: `shotTemplates[${templateIndex}].snapshot.layers[${layerIndex}].parkedRigPerformance`,
          label: `镜头模板“${template.name}”中的待恢复表情` });
      }

      if (layer.source.kind !== 'character' || layer.source.characterId !== characterId) {
        return;
      }
      characterLayerIds.add(layer.id);
      if (layer.source.expressionId !== expressionId) return;
      references.push({
        kind: 'shot-template-layer-expression',
        path: `shotTemplates[${templateIndex}].snapshot.layers[${layerIndex}].source.expressionId`,
        label: `镜头模板“${template.name}”的角色图层“${layer.name}”`,
      });
    });
    const scanEvents = (events: Project['shots'][number]['timelineEvents'], basePath: string) => events.forEach((event, eventIndex) => {
      if (
        event.type !== 'expression' ||
        event.expressionId !== expressionId ||
        !characterLayerIds.has(event.layerId)
      ) {
        return;
      }
      references.push({
        kind: 'shot-template-expression-event',
        path: `${basePath}.timelineEvents[${eventIndex}].expressionId`,
        label: `镜头模板“${template.name}”的表情切换事件`,
      });
    });
    const basePath = `shotTemplates[${templateIndex}].snapshot`;
    scanEvents(template.snapshot.timelineEvents, basePath);
    if (template.snapshot.retainedBeyondDuration) scanEvents(template.snapshot.retainedBeyondDuration.timelineEvents,
      `${basePath}.retainedBeyondDuration`);

  });
  return references;
}

export function scanCharacterActionReferences(
  project: Project,
  characterId: string,
  actionId: string,
): CharacterActionReference[] {
  const references: CharacterActionReference[] = [];
  visitReferenceShots(project, (shot, shotPath) => {
    for (const [layerIndex, layer] of shot.layers.entries()) {
      if (parkedRigRecords(layer).some(record =>
        (record.sourceCharacterId ?? (layer.source.kind === 'character' ? layer.source.characterId : undefined)) === characterId &&
        record.events.some(event => event.type === 'character-action' && event.actionId === actionId))) {
        references.push({ kind: 'timeline-character-action-event', path: `${shotPath}.layers[${layerIndex}].parkedRigPerformance`,
          label: `镜头“${shot.name}”中的待恢复动作` });
      }
    }
    const characterLayerIds = new Set(shot.layers.flatMap((layer) =>
      layer.source.kind === 'character' && layer.source.characterId === characterId
        ? [layer.id]
        : [],
    ));
    shot.timelineEvents.forEach((event, eventIndex) => {
      if (
        event.type !== 'character-action' ||
        event.actionId !== actionId ||
        !characterLayerIds.has(event.layerId)
      ) {
        return;
      }
      references.push({
        kind: 'timeline-character-action-event',
        path: `${shotPath}.timelineEvents[${eventIndex}].actionId`,
        label: `镜头“${shot.name}”中的角色动作段`,
      });
    });
    shot.retainedBeyondDuration?.timelineEvents.forEach((event, eventIndex) => {
      if (
        event.type !== 'character-action' ||
        event.actionId !== actionId ||
        !characterLayerIds.has(event.layerId)
      ) {
        return;
      }
      references.push({
        kind: 'timeline-character-action-event',
        path: `${shotPath}.retainedBeyondDuration.timelineEvents[${eventIndex}].actionId`,
        label: `镜头“${shot.name}”保留区的角色动作段`,
      });
    });
  });
  // #1449: instance-scoped copies keep a provenance link to their origin action.
  const character = project.characters.find((entry) => entry.id === characterId);
  const characterIndex = project.characters.findIndex((entry) => entry.id === characterId);
  (character && 'actions' in character ? character.actions ?? [] : []).forEach((action, actionIndex) => {
    if (!('originActionId' in action) || action.originActionId !== actionId) return;
    references.push({
      kind: 'character-action-origin',
      path: `characters[${characterIndex}].actions[${actionIndex}].originActionId`,
      label: `动作“${action.name}”是它的独立副本`,
    });
  });
  project.shotTemplates?.forEach((template, templateIndex) => {
    for (const [layerIndex, layer] of template.snapshot.layers.entries()) {
      if (parkedRigRecords(layer).some(record =>
        (record.sourceCharacterId ?? (layer.source.kind === 'character' ? layer.source.characterId : undefined)) === characterId &&
        record.events.some(event => event.type === 'character-action' && event.actionId === actionId))) {
        references.push({ kind: 'shot-template-character-action-event', path: `shotTemplates[${templateIndex}].snapshot.layers[${layerIndex}].parkedRigPerformance`,
          label: `镜头模板“${template.name}”中的待恢复动作` });
      }
    }
    const characterLayerIds = new Set(template.snapshot.layers.flatMap((layer) =>
      layer.source.kind === 'character' && layer.source.characterId === characterId
        ? [layer.id]
        : [],
    ));
    const scanEvents = (events: Project['shots'][number]['timelineEvents'], basePath: string) => events.forEach((event, eventIndex) => {
      if (
        event.type !== 'character-action' ||
        event.actionId !== actionId ||
        !characterLayerIds.has(event.layerId)
      ) {
        return;
      }
      references.push({
        kind: 'shot-template-character-action-event',
        path: `${basePath}.timelineEvents[${eventIndex}].actionId`,
        label: `镜头模板“${template.name}”中的角色动作段`,
      });
    });
    const basePath = `shotTemplates[${templateIndex}].snapshot`;
    scanEvents(template.snapshot.timelineEvents, basePath);
    if (template.snapshot.retainedBeyondDuration) scanEvents(template.snapshot.retainedBeyondDuration.timelineEvents,
      `${basePath}.retainedBeyondDuration`);

  });
  return references;
}
