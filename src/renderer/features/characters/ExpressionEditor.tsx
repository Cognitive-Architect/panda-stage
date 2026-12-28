import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Ellipsis, Pencil, Play } from 'lucide-react';
import type {
  AdaptivePartsCharacter,
  Character,
  CharacterDimensionWarning,
  ExpressionCharacter,
  FlaGraphicDefinition,
  ImageAsset,
  CharacterFaceSource,
  CharacterFaceGraphicSource,
} from '../../../domain';
import { thumbnailDiagnosticTitle, type ThumbnailState } from '../assets/AssetCard';
import { ImageAssetPicker } from './ImageAssetPicker';
import { GraphicFacePicker, GraphicFacePreview } from './GraphicFacePicker';
import { GraphicFaceAssemblyPanel } from './GraphicFaceAssemblyPanel';
import type { ResourceSwapValue } from './CharacterResourceSwapDialog';
import { CharacterCompactObjectRow } from './CharacterCompactObjectRow';
import { CompactRowOverflowMenu } from './CompactRowOverflowMenu';
import {
  getThumbnailFallbackIconKind,
  ThumbnailStateIcon,
} from './ThumbnailStateIcon';

export interface ExpressionResourceSwapRequest {
  title: string;
  currentValue: ResourceSwapValue;
  trigger: HTMLElement | null;
  onConfirm: (value: ResourceSwapValue) => void;
}

export interface ExpressionEditorProps {
  character: ExpressionCharacter | AdaptivePartsCharacter;
  imageAssets: readonly ImageAsset[];
  graphicDefinitions?: readonly FlaGraphicDefinition[];
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  warnings: readonly CharacterDimensionWarning[];
  disabled?: boolean;
  /** Select the compact visual workflow only for the landscape drawer. */
  presentation?: 'default' | 'landscape';
  /** Use the compact heading/action only when embedded in Character Detail's workspace. */
  compactDetailWorkspace?: boolean;
  isAddOpen: boolean;
  onAddOpenChange: (isOpen: boolean) => void;
  onAdd: (name: string, assetId: string) => boolean | void;
  onRename: (expressionId: string, name: string) => boolean | void;
  onSetAsset: (expressionId: string, assetId: string) => void;
  onFlip?: (expressionId: string, flipX: boolean) => void;
  onSetSource?: (expressionId: string, source: CharacterFaceSource) => void;
  onAddGraphic?: (name: string, source: CharacterFaceGraphicSource) => boolean | void;
  onRequestResourceSwap?: (request: ExpressionResourceSwapRequest) => void;
  onRemove: (expressionId: string) => void;
  onSetDefault: (expressionId: string) => void;
  onClearDefault?: () => void;
  previewExpressionId?: string;
  onPreview?: (expressionId: string, toggle?: boolean) => void;
  onThumbnailError: (assetId: string) => void;
}

type ExpressionEditorInputProps = Omit<ExpressionEditorProps, 'character'> & {
  character: Character;
};

function thumbnailLabel(thumbnail?: ThumbnailState): string {
  if (thumbnail?.status === 'loading') return '加载中';
  if (thumbnail?.status === 'missing') {
    if (thumbnail.reason === 'source') return '源文件缺失';
    if (thumbnail.reason === 'error') return '缩略图加载失败';
  }
  return '缩略图缺失';
}

function ExpressionThumbnail({
  className,
  expressionName,
  flipX,
  onThumbnailError,
  thumbnail,
  assetId,
  assetAvailable,
}: {
  className: string;
  expressionName: string;
  flipX?: boolean;
  onThumbnailError: (assetId: string) => void;
  thumbnail?: ThumbnailState;
  assetId: string;
  assetAvailable: boolean;
}): React.JSX.Element {
  const label = assetAvailable ? thumbnailLabel(thumbnail) : '素材不可用';
  const status = thumbnail?.status ?? (assetAvailable ? 'loading' : 'missing');
  const iconKind = getThumbnailFallbackIconKind(thumbnail, {
    assetResolved: assetAvailable,
  });
  return (
    <div
      className={className}
      data-thumbnail-reason={
        thumbnail?.status === 'missing' ? thumbnail.reason : undefined
      }
      data-thumbnail-status={status}
      data-thumbnail-error-code={thumbnail?.status === 'missing' ? thumbnail.errorCode : undefined}
      data-thumbnail-failure-layer={thumbnail?.status === 'missing' ? thumbnail.failureLayer : undefined}
      title={thumbnailDiagnosticTitle(thumbnail)}
    >
      {thumbnail?.status === 'ready' ? (
        <img
          alt={`${expressionName} 表情缩略图`}
          onError={() => onThumbnailError(assetId)}
          src={thumbnail.dataUrl}
          style={flipX ? { transform: 'scaleX(-1)' } : undefined}
        />
      ) : (
        <span
          aria-label={label}
          className="expression-thumbnail-fallback"
          data-thumbnail-icon={iconKind}
          data-thumbnail-fallback={status}
        >
          <ThumbnailStateIcon
            className="expression-thumbnail-fallback-icon"
            kind={iconKind}
            size={18}
          />
          <small>{label}</small>
        </span>
      )}
    </div>
  );
}

function expressionAssetLabel(
  asset: ImageAsset | undefined,
  assetId: string,
): string {
  return asset
    ? `${asset.name} · ${asset.width}×${asset.height}`
    : `素材不可用 · ${assetId}`;
}

export function expressionRenameValue(
  draftName: string,
  persistedName: string,
): string | null {
  const nextName = draftName.trim();
  return nextName && nextName !== persistedName ? nextName : null;
}

function ExpressionWarning({
  compact,
  warning,
}: {
  compact?: boolean;
  warning: CharacterDimensionWarning;
}): React.JSX.Element {
  if (compact) {
    return (
      <span
        aria-label="尺寸差异警告"
        className="expression-warning-badge"
        title={`${warning.label}：${warning.candidate.width}×${warning.candidate.height}`}
      >
        ⚠ 尺寸差异
      </span>
    );
  }
  return (
    <div
      className="expression-card-warning"
      data-warning-expression-id={warning.expressionId}
      role="alert"
    >
      <strong>⚠ 与默认表情尺寸差异较大</strong>
      <span>
        默认：{warning.baseline.width}×{warning.baseline.height}，当前：
        {warning.candidate.width}×{warning.candidate.height}
      </span>
      <small>切换表情时保持角色中心位置不变。</small>
    </div>
  );
}

function expressionFlip(expression: { id: string; flipX?: boolean }, onFlip: NonNullable<ExpressionEditorProps['onFlip']>) {
  return {
    label: expression.flipX ? '恢复方向' : '水平翻转',
    testId: 'expression-flip-' + expression.id,
    onSelect: () => onFlip(expression.id, !expression.flipX),
  };
}

function LegacyExpressionEditor({
  character,
  imageAssets,
  thumbnails,
  warnings,
  disabled = false,
  onAdd,
  onRename,
  onSetAsset,
  onSetSource,
  onFlip,
  onAddGraphic,
  onRemove,
  onSetDefault,
  onThumbnailError,
}: ExpressionEditorProps): React.JSX.Element {
  const [newName, setNewName] = useState('');
  const [newAssetId, setNewAssetId] = useState(imageAssets[0]?.id ?? '');
  const [newGraphic, setNewGraphic] = useState<CharacterFaceGraphicSource>();

  const expressions = character.expressions ?? [];
  return (
    <section className="expression-editor" aria-label="表情管理">
      <div className="character-section-heading">
        <h4>表情映射</h4>
        <span>中心锚点固定，不按图片尺寸自动偏移</span>
      </div>
      <ul className="expression-list">
        {expressions.map((expression) => {
          const flip = onFlip && expressionFlip(expression, onFlip);
          const isDefault =
            expression.id === character.defaultExpressionId;
          return (
            <li
              className={isDefault ? 'expression-default' : ''}
              data-expression-id={expression.id}
              key={expression.id}
            >
              <div className="expression-fields">
                <label>
                  表情名称
                  <input
                    defaultValue={expression.name}
                    disabled={disabled}
                    maxLength={200}
                    onBlur={(event) => {
                      if (event.target.value.trim() !== expression.name) {
                        onRename(expression.id, event.target.value);
                      }
                    }}
                  />
                </label>
                <GraphicFacePicker source={expression.visualSource} onChange={source => onSetSource?.(expression.id, source)} testId={`expression-asset-picker-${expression.id}`} disabled={disabled}>
                <ImageAssetPicker
                  assets={imageAssets}
                  label="图片素材"
                  onChange={(assetId) => {
                    if (assetId) onSetAsset(expression.id, assetId);
                  }}
                  onThumbnailError={onThumbnailError}
                  searchAndPaginate
                  selectedAssetId={expression.assetId ?? null}
                  testId={`expression-asset-picker-${expression.id}`}
                  thumbnails={thumbnails}
                  disabled={disabled}
                />
                </GraphicFacePicker>
              </div>
              <div className="expression-actions">
                {flip && <button disabled={disabled} type="button" onClick={flip.onSelect}>{flip.label}</button>}
                {isDefault ? (
                  <strong>默认表情</strong>
                ) : (
                  <button
                    disabled={disabled}
                    onClick={() => onSetDefault(expression.id)}
                    type="button"
                  >
                    设为默认
                  </button>
                )}
                <button
                  disabled={
                    disabled ||
                    isDefault ||
                    (character.mode !== 'adaptive-parts' && expressions.length <= 1)
                  }
                  onClick={() => onRemove(expression.id)}
                  title={
                    isDefault
                      ? '请先选择替代表情，再删除默认表情。'
                      : '删除表情'
                  }
                  type="button"
                >
                  删除
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      <form
        className="expression-add-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || !newName.trim() || (!newAssetId && !newGraphic)) return;
          const added = newGraphic
            ? onAddGraphic?.(newName.trim(), newGraphic)
            : onAdd(newName.trim(), newAssetId);
          if (added !== false) {
            setNewName('');
            setNewGraphic(undefined);
          }
        }}
      >
        <label>
          新表情名称
          <input
            disabled={disabled}
            maxLength={200}
            onChange={(event) => setNewName(event.target.value)}
            placeholder="例如 surprised"
            value={newName}
          />
        </label>
        <GraphicFacePicker source={newGraphic} onChange={source => { if (source.kind === 'fla-graphic') setNewGraphic(source); }} onClear={() => setNewGraphic(undefined)} testId="expression-add-asset-picker" disabled={disabled}>
        <ImageAssetPicker
          assets={imageAssets}
          label="图片素材"
          onChange={(assetId) => { setNewGraphic(undefined); setNewAssetId(assetId ?? ''); }}
          onThumbnailError={onThumbnailError}
          selectedAssetId={newAssetId || null}
          testId="expression-add-asset-picker"
          thumbnails={thumbnails}
          disabled={disabled}
        />
        </GraphicFacePicker>
        <button
          disabled={disabled || !newName.trim() || (!newAssetId && !newGraphic)}
          type="submit"
        >
          添加表情
        </button>
      </form>
      {warnings.length > 0 ? (
        <div className="character-size-warning" role="alert">
          <strong>图片尺寸差异超过 30%</strong>
          <ul>
            {warnings.map((warning) => (
              <li key={`${warning.expressionId ?? 'mouth'}-${warning.assetId}`}>
                {warning.label}：{warning.candidate.width}×
                {warning.candidate.height}；默认基准为{' '}
                {warning.baseline.width}×{warning.baseline.height}。中心位置
                保持不变，请人工确认视觉缩放。
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function LandscapeExpressionEditor({
  character,
  imageAssets,
  graphicDefinitions = [],
  thumbnails,
  warnings,
  disabled = false,
  compactDetailWorkspace = false,
  isAddOpen,
  onAddOpenChange,
  onAdd,
  onRename,
  onSetAsset,
  onSetSource,
  onFlip,
  onAddGraphic,
  onRequestResourceSwap,
  onRemove,
  onSetDefault,
  onClearDefault,
  onPreview,
  previewExpressionId,
  onThumbnailError,
}: ExpressionEditorProps): React.JSX.Element {
  const expressions = character.expressions ?? [];
  const [newName, setNewName] = useState('');
  const [newAssetId, setNewAssetId] = useState(imageAssets[0]?.id ?? '');
  const [newGraphic, setNewGraphic] = useState<CharacterFaceGraphicSource>();
  const [editingExpressionId, setEditingExpressionId] = useState<string | null>(
    null,
  );
  const [editingName, setEditingName] = useState('');
  const [editingOriginalName, setEditingOriginalName] = useState('');
  const editorInput = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const editOriginRow = useRef<HTMLElement | null>(null);
  const composing = useRef(false);

  useLayoutEffect(() => {
    if (editingExpressionId && compactDetailWorkspace) {
      editorInput.current?.focus();
      editorInput.current?.select();
    } else if (!editingExpressionId) {
      const target = returnFocus.current?.isConnected ? returnFocus.current
        : editOriginRow.current?.querySelector<HTMLElement>('.character-compact-row-main');
      target?.focus({ preventScroll: true });
      returnFocus.current = null;
      editOriginRow.current = null;
    }
  }, [compactDetailWorkspace, editingExpressionId]);

  useEffect(() => {
    setNewName('');
    setNewGraphic(undefined);
    setEditingExpressionId(null);
    setEditingName('');
  }, [character.id]);

  useEffect(() => {
    if (newAssetId && imageAssets.some((asset) => asset.id === newAssetId)) {
      return;
    }
    setNewAssetId(imageAssets[0]?.id ?? '');
    setNewGraphic(undefined);
  }, [imageAssets, newAssetId]);

  useEffect(() => {
    if (
      !editingExpressionId ||
      expressions.some(
        (expression) => expression.id === editingExpressionId,
      )
    ) {
      return;
    }
    setEditingExpressionId(null);
    setEditingName('');
  }, [expressions, editingExpressionId]);

  const cancelExpressionEdit = (): void => {
    setEditingExpressionId(null);
    setEditingName('');
    composing.current = false;
  };

  const startExpressionEdit = (expression: (typeof expressions)[number], trigger?: HTMLElement): void => {
    if (editingExpressionId && editingName.trim() !== editingOriginalName) {
      editorInput.current?.focus({ preventScroll: true });
      return;
    }
    onAddOpenChange(false);
    returnFocus.current = trigger ?? null;
    editOriginRow.current = trigger?.closest('li') ?? null;
    setEditingExpressionId(expression.id);
    setEditingOriginalName(expression.name);
    setEditingName(expression.name);
  };

  const applyExpressionName = (
    expression: (typeof expressions)[number],
  ): void => {
    const nextName = expressionRenameValue(editingName, expression.name);
    if (disabled || !nextName || expression.name !== editingOriginalName) return;
    if (onRename(expression.id, nextName) !== false) cancelExpressionEdit();
  };

  const cancelAdd = (): void => {
    onAddOpenChange(false);
    setNewName('');
    setNewAssetId(imageAssets[0]?.id ?? '');
    setNewGraphic(undefined);
  };

  const expressionWarnings = (expressionId: string): CharacterDimensionWarning[] =>
    warnings.filter((warning) => warning.expressionId === expressionId);
  const unscopedWarnings = warnings.filter((warning) => !warning.expressionId);
  const editingExpression = expressions.find(
    (expression) => expression.id === editingExpressionId,
  );

  const editingPanel = editingExpression ? (
    <section
      aria-label={`编辑${editingExpression.name}表情`}
      className="expression-edit-panel expression-edit-workspace"
      data-testid={`expression-edit-panel-${editingExpression.id}`}
    >
      <strong className="expression-edit-workspace-title">编辑表情</strong>
      <label>
        名称
        <input
          aria-label={`${editingExpression.name} 表情名称`}
          data-testid={`expression-name-${editingExpression.id}`}
          disabled={disabled}
          maxLength={200}
          onCompositionEnd={() => { composing.current = false; }}
          onCompositionStart={() => { composing.current = true; }}
          onChange={(event) => setEditingName(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) {
              if (event.key === 'Enter' || event.key === 'Escape') event.stopPropagation();
              return;
            }
            if (event.key === 'Enter' || event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              if (event.key === 'Enter') applyExpressionName(editingExpression);
              else cancelExpressionEdit();
            }
          }}
          ref={editorInput}
          value={editingName}
        />
      </label>
      {editingExpression.name !== editingOriginalName ? <p role="alert">表情名称已变化，请取消后重新编辑。</p> : null}
      <div className="expression-current-asset">
        {onRequestResourceSwap ? (
          <ImageAssetPicker
            assets={imageAssets}
            disabled={disabled}
            label="图片"
            onChange={(assetId) => {
              if (assetId) onSetAsset(editingExpression.id, assetId);
            }}
            onRequestReplace={(trigger) => {
              onRequestResourceSwap({
                title: `更换表情 · ${editingExpression.name}`,
                currentValue: editingExpression.visualSource
                  ? {
                      kind: 'fla-graphic',
                      animationId: editingExpression.visualSource.animationId,
                      firstFrame: editingExpression.visualSource.firstFrame,
                    }
                  : { kind: 'image', assetId: editingExpression.assetId ?? null },
                trigger,
                onConfirm: (next) => {
                  if (next.kind === 'fla-graphic') {
                    onSetSource?.(editingExpression.id, {
                      kind: 'fla-graphic',
                      animationId: next.animationId,
                      firstFrame: next.firstFrame ?? 0,
                    });
                  } else if (next.assetId) {
                    onSetAsset(editingExpression.id, next.assetId);
                  }
                },
              });
            }}
            onThumbnailError={onThumbnailError}
            presentation="inline"
            selectedAssetId={editingExpression.assetId ?? null}
            selectedOverride={editingExpression.visualSource ? {
              label: graphicDefinitions.find((def) => def.id === editingExpression.visualSource?.animationId)?.name ?? 'FLA 元件',
              metadata: `第 ${editingExpression.visualSource.firstFrame + 1} 帧`,
              preview: <GraphicFacePreview label={editingExpression.name} source={editingExpression.visualSource} />,
            } : undefined}
            selectedSurface
            testId={`expression-asset-picker-${editingExpression.id}`}
            thumbnails={thumbnails}
          />
        ) : (
          <GraphicFacePicker key={editingExpression.id} source={editingExpression.visualSource} onChange={source => onSetSource?.(editingExpression.id, source)} testId={`expression-asset-picker-${editingExpression.id}`} disabled={disabled}>
          <ImageAssetPicker
            assets={imageAssets}
            label="图片"
            onChange={(assetId) => {
              if (assetId) onSetAsset(editingExpression.id, assetId);
            }}
            onThumbnailError={onThumbnailError}
            presentation="inline"
            searchAndPaginate
            selectedAssetId={editingExpression.assetId ?? null}
            testId={`expression-asset-picker-${editingExpression.id}`}
            thumbnails={thumbnails}
            disabled={disabled}
          />
          </GraphicFacePicker>
        )}
      </div>
      {expressionWarnings(editingExpression.id).map((warning) => (
        <ExpressionWarning
          key={`${warning.expressionId}-${warning.assetId}`}
          warning={warning}
        />
      ))}
      <div className="expression-form-actions">
        <button
          data-testid={`expression-cancel-${editingExpression.id}`}
          onClick={cancelExpressionEdit}
          type="button"
        >
          取消
        </button>
        <button
          data-testid={`expression-apply-${editingExpression.id}`}
          disabled={
            disabled ||
            !editingName.trim() ||
            editingExpression.name !== editingOriginalName ||
            editingName.trim() === editingExpression.name
          }
          onClick={() => applyExpressionName(editingExpression)}
          type="button"
        >
          应用
        </button>
      </div>
    </section>
  ) : null;

  return (
    <section
      aria-label="表情管理工作区"
      className="expression-editor expression-editor-landscape"
      data-expression-editor-presentation="landscape"
    >
      {compactDetailWorkspace ? (
        <h4 className="sr-only" id="character-expression-workspace-heading">
          表情
        </h4>
      ) : (
        <div className="expression-editor-landscape-heading">
          <div>
            <h4 id="character-expression-workspace-heading">表情</h4>
          </div>
          <button
            aria-expanded={isAddOpen}
            className="expression-add-trigger"
            data-testid="expression-add-trigger"
            disabled={disabled}
            onClick={() => {
              if (!isAddOpen) cancelExpressionEdit();
              onAddOpenChange(!isAddOpen);
            }}
            type="button"
          >
            ＋ 添加表情
          </button>
        </div>
      )}
      {isAddOpen ? (
        <form
          className="expression-add-form-landscape"
          data-testid="expression-add-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (disabled || !newName.trim() || (!newAssetId && !newGraphic)) return;
            const added = newGraphic
              ? onAddGraphic?.(newName.trim(), newGraphic)
              : onAdd(newName.trim(), newAssetId);
            if (added !== false) cancelAdd();
          }}
        >
          <strong>新表情</strong>
          <label>
            名称
            <input
              autoFocus
              disabled={disabled}
              maxLength={200}
              onChange={(event) => setNewName(event.target.value)}
              placeholder="例如 surprised"
              value={newName}
            />
          </label>
          {onRequestResourceSwap ? (
            <ImageAssetPicker
              assets={imageAssets}
              disabled={disabled}
              label="素材"
              onChange={(assetId) => { setNewGraphic(undefined); setNewAssetId(assetId ?? ''); }}
              onRequestReplace={(trigger) => {
                onRequestResourceSwap({
                  title: '选择表情素材',
                  currentValue: newGraphic
                    ? { kind: 'fla-graphic', animationId: newGraphic.animationId, firstFrame: newGraphic.firstFrame }
                    : { kind: 'image', assetId: newAssetId || null },
                  trigger,
                  onConfirm: (next) => {
                    if (next.kind === 'fla-graphic') {
                      setNewGraphic({ kind: 'fla-graphic', animationId: next.animationId, firstFrame: next.firstFrame ?? 0 });
                    } else {
                      setNewGraphic(undefined);
                      setNewAssetId(next.assetId ?? '');
                    }
                  },
                });
              }}
              onThumbnailError={onThumbnailError}
              selectedAssetId={newAssetId || null}
              selectedOverride={newGraphic ? {
                label: graphicDefinitions.find((def) => def.id === newGraphic.animationId)?.name ?? 'FLA 元件',
                metadata: `第 ${newGraphic.firstFrame + 1} 帧`,
                preview: <GraphicFacePreview source={newGraphic} />,
              } : undefined}
              selectedSurface
              testId="expression-add-asset-picker"
              thumbnails={thumbnails}
            />
          ) : (
            <GraphicFacePicker source={newGraphic} onChange={source => { if (source.kind === 'fla-graphic') setNewGraphic(source); }} onClear={() => setNewGraphic(undefined)} testId="expression-add-asset-picker" disabled={disabled}>
            <ImageAssetPicker
              assets={imageAssets}
              label="素材"
              onChange={(assetId) => { setNewGraphic(undefined); setNewAssetId(assetId ?? ''); }}
              onThumbnailError={onThumbnailError}
              selectedAssetId={newAssetId || null}
              testId="expression-add-asset-picker"
              thumbnails={thumbnails}
              disabled={disabled}
            />
            </GraphicFacePicker>
          )}
          <div className="expression-form-actions">
            <button
              data-testid="expression-add-cancel"
              onClick={cancelAdd}
              type="button"
            >
              取消
            </button>
            <button
              data-testid="expression-add-submit"
              disabled={disabled || !newName.trim() || (!newAssetId && !newGraphic)}
              type="submit"
            >
              添加表情
            </button>
          </div>
        </form>
      ) : null}
      {!onRequestResourceSwap ? editingPanel : null}
      <ul className="expression-card-list">
        {expressions.map((expression) => {
          const flip = onFlip && expressionFlip(expression, onFlip);
          const asset = imageAssets.find(
            (candidate) => candidate.id === expression.assetId,
          );
          const thumbnail = expression.assetId ? thumbnails[expression.assetId] : undefined;
          const isDefault =
            expression.id === character.defaultExpressionId;
          const isEditing = editingExpressionId === expression.id;
          const cardWarnings = expressionWarnings(expression.id);
          if (onRequestResourceSwap) {
            const graphicTitle = expression.visualSource
              ? graphicDefinitions.find(
                  (def) => def.id === expression.visualSource?.animationId,
                )?.name ?? 'FLA 元件'
              : null;
            const compactSubtitle = expression.visualSource
              ? `${graphicTitle} · 第 ${expression.visualSource.firstFrame + 1} 帧`
              : asset?.name ?? '素材不可用';
            return (
              <li
                className={`expression-card expression-compact-item${isDefault ? ' expression-default' : ''}${isEditing ? ' expression-card-editing' : ''}`}
                data-expression-default={isDefault}
                data-expression-editing={isEditing}
                data-expression-id={expression.id}
                key={expression.id}
                onKeyDown={(event) => {
                  if (disabled || event.key !== 'F2' || event.nativeEvent.isComposing ||
                      event.target instanceof HTMLInputElement || !(event.target instanceof HTMLElement)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  startExpressionEdit(expression, event.target);
                }}
              >
                <CharacterCompactObjectRow
                  actions={
                    <>
                      {onPreview ? (
                        <button
                          aria-label={`预览 ${expression.name}`}
                          aria-pressed={previewExpressionId === expression.id}
                          className="character-compact-icon-button"
                          data-testid={`expression-preview-${expression.id}`}
                          onClick={() => onPreview(expression.id, true)}
                          title={
                            previewExpressionId === expression.id
                              ? '停止预览表情'
                              : '预览表情'
                          }
                          type="button"
                        >
                          <Play aria-hidden="true" size={15} />
                        </button>
                      ) : null}
                      {!isEditing ? (
                        <button
                          aria-label={`编辑 ${expression.name}`}
                          className="character-compact-icon-button expression-edit-trigger"
                          data-testid={`expression-edit-${expression.id}`}
                          disabled={disabled}
                          onClick={(event) => startExpressionEdit(expression, event.currentTarget)}
                          title="编辑"
                          type="button"
                        >
                          <Pencil aria-hidden="true" size={15} />
                        </button>
                      ) : null}
                      <CompactRowOverflowMenu
                        ariaLabel={`${expression.name} 更多操作`}
                        disabled={disabled}
                        items={[
                          ...(flip ? [{ ...flip, disabled }] : []),
                          ...(!isDefault
                            ? [
                                {
                                  label: '设为默认',
                                  testId: `expression-default-${expression.id}`,
                                  disabled,
                                  onSelect: () => onSetDefault(expression.id),
                                },
                              ]
                            : onClearDefault
                              ? [
                                  {
                                    label: '恢复原脸默认',
                                    testId: `expression-clear-default-${expression.id}`,
                                    disabled,
                                    onSelect: onClearDefault,
                                  },
                                ]
                              : []),
                          {
                            label: '删除表情',
                            testId: `expression-delete-${expression.id}`,
                            disabled:
                              disabled ||
                              isDefault ||
                              (character.mode !== 'adaptive-parts' && expressions.length <= 1),
                            title: isDefault
                              ? '请先选择替代表情，再删除默认表情。'
                              : '删除表情',
                            danger: true,
                            onSelect: () => onRemove(expression.id),
                          },
                        ]}
                        menuTestId={`expression-overflow-menu-${expression.id}`}
                        triggerTestId={`expression-overflow-trigger-${expression.id}`}
                      />
                    </>
                  }
                  assetState={expression.visualSource || asset ? 'configured' : 'missing'}
                  badge={
                    <>
                      {isDefault ? (
                        <span className="expression-default-badge" title="默认表情">
                          <Check aria-hidden="true" size={12} />
                          默认
                        </span>
                      ) : null}
                      {cardWarnings[0] ? (
                        <ExpressionWarning compact warning={cardWarnings[0]} />
                      ) : null}
                    </>
                  }
                  disabled={disabled && !onPreview}
                  onSelect={onPreview ? () => onPreview(expression.id) : undefined}
                  previewing={previewExpressionId === expression.id}
                  selected={isEditing}
                  subtitle={compactSubtitle}
                  thumbnail={
                    expression.visualSource ? (
                      <GraphicFacePreview
                        flipX={expression.flipX}
                        label={expression.name}
                        source={expression.visualSource}
                      />
                    ) : (
                      <ExpressionThumbnail
                        flipX={expression.flipX}
                        assetId={expression.assetId ?? ''}
                        assetAvailable={Boolean(asset)}
                        className="expression-card-preview"
                        expressionName={expression.name}
                        onThumbnailError={onThumbnailError}
                        thumbnail={thumbnail}
                      />
                    )
                  }
                  title={expression.name}
                />
                {isEditing ? editingPanel : null}
              </li>
            );
          }
          return (
            <li
              className={`expression-card${isDefault ? ' expression-default' : ''}${isEditing ? ' expression-card-editing' : ''}`}
              data-expression-default={isDefault}
              data-expression-editing={isEditing}
              data-expression-id={expression.id}
              key={expression.id}
            >
              <div className="expression-card-main">
                {expression.visualSource ? <div className="expression-card-preview"><GraphicFacePreview source={expression.visualSource} flipX={expression.flipX} label={expression.name} /></div> : <ExpressionThumbnail
                  flipX={expression.flipX}
                  assetId={expression.assetId ?? ''}
                  assetAvailable={Boolean(asset)}
                  className="expression-card-preview"
                  expressionName={expression.name}
                  onThumbnailError={onThumbnailError}
                  thumbnail={thumbnail}
                />}
                <div className="expression-card-copy">
                  <div className="expression-card-title-row">
                    <strong>{expression.name}</strong>
                    {isDefault ? (
                      <span className="expression-default-badge">默认 ✓</span>
                    ) : null}
                    {cardWarnings[0] ? (
                      <ExpressionWarning
                        compact
                        warning={cardWarnings[0]}
                      />
                    ) : null}
                  </div>
                  <span className="expression-card-asset">
                    {expression.visualSource ? `第 ${expression.visualSource.firstFrame + 1} 帧` : expressionAssetLabel(asset, expression.assetId ?? '')}
                  </span>
                </div>
              </div>
              <div className="expression-card-actions">
                {flip && <button disabled={disabled} type="button" onClick={flip.onSelect}>{flip.label}</button>}
                {onPreview ? (
                  <button
                    aria-pressed={previewExpressionId === expression.id}
                    onClick={() => onPreview(expression.id)}
                    type="button"
                  >
                    预览
                  </button>
                ) : null}
                {!isDefault ? (
                  <button
                    className="expression-default-trigger"
                    data-testid={`expression-default-${expression.id}`}
                    disabled={disabled}
                    onClick={() => onSetDefault(expression.id)}
                    type="button"
                  >
                    设为默认
                  </button>
                ) : null}
                {!isEditing ? (
                  <button
                    className="expression-edit-trigger"
                    data-testid={`expression-edit-${expression.id}`}
                    disabled={disabled}
                    onClick={() => startExpressionEdit(expression)}
                    type="button"
                  >
                    编辑
                  </button>
                ) : null}
                <details className="expression-overflow">
                  <summary aria-label={`${expression.name} 更多操作`}><Ellipsis aria-hidden="true" size={16} /></summary>
                  <div className="expression-overflow-menu">
                    <button
                      data-testid={`expression-delete-${expression.id}`}
                      disabled={disabled || isDefault}
                      onClick={() => onRemove(expression.id)}
                      title={
                        isDefault
                          ? '请先选择替代表情，再删除默认表情。'
                          : '删除表情'
                      }
                      type="button"
                    >
                      删除表情
                    </button>
                  </div>
                </details>
              </div>
            </li>
          );
        })}
      </ul>
      {unscopedWarnings.length > 0 ? (
        <div className="expression-unscoped-warning" role="alert">
          <strong>其他尺寸提示</strong>
          {unscopedWarnings.map((warning) => (
            <span key={`${warning.assetId}-${warning.label}`}>
              {warning.label}：{warning.candidate.width}×
              {warning.candidate.height}。请人工确认视觉缩放。
            </span>
          ))}
        </div>
      ) : null}
    </section>
  );
}

export function ExpressionEditor({
  presentation = 'default',
  ...props
}: ExpressionEditorInputProps): React.JSX.Element | null {
  if (props.character.mode === 'adaptive-parts' && !props.character.faceBinding) {
    return null;
  }
  const expressionProps: ExpressionEditorProps = {
    ...props,
    character: props.character,
  };
  return <>
    <GraphicFaceAssemblyPanel key={props.character.id} characterId={props.character.id} disabled={props.disabled} />
    {presentation === 'landscape' ? (
      <LandscapeExpressionEditor {...expressionProps} presentation={presentation} />
    ) : (
      <LegacyExpressionEditor {...expressionProps} presentation={presentation} />
    )}
  </>;
}
