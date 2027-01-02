import { evaluateFlaGraphicVisual } from '../evaluate-fla-graphic';
import { nativeActionFaceFromVisual } from '../selectors/nativeActionFace';
import { sameNodePath } from '../fla-graphic-subtree';
import { SpeechPerformanceSchema, type SpeechPerformance } from '../models/speechPerformance';
import { contextualVoiceProfileId, preserveRecordingVoiceProfile, voiceProfileHash } from '../selectors/dialogueVoiceProfile';
import {
  AdaptivePartsCharacterSchema,
  AdaptivePartsFaceBindingSchema,
  ShotMotionSchema,
  BodyPlacementSchema,
  CharacterActionPlacementSchema,
  BakedCharacterActionSchema,
  NativeFaceFrameOffsetSchema,
  type NativeFaceFrameOffset,
  CharacterHeadSchema,
  CharacterPartSchema,
  DEFAULT_BODY_PLACEMENT,
  DEFAULT_CHARACTER_PART_STATIC_ADJUSTMENT,
  FacePlacementSchema,
  MouthPoseSetSchema,
  TalkingAnimationPlaybackSchema,
  ProjectSchema,
  VoiceProfileSchema,
  type VoiceProfile,
  TalkingHeadMotionIntensityPercentSchema,
  cloneAdaptivePartsFaceBinding,
  cloneAdaptivePartsHeadMotionBinding,
  cloneCharacterPart,
  isFlaGraphicDefinition,
  resolveCharacterPartVisualSource,
  resolveExpressionVisualSource,
  withExpressionArtwork,
  type AdaptivePartsFaceBinding,
  type AdaptivePartsHeadMotionBinding,
  type CharacterFaceSource,
  type CharacterFaceGraphicSource,
  type Character,
  type CharacterActionPlacement,
  type CharacterExpression,
  type TalkingAnimationPlayback,
  type CharacterHead,
  type CharacterPart,
  type CharacterPartTransform,
  type AdaptivePartsCharacter,
  type ExpressionCharacter,
  type BodyPlacement,
  type FacePlacement,
  type ImageAsset,
  type Layer,
  type MouthPoseSet,
  type LayerParentAttachment,
  type Project,
  type Shot,
} from '../models';
import { computeAdaptiveFaceAnchorRect, type CharacterPartSourceBounds } from '../geometry/characterPartLayout';
import { pruneCharacterVectorSkins } from '../character-vector-skin';
import {
  invertAffineMatrix,
  multiplyAffineMatrices,
  type AffineMatrix2D,
} from '../../shared/affine-matrix';
import { layerAttachmentWorldMatrix, layerPoseMatrix } from '../layer-parent-space';
import {
  buildLayerAttachmentTargetLookup,
  resolveLayerAttachmentLocalMatrix,
} from '../layer-attachment';
import { NameSchema } from '../models/common';
import { evaluateShotAtTime, hasFlaGraphicTemporalPlayback, resolveAnimationPlaybackFrameState } from '../evaluate-shot-at-time';
import { isTalkingAnimationPlaybackInRange } from '../selectors/animationSourceTimeline';
import { resolveCharacterFaceSource } from '../selectors/characterFaceSource';
import { adaptiveCharacterSourceAnchor } from '../selectors/visualParts';
import {
  scanCharacterReferences,
  scanCharacterActionReferences,
  scanExpressionReferences,
  type CharacterReference,
  type CharacterActionReference,
  type ExpressionReference,
} from '../validators';

export type CharacterServiceErrorCode =
  | 'CHARACTER_NOT_FOUND'
  | 'EXPRESSION_NOT_FOUND'
  | 'DUPLICATE_CHARACTER_NAME'
  | 'DUPLICATE_CHARACTER_ACTION_NAME'
  | 'CHARACTER_ACTION_NOT_FOUND'
  | 'CHARACTER_ACTION_REFERENCED'
  | 'CHARACTER_ACTION_ANIMATION_REQUIRED'
  | 'CHARACTER_ACTION_LIMIT'
  | 'DUPLICATE_EXPRESSION_NAME'
  | 'IMAGE_ASSET_REQUIRED'
  | 'DEFAULT_EXPRESSION_REQUIRED'
  | 'LAST_EXPRESSION_REQUIRED'
  | 'CHARACTER_REFERENCED'
  | 'EXPRESSION_REFERENCED'
  | 'COMPOSITE_CHARACTER_REQUIRED'
  | 'EXPRESSION_CHARACTER_REQUIRED'
  | 'ADAPTIVE_PARTS_CHARACTER_REQUIRED'
  | 'ADAPTIVE_PART_NOT_FOUND'
  | 'INVALID_ADAPTIVE_PARTS_DEFINITION'
  | 'INVALID_FACE_PLACEMENT'
  | 'INVALID_BODY_PLACEMENT'
  | 'INVALID_HEAD'
  | 'INVALID_TALKING_HEAD_INTENSITY'
  | 'EXPRESSION_SET_MISMATCH';

export class CharacterServiceError extends Error {
  constructor(
    readonly code: CharacterServiceErrorCode,
    message: string,
    readonly references:
      | readonly CharacterReference[]
      | readonly CharacterActionReference[]
      | readonly ExpressionReference[] = [],
  ) {
    super(message);
    this.name = 'CharacterServiceError';
  }
}

export type VoiceProfileDraft = Omit<VoiceProfile, 'id' | 'characterId' | 'thoughtDefault' | 'settingsEdited'>;

export interface CharacterExpressionDraft {
  name: string;
  assetId?: string;
  visualSource?: CharacterFaceGraphicSource;
}

export interface CharacterAssetClaim {
  expressions: readonly { name: string; source: CharacterFaceSource }[];
  talkingAnimationId: string;
  playback: TalkingAnimationPlayback;
}

export interface CharacterActionDraft {
  id?: string;
  name: string;
  animationId: string;
  placement?: CharacterActionPlacement;
}

export interface CreateCharacterInput {
  name: string;
  expressions: readonly CharacterExpressionDraft[];
  defaultExpressionIndex?: number;
  mouthOpenAssetId?: string;
  defaultScale?: number;
  defaultFlipX?: boolean;
}

export interface CreateCompositeCharacterInput
  extends CreateCharacterInput {
  bodyAssetId: string;
  bodyPlacement?: BodyPlacement;
  facePlacement: FacePlacement;
  head?: CharacterHead;
}

export interface CreateAdaptivePartsCharacterInput {
  name: string;
  graphicActions?: readonly Pick<CharacterActionDraft, 'name' | 'animationId'>[];
  sourceRootTransform?: CharacterPartTransform;
  parts: readonly CharacterPart[];
  defaultScale?: number;
  defaultFlipX?: boolean;
}

export interface CharacterExpressionAssetUpdate {
  expressionId: string;
  assetId?: string;
  visualSource?: CharacterFaceGraphicSource;
}

/** The complete persisted definition owned by a composite Character. */
export interface CompositeCharacterDefinition {
  bodyAssetId: string;
  bodyPlacement: BodyPlacement;
  facePlacement: FacePlacement;
  head?: CharacterHead;
  expressionAssets: readonly CharacterExpressionAssetUpdate[];
  mouthOpenAssetId: string | null;
  mouthOpenVisualSource?: CharacterFaceGraphicSource;
}

/** Narrow fields that a single assembly Apply may change. */
export interface CompositeCharacterUpdate {
  bodyAssetId?: string;
  bodyPlacement?: BodyPlacement;
  facePlacement?: FacePlacement;
  head?: CharacterHead | null;
  expressionAssets?: readonly CharacterExpressionAssetUpdate[];
  mouthOpenAssetId?: string | null;
  mouthOpenVisualSource?: CharacterFaceGraphicSource | null;
}

/** Complete static, Character-local definition consumed by the later C2 renderer. */
export interface AdaptivePartsCharacterDefinition {
  /** Source container transform retained outside Character-local Part transforms. */
  sourceRootTransform: CharacterPartTransform;
  parts: readonly CharacterPart[];
  faceBinding?: AdaptivePartsFaceBinding;
  headMotionBinding?: AdaptivePartsHeadMotionBinding;
}

/** Updates one Part while preserving its stable identity. */
export type AdaptivePartUpdate = Partial<Omit<CharacterPart, 'partId'>>;

export interface CharacterDimensionWarning {
  assetId: string;
  expressionId?: string;
  label: string;
  baseline: { width: number; height: number };
  candidate: { width: number; height: number };
  widthDifferenceRatio: number;
  heightDifferenceRatio: number;
}

export interface ResolvedCharacterAppearance {
  characterId: string;
  expressionId: string;
  assetId: string;
  center: { x: number; y: number };
  width: number;
  height: number;
  scaleX: number;
  scaleY: number;
  flipX: boolean;
}

export interface CharacterServiceOptions {
  createCharacterId?: () => string;
  createId?: () => string;
  now?: () => Date;
}

function normalizedName(name: string): string {
  return name.trim().toLocaleLowerCase();
}

export interface AdaptivePartReferenceSummary {
  readonly shotCount: number;
  readonly layerCount: number;
  readonly animatedLayerCount: number;
  readonly keyframeCount: number;
  /** Shot templates whose snapshot layers or attachments use the part. */
  readonly templateCount: number;
  readonly templateLayerCount: number;
  readonly templateAnimatedLayerCount: number;
  readonly templateKeyframeCount: number;
  readonly templateAttachmentCount: number;
}

export function scanAdaptivePartReferences(
  project: Project,
  characterId: string,
  partId: string,
): AdaptivePartReferenceSummary {
  let shotCount = 0;
  let layerCount = 0;
  let animatedLayerCount = 0;
  let keyframeCount = 0;
  let templateCount = 0;
  let templateLayerCount = 0;
  let templateAnimatedLayerCount = 0;
  let templateKeyframeCount = 0;
  let templateAttachmentCount = 0;

  for (const shot of project.shots) {
    let shotMatched = false;
    for (const layer of shot.layers) {
      if (layer.source.kind !== 'character' || layer.source.characterId !== characterId) {
        continue;
      }
      shotMatched = true;
      layerCount += 1;
      if (layer.shotMotion?.adaptiveBasis) {
        let layerKeys = 0;
        for (const track of layer.shotMotion.tracks) {
          if (track.target.kind === 'character-part' && track.target.partId === partId) {
            layerKeys += track.keys.length;
          }
        }
        if (layerKeys > 0) {
          animatedLayerCount += 1;
          keyframeCount += layerKeys;
        }
      }
    }
    if (shotMatched) shotCount += 1;
  }

  const attachmentUsesPart = (
    attachment: { target: { kind: string; partId?: string } } | undefined,
  ): boolean =>
    attachment?.target.kind === 'character-part' &&
    attachment.target.partId === partId;
  const attachmentBelongsToCharacter = (
    layersById: ReadonlyMap<string, Pick<Layer, 'id' | 'source'>>,
    parentLayerId: string | null | undefined,
    attachment: { target: { kind: string; partId?: string } } | undefined,
  ): boolean => {
    if (!attachmentUsesPart(attachment)) return false;
    const parent = parentLayerId ? layersById.get(parentLayerId) : undefined;
    return (
      parent?.source.kind === 'character' &&
      parent.source.characterId === characterId
    );
  };

  for (const template of project.shotTemplates ?? []) {
    let templateMatched = false;
    const layersById = new Map(
      template.snapshot.layers.map((layer) => [layer.id, layer]),
    );
    for (const layer of template.snapshot.layers) {
      let layerMatched = false;
      let layerKeys = 0;
      if (
        layer.source.kind === 'character' &&
        layer.source.characterId === characterId
      ) {
        layerMatched = true;
        if (layer.shotMotion?.adaptiveBasis) {
          for (const track of layer.shotMotion.tracks) {
            if (track.target.kind === 'character-part' && track.target.partId === partId) {
              layerKeys += track.keys.length;
            }
          }
        }
      }
      if (
        attachmentBelongsToCharacter(
          layersById,
          layer.parentLayerId,
          layer.parentAttachment,
        )
      ) {
        layerMatched = true;
        templateAttachmentCount += 1;
      }
      for (const key of layer.parentKeys ?? []) {
        if (
          attachmentBelongsToCharacter(
            layersById,
            key.parentLayerId,
            key.parentAttachment,
          )
        ) {
          layerMatched = true;
          templateAttachmentCount += 1;
        }
      }
      if (!layerMatched) continue;
      templateLayerCount += 1;
      templateMatched = true;
      if (layerKeys > 0) {
        templateAnimatedLayerCount += 1;
        templateKeyframeCount += layerKeys;
      }
    }
    if (templateMatched) templateCount += 1;
  }

  return {
    shotCount,
    layerCount,
    animatedLayerCount,
    keyframeCount,
    templateCount,
    templateLayerCount,
    templateAnimatedLayerCount,
    templateKeyframeCount,
    templateAttachmentCount,
  };
}

export function removeAdaptivePartFromDefinition(
  definition: AdaptivePartsCharacterDefinition,
  partId: string,
): AdaptivePartsCharacterDefinition {
  if (!definition.parts.some((part) => part.partId === partId)) {
    return definition;
  }
  if (definition.parts.length <= 1) {
    throw new CharacterServiceError(
      'INVALID_ADAPTIVE_PARTS_DEFINITION',
      '角色至少需要保留一个零件。',
    );
  }
  const remaining = [...definition.parts]
    .filter((part) => part.partId !== partId)
    .sort((left, right) => left.drawOrder - right.drawOrder)
    .map((part, drawOrder) => ({
      ...cloneCharacterPart(part),
      drawOrder,
    }));
  const next: AdaptivePartsCharacterDefinition = {
    sourceRootTransform: { ...definition.sourceRootTransform },
    parts: remaining,
  };
  if (definition.faceBinding && definition.faceBinding.targetPartId !== partId) {
    next.faceBinding = {
      ...cloneAdaptivePartsFaceBinding(definition.faceBinding),
      replacePartIds: definition.faceBinding.replacePartIds.filter(
        (candidateId) => candidateId !== partId,
      ),
    };
  }
  if (definition.headMotionBinding) {
    const nextHeadIds = definition.headMotionBinding.partIds.filter(
      (candidateId) => candidateId !== partId,
    );
    if (nextHeadIds.length > 0) {
      next.headMotionBinding = { partIds: nextHeadIds };
    }
  }
  return next;
}

export class CharacterService {
  private readonly createId: () => string;
  private readonly createCharacterId: () => string;
  private readonly now: () => Date;

  constructor(options: CharacterServiceOptions = {}) {
    this.createId = options.createId ?? (() => crypto.randomUUID());
    this.createCharacterId = options.createCharacterId ?? this.createId;
    this.now = options.now ?? (() => new Date());
  }

  createVoiceProfile(project: Project, characterId: string, draft: VoiceProfileDraft): Project {
    this.character(project, characterId);
    const profile = VoiceProfileSchema.parse({ ...draft, id: this.createId(), characterId });
    return this.finish(project, { ...project, voiceProfiles: [...project.voiceProfiles, profile] });
  }

  updateVoiceProfile(project: Project, characterId: string, profileId: string, draft: VoiceProfileDraft): Project {
    const previous = this.voiceProfile(project, characterId, profileId);
    const profile = VoiceProfileSchema.parse({ ...draft, id: profileId, characterId,
      thoughtDefault: previous.thoughtDefault, settingsEdited: previous.settingsEdited });
    if (voiceProfileHash(previous) === voiceProfileHash(profile)) return project;
    // Future configuration changes are not evidence about recordings already bound
    // to this ID. Newly bound recordings carry their own declared profile hash.
    profile.settingsEdited = true;
    return this.finish(project, { ...project, voiceProfiles: project.voiceProfiles.map(row => row.id === profileId ? profile : row) });
  }

  setDefaultSpeechPerformance(project: Project, characterId: string, performance: SpeechPerformance | null): Project {
    const character = this.character(project, characterId);
    const value = performance === null ? undefined : SpeechPerformanceSchema.parse(performance);
    if (character.defaultSpeechPerformance === value) return project;
    const updated = { ...character };
    if (value === undefined) delete updated.defaultSpeechPerformance;
    else updated.defaultSpeechPerformance = value;
    return this.finish(project, { ...project, characters: project.characters.map(row => row.id === characterId ? updated : row) });
  }

  setDefaultVoiceProfile(project: Project, characterId: string, profileId: string): Project {
    const character = this.character(project, characterId);
    this.voiceProfile(project, characterId, profileId);
    if (character.defaultVoiceProfileId === profileId) return project;
    return this.rebindInheritedVoices(project, {
      ...project,
      characters: project.characters.map(row => row.id === characterId ? { ...row, defaultVoiceProfileId: profileId } : row),
    }, characterId);
  }

  setThoughtVoiceProfile(project: Project, characterId: string, profileId: string | null): Project {
    this.character(project, characterId);
    if (profileId !== null) this.voiceProfile(project, characterId, profileId);
    const voiceProfiles = project.voiceProfiles.map(row => {
      if (row.characterId !== characterId || Boolean(row.thoughtDefault) === (row.id === profileId)) return row;
      const result = { ...row };
      if (row.id === profileId) result.thoughtDefault = true;
      else delete result.thoughtDefault;
      return result;
    });
    if (voiceProfiles.every((row, index) => row === project.voiceProfiles[index])) return project;
    return this.rebindInheritedVoices(project, { ...project, voiceProfiles }, characterId);
  }

  private voiceProfile(project: Project, characterId: string, profileId: string): VoiceProfile {
    this.character(project, characterId);
    const profile = project.voiceProfiles.find(row => row.id === profileId && row.characterId === characterId);
    if (!profile) throw new Error('请选择当前角色的声音配置。');
    return profile;
  }

  private rebindInheritedVoices(project: Project, next: Project, characterId: string): Project {
    const character = this.character(next, characterId);
    // Only active authored lines follow today's configuration. Historical
    // take/template snapshots keep their original references.
    const finalized = new Set(project.shotFinals?.map(row => row.shotId));
    const shots = next.shots.map(shot => {
      // The prospective default must not directly edit a finalized shot.
      if (finalized.has(shot.id)) return shot;
      const dialogues = shot.dialogues.map(row => {
        if (row.characterId !== characterId || !row.voiceProfileInherits) return row;
        const voiceProfileId = contextualVoiceProfileId(next, character, row.voiceContext === 'thought');
        return row.voiceProfileId === voiceProfileId ? row : { ...row, voiceProfileId,
          recordedVoiceProfileHash: preserveRecordingVoiceProfile(project, row) };
      });
      return dialogues.every((row, index) => row === shot.dialogues[index]) ? shot : { ...shot, dialogues };
    });
    return this.finish(project, { ...next, shots });
  }

  create(project: Project, input: CreateCharacterInput): Project {
    const name = input.name.trim();
    if (
      project.characters.some(
        (character) => normalizedName(character.name) === normalizedName(name),
      )
    ) {
      throw new CharacterServiceError(
        'DUPLICATE_CHARACTER_NAME',
        `角色名称“${name}”已存在。`,
      );
    }
    if (input.expressions.length === 0) {
      throw new CharacterServiceError(
        'LAST_EXPRESSION_REQUIRED',
        '角色至少需要一个表情。',
      );
    }
    this.assertUniqueExpressionNames(input.expressions);
    const expressions = input.expressions.map((draft) => ({
      id: this.createId(),
      name: draft.name.trim(),
      ...this.faceFields(project, draft),
    }));
    const defaultIndex = input.defaultExpressionIndex ?? 0;
    const defaultExpression = expressions[defaultIndex];
    if (!defaultExpression) {
      throw new CharacterServiceError(
        'DEFAULT_EXPRESSION_REQUIRED',
        '默认表情必须指向角色中的有效表情。',
      );
    }
    const characterId = this.createCharacterId();
    const voiceProfileId = this.createId();
    const mouthOpenAssetId = input.mouthOpenAssetId
      ? this.imageAsset(project, input.mouthOpenAssetId).id
      : undefined;
    const character: Character = {
      id: characterId,
      name,
      mode: 'single-image',
      baseAssetId: defaultExpression.assetId,
      defaultVoiceProfileId: voiceProfileId,
      expressions,
      defaultExpressionId: defaultExpression.id,
      ...(mouthOpenAssetId ? { mouthOpenAssetId } : {}),
      defaultScale: input.defaultScale ?? 1,
      defaultFlipX: input.defaultFlipX ?? false,
    };
    return this.finish(project, {
      ...project,
      characters: [...project.characters, character],
      voiceProfiles: [
        ...project.voiceProfiles,
        {
          id: voiceProfileId,
          name: `${name} 默认语音`,
          characterId,
          locale: 'zh-CN',
          rate: 1,
          pitch: 0,
        },
      ],
    });
  }

  createComposite(
    project: Project,
    input: CreateCompositeCharacterInput,
  ): Project {
    const bodyAssetId = this.imageAsset(project, input.bodyAssetId).id;
    const bodyPlacement = this.validBodyPlacement(
      input.bodyPlacement ?? DEFAULT_BODY_PLACEMENT,
    );
    const facePlacement = this.validFacePlacement(input.facePlacement);
    const head = input.head ? this.validHead(project, input.head) : undefined;
    const singleImageProject = this.create(project, input);
    const character = singleImageProject.characters.at(-1);
    if (!character || character.mode === 'adaptive-parts') {
      throw new CharacterServiceError(
        'CHARACTER_NOT_FOUND',
        'The newly created Character was not found.',
      );
    }
    return this.replaceCharacter(singleImageProject, {
      ...character,
      mode: 'composite',
      bodyAssetId,
      bodyPlacement,
      facePlacement,
      talkingHeadMotionIntensityPercent: 100,
      ...(head ? { head } : {}),
    });
  }

  createAdaptiveParts(
    project: Project,
    input: CreateAdaptivePartsCharacterInput,
  ): Project {
    const name = input.name.trim();
    if (
      project.characters.some(
        (character) => normalizedName(character.name) === normalizedName(name),
      )
    ) {
      throw new CharacterServiceError(
        'DUPLICATE_CHARACTER_NAME',
        `Character name already exists: ${name}`,
      );
    }
    const characterId = this.createCharacterId();
    const voiceProfileId = this.createId();
    const character = this.validAdaptivePartsCharacter(project, {
      id: characterId,
      name,
      mode: 'adaptive-parts',
      defaultVoiceProfileId: voiceProfileId,
      defaultScale: input.defaultScale ?? 1,
      defaultFlipX: input.defaultFlipX ?? false,
      sourceRootTransform: input.sourceRootTransform,
      parts: input.parts,
    });
    if (input.graphicActions?.length) {
      const base = character.parts[0]?.visualSource;
      const baseCanvas = base?.kind === 'fla-graphic'
        ? project.animations.find(row => row.id === base.animationId)?.source.canvas : undefined;
      if (!baseCanvas) throw new Error('找不到装配底稿的原始元件。');
      const center = adaptiveCharacterSourceAnchor(project, character);
      // The assembly pivots around visible bounds. Native actions pivot around
      // the canvas center. Align the canvases at their bottom center so that a
      // shorter seated pose does not float above the standing pose's baseline.
      character.actions = input.graphicActions.map(({ name, animationId }) => {
        const animation = project.animations.find(row => row.id === animationId);
        if (!animation || !isFlaGraphicDefinition(animation)) throw new Error('找不到动作的原始元件。');
        const placement = {
          offsetX: baseCanvas.width / 2 - center.x,
          offsetY: baseCanvas.height - animation.source.canvas.height / 2 - center.y,
          scale: 1,
        };
        return { id: this.createId(), name, animationId, placement };
      });
    }
    return this.finish(project, {
      ...project,
      characters: [...project.characters, character],
      voiceProfiles: [
        ...project.voiceProfiles,
        {
          id: voiceProfileId,
          name: `${name} Default Voice`,
          characterId,
          locale: 'zh-CN',
          rate: 1,
          pitch: 0,
        },
      ],
    });
  }

  getAdaptivePartsDefinition(
    project: Project,
    characterId: string,
  ): AdaptivePartsCharacterDefinition {
    const character = this.adaptivePartsCharacter(project, characterId);
    return {
      sourceRootTransform: { ...character.sourceRootTransform },
      parts: character.parts.map((part) => this.clonePart({
        ...part,
        // Legacy v15 parts have no separately persisted source pose. Capture
        // the current static pose in this in-memory draft only; Apply is the
        // first operation that can persist the compatibility fields.
        sourceRestTransform: part.sourceRestTransform ?? part.restTransform,
        staticAdjustment:
          part.staticAdjustment ?? DEFAULT_CHARACTER_PART_STATIC_ADJUSTMENT,
      })),
      ...(character.faceBinding
        ? { faceBinding: cloneAdaptivePartsFaceBinding(character.faceBinding) }
        : {}),
      ...(character.headMotionBinding
        ? { headMotionBinding: cloneAdaptivePartsHeadMotionBinding(character.headMotionBinding) }
        : {}),
    };
  }

  applyAdaptivePartsDefinition(
    project: Project,
    characterId: string,
    definition: AdaptivePartsCharacterDefinition,
  ): Project {
    const character = this.adaptivePartsCharacter(project, characterId);
    const nextPartIds = new Set(definition.parts.map((part) => part.partId));
    const reconciledFaceBinding =
      definition.faceBinding && nextPartIds.has(definition.faceBinding.targetPartId)
        ? {
            ...cloneAdaptivePartsFaceBinding(definition.faceBinding),
            replacePartIds: definition.faceBinding.replacePartIds.filter(
              (partId) =>
                partId !== definition.faceBinding!.targetPartId && nextPartIds.has(partId),
            ),
          }
        : undefined;
    const reconciledHeadPartIds =
      definition.headMotionBinding?.partIds.filter((partId) => nextPartIds.has(partId)) ?? [];
    const reconciledHeadMotionBinding =
      reconciledHeadPartIds.length > 0
        ? { partIds: [...new Set(reconciledHeadPartIds)] }
        : undefined;

    const missingBonePartIds = new Set(
      (character.bones ?? [])
        .flatMap((bone) => bone.partId !== undefined && !nextPartIds.has(bone.partId) ? [bone.partId] : []),
    );
    // #1459: removing a Part must not leave a dangling two-Bone vector skin.
    const prunedVectorSkins = pruneCharacterVectorSkins(character, {
      partIds: nextPartIds,
      boneIds: new Set((character.bones ?? []).map((bone) => bone.id)),
    });
    const nextBitmapSkins = character.bitmapSkins?.filter((skin) => nextPartIds.has(skin.partId));
    const bitmapSkinsChanged =
      (nextBitmapSkins?.length ?? 0) !== (character.bitmapSkins?.length ?? 0);
    const draftCandidate: AdaptivePartsCharacter = {
      ...character,
      sourceRootTransform: definition.sourceRootTransform,
      parts: [...definition.parts],
      ...(character.actions ? { actions: character.actions.map(action => {
        if ('kind' in action || !action.nativeFaceFrameOffsets?.some(row => !nextPartIds.has(row.targetPartId))) return action;
        const offsets = action.nativeFaceFrameOffsets.filter(row => nextPartIds.has(row.targetPartId));
        return { ...action, nativeFaceFrameOffsets: offsets.length ? offsets : undefined };
      }) } : {}),
      ...(prunedVectorSkins.changed
        ? { vectorSkins: prunedVectorSkins.skins.length > 0 ? prunedVectorSkins.skins : undefined }
        : {}),
      ...(bitmapSkinsChanged
        ? { bitmapSkins: nextBitmapSkins && nextBitmapSkins.length > 0 ? nextBitmapSkins : undefined }
        : {}),
      // Removing a Part locally drops only its Bone binding; the Bone stays.
      ...(missingBonePartIds.size > 0
        ? {
            bones: (character.bones ?? []).map((bone) => {
              if (bone.partId === undefined || !missingBonePartIds.has(bone.partId)) return bone;
              const nextBone = { ...bone };
              delete nextBone.partId;
              return nextBone;
            }),
          }
        : {}),
    };
    if (reconciledFaceBinding) {
      draftCandidate.faceBinding = reconciledFaceBinding;
    } else {
      delete draftCandidate.faceBinding;
    }
    if (reconciledHeadMotionBinding) {
      draftCandidate.headMotionBinding = reconciledHeadMotionBinding;
    } else {
      delete draftCandidate.headMotionBinding;
    }

    const next = this.validAdaptivePartsCharacter(project, draftCandidate);
    if (
      JSON.stringify({
        sourceRootTransform: character.sourceRootTransform,
        parts: character.parts,
        faceBinding: character.faceBinding ?? null,
        headMotionBinding: character.headMotionBinding ?? null,
        vectorSkins: character.vectorSkins ?? null,
        bitmapSkins: character.bitmapSkins ?? null,
      }) ===
      JSON.stringify({
        sourceRootTransform: next.sourceRootTransform,
        parts: next.parts,
        faceBinding: next.faceBinding ?? null,
        headMotionBinding: next.headMotionBinding ?? null,
        vectorSkins: next.vectorSkins ?? null,
        bitmapSkins: next.bitmapSkins ?? null,
      })
    ) {
      return project;
    }
    const removedPartIds = new Set(
      character.parts
        .map((part) => part.partId)
        .filter((partId) => !nextPartIds.has(partId)),
    );
    if (removedPartIds.size === 0) {
      return this.replaceCharacter(project, next);
    }

    const prunePartInstanceOverrides = (layer: Layer): Layer => {
      if (!layer.characterPartOverrides ||
          !Object.keys(layer.characterPartOverrides).some((id) => removedPartIds.has(id))) {
        return layer;
      }
      const remaining = Object.fromEntries(Object.entries(layer.characterPartOverrides)
        .filter(([id]) => !removedPartIds.has(id)));
      const nextLayer = { ...layer };
      if (Object.keys(remaining).length) nextLayer.characterPartOverrides = remaining;
      else delete nextLayer.characterPartOverrides;
      return nextLayer;
    };

    const prunePartAttachmentKeys = (content: Pick<Shot, 'layers' | 'timelineEvents'>): Shot['timelineEvents'] => {
      const ownedLayerIds = new Set(content.layers.flatMap((layer) =>
        layer.source.kind === 'character' && layer.source.characterId === character.id ? [layer.id] : []));
      const remaining = content.timelineEvents.filter((event) =>
        (event.type !== 'character-part-attachment' && event.type !== 'character-part-order') ||
        !ownedLayerIds.has(event.layerId) ||
        !removedPartIds.has(event.partId));
      return remaining.length === content.timelineEvents.length ? content.timelineEvents : remaining;
    };

    let shotsChanged = false;
    const shots = project.shots.map((shot) => {
      let layerChanged = false;
      const layers = shot.layers.map((original) => {
        if (original.source.kind !== 'character' || original.source.characterId !== character.id) {
          return original;
        }
        // Remove the same stable Part from the instance and its authored basis
        // together, never modifying another Character's overrides.
        const layer = prunePartInstanceOverrides(original);
        if (layer !== original) layerChanged = true;
        const clip = layer.shotMotion;
        if (!clip?.adaptiveBasis) return layer;
        const hasRemovedTarget =
          clip.adaptiveBasis!.parts.some((basis) => removedPartIds.has(basis.target.partId)) ||
          clip.tracks.some((track) =>
            track.target.kind === 'character-part' && removedPartIds.has(track.target.partId));
        if (!hasRemovedTarget) return layer;
        layerChanged = true;
        const remainingBases = clip.adaptiveBasis!.parts
          .filter((basis) => !removedPartIds.has(basis.target.partId))
          .sort((left, right) => left.drawOrder - right.drawOrder)
          .map((basis, drawOrder) => ({
            ...basis,
            drawOrder,
          }));
        const remainingTracks = clip.tracks.filter(
          (track) => !(track.target.kind === 'character-part' && removedPartIds.has(track.target.partId)),
        );
        const prunedClip = ShotMotionSchema.parse({
          ...clip,
          adaptiveBasis: { ...clip.adaptiveBasis!, parts: remainingBases },
          tracks: remainingTracks,
        });
        return {
          ...layer,
          shotMotion: prunedClip,
        };
      });
      const timelineEvents = prunePartAttachmentKeys(shot);
      if (!layerChanged && timelineEvents === shot.timelineEvents) return shot;
      shotsChanged = true;
      return { ...shot, layers, timelineEvents };
    });

    let templatesChanged = false;
    const shotTemplates = project.shotTemplates?.map((template) => {
      let templateChanged = false;
      const templateLayersById = new Map(
        template.snapshot.layers.map((layer) => [layer.id, layer]),
      );
      const templateShot: Shot = {
        id: template.id,
        name: template.name,
        ...template.snapshot,
        dialogues: [],
      };
      const evaluatedLayersAt = (timeMs: number) => {
        try {
          return evaluateShotAtTime(templateShot, timeMs, project).layers;
        } catch {
          return [];
        }
      };
      const compensateRemovedAttachment = (
        parentLayerId: string | null | undefined,
        attachment: LayerParentAttachment,
        offset: AffineMatrix2D | undefined,
        timeMs: number,
      ): AffineMatrix2D => {
        const identity: AffineMatrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
        const fallbackOffset = multiplyAffineMatrices(
          attachment.ownerLocalFallback,
          offset ?? identity,
        );
        if (!parentLayerId) return fallbackOffset;
        const owner = templateLayersById.get(parentLayerId);
        const ownerEvaluated = evaluatedLayersAt(timeMs).find(
          (layer) => layer.id === parentLayerId,
        );
        if (!owner || !ownerEvaluated) return fallbackOffset;
        const targetLocal = resolveLayerAttachmentLocalMatrix(
          project,
          owner,
          ownerEvaluated,
          attachment.target,
          () =>
            buildLayerAttachmentTargetLookup(project, owner, ownerEvaluated),
        );
        // Convert from the old rendered attachment space into the ordinary
        // parent Layer space. Their shared ancestor space cancels out.
        // Baked actions can add their own placement even when the attachment
        // uses its owner-local fallback.
        const parentInverse = invertAffineMatrix(layerPoseMatrix(ownerEvaluated));
        if (!parentInverse) return fallbackOffset;
        const attachedSpace = layerAttachmentWorldMatrix(
          ownerEvaluated,
          targetLocal ?? attachment.ownerLocalFallback,
          undefined,
        );
        const compensated = multiplyAffineMatrices(
          parentInverse,
          multiplyAffineMatrices(attachedSpace, offset ?? identity),
        );
        return Object.values(compensated).every(Number.isFinite)
          ? compensated
          : fallbackOffset;
      };
      const belongsToRemovedPart = (
        parentLayerId: string | null | undefined,
        attachment:
          | { target: { kind: string; partId?: string } }
          | undefined,
      ): boolean => {
        if (
          attachment?.target.kind !== 'character-part' ||
          attachment.target.partId === undefined ||
          !removedPartIds.has(attachment.target.partId)
        ) {
          return false;
        }
        const parent = parentLayerId
          ? templateLayersById.get(parentLayerId)
          : undefined;
        return (
          parent?.source.kind === 'character' &&
          parent.source.characterId === character.id
        );
      };
      const layers = template.snapshot.layers.map((layer) => {
        const matchesCharacter = layer.source.kind === 'character' &&
          layer.source.characterId === character.id;
        let nextLayer = matchesCharacter ? prunePartInstanceOverrides(layer) : layer;
        if (nextLayer !== layer) templateChanged = true;
        if (matchesCharacter && nextLayer.shotMotion?.adaptiveBasis) {
          const clip = nextLayer.shotMotion;
          const hasRemovedTarget =
            clip.adaptiveBasis!.parts.some((basis) =>
              removedPartIds.has(basis.target.partId),
            ) ||
            clip.tracks.some((track) =>
              track.target.kind === 'character-part' && removedPartIds.has(track.target.partId),
            );
          if (hasRemovedTarget) {
            const remainingBases = clip.adaptiveBasis!.parts
              .filter((basis) => !removedPartIds.has(basis.target.partId))
              .sort((left, right) => left.drawOrder - right.drawOrder)
              .map((basis, drawOrder) => ({ ...basis, drawOrder }));
            const remainingTracks = clip.tracks.filter(
              (track) => !(track.target.kind === 'character-part' && removedPartIds.has(track.target.partId)),
            );
            nextLayer = {
              ...nextLayer,
              shotMotion: ShotMotionSchema.parse({
                ...clip,
                adaptiveBasis: { ...clip.adaptiveBasis!, parts: remainingBases },
                tracks: remainingTracks,
              }),
            };
            templateChanged = true;
          }
        }
        if (belongsToRemovedPart(nextLayer.parentLayerId, nextLayer.parentAttachment)) {
          const attachment = nextLayer.parentAttachment!;
          const compensated = compensateRemovedAttachment(
            nextLayer.parentLayerId,
            attachment,
            nextLayer.parentSpaceOffset,
            0,
          );
          const withoutAttachment = {
            ...nextLayer,
            parentSpaceOffset: compensated,
          };
          delete withoutAttachment.parentAttachment;
          nextLayer = withoutAttachment;
          templateChanged = true;
        }
        if (
          nextLayer.parentKeys?.some((key) =>
            belongsToRemovedPart(key.parentLayerId, key.parentAttachment),
          )
        ) {
          nextLayer = {
            ...nextLayer,
            parentKeys: nextLayer.parentKeys!.map((key) => {
              if (!belongsToRemovedPart(key.parentLayerId, key.parentAttachment)) {
                return key;
              }
              const attachment = key.parentAttachment!;
              const nextKey = {
                ...key,
                parentSpaceOffset: compensateRemovedAttachment(
                  key.parentLayerId,
                  attachment,
                  key.parentSpaceOffset,
                  key.timeMs,
                ),
              };
              delete nextKey.parentAttachment;
              return nextKey;
            }),
          };
          templateChanged = true;
        }
        return nextLayer;
      });
      const timelineEvents = prunePartAttachmentKeys(template.snapshot);
      if (!templateChanged && timelineEvents === template.snapshot.timelineEvents) return template;
      templatesChanged = true;
      return {
        ...template,
        snapshot: { ...template.snapshot, layers, timelineEvents },
      };
    });

    if (!shotsChanged && !templatesChanged) {
      return this.replaceCharacter(project, next);
    }
    return this.finish(project, {
      ...project,
      characters: project.characters.map((candidate) =>
        candidate.id === next.id ? next : candidate,
      ),
      ...(shotsChanged ? { shots } : {}),
      ...(templatesChanged && shotTemplates ? { shotTemplates } : {}),
    });
  }

  updateAdaptivePartsDefinition(
    project: Project,
    characterId: string,
    definition: AdaptivePartsCharacterDefinition,
  ): Project {
    return this.applyAdaptivePartsDefinition(project, characterId, definition);
  }

  updateAdaptivePart(
    project: Project,
    characterId: string,
    partId: string,
    update: AdaptivePartUpdate,
  ): Project {
    const character = this.adaptivePartsCharacter(project, characterId);
    const part = character.parts.find((candidate) => candidate.partId === partId);
    if (!part) {
      throw new CharacterServiceError(
        'ADAPTIVE_PART_NOT_FOUND',
        `Adaptive Part not found: ${partId}`,
      );
    }
    let parts = character.parts.map((candidate) =>
      candidate.partId === partId
        ? { ...candidate, ...update, partId: candidate.partId }
        : candidate,
    );
    // A draw-order edit moves one item. The parts it passes keep their
    // relative order, and the definition remains a contiguous painter stack.
    if (update.drawOrder !== undefined && update.drawOrder !== part.drawOrder &&
        Number.isInteger(update.drawOrder) && update.drawOrder >= 0 && update.drawOrder < parts.length) {
      const [moved] = parts.splice(part.drawOrder, 1);
      parts.splice(update.drawOrder, 0, moved!);
      parts = parts.map((item, drawOrder) => item.drawOrder === drawOrder ? item : { ...item, drawOrder });
    }
    return this.applyAdaptivePartsDefinition(project, characterId, {
      sourceRootTransform: character.sourceRootTransform,
      parts,
      ...(character.faceBinding
        ? { faceBinding: cloneAdaptivePartsFaceBinding(character.faceBinding) }
        : {}),
      ...(character.headMotionBinding
        ? { headMotionBinding: cloneAdaptivePartsHeadMotionBinding(character.headMotionBinding) }
        : {}),
    });
  }

  setAdaptivePartsFaceBinding(
    project: Project,
    characterId: string,
    input: {
      readonly targetPartId: string;
      readonly replacePartIds?: readonly string[];
      readonly keepBase?: boolean;
      readonly placement?: Partial<FacePlacement>;
      /** Measured on the original bitmap, never on the substituted expression. */
      readonly visibleBoundsByAssetId?: ReadonlyMap<string, CharacterPartSourceBounds>;
    } | null,
  ): Project {
    const character = this.adaptivePartsCharacter(project, characterId);
    if (!input) {
      if (!character.faceBinding) return project;
      const next: AdaptivePartsCharacter = { ...character };
      delete next.faceBinding;
      return this.replaceCharacter(project, next);
    }
    const targetPart = character.parts.find((part) => part.partId === input.targetPartId);
    if (!targetPart) {
      throw new CharacterServiceError(
        'ADAPTIVE_PART_NOT_FOUND',
        `Adaptive Part not found: ${input.targetPartId}`,
      );
    }
    const replacePartIds = [...new Set(input.replacePartIds ?? [])].filter(
      (partId) =>
        partId !== input.targetPartId &&
        character.parts.some((candidate) => candidate.partId === partId),
    );
    // A new measurement must never rebase an already calibrated face.
    const current = character.faceBinding;
    const sameTarget = current?.targetPartId === input.targetPartId;
    const sameParts = sameTarget && current.replacePartIds.length === replacePartIds.length &&
      current.replacePartIds.every(id => replacePartIds.includes(id));
    const anchorRect = sameParts ? current.anchorRect : computeAdaptiveFaceAnchorRect({
      visibleBoundsByAssetId: input.visibleBoundsByAssetId,
      sourceRootTransform: character.sourceRootTransform,
      parts: character.parts,
      targetPartId: input.targetPartId,
      replacePartIds,
      animations: project.animations,
      assets: project.assets,
    });
    if (!anchorRect) {
      throw new CharacterServiceError(
        'INVALID_ADAPTIVE_PARTS_DEFINITION',
        '无法计算所选表情部位的稳定对齐范围。',
      );
    }
    const placement = FacePlacementSchema.parse({
      offsetX: 0,
      offsetY: 0,
      scale: 1,
      rotationDeg: 0,
      flipX: false,
      ...(sameParts ? current.placement : {}),
      ...(input.placement ?? {}),
    });
    const keepBase = input.keepBase ?? (sameTarget && current.keepBase);
    const faceBinding = AdaptivePartsFaceBindingSchema.parse({
      targetPartId: input.targetPartId,
      ...(keepBase ? { keepBase: true } : {}),
      ...(sameTarget && current.expressionPlacements ? { expressionPlacements: current.expressionPlacements } : {}),
      replacePartIds,
      anchorRect,
      placement,
    });
    const next = this.validAdaptivePartsCharacter(project, {
      ...character,
      faceBinding,
    });
    return this.replaceCharacter(project, next);
  }

  updateAdaptivePartsFacePlacement(
    project: Project,
    characterId: string,
    placement: FacePlacement,
  ): Project {
    const character = this.adaptivePartsCharacter(project, characterId);
    if (!character.faceBinding) {
      throw new CharacterServiceError(
        'EXPRESSION_CHARACTER_REQUIRED',
        '请先为元件角色指定表情位置。',
      );
    }
    const nextPlacement = FacePlacementSchema.parse(placement);
    const next = this.validAdaptivePartsCharacter(project, {
      ...character,
      faceBinding: {
        ...character.faceBinding,
        placement: nextPlacement,
      },
    });
    return this.replaceCharacter(project, next);
  }

  setAdaptivePartsHeadMotionBinding(
    project: Project,
    characterId: string,
    partIds: readonly string[] | null,
  ): Project {
    const character = this.adaptivePartsCharacter(project, characterId);
    const existingIds = new Set(character.parts.map((part) => part.partId));
    const filtered = [...new Set(partIds ?? [])].filter((partId) => existingIds.has(partId));
    const next: AdaptivePartsCharacter = { ...character };
    if (filtered.length === 0) {
      delete next.headMotionBinding;
    } else {
      next.headMotionBinding = { partIds: filtered };
    }
    const validated = this.validAdaptivePartsCharacter(project, next);
    return this.replaceCharacter(project, validated);
  }

  getCompositeDefinition(
    project: Project,
    characterId: string,
  ): CompositeCharacterDefinition {
    return this.definitionOf(this.compositeCharacter(project, characterId));
  }

  applyCompositeDefinition(
    project: Project,
    characterId: string,
    definition: CompositeCharacterDefinition,
  ): Project {
    const character = this.compositeCharacter(project, characterId);
    const bodyAssetId = this.imageAsset(project, definition.bodyAssetId).id;
    const bodyPlacement = this.validBodyPlacement(definition.bodyPlacement);
    const facePlacement = this.validFacePlacement(definition.facePlacement);
    const head = definition.head
      ? this.validHead(project, definition.head)
      : undefined;
    const expressions = this.resolveExpressionAssets(
      project,
      character,
      definition.expressionAssets,
    );
    const mouthOpenAssetId =
      definition.mouthOpenAssetId === null
        ? undefined
        : this.imageAsset(project, definition.mouthOpenAssetId).id;
    const defaultExpression = expressions.find(
      (expression) => expression.id === character.defaultExpressionId,
    );
    if (!defaultExpression) {
      throw new CharacterServiceError(
        'DEFAULT_EXPRESSION_REQUIRED',
        'A composite Character must keep a valid default Expression.',
      );
    }
    const next: Extract<Character, { mode: 'composite' }> = {
      ...character,
      bodyAssetId,
      bodyPlacement,
      facePlacement,
      expressions,
      baseAssetId: defaultExpression.assetId,
    };
    delete next.mouthOpenVisualSource;
    if (definition.mouthOpenVisualSource) {
      this.faceFields(project, { visualSource: definition.mouthOpenVisualSource });
      next.mouthOpenVisualSource = { ...definition.mouthOpenVisualSource };
    }
    if (mouthOpenAssetId) next.mouthOpenAssetId = mouthOpenAssetId;
    else delete next.mouthOpenAssetId;
    if (head) next.head = head;
    else delete next.head;
    if (this.sameCompositeDefinition(character, next)) return project;
    return this.replaceCharacter(project, next);
  }

  applyCompositeUpdate(
    project: Project,
    characterId: string,
    update: CompositeCharacterUpdate,
  ): Project {
    const current = this.getCompositeDefinition(project, characterId);
    return this.applyCompositeDefinition(project, characterId, {
      bodyAssetId: update.bodyAssetId ?? current.bodyAssetId,
      bodyPlacement: update.bodyPlacement ?? current.bodyPlacement,
      facePlacement: update.facePlacement ?? current.facePlacement,
      expressionAssets:
        update.expressionAssets ?? current.expressionAssets,
      mouthOpenAssetId:
        update.mouthOpenVisualSource ? null : update.mouthOpenAssetId === undefined
          ? current.mouthOpenAssetId
          : update.mouthOpenAssetId,
      mouthOpenVisualSource: update.mouthOpenVisualSource !== undefined
        ? update.mouthOpenVisualSource ?? undefined
        : update.mouthOpenAssetId !== undefined ? undefined : current.mouthOpenVisualSource,
      head:
        update.head === undefined
          ? current.head
          : update.head === null
            ? undefined
            : update.head,
    });
  }

  replaceBodyAsset(
    project: Project,
    characterId: string,
    bodyAssetId: string,
  ): Project {
    return this.applyCompositeUpdate(project, characterId, { bodyAssetId });
  }

  setFacePlacement(
    project: Project,
    characterId: string,
    facePlacement: FacePlacement,
  ): Project {
    return this.applyCompositeUpdate(project, characterId, {
      facePlacement,
    });
  }

  setCompositeExpressionAssets(
    project: Project,
    characterId: string,
    expressionAssets: readonly CharacterExpressionAssetUpdate[],
  ): Project {
    return this.applyCompositeUpdate(project, characterId, {
      expressionAssets,
    });
  }

  setCompositeMouthOpenAsset(
    project: Project,
    characterId: string,
    mouthOpenAssetId: string | null,
  ): Project {
    return this.applyCompositeUpdate(project, characterId, {
      mouthOpenAssetId,
    });
  }

  renameCharacter(
    project: Project,
    characterId: string,
    rawName: string,
  ): Project {
    const character = this.character(project, characterId);
    const name = rawName.trim();
    if (
      project.characters.some(
        (candidate) =>
          candidate.id !== character.id &&
          normalizedName(candidate.name) === normalizedName(name),
      )
    ) {
      throw new CharacterServiceError(
        'DUPLICATE_CHARACTER_NAME',
        `角色名称“${name}”已存在。`,
      );
    }
    return this.replaceCharacter(project, { ...character, name });
  }

  deleteCharacter(project: Project, characterId: string): Project {
    const character = this.character(project, characterId);
    const references = scanCharacterReferences(project, character.id);
    if (references.length > 0) {
      throw new CharacterServiceError(
        'CHARACTER_REFERENCED',
        `角色“${character.name}”仍被 ${references.length} 处内容使用，不能删除。`,
        references,
      );
    }
    return this.finish(project, {
      ...project,
      characters: project.characters.filter(
        (candidate) => candidate.id !== character.id,
      ),
      voiceProfiles: project.voiceProfiles.filter(
        (profile) => profile.characterId !== character.id,
      ),
    });
  }

  claimCharacterAssets(
    project: Project,
    characterId: string,
    claim: CharacterAssetClaim,
  ): Project {
    const character = this.expressionHostCharacter(project, characterId, {
      requireFaceBinding: true,
    });
    const currentExpressions = character.expressions ?? [];
    const { expressions, talkingAnimationId } = claim;
    if (expressions.length !== 3) throw new Error('请选择三张表情。');
    this.assertUniqueExpressionNames([...currentExpressions, ...expressions]);
    const sourceKeys = new Set<string>();
    const ready = expressions.map(({ name, source }) => {
      const parsedName = NameSchema.safeParse(name);
      if (!parsedName.success) throw new Error('表情名称须为 1 到 200 个字符。');
      const key = source.kind === 'image' ? source.assetId : `${source.animationId}/${source.firstFrame}`;
      if (sourceKeys.has(key)) throw new Error('请选择三张不同的表情。');
      sourceKeys.add(key);

      try {
        const face = resolveCharacterFaceSource(project, source);
        const ids = face.flaGraphic?.resourceAssetIds ?? (face.assetId ? [face.assetId] : []);
        for (const id of ids) this.imageAsset(project, id);
      } catch {
        throw new Error(`“${parsedName.data}”的素材不可用，请重新选择。`);
      }
      return {
        name: parsedName.data,
        ...(source.kind === 'image' ? { assetId: source.assetId } : { visualSource: { ...source } }),
      };
    });
    const animation = project.animations.find((candidate) => candidate.id === talkingAnimationId);
    const playback = TalkingAnimationPlaybackSchema.safeParse(claim.playback);
    if (!animation || !(isFlaGraphicDefinition(animation)
      ? hasFlaGraphicTemporalPlayback(animation) : animation.frames.length > 1) ||
      !playback.success || !isTalkingAnimationPlaybackInRange(animation, playback.data)) {
      throw new Error('说话动画或帧范围已不可用，请重新选择。');
    }
    return this.replaceCharacter(project, {
      ...character,
      expressions: [...currentExpressions, ...ready.map((draft) => ({ id: this.createId(), ...draft }))],
      talkingAnimationId,
      talkingAnimationPlayback: playback.data,
    });
  }

  setAction(
    project: Project,
    characterId: string,
    draft: CharacterActionDraft,
  ): Project {
    const character = this.character(project, characterId);
    const actions = character.actions ?? [];
    const existing = draft.id
      ? actions.find((action) => action.id === draft.id)
      : undefined;
    if (draft.id && !existing) {
      throw new CharacterServiceError(
        'CHARACTER_ACTION_NOT_FOUND',
        '这个角色动作已不存在，请刷新后重试。',
      );
    }
    if (!project.animations.some((animation) => animation.id === draft.animationId)) {
      throw new CharacterServiceError(
        'CHARACTER_ACTION_ANIMATION_REQUIRED',
        '请选择项目中仍可用的动画素材。',
      );
    }

    const parsedName = NameSchema.safeParse(draft.name);
    if (!parsedName.success) throw new Error('动作名称须为 1 到 200 个字符。');
    if (actions.some((action) =>
      action.id !== existing?.id &&
      normalizedName(action.name) === normalizedName(parsedName.data),
    )) {
      throw new CharacterServiceError(
        'DUPLICATE_CHARACTER_ACTION_NAME',
        `动作名称“${parsedName.data}”已存在。`,
      );
    }
    if (!existing && actions.length >= 64) {
      throw new CharacterServiceError(
        'CHARACTER_ACTION_LIMIT',
        '一个角色最多可以保存 64 个动作。',
      );
    }

    if (existing && 'kind' in existing) throw new Error('请从分件动作入口编辑此动作。');
    const action = BakedCharacterActionSchema.parse({
      id: existing?.id ?? this.createId(),
      name: parsedName.data,
      animationId: draft.animationId,
      ...(existing?.animationId === draft.animationId && existing.preserveOriginalFace
        ? { preserveOriginalFace: true } : {}),
      ...(existing?.animationId === draft.animationId && existing.nativeFaceFrameOffsets
        ? { nativeFaceFrameOffsets: existing.nativeFaceFrameOffsets } : {}),
      placement: CharacterActionPlacementSchema.parse(
        draft.placement ?? existing?.placement ?? { offsetX: 0, offsetY: 0, scale: 1 },
      ),
    });
    const nextActions = existing
      ? actions.map((candidate) => candidate.id === action.id ? action : candidate)
      : [...actions, action];
    return this.replaceCharacter(project, { ...character, actions: nextActions });
  }

  /** Save a manual local correction without rebasing the shared face or other exposures. */
  setNativeFaceFrameOffset(
    project: Project, characterId: string, actionId: string, input: NativeFaceFrameOffset,
  ): Project {
    const character = this.adaptivePartsCharacter(project, characterId);
    const action = character.actions?.find(candidate => candidate.id === actionId);
    const row = NativeFaceFrameOffsetSchema.parse(input);
    if (!action || 'kind' in action || character.faceBinding?.targetPartId !== row.targetPartId) {
      throw new Error('动作或脸部校准目标已变化，请重新预览。');
    }
    const animation = project.animations.find(candidate => candidate.id === action.animationId);
    if (!animation || !isFlaGraphicDefinition(animation) ||
      !animation.structure?.frames.some(frame => frame.ordinal === row.frameOrdinal)) {
      throw new Error('所选原生动作画格已不可用。');
    }
    const index = animation.frames.findIndex(frame => frame.ordinal === row.frameOrdinal);
    const sample = index >= 0 ? resolveAnimationPlaybackFrameState(animation, 0, index,
      { mode: 'single-frame', endBehavior: 'hold' }, 0) : null;
    const visual = sample && evaluateFlaGraphicVisual({ definition: animation, frameOrdinal: row.frameOrdinal,
      mode: 'instance', internalTimeMs: sample.internalTimeMs });
    const face = visual && nativeActionFaceFromVisual(visual, project.assets, undefined, row.targetPath);
    if (!face || !sameNodePath(face.path, row.targetPath)) throw new Error('原生脸部定位已变化，请重新预览。');
    const previous = action.nativeFaceFrameOffsets ?? [];
    const offsets = previous.filter(item => item.frameOrdinal !== row.frameOrdinal || item.targetPartId !== row.targetPartId ||
      !sameNodePath(item.targetPath, row.targetPath));
    if (row.offsetX !== 0 || row.offsetY !== 0) offsets.push(row);
    const sorted = offsets.sort((a, b) => a.frameOrdinal - b.frameOrdinal || a.targetPartId.localeCompare(b.targetPartId) ||
      JSON.stringify(a.targetPath).localeCompare(JSON.stringify(b.targetPath)));
    if (JSON.stringify(previous) === JSON.stringify(sorted)) return project;
    const next = { ...action, nativeFaceFrameOffsets: sorted.length ? sorted : undefined };
    const parsed = BakedCharacterActionSchema.parse(next);
    return this.replaceCharacter(project, { ...character, actions: character.actions!.map(item => item.id === action.id ? parsed : item) });
  }

  removeAction(
    project: Project,
    characterId: string,
    actionId: string,
  ): Project {
    const character = this.character(project, characterId);
    const actions = character.actions ?? [];
    const action = actions.find((candidate) => candidate.id === actionId);
    if (!action) {
      throw new CharacterServiceError(
        'CHARACTER_ACTION_NOT_FOUND',
        '这个角色动作已不存在，请刷新后重试。',
      );
    }
    const references = scanCharacterActionReferences(project, character.id, action.id);
    if (references.length > 0) {
      throw new CharacterServiceError(
        'CHARACTER_ACTION_REFERENCED',
        `动作“${action.name}”仍被 ${references.length} 段镜头动作使用，不能删除。`,
        references,
      );
    }
    const next = { ...character };
    const remaining = actions.filter((candidate) => candidate.id !== action.id);
    if (remaining.length > 0) next.actions = remaining;
    else delete next.actions;
    return this.replaceCharacter(project, next);
  }

  addExpression(
    project: Project,
    characterId: string,
    draft: CharacterExpressionDraft,
  ): Project {
    const character = this.expressionHostCharacter(project, characterId, {
      requireFaceBinding: true,
    });
    const currentExpressions = character.expressions ?? [];
    this.assertUniqueExpressionNames([
      ...currentExpressions,
      { name: draft.name },
    ]);
    const expression: CharacterExpression = {
      id: this.createId(),
      name: draft.name.trim(),
      ...this.faceFields(project, draft),
    };
    return this.replaceCharacter(project, {
      ...character,
      expressions: [...currentExpressions, expression],
    });
  }

  setExpressionFlipX(project: Project, characterId: string, expressionId: string, flipX: boolean): Project {
    const character = this.expressionHostCharacter(project, characterId, { requireFaceBinding: true });
    const current = this.expression(character, expressionId);
    if (Boolean(current.flipX) === flipX) return project;
    const edited = { ...current };
    if (flipX) edited.flipX = true;
    else delete edited.flipX;
    const expressions = character.expressions!.map(row => row.id === expressionId ? edited : row);
    return this.replaceCharacter(project, { ...character, expressions });
  }

  renameExpression(
    project: Project,
    characterId: string,
    expressionId: string,
    rawName: string,
  ): Project {
    const character = this.expressionHostCharacter(project, characterId);
    this.expression(character, expressionId);
    const currentExpressions = character.expressions ?? [];
    const expressions = currentExpressions.map((expression) =>
      expression.id === expressionId
        ? { ...expression, name: rawName.trim() }
        : expression,
    );
    this.assertUniqueExpressionNames(expressions);
    return this.replaceCharacter(project, { ...character, expressions });
  }

  setExpressionAsset(
    project: Project,
    characterId: string,
    expressionId: string,
    assetId: string,
  ): Project {
    return this.setExpressionVisualSource(project, characterId, expressionId, { kind: 'image', assetId });
  }

  setExpressionVisualSource(project: Project, characterId: string, expressionId: string, source: CharacterFaceSource): Project {
    const character = this.expressionHostCharacter(project, characterId, {
      requireFaceBinding: true,
    });
    const expression = this.expression(character, expressionId);
    const fields = this.faceFields(project, source.kind === 'image' ? source : { visualSource: source });
    const currentExpressions = character.expressions ?? [];
    const expressions = currentExpressions.map((candidate) =>
      candidate.id === expression.id
        ? withExpressionArtwork(candidate, fields)
        : candidate,
    );
    return this.replaceCharacter(project, {
      ...character,
      expressions,
      ...(character.mode !== 'adaptive-parts' && character.defaultExpressionId === expression.id
        ? { baseAssetId: fields.assetId }
        : {}),
    });
  }

  removeExpression(
    project: Project,
    characterId: string,
    expressionId: string,
  ): Project {
    const character = this.expressionHostCharacter(project, characterId);
    const expression = this.expression(character, expressionId);
    const currentExpressions = character.expressions ?? [];
    if (character.defaultExpressionId === expression.id) {
      throw new CharacterServiceError(
        'DEFAULT_EXPRESSION_REQUIRED',
        character.mode === 'adaptive-parts'
          ? `“${expression.name}”是默认表情。请先恢复原脸或切换其他默认表情，再执行删除。`
          : `“${expression.name}”是默认表情。请先选择替代表情，再执行删除。`,
      );
    }
    if (character.mode !== 'adaptive-parts' && currentExpressions.length === 1) {
      throw new CharacterServiceError(
        'LAST_EXPRESSION_REQUIRED',
        '角色至少需要保留一个表情。',
      );
    }
    const references = scanExpressionReferences(
      project,
      character.id,
      expression.id,
    );
    if (references.length > 0) {
      throw new CharacterServiceError(
        'EXPRESSION_REFERENCED',
        `表情“${expression.name}”仍被 ${references.length} 处内容使用，不能删除。`,
        references,
      );
    }
    const nextExpressions = currentExpressions.filter(
      (candidate) => candidate.id !== expression.id,
    );
    const next = { ...character };
    if (next.expressionTalkingSources?.[expressionId]) {
      const sources = { ...next.expressionTalkingSources };
      delete sources[expressionId];
      if (Object.keys(sources).length) next.expressionTalkingSources = sources;
      else delete next.expressionTalkingSources;
    }
    if (next.mode === 'adaptive-parts' && next.faceBinding?.expressionPlacements?.[expressionId]) {
      next.faceBinding = cloneAdaptivePartsFaceBinding(next.faceBinding);
      const placements = next.faceBinding.expressionPlacements!;
      delete placements[expressionId];
      if (!Object.keys(placements).length) delete next.faceBinding.expressionPlacements;
    }
    if (next.mode === 'adaptive-parts' && nextExpressions.length === 0) {
      delete next.expressions;
      return this.replaceCharacter(project, next);
    }
    return this.replaceCharacter(project, {
      ...next,
      expressions: nextExpressions,
    });
  }

  setDefaultExpression(
    project: Project,
    characterId: string,
    expressionId: string,
  ): Project {
    const character = this.expressionHostCharacter(project, characterId, {
      requireFaceBinding: true,
    });
    const expression = this.expression(character, expressionId);
    if (character.defaultExpressionId === expression.id) return project;
    return this.replaceCharacter(project, {
      ...character,
      defaultExpressionId: expression.id,
      ...(character.mode !== 'adaptive-parts' ? { baseAssetId: expression.assetId } : {}),
    });
  }

  clearDefaultExpression(project: Project, characterId: string): Project {
    const character = this.adaptivePartsCharacter(project, characterId);
    if (character.defaultExpressionId === undefined) return project;
    const next = { ...character };
    delete next.defaultExpressionId;
    return this.replaceCharacter(project, next);
  }

  setTalkingAnimation(
    project: Project, characterId: string, animationId: string | null, playback?: TalkingAnimationPlayback,
  ): Project {
    const character = this.expressionHostCharacter(project, characterId, {
      requireFaceBinding: Boolean(animationId),
    });
    if (character.talkingAnimationId === (animationId ?? undefined) &&
      JSON.stringify(character.talkingAnimationPlayback) === JSON.stringify(playback)) return project;
    if (animationId && !project.animations.some((animation) => animation.id === animationId)) {
      throw new Error('说话动画已不在当前项目中。');
    }
    const next = { ...character };
    if (animationId) next.talkingAnimationId = animationId;
    else delete next.talkingAnimationId;
    if (animationId && playback) next.talkingAnimationPlayback = { ...playback };
    else delete next.talkingAnimationPlayback;
    return this.replaceCharacter(project, next);
  }

  setExpressionTalkingAnimation(
    project: Project, characterId: string, expressionId: string,
    animationId: string | null, playback?: TalkingAnimationPlayback,
  ): Project {
    const character = this.expressionHostCharacter(project, characterId, { requireFaceBinding: Boolean(animationId) });
    this.expression(character, expressionId);
    const sources = { ...character.expressionTalkingSources };
    if (animationId) {
      const animation = project.animations.find((entry) => entry.id === animationId);
      if (!animation || !playback || !isTalkingAnimationPlaybackInRange(animation, playback)) {
        throw new Error('请重新选择可用的说话动画与帧范围。');
      }
      if (sources[expressionId]?.animationId === animationId &&
          JSON.stringify(sources[expressionId]?.playback) === JSON.stringify(playback)) return project;
      sources[expressionId] = { animationId, playback };
    } else {
      if (!sources[expressionId]) return project;
      delete sources[expressionId];
    }
    const next = { ...character };
    if (Object.keys(sources).length) next.expressionTalkingSources = sources;
    else delete next.expressionTalkingSources;
    return this.replaceCharacter(project, next);
  }

  setMouthPoseSet(project: Project, characterId: string, mouthPoseSet: MouthPoseSet): Project {
    const character = this.character(project, characterId);
    return this.replaceCharacter(project, { ...character, mouthPoseSet: MouthPoseSetSchema.parse(mouthPoseSet) });
  }

  setMouthOpenAsset(
    project: Project,
    characterId: string,
    assetId: string | null,
  ): Project {
    return this.setMouthOpenVisualSource(project, characterId, assetId ? { kind: 'image', assetId } : null);
  }

  setMouthOpenVisualSource(project: Project, characterId: string, source: CharacterFaceSource | null): Project {
    const character = this.expressionHostCharacter(project, characterId, {
      requireFaceBinding: Boolean(source),
    });
    const next = { ...character };
    delete next.mouthOpenAssetId;
    delete next.mouthOpenVisualSource;
    if (source) {
      const fields = this.faceFields(project, source.kind === 'image' ? source : { visualSource: source });
      if (fields.assetId) next.mouthOpenAssetId = fields.assetId;
      if (fields.visualSource) next.mouthOpenVisualSource = fields.visualSource;
    }
    return this.replaceCharacter(project, next);
  }

  setDefaultTransform(
    project: Project,
    characterId: string,
    defaultScale: number,
    defaultFlipX: boolean,
  ): Project {
    const character = this.character(project, characterId);
    if (
      character.defaultScale === defaultScale &&
      character.defaultFlipX === defaultFlipX
    ) {
      return project;
    }
    return this.replaceCharacter(project, {
      ...character,
      defaultScale,
      defaultFlipX,
    });
  }

  setTalkingHeadMotionIntensityPercent(
    project: Project,
    characterId: string,
    intensityPercent: number,
  ): Project {
    const character = this.character(project, characterId);
    const hasHeadMotion =
      (character.mode === 'composite' && Boolean(character.head)) ||
      (character.mode === 'adaptive-parts' &&
        Boolean(character.headMotionBinding?.partIds.length));
    const parsedIntensity = TalkingHeadMotionIntensityPercentSchema.safeParse(
      intensityPercent,
    );
    if (!hasHeadMotion || !parsedIntensity.success) {
      throw new CharacterServiceError(
        'INVALID_TALKING_HEAD_INTENSITY',
        'Talking head intensity requires a bound head and a whole percentage from 0 to 200.',
      );
    }
    if (character.talkingHeadMotionIntensityPercent === parsedIntensity.data) {
      return project;
    }
    return this.replaceCharacter(project, {
      ...character,
      talkingHeadMotionIntensityPercent: parsedIntensity.data,
    });
  }

  dimensionWarnings(
    project: Project,
    characterId: string,
  ): CharacterDimensionWarning[] {
    const character = this.expressionHostCharacter(project, characterId);
    const currentExpressions = character.expressions ?? [];
    if (!character.defaultExpressionId) return [];
    const defaultExpression = this.expression(
      character,
      character.defaultExpressionId,
    );
    if (!defaultExpression.assetId) return [];
    const baseline = this.imageAsset(project, defaultExpression.assetId);
    const candidates = [
      ...currentExpressions
        .filter((expression) => expression.id !== defaultExpression.id && expression.assetId)
        .map((expression) => ({
          expressionId: expression.id,
          assetId: expression.assetId!,
          label: `表情“${expression.name}”`,
        })),
      ...(character.mouthOpenAssetId
        ? [
            {
              assetId: character.mouthOpenAssetId,
              label: '张嘴图片',
            },
          ]
        : []),
    ];
    return candidates.flatMap((candidate) => {
      const asset = this.imageAsset(project, candidate.assetId);
      const widthDifferenceRatio =
        Math.abs(asset.width - baseline.width) / baseline.width;
      const heightDifferenceRatio =
        Math.abs(asset.height - baseline.height) / baseline.height;
      return widthDifferenceRatio > 0.3 || heightDifferenceRatio > 0.3
        ? [
            {
              ...candidate,
              baseline: {
                width: baseline.width,
                height: baseline.height,
              },
              candidate: { width: asset.width, height: asset.height },
              widthDifferenceRatio,
              heightDifferenceRatio,
            },
          ]
        : [];
    });
  }

  resolveAppearance(
    project: Project,
    characterId: string,
    expressionId: string | undefined,
    center: { x: number; y: number },
  ): ResolvedCharacterAppearance {
    const character = this.expressionHostCharacter(project, characterId);
    const targetExpressionId = expressionId ?? character.defaultExpressionId;
    if (!targetExpressionId && character.mode === 'adaptive-parts') {
      const rect = character.faceBinding?.anchorRect;
      return {
        characterId,
        expressionId: '',
        assetId: '',
        center: { ...center },
        width: rect?.width ?? 0,
        height: rect?.height ?? 0,
        scaleX: character.defaultFlipX
          ? -character.defaultScale
          : character.defaultScale,
        scaleY: character.defaultScale,
        flipX: character.defaultFlipX,
      };
    }
    const expression = this.expression(
      character,
      targetExpressionId ?? '',
    );
    const asset = resolveCharacterFaceSource(project, resolveExpressionVisualSource(expression));
    return {
      characterId,
      expressionId: expression.id,
      assetId: asset.assetId ?? '',
      center: { ...center },
      width: asset.width,
      height: asset.height,
      scaleX: character.defaultFlipX
        ? -character.defaultScale
        : character.defaultScale,
      scaleY: character.defaultScale,
      flipX: character.defaultFlipX,
    };
  }

  private compositeCharacter(
    project: Project,
    characterId: string,
  ): Extract<Character, { mode: 'composite' }> {
    const character = this.character(project, characterId);
    if (character.mode !== 'composite') {
      throw new CharacterServiceError(
        'COMPOSITE_CHARACTER_REQUIRED',
        `Character ${characterId} must be composite for this operation.`,
      );
    }
    return character;
  }

  private adaptivePartsCharacter(
    project: Project,
    characterId: string,
  ): AdaptivePartsCharacter {
    const character = this.character(project, characterId);
    if (character.mode !== 'adaptive-parts') {
      throw new CharacterServiceError(
        'ADAPTIVE_PARTS_CHARACTER_REQUIRED',
        `Character ${characterId} must use Adaptive Parts for this operation.`,
      );
    }
    return character;
  }

  private expressionHostCharacter(
    project: Project,
    characterId: string,
    options: { readonly requireFaceBinding?: boolean } = {},
  ): ExpressionCharacter | AdaptivePartsCharacter {
    const character = this.character(project, characterId);
    if (character.mode === 'adaptive-parts') {
      if (options.requireFaceBinding && !character.faceBinding) {
        throw new CharacterServiceError(
          'EXPRESSION_CHARACTER_REQUIRED',
          '请先为元件角色指定表情位置。',
        );
      }
      return character;
    }
    return character;
  }

  private validAdaptivePartsCharacter(
    project: Project,
    raw: unknown,
  ): AdaptivePartsCharacter {
    const parsed = AdaptivePartsCharacterSchema.safeParse(raw);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new CharacterServiceError(
        'INVALID_ADAPTIVE_PARTS_DEFINITION',
        `Adaptive Parts definition is invalid: ${details}`,
      );
    }
    const parts = parsed.data.parts.map((rawPart, index) => {
      const partResult = CharacterPartSchema.safeParse(rawPart);
      if (!partResult.success) {
        throw new CharacterServiceError(
          'INVALID_ADAPTIVE_PARTS_DEFINITION',
          `Adaptive Part ${index} is invalid: ${partResult.error.message}`,
        );
      }
      const part = partResult.data;
      const visualSource = resolveCharacterPartVisualSource(part);
      if (visualSource.kind === 'image') {
        const asset = this.imageAsset(project, visualSource.assetId);
        const expectedWidth = Math.round(
          visualSource.imageMapping.crop.width * visualSource.imageMapping.exportScale,
        );
        const expectedHeight = Math.round(
          visualSource.imageMapping.crop.height * visualSource.imageMapping.exportScale,
        );
        if (asset.width !== expectedWidth || asset.height !== expectedHeight) {
          throw new CharacterServiceError(
            'INVALID_ADAPTIVE_PARTS_DEFINITION',
            `Adaptive Part ${part.partId} crop mapping expects ${expectedWidth}×${expectedHeight}, but asset ${asset.id} is ${asset.width}×${asset.height}.`,
          );
        }
      } else {
        const definition = project.animations.find(
          (candidate) => candidate.id === visualSource.animationId,
        );
        if (
          !definition ||
          !isFlaGraphicDefinition(definition) ||
          (!definition.structure && !visualSource.nodePath)
        ) {
          throw new CharacterServiceError(
            'INVALID_ADAPTIVE_PARTS_DEFINITION',
            `Adaptive Part ${part.partId} references unknown or unstructured FLA Graphic Definition: ${visualSource.animationId}.`,
          );
        }
      }
      return {
        ...part,
        sourceRestTransform: part.sourceRestTransform ?? part.restTransform,
        staticAdjustment:
          part.staticAdjustment ?? DEFAULT_CHARACTER_PART_STATIC_ADJUSTMENT,
      };
    });
    return { ...parsed.data, parts };
  }

  private clonePart(part: CharacterPart): CharacterPart {
    return cloneCharacterPart(part);
  }

  private definitionOf(
    character: Extract<Character, { mode: 'composite' }>,
  ): CompositeCharacterDefinition {
    return {
      bodyAssetId: character.bodyAssetId,
      bodyPlacement: { ...character.bodyPlacement },
      facePlacement: { ...character.facePlacement },
      ...(character.head ? { head: this.cloneHead(character.head) } : {}),
      expressionAssets: character.expressions.map((expression) => ({
        expressionId: expression.id,
        assetId: expression.assetId,
        ...(expression.visualSource ? { visualSource: { ...expression.visualSource } } : {}),
      })),
      mouthOpenAssetId: character.mouthOpenAssetId ?? null,
      ...(character.mouthOpenVisualSource ? { mouthOpenVisualSource: { ...character.mouthOpenVisualSource } } : {}),
    };
  }

  private validFacePlacement(raw: FacePlacement): FacePlacement {
    const parsed = FacePlacementSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CharacterServiceError(
        'INVALID_FACE_PLACEMENT',
        'Face Placement must contain finite offsets and a positive scale.',
      );
    }
    return { ...parsed.data };
  }

  private validBodyPlacement(raw: BodyPlacement): BodyPlacement {
    const parsed = BodyPlacementSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CharacterServiceError(
        'INVALID_BODY_PLACEMENT',
        'Body Placement must contain finite offsets and a bounded positive scale.',
      );
    }
    return { ...parsed.data };
  }

  private validHead(project: Project, raw: CharacterHead): CharacterHead {
    const parsed = CharacterHeadSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CharacterServiceError(
        'INVALID_HEAD',
        'Head must contain an image asset, finite Character-local placement, and finite Character-local pivot.',
      );
    }
    const asset = this.imageAsset(project, parsed.data.assetId);
    return {
      assetId: asset.id,
      placement: { ...parsed.data.placement },
      pivot: { ...parsed.data.pivot },
    };
  }

  private cloneHead(head: CharacterHead): CharacterHead {
    return {
      assetId: head.assetId,
      placement: { ...head.placement },
      pivot: { ...head.pivot },
    };
  }

  private resolveExpressionAssets(
    project: Project,
    character: Extract<Character, { mode: 'composite' }>,
    updates: readonly CharacterExpressionAssetUpdate[],
  ): CharacterExpression[] {
    if (updates.length !== character.expressions.length) {
      throw new CharacterServiceError(
        'EXPRESSION_SET_MISMATCH',
        'A composite Character update must provide exactly one asset for every Expression.',
      );
    }
    const byExpressionId = new Map<string, Pick<CharacterExpression, 'assetId' | 'visualSource'>>();
    for (const update of updates) {
      if (byExpressionId.has(update.expressionId)) {
        throw new CharacterServiceError(
          'EXPRESSION_SET_MISMATCH',
          `Expression ${update.expressionId} was supplied more than once.`,
        );
      }
      const expression = this.expression(character, update.expressionId);
      byExpressionId.set(
        expression.id,
        this.faceFields(project, update),
      );
    }
    if (
      character.expressions.some(
        (expression) => !byExpressionId.has(expression.id),
      )
    ) {
      throw new CharacterServiceError(
        'EXPRESSION_SET_MISMATCH',
        'A composite Character update must preserve every Expression identity.',
      );
    }
    return character.expressions.map(expression => withExpressionArtwork(expression, byExpressionId.get(expression.id)!));
  }

  private sameCompositeDefinition(
    current: Extract<Character, { mode: 'composite' }>,
    next: Extract<Character, { mode: 'composite' }>,
  ): boolean {
    return (
      current.bodyAssetId === next.bodyAssetId &&
      current.bodyPlacement.offsetX === next.bodyPlacement.offsetX &&
      current.bodyPlacement.offsetY === next.bodyPlacement.offsetY &&
      current.bodyPlacement.scale === next.bodyPlacement.scale &&
      current.facePlacement.offsetX === next.facePlacement.offsetX &&
      current.facePlacement.offsetY === next.facePlacement.offsetY &&
      current.facePlacement.scale === next.facePlacement.scale &&
      current.facePlacement.rotationDeg ===
        next.facePlacement.rotationDeg &&
      current.facePlacement.flipX === next.facePlacement.flipX &&
      JSON.stringify(current.head ?? null) ===
        JSON.stringify(next.head ?? null) &&
      JSON.stringify(current.mouthOpenVisualSource) === JSON.stringify(next.mouthOpenVisualSource) &&
      current.baseAssetId === next.baseAssetId &&
      (current.mouthOpenAssetId ?? null) ===
        (next.mouthOpenAssetId ?? null) &&
      current.expressions.length === next.expressions.length &&
      current.expressions.every(
        (expression, index) =>
          expression.id === next.expressions[index]!.id &&
          expression.name === next.expressions[index]!.name &&
          expression.assetId === next.expressions[index]!.assetId &&
          JSON.stringify(expression.visualSource) === JSON.stringify(next.expressions[index]!.visualSource),
      )
    );
  }

  private replaceCharacter(
    project: Project,
    replacement: Character,
  ): Project {
    if (replacement.mode !== 'adaptive-parts' && replacement.baseAssetId === undefined) {
      replacement = { ...replacement };
      delete replacement.baseAssetId;
    }
    const current = project.characters.find(
      (character) => character.id === replacement.id,
    );
    if (current && JSON.stringify(current) === JSON.stringify(replacement)) {
      return project;
    }
    return this.finish(project, {
      ...project,
      characters: project.characters.map((character) =>
        character.id === replacement.id ? replacement : character,
      ),
    });
  }

  private finish(project: Project, next: Project): Project {
    return ProjectSchema.parse({
      ...next,
      updatedAt: this.now().toISOString(),
      createdAt: project.createdAt,
    });
  }

  private character(project: Project, characterId: string): Character {
    const character = project.characters.find(
      (candidate) => candidate.id === characterId,
    );
    if (!character) {
      throw new CharacterServiceError(
        'CHARACTER_NOT_FOUND',
        `找不到角色：${characterId}`,
      );
    }
    return character;
  }

  private expression(
    character: ExpressionCharacter | AdaptivePartsCharacter,
    expressionId: string,
  ): CharacterExpression {
    const expression = (character.expressions ?? []).find(
      (candidate) => candidate.id === expressionId,
    );
    if (!expression) {
      throw new CharacterServiceError(
        'EXPRESSION_NOT_FOUND',
        `角色“${character.name}”中找不到表情：${expressionId}`,
      );
    }
    return expression;
  }

  private imageAsset(project: Project, assetId: string): ImageAsset {
    const asset = project.assets.find((candidate) => candidate.id === assetId);
    if (!asset || asset.kind !== 'image') {
      throw new CharacterServiceError(
        'IMAGE_ASSET_REQUIRED',
        `角色表情和张嘴图必须引用项目内图片素材：${assetId}`,
      );
    }
    return asset;
  }

  private faceFields(project: Project, source: { assetId?: string; visualSource?: CharacterFaceGraphicSource }): Pick<CharacterExpression, 'assetId' | 'visualSource'> {
    if (source.visualSource && !source.assetId) {
      resolveCharacterFaceSource(project, source.visualSource);
      return { visualSource: { ...source.visualSource } };
    }
    if (source.assetId && !source.visualSource) return { assetId: this.imageAsset(project, source.assetId).id };
    throw new CharacterServiceError('IMAGE_ASSET_REQUIRED', 'Expression requires exactly one image or Graphic source.');
  }

  private assertUniqueExpressionNames(
    expressions: readonly { name: string }[],
  ): void {
    const seen = new Set<string>();
    for (const expression of expressions) {
      const name = expression.name.trim();
      const normalized = normalizedName(name);
      if (seen.has(normalized)) {
        throw new CharacterServiceError(
          'DUPLICATE_EXPRESSION_NAME',
          `表情名称“${name}”已存在。`,
        );
      }
      seen.add(normalized);
    }
  }
}
