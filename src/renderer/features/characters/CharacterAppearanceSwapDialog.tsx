import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { evaluateShotAtTime, prepareShotCamera, projectShotDialogueVisual, type Character, type ImageAsset, type Project, type Shot } from '../../../domain';
import {
  characterAppearanceCandidateProblem, characterAppearanceSlots, DEFAULT_CHARACTER_APPEARANCE_ADJUSTMENT,
  planCharacterAppearance, type CharacterAppearanceAdjustment, type CharacterAppearanceChoice,
  type CharacterAppearanceInput, type CharacterAppearanceScope,
} from '../../../domain/services/CharacterAppearanceService';
import { effectiveRigGeometry, activeRiglessAppearance, projectCharacterAppearance, resolveEffectiveRig, resolveLayerCharacter } from '../../../domain/selectors/layerCharacterAppearance';
import { isBundledGenesisFace } from '../../../domain/services/genesis-face-art';
import { evaluateFormalExportFrame } from '../../../export-renderer/evaluateExportShotAtTime';
import { resolveLayerCameraTransform } from '../../../domain/shot-camera';
import { resolveLayerVisualParts, visualHeadGroupRenderTransform, visualPartRenderTransform } from '../../../domain/selectors/visualParts';
import { isDrawableStageLayer } from '../../../domain/selectors/coverageMaskGeometry';
import { resolveVisualWorldMatrix } from '../../../domain/layout/layerAlignDistribute';
import { konvaTransformToMatrix } from '../../../domain/services/StagePickService';
import { affineRectViewportRelation, multiplyAffineMatrices } from '../../../shared/affine-matrix';
import { DEFAULT_FORMAL_EXPORT_DRAW_MODE } from '../../../shared/export-draw-mode';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, resolveExportFrameAuthoringTime } from '../../../domain/timeline/frame-grid';
import { resolveActiveSubtitleCaptions } from '../../../shared/preview/dialogue-subtitle';
import { resolveCharacterPartVisualSource } from '../../../domain/models/character';
import type { ProjectResourceImportChooseResponse } from '../../../shared/project-resource-import-api';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { NumericField } from '../../ui/NumericField';
import { CanvasStage } from '../../stage/CanvasStage';
import { buildProductPreviewCues, buildProductPreviewImagePlan } from '../../shell/productPreviewModel';
import { useProductPreviewImages, type ProductPreviewImageSessionOptions } from '../../shell/productPreviewImages';
import type { ThumbnailState } from '../assets/AssetCard';
import { CharacterSingleImagePreview } from './CharacterSingleImagePreview';
import { CharacterResourceSwapDialog } from './CharacterResourceSwapDialog';

type Reader = ProductPreviewImageSessionOptions['readCanvasImage'];
type ExternalProject = Extract<ProjectResourceImportChooseResponse, { ok: true; status: 'selected' }>;
type Slot = ReturnType<typeof characterAppearanceSlots>[number];

function slotKey({ slot }: Slot): string {
  return slot.kind === 'part' ? slot.partId : 'whole';
}

// The native canvas and the viewport-eligibility check consume the same
// formal sample and camera, including rounded manual/hybrid authoring time.
function formalAppearanceSample(project: Project, shot: Shot, timeMs: number) {
  const evaluated = evaluateFormalExportFrame(project, shot, timeMs, []).evaluatedShot;
  const cameraTime = shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid'
    ? resolveExportFrameAuthoringTime(evaluated.timeMs, shot.durationMs) : timeMs;
  return { evaluated, camera: prepareShotCamera(project, shot, 'static')(cameraTime) };
}
type FormalAppearanceSample = ReturnType<typeof formalAppearanceSample>;

function targetEntersViewport(project: Project, shot: Shot | undefined, sample: FormalAppearanceSample | undefined, id: string) {
  if (!shot || !sample) return false;
  const layer = sample.evaluated.layers.find(row => row.id === id);
  if (!layer?.visible || !isDrawableStageLayer(layer) || layer.opacity <= 0 || layer.parentSpaceUnavailable || layer.parentAttachmentFallback) return false;
  try {
    const projection = resolveLayerCameraTransform(layer, sample.camera, project.width, project.height);
    if (!projection) return false;
    const visual = resolveLayerVisualParts(project, shot, layer, sample.evaluated.timeMs, undefined, { collectCandidates: false });
    if (!visual.ownerTransform.visible || visual.ownerTransform.opacity <= 0) return false;
    const display = multiplyAffineMatrices(konvaTransformToMatrix(projection), resolveVisualWorldMatrix(layer, visual));
    if (!Object.values(display).every(Number.isFinite) || Math.abs(display.a * display.d - display.b * display.c) < 1e-12) return false;
    // Project each actual affine Part rectangle, including the Head Group
    // transform, not the axis-aligned union (or an AABB of a rotated strip).
    // A mesh has no single affine rendered rectangle: do not let its
    // conservative rest bounds establish visibility. This is geometric
    // support only, not a rendered alpha/occlusion claim.
    const head = visual.headGroup && konvaTransformToMatrix(visualHeadGroupRenderTransform(visual.headGroup));
    return visual.parts.some(part => {
      if (part.visible === false || (part.opacity ?? 1) <= 0 || part.vectorSkin?.fallback || part.bitmapSkinStatus?.fallback ||
          part.source.kind === 'adaptive-part-fla-graphic' && !part.flaGraphic) return false;
      if (part.bitmapSkin || layer.pinWarp) return false;
      const owner = head && visual.headGroup?.partIds.includes(part.partId) ? multiplyAffineMatrices(display,head) : display;
      const partDisplay = multiplyAffineMatrices(owner,konvaTransformToMatrix(visualPartRenderTransform(part)));
      // Same image-local rectangle as native stage picking.
      const rect = part.imageTransform ? part.localRect : {x:0,y:0,width:part.localRect.width,height:part.localRect.height};
      return affineRectViewportRelation(partDisplay,rect,project.width,project.height)==='overlap';
    });
  } catch { return false; } // Missing/invalid geometry never establishes eligibility.
}

function CharacterAppearanceFrame({
  project, shot, timeMs, root, readCanvasImage, formal = false, formalSample, onFrameReady,
}: { project: Project; shot: Shot; timeMs: number; root: string; readCanvasImage?: Reader;
  formal?: boolean; formalSample?: FormalAppearanceSample; onFrameReady?: (ready: boolean) => void }): React.JSX.Element {
  const evaluated = useMemo(() => {
    if (!formal) return projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project));
    return formalSample?.evaluated ?? evaluateFormalExportFrame(project, shot, timeMs, []).evaluatedShot;
  }, [project, shot, timeMs, formal, formalSample]);
  const plan = useMemo(() => buildProductPreviewImagePlan(project, shot, evaluated), [evaluated, project, shot]);
  const images = useProductPreviewImages(root, project, { requiredAssetIds: plan.requiredAssetIds }, [], readCanvasImage);
  const camera = useMemo(() => formalSample ? undefined : prepareShotCamera(project, shot, 'static'), [project, shot, formalSample]);
  const cameraTime = formal && (shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid')
    ? resolveExportFrameAuthoringTime(evaluated.timeMs, shot.durationMs) : timeMs;
  const captions = useMemo(() => resolveActiveSubtitleCaptions(project.subtitleStyles, buildProductPreviewCues(shot),
    formal ? evaluated.timeMs : timeMs, shot, project.characters), [project, shot, formal, evaluated.timeMs, timeMs]);
  const cameraView = useMemo(() => formalSample ? formalSample.camera : camera?.(cameraTime), [formalSample, camera, cameraTime]);
  // A receipt is valid only for the exact evaluated frame and its resolved image URLs.
  const imageIdentity = JSON.stringify(plan.requiredAssetIds.map(id => [id, images.urls[id]]));
  const identity = useMemo(() => ({ evaluated, imageIdentity, root, readCanvasImage, status: images.status }),
    [evaluated, imageIdentity, root, readCanvasImage, images.status]);
  const [drawn, setDrawn] = useState<typeof identity>();
  const [failed, setFailed] = useState<typeof identity>();
  const current = useRef(identity);
  useLayoutEffect(() => { current.current = identity; }, [identity]);
  const invalidate = useCallback(() => { if (current.current === identity) { setFailed(identity); setDrawn(undefined); } }, [identity]);
  const acknowledge = useCallback(() => { if (current.current === identity) setDrawn(identity); }, [identity]);
  const ready = formal && images.status === 'ready' && drawn === identity && failed !== identity;
  useLayoutEffect(() => { onFrameReady?.(ready); }, [onFrameReady, ready]);
  return (
    <div className="character-appearance-render" style={{ aspectRatio: project.width / project.height }}>
      <CanvasStage assetUrls={images.urls} camera={cameraView} caption={null} captions={captions}
        evaluatedShot={evaluated} project={project} showStageLabel={false}
        degraded={formal && images.status !== 'ready'}
        drawMode={formal ? DEFAULT_FORMAL_EXPORT_DRAW_MODE : undefined}
        onReady={formal ? acknowledge : undefined}
        onError={formal ? invalidate : undefined} onImageResourceFailure={formal ? invalidate : undefined} />
      {images.status === 'error' || failed === identity ? <small role="alert">当前画面有素材无法读取或绘制失败。</small> : null}
    </div>
  );
}

function ExternalAppearanceImagePreview({ project, root, asset, reader }: {
  project: Project; root: string; asset: ImageAsset; reader: NonNullable<Reader>;
}): React.JSX.Element {
  const state = useProductPreviewImages(root, project, [asset.id], [], reader);
  const url = state.urls[asset.id];
  if (!url) return <small>{state.status === 'error' ? '来源图片无法读取。' : '正在读取来源图片…'}</small>;
  return <img src={url} alt={asset.name} className="character-single-image-preview" />;
}

function CharacterAppearanceComparison({
  before, after, root, shotIds, initialShotId, readCanvasImage,
}: { before: Project; after: Project; root: string; shotIds: readonly string[]; initialShotId: string | null; readCanvasImage?: Reader }): React.JSX.Element {
  const [shotId, setShotId] = useState(() => initialShotId && shotIds.includes(initialShotId) ? initialShotId : shotIds[0] ?? '');
  const [candidateVisible, setCandidateVisible] = useState(true);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const project = candidateVisible ? after : before;
  const shot = project.shots.find(({ id }) => id === shotId);
  const durationMs = shot?.durationMs ?? 0;

  useEffect(() => {
    if (!playing || durationMs === 0) return;
    let frame = 0;
    let first: number | null = null;
    const draw = (now: number) => {
      first ??= now;
      const cursor = Math.min(durationMs - 1, Math.floor(now - first));
      setTime(cursor);
      if (cursor < durationMs - 1) frame = requestAnimationFrame(draw);
      else setPlaying(false);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [durationMs, playing, shotId]);

  if (!shot) return <small>角色尚未加入镜头。下方缩略图可用来对照素材。</small>;
  return (
    <>
      <div className="character-appearance-controls">
        {shotIds.length > 1 ? (
          <select aria-label="预览镜头" value={shot.id} onChange={event => {
            setPlaying(false); setTime(0); setShotId(event.currentTarget.value);
          }}>
            {shotIds.map(id => <option key={id} value={id}>{project.shots.find(shot => shot.id === id)?.name}</option>)}
          </select>
        ) : null}
        <button className="character-swap-type-tab" aria-pressed={!candidateVisible} type="button"
          onClick={() => setCandidateVisible(false)}>替换前</button>
        <button className="character-swap-type-tab" aria-pressed={candidateVisible} type="button"
          onClick={() => setCandidateVisible(true)}>替换后</button>
        <button className="character-swap-type-tab" aria-label={playing ? '暂停画面' : '播放画面'}
          onClick={() => setPlaying(value => !value)} type="button">
          {playing ? <Pause aria-hidden="true" size={16} /> : <Play aria-hidden="true" size={16} />}
        </button>
      </div>
      <CharacterAppearanceFrame project={project} shot={shot} root={root} timeMs={Math.min(time, durationMs - 1)} readCanvasImage={readCanvasImage} />
      <input aria-label="前后对比时间" className="character-appearance-time" type="range" value={time}
        max={durationMs - 1} min={0} onChange={(event) => { setPlaying(false); setTime(event.currentTarget.valueAsNumber); }} />
    </>
  );
}

type FormalAppearanceObservation = { before: Project; after: Project; shotId: string; layerId: string | undefined; frame: number };

export function FormalAppearanceComparison({ before, after, root, shotIds, initialShotId, targetLayerIds, readCanvasImage, onObservation }: {
  before: Project; after: Project; root: string; shotIds: readonly string[]; initialShotId: string | null;
  targetLayerIds: readonly string[]; readCanvasImage?: Reader; onObservation: (value: FormalAppearanceObservation | undefined) => void;
}): React.JSX.Element {
  const [shotId, setShotId] = useState(() => initialShotId && shotIds.includes(initialShotId) ? initialShotId : shotIds[0] ?? '');
  const oldShot = before.shots.find(shot => shot.id === shotId);
  const newShot = after.shots.find(shot => shot.id === shotId);
  const [frame, setFrame] = useState(0);
  const maxFrame = Math.max(0, exportFrameIndexAtOrAfter(Math.min(oldShot?.durationMs ?? 0, newShot?.durationMs ?? 0), before.fps) - 1);
  const sample = Math.min(frame, maxFrame);
  const timeMs = exportFrameTimeMs(sample, before.fps);
  // Use the formal frame actually passed to each canvas. A draw receipt for
  // another actor, an invisible layer or a different occurrence is not proof.
  const oldFrame = useMemo(() => oldShot && formalAppearanceSample(before, oldShot, timeMs), [before, oldShot, timeMs]);
  const newFrame = useMemo(() => newShot && formalAppearanceSample(after, newShot, timeMs), [after, newShot, timeMs]);
  const layerId = useMemo(() => targetLayerIds.find(id => targetEntersViewport(before, oldShot, oldFrame, id) &&
    targetEntersViewport(after, newShot, newFrame, id)), [before, after, oldShot, newShot, oldFrame, newFrame, targetLayerIds]);
  const observation = useMemo(() => ({ before, after, shotId, layerId, frame: sample }), [before, after, shotId, layerId, sample]);
  const [left, setLeft] = useState<FormalAppearanceObservation>();
  const [right, setRight] = useState<FormalAppearanceObservation>();
  const readyLeft = useCallback((ready: boolean) => setLeft(ready ? observation : undefined), [observation]);
  const readyRight = useCallback((ready: boolean) => setRight(ready ? observation : undefined), [observation]);
  const ready = !!layerId && left === observation && right === observation;
  useLayoutEffect(() => { onObservation(ready ? observation : undefined); }, [onObservation, observation, ready]);

  if (!oldShot || !newShot) return <small role="alert">没有可以核对的共同镜头，不能确认完整换角。</small>;
  return <>
    <div className="character-appearance-controls">
      {shotIds.length > 1 ? <select aria-label="核画镜头" value={shotId} onChange={event => {
        onObservation(undefined); setFrame(0); setShotId(event.currentTarget.value);
      }}>
        {shotIds.map(id => <option key={id} value={id}>{before.shots.find(shot => shot.id === id)?.name}</option>)}
      </select> : null}
      <span>同一镜头 · 第 {sample + 1} 帧（{timeMs} ms）</span>
    </div>
    <div className="character-appearance-formal-compare">
      <figure><figcaption>原表演</figcaption><CharacterAppearanceFrame formal project={before} shot={oldShot}
        root={root} timeMs={timeMs} readCanvasImage={readCanvasImage} formalSample={oldFrame} onFrameReady={readyLeft} /></figure>
      <figure><figcaption>待采用表演</figcaption><CharacterAppearanceFrame formal project={after} shot={newShot}
        root={root} timeMs={timeMs} readCanvasImage={readCanvasImage} formalSample={newFrame} onFrameReady={readyRight} /></figure>
    </div>
    <input aria-label="正式画面对比帧" className="character-appearance-time" type="range" value={sample}
      min={0} max={maxFrame} onChange={event => { onObservation(undefined); setFrame(event.currentTarget.valueAsNumber); }} />
    <small role="status">{!layerId ? '当前帧未核实双方目标演员进入画幅，请切换镜头或拖动到目标演员可见帧。' : ready ? '目标演员几何进入画幅，前后画面均已绘制，请人工核对后确认。' : '等待当前前后画面完整绘制，暂不能确认。'}
      {' '}仅核对当前静帧的几何范围和画面；沿用镜头相机（无指定时静态），不证明像素未被遮挡或整段已看片试听。</small>
  </>;
}

export function CharacterAppearanceSwapDialog({
  snapshot, character, thumbnails, assets, initialShotId, initialLayerId, preferInstance, wholeFallback, returnFocusTo, onThumbnailError, onCancel, onApply, onChooseProject,
}: {
  snapshot: EditorProjectSnapshot;
  character: Character;
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  assets: readonly ImageAsset[];
  initialShotId: string | null;
  initialLayerId?: string | null;
  preferInstance?: boolean;
  wholeFallback?: boolean;
  returnFocusTo: HTMLElement | null;
  onThumbnailError: (assetId: string) => void;
  onCancel: () => void;
  onApply: (input: CharacterAppearanceInput, sourceToken?: string) => Promise<void>;
  onChooseProject?: () => Promise<ProjectResourceImportChooseResponse>;
}): React.JSX.Element | null {
  const project = snapshot.project;
  const [external, setExternal] = useState<ExternalProject>();
  const [rigDonor, setRigDonor] = useState<{ id: string; external: boolean }>();
  const [rigSupplement, setRigSupplement] = useState<CharacterAppearanceInput['rigSupplement']>();
  const [choosing, setChoosing] = useState(false);
  const externalImages = useMemo(() => new Set(external?.appearanceImages?.map(({ id }) => id)), [external]);
  const allImages = useMemo(() => [...assets, ...(external?.appearanceImages ?? [])], [assets, external]);
  const sourceProject = useMemo(() => external?.appearanceImages?.length
    ? { ...project, assets: [...project.assets, ...external.appearanceImages] } : project, [project, external]);
  const readCanvasImage = useCallback<NonNullable<Reader>>(request =>
    external && externalImages.has(request.assetId)
      ? window.pandaStage.projectResourceImport.readAppearance({ ...request, sourceToken: external.sourceToken })
      : window.pandaStage.assets.readCanvasImage(request), [external, externalImages]);
  const [structure, setStructure] = useState<CharacterAppearanceInput['rigAppearance']>(() =>
    wholeFallback || (!preferInstance && character.mode === 'adaptive-parts' && character.riglessAppearance) ? 'whole' : undefined);
  const [scopeKind, setScopeKind] = useState<CharacterAppearanceScope['kind']>(preferInstance ? 'instance' : 'project');
  const originShot = project.shots.find(shot => shot.id === initialShotId);
  const occurrences = useMemo(() => originShot?.layers.filter(layer => layer.source.kind === 'character' &&
    layer.source.characterId === character.id) ?? [], [character.id, originShot]);
  const [instanceId, setInstanceId] = useState(() => occurrences.find(layer => !layer.locked && layer.id === initialLayerId)?.id ??
    occurrences.find(layer => !layer.locked)?.id ?? '');
  const occurrence = occurrences.find(layer => layer.id === instanceId);
  const sharedAppearance = useMemo(() => resolveLayerCharacter(project, {
    source: { kind: 'character', characterId: character.id }, characterAppearance: undefined,
  }) ?? character, [project, character]);
  const shotAppearances = useMemo(() => occurrences.filter(layer => !layer.locked).flatMap(layer => {
    const appearance = resolveLayerCharacter(project, layer);
    return appearance ? [{ appearance, layer }] : [];
  }), [occurrences, project]);
  const currentAppearance = scopeKind === 'instance' && occurrence
    ? (structure === 'restore' && character.mode === 'adaptive-parts'
      ? projectCharacterAppearance(character, occurrence.characterAppearance ?? {})
      : resolveLayerCharacter(project, occurrence) ?? sharedAppearance)
    : scopeKind === 'shot' ? shotAppearances[0]?.appearance ?? sharedAppearance : sharedAppearance;
  const inferredWhole = character.mode === 'adaptive-parts' && structure === undefined && scopeKind === 'instance' &&
    Boolean(occurrence && activeRiglessAppearance(character, occurrence));
  const replacingRig = character.mode === 'adaptive-parts' && (structure === 'whole' || inferredWhole);
  const canRestore = character.mode === 'adaptive-parts' && (scopeKind === 'project'
    ? Boolean(character.riglessAppearance || character.borrowedRig) || project.shots.some(shot => shot.layers.some(layer =>
      layer.source.kind === 'character' && layer.source.characterId === character.id && !layer.characterAppearance?.rigless &&
      layer.parkedRigPerformance))
    : occurrences.some(layer => (scopeKind === 'shot' || layer.id === occurrence?.id) &&
      (activeRiglessAppearance(character, layer) || effectiveRigGeometry(character, layer) || layer.parkedRigPerformance)));
  const candidateProblem = (slot: Slot['slot'], asset: ImageAsset) => replacingRig
    ? asset.sha256 ? undefined : '此旧素材没有可验证的原图，请重新导入图片。'
    : scopeKind === 'shot' && structure !== 'restore'
      ? shotAppearances.some(({ appearance, layer }) =>
        (slot.kind !== 'part' || !layer.characterPartOverrides?.[slot.partId]?.visual) &&
        !characterAppearanceCandidateProblem(sourceProject, appearance, slot, asset.id))
        ? undefined : '当前镜头没有可使用这张图片的出场。'
      : characterAppearanceCandidateProblem(sourceProject, currentAppearance, slot, asset.id);
  const scope = useMemo<CharacterAppearanceScope>(() => scopeKind === 'instance' && originShot && occurrence
    ? { kind: 'instance', shotId: originShot.id, layerId: occurrence.id }
    : scopeKind === 'shot' && originShot ? { kind: 'shot', shotId: originShot.id } : { kind: 'project' },
  [scopeKind, originShot, occurrence]);
  const slots = useMemo<readonly Slot[]>(() => {
    const normal = characterAppearanceSlots(currentAppearance);
    if (!replacingRig && scopeKind === 'shot' && structure !== 'restore') {
      const bySlot = new Map(normal.map(slot => [slotKey(slot), slot]));
      for (const { appearance, layer } of shotAppearances) {
        for (const slot of characterAppearanceSlots(appearance)) {
          if (slot.slot.kind === 'part' && layer.characterPartOverrides?.[slot.slot.partId]?.visual) continue;
          if (!bySlot.has(slotKey(slot))) bySlot.set(slotKey(slot), slot);
        }
      }
      return [...bySlot.values()];
    }
    if (!replacingRig) return normal;
    const current = currentAppearance.mode === 'single-image' ? currentAppearance.baseAssetId
      : character.mode === 'adaptive-parts' ? character.riglessAppearance?.assetId : undefined;
    return [{ slot: { kind: 'whole' }, assetId: current ?? normal[0]?.assetId ?? '', label: '完整图片' }];
  }, [currentAppearance, character, replacingRig, scopeKind, structure, shotAppearances]);
  const [selectedSlot, selectSlot] = useState(() => slots[0] ? slotKey(slots[0]) : '');
  const [choices, setChoices] = useState<Readonly<Record<string, CharacterAppearanceChoice>>>({});
  const [adjustment, setAdjustment] = useState<CharacterAppearanceAdjustment | undefined>(() =>
    character.mode === 'single-image' ? character.singleImageFraming : undefined);
  const [mappings, setMappings] = useState<CharacterAppearanceInput['recoveryMapping']>();
  const [legacyFaceChoices, setLegacyFaceChoices] = useState<Readonly<Record<string, string>>>({});
  const [promote, setPromote] = useState(false);
  const [requireCompletePerformance, setRequireCompletePerformance] = useState(false);
  const [visualObservation, setVisualObservation] = useState<FormalAppearanceObservation>();
  const [verifyAssemblyPicture, setVerifyAssemblyPicture] = useState(false);
  const strictAvailable = scope.kind === 'instance' && !!rigDonor && !rigSupplement && currentAppearance.mode === 'adaptive-parts';
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const input: CharacterAppearanceInput = useMemo(() => ({
    characterId: character.id, choices: Object.values(choices), wholeAdjustment: adjustment,
    promote: scope.kind === 'project' && promote, legacyFaceChoices, scope, rigAppearance: structure, recoveryMapping: mappings, rigDonorId: rigDonor?.id, rigSupplement,
    ...(strictAvailable && requireCompletePerformance ? { requireCompletePerformance: true } : {}),
  }), [adjustment, character.id, choices, legacyFaceChoices, mappings, promote, scope, structure, rigDonor, rigSupplement, strictAvailable, requireCompletePerformance]);
  const plan = useMemo(() => {
    if (!input.choices.length && input.rigAppearance !== 'restore' && !input.rigDonorId) return null;
    try { return planCharacterAppearance(sourceProject, input, undefined, rigDonor?.external ? external?.appearanceRoles?.find(role => role.id === rigDonor.id)?.rig : undefined); }
    catch (error) { return error instanceof Error ? error.message : '无法替换此角色。'; }
  }, [input, sourceProject, rigDonor, external]);

  const target = slots.find(slot => slotKey(slot) === selectedSlot) ?? slots[0];
  if (!target) return null;
  const after = typeof plan === 'object' ? plan : null;
  const oldAsset = allImages.find(asset => asset.id === target.assetId);
  const targetKey = slotKey(target);
  const chosenAsset = allImages.find(asset => asset.id === choices[targetKey]?.assetId);
  const sourceToken = external && (rigDonor?.external ||
    input.choices.some(({ assetId }) => externalImages.has(assetId)) ||
    Object.values(legacyFaceChoices).some(id => externalImages.has(id))
  ) ? external.sourceToken : undefined;
  const selectedPartId = target.slot.kind === 'part' ? target.slot.partId : undefined;
  const partHosts = scopeKind === 'shot' && structure !== 'restore'
    ? shotAppearances.map(item => item.appearance) : [currentAppearance];
  const semanticId = selectedPartId ? partHosts.flatMap(appearance => appearance.mode === 'adaptive-parts'
    ? appearance.parts.filter(part => part.partId === selectedPartId).map(part => part.source.sourceId) : [])[0] : undefined;
  const editsFace = !selectedPartId || partHosts.some(appearance =>
    appearance.mode === 'adaptive-parts' && appearance.faceBinding?.targetPartId === selectedPartId);
  const roleImages = [
    ...project.characters.filter(item => item.id !== character.id).flatMap(item => {
      if (target.slot.kind === 'whole' && item.mode === 'single-image' && item.baseAssetId) {
        return [{ id: item.id, name: item.name, assetId: item.baseAssetId }];
      }
      if (semanticId && item.mode === 'adaptive-parts') {
        const matches = item.parts.filter(part => part.source.sourceId === semanticId);
        const visual = matches.length === 1 ? resolveCharacterPartVisualSource(matches[0]!) : null;
        if (visual?.kind === 'image') return [{ id: item.id, name: item.name, assetId: visual.assetId }];
      }
      return [];
    }),
    ...(external?.appearanceRoles ?? []).flatMap(role => {
      const matches = role.parts.filter(part => part.semanticId === semanticId);
      const assetId = target.slot.kind === 'whole' ? role.whole : matches.length === 1 ? matches[0]?.imageId : undefined;
      return assetId ? [{ id: `external-${role.id}`, name: `${external?.sourceProjectName} / ${role.name}`, assetId }] : [];
    }),
  ];
  const chooseAsset = (assetId: string) => {
    if (busyRef.current) return;
    setRigDonor(undefined); setRigSupplement(undefined);
    if (editsFace) {
      if (assetId !== (choices[targetKey]?.assetId ?? target.assetId)) setLegacyFaceChoices({});
    }
    setChoices(current => {
      const next = { ...current };
      if (assetId === target.assetId && target.slot.kind === 'part') delete next[targetKey];
      else next[targetKey] = { slot: target.slot, assetId };
      return next;
    });
    setError('');
  };
  const chooseProject = async () => {
    if (!onChooseProject || busyRef.current || choosing) return;
    setChoosing(true);
    setError('');
    try {
      const selection = await onChooseProject();
      if (!mounted.current) return;
      if (!selection.ok) throw new Error(selection.error.message);
      if (selection.status === 'selected') {
        setExternal(selection);
        if (rigDonor?.external) { setRigDonor(undefined); setRigSupplement(undefined); }
        setChoices(current => Object.fromEntries(Object.entries(current).filter(([, choice]) => !externalImages.has(choice.assetId))));
        setLegacyFaceChoices({});
      }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '无法选择来源项目。');
    } finally { if (mounted.current) setChoosing(false); }
  };
  const remapRows = structure === 'restore' && character.mode === 'adaptive-parts' ? (() => {
    const candidates = scope.kind === 'project' ? project.shots.flatMap(shot => shot.layers) : occurrences;
    const rows = new Map<string, { kind: 'parts' | 'bones'; id: string; label: string }>();
    for (const layer of candidates) {
      if (layer.source.kind !== 'character' || layer.source.characterId !== character.id ||
          scope.kind === 'instance' && layer.id !== scope.layerId || layer.locked) continue;
      const parked = layer.parkedRigPerformance;
      if (!parked) continue;
      const label = (id: string) => parked.motion?.adaptiveBasis?.parts.find(part => part.target.partId === id)?.displayName;
      for (const [index, id] of Object.keys(parked.partSemantics).entries()) {
        if (character.parts.some(part => part.partId === id)) continue;
        rows.set(`parts:${id}`, { kind: 'parts', id, label: label(id) ?? `原部件 ${index + 1}` });
      }
      for (const [index, id] of Object.keys(parked.boneParents).entries()) {
        if (character.bones?.some(bone => bone.id === id)) continue;
        const partName = parked.boneParts[id] ? label(parked.boneParts[id]) : undefined;
        rows.set(`bones:${id}`, { kind: 'bones', id, label: partName ? `${partName}骨骼` : `原骨骼 ${index + 1}` });
      }
    }
    return [...rows.values()];
  })() : [];
  const unresolvedFaces = after?.legacyFaces.some(row => !row.selection) ?? false;
  const incompletePerformance = !!after?.completePerformanceProblems?.length;
  const needsFormalComparison = !!input.requireCompletePerformance || (!!input.rigSupplement && verifyAssemblyPicture);
  const picturePending = needsFormalComparison &&
    (visualObservation?.before !== project || visualObservation?.after !== after?.project);
  const confirm = async () => {
    if (!after || after.project === sourceProject || unresolvedFaces || incompletePerformance || picturePending || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      await onApply(input, sourceToken);
    } catch (cause) {
      if (mounted.current) {
        setBusy(false);
        setError(cause instanceof Error ? cause.message : '无法替换此角色。');
        busyRef.current = false;
      }
    }
  };
  return (
    <CharacterResourceSwapDialog
      key={targetKey}
      open
      title={`兼容换源 · ${character.name}`}
      currentValue={{ kind: 'image', assetId: choices[targetKey]?.assetId ?? target.assetId }}
      imageAssets={allImages}
      getDisabledReason={asset => candidateProblem(target.slot, asset)}
      thumbnails={thumbnails}
      onThumbnailError={onThumbnailError}
      allowSameValueConfirm
      confirmLabel={busy ? '检查素材…' : structure === 'restore' ? '确认恢复' : '确认换源'}
      confirmDisabled={busy || !after || after.project === sourceProject || unresolvedFaces || incompletePerformance || picturePending}
      restoreFocusOnConfirm={false}
      returnFocusTo={returnFocusTo}
      onCancel={onCancel}
      onConfirm={() => { void confirm(); }}
      onSelectionChange={value => { if (value.kind === 'image' && value.assetId) chooseAsset(value.assetId); }}
      context={(
        <div className="character-appearance-context">
          {onChooseProject || roleImages.length ? <div className="character-appearance-controls">
            {onChooseProject ? <button type="button" className="character-swap-type-tab" disabled={busy || choosing}
              onClick={() => { void chooseProject(); }}>{choosing ? '正在打开…' : external ? `来源：${external.sourceProjectName}` : '从其他工程选图'}</button> : null}
            {roleImages.length ? <label>借用角色外观 <select value="" disabled={busy} onChange={event => {
              const choice = roleImages.find(role => role.id === event.currentTarget.value);
              if (choice) chooseAsset(choice.assetId);
            }}>
              <option value="">选择角色</option>
              {roleImages.map(role => <option key={role.id} value={role.id} disabled={allImages.some(asset =>
                asset.id === role.assetId && !!candidateProblem(target.slot, asset))}>{role.name}</option>)}
            </select></label> : null}
          </div> : null}
          {occurrences.length ? <div className="character-appearance-controls">
            <label>替换范围 <select disabled={busy || wholeFallback} value={scopeKind} onChange={event => {
              const next = event.currentTarget.value as CharacterAppearanceScope['kind'];
              setScopeKind(next); if (rigSupplement) setRigDonor(undefined); setRigSupplement(undefined); setLegacyFaceChoices({}); setAdjustment(undefined); setMappings(undefined);
              if (structure === 'restore') setStructure(undefined);
            }}>
              <option value="project">整个工程</option>
              <option value="shot">当前镜头：{originShot?.name}</option>
              <option value="instance" disabled={!occurrences.some(layer => !layer.locked)}>单个出场</option>
            </select></label>
            {scopeKind === 'instance' ? <label>出场 <select disabled={busy || wholeFallback} value={instanceId} onChange={event => {
              setInstanceId(event.currentTarget.value); if (rigSupplement) setRigDonor(undefined); setRigSupplement(undefined); setLegacyFaceChoices({}); setAdjustment(undefined); setMappings(undefined);
            }}>
              {occurrences.map((layer, index) => <option key={layer.id} value={layer.id} disabled={layer.locked}>
                {index + 1}. {layer.name}
              </option>)}
            </select></label> : null}
          </div> : null}
          {character.mode === 'adaptive-parts' && !wholeFallback ? <label>骨骼或补件来源 <select disabled={busy}
            value={rigDonor ? `${rigDonor.external ? 'external' : 'local'}:${rigDonor.id}` : ''}
            onChange={event => {
              const [origin, id] = event.currentTarget.value.split(':');
              setRigDonor(id ? { id, external: origin === 'external' } : undefined);
              setRigSupplement(undefined);
              setStructure(undefined); setLegacyFaceChoices({}); setChoices({}); setAdjustment(undefined);
            }}>
            <option value="">不借用骨骼</option>
            {project.characters.filter(candidate => candidate.mode === 'adaptive-parts' && candidate.id !== character.id)
              .map(candidate => <option key={candidate.id} value={`local:${candidate.id}`}>{candidate.name}</option>)}
            {external?.appearanceRoles?.filter(role => role.rig)
              .map(role => <option key={role.id} value={`external:${role.id}`}>{external.sourceProjectName} / {role.name}</option>)}
          </select></label> : null}
          {scope.kind === 'instance' && rigDonor && !rigDonor.external && character.mode === 'adaptive-parts' &&
            currentAppearance.mode === 'adaptive-parts' && !occurrence?.characterAppearance?.rig &&
            !character.borrowedRig ? (() => {
              const donor = project.characters.find(row => row.id === rigDonor.id);
              if (donor?.mode !== 'adaptive-parts') return null;
              const donorRig = resolveEffectiveRig(donor, {});
              const missingJoints = (donorRig.bones ?? []).filter(bone => !bone.partId && bone.parentBoneId && !currentAppearance.bones?.some(old => old.id === bone.id));
              const missing = donorRig.parts.filter(part => !currentAppearance.parts.some(old =>
                old.source.kind === part.source.kind && old.source.sourceId === part.source.sourceId));
              const toggle = (field: 'partIds' | 'hidePartIds' | 'jointIds', id: string, enabled: boolean) => {
                setRigSupplement(current => current ? { ...current,
                  [field]: enabled ? [...(current[field] ?? []), id] : (current[field] ?? []).filter(item => item !== id),
                } : current);
              };
              return missing.length || missingJoints.length ? <details open={!!rigSupplement}>
                <summary>仅给这个出场补件</summary>
                <label><input type="checkbox" checked={!!rigSupplement} disabled={busy}
                  onChange={event => setRigSupplement(event.currentTarget.checked ? { partIds: [], hidePartIds: [] } : undefined)} />保留原骨骼，只补所选部件</label>
                {rigSupplement ? <>
                  {missingJoints.length ? <><label><input type="checkbox" checked={rigSupplement.jointIds !== undefined} disabled={busy}
                    onChange={event => setRigSupplement(event.currentTarget.checked ? { partIds: [], jointIds: [] } : { partIds: [], hidePartIds: [] })} />只补空关节（精确兼容来源）</label>
                    {rigSupplement.jointIds !== undefined && missingJoints.map(bone => <label key={bone.id}>
                      <input type="checkbox" checked={rigSupplement.jointIds?.includes(bone.id)} disabled={busy}
                        onChange={event => toggle('jointIds', bone.id, event.currentTarget.checked)} />{bone.name ?? '来源关节'}
                    </label>)}</> : null}
                  {rigSupplement.jointIds === undefined && <>
                  {missing.map(part => <label key={part.partId}>
                    <input type="checkbox" checked={rigSupplement.partIds.includes(part.partId)} disabled={busy}
                      onChange={event => toggle('partIds', part.partId, event.currentTarget.checked)} />{part.displayName ?? '来源部件'}
                  </label>)}
                  <small>隐藏原抱臂遮挡件（恢复骨骼时还原）</small>
                  {currentAppearance.parts.filter(part => part.visible &&
                    !currentAppearance.faceBinding?.replacePartIds.includes(part.partId) &&
                    currentAppearance.faceBinding?.targetPartId !== part.partId).map(part => <label key={part.partId}>
                    <input type="checkbox" checked={rigSupplement.hidePartIds?.includes(part.partId) ?? false} disabled={busy}
                      onChange={event => toggle('hidePartIds', part.partId, event.currentTarget.checked)} />{part.displayName ?? '原部件'}
                  </label>)}
                  </>}
                </> : null}
              </details> : null;
            })() : null}
          {character.mode === 'adaptive-parts' ? <label>结构 <select disabled={busy || wholeFallback} value={structure ?? (inferredWhole ? 'whole' : 'compatible')}
            onChange={event => {
              const value = event.currentTarget.value;
              setStructure(value === 'whole' || value === 'restore' ? value : undefined); setRigDonor(undefined); setRigSupplement(undefined);
              setChoices({}); setLegacyFaceChoices({}); setAdjustment(undefined); setMappings(undefined);
              selectSlot(value === 'whole' ? 'whole' : '');
            }}>
            <option value="compatible">保留骨骼 / 替换部件</option>
            <option value="whole">换成整图（原表演可恢复）</option>
            {canRestore || structure === 'restore' ? <option value="restore">恢复骨骼表演</option> : null}
          </select></label> : null}
          {strictAvailable ? <label><input type="checkbox" checked={requireCompletePerformance} disabled={busy}
            onChange={event => setRequireCompletePerformance(event.currentTarget.checked)} />
            仅完整表演时换角（核对前后正式画面，任何未迁移内容均不采用）</label> : null}
          {input.rigSupplement ? <label><input type="checkbox" checked={verifyAssemblyPicture} disabled={busy}
            onChange={event => { setVisualObservation(undefined); setVerifyAssemblyPicture(event.currentTarget.checked); }} />
            核对本次局部装配的正式画面后采用（不等于完整换角）</label> : null}
          {after?.completePerformanceProblems?.length ? <small>完整换角未通过：{after.completePerformanceProblems.join('；')}</small> :
            after?.completePerformanceProblems ? <small>完整迁移的工程合同通过，可回镜核对表演。</small> : null}
          {after?.performance ? <small>保留整体运动和对白。{structure === 'whole' ?
            `暂存 ${after.performance.pausedTracks} 条骨骼／部件轨、${after.performance.pausedActions} 段动作、${after.performance.pausedAttachments} 处挂接。` :
            `继承 ${after.performance.restoredTracks} 条轨和 ${after.performance.restoredActions} 段动作；暂存 ${Math.max(0, after.performance.pausedTracks - after.performance.restoredTracks)} 条轨。`}</small> : null}
          {after?.skippedLayers?.map(item => <small key={item.layerId}>{item.name}：{item.reason}</small>)}
          {after?.performance?.conflicts.map(message => <small key={message}>{message}</small>)}
          {after?.performance?.conflicts.length && remapRows.length && character.mode === 'adaptive-parts' ? <details>
            <summary>手动对应待恢复部件</summary>
            {remapRows.map(row => <label key={`${row.kind}:${row.id}`}>{row.label}
              <select disabled={busy} value={mappings?.[row.kind]?.[row.id] ?? ''} onChange={event => {
                const value = event.currentTarget.value;
                setMappings(current => {
                  const entries = { ...current?.[row.kind] };
                  if (value) entries[row.id] = value;
                  else delete entries[row.id];
                  return { ...current, [row.kind]: entries };
                });
              }}>
                <option value="">自动对应；不匹配则保留</option>
                {row.kind === 'parts' ? character.parts.map((part, index) =>
                  <option key={part.partId} value={part.partId}>{part.displayName ?? `部件 ${index + 1}`}</option>)
                  : character.bones?.map((bone, index) =>
                    <option key={bone.id} value={bone.id}>{bone.name ?? `骨骼 ${index + 1}`}</option>)}
              </select>
            </label>)}
          </details> : null}
          {after ? <small>{after.shotIds.length} 个镜头、{after.affectedLayers} 个出场{scope.kind === 'project' ?
            `、${after.templateCount} 个模板` : ''}</small> : null}
          {slots.length > 1 ? (
            <label>换源部件 <select aria-label="换源部件" disabled={busy} value={targetKey}
              onChange={event => selectSlot(event.currentTarget.value)}>
              {slots.map(slot => <option key={slotKey(slot)} value={slotKey(slot)}>
                {slot.label}{choices[slotKey(slot)] ? ' · 已选' : ''}
              </option>)}
            </select></label>
          ) : null}
          {after?.overriddenLayers || after?.retainedFrozenLayers ? <small>
            已保留实例自有外观（{after.overriddenLayers} 处）及不同的冻结来源（{after.retainedFrozenLayers} 处）。
          </small> : null}
          {after?.legacyFaces.map(row => (
            <label key={row.sourceAssetId}>
              旧替身{row.labels.join('、')}
              <select disabled={busy} value={row.selection ?? ''} onChange={event => {
                const value = event.currentTarget.value;
                setLegacyFaceChoices(current => {
                  const next = { ...current };
                  if (value) next[row.sourceAssetId] = value;
                  else delete next[row.sourceAssetId];
                  return next;
                });
              }}>
                <option value="">请选择处理方式</option>
                <option value="default">暂用新默认外观</option>
                {allImages.filter(asset => asset.sha256 &&
                  !isBundledGenesisFace(asset, character.mode === 'adaptive-parts' ? 'rig' : 'image'))
                  .map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
              </select>
            </label>
          ))}
          {target.slot.kind === 'whole' && after ? (
            <details>
              <summary>构图微调</summary>
              <div className="character-appearance-controls">
                <label>尺寸 <select disabled={busy}
                  value={adjustment?.fit ?? (currentAppearance.mode === 'single-image' ? currentAppearance.singleImageFraming?.fit : undefined) ?? 'contain'}
                  onChange={event => setAdjustment(old => ({
                    ...(old ?? (currentAppearance.mode === 'single-image' ? currentAppearance.singleImageFraming : undefined) ?? DEFAULT_CHARACTER_APPEARANCE_ADJUSTMENT),
                    fit: event.currentTarget.value as NonNullable<CharacterAppearanceAdjustment['fit']>,
                  }))}>
                  <option value="contain">等比放入原框</option>
                  <option value="native">原尺寸</option>
                  <option value="height">按高适配</option>
                  <option value="width">按宽适配</option>
                </select></label>
                {([
                  ['scale', '大小', 0.05, 8, 0.05],
                  ['offsetX', '横移', -8192, 8192, 1],
                  ['offsetY', '纵移', -8192, 8192, 1],
                ] as const).map(([key, label, min, max, step]) => (
                  <div key={key}><span>{label}</span><NumericField disabled={busy} step={step} min={min} max={max}
                    label={label} scrubLabel={`拖动调整${label}`} scope={`appearance-${key}`}
                    value={String((adjustment ?? (currentAppearance.mode === 'single-image' ? currentAppearance.singleImageFraming : undefined) ?? DEFAULT_CHARACTER_APPEARANCE_ADJUSTMENT)[key])}
                    onCommit={value => setAdjustment(old => ({
                      ...(old ?? (currentAppearance.mode === 'single-image' ? currentAppearance.singleImageFraming : undefined) ?? DEFAULT_CHARACTER_APPEARANCE_ADJUSTMENT), [key]: value,
                    }))} /></div>
                ))}
              </div>
            </details>
          ) : null}
          {after?.shotIds.length && needsFormalComparison ? <FormalAppearanceComparison key={after.shotIds.join(',')}
            before={project} after={after.project} root={snapshot.projectRoot} shotIds={after.shotIds}
            initialShotId={initialShotId} targetLayerIds={after.layerIds} readCanvasImage={external ? readCanvasImage : undefined}
            onObservation={setVisualObservation} /> : after?.shotIds.length ? <CharacterAppearanceComparison key={after.shotIds.join(',')} before={project} after={after.project} root={snapshot.projectRoot}
            shotIds={after.shotIds} initialShotId={initialShotId} readCanvasImage={external ? readCanvasImage : undefined} /> : oldAsset && chosenAsset ? (
            <div className="character-appearance-source-compare">
              <figure><figcaption>原素材</figcaption>
                <CharacterSingleImagePreview asset={oldAsset} projectRoot={snapshot.projectRoot}
                  label={oldAsset.name} thumbnail={thumbnails[oldAsset.id]} /></figure>
              <figure><figcaption>选中素材</figcaption>
                {externalImages.has(chosenAsset.id) ? <ExternalAppearanceImagePreview project={sourceProject}
                  root={snapshot.projectRoot} asset={chosenAsset} reader={readCanvasImage} />
                  : <CharacterSingleImagePreview asset={chosenAsset} projectRoot={snapshot.projectRoot}
                    label={chosenAsset.name} thumbnail={thumbnails[chosenAsset.id]} />}</figure>
            </div>
          ) : null}
          {scope.kind === 'project' && character.appearanceStatus === 'placeholder' ? <label><input checked={promote} disabled={busy} type="checkbox"
            onChange={event => setPromote(event.currentTarget.checked)} /> 同时转为正式角色</label> : null}
          {(error || typeof plan === 'string') ? <p role="alert">{error || plan as string}</p> : null}
        </div>
      )}
    />
  );
}
