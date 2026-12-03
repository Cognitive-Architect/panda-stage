import { ArrowLeft, Play } from 'lucide-react';
import { isFlaGraphicDefinition, isNativeFlaGraphicDefinition, type ProjectAnimationDefinition } from '../../../domain';
import { Button, DecorativeIcon, IconButton } from '../../ui';
import { formatAssetDuration } from './AssetCard';

export function AnimationDefinitionDetails({ animation, previewAvailable, onPreview, onClose }: {
  animation: ProjectAnimationDefinition;
  previewAvailable: boolean;
  onPreview(): void;
  onClose(): void;
}): React.JSX.Element {
  const native = isNativeFlaGraphicDefinition(animation);
  const type = native ? '原生 Graphic' : isFlaGraphicDefinition(animation) ? '导入 Graphic' : '动画';
  const { canvas, sourceFps, basename } = animation.source;
  return (
    <section className="asset-details-view asset-details-view-compact asset-definition-details"
      aria-label="动画定义详情" data-testid="animation-definition-details"
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}>
      <div className="asset-details-header">
        <IconButton autoFocus variant="secondary" aria-label="返回素材库" title="返回素材库"
          icon={<DecorativeIcon icon={ArrowLeft} size={16} />} onClick={onClose} />
        <h2 title={animation.name}>{animation.name}</h2>
      </div>
      <dl className="asset-definition-facts">
        <div><dt>类型</dt><dd>{type}</dd></div>
        <div><dt>尺寸</dt><dd>{canvas.width} × {canvas.height} px</dd></div>
        <div><dt>帧数</dt><dd>{animation.frames.length}</dd></div>
        <div><dt>来源帧率</dt><dd>{sourceFps} fps</dd></div>
        <div><dt>时长</dt><dd>{formatAssetDuration(animation.durationMs)}</dd></div>
      </dl>
      {!native && basename && (
        <details className="asset-details-disclosure">
          <summary>来源文件</summary>
          <span>{basename}</span>
        </details>
      )}
      <Button variant="secondary" data-testid="animation-definition-preview"
        disabled={!previewAvailable} title={previewAvailable ? undefined : '请先停止舞台播放'}
        onClick={onPreview}><DecorativeIcon icon={Play} size={16} />预览动画</Button>
    </section>
  );
}
