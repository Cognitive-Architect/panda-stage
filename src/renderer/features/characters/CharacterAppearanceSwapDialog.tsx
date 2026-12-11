import { useEffect, useMemo, useRef, useState } from 'react';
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
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { NumericField } from '../../ui/NumericField';
import { CanvasStage } from '../../stage/CanvasStage';
import { buildProductPreviewCues, buildProductPreviewImagePlan } from '../../shell/productPreviewModel';
import { useProductPreviewImages } from '../../shell/productPreviewImages';
import type { ThumbnailState } from '../assets/AssetCard';
import { CharacterSingleImagePreview } from './CharacterSingleImagePreview';
import { CharacterResourceSwapDialog } from './CharacterResourceSwapDialog';

type Slot = ReturnType<typeof characterAppearanceSlots>[number];

function slotKey({ slot }: Slot): string {
  return slot.kind === 'part' ? slot.partId : 'whole';
}

function CharacterAppearanceFrame({
  project, shot, timeMs, root,
}: { project: Project; shot: Shot; timeMs: number; root: string }): React.JSX.Element {
  const evaluated = useMemo(() => projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project)),
    [project, shot, timeMs]);
  const plan = useMemo(() => buildProductPreviewImagePlan(project, shot, evaluated), [evaluated, project, shot]);
  const images = useProductPreviewImages(root, project, { requiredAssetIds: plan.requiredAssetIds });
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
  before, after, root, shotIds, initialShotId,
}: { before: Project; after: Project; root: string; shotIds: readonly string[]; initialShotId: string | null }): React.JSX.Element {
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
      <CharacterAppearanceFrame project={project} shot={shot} root={root} timeMs={Math.min(time, durationMs - 1)} />
      <input aria-label="前后对比时间" className="character-appearance-time" type="range" value={time}
        max={durationMs - 1} min={0} onChange={(event) => { setPlaying(false); setTime(event.currentTarget.valueAsNumber); }} />
    </>
  );
}

export function CharacterAppearanceSwapDialog({
  snapshot, character, thumbnails, assets, initialShotId, returnFocusTo, onThumbnailError, onCancel, onApply,
}: {
  snapshot: EditorProjectSnapshot;
  character: Character;
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  assets: readonly ImageAsset[];
  initialShotId: string | null;
  returnFocusTo: HTMLElement | null;
  onThumbnailError: (assetId: string) => void;
  onCancel: () => void;
  onApply: (input: CharacterAppearanceInput) => Promise<void>;
}): React.JSX.Element | null {
  const project = snapshot.project;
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
    try { return planCharacterAppearance(project, input); }
    catch (error) { return error instanceof Error ? error.message : '无法替换此角色。'; }
  }, [input, project]);

  const target = slots.find(slot => slotKey(slot) === selectedSlot);
  if (!target) return null;
  const after = typeof plan === 'object' ? plan : null;
  const oldAsset = assets.find(asset => asset.id === target.assetId);
  const chosenAsset = assets.find(asset => asset.id === choices[selectedSlot]?.assetId);
  const unresolvedFaces = after?.legacyFaces.some(row => !row.selection) ?? false;
  const confirm = async () => {
    if (!after || after.project === project || unresolvedFaces || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      await onApply(input);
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
      imageAssets={assets}
      getDisabledReason={asset => characterAppearanceCandidateProblem(project, currentAppearance, target.slot, asset.id)}
      thumbnails={thumbnails}
      onThumbnailError={onThumbnailError}
      allowSameValueConfirm
      confirmLabel={busy ? '检查素材…' : '确认换源'}
      confirmDisabled={busy || !after || after.project === project || unresolvedFaces}
      restoreFocusOnConfirm={false}
      returnFocusTo={returnFocusTo}
      onCancel={onCancel}
      onConfirm={() => { void confirm(); }}
      onSelectionChange={(value) => {
        if (busyRef.current || value.kind !== 'image' || !value.assetId) return;
        const assetId = value.assetId;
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
      }}
      context={(
        <div className="character-appearance-context">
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
                {assets.filter(asset => asset.sha256 &&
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
            shotIds={after.shotIds} initialShotId={initialShotId} /> : oldAsset && chosenAsset ? (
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
