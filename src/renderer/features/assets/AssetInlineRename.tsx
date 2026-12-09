import { useLayoutEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { DecorativeIcon, IconButton } from '../../ui';

export function AssetInlineRename({ name, draft, onChange, onSave, onCancel }: {
  name: string;
  draft: string;
  onChange(draft: string): void;
  onSave(): void;
  onCancel(): void;
}): React.JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  const isComposing = useRef(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const submit = () => {
    try {
      onSave();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法重命名素材。');
      input.current?.focus({ preventScroll: true });
    }
  };
  return <form className="asset-inline-rename" onContextMenu={event => event.stopPropagation()}
    onSubmit={event => event.preventDefault()}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229 || isComposing.current) {
        if (event.key === 'Enter' || event.key === 'Escape') event.stopPropagation();
        return;
      }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel(); }
      if (event.key === 'Enter' && event.target === input.current) { event.preventDefault(); event.stopPropagation(); submit(); }
    }}>
    <input ref={input} aria-label={`重命名 ${name}`} data-testid="asset-inline-rename"
      aria-invalid={Boolean(error)} value={draft} maxLength={200}
      onCompositionStart={() => { isComposing.current = true; }}
      onCompositionEnd={() => { isComposing.current = false; }}
      onChange={event => { setError(''); onChange(event.target.value); }} />
    <IconButton variant="secondary" aria-label="确认名称" onClick={() => { if (!isComposing.current) submit(); }} icon={<DecorativeIcon icon={Check} size={15} />} />
    <IconButton variant="secondary" aria-label="取消重命名" onClick={onCancel} icon={<DecorativeIcon icon={X} size={15} />} />
    {error && <small role="alert">{error}</small>}
  </form>;
}
