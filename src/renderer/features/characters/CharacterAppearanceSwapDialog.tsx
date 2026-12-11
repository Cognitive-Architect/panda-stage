import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { evaluateShotAtTime, prepareShotCamera, projectShotDialogueVisual, type Character, type ImageAsset, type Project, type Shot } from '../../../domain';
import {
  characterAppearanceCandidateProblem, characterAppearanceSlots, DEFAULT_CHARACTER_APPEARANCE_ADJUSTMENT,
  planCharacterAppearance, type CharacterAppearanceAdjustment, type CharacterAppearanceChoice,
  type CharacterAppearanceInput, type CharacterAppearanceScope,
} from '../../../domain/services/CharacterAppearanceService';
import { resolveLayerCharacter } from '../../../domain/selectors/layerCharacterAppearance';
import { isBundledGenesisFace } from '../../../domain/services/genesis-face-art';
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

function CharacterAppearanceFrame({
  project, shot, timeMs, root, readCanvasImage,
}: { project: Project; shot: Shot; timeMs: number; root: string; readCanvasImage?: Reader }): React.JSX.Element {
  const evaluated = useMemo(() => projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project)),
    [project, shot, timeMs]);
  const plan = useMemo(() => buildProductPreviewImagePlan(project, shot, evaluated), [evaluated, project, shot]);
  const images = useProductPreviewImages(root, project, { requiredAssetIds: plan.requiredAssetIds }, [], readCanvasImage);
  const camera = useMemo(() => prepareShotCamera(project, shot, 'static'), [project, shot]);
  const captions = resolveActiveSubtitleCaptions(project.subtitleStyles, buildProductPreviewCues(shot), timeMs, shot, project.characters);
  return (
    <div className="character-appearance-render" style={{ aspectRatio: project.width / project.height }}>
      <CanvasStage assetUrls={images.urls} camera={camera(timeMs)} caption={null} captions={captions}
        evaluatedShot={evaluated} project={project} showStageLabel={false} />
      {images.status === 'error' ? <small role="alert">当前画面有素材无法读取。</small> : null}
    </div>
  );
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

export function CharacterAppearanceSwapDialog({
  snapshot, character, thumbnails, assets, initialShotId, returnFocusTo, onThumbnailError, onCancel, onApply, onChooseProject,
}: {
  snapshot: EditorProjectSnapshot;
  character: Character;
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  assets: readonly ImageAsset[];
  initialShotId: string | null;
  returnFocusTo: HTMLElement | null;
  onThumbnailError: (assetId: string) => void;
  onCancel: () => void;
  onApply: (input: CharacterAppearanceInput, sourceToken?: string) => Promise<void>;
  onChooseProject?: () => Promise<ProjectResourceImportChooseResponse>;
}): React.JSX.Element | null {
  const project = snapshot.project;
  const [external, setExternal] = useState<ExternalProject>();
  const [choosing, setChoosing] = useState(false);
  const externalImages = useMemo(() => new Set(external?.appearanceImages?.map(({ id }) => id)), [external]);
  const allImages = useMemo(() => [...assets, ...(external?.appearanceImages ?? [])], [assets, external]);
  const sourceProject = useMemo(() => external?.appearanceImages?.length
    ? { ...project, assets: [...project.assets, ...external.appearanceImages] } : project, [project, external]);
  const readCanvasImage = useCallback<NonNullable<Reader>>(request =>
    external && externalImages.has(request.assetId)
      ? window.pandaStage.projectResourceImport.readAppearance({ ...request, sourceToken: external.sourceToken })
      : window.pandaStage.assets.readCanvasImage(request), [external, externalImages]);
  const [scopeKind, setScopeKind] = useState<CharacterAppearanceScope['kind']>('project');
  const originShot = project.shots.find(shot => shot.id === initialShotId);
  const occurrences = useMemo(() => originShot?.layers.filter(layer => layer.source.kind === 'character' &&
    layer.source.characterId === character.id) ?? [], [character.id, originShot]);
  const [instanceId, setInstanceId] = useState(() => occurrences.find(layer => !layer.locked)?.id ?? '');
  const occurrence = occurrences.find(layer => layer.id === instanceId);
  const currentAppearance = scopeKind === 'instance' && occurrence ? resolveLayerCharacter(project, occurrence) ?? character : character;
  const scope = useMemo<CharacterAppearanceScope>(() => scopeKind === 'instance' && originShot && occurrence
    ? { kind: 'instance', shotId: originShot.id, layerId: occurrence.id }
    : scopeKind === 'shot' && originShot ? { kind: 'shot', shotId: originShot.id } : { kind: 'project' },
  [scopeKind, originShot, occurrence]);
  const slots = useMemo(() => characterAppearanceSlots(currentAppearance), [currentAppearance]);
  const [selectedSlot, selectSlot] = useState(() => slots[0] ? slotKey(slots[0]) : '');
  const [choices, setChoices] = useState<Readonly<Record<string, CharacterAppearanceChoice>>>({});
  const [adjustment, setAdjustment] = useState<CharacterAppearanceAdjustment | undefined>(() =>
    character.mode === 'single-image' ? character.singleImageFraming : undefined);
  const [legacyFaceChoices, setLegacyFaceChoices] = useState<Readonly<Record<string, string>>>({});
  const [promote, setPromote] = useState(false);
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
    promote: scope.kind === 'project' && promote, legacyFaceChoices, scope,
  }), [adjustment, character.id, choices, legacyFaceChoices, promote, scope]);
  const plan = useMemo(() => {
    if (!input.choices.length) return null;
    try { return planCharacterAppearance(sourceProject, input); }
    catch (error) { return error instanceof Error ? error.message : '无法替换此角色。'; }
  }, [input, sourceProject]);

  const target = slots.find(slot => slotKey(slot) === selectedSlot);
  if (!target) return null;
  const after = typeof plan === 'object' ? plan : null;
  const oldAsset = allImages.find(asset => asset.id === target.assetId);
  const chosenAsset = allImages.find(asset => asset.id === choices[selectedSlot]?.assetId);
  const sourceToken = external && (
    input.choices.some(({ assetId }) => externalImages.has(assetId)) ||
    Object.values(legacyFaceChoices).some(id => externalImages.has(id))
  ) ? external.sourceToken : undefined;
  const semanticId = target.slot.kind === 'part' && currentAppearance.mode === 'adaptive-parts'
    ? currentAppearance.parts.find(part => part.partId === (target.slot as { partId: string }).partId)?.source.sourceId : undefined;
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
    if (target.slot.kind === 'whole' ||
      (character.mode === 'adaptive-parts' && character.faceBinding?.targetPartId === target.slot.partId)) {
      if (assetId !== (choices[selectedSlot]?.assetId ?? target.assetId)) setLegacyFaceChoices({});
    }
    setChoices(current => {
      const next = { ...current };
      if (assetId === target.assetId && target.slot.kind === 'part') delete next[selectedSlot];
      else next[selectedSlot] = { slot: target.slot, assetId };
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
        setChoices(current => Object.fromEntries(Object.entries(current).filter(([, choice]) => !externalImages.has(choice.assetId))));
        setLegacyFaceChoices({});
      }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '无法选择来源项目。');
    } finally { if (mounted.current) setChoosing(false); }
  };
  const unresolvedFaces = after?.legacyFaces.some(row => !row.selection) ?? false;
  const confirm = async () => {
    if (!after || after.project === sourceProject || unresolvedFaces || busyRef.current) return;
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
      key={selectedSlot}
      open
      title={`兼容换源 · ${character.name}`}
      currentValue={{ kind: 'image', assetId: choices[selectedSlot]?.assetId ?? target.assetId }}
      imageAssets={allImages}
      getDisabledReason={asset => characterAppearanceCandidateProblem(sourceProject, currentAppearance, target.slot, asset.id)}
      thumbnails={thumbnails}
      onThumbnailError={onThumbnailError}
      allowSameValueConfirm
      confirmLabel={busy ? '检查素材…' : '确认换源'}
      confirmDisabled={busy || !after || after.project === sourceProject || unresolvedFaces}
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
              {roleImages.map(role => <option key={role.id} value={role.id} disabled={!!characterAppearanceCandidateProblem(
                sourceProject, currentAppearance, target.slot, role.assetId)}>{role.name}</option>)}
            </select></label> : null}
          </div> : null}
          {occurrences.length ? <div className="character-appearance-controls">
            <label>替换范围 <select disabled={busy} value={scopeKind} onChange={event => {
              const next = event.currentTarget.value as CharacterAppearanceScope['kind'];
              setScopeKind(next); setLegacyFaceChoices({}); setAdjustment(undefined);
            }}>
              <option value="project">整个工程</option>
              <option value="shot">当前镜头：{originShot?.name}</option>
              <option value="instance" disabled={!occurrences.some(layer => !layer.locked)}>单个出场</option>
            </select></label>
            {scopeKind === 'instance' ? <label>出场 <select disabled={busy} value={instanceId} onChange={event => {
              setInstanceId(event.currentTarget.value); setLegacyFaceChoices({}); setAdjustment(undefined);
            }}>
              {occurrences.map((layer, index) => <option key={layer.id} value={layer.id} disabled={layer.locked}>
                {index + 1}. {layer.name}
              </option>)}
            </select></label> : null}
          </div> : null}
          {after ? <small>{after.shotIds.length} 个镜头、{after.affectedLayers} 个出场{scope.kind === 'project' ?
            `、${after.templateCount} 个模板` : ''}</small> : null}
          {slots.length > 1 ? (
            <label>换源部件 <select aria-label="换源部件" disabled={busy} value={selectedSlot}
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
          {after?.shotIds.length ? <CharacterAppearanceComparison key={after.shotIds.join(',')} before={project} after={after.project} root={snapshot.projectRoot}
            shotIds={after.shotIds} initialShotId={initialShotId} readCanvasImage={external ? readCanvasImage : undefined} /> : oldAsset && chosenAsset ? (
            <div className="character-appearance-source-compare">
              <figure><figcaption>原素材</figcaption>
                <CharacterSingleImagePreview asset={oldAsset} projectRoot={snapshot.projectRoot}
                  label={oldAsset.name} thumbnail={thumbnails[oldAsset.id]} /></figure>
              <figure><figcaption>选中素材</figcaption>
                <CharacterSingleImagePreview asset={chosenAsset} projectRoot={snapshot.projectRoot}
                  label={chosenAsset.name} thumbnail={thumbnails[chosenAsset.id]} /></figure>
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
