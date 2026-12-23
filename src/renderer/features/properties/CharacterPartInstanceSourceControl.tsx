import { PartSourceEvidenceDetails } from '../assets/PartSourceEvidenceDetails';
import './character-part-attachment.css';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Replace, RotateCcw, Trash2 } from 'lucide-react';
import {
  isFlaGraphicDefinition,
  type CharacterPartVisualSource,
  type ImageAsset,
} from '../../../domain';
import { characterPartInstanceSourceBounds } from '../../../domain/character-part-instance';
import { CharacterPartRigidFallbackRequired } from '../../../domain/services/CharacterPartInstanceService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button, DecorativeIcon, IconButton } from '../../ui';
import {
  CharacterResourceSwapDialog,
  type ResourceSwapValue,
} from '../characters/CharacterResourceSwapDialog';
import { useProjectImageThumbnails } from '../characters/CharacterIdentity';
import {
  captureCharacterPartInstanceEditTarget,
  isCharacterPartInstanceEditTargetCurrent,
  characterPartInstanceImageSource,
  deleteCharacterPartAttachmentAtTarget,
  planCharacterPartReplacementPreview,
  replaceCharacterPartInstanceSource,
  restoreCharacterPartInstanceSource,
  type CharacterPartInstanceEditTarget,
  type CharacterPartAttachmentWriteTarget,
} from '../characters/characterPartInstanceEdit';
import type { ThumbnailState } from '../assets/AssetCard';
import { HandGripAnchorEditor, type HandAnchorBounds, type HandGripAnchors } from '../characters/HandGripAnchorEditor';
import { visibleImageRect } from '../characters/characterAssemblyPreview';
import { useHandGraphicPreview } from '../characters/useHandGraphicPreview';
import { measureImageVisibleBounds } from '../characters/measureImageVisibleBounds';

type SizeMode = 'fit' | 'original';
type PickRequest = {
  target: CharacterPartInstanceEditTarget;
  sizeMode: SizeMode;
  writeTarget: CharacterPartAttachmentWriteTarget;
  currentSource: CharacterPartVisualSource;
};
type Replacement = PickRequest & { source: CharacterPartVisualSource; anchors?: HandGripAnchors; visibleBounds?: HandAnchorBounds; originalVisibleBounds?: HandAnchorBounds };

const EMPTY_IMAGES: readonly ImageAsset[] = [];

function defaultAnchor(bounds: HandAnchorBounds) {
  return {
    x: Math.round((bounds.x + bounds.width * 0.5) * 10) / 10,
    y: Math.round((bounds.y + bounds.height * 0.5) * 10) / 10,
  };
}

function sourceThumbnailUrl(
  thumbnails: Readonly<Record<string, ThumbnailState>>,
  assetId: string | undefined,
): string | null {
  if (!assetId) return null;
  const entry = thumbnails[assetId];
  return entry?.status === 'ready' ? entry.dataUrl : null;
}

function useMeasuredVisibleBounds(src: string | null, width: number, height: number) {
  const [measured, setMeasured] = useState<{ src: string; rect: ReturnType<typeof visibleImageRect> } | null>(null);
  useEffect(() => {
    if (!src || width <= 0 || height <= 0 || typeof Image === 'undefined') return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const bounds = measureImageVisibleBounds(img);
      setMeasured(bounds ? { src, rect: visibleImageRect({ x: 0, y: 0, width, height }, bounds) } : null);
    };
    img.onerror = () => {
      if (!cancelled) setMeasured(null);
    };
    img.src = src;
    return () => { cancelled = true; };
  }, [src, width, height]);
  return src && measured?.src === src ? measured.rect : undefined;
}

export function CharacterPartInstanceSourceControl({
  snapshot, partId, partName, source, baseSource, overridden, disabled, autoKey, activeKind, currentPointId, legalKeyFrame,
}: {
  snapshot: EditorProjectSnapshot;
  partId: string;
  partName: string;
  source: CharacterPartVisualSource;
  baseSource: CharacterPartVisualSource;
  autoKey: boolean;
  activeKind?: 'source' | 'inherit';
  currentPointId?: string;
  legalKeyFrame: boolean;
  overridden: boolean;
  disabled: boolean;
}) {
  const [writeTarget, setWriteTarget] = useState<CharacterPartAttachmentWriteTarget>('auto');
  const keyMode = writeTarget === 'key' || (writeTarget === 'auto' && autoKey);
  const canReplace = !disabled && (!keyMode || legalKeyFrame);
  const [picker, setPicker] = useState<PickRequest | null>(null);
  const [pendingSwap, setPendingSwap] = useState<ResourceSwapValue | null>(null);
  const [gripAnchors, setGripAnchors] = useState<HandGripAnchors | null>(null);
  const [fallback, setFallback] = useState<Replacement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const returnFocus = useRef<HTMLElement | null>(null);
  const editLifetime = useRef<object | null>(null);
  const submitTokenRef = useRef<object | null>(null);
  const pickerRef = useRef<PickRequest | null>(null);
  pickerRef.current = picker;
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  useLayoutEffect(() => {
    const activePicker = pickerRef.current;
    if (activePicker && (activePicker.target.scope.projectInstanceId !== projectInstanceId || activePicker.target.partId !== partId)) {
      submitTokenRef.current = null;
      setBusy(false);
      setPicker(null);
      setPendingSwap(null);
      setGripAnchors(null);
      setFallback(null);
      setError('');
    }
  }, [projectInstanceId, partId]);

  useLayoutEffect(() => {
    editLifetime.current = disabled ? null : {};
    if (disabled) {
      // Temporary suspend (hide inspector / playback): invalidate in-flight writes
      // while preserving a valid selection & grip draft for the same target.
      submitTokenRef.current = null;
      setBusy(false);
    }
    return () => {
      editLifetime.current = null;
      submitTokenRef.current = null;
    };
  }, [disabled]);

  const { project, projectRoot } = snapshot;
  const images = useMemo(() => project.assets.filter((asset): asset is ImageAsset => asset.kind === 'image'), [project.assets]);
  const graphics = useMemo(() => project.animations.filter(isFlaGraphicDefinition).filter(definition => Boolean(definition.structure)),
    [project.animations]);
  const { thumbnails, onThumbnailError } = useProjectImageThumbnails(projectRoot, picker ? images : EMPTY_IMAGES, project);
  const pickerIsKey = picker?.writeTarget === 'key' || (picker?.writeTarget === 'auto' && picker.target.autoKey);
  const pickerSource = picker?.currentSource ?? baseSource;
  const currentValue: ResourceSwapValue = pickerSource.kind === 'image'
    ? { kind: 'image', assetId: pickerSource.assetId }
    : { kind: 'fla-graphic', animationId: pickerSource.animationId };
  const nameOf = (partSource: CharacterPartVisualSource) => partSource.kind === 'image'
    ? images.find(asset => asset.id === partSource.assetId)?.name
    : project.animations.find(animation => animation.id === partSource.animationId)?.name;
  const sourceName = nameOf(source);
  const baseName = nameOf(baseSource);

  const invalidatePendingSubmission = () => {
    submitTokenRef.current = null;
    setBusy(false);
  };

  const openPicker = (sizeMode: SizeMode, trigger: HTMLButtonElement) => {
    const target = captureCharacterPartInstanceEditTarget(partId);
    if (!target || !canReplace || busy) return;
    invalidatePendingSubmission();
    returnFocus.current = trigger;
    setError('');
    setFallback(null);
    setPendingSwap(null);
    setGripAnchors(null);
    setPicker({ target, sizeMode, writeTarget, currentSource: keyMode ? source : baseSource });
  };

  const submit = async (request: Replacement, allowRigidFallback = false): Promise<boolean> => {
    const lifetime = editLifetime.current;
    if (!lifetime) return false;
    const token = {};
    submitTokenRef.current = token;
    const isCurrent = () => editLifetime.current === lifetime && submitTokenRef.current === token;
    setBusy(true);
    setError('');
    setFallback(null);
    try {
      const changed = await replaceCharacterPartInstanceSource({ ...request, allowRigidFallback, isCurrent });
      if (!isCurrent()) return false;
      if (!changed && !isCharacterPartInstanceEditTargetCurrent(request.target)) {
        setError('编辑位置已变化，请重新打开替换窗口确认。');
      }
      return changed;
    } catch (cause) {
      if (!isCurrent()) return false;
      if (cause instanceof CharacterPartRigidFallbackRequired && !allowRigidFallback) setFallback(request);
      setError(cause instanceof Error ? cause.message : '无法替换此部件素材。');
      return false;
    } finally {
      if (isCurrent()) {
        submitTokenRef.current = null;
        setBusy(false);
      }
    }
  };

  const confirm = (value: ResourceSwapValue) => {
    const request = picker;
    const anchors = gripAnchors ?? undefined;
    if (!request || disabled || busy) return;
    const current = request.currentSource;
    let nextSource: CharacterPartVisualSource | null;
    if ((value.kind === 'image' && current.kind === 'image' && value.assetId === current.assetId) ||
        (value.kind === 'fla-graphic' && current.kind === 'fla-graphic' && value.animationId === current.animationId)) {
      // Keeping the selected entry preserves its actual crop, node path,
      // author frame and instance transforms, not just its library ID.
      nextSource = current;
    } else if (value.kind === 'image') {
      const asset = images.find(entry => entry.id === value.assetId);
      nextSource = asset ? characterPartInstanceImageSource(asset) : null;
    } else {
      nextSource = { kind: 'fla-graphic', animationId: value.animationId };
    }
    if (!nextSource) return;
    const lifetime = editLifetime.current;
    void submit({
      ...request, source: nextSource, anchors,
      originalVisibleBounds: originalGraphic?.bounds,
      visibleBounds: replacementGraphic?.bounds,
    }).then((changed) => {
      if (changed && editLifetime.current === lifetime && pickerRef.current === request) {
        setPicker(null);
        setPendingSwap(null);
        setGripAnchors(null);
        setFallback(null);
        setError('');
      }
    });
  };

  const originalSource = picker ? picker.currentSource : baseSource;
  const baseImageAsset = originalSource.kind === 'image'
    ? images.find(entry => entry.id === originalSource.assetId)
    : undefined;
  const activeSwapValue = pendingSwap ?? currentValue;
  const replacementImageAsset = activeSwapValue.kind === 'image' && activeSwapValue.assetId
    ? images.find(entry => entry.id === activeSwapValue.assetId)
    : undefined;
  const graphicId = activeSwapValue.kind === 'fla-graphic' ? activeSwapValue.animationId : null;
  const replacementSource = useMemo<CharacterPartVisualSource | null>(() => {
    if (graphicId) return originalSource.kind === 'fla-graphic' && originalSource.animationId === graphicId
      ? originalSource : { kind: 'fla-graphic', animationId: graphicId };
    if (!replacementImageAsset) return null;
    return originalSource.kind === 'image' && originalSource.assetId === replacementImageAsset.id
      ? originalSource : characterPartInstanceImageSource(replacementImageAsset);
  }, [graphicId, originalSource, replacementImageAsset]);
  const originalGraphic = useHandGraphicPreview(snapshot, picker ? originalSource : null);
  const otherGraphic = useHandGraphicPreview(snapshot, picker && replacementSource !== originalSource ? replacementSource : null);
  const replacementGraphic = replacementSource === originalSource ? originalGraphic : otherGraphic;
  const loadingGraphic = originalGraphic.loading || replacementGraphic.loading;
  const originalSourceBounds = picker ? characterPartInstanceSourceBounds(project, partId, originalSource) : undefined;
  const replacementSourceBounds = picker && replacementSource
    ? characterPartInstanceSourceBounds(project, partId, replacementSource)
    : undefined;
  const originalAnchorBounds: HandAnchorBounds | null = originalGraphic?.bounds ?? (originalSourceBounds
    ? {
        x: originalSourceBounds.x,
        y: originalSourceBounds.y,
        width: originalSourceBounds.width,
        height: originalSourceBounds.height,
      }
    : baseImageAsset && originalSource.kind === 'image'
      ? {
          x: 0,
          y: 0,
          width: originalSource.imageMapping?.sourceWidth ?? baseImageAsset.width,
          height: originalSource.imageMapping?.sourceHeight ?? baseImageAsset.height,
        }
      : null);
  const replacementAnchorBounds: HandAnchorBounds | null = replacementGraphic?.bounds ?? (replacementSourceBounds
    ? {
        x: replacementSourceBounds.x,
        y: replacementSourceBounds.y,
        width: replacementSourceBounds.width,
        height: replacementSourceBounds.height,
      }
    : replacementImageAsset
      ? { x: 0, y: 0, width: replacementImageAsset.width, height: replacementImageAsset.height }
      : null);
  const originalLabel = nameOf(originalSource) ?? '原素材';
  const replacementLabel = replacementSource ? (nameOf(replacementSource) ?? '新素材') : '新素材';
  const originalSrc = originalGraphic?.src ?? sourceThumbnailUrl(thumbnails, baseImageAsset?.id);
  const replacementSrc = replacementGraphic?.src ?? sourceThumbnailUrl(thumbnails, replacementImageAsset?.id);
  const originalVisibleBounds = useMeasuredVisibleBounds(
    picker && baseImageAsset ? originalSrc : null,
    originalAnchorBounds?.width ?? 0,
    originalAnchorBounds?.height ?? 0,
  );
  const replacementVisibleBounds = useMeasuredVisibleBounds(
    picker && replacementImageAsset ? replacementSrc : null,
    replacementAnchorBounds?.width ?? 0,
    replacementAnchorBounds?.height ?? 0,
  );
  // Always preview with the exact same anchors passed to confirm() so default
  // and reset modes use CharacterPartInstanceService's joint/visible-bounds rule.
  const anchorPreview = picker && replacementSource && originalAnchorBounds && replacementAnchorBounds
    ? planCharacterPartReplacementPreview({
        target: picker.target,
        source: replacementSource,
        sizeMode: picker.sizeMode,
        visibleBounds: replacementGraphic?.bounds ?? replacementVisibleBounds,
        originalVisibleBounds: originalGraphic?.bounds ?? originalVisibleBounds,
        ...(gripAnchors ? { anchors: gripAnchors } : {}),
      })
    : null;
  const resolvedAnchors: HandGripAnchors | null =
    picker && originalAnchorBounds && replacementAnchorBounds
      ? gripAnchors ?? (anchorPreview?.ok
          ? anchorPreview.effectiveAnchors
          : {
              original: defaultAnchor(originalAnchorBounds),
              replacement: defaultAnchor(replacementAnchorBounds),
            })
      : null;

  const restore = () => {
    const target = captureCharacterPartInstanceEditTarget(partId);
    if (!target || !canReplace || busy) return;
    setError('');
    setFallback(null);
    try {
      restoreCharacterPartInstanceSource(target, writeTarget);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法恢复部件素材。');
    }
  };

  const deletePoint = () => {
    const target = captureCharacterPartInstanceEditTarget(partId);
    if (!target || !currentPointId || disabled || busy) return;
    setError('');
    setFallback(null);
    try { deleteCharacterPartAttachmentAtTarget(target, currentPointId); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '无法删除换件点。'); }
  };

  return (
    <details className="right-inspector-section" data-testid="character-instance-source" open>
      <summary>部件素材</summary>
      {!sourceName && <p role="status">当前素材不可用，可选择新素材或恢复。</p>}
      {sourceName && <div className="character-part-identity-copy">
        <span title={sourceName}>当前：{sourceName}{currentPointId ? ' · 此帧有换件点' : activeKind === 'source' ? ' · 沿用换件' : ''}</span>
        {activeKind === 'source' && <span title={baseName}>基础：{baseName ?? '素材不可用'}</span>}
      </div>}
      {activeKind === 'source' && baseName && (source.kind !== baseSource.kind ||
        (source.kind === 'image' && baseSource.kind === 'image' && source.assetId !== baseSource.assetId) ||
        (source.kind === 'fla-graphic' && baseSource.kind === 'fla-graphic' && source.animationId !== baseSource.animationId)) &&
        baseSource.kind === 'image' && <PartSourceEvidenceDetails project={project} projectRoot={projectRoot} source={baseSource} />}
      <div className="fla-subtree-action-row">
        <label className="part-attachment-write-target">写入 <select aria-label="部件素材写入目标" value={writeTarget} disabled={disabled || busy}
          onChange={event => {
            invalidatePendingSubmission();
            setError('');
            setFallback(null);
            setWriteTarget(event.currentTarget.value as CharacterPartAttachmentWriteTarget);
          }}>
          <option value="auto">跟随自动关键帧（{autoKey ? '此帧' : '基础'}）</option>
          <option value="base">实例基础</option>
          <option value="key">此帧换件点</option>
        </select></label>
      </div>
      <div className="fla-subtree-action-row">
        <Button type="button" variant="secondary" disabled={!canReplace || busy}
          data-testid="character-instance-source-replace" onClick={event => openPicker('fit', event.currentTarget)}>
          <span className="ui-icon-label"><DecorativeIcon icon={Replace} size={15} /><span>替换</span></span>
        </Button>
        <Button type="button" variant="secondary" disabled={!canReplace || busy}
          data-testid="character-instance-source-original" onClick={event => openPicker('original', event.currentTarget)}>
          原始尺寸替换
        </Button>
        {(overridden || keyMode) && (
          <IconButton type="button" variant="secondary" disabled={!canReplace || busy}
            aria-label={keyMode ? '在此帧恢复继承' : '恢复基础素材'} title={keyMode ? '在此帧恢复继承' : '恢复基础素材'}
            icon={<DecorativeIcon icon={RotateCcw} size={15} />}
            data-testid="character-instance-source-restore" onClick={restore} />
        )}
        {currentPointId && <IconButton type="button" variant="secondary" disabled={disabled || busy}
          aria-label="删除此帧换件点" title="删除此帧换件点" icon={<DecorativeIcon icon={Trash2} size={15} />}
          data-testid="character-instance-source-key-delete" onClick={deletePoint} />}
      </div>
      {!picker && busy && <span role="status">正在准备素材…</span>}
      {!picker && error && <p role="alert">{error}</p>}
      {!picker && fallback && (
        <div className="fla-subtree-action-row">
          <Button type="button" variant="secondary" disabled={disabled || busy}
            onClick={() => { invalidatePendingSubmission(); setFallback(null); setError(''); }}>保留原素材</Button>
          <Button type="button" variant="primary" disabled={disabled || busy}
            onClick={() => void submit(fallback, true)}>替换并保留刚性绑定</Button>
        </div>
      )}
      {picker && !disabled && picker.target.scope.projectInstanceId === projectInstanceId && picker.target.partId === partId && (
        <CharacterResourceSwapDialog open currentValue={currentValue} initialValue={activeSwapValue} confirmDisabled={busy || loadingGraphic}
          title={`替换素材 · ${partName}`} graphicDefinitions={graphics} graphicSelectionMode="definition"
          thumbnails={thumbnails} imageAssets={images} onThumbnailError={onThumbnailError}
          context={(resolvedAnchors && originalAnchorBounds && replacementAnchorBounds) || busy || error || fallback ? (
            <>
              {(originalGraphic.failed || replacementGraphic.failed) && (
                <Button type="button" variant="secondary" disabled={busy} onClick={() => {
                  if (originalGraphic.failed) originalGraphic.retry();
                  if (otherGraphic.failed) otherGraphic.retry();
                }}>重试缩略图</Button>
              )}
              {resolvedAnchors && originalAnchorBounds && replacementAnchorBounds && (
                <HandGripAnchorEditor
                  originalLabel={originalLabel}
                  originalSrc={originalSrc}
                  originalBounds={originalAnchorBounds}
                  replacementLabel={replacementLabel}
                  replacementSrc={replacementSrc}
                  replacementBounds={replacementAnchorBounds}
                  anchors={resolvedAnchors}
                  alignment={anchorPreview?.ok ? anchorPreview.visual.alignment : null}
                  previewError={anchorPreview && !anchorPreview.ok ? anchorPreview.message : undefined}
                  disabled={busy || disabled || loadingGraphic}
                  onChange={(next) => { invalidatePendingSubmission(); setGripAnchors(next); setFallback(null); }}
                  onReset={() => { invalidatePendingSubmission(); setGripAnchors(null); setFallback(null); }}
                />
              )}
              {busy && <span role="status">正在准备素材…</span>}
              {error && <p role="alert" data-testid="character-swap-error">{error}</p>}
              {fallback && (
                <div className="fla-subtree-action-row" data-testid="character-swap-rigid-fallback">
                  <Button type="button" variant="secondary" disabled={disabled || busy}
                    onClick={() => { invalidatePendingSubmission(); setFallback(null); setError(''); }}>保留原素材</Button>
                  <Button type="button" variant="primary" disabled={disabled || busy}
                    onClick={() => {
                      const req = fallback;
                      const lifetime = editLifetime.current;
                      void submit(req, true).then((changed) => {
                        const activePicker = pickerRef.current;
                        if (changed && editLifetime.current === lifetime &&
                          activePicker?.target === req.target &&
                          activePicker.sizeMode === req.sizeMode &&
                          activePicker.currentSource === req.currentSource) {
                          setPicker(null);
                          setPendingSwap(null);
                          setGripAnchors(null);
                          setFallback(null);
                          setError('');
                        }
                      });
                    }}>替换并保留刚性绑定</Button>
                </div>
              )}
            </>
          ) : undefined}
          onSelectionChange={(value) => {
            invalidatePendingSubmission();
            setPendingSwap(value);
            setGripAnchors(null);
            setFallback(null);
            setError('');
          }}
          returnFocusTo={returnFocus.current} allowSameValueConfirm={Boolean(pickerIsKey || (overridden &&
            (pickerSource.kind === 'image' || (!pickerSource.nodePath && !pickerSource.regionRef && !pickerSource.regionVector))))}
          onCancel={() => {
            invalidatePendingSubmission();
            setPicker(null);
            setPendingSwap(null);
            setGripAnchors(null);
            setFallback(null);
            setError('');
          }} onConfirm={confirm} />
      )}
    </details>
  );
}
