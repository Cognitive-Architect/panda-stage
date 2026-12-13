import { Film, Music2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { DecorativeIcon } from '../ui';

export function FlaMediaBrowser({
  kind, items, focusedId, disabled, onFocus, children,
}: {
  kind: 'sound' | 'video';
  items: readonly { id: string; name: string; detail?: string }[];
  focusedId?: string;
  disabled: boolean;
  onFocus: (id: string) => void;
  children: ReactNode;
}): React.JSX.Element {
  const [search, setSearch] = useState('');
  const kindLabel = kind === 'sound' ? '声音' : '视频';
  const label = `搜索${kindLabel}`;
  const matches = items.filter((item) => item.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  return (
    <div className="fla-c03-workbench fla-media-browser" data-testid={`fla-${kind}-review`}>
      <section className="fla-c03-browser fla-media-candidates" aria-label={`${kindLabel}列表`}>
        <label className="fla-c03-search">
          <span className="sr-only">{label}</span>
          <input type="search" placeholder={label} value={search} onChange={(event) => setSearch(event.currentTarget.value)} />
        </label>
        <ul className="fla-c03-candidate-grid" data-layout="list">
          {matches.map((item) => (
            <li className={`fla-c03-candidate${item.id === focusedId ? ' is-focused' : ''}`} key={item.id}>
              <button className="fla-c03-candidate-focus" type="button" aria-pressed={item.id === focusedId}
                disabled={disabled} onClick={() => onFocus(item.id)}>
                <DecorativeIcon icon={kind === 'sound' ? Music2 : Film} />
                <span className="fla-c03-candidate-copy"><strong title={item.name}>{item.name}</strong>
                  {item.detail ? <small>{item.detail}</small> : null}
                </span>
              </button>
            </li>
          ))}
          {matches.length === 0 ? <li className="fla-c03-empty-state">没有匹配的{kindLabel}。</li> : null}
        </ul>
      </section>
      <section className="fla-sound-review fla-media-context" aria-label={`${kindLabel}预览`}>{children}</section>
    </div>
  );
}
