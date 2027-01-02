import { placeEditorialOccurrences } from '../selectors/editorialTiming';
import { compositionParameterKind, compositionTargetExists } from '../models/compositionParameters';
import { resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { parkedRigVisualSources } from '../selectors/parkedRigResources';
import { layerAppearanceAssetIds } from '../selectors/layerCharacterAppearance';
import type { z } from 'zod';
import {
  flaGraphicImageReference,
  resolveFlaGraphicStructureFrame,
  resolveFlaGraphicSymbolChildren,
  type FlaGraphicStructureNode,
} from '../models/flaGraphicStructure';
import { isTalkingAnimationPlaybackInRange, resolveFlaGraphicPreviewTimeline } from '../selectors/animationSourceTimeline';
import { isFlaGraphicDefinition, supportsAnimationFrameSwitch } from '../models/animation';
import { resolveCharacterPartVisualSource, type CharacterPartVisualSource } from '../models/character';
import { isValidFrameTime } from '../timeline/frame-grid';
import { resolveCharacterActionSourceMapping } from '../character-action-source-time';
import type { ProjectData } from '../models/project';
import type { Shot } from '../models/shot';
import { resolveDialogueVoiceParts } from '../selectors/dialogue-voice';
import { isNarratorDialogue } from '../models/dialogue';

function addIssue(
  context: z.RefinementCtx,
  path: PropertyKey[],
  message: string,
): void {
  context.addIssue({ code: 'custom', path, message });
}

function validateUniqueIds(
  values: readonly { id: string }[],
  path: PropertyKey[],
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  values.forEach((value, index) => {
    if (seen.has(value.id)) {
      addIssue(context, [...path, index, 'id'], `Duplicate id: ${value.id}`);
    }
    seen.add(value.id);
  });
}

function validateUniqueNames(
  values: readonly { name: string }[],
  path: PropertyKey[],
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  values.forEach((value, index) => {
    const normalized = value.name.trim().toLocaleLowerCase();
    if (seen.has(normalized)) {
      addIssue(
        context,
        [...path, index, 'name'],
        `Duplicate name: ${value.name}`,
      );
    }
    seen.add(normalized);
  });
}

type ShotLike = Pick<
  Shot,
  | 'durationMs'
  | 'defaultSubtitleStyleId'
  | 'layers'
  | 'backgroundLayerId'
  | 'audioClips'
  | 'dialogues'
  | 'timelineEvents'
  | 'camera'
>;

export function validateProjectReferences(
  project: Omit<ProjectData, 'schemaVersion'>,
  context: z.RefinementCtx,
  scope: 'whole-project' | 'changed-shots' = 'whole-project',
): void {
  // Local parsing is private to edits whose catalog references and ordered
  // Shot IDs match a previously validated Project. Both paths run the same
  // Shot and linked-scene constraints. If a future cross-Shot rule reads
  // mutable Shot content, extend this scope's proof or disable local parsing
  // for affected edits; do not silently leave the rule full-only.
  const validateCatalogs = scope === 'whole-project';
  if (validateCatalogs) {
    validateUniqueIds(project.assets, ['assets'], context);
    validateUniqueIds(project.animations, ['animations'], context);
    validateUniqueNames(project.animations, ['animations'], context);
    validateUniqueIds(project.characters, ['characters'], context);
    validateUniqueNames(project.characters, ['characters'], context);
    validateUniqueIds(project.voiceProfiles, ['voiceProfiles'], context);
    validateUniqueIds(project.subtitleStyles, ['subtitleStyles'], context);
    validateUniqueIds(project.shots, ['shots'], context);
  }

  const compositions = new Map((project.compositions ?? []).map(item => [item.id, item]));
  const projected = new Set<string>();
  project.shots.forEach((shot, index) => {
    const id = shot.projectedCompositionId;
    if (!id) return;
    if (!compositions.has(id) || projected.has(id))
      addIssue(context, ['shots', index, 'projectedCompositionId'], 'Each transient Shot must project one existing composition.');
    projected.add(id);
  });
  const assets = new Map(project.assets.map((asset) => [asset.id, asset]));
  const animations = new Map(
    project.animations.map((animation) => [animation.id, animation]),
  );
  function validateFaceGraphic(source: { animationId: string; firstFrame: number }, path: PropertyKey[]): void {
    const definition = animations.get(source.animationId);
    if (!definition || !isFlaGraphicDefinition(definition)) {
      addIssue(context, [...path, 'animationId'], `Unknown FLA Graphic Definition: ${source.animationId}`);
    } else if (source.firstFrame >= definition.frames.length || !definition.frames[source.firstFrame]) {
      addIssue(context, [...path, 'firstFrame'], 'Graphic firstFrame is outside the Definition frame range.');
    }
  }
  const characters = new Map(
    project.characters.map((character) => [character.id, character]),
  );
  const expressionIds = new Map(project.characters.map(owner =>
    [owner.id, new Set(owner.expressions?.map(row => row.id))]));
  const poseIds = new Map(project.characters.map(owner =>
    [owner.id, new Set(owner.mouthPoseSet?.poses.map(row => row.id))]));
  const actionIndex = new Map(project.characters.map(owner =>
    [owner.id, new Map(owner.actions?.map(row => [row.id, row] as const))]));
  const voiceProfiles = new Map(
    project.voiceProfiles.map((profile) => [profile.id, profile]),
  );
  const subtitleStyles = new Set(
    project.subtitleStyles.map((style) => style.id),
  );

  if (validateCatalogs) project.animations.forEach((animation, animationIndex) => {
    const isFlaGraphic = 'kind' in animation && animation.kind === 'fla-graphic';
    const structure = isFlaGraphic ? animation.structure : undefined;
    const validatedNestedDefinitions = new Set<string>();
    const validateStructureNodes = (
      nodes: readonly FlaGraphicStructureNode[],
      nodePathPrefix: PropertyKey[],
    ): void => {
      nodes.forEach((node, nodeIndex) => {
        const path = [...nodePathPrefix, nodeIndex];
        const image = flaGraphicImageReference(node);
        if (image?.drawable) {
          if (assets.get(image.id)?.kind !== 'image') {
            const label = image.field === 'assetId' ? 'bitmap' : 'opaque fallback';
            addIssue(
              context,
              [...path, image.field],
              `FLA Graphic structured ${label} references unknown or non-image asset: ${image.id}`,
            );
          }
        } else if (node.type === 'group') {
          validateStructureNodes(node.children, [...path, 'children']);
        } else if (node.type === 'symbol') {
          if (node.nestedDefinitionId) {
            if (!validatedNestedDefinitions.has(node.nestedDefinitionId)) {
              validatedNestedDefinitions.add(node.nestedDefinitionId);
              validateStructureNodes(
                resolveFlaGraphicSymbolChildren(node, structure),
                ['animations', animationIndex, 'structure', 'symbolDefinitions', node.nestedDefinitionId, 'children'],
              );
            }
          } else if (node.children) {
            validateStructureNodes(node.children, [...path, 'children']);
          }
        }
      });
    };

    animation.frames.forEach((frame, frameIndex) => {
      const structureFrame = structure
        ? resolveFlaGraphicStructureFrame(structure, frame.ordinal)?.frame
        : undefined;
      if (structureFrame) {
        structureFrame.layers.forEach((layer, layerIndex) => {
          validateStructureNodes(layer.nodes, [
            'animations',
            animationIndex,
            'structure',
            'frames',
            frame.ordinal,
            'layers',
            layerIndex,
            'nodes',
          ]);
        });
        return;
      }

      if (isFlaGraphic && animation.missingStructureFile && !frame.assetId) return;
      const asset = frame.assetId ? assets.get(frame.assetId) : undefined;
      if (!asset || asset.kind !== 'image') {
        addIssue(
          context,
          ['animations', animationIndex, 'frames', frameIndex, 'assetId'],
          `Animation references unknown or non-image asset: ${frame.assetId}`,
        );
      } else if (asset.sha256 !== frame.sha256) {
        addIssue(
          context,
          ['animations', animationIndex, 'frames', frameIndex, 'sha256'],
          `Animation frame hash does not match image asset ${asset.id}.`,
        );
      }
      if (isFlaGraphic) {
        if (
          !asset ||
          asset.kind !== 'image' ||
          asset.mimeType !== 'image/svg+xml' ||
          asset.flaGraphicFrame?.definitionId !== animation.id ||
          asset.flaGraphicFrame.ordinal !== frame.ordinal
        ) {
          addIssue(
            context,
            ['animations', animationIndex, 'frames', frameIndex, 'assetId'],
            `FLA Graphic frame ${frame.assetId} is not an SVG owned by Definition ${animation.id}.`,
          );
        }
      }
    });
  });

  if (validateCatalogs) project.characters.forEach((character, characterIndex) => {
    for (const [poseIndex, pose] of (character.mouthPoseSet?.poses ?? []).entries()) {
      const path = ['characters', characterIndex, 'mouthPoseSet', 'poses', poseIndex];
      if (pose.source.kind === 'fla-graphic') {
        validateFaceGraphic(pose.source, [...path, 'source']);
        const animation = animations.get(pose.source.animationId);
        if (pose.source.internalTimeMs !== undefined && animation && isFlaGraphicDefinition(animation)) {
          const timeline = resolveFlaGraphicPreviewTimeline(animation, true);
          const frame = Math.round(pose.source.internalTimeMs * timeline.fps / 1_000);
          const sample = timeline.sampleAtFrameIndex(frame);
          if (frame >= timeline.totalFrames || sample.frameOrdinal !== pose.source.firstFrame) {
            addIssue(context, [...path, 'source', 'internalTimeMs'], 'Mouth pose sample is outside its Graphic frame.');
          }
        }
      } else if (assets.get(pose.source.assetId)?.kind !== 'image') {
        addIssue(context, [...path, 'source', 'assetId'], 'Mouth pose requires an existing image.');
      }
      if (pose.target.kind === 'mouth') {
        const { partId } = pose.target;
        if (character.mode !== 'adaptive-parts' || !character.parts.some((part) => part.partId === partId)) {
          addIssue(context, [...path, 'target', 'partId'], 'Mouth pose requires an existing character part.');
        }
      }
    }
    const talkingAnimation = character.talkingAnimationId ? animations.get(character.talkingAnimationId) : undefined;
    if (character.talkingAnimationId && !talkingAnimation) {
      addIssue(context, ['characters', characterIndex, 'talkingAnimationId'], 'Unknown talking animation.');
    }
    if (character.talkingAnimationPlayback && (!talkingAnimation ||
      !isTalkingAnimationPlaybackInRange(talkingAnimation, character.talkingAnimationPlayback))) {
      addIssue(context, ['characters', characterIndex, 'talkingAnimationPlayback'], 'Talking animation frame is outside the source timeline.');
    }
    (character.actions ?? []).forEach((action, actionIndex) => {
      if ('kind' in action) {
        if (character.mode !== 'adaptive-parts') {
          addIssue(context, ['characters', characterIndex, 'actions', actionIndex], 'Layered actions require an Adaptive Parts Character.');
        }
        return;
      }
      if (!animations.has(action.animationId)) {
        addIssue(
          context,
          ['characters', characterIndex, 'actions', actionIndex, 'animationId'],
          `Character action references unknown animation: ${action.animationId}`,
        );
      }
    });
    if (character.mode === 'adaptive-parts') {
      for (const part of character.borrowedRig?.parts ?? []) {
        const visual = resolveCharacterPartVisualSource(part);
        if (visual.kind !== 'image' || assets.get(visual.assetId)?.kind !== 'image') {
          addIssue(context, ['characters', characterIndex, 'borrowedRig'], 'Borrowed rig requires a verified project image for every Part.');
        }
      }
      if (character.riglessAppearance && assets.get(character.riglessAppearance.assetId)?.kind !== 'image') {
        addIssue(context, ['characters', characterIndex, 'riglessAppearance', 'assetId'], 'Alternate whole appearance must reference a project image.');
      }
      character.parts.forEach((part, partIndex) => {
        const visualSource = resolveCharacterPartVisualSource(part);
        if (visualSource.kind === 'fla-graphic') {
          const definition = animations.get(visualSource.animationId);
          if (!definition || !isFlaGraphicDefinition(definition)) {
            addIssue(
              context,
              [
                'characters',
                characterIndex,
                'parts',
                partIndex,
                'visualSource',
                'animationId',
              ],
              `Part references unknown or non-FLA Graphic definition: ${visualSource.animationId}`,
            );
            return;
          }
          if (!definition.structure && !definition.missingStructureFile && !visualSource.nodePath) {
            addIssue(
              context,
              [
                'characters',
                characterIndex,
                'parts',
                partIndex,
                'visualSource',
                'animationId',
              ],
              `Part requires a structured FLA Graphic definition: ${visualSource.animationId}`,
            );
          }
          return;
        }
        const partAsset = assets.get(visualSource.assetId);
        if (!partAsset || partAsset.kind !== 'image') {
          addIssue(
            context,
            [
              'characters',
              characterIndex,
              'parts',
              partIndex,
              part.visualSource ? 'visualSource' : 'assetId',
            ],
            `Part references unknown or non-image asset: ${visualSource.assetId}`,
          );
          return;
        }
        const expectedWidth = Math.round(
          visualSource.imageMapping.crop.width *
            visualSource.imageMapping.exportScale,
        );
        const expectedHeight = Math.round(
          visualSource.imageMapping.crop.height *
            visualSource.imageMapping.exportScale,
        );
        if (
          partAsset.width !== expectedWidth ||
          partAsset.height !== expectedHeight
        ) {
          addIssue(
            context,
            [
              'characters',
              characterIndex,
              'parts',
              partIndex,
              part.visualSource ? 'visualSource' : 'imageMapping',
            ],
            `Part crop mapping resolves to ${expectedWidth}×${expectedHeight}, but asset ${partAsset.id} is ${partAsset.width}×${partAsset.height}.`,
          );
        }
      });

      const adaptiveExpressions = character.expressions ?? [];
      if (adaptiveExpressions.length > 0) {
        validateUniqueIds(
          adaptiveExpressions,
          ['characters', characterIndex, 'expressions'],
          context,
        );
        validateUniqueNames(
          adaptiveExpressions,
          ['characters', characterIndex, 'expressions'],
          context,
        );
        adaptiveExpressions.forEach((expression, expressionIndex) => {
          if (expression.visualSource) {
            validateFaceGraphic(
              expression.visualSource,
              ['characters', characterIndex, 'expressions', expressionIndex, 'visualSource'],
            );
            return;
          }
          const expressionAsset = expression.assetId ? assets.get(expression.assetId) : undefined;
          if (!expressionAsset || expressionAsset.kind !== 'image') {
            addIssue(
              context,
              [
                'characters',
                characterIndex,
                'expressions',
                expressionIndex,
                'assetId',
              ],
              `Expression references unknown or non-image asset: ${expression.assetId}`,
            );
          }
        });
      }
      if (character.mouthOpenAssetId) {
        const mouthAsset = assets.get(character.mouthOpenAssetId);
        if (!mouthAsset || mouthAsset.kind !== 'image') {
          addIssue(
            context,
            ['characters', characterIndex, 'mouthOpenAssetId'],
            `Character references unknown or non-image mouth asset: ${character.mouthOpenAssetId}`,
          );
        }
      }
      if (character.mouthOpenVisualSource) {
        validateFaceGraphic(
          character.mouthOpenVisualSource,
          ['characters', characterIndex, 'mouthOpenVisualSource'],
        );
      }
    } else {
      validateUniqueIds(
        character.expressions,
        ['characters', characterIndex, 'expressions'],
        context,
      );
      validateUniqueNames(
        character.expressions,
        ['characters', characterIndex, 'expressions'],
        context,
      );
      const baseAsset = character.baseAssetId ? assets.get(character.baseAssetId) : undefined;
      const defaultGraphic = character.expressions.find((expression) => expression.id === character.defaultExpressionId)?.visualSource;
      if (!defaultGraphic && (!baseAsset || baseAsset.kind !== 'image')) {
        addIssue(
          context,
          ['characters', characterIndex, 'baseAssetId'],
          `Character references unknown or non-image base asset: ${character.baseAssetId}`,
        );
      }
      character.expressions.forEach((expression, expressionIndex) => {
        if (expression.visualSource) {
          validateFaceGraphic(expression.visualSource, ['characters', characterIndex, 'expressions', expressionIndex, 'visualSource']);
          return;
        }
        const expressionAsset = expression.assetId ? assets.get(expression.assetId) : undefined;
        if (!expressionAsset || expressionAsset.kind !== 'image') {
          addIssue(
            context,
            [
              'characters',
              characterIndex,
              'expressions',
              expressionIndex,
              'assetId',
            ],
            `Expression references unknown or non-image asset: ${expression.assetId}`,
          );
        }
      });
      const defaultExpression = character.expressions.find(
        (expression) => expression.id === character.defaultExpressionId,
      );
      if (!defaultExpression) {
        addIssue(
          context,
          ['characters', characterIndex, 'defaultExpressionId'],
          `Character references an unknown default expression: ${character.defaultExpressionId}`,
        );
      } else if (defaultExpression.assetId !== character.baseAssetId) {
        addIssue(
          context,
          ['characters', characterIndex, 'baseAssetId'],
          'Character baseAssetId must match the default expression asset.',
        );
      }
      if (character.mouthOpenAssetId) {
        const mouthAsset = assets.get(character.mouthOpenAssetId);
        if (!mouthAsset || mouthAsset.kind !== 'image') {
          addIssue(
            context,
            ['characters', characterIndex, 'mouthOpenAssetId'],
            `Character references unknown or non-image mouth asset: ${character.mouthOpenAssetId}`,
          );
        }
      }
      if (character.mouthOpenVisualSource) {
        validateFaceGraphic(character.mouthOpenVisualSource, ['characters', characterIndex, 'mouthOpenVisualSource']);
      }
      if (character.mode === 'composite') {
        const bodyAsset = assets.get(character.bodyAssetId);
        if (!bodyAsset || bodyAsset.kind !== 'image') {
          addIssue(
            context,
            ['characters', characterIndex, 'bodyAssetId'],
            `Composite character references unknown or non-image body asset: ${character.bodyAssetId}`,
          );
        }
        if (character.head) {
          const headAsset = assets.get(character.head.assetId);
          if (!headAsset || headAsset.kind !== 'image') {
            addIssue(
              context,
              ['characters', characterIndex, 'head', 'assetId'],
              `Composite character references unknown or non-image Head asset: ${character.head.assetId}`,
            );
          }
        }
      }
    }
    const defaultVoice = voiceProfiles.get(character.defaultVoiceProfileId);
    if (!defaultVoice || defaultVoice.characterId !== character.id) {
      addIssue(
        context,
        ['characters', characterIndex, 'defaultVoiceProfileId'],
        `Character references an unknown or foreign voice profile: ${character.defaultVoiceProfileId}`,
      );
    }
  });

  if (validateCatalogs) project.voiceProfiles.forEach((profile, profileIndex) => {
    if (!characters.has(profile.characterId)) {
      addIssue(
        context,
        ['voiceProfiles', profileIndex, 'characterId'],
        `Voice profile references unknown character: ${profile.characterId}`,
      );
    }
  });

  const sequences = project.editorialSequences ?? [];
  if (project.activeEditorialSequenceId && !sequences.some(row => row.id === project.activeEditorialSequenceId))
    addIssue(context, ['activeEditorialSequenceId'], 'Unknown active Editorial Sequence.');
  if (sequences.length) {
    validateUniqueIds(sequences, ['editorialSequences'], context);
    validateUniqueNames(sequences, ['editorialSequences'], context);
    const sourceShots = new Map(project.shots.map(shot => [shot.id, shot]));
    const takes = new Map(project.shotTakes?.map(set => [set.shotId, new Set(set.takes.map(row => row.id))]));
    sequences.forEach((sequence, index) => {
      const path = ['editorialSequences', index] as const;
      validateUniqueIds(sequence.occurrences, [...path, 'occurrences'], context);
      validateUniqueIds(sequence.markers ?? [], [...path, 'markers'], context);
      const placements = placeEditorialOccurrences(sequence.occurrences);
      const spanByOccurrence = new Map(placements.map(row => [row.occurrence.id, { start: row.startMs, end: row.endMs }]));
      const length = placements.at(-1)?.endMs ?? 0;
      sequence.occurrences.forEach((row, occurrence) => {
        const shot = sourceShots.get(row.shotId);
        if (shot && (row.sourceOutMs > shot.durationMs ||
          row.takeId && !takes.get(row.shotId)?.has(row.takeId)))
          addIssue(context, [...path, 'occurrences', occurrence], '引用超出源镜头或演法不存在。');
        if (!shot && validateCatalogs) addIssue(context, [...path, 'occurrences', occurrence], '引用的源镜头不存在。');
      });
      validateUniqueIds(sequence.subtitleCues ?? [], [...path, 'subtitleCues'], context);
      sequence.subtitleCues?.forEach((cue, i) => {
        if (cue.endMs > length || cue.styleId && !subtitleStyles.has(cue.styleId))
          addIssue(context, [...path, 'subtitleCues', i], '字幕超出序列范围或引用的样式不存在。');
      });
      validateUniqueIds(sequence.presentations ?? [], [...path, 'presentations'], context);
      validateUniqueNames(sequence.presentations ?? [], [...path, 'presentations'], context);
      sequence.presentations?.forEach((profile, i) => {
        if (validateCatalogs && (profile.introShotId && !sourceShots.has(profile.introShotId) ||
          profile.outroShotId && !sourceShots.has(profile.outroShotId)))
          addIssue(context, [...path, 'presentations', i], '包装引用的片头或片尾镜头不存在。');
        if (profile.watermark && assets.get(profile.watermark.assetId)?.kind !== 'image')
          addIssue(context, [...path, 'presentations', i, 'watermark'], '水印必须引用一份有效的图片。');
      });
      validateUniqueIds(sequence.audioMix?.clips ?? [], [...path, 'audioMix', 'clips'], context);
      sequence.audioMix?.clips?.forEach((clip, i) => {
        const asset = assets.get(clip.assetId);
        if (asset?.kind !== 'audio' || asset.durationMs !== undefined && clip.offsetMs + clip.endMs - clip.startMs > asset.durationMs)
          addIssue(context, [...path, 'audioMix', 'clips', i], '跨镜头音轨的素材不存在或没有足够声音。');
        if (clip.endMs > length) addIssue(context, [...path, 'audioMix', 'clips', i, 'endMs'], '跨镜头音轨超出作品时钟。');
      });
      if (sequence.range && sequence.range.endMs > length) addIssue(context, [...path, 'range'], '作品选区超出序列。');
      sequence.markers?.forEach((marker, i) => {
        const span = marker.occurrenceId ? spanByOccurrence.get(marker.occurrenceId) : undefined;
        if (marker.timeMs > length || marker.occurrenceId && (!span || marker.timeMs < span.start || marker.timeMs >= span.end))
          addIssue(context, [...path, 'markers', i], '作品标记不在指定出现范围。');
      });
    });
  }

  if (validateCatalogs && project.shotTemplates) {
    validateUniqueIds(project.shotTemplates, ['shotTemplates'], context);
    validateUniqueNames(project.shotTemplates, ['shotTemplates'], context);
  }

  const validateShotContent = (
    shot: ShotLike,
    pathPrefix: PropertyKey[],
  ): void => {
    validateUniqueIds(shot.layers, [...pathPrefix, 'layers'], context);
    validateUniqueIds(
      shot.dialogues,
      [...pathPrefix, 'dialogues'],
      context,
    );
    validateUniqueIds(
      shot.audioClips,
      [...pathPrefix, 'audioClips'],
      context,
    );
    validateUniqueIds(
      shot.timelineEvents,
      [...pathPrefix, 'timelineEvents'],
      context,
    );
    if (!subtitleStyles.has(shot.defaultSubtitleStyleId)) {
      addIssue(
        context,
        [...pathPrefix, 'defaultSubtitleStyleId'],
        `Shot references unknown subtitle style: ${shot.defaultSubtitleStyleId}`,
      );
    }

    const layers = new Map(shot.layers.map((layer) => [layer.id, layer]));
    if (shot.backgroundLayerId !== null) {
      const background = layers.get(shot.backgroundLayerId);
      if (!background) {
        addIssue(
          context,
          [...pathPrefix, 'backgroundLayerId'],
          `Shot references unknown background layer: ${shot.backgroundLayerId}`,
        );
      } else {
        const backgroundAsset =
          background.source.kind === 'asset'
            ? assets.get(background.source.assetId)
            : undefined;
        const backgroundAnimation =
          background.source.kind === 'animation'
            ? animations.get(background.source.animationId)
            : undefined;
        const validAssetBackground =
          background.source.kind === 'asset' &&
          (!backgroundAsset || backgroundAsset.kind === 'image');
        const validGraphicBackground =
          background.source.kind === 'animation' &&
          (!backgroundAnimation || isFlaGraphicDefinition(backgroundAnimation));
        if (!validAssetBackground && !validGraphicBackground) {
          addIssue(
            context,
            [...pathPrefix, 'backgroundLayerId'],
            'Shot background layer must reference an image asset or FLA Graphic definition.',
          );
        }
      }
    }
    const audioClips = new Map(
      shot.audioClips.map((clip) => [clip.id, clip]),
    );
    shot.layers.forEach((layer, layerIndex) => {
      const appearance = layer.particleEmitter?.appearance;
      const emitterPath = [...pathPrefix, 'layers', layerIndex, 'particleEmitter', 'appearance'];
      if (appearance?.kind === 'sequence' && appearance.assetIds.some(id => assets.get(id)?.kind !== 'image'))
        addIssue(context, emitterPath, 'Particle sequence references an unknown or non-image asset.');
      if (appearance?.kind === 'graphic' && !animations.has(appearance.animationId))
        addIssue(context, emitterPath, 'Particle Graphic source does not exist.');

      if (layer.source.kind === 'asset') {
        const asset = assets.get(layer.source.assetId);
        if (!asset || asset.kind !== 'image') {
          addIssue(
            context,
            [...pathPrefix, 'layers', layerIndex, 'source', 'assetId'],
            `Layer references unknown or non-image asset: ${layer.source.assetId}`,
          );
        }
        return;
      }
      if (layer.source.kind === 'video') {
        const asset = assets.get(layer.source.assetId);
        if (!asset || asset.kind !== 'video') {
          addIssue(
            context,
            [...pathPrefix, 'layers', layerIndex, 'source', 'assetId'],
            `Layer references unknown or non-video asset: ${layer.source.assetId}`,
          );
        }
        if (layer.source.audioAssetId) {
          const audioAsset = assets.get(layer.source.audioAssetId);
          if (!audioAsset || audioAsset.kind !== 'audio') {
            addIssue(
              context,
              [...pathPrefix, 'layers', layerIndex, 'source', 'audioAssetId'],
              `Video layer references unknown or non-audio asset: ${layer.source.audioAssetId}`,
            );
          }
        }
        return;
      }
      if (layer.source.kind === 'animation') {
        const animation = animations.get(layer.source.animationId);
        if (!animation) {
          addIssue(
            context,
            [...pathPrefix, 'layers', layerIndex, 'source', 'animationId'],
            `Layer references unknown animation: ${layer.source.animationId}`,
          );
        } else if (
          layer.animationFirstFrame !== undefined &&
          layer.animationFirstFrame >= animation.frames.length
        ) {
          addIssue(
            context,
            [...pathPrefix, 'layers', layerIndex, 'animationFirstFrame'],
            'Animation first frame is outside the referenced Definition.',
          );
        }
        if (
          layer.startTimeMs === undefined ||
          layer.startTimeMs > shot.durationMs
        ) {
          addIssue(
            context,
            [...pathPrefix, 'layers', layerIndex, 'startTimeMs'],
            'Animation start time must be within the shot duration.',
          );
        }
        return;
      }
      if (layer.source.kind === 'control' || layer.source.kind === 'particle') return;
      if (layer.source.kind === 'composition') {
        const definition = compositions.get(layer.source.compositionId);
        if (!definition) addIssue(context,
          [...pathPrefix, 'layers', layerIndex, 'source', 'compositionId'], 'Unknown composition definition.');
        if (definition && layer.compositionTiming && (layer.compositionTiming.endFrameExclusive >
          Math.ceil(definition.content.durationMs * project.fps / 1000) || layer.compositionTiming.startMs >= shot.durationMs)) {
          addIssue(context, [...pathPrefix, 'layers', layerIndex, 'compositionTiming'], 'The composition source range or placement is outside its stage duration.');
        }
        const crop = layer.compositionCrop;
        if (definition && crop && (crop.x + crop.width > definition.width || crop.y + crop.height > definition.height)) {
          addIssue(context, [...pathPrefix, 'layers', layerIndex, 'compositionCrop'], 'The instance crop must stay within its composition canvas.');
        }
        for (const [id, value] of Object.entries(layer.compositionOverrides ?? {})) {
          const parameter = definition?.parameters?.find(item => item.id === id);
          if (!parameter || compositionParameterKind(parameter.target) !== value.kind || (value.kind === 'actor' && !characters.has(value.characterId))) {
            addIssue(context, [...pathPrefix, 'layers', layerIndex, 'compositionOverrides', id], 'Unknown or incompatible composition parameter.');
          }
        }
        return;
      }
      const characterSource = layer.source;
      const character = characters.get(characterSource.characterId);
      if (!character) {
        addIssue(
          context,
          [...pathPrefix, 'layers', layerIndex, 'source', 'characterId'],
          `Layer references unknown character: ${characterSource.characterId}`,
        );
      } else if (character.mode === 'adaptive-parts') {
        if (characterSource.expressionId !== undefined) {
          const expressions = character.expressions ?? [];
          if (expressions.length === 0) {
            addIssue(
              context,
              [...pathPrefix, 'layers', layerIndex, 'source', 'expressionId'],
              `Adaptive Parts Layer ${layer.id} must not reference an Expression.`,
            );
          } else if (
            !expressionIds.get(character.id)?.has(characterSource.expressionId)
          ) {
            addIssue(
              context,
              [...pathPrefix, 'layers', layerIndex, 'source', 'expressionId'],
              `Layer references unknown character expression: ${characterSource.expressionId}`,
            );
          }
        }
      } else if (
        !characterSource.expressionId ||
        !expressionIds.get(character.id)?.has(characterSource.expressionId)
      ) {
        addIssue(
          context,
          [...pathPrefix, 'layers', layerIndex, 'source', 'expressionId'],
          `Layer references unknown character expression: ${characterSource.expressionId ?? '(missing)'}`,
        );
      }
    });

    // An authored frozen basis owns its Part set even after its shared definition changes.
    const partIdsByLayer = new Map<string, ReadonlySet<string>>();
    const adaptivePartIds = (layer: Shot['layers'][number]): ReadonlySet<string> | undefined => {
      const existing = partIdsByLayer.get(layer.id);
      if (existing) return existing;
      const character = layer.source.kind === 'character' ? characters.get(layer.source.characterId) : undefined;
      if (character?.mode !== 'adaptive-parts') return undefined;
      const basis = layer.shotMotion?.adaptiveBasis;
      const ids = new Set(basis
        ? basis.parts.map(({ target }) => target.partId)
        : resolveEffectiveRig(character, layer).parts.map(({ partId }) => partId));
      partIdsByLayer.set(layer.id, ids);
      return ids;
    };

    const validatePartVisualSource = (
      source: CharacterPartVisualSource, sourcePath: PropertyKey[], owner: string,
    ): void => {
      if (source.kind === 'image') {
        const asset = assets.get(source.assetId);
        if (asset?.kind !== 'image') {
          addIssue(context, [...sourcePath, 'assetId'], `${owner} requires an existing image asset.`);
        } else {
          const { crop, exportScale } = source.imageMapping;
          if (asset.width !== Math.round(crop.width * exportScale) ||
              asset.height !== Math.round(crop.height * exportScale)) {
            addIssue(context, [...sourcePath, 'imageMapping'], `${owner} image mapping must match its asset dimensions.`);
          }
        }
        return;
      }
      const definition = animations.get(source.animationId);
      if (!definition || !isFlaGraphicDefinition(definition) || (!definition.structure && !definition.missingStructureFile)) {
        addIssue(context, [...sourcePath, 'animationId'], `${owner} requires a structured FLA Graphic Definition.`);
      }
    };

    shot.layers.forEach((layer, layerIndex) => {
      if (layer.missingOverrideFiles && (layer.source.kind !== 'animation' ||
          layer.missingOverrideFiles.some(dep => layer[dep.type] !== undefined)))
        addIssue(context, [...pathPrefix, 'layers', layerIndex, 'missingOverrideFiles'], '请先补回缺失的元件覆写。');
      if (layer.source.kind !== 'character') return;
      if (layer.characterBoneBasePose) {
        const character = characters.get(layer.source.characterId);
        const path = [...pathPrefix, 'layers', layerIndex, 'characterBoneBasePose'];
        if (character?.mode !== 'adaptive-parts') {
          addIssue(context, path, 'Bone base poses require an Adaptive Parts Character.');
        } else {
          const boneIds = new Set(resolveEffectiveRig(character, layer).bones?.map(({ id }) => id));
          for (const boneId of Object.keys(layer.characterBoneBasePose)) {
            if (!boneIds.has(boneId)) {
              addIssue(context, [...path, boneId], `Bone base pose refers to an unknown Bone: ${boneId}`);
            }
          }
        }
      }
      for (const source of parkedRigVisualSources(layer)) {
        validatePartVisualSource(source, [...pathPrefix, 'layers', layerIndex, 'parkedRigPerformance'], 'Parked Part visual');
      }
      const appearance = layer.characterAppearance;
      if (appearance) {
        const path = [...pathPrefix, 'layers', layerIndex, 'characterAppearance'];
        const character = characters.get(layer.source.characterId);
        if ((appearance.rigless !== undefined || appearance.rig !== undefined) && character?.mode !== 'adaptive-parts') addIssue(context, [...path, 'rigless'], 'Rigless appearance requires an Adaptive Parts Character.');
        if (appearance.whole && character?.mode !== 'single-image') addIssue(context, [...path, 'whole'], 'Whole appearance requires a Single Image Character.');
        for (const assetId of layerAppearanceAssetIds(appearance)) {
          if (assets.get(assetId)?.kind !== 'image') addIssue(context, path, `Appearance references unknown or non-image asset: ${assetId}`);
        }
        for (const [partId, source] of Object.entries(appearance.partImages ?? {})) {
          if (!adaptivePartIds(layer)?.has(partId)) addIssue(context, [...path, 'partImages', partId], 'Appearance requires a known Part.');
          validatePartVisualSource(source, [...path, 'partImages', partId], 'Appearance Part');
        }
      }
      if (!layer.characterPartOverrides) return;
      const path = [...pathPrefix, 'layers', layerIndex, 'characterPartOverrides'];
      const partIds = adaptivePartIds(layer);
      if (!partIds) {
        addIssue(context, path, 'Part instance overrides require an Adaptive Parts Character.');
        return;
      }
      for (const [partId, { visual }] of Object.entries(layer.characterPartOverrides)) {
        if (!partIds.has(partId)) {
          addIssue(context, [...path, partId], `Part instance override refers to an unknown Part: ${partId}`);
        }
        if (visual) validatePartVisualSource(visual.source, [...path, partId, 'visual', 'source'], 'Part instance override');
      }
    });

    // Frozen Clip v1 visual sources stay valid for the life of the shot/template;
    // they are real references even after the Character definition changes.
    shot.layers.forEach((layer, layerIndex) => {
      layer.shotMotion?.adaptiveBasis?.parts.forEach((basis, basisIndex) => {
        const path = [
          ...pathPrefix,
          'layers',
          layerIndex,
          'shotMotion',
          'adaptiveBasis',
          'parts',
          basisIndex,
          'visualSource',
        ];
        if (basis.visualSource.kind === 'image') {
          const asset = assets.get(basis.visualSource.assetId);
          if (!asset || asset.kind !== 'image') {
            addIssue(
              context,
              [...path, 'assetId'],
              `Frozen animation visual references unknown or non-image asset: ${basis.visualSource.assetId}`,
            );
          }
          return;
        }
        const definition = animations.get(basis.visualSource.animationId);
        if (
          !definition ||
          !isFlaGraphicDefinition(definition) ||
          (!definition.structure && !definition.missingStructureFile)
        ) {
          addIssue(
            context,
            [...path, 'animationId'],
            `Frozen animation visual references unknown or non-FLA Graphic definition: ${basis.visualSource.animationId}`,
          );
        }
      });
    });

    shot.audioClips.forEach((clip, clipIndex) => {
      const asset = assets.get(clip.assetId);
      if (!asset || asset.kind !== 'audio') {
        addIssue(
          context,
          [...pathPrefix, 'audioClips', clipIndex, 'assetId'],
          `Audio clip references unknown or non-audio asset: ${clip.assetId}`,
        );
      } else {
        const requestedDurationMs = clip.endMs - clip.startMs;
        const requiredSourceEndMs = clip.offsetMs + requestedDurationMs;
        if (asset.durationMs === undefined) {
          addIssue(
            context,
            [...pathPrefix, 'audioClips', clipIndex, 'assetId'],
            `Audio clip cannot use asset ${asset.id} until its duration metadata is available.`,
          );
        } else if (requiredSourceEndMs > asset.durationMs) {
          addIssue(
            context,
            [...pathPrefix, 'audioClips', clipIndex, 'offsetMs'],
            `Audio clip request exceeds the source audio range: offsetMs=${clip.offsetMs} plus requested clip duration ${requestedDurationMs}ms requires source audio through ${requiredSourceEndMs}ms, but source durationMs=${asset.durationMs}.`,
          );
        }
      }
      if (clip.endMs > shot.durationMs) {
        addIssue(
          context,
          [...pathPrefix, 'audioClips', clipIndex, 'endMs'],
          'Audio clip must end within the shot duration.',
        );
      }
    });

    const dialogues = new Map(shot.dialogues.map(row => [row.id, row]));
    const clipOwners = new Map<string, string | null>();
    if (shot.dialogues.some(row => row.voiceSplice)) {
      for (const row of shot.dialogues) {
        for (const id of [row.audioClipId, ...(row.voiceSplice?.clips.map(part => part.id) ?? [])]) {
          if (!id) continue;
          const owner = clipOwners.get(id);
          clipOwners.set(id, owner === undefined || owner === row.id ? row.id : null);
        }
      }
    }
    shot.dialogues.forEach((dialogue, dialogueIndex) => {
      // Narration has no Character and no VoiceProfile by contract; it must not
      // be forced through the Character reference checks. Character dialogues
      // (including every legacy dialogue without an explicit speakerType) keep
      // the original strict reference requirements.
      if (isNarratorDialogue(dialogue)) {
        if (dialogue.characterId !== undefined || dialogue.voiceProfileId !== undefined) {
          addIssue(
            context,
            [...pathPrefix, 'dialogues', dialogueIndex, 'speakerType'],
            'Narration dialogue must not reference a character or voice profile.',
          );
        }
      } else {
        const character = characters.get(dialogue.characterId ?? '');
        if (!character) {
          addIssue(
            context,
            [...pathPrefix, 'dialogues', dialogueIndex, 'characterId'],
            `Dialogue references unknown character: ${dialogue.characterId}`,
          );
        }
        const voiceProfile = voiceProfiles.get(dialogue.voiceProfileId ?? '');
        if (
          !voiceProfile ||
          voiceProfile.characterId !== dialogue.characterId
        ) {
          addIssue(
            context,
            [...pathPrefix, 'dialogues', dialogueIndex, 'voiceProfileId'],
            `Dialogue references an unknown or foreign voice profile: ${dialogue.voiceProfileId}`,
          );
        }
      }
      if (
        dialogue.audioClipId !== undefined &&
        !audioClips.has(dialogue.audioClipId)
      ) {
        addIssue(
          context,
          [...pathPrefix, 'dialogues', dialogueIndex, 'audioClipId'],
          `Dialogue references unknown audio clip: ${dialogue.audioClipId}`,
        );
      }
      if (typeof dialogue.speakerLayerId === 'string') {
        const speakerLayer = layers.get(dialogue.speakerLayerId);
        if (!speakerLayer || speakerLayer.id === shot.backgroundLayerId ||
          speakerLayer.source.kind !== 'character' ||
          speakerLayer.source.characterId !== dialogue.characterId) {
          addIssue(
            context,
            [...pathPrefix, 'dialogues', dialogueIndex, 'speakerLayerId'],
            'Dialogue speaker must reference an occurrence of its Character in the same shot.',
          );
        }
      }
      if (dialogue.preparedAudio) {
        const source = assets.get(dialogue.preparedAudio.assetId);
        if (source?.kind !== 'audio' || source.durationMs === undefined ||
          dialogue.preparedAudio.sourceEndMs > source.durationMs) {
          addIssue(context, [...pathPrefix, 'dialogues', dialogueIndex, 'preparedAudio'],
            'Prepared dialogue voice requires a valid available source range.');
        }
      }
      if (dialogue.voiceSplice) {
        const receipt = dialogue.voiceSplice;
        const original = assets.get(receipt.original.assetId);
        const material = receipt.clips.map(clip => audioClips.get(clip.id));
        if (original?.kind !== 'audio' || material.some((clip, index) => !clip || clip.role !== 'dialogue' ||
          clip.assetId !== receipt.clips[index]!.assetId || clip.startMs !== receipt.clips[index]!.startMs ||
          clip.endMs !== receipt.clips[index]!.endMs || clip.offsetMs !== receipt.clips[index]!.offsetMs ||
          clipOwners.get(clip.id) !== dialogue.id)) {
          addIssue(context, [...pathPrefix, 'dialogues', dialogueIndex, 'voiceSplice'],
            'Native splice clips must remain exact and exclusively owned; restore source before structural audio edits.');
        }
      }
      const boundClip = dialogue.audioClipId === undefined
        ? undefined : audioClips.get(dialogue.audioClipId);
      if (boundClip && boundClip.role !== 'dialogue') {
        addIssue(
          context,
          [...pathPrefix, 'dialogues', dialogueIndex, 'audioClipId'],
          'Dialogue must reference a dialogue-role audio clip.',
        );
      }
      if (!subtitleStyles.has(dialogue.subtitleStyleId)) {
        addIssue(
          context,
          [...pathPrefix, 'dialogues', dialogueIndex, 'subtitleStyleId'],
          `Dialogue references unknown subtitle style: ${dialogue.subtitleStyleId}`,
        );
      }
      if (dialogue.subtitleWindow && dialogue.subtitleWindow.endMs > shot.durationMs) {
        addIssue(context, [...pathPrefix, 'dialogues', dialogueIndex, 'subtitleWindow', 'endMs'],
          'Dialogue subtitle window must end within the shot duration.');
      }
      if (dialogue.endMs > shot.durationMs) {
        addIssue(
          context,
          [...pathPrefix, 'dialogues', dialogueIndex, 'endMs'],
          'Dialogue must end within the shot duration.',
        );
      }
    });

    const voiceParts = new Map<string, ReturnType<typeof resolveDialogueVoiceParts>>();
    const actionRanges = new Map<string, { start: number; end: number; mixable: boolean; index: number }[]>();
    const graphicFrameKeys = new Set<string>();
    const partAttachmentKeys = new Set<string>();
    const graphicPlaybackRanges = new Map<string, { startMs: number; endMs: number; index: number }[]>();
    shot.timelineEvents.forEach((event, eventIndex) => {
      const layer = layers.get(event.layerId);
      if (!layer) {
        addIssue(
          context,
          [...pathPrefix, 'timelineEvents', eventIndex, 'layerId'],
          `Timeline event references unknown layer: ${event.layerId}`,
        );
      }
      if (event.endMs > shot.durationMs) {
        addIssue(
          context,
          [...pathPrefix, 'timelineEvents', eventIndex, 'endMs'],
          'Timeline event must end within the shot duration.',
        );
      }
      if (event.type === 'character-part-order') {
        const path = [...pathPrefix, 'timelineEvents', eventIndex];
        if (layer && !adaptivePartIds(layer)?.has(event.partId)) {
          addIssue(context, [...path, 'partId'], 'Part draw-order key must target a Part of its Adaptive Parts layer.');
        }
        if (!isValidFrameTime(event.startMs) || event.startMs >= shot.durationMs) {
          addIssue(context, [...path, 'startMs'], 'Part draw-order key must be on a Timeline frame before the shot end.');
        }
      }
      if (event.type === 'character-part-attachment') {
        const path = [...pathPrefix, 'timelineEvents', eventIndex];
        if (layer && !adaptivePartIds(layer)?.has(event.partId)) {
          addIssue(context, [...path, 'partId'], 'Part attachment key must target a Part of its Adaptive Parts layer.');
        }
        if (!isValidFrameTime(event.startMs) || event.startMs >= shot.durationMs) {
          addIssue(context, [...path, 'startMs'], 'Part attachment key must be on a Timeline frame before the shot end.');
        }
        const key = `${event.layerId}:${event.partId}:${event.startMs}`;
        if (partAttachmentKeys.has(key)) {
          addIssue(context, [...path, 'startMs'], 'Only one Part attachment key per layer, Part and time.');
        }
        partAttachmentKeys.add(key);
        if (event.attachment.kind === 'source') {
          validatePartVisualSource(event.attachment.visual.source, [...path, 'attachment', 'visual', 'source'], 'Part attachment key');
        }
      }
      if (event.type === 'graphic-frame' || event.type === 'graphic-playback') {
        const path = [...pathPrefix, 'timelineEvents', eventIndex];
        const definition = animations.get(event.animationId);
        if (layer?.source.kind !== 'animation' || layer.source.animationId !== event.animationId ||
            !definition || (event.type === 'graphic-frame'
              ? !supportsAnimationFrameSwitch(definition) : !isFlaGraphicDefinition(definition))) {
          addIssue(context, [...path, 'animationId'], 'Frame or Graphic playback event must reference its supported layer definition.');
        } else {
          const count = resolveFlaGraphicPreviewTimeline(definition, true).totalFrames;
          if (event.type === 'graphic-frame') {
            const offset = event.sourceFrameIndex - definition.source.startFrameIndex;
            if (offset < 0 || offset >= count) {
              addIssue(context, [...path, 'sourceFrameIndex'], 'Graphic frame switch is outside its source timeline.');
            }
          } else if (event.range.lastFrame >= count) {
            addIssue(context, [...path, 'range', 'lastFrame'], 'Graphic playback range is outside its source timeline.');
          }
        }
        if (event.type === 'graphic-frame') {
          const key = `${event.layerId}:${event.startMs}`;
          if (graphicFrameKeys.has(key)) addIssue(context, [...path, 'startMs'], 'Only one Graphic frame switch per layer and time.');
          graphicFrameKeys.add(key);
        } else {
          const ranges = graphicPlaybackRanges.get(event.layerId) ?? [];
          ranges.push({ startMs: event.startMs, endMs: event.endMs, index: eventIndex });
          graphicPlaybackRanges.set(event.layerId, ranges);
        }
      }
      if (event.type === 'expression' && layer) {
        if (layer.source.kind !== 'character') {
          addIssue(
            context,
            [...pathPrefix, 'timelineEvents', eventIndex, 'expressionId'],
            'Expression events require a character layer.',
          );
        } else {
          const character = characters.get(layer.source.characterId);
          // Adaptive Parts can suspend face playback while unbound. The
          // persisted event still needs a valid expression on its owner.
          if (!character || !expressionIds.get(character.id)?.has(event.expressionId)) {
            addIssue(
              context,
              [...pathPrefix, 'timelineEvents', eventIndex, 'expressionId'],
              `Expression event references unknown expression: ${event.expressionId}`,
            );
          }
        }
      }
      if (event.type === 'mouth-cue' && layer) {
        if (layer.source.kind !== 'character') {
          addIssue(
            context,
            [...pathPrefix, 'timelineEvents', eventIndex, 'layerId'],
            'Mouth cue events require a character layer.',
          );
        }
        // Character existence is checked on the layer source above.
        // Authoring still requires a binding and configured mouth visual.
      }
      if (event.type === 'mouth-pose') {
        const path = [...pathPrefix, 'timelineEvents', eventIndex];
        const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
        if (!characterId || !poseIds.get(characterId)?.has(event.poseId)) {
          addIssue(context, [...path, 'poseId'], 'Mouth pose is not defined on the instance character.');
        }
        if (event.dialogueId) {
          const dialogue = dialogues.get(event.dialogueId);
          if (dialogue && event.origin === 'generated' && !voiceParts.has(dialogue.id)) {
            voiceParts.set(dialogue.id, resolveDialogueVoiceParts(shot, dialogue, id => assets.get(id), audioClips));
          }
          const voice = voiceParts.get(event.dialogueId) ?? [];
          const fits = (window: { startMs: number; endMs: number } | undefined) =>
            window !== undefined && window.startMs <= event.startMs && event.endMs <= window.endMs;
          // Older projects could persist generated rest segments anywhere in
          // the Dialogue window. Keep that shape readable; the evaluator only
          // uses generated poses in the effective voice window.
          if (!dialogue || !characterId || dialogue.characterId !== characterId ||
              (event.origin === 'generated' ? !voice.length || !(voice.some(fits) || fits(dialogue) ||
                dialogue.voiceSplice?.beforeGeneratedMouthPoses?.includes(event.id)) : !fits(dialogue))) {
            addIssue(context, [...path, 'dialogueId'], 'Mouth pose must belong to the same character and fit its voice or dialogue window.');
          }
        }
      }
      if (event.type === 'character-action') {
        const path = [...pathPrefix, 'timelineEvents', eventIndex];
        const owner = layer?.source.kind === 'character'
          ? characters.get(layer.source.characterId)
          : undefined;
        const action = owner && actionIndex.get(owner.id)?.get(event.actionId);
        if (layer?.source.kind !== 'character') {
          addIssue(context, [...path, 'layerId'], 'Character actions require a character layer.');
        } else if (!action) {
          addIssue(context, [...path, 'actionId'], 'Character action is not defined on the instance character.');
        } else if (!('kind' in action)) {
          // #1492: baked full-image actions keep their existing playback and
          // do not support local source-time windows, rate changes, or NLA blending.
          if (
            event.sourceStartMs !== undefined ||
            event.sourceEndMs !== undefined ||
            event.playbackRate !== undefined ||
            event.loop !== undefined || event.reverse !== undefined || event.sourceEndBehavior !== undefined
          ) {
            addIssue(
              context,
              [...path, 'sourceStartMs'],
              'Baked character actions do not support local source-time edits.',
            );
          }
          if (
            event.weight !== undefined ||
            event.blendMode !== undefined ||
            event.priority !== undefined ||
            event.mask !== undefined
          ) {
            addIssue(
              context,
              [...path, 'weight'],
              'Baked character actions do not support partial blending.',
            );
          }
        } else {
          const resolved = resolveCharacterActionSourceMapping(event, action);
          if (!resolved.supported) {
            addIssue(
              context,
              [...path, 'sourceStartMs'],
              `Invalid character action source window: ${resolved.reason}`,
            );
          }
          const addressablePartIds = new Set(owner?.mode === 'adaptive-parts'
            ? owner.parts.map((part) => part.partId)
            : []);
          const addressableBoneIds = new Set(owner?.mode === 'adaptive-parts'
            ? (owner.bones ?? []).map((bone) => bone.id)
            : []);
          event.mask?.partIds?.forEach((partId, partIndex) => {
            if (!addressablePartIds.has(partId)) {
              addIssue(context, [...path, 'mask', 'partIds', partIndex], 'Mask Part is not defined on this Character.');
            }
          });
          event.mask?.boneIds?.forEach((boneId, boneIndex) => {
            if (!addressableBoneIds.has(boneId)) {
              addIssue(context, [...path, 'mask', 'boneIds', boneIndex], 'Mask Bone is not defined on this Character.');
            }
          });
        }
        // V5 / #1522: overlapping layered character actions are legal (NLA stacking/masking),
        // while whole-image (baked) actions cannot overlap another action on one layer.
        const ranges = actionRanges.get(event.layerId) ?? [];
        ranges.push({ start: event.startMs, end: event.endMs, index: eventIndex,
          mixable: owner?.mode === 'adaptive-parts' && !!action && 'kind' in action });
        actionRanges.set(event.layerId, ranges);
      }
    });
    // A layered action conflicts only with whole-image actions. Check both
    // neighbours in start order, including a long interval spanning many keys.
    for (const ranges of actionRanges.values()) {
      if (ranges.length < 2 || ranges.every(row => row.mixable)) continue;
      ranges.sort((a, b) => a.start - b.start);
      const conflicts = new Set<number>();
      let anyEnd = -Infinity, wholeEnd = -Infinity;
      for (const row of ranges) {
        if (row.start < (row.mixable ? wholeEnd : anyEnd)) conflicts.add(row.index);
        anyEnd = Math.max(anyEnd, row.end);
        if (!row.mixable) wholeEnd = Math.max(wholeEnd, row.end);
      }
      let anyStart = Infinity, wholeStart = Infinity;
      for (const row of ranges.reverse()) {
        if (row.end > (row.mixable ? wholeStart : anyStart)) conflicts.add(row.index);
        anyStart = row.start;
        if (!row.mixable) wholeStart = row.start;
      }
      for (const index of conflicts) addIssue(context, [...pathPrefix, 'timelineEvents', index, 'startMs'],
        'A whole-image action cannot overlap another action on one layer.');
    }
    for (const ranges of graphicPlaybackRanges.values()) {
      let previousEnd = 0;
      for (const range of ranges.sort((left, right) => left.startMs - right.startMs)) {
        if (range.startMs < previousEnd) {
          addIssue(context, [...pathPrefix, 'timelineEvents', range.index, 'startMs'], 'Graphic playback ranges on one layer cannot overlap.');
        }
        previousEnd = Math.max(previousEnd, range.endMs);
      }
    }
  };

  project.shots.forEach((shot, shotIndex) => {
    if (shot.storyboard) {
      for (const [index, id] of (shot.storyboard.referenceAssetIds ?? []).entries()) {
        if (assets.get(id)?.kind !== 'image') addIssue(context, ['shots', shotIndex, 'storyboard', 'referenceAssetIds', index],
          'Storyboard reference must use an existing image.');
      }
      const sketch = shot.storyboard.sketchAssetId;
      if (sketch && assets.get(sketch)?.kind !== 'image')
        addIssue(context, ['shots', shotIndex, 'storyboard', 'sketchAssetId'], 'Storyboard sketch must use an existing image.');
    }
    validateShotContent(shot, ['shots', shotIndex]);
  });

  if (validateCatalogs && compositions.size) {
    const contentIds = new Set(project.shots.map(shot => shot.id));
    const definitions = project.compositions ?? [];
    const dependencies = new Map<string, Set<string>>();
    const reverse = new Map<string, Set<string>>();
    for (const [index, definition] of definitions.entries()) {
      const prefix = ['compositions', index, 'content'];
      if (contentIds.has(definition.content.id)) addIssue(context, [...prefix, 'id'], 'Composition content identity must be unique.');
      contentIds.add(definition.content.id);
      if (definition.content.sharedSceneLink) addIssue(context, [...prefix, 'sharedSceneLink'], 'A composition does not directly link a Shot shared scene.');
      validateShotContent(definition.content, prefix);
      for (const [parameterIndex, { target }] of (definition.parameters ?? []).entries()) {
        const valid = compositionTargetExists(definition.content, target, project);
        if (!valid) addIssue(context, ['compositions', index, 'parameters', parameterIndex, 'target'], 'Unknown composition parameter target.');
      }
      const edges = new Set(definition.content.layers.flatMap(layer => layer.source.kind === 'composition' && compositions.has(layer.source.compositionId)
        ? [layer.source.compositionId] : []));
      dependencies.set(definition.id, edges);
      for (const child of edges) {
        const parents = reverse.get(child) ?? new Set<string>();
        parents.add(definition.id);
        reverse.set(child, parents);
      }
    }
    const ready = [...dependencies.entries()].filter(([, edges]) => !edges.size).map(([id]) => id);
    for (let i = 0; i < ready.length; i++) for (const parent of reverse.get(ready[i]!) ?? []) {
      const edges = dependencies.get(parent)!;
      edges.delete(ready[i]!);
      if (!edges.size) ready.push(parent);
    }
    if (ready.length !== definitions.length) addIssue(context, ['compositions'], 'Composition references must be acyclic.');

  }

  if (validateCatalogs) project.shotTemplates?.forEach((template, templateIndex) => {
    const snapshot = template.snapshot;
    validateShotContent(
      {
        durationMs: snapshot.durationMs,
        defaultSubtitleStyleId: snapshot.defaultSubtitleStyleId,
        layers: snapshot.layers,
        backgroundLayerId: snapshot.backgroundLayerId,
        audioClips: snapshot.audioClips,
        dialogues: [],
        timelineEvents: snapshot.timelineEvents,
        ...(snapshot.camera !== undefined ? { camera: snapshot.camera } : {}),
      },
      ['shotTemplates', templateIndex, 'snapshot'],
    );
  });

  // Cut D: validate SharedScene definitions and Shot sharedSceneLink references
  const sharedScenesById = new Map(
    (project.sharedScenes ?? []).map((scene) => [scene.id, scene]),
  );
  if (validateCatalogs) (project.sharedScenes ?? []).forEach((scene, sceneIndex) => {
    scene.members.forEach((member, memberIndex) => {
      const sourcePath = ['sharedScenes', sceneIndex, 'members', memberIndex, 'source'];
      if (member.source.kind === 'asset') {
        const asset = assets.get(member.source.assetId);
        if (!asset || asset.kind !== 'image') {
          addIssue(context, [...sourcePath, 'assetId'], `Unknown shared scene image asset: ${member.source.assetId}`);
        }
      } else if (member.source.kind === 'video') {
        const asset = assets.get(member.source.assetId);
        if (!asset || asset.kind !== 'video') {
          addIssue(context, [...sourcePath, 'assetId'], `Unknown shared scene video asset: ${member.source.assetId}`);
        }
      } else if (member.source.kind === 'animation') {
        if (!animations.has(member.source.animationId)) {
          addIssue(context, [...sourcePath, 'animationId'], `Unknown shared scene animation: ${member.source.animationId}`);
        }
      } else if (member.source.kind === 'character') {
        const charId = member.source.characterId;
        const exprId = member.source.expressionId;
        const character = characters.get(charId);
        if (!character) {
          addIssue(context, [...sourcePath, 'characterId'], `Unknown shared scene character: ${charId}`);
        } else if (
          exprId &&
          !expressionIds.get(character.id)?.has(exprId)
        ) {
          addIssue(context, [...sourcePath, 'expressionId'], `Unknown shared scene expression: ${exprId}`);
        }
      }
    });
  });

  project.shots.forEach((shot, shotIndex) => {
    const link = shot.sharedSceneLink;
    if (!link) return;
    const sharedScene = sharedScenesById.get(link.sharedSceneId);
    if (!sharedScene) {
      addIssue(
        context,
        ['shots', shotIndex, 'sharedSceneLink', 'sharedSceneId'],
        `Unknown shared scene: ${link.sharedSceneId}`,
      );
      return;
    }
    const validMemberIds = new Set(sharedScene.members.map((member) => member.memberId));
    const shotLayerIds = new Set(shot.layers.map((layer) => layer.id));
    const usedLocalLayers = new Set<string>();
    for (const [memberId, localLayerId] of Object.entries(link.memberLayerIds)) {
      if (!validMemberIds.has(memberId)) {
        addIssue(
          context,
          ['shots', shotIndex, 'sharedSceneLink', 'memberLayerIds', memberId],
          `Unknown shared scene member: ${memberId}`,
        );
      }
      if (!shotLayerIds.has(localLayerId)) {
        addIssue(
          context,
          ['shots', shotIndex, 'sharedSceneLink', 'memberLayerIds', memberId],
          `Shared scene member maps to missing local layer: ${localLayerId}`,
        );
      }
      if (usedLocalLayers.has(localLayerId)) {
        addIssue(
          context,
          ['shots', shotIndex, 'sharedSceneLink', 'memberLayerIds', memberId],
          `Duplicate local layer mapping in sharedSceneLink: ${localLayerId}`,
        );
      }
      usedLocalLayers.add(localLayerId);
    }
    for (const memberId of Object.keys(link.memberOverrides ?? {})) {
      if (!validMemberIds.has(memberId)) {
        addIssue(
          context,
          ['shots', shotIndex, 'sharedSceneLink', 'memberOverrides', memberId],
          `Override references unknown shared scene member: ${memberId}`,
        );
      }
    }
  });
}
