import { Film, Grid2X2, List, Music2 } from 'lucide-react';
import { useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { DecorativeIcon } from '../ui';
import { ResourceBrowserDivider } from '../features/assets/ResourceBrowserDivider';

export function FlaMediaBrowser({
  kind, items, focusedId, disabled, writeLocked, onFocus, onPreview, onDismissPreview, onImportSelected, singleImport, children,
}: {
  kind: 'sound' | 'video';
  items: readonly { id: string; name: string; detail?: string }[];
  focusedId?: string;
  disabled: boolean;
  writeLocked: boolean;
  onFocus: (id: string) => void;
  onPreview: (id: string) => void;
  onDismissPreview: () => void;
  onImportSelected: (ids: readonly string[]) => Promise<void>;
  singleImport: ReactNode;
  children: ReactNode;
}): React.JSX.Element {
  const [search, setSearch] = useState('');
  const [layout, setLayout] = useState<'list' | 'grid'>('list');
  const [width, setWidth] = useState(36);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [selectedOnly, setSelectedOnly] = useState(false);
  const anchor = useRef<string | null>(null);
  const preview = useRef<HTMLElement>(null);
  const focusButton = useRef<HTMLButtonElement | null>(null);
  const [detail, setDetail] = useState(false);
  const kindLabel = kind === 'sound' ? '声音' : '视频';
  const label = `搜索${kindLabel}`;
  const matches = items.filter(item => selectedOnly ? checked.has(item.id)
    : item.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  const selectedItems = items.filter(item => checked.has(item.id));
  const editChecked = (ids: readonly string[], toggle = false) => {
    if (disabled || writeLocked) return;
    setChecked(previous => {
      const next = new Set(previous);
      for (const id of ids) {
        if (toggle && next.has(id)) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };
  return (
    <div className="fla-c03-workbench fla-media-browser" data-testid={`fla-${kind}-review`}
      style={{ '--fla-browser-percent': `${width}%` } as CSSProperties}
      onKeyDown={event => {
        if (event.key !== 'Escape' || disabled) return;
        if (!detail && !selectedOnly) return;
        event.preventDefault();
        event.stopPropagation();
        if (detail) { onDismissPreview(); setDetail(false); focusButton.current?.focus(); }
        else setSelectedOnly(false);
      }}>
      <section className="fla-c03-browser fla-media-candidates" aria-label={`${kindLabel}列表`}>
        <div className="fla-media-tools">
          <label className="fla-c03-search">
            <span className="sr-only">{label}</span>
            <input type="search" placeholder={label} value={search} disabled={selectedOnly}
              onChange={event => setSearch(event.currentTarget.value)} />
          </label>
          <button type="button" aria-label={layout === 'list' ? '切换为网格' : '切换为列表'}
            onClick={() => setLayout(value => value === 'list' ? 'grid' : 'list')}>
            <DecorativeIcon icon={layout === 'list' ? Grid2X2 : List} />
          </button>
          <button aria-pressed={selectedOnly} type="button" onClick={() => setSelectedOnly(value => !value)}>
            {selectedOnly ? '返回浏览' : `已选 ${selectedItems.length}`}
          </button>
          <button type="button" disabled={disabled || selectedItems.length === 0}
            onClick={() => { setChecked(new Set()); setSelectedOnly(false); }}>清空</button>
        </div>
        <ul className="fla-c03-candidate-grid" data-layout={layout} onKeyDown={event => {
          if (disabled || writeLocked || selectedOnly || !(event.ctrlKey || event.metaKey) ||
              event.shiftKey || event.altKey || event.key.toLowerCase() !== 'a') return;
          event.preventDefault();
          editChecked(matches.map(item => item.id));
        }}>
          {matches.map((item, index) => (
            <li className={`fla-c03-candidate${item.id === focusedId ? ' is-focused' : ''}${checked.has(item.id) ? ' is-checked' : ''}`} key={item.id}>
              <button className="fla-c03-candidate-focus" type="button" aria-pressed={item.id === focusedId}
                disabled={disabled} ref={item.id === focusedId ? focusButton : undefined} onClick={event => {
                  if (event.shiftKey && !selectedOnly) {
                    const start = matches.findIndex(value => value.id === anchor.current);
                    const first = start < 0 ? index : start;
                    editChecked(matches.slice(Math.min(first, index), Math.max(first, index) + 1).map(value => value.id));
                  } else {
                    anchor.current = item.id;
                    if (event.ctrlKey || event.metaKey) editChecked([item.id], true);
                  }
                  onFocus(item.id);
                }} onDoubleClick={event => {
                  if (event.shiftKey || event.ctrlKey || event.metaKey) return;
                  onPreview(item.id);
                  setDetail(true);
                  preview.current?.focus();
                }}>
                <DecorativeIcon icon={kind === 'sound' ? Music2 : Film} />
                <span className="fla-c03-candidate-copy"><strong title={item.name}>{item.name}</strong>
                  {item.detail ? <small>{item.detail}</small> : null}
                </span>
              </button>
              <label className="fla-c03-checkbox-hitbox">
                <input aria-label={`选择 ${item.name}`} type="checkbox" checked={checked.has(item.id)}
                  disabled={disabled || writeLocked} onChange={() => { anchor.current = item.id; editChecked([item.id], true); }} />
              </label>
            </li>
          ))}
          {matches.length === 0 ? <li className="fla-c03-empty-state">没有匹配的{kindLabel}。</li> : null}
        </ul>
      </section>
      <ResourceBrowserDivider value={width} onChange={setWidth} />
      <section ref={preview} tabIndex={-1} className="fla-sound-review fla-media-context" aria-label={`${kindLabel}预览`}>
        {children}
        {selectedItems.length ? <button type="button" disabled={disabled || writeLocked}
          onClick={() => void onImportSelected(selectedItems.map(item => item.id))}>导入所选{kindLabel}（{selectedItems.length}）</button> : singleImport}
      </section>
    </div>
  );
}
