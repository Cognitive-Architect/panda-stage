import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Replace, RotateCcw } from 'lucide-react';
import {
  isFlaGraphicDefinition,
  type CharacterPartVisualSource,
  type ImageAsset,
} from '../../../domain';
import { CharacterPartRigidFallbackRequired } from '../../../domain/services/CharacterPartInstanceService';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button, DecorativeIcon, IconButton } from '../../ui';
import {
  CharacterResourceSwapDialog,
  type ResourceSwapValue,
} from '../characters/CharacterResourceSwapDialog';
import { useProjectImageThumbnails } from '../characters/CharacterIdentity';
import {
  captureCharacterPartInstanceEditTarget,
  characterPartInstanceImageSource,
  replaceCharacterPartInstanceSource,
  restoreCharacterPartInstanceSource,
  type CharacterPartInstanceEditTarget,
} from '../characters/characterPartInstanceEdit';

type SizeMode = 'fit' | 'original';
type PickRequest = { target: CharacterPartInstanceEditTarget; sizeMode: SizeMode };
type Replacement = PickRequest & { source: CharacterPartVisualSource };

const EMPTY_IMAGES: readonly ImageAsset[] = [];

export function CharacterPartInstanceSourceControl({
  snapshot, partId, partName, source, overridden, disabled,
}: {
  snapshot: EditorProjectSnapshot;
  partId: string;
  partName: string;
  source: CharacterPartVisualSource;
  overridden: boolean;
  disabled: boolean;
}) {
  const [picker, setPicker] = useState<PickRequest | null>(null);
  const [fallback, setFallback] = useState<Replacement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const returnFocus = useRef<HTMLElement | null>(null);
  const editLifetime = useRef<object | null>(null);
  useLayoutEffect(() => {
    editLifetime.current = disabled ? null : {};
    return () => { editLifetime.current = null; };
  }, [disabled]);

  const { project, projectRoot } = snapshot;
  const images = useMemo(() => project.assets.filter((asset): asset is ImageAsset => asset.kind === 'image'), [project.assets]);
  const graphics = useMemo(() => project.animations.filter(isFlaGraphicDefinition).filter(definition => Boolean(definition.structure)),
    [project.animations]);
  const { thumbnails, onThumbnailError } = useProjectImageThumbnails(projectRoot, picker ? images : EMPTY_IMAGES, project);
  const currentValue: ResourceSwapValue = source.kind === 'image'
    ? { kind: 'image', assetId: source.assetId }
    : { kind: 'fla-graphic', animationId: source.animationId };
  const sourceName = source.kind === 'image'
    ? images.find(asset => asset.id === source.assetId)?.name
    : project.animations.find(animation => animation.id === source.animationId)?.name;

  const openPicker = (sizeMode: SizeMode, trigger: HTMLButtonElement) => {
    const target = captureCharacterPartInstanceEditTarget(partId);
    if (!target || disabled || busy) return;
    returnFocus.current = trigger;
    setError('');
    setFallback(null);
    setPicker({ target, sizeMode });
  };

  const submit = async (request: Replacement, allowRigidFallback = false) => {
    const lifetime = editLifetime.current;
    if (!lifetime) return;
    const isCurrent = () => editLifetime.current === lifetime;
    setBusy(true);
    setError('');
    setFallback(null);
    try {
      await replaceCharacterPartInstanceSource({ ...request, allowRigidFallback, isCurrent });
    } catch (cause) {
      if (!isCurrent()) return;
      if (cause instanceof CharacterPartRigidFallbackRequired && !allowRigidFallback) setFallback(request);
      setError(cause instanceof Error ? cause.message : '无法替换此部件素材。');
    } finally {
      setBusy(false);
    }
  };

  const confirm = (value: ResourceSwapValue) => {
    const request = picker;
    setPicker(null);
    if (!request || disabled) return;
    if (value.kind === 'image') {
      const asset = images.find(entry => entry.id === value.assetId);
      if (asset) void submit({ ...request, source: characterPartInstanceImageSource(asset) });
    } else {
      void submit({ ...request, source: { kind: 'fla-graphic', animationId: value.animationId } });
    }
  };

  const restore = () => {
    const target = captureCharacterPartInstanceEditTarget(partId);
    if (!target || disabled || busy) return;
    setError('');
    setFallback(null);
    try {
      restoreCharacterPartInstanceSource(target);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法恢复部件素材。');
    }
  };

  return (
    <details className="right-inspector-section" data-testid="character-instance-source" open>
      <summary>部件素材</summary>
      {!sourceName && <p role="status">当前素材不可用，可选择新素材或恢复。</p>}
      {sourceName && <div className="character-part-identity-copy"><span title={sourceName}>{sourceName}</span></div>}
      <div className="fla-subtree-action-row">
        <Button type="button" variant="secondary" disabled={disabled || busy}
          data-testid="character-instance-source-replace" onClick={event => openPicker('fit', event.currentTarget)}>
          <span className="ui-icon-label"><DecorativeIcon icon={Replace} size={15} /><span>替换</span></span>
        </Button>
        <Button type="button" variant="secondary" disabled={disabled || busy}
          data-testid="character-instance-source-original" onClick={event => openPicker('original', event.currentTarget)}>
          原始尺寸替换
        </Button>
        {overridden && (
          <IconButton type="button" variant="secondary" disabled={disabled || busy}
            aria-label="恢复基础素材" title="恢复基础素材" icon={<DecorativeIcon icon={RotateCcw} size={15} />}
            data-testid="character-instance-source-restore" onClick={restore} />
        )}
      </div>
      {busy && <span role="status">正在准备素材…</span>}
      {error && <p role="alert">{error}</p>}
      {fallback && (
        <div className="fla-subtree-action-row">
          <Button type="button" variant="secondary" disabled={disabled || busy}
            onClick={() => { setFallback(null); setError(''); }}>保留原素材</Button>
          <Button type="button" variant="primary" disabled={disabled || busy}
            onClick={() => void submit(fallback, true)}>替换并保留刚性绑定</Button>
        </div>
      )}
      {picker && !disabled && (
        <CharacterResourceSwapDialog open currentValue={currentValue}
          title={`替换素材 · ${partName}`} graphicDefinitions={graphics} graphicSelectionMode="definition"
          thumbnails={thumbnails} imageAssets={images} onThumbnailError={onThumbnailError}
          returnFocusTo={returnFocus.current} allowSameValueConfirm={overridden &&
            (source.kind === 'image' || (!source.nodePath && !source.regionRef && !source.regionVector))}
          onCancel={() => setPicker(null)} onConfirm={confirm} />
      )}
    </details>
  );
}
