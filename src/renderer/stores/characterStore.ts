import {
  CharacterService,
  type CharacterAssetClaim,
  type CharacterExpressionAssetUpdate,
  type CharacterExpressionDraft,
  type CharacterActionDraft,
  type AdaptivePartUpdate,
  type AdaptivePartsCharacterDefinition,
  type CompositeCharacterDefinition,
  type CompositeCharacterUpdate,
  type CreateAdaptivePartsCharacterInput,
  type CreateCharacterInput,
  type CreateCompositeCharacterInput,
  type FacePlacement,
  type Project,
  type CharacterFaceSource,
} from '../../domain';
import {
  EditorProjectStore,
  editorProjectStore,
  type EditorProjectSnapshot,
} from './EditorProjectStore';

export class CharacterStoreStaleError extends Error {
  constructor(message = 'Character command target became stale before commit.') {
    super(message);
    this.name = 'CharacterStoreStaleError';
  }
}

interface AdaptivePartsDraftBinding {
  snapshot: EditorProjectSnapshot;
  projectInstanceId: number;
  projectJson: string;
}

export class CharacterStore {
  private readonly adaptivePartsDraftBindings = new WeakMap<
    AdaptivePartsCharacterDefinition,
    AdaptivePartsDraftBinding
  >();

  constructor(
    private readonly editorStore: EditorProjectStore,
    private readonly service: CharacterService,
  ) {}

  createVoiceProfile(characterId: string, draft: Parameters<CharacterService['createVoiceProfile']>[2], expected: EditorProjectSnapshot): Project {
    return this.apply(project => this.service.createVoiceProfile(project, characterId, draft), '新增声音配置', expected);
  }
  updateVoiceProfile(characterId: string, profileId: string, draft: Parameters<CharacterService['updateVoiceProfile']>[3], expected: EditorProjectSnapshot): Project {
    return this.apply(project => this.service.updateVoiceProfile(project, characterId, profileId, draft), '修改声音配置', expected);
  }
  setDefaultSpeechPerformance(characterId: string, performance: Parameters<CharacterService['setDefaultSpeechPerformance']>[2], expected: EditorProjectSnapshot): Project {
    return this.apply(project => this.service.setDefaultSpeechPerformance(project, characterId, performance), '设置默认说话演法', expected);
  }
  setDefaultVoiceProfile(characterId: string, profileId: string, expected: EditorProjectSnapshot): Project {
    return this.apply(project => this.service.setDefaultVoiceProfile(project, characterId, profileId), '设置默认声音', expected);
  }
  setThoughtVoiceProfile(characterId: string, profileId: string | null, expected: EditorProjectSnapshot): Project {
    return this.apply(project => this.service.setThoughtVoiceProfile(project, characterId, profileId), '设置心声配置', expected);
  }

  create(input: CreateCharacterInput): Project {
    return this.apply(
      (project) => this.service.create(project, input),
      'Create character',
    );
  }

  createComposite(
    input: CreateCompositeCharacterInput,
    expectedSnapshot?: EditorProjectSnapshot,
  ): Project {
    return this.apply(
      (project) => this.service.createComposite(project, input),
      'Create composite character',
      expectedSnapshot,
    );
  }

  createAdaptiveParts(
    input: CreateAdaptivePartsCharacterInput,
    expectedSnapshot: EditorProjectSnapshot,
  ): Project {
    return this.apply(
      (project) => this.service.createAdaptiveParts(project, input),
      'Create Adaptive Parts character',
      expectedSnapshot,
    );
  }

  getAdaptivePartsDefinition(
    characterId: string,
  ): AdaptivePartsCharacterDefinition {
    const snapshot = this.requireSnapshot();
    const definition = this.service.getAdaptivePartsDefinition(
      snapshot.project,
      characterId,
    );
    const projectInstanceId = this.editorStore.getProjectInstanceId();
    if (projectInstanceId === null) throw new CharacterStoreStaleError();
    this.adaptivePartsDraftBindings.set(definition, {
      snapshot,
      projectInstanceId,
      projectJson: JSON.stringify(snapshot.project),
    });
    return definition;
  }

  applyAdaptivePartsDefinition(
    characterId: string,
    definition: AdaptivePartsCharacterDefinition,
  ): Project {
    const binding = this.requireCurrentAdaptivePartsDraft(definition);
    return this.apply(
      (project) =>
        this.service.applyAdaptivePartsDefinition(
          project,
          characterId,
          definition,
        ),
      'Apply Adaptive Parts definition',
      binding.snapshot,
      binding.projectInstanceId,
      binding.projectJson,
    );
  }

  /**
   * Apply an immutable assembly draft against the exact project snapshot that
   * the assembly session captured. Unlike get/apply draft bindings this also
   * supports the session's defensive deep clone while retaining stale guards.
   */
  applyAdaptivePartsDefinitionAtSnapshot(
    characterId: string,
    definition: AdaptivePartsCharacterDefinition,
    expectedSnapshot: EditorProjectSnapshot,
    expectedProjectInstanceId: number,
  ): Project {
    return this.apply(
      (project) =>
        this.service.applyAdaptivePartsDefinition(
          project,
          characterId,
          definition,
        ),
      'Apply Adaptive Parts definition',
      expectedSnapshot,
      expectedProjectInstanceId,
    );
  }

  updateAdaptivePart(
    characterId: string,
    partId: string,
    update: AdaptivePartUpdate,
  ): Project {
    return this.apply(
      (project) =>
        this.service.updateAdaptivePart(
          project,
          characterId,
          partId,
          update,
        ),
      'Update Adaptive Part',
    );
  }

  getCompositeDefinition(
    characterId: string,
  ): CompositeCharacterDefinition {
    const snapshot = this.requireSnapshot();
    return this.service.getCompositeDefinition(
      snapshot.project,
      characterId,
    );
  }

  applyCompositeDefinition(
    characterId: string,
    definition: CompositeCharacterDefinition,
    expectedSnapshot?: EditorProjectSnapshot,
  ): Project {
    return this.apply(
      (project) =>
        this.service.applyCompositeDefinition(
          project,
          characterId,
          definition,
        ),
      'Apply composite character',
      expectedSnapshot,
    );
  }

  applyCompositeUpdate(
    characterId: string,
    update: CompositeCharacterUpdate,
    expectedSnapshot?: EditorProjectSnapshot,
  ): Project {
    return this.apply(
      (project) =>
        this.service.applyCompositeUpdate(project, characterId, update),
      'Apply composite character',
      expectedSnapshot,
    );
  }

  replaceBodyAsset(
    characterId: string,
    bodyAssetId: string,
    expectedSnapshot?: EditorProjectSnapshot,
  ): Project {
    return this.apply(
      (project) =>
        this.service.replaceBodyAsset(project, characterId, bodyAssetId),
      'Replace character Body',
      expectedSnapshot,
    );
  }

  setFacePlacement(
    characterId: string,
    facePlacement: FacePlacement,
    expectedSnapshot?: EditorProjectSnapshot,
  ): Project {
    return this.apply(
      (project) =>
        this.service.setFacePlacement(project, characterId, facePlacement),
      'Set character Face Placement',
      expectedSnapshot,
    );
  }

  setCompositeExpressionAssets(
    characterId: string,
    expressionAssets: readonly CharacterExpressionAssetUpdate[],
    expectedSnapshot?: EditorProjectSnapshot,
  ): Project {
    return this.apply(
      (project) =>
        this.service.setCompositeExpressionAssets(
          project,
          characterId,
          expressionAssets,
        ),
      'Update character Expressions',
      expectedSnapshot,
    );
  }

  setCompositeMouthOpenAsset(
    characterId: string,
    mouthOpenAssetId: string | null,
    expectedSnapshot?: EditorProjectSnapshot,
  ): Project {
    return this.apply(
      (project) =>
        this.service.setCompositeMouthOpenAsset(
          project,
          characterId,
          mouthOpenAssetId,
        ),
      'Update character Mouth image',
      expectedSnapshot,
    );
  }

  renameCharacter(characterId: string, name: string): Project {
    return this.apply(
      (project) =>
        this.service.renameCharacter(project, characterId, name),
      'Rename character',
    );
  }

  deleteCharacter(characterId: string): Project {
    return this.apply(
      (project) => this.service.deleteCharacter(project, characterId),
      'Delete character',
    );
  }

  claimCharacterAssets(characterId: string, claim: CharacterAssetClaim, expectedSnapshot: EditorProjectSnapshot): Project {
    return this.apply(
      (project) => this.service.claimCharacterAssets(project, characterId, claim),
      '批量绑定角色素材',
      expectedSnapshot,
    );
  }

  addExpression(
    characterId: string,
    draft: CharacterExpressionDraft,
  ): Project {
    return this.apply(
      (project) => this.service.addExpression(project, characterId, draft),
      'Add expression',
    );
  }

  setExpressionFlipX(characterId: string, expressionId: string, flipX: boolean): Project {
    return this.apply(project => this.service.setExpressionFlipX(project, characterId, expressionId, flipX), '水平翻转单张表情');
  }

  renameExpression(
    characterId: string,
    expressionId: string,
    name: string,
  ): Project {
    return this.apply(
      (project) =>
        this.service.renameExpression(
          project,
          characterId,
          expressionId,
          name,
        ),
      'Rename expression',
    );
  }

  setExpressionAsset(
    characterId: string,
    expressionId: string,
    assetId: string,
  ): Project {
    return this.apply(
      (project) =>
        this.service.setExpressionAsset(
          project,
          characterId,
          expressionId,
          assetId,
        ),
      'Change expression image',
    );
  }

  setExpressionVisualSource(characterId: string, expressionId: string, source: CharacterFaceSource): Project {
    return this.apply(project => this.service.setExpressionVisualSource(project, characterId, expressionId, source), 'Change expression source');
  }

  setTalkingAnimation(characterId: string, animationId: string | null, playback?: Parameters<CharacterService['setTalkingAnimation']>[3]): Project {
    return this.apply(project => this.service.setTalkingAnimation(project, characterId, animationId, playback), 'Change talking animation');
  }

  setExpressionTalkingAnimation(characterId: string, expressionId: string, animationId: string | null,
    playback?: Parameters<CharacterService['setExpressionTalkingAnimation']>[4]): Project {
    return this.apply(project => this.service.setExpressionTalkingAnimation(project, characterId, expressionId, animationId, playback), '设置表情说话来源');
  }

  setNativeFaceFrameOffset(characterId: string, actionId: string,
    input: Parameters<CharacterService['setNativeFaceFrameOffset']>[3], expected: EditorProjectSnapshot): Project {
    return this.apply(project => this.service.setNativeFaceFrameOffset(project, characterId, actionId, input), '单动作画格校准', expected);
  }

  setAction(characterId: string, draft: CharacterActionDraft): Project {
    return this.apply(project => this.service.setAction(project, characterId, draft), 'Save character action');
  }

  removeAction(characterId: string, actionId: string): Project {
    return this.apply(project => this.service.removeAction(project, characterId, actionId), 'Delete character action');
  }

  setMouthOpenVisualSource(characterId: string, source: CharacterFaceSource | null): Project {
    return this.apply(project => this.service.setMouthOpenVisualSource(project, characterId, source), 'Change mouth source');
  }

  removeExpression(
    characterId: string,
    expressionId: string,
  ): Project {
    return this.apply(
      (project) =>
        this.service.removeExpression(project, characterId, expressionId),
      'Delete expression',
    );
  }

  setDefaultExpression(
    characterId: string,
    expressionId: string,
  ): Project {
    return this.apply(
      (project) =>
        this.service.setDefaultExpression(
          project,
          characterId,
          expressionId,
        ),
      'Set default expression',
    );
  }

  clearDefaultExpression(characterId: string): Project {
    return this.apply(
      (project) => this.service.clearDefaultExpression(project, characterId),
      'Restore original default face',
    );
  }

  setAdaptivePartsFaceBinding(
    characterId: string,
    input: Parameters<CharacterService['setAdaptivePartsFaceBinding']>[2],
  ): Project {
    return this.apply(
      (project) =>
        this.service.setAdaptivePartsFaceBinding(project, characterId, input),
      input ? 'Set face expression slot' : 'Clear face expression slot',
    );
  }

  updateAdaptivePartsFacePlacement(
    characterId: string,
    placement: Parameters<CharacterService['updateAdaptivePartsFacePlacement']>[2],
  ): Project {
    return this.apply(
      (project) =>
        this.service.updateAdaptivePartsFacePlacement(project, characterId, placement),
      'Update face placement',
    );
  }

  setAdaptivePartsHeadMotionBinding(
    characterId: string,
    partIds: readonly string[] | null,
  ): Project {
    return this.apply(
      (project) =>
        this.service.setAdaptivePartsHeadMotionBinding(project, characterId, partIds),
      'Update head motion parts',
    );
  }

  setMouthOpenAsset(
    characterId: string,
    assetId: string | null,
  ): Project {
    return this.apply(
      (project) =>
        this.service.setMouthOpenAsset(project, characterId, assetId),
      'Change mouth-open image',
    );
  }

  setDefaultTransform(
    characterId: string,
    scale: number,
    flipX: boolean,
  ): Project {
    return this.apply(
      (project) =>
        this.service.setDefaultTransform(
          project,
          characterId,
          scale,
          flipX,
        ),
      'Change character transform',
    );
  }

  setTalkingHeadMotionIntensityPercent(
    characterId: string,
    intensityPercent: number,
  ): Project {
    return this.apply(
      (project) =>
        this.service.setTalkingHeadMotionIntensityPercent(
          project,
          characterId,
          intensityPercent,
        ),
      'Change character talking head intensity',
    );
  }

  dimensionWarnings(characterId: string) {
    const snapshot = this.editorStore.getSnapshot();
    if (!snapshot) return [];
    return this.service.dimensionWarnings(snapshot.project, characterId);
  }

  private apply(
    mutation: (project: Project) => Project,
    label: string,
    expectedSnapshot?: EditorProjectSnapshot,
    expectedProjectInstanceId?: number,
    expectedProjectJson?: string,
  ): Project {
    const snapshot = this.requireSnapshot();
    const projectInstanceId = this.editorStore.getProjectInstanceId();
    return this.editorStore.editProject(mutation, {
      label,
      noProjectMessage: '请先打开项目。',
      guard: {
        snapshot: expectedSnapshot ?? snapshot,
        ...(expectedSnapshot
          ? expectedProjectInstanceId !== undefined
            ? { projectInstanceId: expectedProjectInstanceId }
            : {}
          : { projectInstanceId }),
        ...(expectedProjectJson !== undefined ? { projectJson: expectedProjectJson } : {}),
        onStale: () => new CharacterStoreStaleError(),
      },
    });
  }

  private requireCurrentAdaptivePartsDraft(
    definition: AdaptivePartsCharacterDefinition,
  ): AdaptivePartsDraftBinding {
    if (!definition || typeof definition !== 'object') {
      throw new CharacterStoreStaleError();
    }
    const binding = this.adaptivePartsDraftBindings.get(definition);
    if (!binding) throw new CharacterStoreStaleError();
    this.editorStore.assertSnapshotCurrent({
      snapshot: binding.snapshot,
      projectInstanceId: binding.projectInstanceId,
      projectJson: binding.projectJson,
      onStale: () => new CharacterStoreStaleError(),
    });
    return binding;
  }

  private requireSnapshot(): EditorProjectSnapshot {
    const snapshot = this.editorStore.getSnapshot();
    if (!snapshot) throw new Error('请先打开项目。');
    return snapshot;
  }
}

export const characterStore = new CharacterStore(
  editorProjectStore,
  new CharacterService(),
);
