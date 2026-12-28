import { characterThumbnailResourceKey, visibleCharacterThumbnails, type CharacterThumbnailEntry } from './characterThumbnailResources';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { GraphicFacePreview, type GraphicFacePreviewResult } from './GraphicFacePicker';
import {
  resolveCharacterPartVisualSource,
  type Character,
  type CharacterExpression,
  type ExpressionCharacter,
  type ImageAsset,
  type MouthPoseSource,
  type Project,
} from '../../../domain';
import { resolveCharacterFaceSourceOrNull } from '../../../domain/selectors/characterFaceSource';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { useGraphicSvgThumbnails } from './useGraphicSvgThumbnails';
import {
  thumbnailStateFromResponse,
  thumbnailStateAfterDecodeError,
  type ThumbnailState,
} from '../assets/AssetCard';
import {
  getThumbnailFallbackIconKind,
  ThumbnailStateIcon,
} from './ThumbnailStateIcon';

export function getCharacterDefaultExpression(
  character:
    | Character
    | Pick<ExpressionCharacter, 'expressions' | 'defaultExpressionId'>,
): CharacterExpression | undefined {
  if ('mode' in character && character.mode === 'adaptive-parts') {
    return character.defaultExpressionId
      ? character.expressions?.find(
          (expression) => expression.id === character.defaultExpressionId,
        )
      : undefined;
  }
  return (
    character.expressions.find(
      (expression) => expression.id === character.defaultExpressionId,
    ) ?? character.expressions[0]
  );
}

export function getAdaptiveCharacterFallbackAvatarSource(
  character: Character,
):
  | { kind: 'image'; assetId: string }
  | { kind: 'fla-graphic'; animationId: string; firstFrame: number }
  | undefined {
  if (character.mode !== 'adaptive-parts') return undefined;
  const orderedParts = [
    ...character.parts.filter((part) => part.visible !== false),
    ...character.parts.filter((part) => part.visible === false),
  ];
  for (const part of orderedParts) {
    const source = resolveCharacterPartVisualSource(part);
    if (source.kind === 'image') return { kind: 'image', assetId: source.assetId };
  }
  for (const part of orderedParts) {
    const source = resolveCharacterPartVisualSource(part);
    if (source.kind === 'fla-graphic') {
      return {
        kind: 'fla-graphic',
        animationId: source.animationId,
        firstFrame: source.poseFrameOrdinal ?? 0,
      };
    }
  }
  return undefined;
}

function thumbnailLabel(
  thumbnail?: ThumbnailState,
  hasDefaultExpression = false,
): string {
  if (thumbnail?.status === 'loading' || (!thumbnail && hasDefaultExpression)) {
    return '加载中';
  }
  if (thumbnail?.status === 'missing' && thumbnail.reason === 'source') {
    return '源文件缺失';
  }
  if (thumbnail?.status === 'missing' && thumbnail.reason === 'error') {
    return '缩略图加载失败';
  }
  if (thumbnail?.status === 'missing') return '缩略图不可用';
  return '未配置默认表情';
}

/**
 * Read-only thumbnail loading shared by Character surfaces and Dialogue
 * identity surfaces. The project model remains the only source of identity;
 * this adapter only reads the existing thumbnail IPC for default expressions.
 */
export function useProjectImageThumbnails(
  projectRoot: string | null,
  imageAssets: readonly ImageAsset[],
  project: Project | null = null,
): {
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  onThumbnailError: (assetId: string, attemptedDataUrl?: string) => void;
} {
  const [thumbnails, setThumbnails] = useState<
    Record<string, CharacterThumbnailEntry>
  >({});
  const svgThumbnails = useGraphicSvgThumbnails(projectRoot, project, imageAssets);

  const projectId = project?.id ?? '';
  useEffect(() => {
    let active = true;
    const next: Record<string, CharacterThumbnailEntry> = {};
    for (const asset of imageAssets) {
      next[asset.id] = { resourceKey: characterThumbnailResourceKey(projectId, projectRoot ?? '', asset), state: { status: 'loading' } };
    }
    setThumbnails(next);

    if (!projectRoot) {
      return () => {
        active = false;
      };
    }

    for (const asset of imageAssets) {
      if (svgThumbnails.assetIds.has(asset.id)) continue;
      const resourceKey = next[asset.id]!.resourceKey;
      void window.pandaStage.assets
        .readThumbnail({
          projectRoot,
          assetId: asset.id,
          sha256: asset.sha256,
        })
        .then((response) => {
          if (!active) return;
          setThumbnails((current) => current[asset.id]?.resourceKey === resourceKey ? ({
            ...current,
            [asset.id]: { resourceKey, state: thumbnailStateFromResponse(response) },
          }) : current);
        })
        .catch(() => {
          if (!active) return;
          setThumbnails((current) => current[asset.id]?.resourceKey === resourceKey ? ({
            ...current,
            [asset.id]: { resourceKey, state: { status: 'missing', reason: 'error' } },
          }) : current);
        });
    }

    return () => {
      active = false;
    };
  }, [imageAssets, projectId, projectRoot, svgThumbnails.assetIds]);

  const onThumbnailError = useCallback((assetId: string, attemptedDataUrl?: string): void => {
    if (svgThumbnails.assetIds.has(assetId)) {
      svgThumbnails.onThumbnailError(assetId, attemptedDataUrl);
      return;
    }
    const asset = imageAssets.find(candidate => candidate.id === assetId);
    if (!asset) return;
    const resourceKey = characterThumbnailResourceKey(projectId, projectRoot ?? '', asset);
    setThumbnails((current) => {
      const entry = current[assetId];
      if (entry?.resourceKey !== resourceKey || (attemptedDataUrl !== undefined &&
        (entry.state.status !== 'ready' || entry.state.dataUrl !== attemptedDataUrl))) return current;
      return { ...current, [assetId]: { resourceKey, state: thumbnailStateAfterDecodeError(entry.state, asset.relativePath) } };
    });
  }, [imageAssets, projectId, projectRoot, svgThumbnails.assetIds, svgThumbnails.onThumbnailError]);

  return { onThumbnailError, thumbnails: { ...visibleCharacterThumbnails(thumbnails, projectId, projectRoot ?? '', imageAssets), ...svgThumbnails.thumbnails } };
}

export function getCharacterAvatarAssetId(character: Character): string | undefined {
  const expression = getCharacterDefaultExpression(character);
  if (expression) return expression.assetId;
  const fallback = getAdaptiveCharacterFallbackAvatarSource(character);
  return fallback?.kind === 'image' ? fallback.assetId : undefined;
}

/** Load only the image assets that can act as a Character avatar. */
export function useCharacterAvatarThumbnails(
  snapshot: EditorProjectSnapshot | null,
  characters: readonly Character[],
): {
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  onThumbnailError: (assetId: string) => void;
} {
  const avatarAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const character of characters) {
      const assetId = getCharacterAvatarAssetId(character);
      if (assetId) ids.add(assetId);
    }
    return ids;
  }, [characters]);
  const avatarAssets = useMemo(
    () =>
      (snapshot?.project.assets.filter(
        (asset): asset is ImageAsset =>
          asset.kind === 'image' && avatarAssetIds.has(asset.id),
      ) ?? []),
    [avatarAssetIds, snapshot?.project.assets],
  );

  return useProjectImageThumbnails(
    snapshot?.projectRoot ?? null,
    avatarAssets,
    snapshot?.project ?? null,
  );
}

export interface CharacterAvatarProps {
  character: Character;
  thumbnail?: ThumbnailState;
  fallbackAssetId?: string;
  className?: string;
  onThumbnailError?: (assetId: string) => void;
}

export function CharacterAvatar({
  character,
  thumbnail,
  fallbackAssetId,
  className,
  onThumbnailError = () => undefined,
}: CharacterAvatarProps): React.JSX.Element {
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getSnapshot,
    editorProjectStore.getSnapshot,
  );
  const defaultExpression = getCharacterDefaultExpression(character);
  const adaptiveFallback =
    !defaultExpression && !fallbackAssetId
      ? getAdaptiveCharacterFallbackAvatarSource(character)
      : undefined;
  const graphicSource: Extract<MouthPoseSource, { kind: 'fla-graphic' }> | undefined =
    defaultExpression?.visualSource ??
    (adaptiveFallback?.kind === 'fla-graphic' ? adaptiveFallback : undefined);
  const assetId = graphicSource
    ? undefined
    : (defaultExpression?.assetId ??
        fallbackAssetId ??
        (adaptiveFallback?.kind === 'image' ? adaptiveFallback.assetId : undefined));
  const graphicResolved =
    graphicSource && snapshot
      ? resolveCharacterFaceSourceOrNull(snapshot.project, graphicSource)
      : null;
  const resourceIds = new Set(graphicResolved?.flaGraphic?.resourceAssetIds);
  if (graphicResolved?.assetId) resourceIds.add(graphicResolved.assetId);
  const sourceKey = graphicSource ? JSON.stringify([
    editorProjectStore.getProjectInstanceId(),
    snapshot?.projectRoot,
    graphicSource.animationId,
    graphicSource.firstFrame,
    graphicSource.internalTimeMs,
    Boolean(graphicResolved),
    [...resourceIds].sort().map(id => {
      const asset = snapshot?.project.assets.find(asset => asset.id === id && asset.kind === 'image');
      return [id, asset?.sha256, asset?.relativePath];
    }),
  ]) : 'image';
  return (
    <CharacterAvatarVisual
      assetId={assetId}
      character={character}
      className={className}
      defaultExpression={defaultExpression}
      graphicMissingInProject={Boolean(graphicSource && snapshot && !graphicResolved)}
      graphicSource={graphicSource}
      key={sourceKey}
      onThumbnailError={onThumbnailError}
      thumbnail={thumbnail}
    />
  );
}

function CharacterAvatarVisual({
  assetId,
  character,
  className,
  defaultExpression,
  graphicMissingInProject,
  graphicSource,
  onThumbnailError,
  thumbnail,
}: Pick<CharacterAvatarProps, 'character' | 'className' | 'thumbnail'> & {
  assetId?: string;
  defaultExpression?: CharacterExpression;
  graphicMissingInProject: boolean;
  graphicSource?: Extract<MouthPoseSource, { kind: 'fla-graphic' }>;
  onThumbnailError: (assetId: string) => void;
}): React.JSX.Element {
  const [graphicResult, setGraphicResult] = useState<GraphicFacePreviewResult>('pending');
  const hasGraphicSource = Boolean(graphicSource);
  useEffect(() => {
    if (!hasGraphicSource || graphicMissingInProject || graphicResult !== 'failed') return;
    // Match the Stage's focus retry for a file restored in place with the same
    // metadata. Only a failed preview is retried, once per return to the app.
    const retry = () => setGraphicResult('pending');
    window.addEventListener('focus', retry);
    return () => window.removeEventListener('focus', retry);
  }, [graphicMissingInProject, graphicResult, hasGraphicSource]);
  const graphicFailed = graphicMissingInProject || graphicResult === 'failed';
  const effectiveThumbnail: ThumbnailState | undefined = graphicSource
    ? graphicFailed
      ? { status: 'missing', reason: graphicMissingInProject ? 'source' : 'error' }
      : graphicResult === 'ready'
        ? { status: 'ready', dataUrl: '' }
        : { status: 'loading' }
    : thumbnail;
  const hasAvatar = Boolean(defaultExpression || assetId || graphicSource);
  const status = effectiveThumbnail?.status ?? (hasAvatar ? 'loading' : 'missing');
  const label = character.mode === 'adaptive-parts' && !hasAvatar
    ? '静态零件'
    : thumbnailLabel(effectiveThumbnail, hasAvatar);
  const iconKind = getThumbnailFallbackIconKind(effectiveThumbnail, {
    assetConfigured: hasAvatar,
    assetResolved: graphicSource ? !graphicMissingInProject : undefined,
  });
  const classes = [
    'character-identity-avatar',
    className,
  ].filter(Boolean).join(' ');

  return (
    <span
      aria-label={character.mode === 'adaptive-parts'
        ? `${character.name} 静态零件`
        : `${character.name} 默认表情头像`}
      className={classes}
      data-character-avatar="true"
      data-thumbnail-status={status}
    >
      {graphicSource && !graphicFailed ? (
        <GraphicFacePreview
          label={character.name}
          flipX={defaultExpression?.flipX}
          onThumbnailResult={setGraphicResult}
          source={graphicSource}
        />
      ) : thumbnail?.status === 'ready' && assetId ? (
        <img
          alt={defaultExpression ? `${character.name} 默认表情` : `${character.name} 部件`}
          style={defaultExpression?.flipX ? { transform: 'scaleX(-1)' } : undefined}
          decoding="async"
          loading="lazy"
          onError={() => onThumbnailError(assetId)}
          src={thumbnail.dataUrl}
        />
      ) : (
        <span
          aria-label={label}
          className="character-thumbnail-fallback character-avatar-fallback"
          data-thumbnail-icon={iconKind}
          data-thumbnail-fallback={status}
        >
          <ThumbnailStateIcon
            className="character-thumbnail-fallback-icon"
            kind={iconKind}
            size={18}
          />
          <small>{label}</small>
        </span>
      )}
    </span>
  );
}

export interface CharacterIdentityRowProps {
  character: Character;
  thumbnail?: ThumbnailState;
  selected?: boolean;
  selectedLabel?: string;
  showDefaultExpression?: boolean;
  className?: string;
  onThumbnailError?: (assetId: string) => void;
}

export function CharacterIdentityRow({
  character,
  thumbnail,
  selected = false,
  selectedLabel = '当前说话人',
  showDefaultExpression = true,
  className,
  onThumbnailError,
}: CharacterIdentityRowProps): React.JSX.Element {
  return (
    <span
      className={['character-identity-row', className].filter(Boolean).join(' ')}
      data-character-id={character.id}
    >
      <CharacterAvatar
        character={character}
        onThumbnailError={onThumbnailError}
        thumbnail={thumbnail}
      />
      <span className="character-identity-copy">
        <strong>{character.name}</strong>
        {showDefaultExpression ? (
          <small>
            {character.mode === 'adaptive-parts'
              ? `静态零件 · ${character.parts.length}`
              : `默认表情：${getCharacterDefaultExpression(character)?.name ?? '未配置'}`}
          </small>
        ) : null}
      </span>
      {selected ? (
        <span
          aria-label={selectedLabel}
          className="character-identity-selected"
        >
          <span
            aria-hidden="true"
            className="character-identity-selected-check"
          >
            ✓
          </span>
          <small>{selectedLabel}</small>
        </span>
      ) : null}
    </span>
  );
}

export interface CharacterIdentityOptionListProps {
  characters: readonly Character[];
  selectedCharacterId: string | null;
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  onSelect: (characterId: string) => void;
  onThumbnailError?: (assetId: string) => void;
  ariaLabel?: string;
  emptyLabel?: string;
  selectedLabel?: string;
  showDefaultExpression?: boolean;
  testId?: string;
  disabled?: boolean;
  className?: string;
}

export function CharacterIdentityOptionList({
  characters,
  selectedCharacterId,
  thumbnails,
  onSelect,
  onThumbnailError,
  ariaLabel = '角色选择',
  emptyLabel = '暂无可用角色',
  selectedLabel = '当前说话人',
  showDefaultExpression = true,
  testId,
  disabled = false,
  className,
}: CharacterIdentityOptionListProps): React.JSX.Element {
  return (
    <div
      aria-label={ariaLabel}
      className={['character-identity-options', className]
        .filter(Boolean)
        .join(' ')}
      data-testid={testId}
      role="radiogroup"
    >
      {characters.length === 0 ? (
        <p className="character-identity-options-empty">{emptyLabel}</p>
      ) : (
        characters.map((character) => {
          const selected = character.id === selectedCharacterId;
          return (
            <button
              aria-checked={selected}
              className={`character-identity-option${selected ? ' is-selected' : ''}`}
              data-character-id={character.id}
              disabled={disabled}
              key={character.id}
              onClick={() => onSelect(character.id)}
              role="radio"
              type="button"
            >
              <CharacterIdentityRow
                character={character}
                onThumbnailError={onThumbnailError}
                selected={selected}
                selectedLabel={selectedLabel}
                showDefaultExpression={showDefaultExpression}
                thumbnail={thumbnails[getCharacterAvatarAssetId(character) ?? '']}
              />
            </button>
          );
        })
      )}
    </div>
  );
}

export interface CharacterIdentityPickerProps
  extends Omit<CharacterIdentityOptionListProps, 'testId' | 'className'> {
  defaultOpen?: boolean;
  testId?: string;
  'data-testid'?: string;
  className?: string;
  id?: string;
  ariaDescribedBy?: string;
  ariaInvalid?: boolean;
  emptySummaryLabel?: string;
  emptySummaryDescription?: string | null;
  onClear?: () => void;
  clearLabel?: string;
}

export function CharacterIdentityPicker({
  characters,
  selectedCharacterId,
  thumbnails,
  onSelect,
  onThumbnailError,
  ariaLabel = '角色选择',
  emptyLabel = '暂无可用角色',
  selectedLabel = '当前说话人',
  defaultOpen = false,
  testId,
  'data-testid': dataTestId,
  className,
  id,
  ariaDescribedBy,
  ariaInvalid,
  emptySummaryLabel = '选择角色',
  emptySummaryDescription = '从项目角色中选择说话人',
  onClear,
  clearLabel = '清除选择',
  showDefaultExpression = true,
  disabled = false,
}: CharacterIdentityPickerProps): React.JSX.Element {
  const [open, setOpen] = useState(defaultOpen);
  const selectedCharacter = characters.find(
    (character) => character.id === selectedCharacterId,
  );

  return (
    <details
      aria-describedby={ariaDescribedBy}
      aria-invalid={ariaInvalid || undefined}
      aria-label={ariaLabel}
      className={['character-identity-picker', className]
        .filter(Boolean)
        .join(' ')}
      data-testid={dataTestId ?? testId}
      id={id}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="character-identity-picker-summary">
        {selectedCharacter ? (
          <CharacterIdentityRow
            character={selectedCharacter}
            onThumbnailError={onThumbnailError}
            selected
            selectedLabel={selectedLabel}
            showDefaultExpression={showDefaultExpression}
            thumbnail={
              thumbnails[
                getCharacterAvatarAssetId(selectedCharacter) ?? ''
              ]
            }
          />
        ) : (
          <span className="character-identity-empty-summary">
            <span aria-hidden="true" className="character-identity-empty-icon">
              <ThumbnailStateIcon kind="unbound" size={20} />
            </span>
            <span>
              <strong>{emptySummaryLabel}</strong>
              {emptySummaryDescription ? (
                <small>{emptySummaryDescription}</small>
              ) : null}
            </span>
          </span>
        )}
        <span aria-hidden="true" className="character-identity-picker-chevron">
          {open ? '▲' : '▼'}
        </span>
      </summary>
      <div className="character-identity-menu">
        <CharacterIdentityOptionList
          ariaLabel={ariaLabel}
          characters={characters}
          disabled={disabled}
          emptyLabel={emptyLabel}
          onSelect={(characterId) => {
            onSelect(characterId);
            setOpen(false);
          }}
          onThumbnailError={onThumbnailError}
          selectedCharacterId={selectedCharacterId}
          selectedLabel={selectedLabel}
          showDefaultExpression={showDefaultExpression}
          thumbnails={thumbnails}
        />
        {selectedCharacter && onClear ? (
          <button
            className="character-identity-clear"
            disabled={disabled}
            onClick={() => {
              onClear();
              setOpen(false);
            }}
            type="button"
          >
            {clearLabel}
          </button>
        ) : null}
      </div>
    </details>
  );
}

export interface CharacterExpressionThumbnailProps {
  expression: CharacterExpression;
  thumbnail?: ThumbnailState;
  onThumbnailError?: (assetId: string) => void;
  className?: string;
}

export function CharacterExpressionThumbnail({
  expression,
  thumbnail,
  onThumbnailError = () => undefined,
  className,
}: CharacterExpressionThumbnailProps): React.JSX.Element {
  const status = thumbnail?.status ?? 'loading';
  const iconKind = getThumbnailFallbackIconKind(thumbnail);
  return (
    <span
      className={['character-expression-thumbnail', className]
        .filter(Boolean)
        .join(' ')}
      data-thumbnail-status={status}
    >
      {expression.visualSource ? <GraphicFacePreview flipX={expression.flipX} source={expression.visualSource} label={expression.name} /> : thumbnail?.status === 'ready' ? (
        <img
          alt={`${expression.name} 表情缩略图`}
          style={expression.flipX ? { transform: 'scaleX(-1)' } : undefined}
          decoding="async"
          loading="lazy"
          onError={() => onThumbnailError(expression.assetId ?? '')}
          src={thumbnail.dataUrl}
        />
      ) : (
        <span
          aria-label={thumbnailLabel(thumbnail)}
          className="character-thumbnail-fallback"
          data-thumbnail-icon={iconKind}
          data-thumbnail-fallback={status}
        >
          <ThumbnailStateIcon
            className="character-thumbnail-fallback-icon"
            kind={iconKind}
            size={18}
          />
          <small>{thumbnailLabel(thumbnail)}</small>
        </span>
      )}
    </span>
  );
}
