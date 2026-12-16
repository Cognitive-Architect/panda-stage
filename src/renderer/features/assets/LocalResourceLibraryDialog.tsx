import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import type { ResourceLibraryEntry, ResourceLibraryNativeRequest } from '../../../shared/resource-library-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { trapDialogTabKey } from '../../ui/dialogFocus';
import type { ProjectResourceImportSessionState } from './ProjectResourceImportDialog';

type Catalog = { libraryToken: string; directoryName: string; entries: ResourceLibraryEntry[] };

export function LocalResourceLibraryDialog({ snapshot, onClose, onSelect }: {
  snapshot: EditorProjectSnapshot;
  onClose(): void;
  onSelect(session: ProjectResourceImportSessionState): void;
}) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [selected, setSelected] = useState('');
  const [versionId, setVersionId] = useState('');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [tag, setTag] = useState('');
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [characterId, setCharacterId] = useState(snapshot.project.characters[0]?.id ?? '');
  const [publishTags, setPublishTags] = useState('');
  const [publishCategory, setPublishCategory] = useState('角色');
  const [editName, setEditName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const currentInstance = useRef(editorProjectStore.getProjectInstanceId()).current;
  const alive = useRef(false);
  const dialog = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const entry = catalog?.entries.find(item => item.id === selected);
  const query = search.normalize('NFKC').trim().toLowerCase();
  const entries = catalog?.entries.filter(item =>
    (!query || [item.name, item.category, ...item.tags].some(value => value.normalize('NFKC').toLowerCase().includes(query))) &&
    (!category || item.category === category) && (!tag || item.tags.includes(tag)) && (!favoriteOnly || item.favorite)) ?? [];
  const isCurrent = () => alive.current && editorProjectStore.getProjectInstanceId() === currentInstance &&
    editorProjectStore.getSnapshot()?.project.id === snapshot.project.id;
  const scope = () => {
    const current = editorProjectStore.getSnapshot();
    if (!current || currentInstance === null || !isCurrent()) throw new Error('工程已切换，请重新打开资源库。');
    return { projectRoot: current.projectRoot, project: current.project, baseRevision: current.revision, openInstanceId: currentInstance };
  };
  useEffect(() => {
    alive.current = true;
    const opener = document.activeElement;
    dialog.current?.querySelector<HTMLElement>('button')?.focus();
    return () => {
      alive.current = false;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  async function operate(build: () => ResourceLibraryNativeRequest) {
    const api = window.pandaStage.projectResourceImport.library;
    if (!api || busy || !isCurrent()) return;
    setBusy(true);
    setError('');
    try {
      const response = await api(build());
      if (!isCurrent()) return;
      if (response.status === 'error') setError(response.message);
      if (response.status === 'catalog') {
        setCatalog(response);
        setSelected('');
        setVersionId('');
        setCategory('');
        setTag('');
      }
      if (response.status === 'entry') {
        const updated = response.entry;
        setCatalog(previous => previous ? {
          ...previous,
          entries: [...previous.entries.filter(item => item.id !== updated.id), updated],
        } : previous);
        setSelected(updated.id);
        setEditName(updated.name);
        setVersionId('');
      }
      if (response.status === 'source') {
        const result = response.selection;
        if (!result.ok) setError(result.error.message);
        else if (result.status === 'selected') onSelect({
          sourceToken: result.sourceToken, sourceProjectName: result.sourceProjectName, items: result.items,
        });
      }
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : '资源库操作失败。');
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  const choose = () => void operate(() => ({ kind: 'choose' }));
  const publish = (event: FormEvent) => {
    event.preventDefault();
    if (!catalog || !characterId) return;
    void operate(() => ({ kind: 'publish', libraryToken: catalog.libraryToken, scope: scope(), characterId,
      category: publishCategory, tags: [...new Set(publishTags.split(/[、,，]/u).map(value => value.trim()).filter(Boolean))] }));
  };

  return createPortal(<div className="project-resource-import-backdrop" role="presentation">
    <div ref={dialog} className="project-resource-import-dialog" data-testid="local-resource-library-dialog"
      role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); if (!busy) onClose(); }
        else trapDialogTabKey(dialog.current, event);
      }}>
      <header className="project-resource-import-header">
        <h2 id={titleId}>{catalog ? `本地资源库 · ${catalog.directoryName}` : '本地资源库'}</h2>
        <Button disabled={busy} variant="secondary" onClick={onClose}>关闭</Button>
      </header>
      <div className="project-resource-import-body">
        <div className="animation-curve-fields">
          <Button disabled={busy} variant="secondary" onClick={choose}>{catalog ? '重新定位目录' : '选择资源库目录'}</Button>
          {catalog && <>
            <label>搜索<input type="search" value={search} onChange={event => setSearch(event.target.value)} /></label>
            <label>分类<select value={category} onChange={event => setCategory(event.target.value)}>
              <option value="">全部分类</option>
              {[...new Set(catalog.entries.map(item => item.category).filter(Boolean))].map(value => <option key={value}>{value}</option>)}
            </select></label>
            <label>标签<select value={tag} onChange={event => setTag(event.target.value)}>
              <option value="">全部标签</option>
              {[...new Set(catalog.entries.flatMap(item => item.tags))].map(value => <option key={value}>{value}</option>)}
            </select></label>
            <label><input type="checkbox" checked={favoriteOnly} onChange={event => setFavoriteOnly(event.target.checked)} />仅收藏</label>
          </>}
        </div>
        {catalog && <>
          <ul aria-label="资源条目">
            {entries.map(item => <li key={item.id}>
              <Button variant="secondary" aria-pressed={selected === item.id} disabled={busy} onClick={() => {
                setSelected(item.id);
                setVersionId('');
                setEditName(item.name);
              }}>{item.name}{item.favorite ? '（已收藏）' : ''}</Button>
              {item.category ? <span> {item.category}</span> : null}
            </li>)}
          </ul>
          {entries.length === 0 && <p>没有匹配的资源。</p>}
          {entry && <div className="animation-curve-fields">
            <label>版本<select value={versionId || entry.versions.at(-1)?.id} disabled={busy} onChange={event => setVersionId(event.target.value)}>
              {entry.versions.map((version, i) => <option key={version.id} value={version.id}>第 {i + 1} 版</option>)}
            </select></label>
            <Button disabled={busy} onClick={() => void operate(() => ({ kind: 'select', libraryToken: catalog.libraryToken,
              scope: scope(), entryId: entry.id, ...(versionId ? { versionId } : {}) }))}>预览并导入</Button>
            <Button variant="secondary" disabled={busy} onClick={() => void operate(() => ({ kind: 'edit', libraryToken: catalog.libraryToken,
              entryId: entry.id, patch: { favorite: !entry.favorite } }))}>{entry.favorite ? '取消收藏' : '收藏'}</Button>
            <label>名称<input value={editName} maxLength={200} onChange={event => setEditName(event.target.value)} /></label>
            <Button variant="secondary" disabled={busy || !editName.trim() || editName.trim() === entry.name}
              onClick={() => void operate(() => ({ kind: 'edit', libraryToken: catalog.libraryToken,
                entryId: entry.id, patch: { name: editName } }))}>保存名称</Button>
          </div>}
          <details className="animation-key-selection">
            <summary>发布当前工程的角色</summary>
            <form className="animation-curve-fields" onSubmit={publish}>
              <label>角色<select value={characterId} disabled={busy} onChange={event => setCharacterId(event.target.value)}>
                {snapshot.project.characters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select></label>
              <label>分类<input maxLength={80} value={publishCategory} onChange={event => setPublishCategory(event.target.value)} /></label>
              <label>标签（用逗号分隔）<input value={publishTags} onChange={event => setPublishTags(event.target.value)} /></label>
              <Button type="submit" disabled={busy || !characterId || snapshot.dirty}>发布新版本</Button>
              {snapshot.dirty && <p>请先保存当前工程，再发布角色。</p>}
            </form>
          </details>
        </>}
        {error && <p role="alert">{error}</p>}
      </div>
    </div>
  </div>, document.body);
}
