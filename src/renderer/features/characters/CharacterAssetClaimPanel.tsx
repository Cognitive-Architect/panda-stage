import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  isFlaGraphicDefinition,
  type Character,
  type CharacterFaceSource,
  type ImageAsset,
  type TalkingAnimationPlayback,
} from '../../../domain';
import { characterStore } from '../../stores/characterStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui/Button';
import type { ThumbnailState } from '../assets/AssetCard';
import { CharacterResourceSwapDialog, type ResourceSwapValue } from './CharacterResourceSwapDialog';
import { GraphicFacePreview, TalkingAnimationPicker, type GraphicFacePreviewResult } from './GraphicFacePicker';

type ExpressionDraft = {
  name: string;
  source?: CharacterFaceSource;
  preview?: { snapshot: EditorProjectSnapshot; result: GraphicFacePreviewResult };
  attempt?: number;
};
type ImageResource = { key: string; dataUrl: string };
type ImageDecodeProof = ImageResource & { result: 'ready' | 'failed' };
const sameImageResource = (left?: ImageResource, right?: ImageResource): boolean =>
  !!left && !!right && left.key === right.key && left.dataUrl === right.dataUrl;
type ClaimDraft = {
  instance: number | null;
  expressions: ExpressionDraft[];
  talking?: { id: string; playback: TalkingAnimationPlayback };
};

export function CharacterAssetClaimPanel({
  character, snapshot, imageAssets, thumbnails, onThumbnailError, disabled, active = true,
}: {
  character: Character;
  snapshot: EditorProjectSnapshot;
  imageAssets: readonly ImageAsset[];
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  onThumbnailError: (assetId: string, attemptedDataUrl?: string) => void;
  disabled?: boolean;
  active?: boolean;
}): React.JSX.Element {
  const [draft, setDraft] = useState<ClaimDraft | null>(null);
  const [picker, setPicker] = useState<{ index: number; trigger: HTMLElement } | null>(null);
  const [error, setError] = useState('');
  const graphics = snapshot.project.animations.filter(isFlaGraphicDefinition);
  const instance = editorProjectStore.getProjectInstanceId();
  const resource = (asset: ImageAsset, thumbnail: Extract<ThumbnailState, { status: 'ready' }>): ImageResource => ({
    key: JSON.stringify([instance, snapshot.project.id, snapshot.projectRoot, asset.id, asset.sha256, asset.relativePath]),
    dataUrl: thumbnail.dataUrl,
  });
  const currentKeys = useMemo(() => new Map(imageAssets.flatMap(asset => {
    const thumbnail = thumbnails[asset.id];
    return thumbnail?.status === 'ready' ? [[asset.id, resource(asset, thumbnail)] as const] : [];
  })), [imageAssets, instance, snapshot.project.id, snapshot.projectRoot, thumbnails]);
  const latestKeys = useRef(currentKeys);
  const [decodedImages, setDecodedImages] = useState<ReadonlyMap<string, ImageDecodeProof>>(() => new Map());
  const liveDecodedImages = useRef(decodedImages);
  useLayoutEffect(() => {
    latestKeys.current = currentKeys;
    const previous = liveDecodedImages.current;
    const next = new Map([...previous].filter(([id, proof]) => sameImageResource(currentKeys.get(id), proof)));
    if (next.size !== previous.size) {
      liveDecodedImages.current = next;
      setDecodedImages(next);
    }
  }, [currentKeys]);
  const recordImageResult = (asset: ImageAsset, thumbnail: Extract<ThumbnailState, { status: 'ready' }>, result: ImageDecodeProof['result']) => {
    const identity = resource(asset, thumbnail);
    if (editorProjectStore.getProjectInstanceId() !== instance || !sameImageResource(latestKeys.current.get(asset.id), identity)) return;
    const previous = liveDecodedImages.current;
    if (!sameImageResource(previous.get(asset.id), identity) || previous.get(asset.id)?.result !== result) {
      const next = new Map(previous);
      next.set(asset.id, { ...identity, result });
      liveDecodedImages.current = next;
      setDecodedImages(next);
    }
    if (result === 'failed') onThumbnailError(asset.id, thumbnail.dataUrl);
  };
  const imageDisabledReason = (assetId: string): string | undefined => {
    const status = thumbnails[assetId]?.status;
    if (!imageAssets.some(asset => asset.id === assetId) || status === 'missing') {
      return '图片不可用，请重新选择或重试加载。';
    }
    const proof = decodedImages.get(assetId);
    if (status === 'ready' && sameImageResource(proof, currentKeys.get(assetId))) {
      return proof?.result === 'ready' ? undefined : '图片不可用，请重新选择或重试加载。';
    }
    return '图片正在加载，请稍后确认。';
  };
  // Image events may settle before React paints the next disabled state.
  const liveImageReady = (assetId: string) => {
    const proof = liveDecodedImages.current.get(assetId);
    return proof?.result === 'ready' && sameImageResource(proof, latestKeys.current.get(assetId));
  };
  const imageProblems = draft?.expressions.map(({ source }) =>
    source?.kind === 'image' ? imageDisabledReason(source.assetId) : undefined);
  const hasImageProblem = imageProblems?.some(Boolean) ?? false;

  const updateExpression = (index: number, update: Partial<ExpressionDraft>): void => {
    setDraft(current => current && {
      ...current,
      expressions: current.expressions.map((expression, slot) =>
        slot === index ? { ...expression, ...update } : expression),
    });
    setError('');
  };

  const close = (): void => {
    setDraft(null);
    setPicker(null);
    setError('');
  };

  const confirm = (): void => {
    if (!draft?.talking || disabled || hasImageProblem ||
        draft.expressions.some(({ source }) => source?.kind === 'image' && !liveImageReady(source.assetId))) return;
    const expressions = draft.expressions.flatMap(({ name, source }) => source ? [{ name, source }] : []);
    if (expressions.length !== 3) return;
    try {
      if (draft.instance !== editorProjectStore.getProjectInstanceId()) {
        throw new Error('项目已切换，请取消后重新选择素材。');
      }
      const graphicProblem = draft.expressions.find(({ source, preview }) =>
        source?.kind === 'fla-graphic' && (preview?.snapshot !== snapshot || preview.result !== 'ready'));
      if (graphicProblem) {
        const failed = graphicProblem.preview?.snapshot === snapshot && graphicProblem.preview.result === 'failed';
        throw new Error(failed
          ? `“${graphicProblem.name}”的元件预览失败，请重试或换一张。`
          : `“${graphicProblem.name}”的元件正在准备预览，请稍后确认。`);
      }
      characterStore.claimCharacterAssets(character.id, {
        expressions,
        talkingAnimationId: draft.talking.id,
        playback: draft.talking.playback,
      }, snapshot);
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '素材绑定失败，请重试。');
    }
  };

  if (!draft) return <Button variant="secondary" disabled={disabled} onClick={() => setDraft({
    instance: editorProjectStore.getProjectInstanceId(),
    expressions: ['普通', '生气', '哭泣'].map(name => ({ name })),
  })}>批量绑定素材</Button>;

  const chosen = picker ? draft.expressions[picker.index]?.source : undefined;
  const currentValue: ResourceSwapValue = chosen ?? { kind: 'image', assetId: null };
  const talking = snapshot.project.animations.find(animation => animation.id === draft.talking?.id);

  return (
    <section className="graphic-face-options" aria-label="批量绑定素材">
      <p className="character-claim-scope">一次追加 3 个表情，并更新角色通用说话动画。</p>
      {imageAssets.length === 0 && graphics.length === 0 ? <p>请先在素材库导入表情图片或 FLA 元件。</p> : null}
      {draft.expressions.map(({ name, source, preview, attempt }, index) => {
        const image = source?.kind === 'image' ? imageAssets.find(asset => asset.id === source.assetId) : undefined;
        const graphic = source?.kind === 'fla-graphic' ? graphics.find(item => item.id === source.animationId) : undefined;
        const thumbnail = image ? thumbnails[image.id] : undefined;
        return (
          <div key={index}>
            <div className="character-claim-expression">
              <div className="character-claim-preview">
                {source?.kind === 'fla-graphic' ? (
                  <GraphicFacePreview key={attempt ?? 0} source={source} label={name} onResult={(currentSnapshot, result) => {
                    setDraft(current => {
                      const slot = current?.expressions[index];
                      if (!current || slot?.source !== source || slot.attempt !== attempt ||
                          (slot.preview?.snapshot === currentSnapshot && slot.preview.result === result)) return current;
                      return {
                        ...current,
                        expressions: current.expressions.map((item, itemIndex) => itemIndex === index
                          ? { ...item, preview: { snapshot: currentSnapshot, result } }
                          : item),
                      };
                    });
                  }} />
                ) : null}
                {image && thumbnail?.status === 'ready' ? (
                  <img key={JSON.stringify(resource(image, thumbnail))} alt={name} src={thumbnail.dataUrl}
                    onLoad={() => recordImageResult(image, thumbnail, 'ready')}
                    onError={() => recordImageResult(image, thumbnail, 'failed')} />
                ) : null}
              </div>
              <input aria-label={`表情 ${index + 1} 名称`} disabled={disabled}
                maxLength={200} value={name} onChange={event => updateExpression(index, { name: event.target.value })} />
              <Button variant="secondary" disabled={disabled || (imageAssets.length === 0 && graphics.length === 0)}
                aria-label={`选择表情 ${index + 1} 素材`} onClick={event => setPicker({ index, trigger: event.currentTarget })}>
                {source?.kind === 'fla-graphic' && graphic ? `${graphic.name} · 第 ${source.firstFrame + 1} 帧` : image?.name ?? (source ? '素材不可用' : '选择表情')}
              </Button>
            </div>
            {imageProblems?.[index] ? <p role="status">{imageProblems[index]}</p> : null}
            {preview?.snapshot === snapshot && preview.result === 'failed' ? (
              <div role="alert">
                元件预览失败。可换一张，或
                <Button variant="secondary" disabled={disabled} onClick={() => updateExpression(index, {
                  preview: undefined, attempt: (attempt ?? 0) + 1,
                })}>重试预览</Button>
              </div>
            ) : null}
          </div>
        );
      })}
      {draft.talking ? <span>{talking?.name ?? '说话素材不可用'} · 第 {draft.talking.playback.firstFrame + 1}–{draft.talking.playback.lastFrame + 1} 帧</span> : null}
      <TalkingAnimationPicker active={active} forClaim animationId={draft.talking?.id} playback={draft.talking?.playback} disabled={disabled}
        onApply={(id, playback) => {
          setDraft(current => current && { ...current, talking: id && playback ? { id, playback } : undefined });
          setError('');
        }} />
      {error ? <p role="alert">{error}</p> : null}
      <div className="graphic-face-pagination">
        <Button variant="secondary" onClick={close}>取消</Button>
        <Button disabled={disabled || !draft.talking || hasImageProblem || draft.expressions.some(expression => !expression.source || !expression.name.trim())}
          onClick={confirm}>应用</Button>
      </div>
      {picker ? (
        <CharacterResourceSwapDialog open confirmLabel="选用素材" title={`选择「${draft.expressions[picker.index]?.name || '表情'}」素材`}
          currentValue={currentValue} imageAssets={imageAssets} thumbnails={thumbnails} graphicDefinitions={graphics}
          getDisabledReason={asset => imageDisabledReason(asset.id)}
          onThumbnailResult={recordImageResult} returnFocusTo={picker.trigger} onCancel={() => setPicker(null)}
          onConfirm={value => {
            if (value.kind === 'image') {
              if (!value.assetId || imageDisabledReason(value.assetId) || !liveImageReady(value.assetId)) return;
              updateExpression(picker.index, { preview: undefined, source: { kind: 'image', assetId: value.assetId } });
            } else {
              updateExpression(picker.index, { preview: undefined, source: { ...value, firstFrame: value.firstFrame ?? 0 } });
            }
            setPicker(null);
          }} />
      ) : null}
    </section>
  );
}
