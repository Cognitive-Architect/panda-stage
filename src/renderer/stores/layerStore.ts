import {
  LayerMotionService,
  LayerService,
  addNativeGraphicBlankKeyframe,
  addNativeGraphicLayer,
  addNativeGraphicNode,
  copyNativeGraphicFrame,
  createNativeGraphicDefinitionFromNodes,
  deleteNativeGraphicDefinition,
  duplicateNativeGraphicDefinition,
  duplicateNativeGraphicDefinitionForInstance,
  extendNativeGraphicExposure,
  groupNativeGraphicNodes,
  insertNativeGraphicExposureFrames,
  insertNativeGraphicKeyframeAt,
  moveNativeGraphicLayer,
  moveNativeGraphicNode,
  removeNativeGraphicExposureFrames,
  removeNativeGraphicLayer,
  removeNativeGraphicNode,
  replaceNativeGraphicNode,
  shortenNativeGraphicExposure,
  ungroupNativeGraphicNode,
  type AfterimageInput,
  type BackgroundTileInput,
  type ConvergingFlightInput,
  type DiffusionGhostInput,
  type CreateLayerInput,
  type AnimationPlaybackInput,
  type FlaEditableShapeRegion,
  type FlaGraphicTransformEasing,
  type FlaShapeTweenEasing,
  type FlaShapeTweenHintLocation,
  type FlaShapeVertexTarget,
  type GridArrayInput,
  type Layer,
  type LayerCurveMotionInput,
  type LayerAttachmentTarget,
  type LayerDisplayTransformPatch,
  type LayerOrderAction,
  type LayerTransformInput,
  type NativeGraphicNodeSource,
  type OrbitFlightInput,
  type PathArrayInput,
  type PinWarpMeshDensity,
  type PinWarpPoint,
  type Point,
  type Project,
  type RadialArrayInput,
  type RadialBurstInput,
  type SetParentKeyOptions,
} from '../../domain';
import { placeLayerWithOptions, type LayerPlacementOptions } from '../../domain/services/LayerPlacementService';
import type { AffineMatrix2D } from '../../shared/affine-matrix';
import {
  EditorProjectStore,
  editorProjectStore,
} from './EditorProjectStore';
import { selectionStore } from './selectionStore';
import { shotStore } from './shotStore';

export interface CurrentShotSelection {
  getCurrentShotId: () => string | null;
}

export interface LayerSelection {
  select: (layerId: string) => void;
}

const noopLayerSelection: LayerSelection = {
  select: () => undefined,
};

const NO_PROJECT_MESSAGE = '请先打开项目。';
const NO_SHOT_MESSAGE = '请先打开项目并选择镜头。';

export class LayerStore {
  private readonly motionService: LayerMotionService;
  private clipboard: { project: Project; shotId: string; layerId: string; timeMs: number; instance: number | null } | null = null;

  constructor(
    private readonly editorStore: EditorProjectStore,
    private readonly shotSelection: CurrentShotSelection,
    private readonly service = new LayerService({
      ownsValidatedSnapshot: editorStore.ownsValidatedSnapshot,
    }),
    private readonly layerSelection: LayerSelection = noopLayerSelection,
  ) {
    this.motionService = new LayerMotionService({ ownsValidatedSnapshot: editorStore.ownsValidatedSnapshot });
  }

  createControl(): Layer {
    return this.commitCreatedLayer((project, shotId) => this.service.createControl(project, shotId), 'Create layer', true);
  }

  createFromAsset(input: CreateLayerInput): Layer {
    if ('assetId' in input && input.assetId) {
      this.editorStore.assertAssetNotDeleting(input.assetId);
    }
    return this.commitCreatedLayer((project, shotId) => this.service.createFromAsset(project, shotId, input), 'Create layer', false);
  }

  createExplicitImage(assetId: string, position: Point): Layer {
    this.editorStore.assertAssetNotDeleting(assetId);
    return this.commitCreatedLayer((project, shotId) => this.service.createExplicitImage(project, shotId, assetId, position),
      '放入普通图片', false);
  }

  createAdaptiveCharacter(characterId: string, position: Point): Layer {
    return this.commitCreatedLayer(
      (project, shotId) => this.service.createFromAdaptiveCharacter(project, shotId, characterId, position),
      'Create layer',
      false,
    );
  }

  placeCharacter(characterId: string, options: LayerPlacementOptions): Layer {
    return this.commitCreatedLayer((project, shotId) => placeLayerWithOptions(project, shotId,
      { kind: 'character', characterId }, options, assetId => this.editorStore.assertAssetNotDeleting(assetId), this.service),
    '放入角色', false);
  }

  setBackground(layerId: string): Project {
    return this.editShot((project, shotId) => this.service.setBackground(project, shotId, layerId), 'Set shot background');
  }

  clearBackground(): Project {
    return this.editShot((project, shotId) => this.service.clearBackground(project, shotId), 'Clear shot background');
  }

  fillBackground(): Project {
    return this.editShot((project, shotId) => this.service.fillBackground(project, shotId), 'Fill shot background');
  }

  updatePosition(layerId: string, position: Point): Project {
    return this.editShot((project, shotId) => this.service.updatePosition(project, shotId, layerId, position), 'Move layer');
  }

  updateAnimationPlayback(layerId: string, input: AnimationPlaybackInput): Project {
    return this.editShot((project, shotId) => this.service.updateAnimationPlayback(project, shotId, layerId, input), 'Edit animation playback');
  }

  applySourceLoop(layerId: string, input: Parameters<LayerService['applySourceLoop']>[3]): string | undefined {
    return this.editShotWithResult((project, shotId) => {
      const result = this.service.applySourceLoop(project, shotId, layerId, input);
      return { project: result.project, value: result.stoppedAt };
    }, '设置动画循环范围');
  }

  duplicateAnimationLayer(layerId: string): Layer {
    return this.commitCreatedLayer(
      (project, shotId) => this.service.duplicateAnimationLayer(project, shotId, layerId),
      'Duplicate animation layer',
      false,
    );
  }

  duplicateAnimationLayerGrid(layerId: string, input: GridArrayInput): readonly Layer[] {
    return this.editShotLayers((project, shotId) => this.service.duplicateAnimationLayerGrid(project, shotId, layerId, input), '排兵布阵');
  }

  duplicateAnimationLayerRadial(layerId: string, input: RadialArrayInput): readonly Layer[] {
    return this.editShotLayers((project, shotId) => this.service.duplicateAnimationLayerRadial(project, shotId, layerId, input), '径向阵列');
  }

  duplicateAnimationLayerAlongPath(layerId: string, input: PathArrayInput): readonly Layer[] {
    return this.editShotLayers((project, shotId) => this.service.duplicateAnimationLayerAlongPath(project, shotId, layerId, input), '沿路径阵列');
  }

  previewStaticArray(layerId: string, draft:
    | { readonly mode: 'grid'; readonly input: GridArrayInput }
    | { readonly mode: 'radial'; readonly input: RadialArrayInput }
    | { readonly mode: 'path'; readonly input: PathArrayInput },
  ): Project {
    const { project, shotId } = this.context();
    switch (draft.mode) {
      case 'grid': return this.service.duplicateAnimationLayerGrid(project, shotId, layerId, draft.input).project;
      case 'radial': return this.service.duplicateAnimationLayerRadial(project, shotId, layerId, draft.input).project;
      case 'path': return this.service.duplicateAnimationLayerAlongPath(project, shotId, layerId, draft.input).project;
    }
  }

  previewBackgroundTiles(layerId: string, input: BackgroundTileInput): Project {
    const { project, shotId } = this.context();
    return this.service.generateBackgroundTiles(project, shotId, layerId, input).project;
  }

  planBackgroundTiles(layerId: string, input: BackgroundTileInput) {
    const { project, shotId } = this.context();
    return this.service.planBackgroundTiles(project, shotId, layerId, input);
  }

  generateBackgroundTiles(layerId: string, input: BackgroundTileInput): readonly Layer[] {
    return this.editShotLayers((project, shotId) => this.service.generateBackgroundTiles(project, shotId, layerId, input), '背景铺排 / 循环');
  }

  generateOrbitFlight(layerId: string, input: OrbitFlightInput): readonly Layer[] {
    return this.editShotLayers((project, shotId) => this.service.generateOrbitFlight(project, shotId, layerId, input), '环绕飞行');
  }

  generateConvergingFlight(layerId: string, input: ConvergingFlightInput): readonly Layer[] {
    return this.editShotLayers((project, shotId) => this.service.generateConvergingFlight(project, shotId, layerId, input), '万剑归宗');
  }

  generateDiffusionGhosts(layerId: string, input: DiffusionGhostInput): readonly Layer[] {
    return this.editShotLayers((project, shotId) => this.service.generateDiffusionGhosts(project, shotId, layerId, input), '扩散虚影');
  }

  generateAfterimages(layerId: string, input: AfterimageInput): readonly Layer[] {
    return this.editShotLayers((project, shotId) => this.service.generateAfterimages(project, shotId, layerId, input), '生成位置残影');
  }

  generateRadialBurst(layerId: string, input: RadialBurstInput): readonly Layer[] {
    return this.editShotLayers((project, shotId) => this.service.generateRadialBurst(project, shotId, layerId, input), '生成径向爆炸');
  }

  applyCurveMotion(layerId: string, input: Omit<LayerCurveMotionInput, 'shotId' | 'layerId'>): Project {
    return this.editShot((project, shotId) => this.motionService.applyCurveMotion(project, { ...input, shotId, layerId }), '生成曲线运动');
  }

  copyLayer(layerId: string, timeMs: number): void {
    const { project, shotId } = this.context();
    const shot = project.shots.find(({ id }) => id === shotId);
    const layer = shot?.layers.find(({ id }) => id === layerId);
    if (!layer || layer.locked || shot?.backgroundLayerId === layerId) return;
    this.clipboard = { project, shotId, layerId, timeMs, instance: this.editorStore.getProjectInstanceId() };
  }

  hasLayerClipboard(): boolean {
    return !!this.clipboard && this.clipboard.instance === this.editorStore.getProjectInstanceId();
  }

  pasteLayer(): void {
    const source = this.clipboard;
    if (!source || !this.hasLayerClipboard()) return;
    this.commitCreatedLayer(
      (project, shotId) => this.service.duplicateLayer(project, source.shotId, source.layerId, shotId, source.timeMs, source.project),
      '粘贴图层',
      true,
    );
  }

  setLocked(layerId: string, locked: boolean): Project {
    return this.editShot(
      (project, shotId) => this.service.setLocked(project, shotId, layerId, locked),
      locked ? 'Lock layer' : 'Unlock layer',
    );
  }

  previewTransform(layerId: string, input: LayerTransformInput): Project {
    const { project, shotId } = this.context();
    return this.service.updateTransform(project, shotId, layerId, input);
  }

  updateTransform(layerId: string, input: LayerTransformInput): Project {
    return this.editShot((project, shotId) => this.service.updateTransform(project, shotId, layerId, input), 'Transform layer');
  }

  previewMotionTransform(
    layerId: string,
    timeMs: number,
    autoKey: boolean,
    patch: LayerDisplayTransformPatch,
    appearance?: Partial<Pick<Layer, 'opacity' | 'flipX'>>,
  ): Project {
    const { project, shotId } = this.context();
    return this.computeMotionTransform(project, shotId, layerId, timeMs, autoKey, patch, appearance);
  }

  applyMotionTransform(
    layerId: string,
    timeMs: number,
    autoKey: boolean,
    patch: LayerDisplayTransformPatch,
    appearance?: Partial<Pick<Layer, 'opacity' | 'flipX'>>,
  ): Project {
    return this.editShot(
      (project, shotId) => this.computeMotionTransform(project, shotId, layerId, timeMs, autoKey, patch, appearance),
      autoKey ? '记录图层动作关键帧' : '修改图层变换',
    );
  }

  updateFlaGraphicInstanceTransform(
    layerId: string,
    frameOrdinal: number,
    nodePath: readonly string[],
    localTransform: AffineMatrix2D,
  ): Project {
    return this.editShot(
      (project, shotId) => this.service.updateFlaGraphicInstanceTransform(project, shotId, layerId, frameOrdinal, nodePath, localTransform),
      'Edit Graphic instance',
    );
  }

  updateFlaGraphicSharedDefinitionTransform(
    layerId: string,
    frameOrdinal: number,
    nodePath: readonly string[],
    localTransform: AffineMatrix2D,
  ): Project {
    return this.editShot(
      (project, shotId) => this.service.updateFlaGraphicSharedDefinitionTransform(project, shotId, layerId, frameOrdinal, nodePath, localTransform),
      '编辑共享元件',
    );
  }

  updateFlaGraphicInstanceText(
    layerId: string,
    frameOrdinal: number,
    nodePath: readonly string[],
    characters: string,
  ): Project {
    return this.editShot(
      (project, shotId) => this.service.updateFlaGraphicInstanceText(project, shotId, layerId, frameOrdinal, nodePath, characters),
      '替换文字',
    );
  }

  setFlaGraphicNodeIdentityAlias(
    layerId: string,
    frameOrdinal: number,
    nodePath: readonly string[],
    aliasId?: string,
  ): Project {
    return this.editShot(
      (project, shotId) => this.service.setFlaGraphicNodeIdentityAlias(project, shotId, layerId, frameOrdinal, nodePath, aliasId),
      '建立节点关联',
    );
  }

  clearFlaGraphicNodeIdentityAlias(layerId: string, frameOrdinal: number, nodePath: readonly string[]): Project {
    return this.editShot(
      (project, shotId) => this.service.clearFlaGraphicNodeIdentityAlias(project, shotId, layerId, frameOrdinal, nodePath),
      '解除节点关联',
    );
  }

  /** Creates a reusable native Graphic Definition from 2+ staged editable nodes. */
  createNativeGraphicFromSelection(input: {
    readonly shotId: string;
    readonly layerId: string;
    readonly frameOrdinal: number;
    readonly nodePaths: readonly (readonly string[])[];
    readonly name?: string;
  }): { readonly animationId: string; readonly name: string } {
    return this.editProjectWithResult((project) => {
      const result = createNativeGraphicDefinitionFromNodes(project, { ...input, createId: () => crypto.randomUUID() });
      return { project: result.project, value: { animationId: result.animationId, name: result.name } };
    }, '创建原生元件');
  }

  duplicateNativeGraphicDefinition(animationId: string): { animationId: string; name: string } {
    return this.editProjectWithResult((project) => {
      const result = duplicateNativeGraphicDefinition(project, { animationId, createId: () => crypto.randomUUID() });
      return { project: result.project, value: { animationId: result.animationId, name: result.name } };
    }, '独立副本');
  }

  /**
   * One explicit "make this instance independent" step (#1506 / #1488 entry):
   * duplicate the shared Definition and re-point only the current instance
   * layer. One History entry; other instances keep the original Definition.
   */
  duplicateNativeGraphicDefinitionForInstance(input: {
    readonly animationId: string;
    readonly shotId: string;
    readonly layerId: string;
    readonly name?: string;
  }): { animationId: string; name: string } {
    return this.editProjectWithResult((project) => {
      const result = duplicateNativeGraphicDefinitionForInstance(project, { ...input, createId: () => crypto.randomUUID() });
      return { project: result.project, value: { animationId: result.animationId, name: result.name } };
    }, '独立此实例的元件副本');
  }

  deleteNativeGraphicDefinition(animationId: string): readonly { assetId: string; name: string }[] {
    return this.editProjectWithResult((project) => {
      const result = deleteNativeGraphicDefinition(project, { animationId });
      return { project: result.project, value: result.releasedAssets };
    }, '删除原生元件');
  }

  removeNativeGraphicNode(animationId: string, frameOrdinal: number, nodePath: readonly string[]): Project {
    return this.editProject((project) => removeNativeGraphicNode(project, { animationId, frameOrdinal, nodePath }), '删除元件节点');
  }

  moveNativeGraphicNode(animationId: string, frameOrdinal: number, nodePath: readonly string[], direction: 1 | -1): Project {
    return this.editProject((project) => moveNativeGraphicNode(project, { animationId, frameOrdinal, nodePath, direction }), '调整元件节点顺序');
  }

  addNativeGraphicNode(input: {
    readonly animationId: string;
    readonly frameOrdinal: number;
    readonly layerIndex?: number;
    readonly source: NativeGraphicNodeSource;
    readonly afterNodePath?: readonly string[];
  }): readonly string[] {
    return this.editProjectWithResult((project) => {
      const result = addNativeGraphicNode(project, { ...input, createId: () => crypto.randomUUID() });
      return { project: result.project, value: result.nodePath };
    }, '添加元件节点');
  }

  replaceNativeGraphicNode(input: {
    readonly animationId: string;
    readonly frameOrdinal: number;
    readonly nodePath: readonly string[];
    readonly source: NativeGraphicNodeSource;
  }): Project {
    return this.editProject((project) => replaceNativeGraphicNode(project, input), '替换元件节点内容');
  }

  /** Inserts a blank native exposure keyframe; one History entry. */
  addNativeGraphicBlankKeyframe(animationId: string, frameOrdinal: number): number {
    return this.editProjectWithResult((project) => {
      const result = addNativeGraphicBlankKeyframe(project, { animationId, frameOrdinal });
      return { project: result.project, value: result.frameOrdinal };
    }, '插入空白关键帧');
  }

  /** Appends a copy of the displayed native frame; one History entry. */
  copyNativeGraphicFrame(animationId: string, sourceFrameOrdinal: number): number {
    return this.editProjectWithResult((project) => {
      const result = copyNativeGraphicFrame(project, { animationId, sourceFrameOrdinal, createId: () => crypto.randomUUID() });
      return { project: result.project, value: result.frameOrdinal };
    }, '复制元件帧');
  }

  /** Extends native exposure with held cells; one History entry. */
  extendNativeGraphicExposure(animationId: string, count = 1): number {
    return this.editProjectWithResult((project) => {
      const result = extendNativeGraphicExposure(project, { animationId, count });
      return { project: result.project, value: result.addedFrames };
    }, '延长曝光');
  }

  /** Removes trailing held native exposure cells; one History entry. */
  shortenNativeGraphicExposure(animationId: string, count = 1): number {
    return this.editProjectWithResult((project) => {
      const result = shortenNativeGraphicExposure(project, { animationId, count });
      return { project: result.project, value: result.removedFrames };
    }, '缩短曝光');
  }

  /** Inserts held native exposure cells after any ordinal (non-tail or tail); one History entry. */
  insertNativeGraphicExposureFrames(animationId: string, atOrdinal: number, count = 1): number {
    return this.editProjectWithResult((project) => {
      const result = insertNativeGraphicExposureFrames(project, { animationId, atOrdinal, count });
      return { project: result.project, value: result.addedFrames };
    }, '插入曝光帧');
  }

  /** Removes native exposure cells at any ordinal (non-tail or tail); one History entry. */
  removeNativeGraphicExposureFrames(
    animationId: string,
    startOrdinal: number,
    count = 1,
    allowDeleteAuthoredKeyframes = false,
  ): number {
    return this.editProjectWithResult((project) => {
      const result = removeNativeGraphicExposureFrames(project, {
        animationId,
        startOrdinal,
        count,
        allowDeleteAuthoredKeyframes,
      });
      return { project: result.project, value: result.removedFrames };
    }, allowDeleteAuthoredKeyframes ? '删除作者关键帧' : '缩短曝光');
  }

  /** Inserts or converts a copy/blank authored keyframe at `atOrdinal`; one History entry. */
  insertNativeGraphicKeyframeAt(
    animationId: string,
    atOrdinal: number,
    mode: 'copy' | 'blank' = 'copy',
  ): number {
    return this.editProjectWithResult((project) => {
      const result = insertNativeGraphicKeyframeAt(project, {
        animationId,
        atOrdinal,
        mode,
        createId: () => crypto.randomUUID(),
      });
      return { project: result.project, value: result.frameOrdinal };
    }, mode === 'copy' ? '插入复制关键帧' : '插入空白关键帧');
  }

  addNativeGraphicLayer(animationId: string, frameOrdinal: number, name?: string): Project {
    return this.editProject(
      (project) => addNativeGraphicLayer(project, { animationId, frameOrdinal, ...(name === undefined ? {} : { name }) }),
      '新增图层',
    );
  }

  removeNativeGraphicLayer(animationId: string, frameOrdinal: number, layerIndex: number): Project {
    return this.editProject((project) => removeNativeGraphicLayer(project, { animationId, frameOrdinal, layerIndex }), '删除图层');
  }

  moveNativeGraphicLayer(animationId: string, frameOrdinal: number, layerIndex: number, direction: 1 | -1): Project {
    return this.editProject((project) => moveNativeGraphicLayer(project, { animationId, frameOrdinal, layerIndex, direction }), '调整图层顺序');
  }

  groupNativeGraphicNodes(input: {
    readonly animationId: string;
    readonly frameOrdinal: number;
    readonly nodePaths: readonly (readonly string[])[];
    readonly name?: string;
  }): readonly string[] {
    return this.editProjectWithResult((project) => {
      const result = groupNativeGraphicNodes(project, { ...input, createId: () => crypto.randomUUID() });
      return { project: result.project, value: result.groupPath };
    }, '组合节点');
  }

  ungroupNativeGraphicNode(animationId: string, frameOrdinal: number, nodePath: readonly string[]): readonly (readonly string[])[] {
    return this.editProjectWithResult((project) => {
      const result = ungroupNativeGraphicNode(project, { animationId, frameOrdinal, nodePath });
      return { project: result.project, value: result.nodePaths };
    }, '解组节点');
  }

  extractFlaGraphicShapeRegion(input: {
    readonly layerId: string;
    readonly frameOrdinal: number;
    readonly nodePath: readonly string[];
    readonly regionRef: string;
    readonly mode: 'instance' | 'definition';
    readonly svgText?: string;
    readonly displayName?: string;
  }): {
    readonly project: Project;
    readonly extractedNodePath: readonly string[];
    readonly region: FlaEditableShapeRegion;
  } {
    return this.editShotWithResult((project, shotId) => {
      const result = this.service.extractFlaGraphicShapeRegion(project, { shotId, ...input });
      return { project: result.project, value: result };
    }, input.mode === 'definition' ? '提取共享区域' : '提取独立区域');
  }

  updateFlaGraphicShapeRegionFillColor(input: {
    readonly layerId: string;
    readonly frameOrdinal: number;
    readonly nodePath: readonly string[];
    readonly regionRef?: string;
    readonly mode: 'instance' | 'definition';
    readonly color: string;
    readonly opacity?: number;
    readonly svgText?: string;
    readonly internalTimeMs?: number;
  }): Project {
    return this.editShot((project, shotId) => this.service.updateFlaGraphicShapeRegionFillColor(project, { shotId, ...input }), '修改区域颜色');
  }

  updateFlaGraphicShapeRegionFillOpacity(input: {
    readonly layerId: string;
    readonly frameOrdinal: number;
    readonly nodePath: readonly string[];
    readonly regionRef?: string;
    readonly mode: 'instance' | 'definition';
    readonly opacity: number;
    readonly svgText?: string;
    readonly internalTimeMs?: number;
  }): Project {
    return this.editShot((project, shotId) => this.service.updateFlaGraphicShapeRegionFillOpacity(project, { shotId, ...input }), '修改区域透明度');
  }

  updateFlaGraphicShapeRegionStrokeWidth(input: {
    readonly layerId: string;
    readonly frameOrdinal: number;
    readonly nodePath: readonly string[];
    readonly regionRef?: string;
    readonly mode: 'instance' | 'definition';
    readonly lineWidth: number;
    readonly svgText?: string;
    readonly internalTimeMs?: number;
  }): Project {
    return this.editShot((project, shotId) => this.service.updateFlaGraphicShapeRegionStrokeWidth(project, { shotId, ...input }), '修改描边宽度');
  }

  moveFlaGraphicShapeRegionVertex(input: {
    readonly layerId: string;
    readonly frameOrdinal: number;
    readonly nodePath: readonly string[];
    readonly regionRef?: string;
    readonly mode: 'instance' | 'definition';
    readonly target: FlaShapeVertexTarget;
    readonly x: number;
    readonly y: number;
    readonly svgText?: string;
    readonly internalTimeMs?: number;
  }): Project {
    return this.editShot((project, shotId) => this.service.moveFlaGraphicShapeRegionVertex(project, { shotId, ...input }), '编辑路径顶点');
  }

  createFlaGraphicShapeTween(input: {
    readonly layerId: string;
    readonly frameOrdinal: number;
    readonly nodePath: readonly string[];
    readonly regionRef?: string;
    readonly mode: 'instance' | 'definition';
    readonly svgText?: string;
    readonly startTimeMs: number;
    readonly durationMs: number;
    readonly easing?: FlaShapeTweenEasing;
  }): Project {
    return this.editShot((project, shotId) => this.service.createFlaGraphicShapeTween(project, { shotId, ...input }), '创建形状补间');
  }

  updateFlaGraphicShapeTween(input: {
    readonly layerId: string;
    readonly tweenId: string;
    readonly pose?: 'from' | 'to';
    readonly region?: FlaEditableShapeRegion;
    readonly startTimeMs?: number;
    readonly endTimeMs?: number;
    readonly easing?: FlaShapeTweenEasing;
    readonly trajectory?: import('../../domain/models/flaShapeTween').FlaShapeTweenTrajectory | null;
  }): Project {
    return this.editShot((project, shotId) => this.service.updateFlaGraphicShapeTween(project, { shotId, ...input }), '修改形状补间');
  }

  deleteFlaGraphicShapeTween(input: { readonly layerId: string; readonly tweenId: string }): Project {
    return this.editShot((project, shotId) => this.service.deleteFlaGraphicShapeTween(project, { shotId, ...input }), '删除形状补间');
  }

  addFlaGraphicShapeTweenHint(input: {
    readonly layerId: string;
    readonly tweenId: string;
    readonly from: FlaShapeTweenHintLocation;
    readonly to: FlaShapeTweenHintLocation;
  }): Project {
    return this.editShot((project, shotId) => this.service.addFlaGraphicShapeTweenHint(project, { shotId, ...input }), '添加形状提示点');
  }

  updateFlaGraphicShapeTweenHint(input: {
    readonly layerId: string;
    readonly tweenId: string;
    readonly hintId: string;
    readonly from?: FlaShapeTweenHintLocation;
    readonly to?: FlaShapeTweenHintLocation;
  }): Project {
    return this.editShot((project, shotId) => this.service.updateFlaGraphicShapeTweenHint(project, { shotId, ...input }), '修改形状提示点');
  }

  removeFlaGraphicShapeTweenHint(input: { readonly layerId: string; readonly tweenId: string; readonly hintId: string }): Project {
    return this.editShot((project, shotId) => this.service.removeFlaGraphicShapeTweenHint(project, { shotId, ...input }), '删除形状提示点');
  }

  addFlaGraphicTimelineKeyframe(
    layerId: string,
    frameOrdinal: number,
    nodePath: readonly string[],
    timeMs: number,
    easing: FlaGraphicTransformEasing = 'linear',
  ): Project {
    return this.editShot(
      (project, shotId) => this.service.addFlaGraphicTimelineKeyframe(project, shotId, layerId, frameOrdinal, nodePath, timeMs, easing),
      '添加元件关键帧',
    );
  }

  updateFlaGraphicTimelineKeyframeTransform(
    layerId: string,
    frameOrdinal: number,
    nodePath: readonly string[],
    timeMs: number,
    localTransform: AffineMatrix2D,
  ): Project {
    return this.editShot(
      (project, shotId) => this.service.updateFlaGraphicTimelineKeyframeTransform(project, shotId, layerId, frameOrdinal, nodePath, timeMs, localTransform),
      '编辑元件关键帧',
    );
  }

  deleteFlaGraphicTimelineKeyframe(layerId: string, frameOrdinal: number, nodePath: readonly string[], timeMs: number): Project {
    return this.editShot(
      (project, shotId) => this.service.deleteFlaGraphicTimelineKeyframe(project, shotId, layerId, frameOrdinal, nodePath, timeMs),
      '删除元件关键帧',
    );
  }

  moveFlaGraphicTimelineKeyframe(
    layerId: string,
    frameOrdinal: number,
    nodePath: readonly string[],
    fromTimeMs: number,
    toTimeMs: number,
  ): Project {
    return this.editShot(
      (project, shotId) => this.service.moveFlaGraphicTimelineKeyframe(project, shotId, layerId, frameOrdinal, nodePath, fromTimeMs, toTimeMs),
      '移动元件关键帧',
    );
  }

  duplicateFlaGraphicTimelineKeyframe(
    layerId: string,
    frameOrdinal: number,
    nodePath: readonly string[],
    fromTimeMs: number,
    toTimeMs: number,
  ): Project {
    return this.editShot(
      (project, shotId) => this.service.duplicateFlaGraphicTimelineKeyframe(project, shotId, layerId, frameOrdinal, nodePath, fromTimeMs, toTimeMs),
      '复制元件关键帧',
    );
  }

  setFlaGraphicTimelineKeyframeEasing(
    layerId: string,
    frameOrdinal: number,
    nodePath: readonly string[],
    timeMs: number,
    easing: FlaGraphicTransformEasing,
  ): Project {
    return this.editShot(
      (project, shotId) => this.service.setFlaGraphicTimelineKeyframeEasing(project, shotId, layerId, frameOrdinal, nodePath, timeMs, easing),
      '修改元件补间曲线',
    );
  }

  toggleFlipX(layerId: string): Project {
    return this.editShot((project, shotId) => this.service.toggleFlipX(project, shotId, layerId), 'Flip layer');
  }

  setVisible(layerId: string, visible: boolean): void {
    this.editShot((project, shotId) => this.service.updateLayerAppearance(project, shotId, layerId, { visible }), '图层显隐');
  }

  holdMotion(layerId: string, fromTimeMs: number, toTimeMs: number): void {
    this.editShot((project, shotId) => this.motionService.holdMotion(project,
      { shotId, layerId, fromTimeMs, toTimeMs }), '暂停图层动作');
  }

  setVisibleAtTime(layerId: string, timeMs: number, visible: boolean): void {
    this.editShot((project, shotId) => this.service.setVisibilityAtTime(project, shotId, layerId, timeMs, visible),
      visible ? '从此帧显示' : '从此帧隐藏');
  }

  removeVisibilityEvent(layerId: string, eventId: string): void {
    this.editShot((project, shotId) => this.service.removeVisibilityEvent(project, shotId, layerId, eventId), '删除此帧显隐');
  }

  rename(layerId: string, name: string): void {
    this.editShot((project, shotId) => this.service.renameContentLayers(project, shotId, new Map([[layerId, name]])), '重命名图层');
  }

  reorder(layerId: string, action: LayerOrderAction | { toLayerId: string }): Project {
    return this.editShot((project, shotId) => this.service.reorder(project, shotId, layerId, action), 'Reorder layer');
  }

  deleteLayer(layerId: string, timeMs = 0): Project {
    return this.editShot((project, shotId) => this.service.deleteLayer(project, shotId, layerId, timeMs), 'Delete layer');
  }

  setCameraAttachment(layerId: string, attached: boolean): Project {
    return this.editShot((project, shotId) => this.service.setCameraAttachment(project, shotId, layerId, attached), '切换相机附着');
  }

  /** Sets or clears an author-level coverage mask (#1454); one undo step. */
  setMaskTargets(layerId: string, targetLayerIds: readonly string[] | null): Project {
    return this.editShot(
      (project, shotId) => this.service.setMaskTargets(project, shotId, layerId, targetLayerIds),
      targetLayerIds === null ? '解除图层遮罩' : '设置图层遮罩',
    );
  }

  /** Enables the bitmap pin-warp prototype on one Layer; one undo step. */
  bindPinWarp(layerId: string, timeMs: number): Project {
    return this.editShot((project, shotId) => this.service.bindPinWarp(project, shotId, layerId, timeMs), '启用控制点变形');
  }

  /** Removes the pin-warp data; the Layer draws un-warped again. One undo step. */
  clearPinWarp(layerId: string): Project {
    return this.editShot((project, shotId) => this.service.clearPinWarp(project, shotId, layerId), '移除控制点变形');
  }

  /** One pin drag = one pose write / one undo entry; an unchanged drag writes nothing. */
  addPinWarpControl(layerId: string, rest: PinWarpPoint): Project {
    return this.editShot((project, shotId) => this.service.addPinWarpControl(project, shotId, layerId, rest), '新增控制点');
  }

  removePinWarpControl(layerId: string, pinId: string): Project {
    return this.editShot((project, shotId) => this.service.removePinWarpControl(project, shotId, layerId, pinId), '删除控制点（保留已有形变）');
  }

  setPinWarpPin(layerId: string, timeMs: number, pinIndex: number, point: PinWarpPoint): Project {
    return this.editShot((project, shotId) => this.service.setPinWarpPin(project, shotId, layerId, timeMs, pinIndex, point), '拖动控制点');
  }

  addPinWarpPose(layerId: string, timeMs: number): Project {
    return this.editShot((project, shotId) => this.service.addPinWarpPose(project, shotId, layerId, timeMs), '记录控制点姿态');
  }

  removePinWarpPose(layerId: string, timeMs: number): Project {
    return this.editShot((project, shotId) => this.service.removePinWarpPose(project, shotId, layerId, timeMs), '删除控制点姿态');
  }

  setPinWarpMeshDensity(layerId: string, density: PinWarpMeshDensity): Project {
    return this.editShot((project, shotId) => this.service.setPinWarpMeshDensity(project, shotId, layerId, density), '调整变形网格');
  }

  resetPinWarpPose(layerId: string, timeMs: number): Project {
    return this.editShot((project, shotId) => this.service.resetPinWarpPose(project, shotId, layerId, timeMs), '重置控制点姿态');
  }

  reseedPinWarp(layerId: string): Project {
    return this.editShot((project, shotId) => this.service.reseedPinWarp(project, shotId, layerId), '重置控制点');
  }

  setParent(childId: string, parentId: string | null, timeMs: number, target?: LayerAttachmentTarget): Project {
    return this.editShot(
      (project, shotId) => this.service.setParent(project, shotId, childId, parentId, timeMs, target),
      parentId ? '绑定父级图层' : '解除父级绑定',
    );
  }

  batchSetParent(childIds: readonly string[], parentId: string | null, timeMs: number, target?: LayerAttachmentTarget): Project {
    return this.editShot(
      (project, shotId) => this.service.batchSetParent(project, shotId, childIds, parentId, timeMs, target),
      parentId ? '批量绑定父级图层' : '批量解除父级绑定',
    );
  }

  batchDetachParent(childIds: readonly string[], timeMs: number): Project {
    return this.editShot((project, shotId) => this.service.batchDetachParent(project, shotId, childIds, timeMs), '批量解除父级绑定');
  }

  createControllerAndBindLayers(childIds: readonly string[], timeMs: number): Layer {
    return this.commitCreatedLayer(
      (project, shotId) => this.service.createControllerAndBindLayers(project, shotId, childIds, timeMs),
      '新建控制层并批量绑定',
      true,
    );
  }

  setParentKey(childId: string, timeMs: number, parentId: string | null, options?: SetParentKeyOptions): Project {
    return this.editShot(
      (project, shotId) => this.service.setParentKey(project, shotId, childId, timeMs, parentId, options),
      parentId ? '在此帧切换父级图层' : '在此帧解除父级绑定',
    );
  }

  moveParentKey(childId: string, fromTimeMs: number, toTimeMs: number): Project {
    return this.editShot((project, shotId) => this.service.moveParentKey(project, shotId, childId, fromTimeMs, toTimeMs), '移动父级交接帧');
  }

  removeParentKey(childId: string, timeMs: number): Project {
    return this.editShot((project, shotId) => this.service.removeParentKey(project, shotId, childId, timeMs), '删除父级交接帧');
  }

  realignParentKey(childId: string, timeMs: number): Project {
    return this.editShot((project, shotId) => this.service.realignParentKey(project, shotId, childId, timeMs), '重新对齐父级交接帧');
  }

  private computeMotionTransform(
    project: Project,
    shotId: string,
    layerId: string,
    timeMs: number,
    autoKey: boolean,
    patch: LayerDisplayTransformPatch,
    appearance?: Partial<Pick<Layer, 'opacity' | 'flipX'>>,
  ): Project {
    const transformed =
      Object.keys(patch).length === 0
        ? project
        : this.motionService.applyTransform(project, { shotId, layerId, timeMs, autoKey }, patch);
    return appearance ? this.service.updateLayerAppearance(transformed, shotId, layerId, appearance) : transformed;
  }

  private commitCreatedLayer(
    create: (project: Project, shotId: string) => { project: Project; layer: Layer },
    label: string,
    selectNow: boolean,
  ): Layer {
    const { value: created } = this.editorStore.editProjectWithResult(
      (project, snapshot) => {
        const shotId = this.requireShotId();
        const result = create(project, shotId);
        return {
          project: result.project,
          value: result.layer,
          replayEffects: {
            afterRedo: () => this.restoreCreatedLayerSelection(project.id, snapshot.projectRoot, shotId, result.layer.id),
          },
        };
      },
      { label, noProjectMessage: NO_SHOT_MESSAGE },
    );
    if (selectNow) this.layerSelection.select(created.id);
    return created;
  }

  private editProject(mutation: (project: Project) => Project, label: string): Project {
    return this.editorStore.editProject(mutation, { label, noProjectMessage: NO_PROJECT_MESSAGE });
  }

  private editProjectWithResult<T>(mutation: (project: Project) => { project: Project; value: T }, label: string): T {
    return this.editorStore.editProjectWithResult(mutation, { label, noProjectMessage: NO_PROJECT_MESSAGE }).value;
  }

  private editShot(mutation: (project: Project, shotId: string) => Project, label: string): Project {
    return this.editorStore.editProject((project) => mutation(project, this.requireShotId()), {
      label,
      noProjectMessage: NO_SHOT_MESSAGE,
    });
  }

  private editShotWithResult<T>(mutation: (project: Project, shotId: string) => { project: Project; value: T }, label: string): T {
    return this.editorStore.editProjectWithResult((project) => mutation(project, this.requireShotId()), {
      label,
      noProjectMessage: NO_SHOT_MESSAGE,
    }).value;
  }

  private editShotLayers(
    mutation: (project: Project, shotId: string) => { project: Project; layers: readonly Layer[] },
    label: string,
  ): readonly Layer[] {
    return this.editShotWithResult((project, shotId) => {
      const result = mutation(project, shotId);
      return { project: result.project, value: result.layers };
    }, label);
  }

  private requireShotId(): string {
    const shotId = this.shotSelection.getCurrentShotId();
    if (!shotId) throw new Error(NO_SHOT_MESSAGE);
    return shotId;
  }

  private context(): { project: Project; projectRoot: string; shotId: string } {
    const snapshot = this.editorStore.getEditingSnapshot();
    const shotId = this.shotSelection.getCurrentShotId();
    if (!snapshot || !shotId) throw new Error(NO_SHOT_MESSAGE);
    return { project: snapshot.project, projectRoot: snapshot.projectRoot, shotId };
  }

  private restoreCreatedLayerSelection(projectId: string, projectRoot: string, shotId: string, layerId: string): void {
    const snapshot = this.editorStore.getSnapshot();
    if (
      !snapshot ||
      snapshot.project.id !== projectId ||
      snapshot.projectRoot !== projectRoot ||
      this.shotSelection.getCurrentShotId() !== shotId
    ) {
      return;
    }
    const shot = snapshot.project.shots.find((candidate) => candidate.id === shotId);
    if (!shot || shot.backgroundLayerId === layerId || !shot.layers.some((layer) => layer.id === layerId)) {
      return;
    }
    this.layerSelection.select(layerId);
  }
}

export const layerStore = new LayerStore(editorProjectStore, shotStore, undefined, selectionStore);
