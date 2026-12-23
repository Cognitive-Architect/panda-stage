import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { Character } from '../../../domain';
import { AssetInlineRename } from '../assets/AssetInlineRename';
import { AssetObjectMenu, type AssetObjectCommand } from '../assets/AssetObjectMenu';
import type { ThumbnailState } from '../assets/AssetCard';
import {
  CharacterAvatar,
  getAdaptiveCharacterFallbackAvatarSource,
  getCharacterDefaultExpression,
} from './CharacterIdentity';
import './character-library-list.css';

interface CharacterNameDraft {
  id: string;
  originalName: string;
  name: string;
}

export interface CharacterLibraryBrowseState {
  projectKey: string;
  query: string;
  rename: CharacterNameDraft | null;
  selectedId: string | null;
  placeholderOnly?: boolean;
  scrollTop: number;
}

function resolveScrollHost(node: HTMLElement | null): HTMLElement | null {
  if (!node) return null;
  return node.closest<HTMLElement>('.resource-activity-body') ?? node;
}

interface CharacterLibraryListProps {
  characters: readonly Character[];
  projectKey: string;
  browseState?: RefObject<CharacterLibraryBrowseState | null>;
  selectedId: string | null;
  visible: boolean;
  hasCurrentShot: boolean;
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  onThumbnailError(assetId: string): void;
  onSelect(id: string): void;
  onEdit(id: string): boolean;
  onPlace(id: string): void;
  onPlaceWithOptions?(id: string): boolean;
  onRename(id: string, name: string): void;
  onDelete(id: string): void;
  onPromote?(id: string): void;
  onReplaceAppearance?(id: string): boolean;
  onDragCharacter?(id: string, dataTransfer: DataTransfer): boolean;
}

export function CharacterLibraryList({
  characters, projectKey, browseState, selectedId, visible, hasCurrentShot, thumbnails, onThumbnailError,
  onSelect, onEdit, onPlace, onPlaceWithOptions, onRename, onDelete, onPromote, onReplaceAppearance, onDragCharacter,
}: CharacterLibraryListProps): React.JSX.Element {
  const saved = browseState?.current?.projectKey === projectKey ? browseState.current : null;
  const [placeholderOnly, setPlaceholderOnly] = useState(saved?.placeholderOnly ?? false);
  const [query, setQuery] = useState(saved?.query ?? '');
  const [storedRename, setRename] = useState(saved?.rename ?? null);
  const rename = characters.some((character) => character.id === storedRename?.id) ? storedRename : null;
  const validSelectedId = selectedId && characters.some((character) => character.id === selectedId)
    ? selectedId
    : null;
  const renameInput = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLElement>(null);
  const returnFocusId = useRef<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollTopRef = useRef<number>(saved ? Math.max(0, saved.scrollTop) : 0);
  const latestBrowseRef = useRef({ query, rename, selectedId: validSelectedId, placeholderOnly });
  latestBrowseRef.current = { query, rename, selectedId: validSelectedId, placeholderOnly };
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleCharacters = characters.filter((character) =>
    ((!placeholderOnly || character.appearanceStatus === 'placeholder') &&
      character.name.toLocaleLowerCase().includes(normalizedQuery)) || character.id === rename?.id,
  );

  const focusRow = (id: string): void => {
    const row = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-character-id]') ?? [])
      .find((button) => button.dataset.characterId === id);
    (row ?? searchRef.current)?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!visible || !returnFocusId.current || rename) return;
    focusRow(returnFocusId.current);
    returnFocusId.current = null;
  }, [rename, visible]);
  useEffect(() => {
    if (storedRename && !rename) setRename(null);
    if (browseState) {
      browseState.current = {
        projectKey,
        query,
        rename,
        selectedId: validSelectedId,
        placeholderOnly,
        scrollTop: scrollTopRef.current,
      };
    }
  }, [browseState, projectKey, query, rename, storedRename, validSelectedId, placeholderOnly]);

  useLayoutEffect(() => {
    if (!visible) return undefined;
    const host = resolveScrollHost(listRef.current);
    if (!host) return undefined;
    host.scrollTop = scrollTopRef.current;
    const writeBrowseScroll = (nextTop: number): void => {
      if (browseState) {
        browseState.current = {
          projectKey,
          ...latestBrowseRef.current,
          scrollTop: nextTop,
        };
      }
    };
    const persistScroll = (): void => {
      const node = listRef.current;
      if (!node || !node.isConnected || node.hidden) {
        writeBrowseScroll(scrollTopRef.current);
        return;
      }
      const nextTop = Math.max(0, host.scrollTop);
      scrollTopRef.current = nextTop;
      writeBrowseScroll(nextTop);
    };
    host.addEventListener('scroll', persistScroll, { passive: true });
    return () => {
      persistScroll();
      host.removeEventListener('scroll', persistScroll);
    };
  }, [browseState, projectKey, visible]);

  return (
    <aside aria-label="角色列表" className="character-library-list" data-testid={visible ? 'character-list-view' : undefined} hidden={!visible} ref={listRef}>
      <input aria-label="搜索角色" className="character-library-search" onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder="搜索角色" ref={searchRef} type="search" value={query} />
      {(placeholderOnly || characters.some(c => c.appearanceStatus === 'placeholder')) && (
        <label className="character-library-empty"><input type="checkbox" checked={placeholderOnly}
          onChange={event => setPlaceholderOnly(event.target.checked)} /> 只看替身</label>
      )}
      {visibleCharacters.length === 0 && (
        <p className="character-library-empty" data-testid="character-empty-state">
          {placeholderOnly || normalizedQuery ? '没有匹配的角色' : '暂无角色，点击 + 新建'}
        </p>
      )}
      {visibleCharacters.map((character) => {
        const { id, name } = character;
        const beginRename = () => {
          if (rename?.id === id) return false;
          if (rename && rename.name.trim() !== rename.originalName) {
            renameInput.current?.querySelector('input')?.focus();
            return true;
          }
          setRename({ id, name, originalName: name });
          return true;
        };
        const edit = () => {
          if (!onEdit(id)) return false;
          returnFocusId.current = id;
          return true;
        };
        const finishRename = () => {
          returnFocusId.current = id;
          setRename(null);
        };
        const commands: AssetObjectCommand[] = [
          { id: 'edit', label: '编辑', run: edit },
          { id: 'place', label: '加入当前镜头', reason: hasCurrentShot ? undefined : '请先选择镜头', run: () => onPlace(id) },
          ...(onPlaceWithOptions ? [{ id: 'place-precise', label: '指定位置加入镜头', reason: hasCurrentShot ? undefined : '请先选择镜头',
            run: () => onPlaceWithOptions(id) }] : []),
          ...(onReplaceAppearance && character.appearanceStatus === 'placeholder' && character.mode !== 'composite' ? [
            { id: 'replace-appearance', label: '兼容换源', run: () => onReplaceAppearance(id) },
          ] : []),
          ...(onPromote && character.appearanceStatus === 'placeholder' ? [
            { id: 'promote', label: '转为正式角色', run: () => onPromote(id) },
          ] : []),
          { id: 'rename', label: '重命名', run: beginRename },
          { id: 'delete', label: '删除', danger: true, run: () => onDelete(id) },
        ];
        const expression = getCharacterDefaultExpression(character);
        const fallbackAvatar = !expression ? getAdaptiveCharacterFallbackAvatarSource(character) : undefined;
        const fallbackAssetId = fallbackAvatar?.kind === 'image' ? fallbackAvatar.assetId : undefined;
        const avatarAssetId = expression?.assetId ?? fallbackAssetId;
        return (
          <div className="character-library-entry" key={id}>
            <AssetObjectMenu commands={commands} itemId={id} label={name} onTarget={() => undefined}>
              <button
                aria-pressed={selectedId === id}
                className="character-library-row"
                data-asset-browser-target=""
                data-character-id={id}
                draggable={Boolean(hasCurrentShot && onDragCharacter)}
                onDragStart={(event) => { if (!onDragCharacter?.(id, event.dataTransfer)) event.preventDefault(); }}
                onClick={() => onSelect(id)}
                onDoubleClick={edit}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'F2' || event.key === 'Enter') {
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === 'F2') beginRename();
                    else edit();
                  }
                }}
                title={name}
                type="button"
              >
                <CharacterAvatar character={character} className="character-library-avatar" fallbackAssetId={fallbackAssetId}
                  onThumbnailError={onThumbnailError} thumbnail={avatarAssetId ? thumbnails[avatarAssetId] : undefined} />
                <strong>{name}</strong>
                <small>{character.appearanceStatus === 'placeholder' ? '替身 · ' : ''}{character.mode === 'adaptive-parts' ? `${character.parts.length} 零件` : `${character.expressions.length} 表情`}</small>
              </button>
            </AssetObjectMenu>
            {rename?.id === id && visible && <div ref={renameInput}>
              <AssetInlineRename draft={rename.name} name={name}
                onCancel={finishRename} onChange={(nextName) => setRename({ ...rename, name: nextName })}
                onSave={() => {
                  if (name !== rename.originalName) throw new Error('角色名称已变化，请取消后重新编辑。');
                  const nextName = rename.name.trim();
                  if (!nextName) throw new Error('请输入角色名称。');
                  if (name !== nextName) onRename(id, nextName);
                  finishRename();
                }} />
            </div>}
          </div>
        );
      })}
    </aside>
  );
}
