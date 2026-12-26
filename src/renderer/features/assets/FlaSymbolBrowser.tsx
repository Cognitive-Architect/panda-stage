import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Columns2, Image, Layers, Search } from 'lucide-react';
import type { FlaLibraryCandidate, FlaLibraryCursor, FlaLibraryOperation, FlaLibraryResult } from '../../../shared/fla-library-api';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button, IconButton } from '../../ui';
import type { PlaceLibrarySymbol } from './placeLibrarySymbol';
import './fla-symbol-browser.css';

type Preview = Extract<FlaLibraryResult, { kind: 'preview' }>;
type Mode = Preview['modes'][number];
const names: Record<Mode, string> = { graphic: '原生元件', sequence: '逐帧动画', snapshot: '当前静帧' };
const order: Mode[] = ['graphic', 'sequence', 'snapshot'];
const activities = { search: '查找中', preview: '预览中', prepare: '准备中', commit: '正在放入镜头' } as const;

export function FlaSymbolBrowser({ libraryToken, snapshot, onPlace, onClose, setBusy, lastSearch }: {
  libraryToken: string;
  snapshot: EditorProjectSnapshot;
  onPlace?: PlaceLibrarySymbol;
  onClose(): void;
  setBusy(value: boolean): void;
  lastSearch: { current: { phrase: string; deep: boolean } };
}) {
  const [search, setSearch] = useState(lastSearch.current.phrase);
  const [deep, setDeep] = useState(lastSearch.current.deep);
  const [items, setItems] = useState<FlaLibraryCandidate[]>([]);
  const [next, setNext] = useState<FlaLibraryCursor | null>(null);
  const [skipped, setSkipped] = useState(0);
  const [selected, setSelected] = useState<FlaLibraryCandidate>();
  const [preview, setPreview] = useState<Preview>();
  const [paired, setPaired] = useState<{ relativePath: string; pngBase64: string }>();
  const [frame, setFrame] = useState(0);
  const [mode, setMode] = useState<Mode>('graphic');
  const [shotId, setShotId] = useState(() => shotStore.getCurrentShotId() ?? snapshot.project.shots[0]?.id ?? '');
  const [activity, setActivity] = useState<keyof typeof activities>();
  const [error, setError] = useState('');
  const generation = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const api = window.pandaStage.projectResourceImport.library!;
  const invoke = async (operation: FlaLibraryOperation) => {
    const reply = await api({ kind: 'fla-symbols', libraryToken, operation });
    if (reply.status === 'error') throw Error(reply.message);
    return reply.status === 'fla-symbols' ? reply.result : null;
  };
  const restart = (kind: keyof typeof activities) => {
    setError('');
    setActivity(kind);
    return ++generation.current;
  };
  const failed = (e: unknown, id: number) => {
    if (generation.current === id) setError(e instanceof Error ? e.message : '未能读取元件。');
  };
  const finish = (id: number) => { if (generation.current === id) setActivity(undefined); };

  async function find(cursor?: FlaLibraryCursor, includeLibrary = deep) {
    const id = restart('search');
    const phrase = cursor ? lastSearch.current.phrase : search.trim();
    if (!cursor) {
      setDeep(includeLibrary);
      lastSearch.current = { phrase, deep: includeLibrary };
      setItems([]);
      setSkipped(0);
      if (results.current) results.current.scrollTop = 0;
    }
    setSelected(undefined);
    setPaired(undefined);
    setPreview(undefined);
    setNext(null);
    try {
      let current = cursor;
      do {
        const page = await invoke({ kind: 'search', search: phrase, ...(includeLibrary ? { includeLibrary } : {}),
          ...(current ? { cursor: current } : {}) });
        if (id !== generation.current || page?.kind !== 'page') return;
        setSkipped(n => n + page.skipped);
        setNext(page.next);
        if (page.items.length) {
          setItems(previous => [...previous, ...page.items]);
          break;
        }
        current = page.next ?? undefined;
      } while (current);
    } catch (e) { failed(e, id); }
    finally { finish(id); }
  }

  useEffect(() => {
    input.current?.focus();
    void find();
    return () => {
      generation.current++;
      void invoke({ kind: 'cancel' }).catch(() => undefined);
    };
    // Remounting for a different library token starts a fresh, bounded search.
  }, [libraryToken]);

  async function show(item: FlaLibraryCandidate, index?: number) {
    const id = restart('preview');
    const { relativePath, sourceVersion, libraryItemName, archiveEntry } = item;
    if (index === undefined) { setSelected(item); setPreview(undefined); setPaired(undefined); }
    try {
      const result = await invoke(index !== undefined && preview
        ? { kind: 'frame', jobId: preview.jobId, previewId: preview.previewId, frameIndex: index }
        : { kind: 'inspect', relativePath, sourceVersion, libraryItemName, ...(archiveEntry ? { archiveEntry } : {}) });
      if (generation.current !== id || result?.kind !== 'preview') return;
      if (result.code !== item.code || result.target.sourceLibraryItemName !== libraryItemName) throw Error('来源已变化，请重新搜索。');
      setFrame(result.target.selectedFrameIndex ?? 0);
      const insideLibrary = (item.location && item.location !== 'stage') || (item.frame ?? 1) > 1;
      const preferred: Mode[] = index !== undefined || (insideLibrary && result.target.frameCount === 1)
        ? ['snapshot', 'graphic', 'sequence'] : insideLibrary ? ['sequence', 'snapshot', 'graphic'] : order;
      setMode(preferred.find(option => result.modes.includes(option)) ?? 'snapshot');
      setPreview(result);
    } catch (e) {
      if (id === generation.current) setPreview(undefined);
      failed(e, id);
    } finally { finish(id); }
  }
  async function compare(relativePath?: string) {
    const file = selected?.companions?.find(item => item.relativePath === relativePath);
    setPaired(undefined);
    if (!file || !preview || activity) return;
    const id = restart('preview');
    try {
      const result = await invoke({ kind: 'companion', jobId: preview.jobId, previewId: preview.previewId, ...file });
      if (generation.current === id && result?.kind === 'companion') {
        setPaired({ relativePath: file.relativePath, pngBase64: result.pngBase64 });
      }
    } catch (e) { failed(e, id); }
    finally { finish(id); }
  }

  const seek = (index: number) => {
    if (!selected || !preview || activity || index === preview.target.selectedFrameIndex) return;
    void show(selected, index);
  };
  const cancel = () => {
    generation.current++;
    setActivity(undefined);
    setPreview(undefined);
    setSelected(undefined);
    setError('');
    void invoke({ kind: 'cancel' }).catch(() => undefined);
  };
  async function place() {
    if (!preview || !shotId || !onPlace || activity) return;
    const id = restart('prepare');
    const before = editorProjectStore.getSnapshot();
    try {
      if (!before || before !== snapshot) throw Error('工程已变化，请重新确认。');
      const result = await invoke({ kind: 'prepare', mode, jobId: preview.jobId, previewId: preview.previewId });
      if (generation.current !== id || result?.kind !== 'ready') return;
      if (result.prepared.mode !== mode || before !== editorProjectStore.getSnapshot()) throw Error('工程或预览已变化。');
      setBusy(true);
      setActivity('commit');
      await onPlace(result.prepared, shotId, before);
      onClose();
    } catch (e) { failed(e, id); }
    finally { if (id === generation.current) setBusy(false); finish(id); }
  }
  const companions = selected?.companions ?? [];
  const locked = activity === 'commit' || activity === 'prepare';
  return <div className="fla-symbol-browser" onKeyDown={event => {
    if (event.key === 'Escape' && activity && activity !== 'commit') { event.stopPropagation(); cancel(); }
  }}>
    <form className="fla-symbol-search" onSubmit={event => { event.preventDefault(); if (!locked) void find(); }}>
      <Search size={16} aria-hidden="true" />
      <input type="search" ref={input} disabled={locked} aria-label="搜索元件" placeholder="元件名或 #短号"
        value={search} onChange={event => setSearch(event.target.value)} />
      <IconButton aria-label="深入元件库" title="含嵌套部件和未上台元件" aria-pressed={deep} disabled={locked}
        variant={deep ? 'primary' : 'secondary'} icon={<Layers size={16} />} onClick={() => void find(undefined, !deep)} />
      <Button type="submit" variant="secondary" disabled={locked}>搜索</Button>
      {activity && <span role="status">{activities[activity]}</span>}
      {activity && activity !== 'commit' && <Button variant="secondary" onClick={cancel}>取消</Button>}
    </form>
    <div className="fla-symbol-content">
      <div className="fla-symbol-list" ref={results}>
        {items.map(item => <button type="button" key={JSON.stringify([item.relativePath, item.sourceVersion, item.libraryItemName])}
          title={[item.relativePath, item.archiveEntry, item.libraryItemName, ...(item.parents ?? [])].filter(Boolean).join('\n')} aria-label={item.libraryItemName} aria-pressed={selected === item} disabled={locked}
          onClick={() => void show(item)}>
          <span>{item.displayName || item.libraryItemName}</span>
          <small>#{item.code}{item.location === 'nested' ? ' · ' + item.stageOwner
            : item.location === 'unplaced' ? ' · 未上台' : item.location === 'unknown' ? ' · 归属待核对' : ''}</small>
        </button>)}
        {!activity && !items.length && !error && <span>没有匹配的元件</span>}
        {next && !activity && <Button variant="secondary" onClick={() => void find(next)}>继续查找</Button>}
        {skipped > 0 && <small>有 {skipped} 项未能读取</small>}
      </div>
      <section className="fla-symbol-detail" aria-label="元件预览">
        <div className="fla-symbol-view" data-paired={!!(paired && preview)}>
          <div className="fla-symbol-image">
            {preview && selected ? <img src={'data:image/png;base64,' + preview.pngBase64} alt={selected.libraryItemName} />
              : <Image size={36} aria-hidden="true" />}
            {preview && paired && <small>元件</small>}
          </div>
          {preview && paired && <div className="fla-symbol-image" title={paired.relativePath}>
            <img src={'data:image/png;base64,' + paired.pngBase64} alt="同名 PNG" />
            <small>同名 PNG</small>
          </div>}
        </div>
        {preview && selected && <>
          <div className="fla-symbol-playhead">
            <IconButton aria-label="上一帧" variant="secondary" icon={<ChevronLeft size={16} />}
              disabled={!!activity || frame === 0} onClick={() => seek(frame - 1)} />
            <input type="range" aria-label="元件内部帧" min={0} max={preview.target.frameCount - 1}
              value={frame} disabled={!!activity || preview.target.frameCount < 2} onChange={event => setFrame(event.target.valueAsNumber)}
              onPointerUp={event => seek(event.currentTarget.valueAsNumber)}
              onKeyUp={event => seek(event.currentTarget.valueAsNumber)} onBlur={event => seek(event.currentTarget.valueAsNumber)} />
            <output>{frame + 1} / {preview.target.frameCount}</output>
            <IconButton aria-label="下一帧" variant="secondary" icon={<ChevronRight size={16} />}
              disabled={!!activity || frame + 1 >= preview.target.frameCount} onClick={() => seek(frame + 1)} />
            {companions.length === 1 && <IconButton aria-label="对照同名 PNG" title="对照同名 PNG" aria-pressed={!!paired}
              disabled={!!activity} variant={paired ? 'primary' : 'secondary'} icon={<Columns2 size={16} />}
              onClick={() => void compare(paired ? undefined : companions[0]?.relativePath)} />}
            {companions.length > 1 && <select aria-label="选择同名 PNG" disabled={!!activity}
              value={paired?.relativePath ?? ''} onChange={event => void compare(event.target.value)}>
              <option value="">同名 PNG</option>
              {companions.map(file => <option key={file.relativePath} value={file.relativePath}>{file.relativePath}</option>)}
            </select>}
          </div>
          <div className="fla-symbol-adopt">
            <select aria-label="目标镜头" value={shotId} disabled={!!activity} onChange={e => setShotId(e.target.value)}>
              {!snapshot.project.shots.length && <option value="">请先创建镜头</option>}
              {snapshot.project.shots.map(shot => <option key={shot.id} value={shot.id}>{shot.name}</option>)}
            </select>
            <select aria-label="采用方式" value={mode} disabled={!!activity} onChange={e => setMode(e.target.value as Mode)}>
              {order.filter(key => preview.modes.includes(key)).map(key => <option key={key} value={key}>{names[key]}</option>)}
            </select>
            <Button disabled={!shotId || !!activity || !onPlace || frame !== preview.target.selectedFrameIndex}
              onClick={() => void place()}>放入镜头</Button>
          </div>
        </>}
      </section>
    </div>
    {error && <div role="alert">{error}</div>}
  </div>;
}
