import { useEffect, useRef, useState } from 'react';
import { resolveCharacterPartVisualSource, type Character } from '../../../domain';
import { AssetInlineRename } from '../assets/AssetInlineRename';
import { AssetObjectMenu, type AssetObjectCommand } from '../assets/AssetObjectMenu';
import type { ThumbnailState } from '../assets/AssetCard';
import { CharacterAvatar, getCharacterDefaultExpression } from './CharacterIdentity';
import './character-library-list.css';

interface CharacterLibraryListProps {
  characters: readonly Character[];
  selectedId: string | null;
  visible: boolean;
  hasCurrentShot: boolean;
  thumbnails: Readonly<Record<string, ThumbnailState>>;
  onThumbnailError(assetId: string): void;
  onSelect(id: string): void;
  onEdit(id: string): boolean;
  onPlace(id: string): void;
  onRename(id: string, name: string): void;
  onDelete(id: string): void;
}

export function CharacterLibraryList({
  characters, selectedId, visible, hasCurrentShot, thumbnails, onThumbnailError,
  onSelect, onEdit, onPlace, onRename, onDelete,
}: CharacterLibraryListProps): React.JSX.Element {
  const [query, setQuery] = useState('');
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null);
  const listRef = useRef<HTMLElement>(null);
  const returnFocusId = useRef<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleCharacters = characters.filter((character) =>
    character.name.toLocaleLowerCase().includes(normalizedQuery) || character.id === rename?.id,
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
    if (rename && !characters.some((character) => character.id === rename.id)) {
      setRename(null);
    }
  }, [characters, rename]);

  return (
    <aside aria-label="角色列表" className="character-library-list" data-testid="character-list-view" hidden={!visible} ref={listRef}>
      <input aria-label="搜索角色" className="character-library-search" onChange={(event) => setQuery(event.currentTarget.value)}
        placeholder="搜索角色" ref={searchRef} type="search" value={query} />
      {visibleCharacters.length === 0 && (
        <p className="character-library-empty" data-testid="character-empty-state">
          {normalizedQuery ? '没有匹配的角色' : '暂无角色，点击 + 新建'}
        </p>
      )}
      {visibleCharacters.map((character) => {
        const { id, name } = character;
        const beginRename = () => {
          if (rename?.id === id) return false;
          setRename({ id, name });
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
          { id: 'rename', label: '重命名', run: beginRename },
          { id: 'delete', label: '删除', danger: true, run: () => onDelete(id) },
        ];
        const expression = getCharacterDefaultExpression(character);
        const imagePart = character.mode === 'adaptive-parts'
          ? character.parts.map(resolveCharacterPartVisualSource).find((source) => source.kind === 'image')
          : undefined;
        const avatarAssetId = imagePart?.assetId ?? expression?.assetId;
        return (
          <div className="character-library-entry" key={id}>
            <AssetObjectMenu commands={commands} itemId={id} label={name} onTarget={() => undefined}>
              <button
                aria-pressed={selectedId === id}
                className="character-library-row"
                data-asset-browser-target=""
                data-character-id={id}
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
                <CharacterAvatar character={character} className="character-library-avatar" fallbackAssetId={imagePart?.assetId}
                  onThumbnailError={onThumbnailError} thumbnail={avatarAssetId ? thumbnails[avatarAssetId] : undefined} />
                <strong>{name}</strong>
                <small>{character.mode === 'adaptive-parts' ? `${character.parts.length} 零件` : `${character.expressions.length} 表情`}</small>
              </button>
            </AssetObjectMenu>
            {rename?.id === id && visible && (
              <AssetInlineRename draft={rename.name} name={name}
                onCancel={finishRename} onChange={(nextName) => setRename({ id, name: nextName })}
                onSave={() => { onRename(id, rename.name); finishRename(); }} />
            )}
          </div>
        );
      })}
    </aside>
  );
}
